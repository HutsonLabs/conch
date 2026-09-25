// lsp: language servers owned by whoever runs hut-core (plan,
// "Capabilities": `lsp`), ported from src-tauri/src/lsp.rs's local path
// for hut-server. The app's own local language servers still run through
// src-tauri/src/lsp.rs; routing them here is B4.1's remaining work.
//
// One server process per (launch command, workspace root), spawned on this
// machine and spoken to over stdio with LSP's Content-Length framing. The
// behavior is the app's:
//
// - `initialize` runs once per server, however many callers race to it;
//   `initialized` follows it. On hut-server this is what keeps a language
//   server warm across a dropped connection (T6.2: the count stays 1).
// - Documents are synced full-text: `didOpen` the first time a path is
//   synced, `didChange` with a bumped version after, `didClose` on close
//   (after which the next sync opens it again).
// - Requests answer the server's result verbatim (hover), or normalized to
//   `{ path, line, character, endLine, endCharacter }` rows (definition).
// - Server-pushed `textDocument/publishDiagnostics` becomes the
//   `lsp://diagnostics` event { path, diagnostics }, the URI turned back
//   into a path; `workspace/applyEdit` becomes `lsp://apply-edit`, and
//   other server-initiated requests get stub replies so a chatty server
//   doesn't stall.
// - Every state change is recorded under the server's key
//   (`<cmd joined by spaces>@<root>`) and emitted as `lsp://status`
//   { key, state, detail? }, with state one of starting, ready, exited,
//   failed. A missing binary is `failed` with "<bin> not found"; a server
//   that dies unasked is `exited`; one we killed (restart, shutdown) says
//   nothing, since whoever killed it is telling the story.
//
// Everything is blocking and std-only: a reader thread per server routes
// replies to waiting callers over channels. hut-server calls it from its
// own worker threads (and the local app will, from its blocking pool).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::{CoreError, EventSink};

/// How long a request waits for its answer.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

/// How long a failed handshake waits for the reader to finish reporting the
/// server's exit, so `failed` is always the last word on a dead server.
const EOF_GRACE: Duration = Duration::from_secs(2);

/// A document-scoped request's target: which server (root and launch
/// command), which file, and the live buffer's text, synced before the
/// request goes out.
#[derive(Debug, Clone, Copy)]
pub struct Doc<'a> {
    pub root: &'a str,
    pub cmd: &'a [String],
    pub path: &'a str,
    pub lang_id: &'a str,
    pub text: &'a str,
}

/// Every language server this process owns, and their status book.
pub struct Lsp {
    servers: Mutex<HashMap<String, Arc<Server>>>,
    report: Arc<Report>,
}

/// Where servers report: the status book and the sink. Shared with every
/// server's reader thread.
struct Report {
    sink: Arc<dyn EventSink>,
    book: Mutex<HashMap<String, Value>>,
}

/// The states a server passes through, in the words the webview's reducer
/// (ui/src/lspStatus.js nextState) reads.
#[derive(Clone, Copy)]
enum Status {
    Starting,
    Ready,
    Exited,
    Failed,
}

impl Status {
    fn word(self) -> &'static str {
        match self {
            Status::Starting => "starting",
            Status::Ready => "ready",
            Status::Exited => "exited",
            Status::Failed => "failed",
        }
    }
}

impl Report {
    /// Record, then emit: a `status` racing the event reads the newer state.
    /// `detail` only when there is a reason to give, so the reducer can
    /// treat its presence as meaning something.
    fn set(&self, key: &str, state: Status, detail: Option<&str>) {
        let mut v = json!({ "key": key, "state": state.word() });
        if let Some(d) = detail {
            v["detail"] = json!(d);
        }
        self.book.lock().unwrap().insert(key.to_string(), v.clone());
        self.sink.emit("lsp://status", v);
    }

    fn get(&self, key: &str) -> Option<Value> {
        self.book.lock().unwrap().get(key).cloned()
    }
}

impl Lsp {
    /// No servers yet; events from every server go to `sink`.
    pub fn new(sink: Arc<dyn EventSink>) -> Lsp {
        Lsp {
            servers: Mutex::new(HashMap::new()),
            report: Arc::new(Report { sink, book: Mutex::new(HashMap::new()) }),
        }
    }

    /// The server map and status book key: `<cmd joined by spaces>@<root>`,
    /// the string ui/src/lspStatus.js launchKey renders.
    pub fn key(cmd: &[String], root: &str) -> String {
        format!("{}@{root}", cmd.join(" "))
    }

    /// Spawn (or reuse) and initialize the server now. Answers the status
    /// record { key, state, detail? }; a failure is a `failed` record, not
    /// an error.
    pub fn start(&self, root: &str, cmd: &[String]) -> Value {
        let _ = self.ready(root, cmd);
        self.report.get(&Lsp::key(cmd, root)).unwrap_or(Value::Null)
    }

    /// The last recorded status for the server, or None if nothing was ever
    /// spawned under its key.
    pub fn status(&self, root: &str, cmd: &[String]) -> Option<Value> {
        self.report.get(&Lsp::key(cmd, root))
    }

    /// Kill the server (silently) and start it afresh. Answers the new
    /// status record.
    pub fn restart(&self, root: &str, cmd: &[String]) -> Value {
        let old = self.servers.lock().unwrap().remove(&Lsp::key(cmd, root));
        if let Some(old) = old {
            old.kill();
        }
        self.start(root, cmd)
    }

    /// Push the buffer's text: `didOpen` the first time, `didChange` with
    /// the next version after. Starts the server if needed.
    pub fn sync(&self, doc: &Doc<'_>) -> Result<(), CoreError> {
        let server = self.ready(doc.root, doc.cmd)?;
        server.sync_doc(doc.path, doc.lang_id, doc.text).map_err(CoreError::Lsp)
    }

    /// `didClose` a synced document. A document that isn't open is a no-op.
    pub fn close(&self, root: &str, cmd: &[String], path: &str) -> Result<(), CoreError> {
        let server = self.servers.lock().unwrap().get(&Lsp::key(cmd, root)).cloned();
        match server {
            Some(s) if s.alive.load(Ordering::SeqCst) => s.close_doc(path).map_err(CoreError::Lsp),
            _ => Ok(()),
        }
    }

    /// Sync the document, then send `method` with `params`, its
    /// `textDocument` filled in. Answers the server's result verbatim.
    pub fn request(&self, doc: &Doc<'_>, method: &str, params: Value) -> Result<Value, CoreError> {
        let server = self.ready(doc.root, doc.cmd)?;
        server.sync_doc(doc.path, doc.lang_id, doc.text).map_err(CoreError::Lsp)?;
        let mut params = if params.is_object() { params } else { json!({}) };
        params["textDocument"] = json!({ "uri": to_uri(doc.path) });
        server.request(method, params).map_err(CoreError::Lsp)
    }

    /// `textDocument/hover` at a position (0-based, UTF-16 units): the Hover
    /// verbatim, or null.
    pub fn hover(&self, doc: &Doc<'_>, line: u32, character: u32) -> Result<Value, CoreError> {
        self.request(doc, "textDocument/hover", position(line, character))
    }

    /// `textDocument/definition` at a position, normalized to
    /// `{ path, line, character, endLine, endCharacter }` rows (empty for
    /// null).
    pub fn definition(
        &self,
        doc: &Doc<'_>,
        line: u32,
        character: u32,
    ) -> Result<Vec<Value>, CoreError> {
        self.request(doc, "textDocument/definition", position(line, character)).map(normalize)
    }

    /// `textDocument/references` at a position, declaration included, as
    /// [`Lsp::definition`]'s rows (the references list highlights each
    /// row's span).
    pub fn references(&self, doc: &Doc<'_>, line: u32, character: u32) -> Result<Vec<Value>, CoreError> {
        let mut params = position(line, character);
        params["context"] = json!({ "includeDeclaration": true });
        self.request(doc, "textDocument/references", params).map(normalize)
    }

    /// Send `method` with `params` as they are, to the server itself rather
    /// than about a document (`codeAction/resolve`,
    /// `workspace/executeCommand`). Starts the server if needed; answers the
    /// server's result verbatim.
    pub fn server_request(&self, root: &str, cmd: &[String], method: &str, params: Value) -> Result<Value, CoreError> {
        let server = self.ready(root, cmd)?;
        server.request(method, params).map_err(CoreError::Lsp)
    }

    /// Kill every server (process exit).
    pub fn shutdown(&self) {
        let all: Vec<Arc<Server>> = self.servers.lock().unwrap().drain().map(|(_, s)| s).collect();
        for s in all {
            s.kill();
        }
    }

    /// Spawn or reuse the server and run its handshake, reporting the
    /// outcome: `ready` the once it completes, `failed` when it doesn't (a
    /// server that starts but never answers is, to the user, exactly as
    /// absent as one that didn't start).
    fn ready(&self, root: &str, cmd: &[String]) -> Result<Arc<Server>, CoreError> {
        if cmd.is_empty() {
            return Err(CoreError::Lsp("no server command".into()));
        }
        let key = Lsp::key(cmd, root);
        let server = self.get_or_spawn(&key, root, cmd)?;
        match server.ensure_init(root) {
            Ok(true) => self.report.set(&key, Status::Ready, None),
            Ok(false) => {}
            Err(e) => {
                // A server that died under the handshake: let its reader
                // say `exited` first, so `failed` is the record that stays.
                server.wait_gone(EOF_GRACE);
                self.report.set(&key, Status::Failed, Some(&e));
                return Err(CoreError::Lsp(e));
            }
        }
        Ok(server)
    }

    fn get_or_spawn(&self, key: &str, root: &str, cmd: &[String]) -> Result<Arc<Server>, CoreError> {
        let mut map = self.servers.lock().unwrap();
        if let Some(s) = map.get(key) {
            if s.alive.load(Ordering::SeqCst) {
                return Ok(s.clone());
            }
            map.remove(key); // died: reap and respawn below
        }
        match Server::spawn(key, root, cmd, self.report.clone()) {
            Ok(server) => {
                self.report.set(key, Status::Starting, None);
                map.insert(key.to_string(), server.clone());
                Ok(server)
            }
            Err(e) => {
                self.report.set(key, Status::Failed, Some(&e));
                Err(CoreError::Lsp(e))
            }
        }
    }
}

impl Drop for Lsp {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn position(line: u32, character: u32) -> Value {
    json!({ "position": { "line": line, "character": character } })
}

// --- one server -------------------------------------------------------------

struct Server {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    /// Waiting requests by id; dropping a sender (the reader's EOF) wakes
    /// its waiter with an error.
    pending: Mutex<HashMap<i64, mpsc::Sender<Value>>>,
    next_id: AtomicI64,
    /// uri → (version, text) of the documents we've sent didOpen for.
    opened: Mutex<HashMap<String, (i64, String)>>,
    /// Serializes the initialize handshake; true once the server is ready.
    init: Mutex<bool>,
    alive: AtomicBool,
    /// Set by kill(): the reader's EOF is then ours, not a crash, and is
    /// not reported as one.
    killed: AtomicBool,
    /// Set once the reader has seen EOF and reported it.
    gone: (Mutex<bool>, Condvar),
    key: String,
    report: Arc<Report>,
}

/// Whether `bin` would launch here: `xcrun:tool` asks the Xcode toolchain,
/// anything else is looked up the way a launch resolves it (PATH widened
/// with the usual install prefixes).
pub fn probe(bin: &str) -> bool {
    if let Some(tool) = bin.strip_prefix("xcrun:") {
        return Command::new("/usr/bin/xcrun").args(["--find", tool]).output().is_ok_and(|o| o.status.success());
    }
    !bin.is_empty() && resolve(&[bin.to_string()]).is_ok()
}

/// The launch program: `xcrun:tool` runs through the Xcode toolchain;
/// anything else is resolved against PATH widened with the usual install
/// prefixes (a GUI launch's PATH misses brew and bun).
fn resolve(cmd: &[String]) -> Result<(PathBuf, Vec<String>), String> {
    if let Some(tool) = cmd[0].strip_prefix("xcrun:") {
        return Ok(("/usr/bin/xcrun".into(), vec![tool.to_string()]));
    }
    let found = search_dirs().into_iter().map(|d| d.join(&cmd[0])).find(|p| p.is_file());
    found.map(|p| (p, vec![])).ok_or_else(|| format!("{} not found", cmd[0]))
}

/// PATH, then the prefixes the usual installers use.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".bun/bin"));
    }
    dirs
}

impl Server {
    /// Spawn the process in `root` and start its reader. Errors are the
    /// status detail ("<bin> not found", "failed to start …").
    fn spawn(key: &str, root: &str, cmd: &[String], report: Arc<Report>) -> Result<Arc<Server>, String> {
        let (program, extra) = resolve(cmd)?;
        let path_env = std::env::join_paths(search_dirs())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut child = Command::new(program)
            .args(extra)
            .args(&cmd[1..])
            .current_dir(root)
            .env("PATH", path_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to start {}: {e}", cmd[0]))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let server = Arc::new(Server {
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            opened: Mutex::new(HashMap::new()),
            init: Mutex::new(false),
            alive: AtomicBool::new(true),
            killed: AtomicBool::new(false),
            gone: (Mutex::new(false), Condvar::new()),
            key: key.to_string(),
            report,
        });
        let reader = server.clone();
        std::thread::spawn(move || reader_loop(reader, stdout));
        Ok(server)
    }

    fn send(&self, v: &Value) -> Result<(), String> {
        let body = v.to_string();
        let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let mut w = self.stdin.lock().unwrap();
        w.write_all(frame.as_bytes()).and_then(|_| w.flush()).map_err(|e| {
            self.alive.store(false, Ordering::SeqCst);
            e.to_string()
        })
    }

    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let exited = || format!("server exited before answering {method}");
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        // The reader clears `pending` after marking the server dead: a
        // request registered after that clear would otherwise wait out the
        // whole timeout for an answer that can't come.
        if !self.alive.load(Ordering::SeqCst) {
            self.pending.lock().unwrap().remove(&id);
            return Err(exited());
        }
        // A write that fails is a server that has gone (EPIPE), whatever
        // the reader has or hasn't noticed yet.
        if self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(exited());
        }
        match rx.recv_timeout(REQUEST_TIMEOUT) {
            Ok(msg) => match msg.get("error") {
                Some(err) => {
                    Err(err.get("message").and_then(Value::as_str).unwrap_or("lsp error").to_string())
                }
                None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
            },
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(exited()),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("{method} timed out"))
            }
        }
    }

    /// Run the initialize handshake once; concurrent callers wait on the
    /// lock. Ok(true) when this call did the handshake.
    fn ensure_init(&self, root: &str) -> Result<bool, String> {
        let mut done = self.init.lock().unwrap();
        if *done {
            return Ok(false);
        }
        let name = root.rsplit('/').next().unwrap_or("workspace");
        self.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": to_uri(root),
                "workspaceFolders": [{ "uri": to_uri(root), "name": name }],
                "capabilities": capabilities(),
            }),
        )?;
        self.send(&json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }))?;
        *done = true;
        Ok(true)
    }

    /// Push the buffer's current text: didOpen the first time, a full
    /// didChange after. The server already has text it was last sent, so
    /// an unchanged buffer (every request syncs first) sends nothing: over
    /// a remote link a whole-file frame per hover adds up.
    fn sync_doc(&self, path: &str, lang_id: &str, text: &str) -> Result<(), String> {
        let uri = to_uri(path);
        let mut opened = self.opened.lock().unwrap();
        let msg = match opened.get_mut(&uri) {
            Some((_, last)) if last == text => return Ok(()),
            Some((v, last)) => {
                *v += 1;
                *last = text.to_string();
                json!({ "jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
                    "textDocument": { "uri": uri, "version": *v },
                    "contentChanges": [{ "text": text }],
                }})
            }
            None => {
                opened.insert(uri.clone(), (1, text.to_string()));
                json!({ "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
                    "textDocument": { "uri": uri, "languageId": lang_id, "version": 1, "text": text },
                }})
            }
        };
        // Sent under the lock, so two syncs of one document reach the
        // server in the order their versions were assigned.
        self.send(&msg)
    }

    fn close_doc(&self, path: &str) -> Result<(), String> {
        let uri = to_uri(path);
        let mut opened = self.opened.lock().unwrap();
        if opened.remove(&uri).is_none() {
            return Ok(());
        }
        self.send(&json!({ "jsonrpc": "2.0", "method": "textDocument/didClose", "params": {
            "textDocument": { "uri": uri },
        }}))
    }

    /// Kill and reap. Silent: `killed` is set first, so the reader's EOF
    /// isn't reported as a crash.
    fn kill(&self) {
        self.killed.store(true, Ordering::SeqCst);
        self.alive.store(false, Ordering::SeqCst);
        let mut child = self.child.lock().unwrap();
        let _ = child.kill();
        let _ = child.wait();
    }

    /// The pipe closed under the reader: report the exit (unless it was
    /// ours), then wake every waiter. Reported first so that a waiter's own
    /// `failed` lands after it.
    fn on_eof(&self) {
        self.alive.store(false, Ordering::SeqCst);
        if !self.killed.load(Ordering::SeqCst) {
            self.report.set(&self.key, Status::Exited, None);
        }
        self.pending.lock().unwrap().clear();
        // Reap it if it has actually exited; one that closed stdout and
        // lingers is reaped by kill() later.
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.try_wait();
        }
        let (lock, cv) = &self.gone;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }

    /// Wait (up to `grace`) for the reader to have reported a dead server.
    /// Returns at once for a live one.
    fn wait_gone(&self, grace: Duration) {
        if self.alive.load(Ordering::SeqCst) {
            return;
        }
        let (lock, cv) = &self.gone;
        let g = lock.lock().unwrap();
        let _ = cv.wait_timeout_while(g, grace, |gone| !*gone);
    }

    fn emit(&self, event: &str, payload: Value) {
        self.report.sink.emit(event, payload);
    }
}

/// What we tell servers we can do: the app's client capabilities, so a
/// server behaves the same whichever machine runs it.
fn capabilities() -> Value {
    json!({
        "textDocument": {
            "definition": {},
            "publishDiagnostics": {},
            "references": {},
            "hover": { "contentFormat": ["markdown", "plaintext"] },
            "completion": { "completionItem": {
                "snippetSupport": false,
                "documentationFormat": ["markdown", "plaintext"],
            }},
            "signatureHelp": { "signatureInformation": {
                "documentationFormat": ["markdown", "plaintext"],
                "parameterInformation": { "labelOffsetSupport": true },
            }},
            "codeAction": {
                "codeActionLiteralSupport": { "codeActionKind": { "valueSet": [
                    "", "quickfix", "refactor", "refactor.extract",
                    "refactor.inline", "refactor.rewrite", "source",
                    "source.organizeImports", "source.fixAll",
                ]}},
                "resolveSupport": { "properties": ["edit"] },
                "dataSupport": true,
                "isPreferredSupport": true,
            },
            "rename": { "prepareSupport": true },
            "formatting": {},
            "rangeFormatting": {},
            "documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
        },
        "workspace": {
            "applyEdit": true,
            "workspaceEdit": { "documentChanges": true },
            "executeCommand": {},
        },
    })
}

/// One Content-Length frame's body, or None at EOF (or a torn frame, which
/// is EOF for our purposes). Other header lines are skipped, and an empty
/// body is retried.
fn read_frame(r: &mut impl BufRead) -> Option<Vec<u8>> {
    loop {
        let mut len = 0usize;
        loop {
            let mut line = String::new();
            match r.read_line(&mut line) {
                Ok(0) | Err(_) => return None,
                Ok(_) => {}
            }
            let t = line.trim();
            if t.is_empty() {
                break;
            }
            if let Some(v) = t.strip_prefix("Content-Length:") {
                len = v.trim().parse().unwrap_or(0);
            }
        }
        if len == 0 {
            continue;
        }
        let mut buf = vec![0u8; len];
        return r.read_exact(&mut buf).ok().map(|_| buf);
    }
}

/// Stdout loop: route responses to their waiting request, stub-answer
/// server-initiated requests, forward diagnostics, drop the rest (progress,
/// logs).
fn reader_loop(server: Arc<Server>, reader: impl Read) {
    let mut r = BufReader::new(reader);
    loop {
        let Some(buf) = read_frame(&mut r) else {
            server.on_eof();
            return;
        };
        let Ok(msg) = serde_json::from_slice::<Value>(&buf) else { continue };
        let method = msg.get("method").and_then(Value::as_str);
        match (msg.get("id").cloned(), method) {
            (Some(id), Some(method)) => {
                // workspace/configuration wants one entry per item asked
                // for; workspace/applyEdit carries a command-only code
                // action's changes, which only the frontend (owner of the
                // open buffers) can apply, so it is answered applied and
                // handed over; anything else is fine with null.
                let result = match method {
                    "workspace/configuration" => {
                        let n = msg.pointer("/params/items").and_then(Value::as_array).map_or(1, Vec::len);
                        json!(vec![Value::Null; n])
                    }
                    "workspace/applyEdit" => match msg.pointer("/params/edit") {
                        Some(edit) => {
                            server.emit("lsp://apply-edit", edit.clone());
                            json!({ "applied": true })
                        }
                        None => json!({ "applied": false }),
                    },
                    _ => Value::Null,
                };
                let _ = server.send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            }
            (Some(id), None) => {
                if let Some(tx) = id.as_i64().and_then(|id| server.pending.lock().unwrap().remove(&id)) {
                    let _ = tx.send(msg);
                }
            }
            (None, Some("textDocument/publishDiagnostics")) => {
                if let Some(uri) = msg.pointer("/params/uri").and_then(Value::as_str) {
                    let diagnostics = msg.pointer("/params/diagnostics").cloned().unwrap_or_else(|| json!([]));
                    server.emit("lsp://diagnostics", json!({ "path": from_uri(uri), "diagnostics": diagnostics }));
                }
            }
            _ => {}
        }
    }
}

// --- URIs and results -----------------------------------------------------------

fn to_uri(path: &str) -> String {
    let mut s = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'.' | b'_' | b'~' => s.push(b as char),
            _ => s.push_str(&format!("%{b:02X}")),
        }
    }
    s
}

fn from_uri(uri: &str) -> String {
    let p = uri.strip_prefix("file://").unwrap_or(uri);
    let bytes = p.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Location | Location[] | LocationLink[] | null → [{ path, line,
/// character, endLine, endCharacter }] (0-based, UTF-16 units).
fn normalize(result: Value) -> Vec<Value> {
    let items = match result {
        Value::Array(a) => a,
        Value::Null => vec![],
        v => vec![v],
    };
    items
        .into_iter()
        .filter_map(|loc| {
            let uri = loc.get("uri").or_else(|| loc.get("targetUri"))?.as_str()?;
            let range = loc
                .get("range")
                .or_else(|| loc.get("targetSelectionRange"))
                .or_else(|| loc.get("targetRange"))?;
            let at = |p: &str| range.pointer(p).and_then(Value::as_u64);
            let line = at("/start/line").unwrap_or(0);
            let character = at("/start/character").unwrap_or(0);
            Some(json!({
                "path": from_uri(uri),
                "line": line,
                "character": character,
                "endLine": at("/end/line").unwrap_or(line),
                "endCharacter": at("/end/character").unwrap_or(character),
            }))
        })
        .collect()
}
