// Minimal LSP client for the editor's go-to-definition. One server process
// per (launch command, workspace root), spawned from whatever the user has
// installed (ui/src/lsp.js resolves the command — a PATH binary or `bun x`).
// Nothing is bundled with the app; a missing/broken server just means the
// caller falls back to the text-search tier.
//
// Scope is deliberately small: initialize, full-text document sync, and the
// requests the editor speaks — textDocument/definition, hover, completion,
// references, signatureHelp and codeAction (plus codeAction/resolve and
// workspace/executeCommand, which are how most servers actually deliver a
// quick fix). Server-pushed textDocument/publishDiagnostics notifications are
// forwarded to the webview as `lsp://diagnostics` events, and server-initiated
// workspace/applyEdit as `lsp://apply-edit`; other server-initiated requests
// get stub replies so chatty servers (rust-analyzer's progress/config traffic)
// don't stall.
//
// State is reported, not just kept: every transition a server makes —
// spawned, handshake done, gone, or never started — is written to a status
// book keyed the way the server map is (`command@root`) and emitted to the
// webview as `lsp://status` { key, state, detail? }. The status-bar chip
// (ui/src/lspStatusUi.js) paints from those; `lsp_status` answers the same
// record on demand so a freshly opened editor needn't wait for an event.
// Without this, a completion that never comes looks identical whether the
// server is missing, still indexing, or dead.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::nav;

pub struct Server {
    child: Mutex<Child>,
    writer: Mutex<ChildStdin>,
    pending: Mutex<HashMap<i64, tokio::sync::oneshot::Sender<Value>>>,
    next_id: AtomicI64,
    // uri -> version of docs we've sent didOpen for (full-sync didChange after).
    opened: Mutex<HashMap<String, i64>>,
    // Serializes the initialize handshake; true once the server is ready.
    init: tokio::sync::Mutex<bool>,
    alive: AtomicBool,
    // Set by kill(): the reader loop's EOF is then ours, not a crash, and is
    // not reported as one (a restart would otherwise flash "crashed").
    killed: AtomicBool,
    // Where this server reports: its map key, the shared book, and the app
    // to emit through (None under test).
    key: String,
    book: StatusBook,
    app: Option<AppHandle>,
}

/// The states a server passes through, in the words the webview's reducer
/// (ui/src/lspStatus.js nextState) reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerStatus {
    Starting,
    Ready,
    Exited,
    Failed,
}

impl ServerStatus {
    fn word(self) -> &'static str {
        match self {
            ServerStatus::Starting => "starting",
            ServerStatus::Ready => "ready",
            ServerStatus::Exited => "exited",
            ServerStatus::Failed => "failed",
        }
    }
}

/// The lsp://status payload: `detail` only when there is a reason to give
/// (a spawn error, a handshake timeout), so the reducer can treat its
/// presence as meaning something.
fn status_payload(key: &str, state: ServerStatus, detail: Option<&str>) -> Value {
    let mut v = json!({"key": key, "state": state.word()});
    if let Some(d) = detail {
        v["detail"] = json!(d);
    }
    v
}

/// Last reported status per launch key. Shared (Arc) between the state the
/// commands see and every Server, whose reader thread reports through it.
#[derive(Clone, Default)]
pub struct StatusBook(Arc<Mutex<HashMap<String, Value>>>);

impl StatusBook {
    /// Record and, given an app, emit. The record is written before the
    /// emit so a `lsp_status` racing the event reads the newer state.
    fn set(&self, app: Option<&AppHandle>, key: &str, state: ServerStatus, detail: Option<&str>) {
        let payload = status_payload(key, state, detail);
        self.0.lock().unwrap().insert(key.to_string(), payload.clone());
        if let Some(app) = app {
            crate::web::emit_all(app, "lsp://status", payload);
        }
    }

    fn get(&self, key: &str) -> Option<Value> {
        self.0.lock().unwrap().get(key).cloned()
    }
}

#[derive(Default)]
pub struct LspState {
    servers: Mutex<HashMap<String, Arc<Server>>>,
    book: StatusBook,
}

fn to_uri(path: &str) -> String {
    let mut s = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'.' | b'_' | b'~' => {
                s.push(b as char)
            }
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

impl Server {
    fn send(&self, v: &Value) -> Result<(), String> {
        let body = v.to_string();
        let mut w = self.writer.lock().unwrap();
        write!(w, "Content-Length: {}\r\n\r\n{}", body.len(), body)
            .and_then(|_| w.flush())
            .map_err(|e| {
                self.alive.store(false, Ordering::SeqCst);
                e.to_string()
            })
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        match tokio::time::timeout(Duration::from_secs(12), rx).await {
            Ok(Ok(msg)) => {
                if let Some(err) = msg.get("error") {
                    Err(err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("lsp error")
                        .to_string())
                } else {
                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                }
            }
            _ => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("{method} timed out"))
            }
        }
    }

    /// Run the initialize handshake once; concurrent callers wait on the lock.
    /// Ok(true) when this call did the handshake — the one moment the server
    /// became ready, which ready_server reports.
    async fn ensure_init(&self, root: &str) -> Result<bool, String> {
        let mut done = self.init.lock().await;
        if *done {
            return Ok(false);
        }
        let name = root.rsplit('/').next().unwrap_or("workspace");
        self.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": to_uri(root),
                "workspaceFolders": [{"uri": to_uri(root), "name": name}],
                "capabilities": {
                    "textDocument": {
                        "definition": {},
                        "publishDiagnostics": {},
                        "references": {},
                        "hover": {"contentFormat": ["markdown", "plaintext"]},
                        "completion": {"completionItem": {
                            "snippetSupport": false,
                            "documentationFormat": ["markdown", "plaintext"],
                        }},
                        "signatureHelp": {"signatureInformation": {
                            "documentationFormat": ["markdown", "plaintext"],
                            // Offsets, not substrings: a parameter label given
                            // as [start, end] into the signature label is
                            // unambiguous when the same token repeats.
                            "parameterInformation": {"labelOffsetSupport": true},
                        }},
                        // Literal support is what makes servers return
                        // CodeAction objects (with an edit or a command)
                        // instead of the legacy bare-Command shape.
                        // resolveSupport + dataSupport let a server defer the
                        // expensive `edit` until the user picks the action.
                        "codeAction": {
                            "codeActionLiteralSupport": {"codeActionKind": {"valueSet": [
                                "", "quickfix", "refactor", "refactor.extract",
                                "refactor.inline", "refactor.rewrite", "source",
                                "source.organizeImports", "source.fixAll",
                            ]}},
                            "resolveSupport": {"properties": ["edit"]},
                            "dataSupport": true,
                            "isPreferredSupport": true,
                        },
                        // prepareSupport is what lets a server tell us where
                        // the identifier actually starts before we prompt —
                        // without it the prompt has nothing to prefill.
                        "rename": {"prepareSupport": true},
                        "formatting": {},
                        "rangeFormatting": {},
                        // Hierarchical is what makes a server send
                        // DocumentSymbol[] (with children and a
                        // selectionRange) for the outline; without it every
                        // server falls back to the flat SymbolInformation[]
                        // shape, which symbols.js also accepts but has to
                        // re-nest by guesswork.
                        "documentSymbol": {"hierarchicalDocumentSymbolSupport": true},
                    },
                    // A command-only code action lands its changes by the
                    // server calling workspace/applyEdit back at us — declaring
                    // it is what makes executeCommand do anything at all.
                    "workspace": {
                        "applyEdit": true,
                        "workspaceEdit": {"documentChanges": true},
                        "executeCommand": {},
                    },
                },
            }),
        )
        .await?;
        self.send(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))?;
        *done = true;
        Ok(true)
    }

    /// Push the buffer's current text (didOpen first time, full didChange
    /// after) so definitions reflect unsaved edits, not the last autosave.
    fn sync_doc(&self, path: &str, lang_id: &str, text: &str) -> Result<(), String> {
        let uri = to_uri(path);
        let mut opened = self.opened.lock().unwrap();
        match opened.get_mut(&uri) {
            Some(v) => {
                *v += 1;
                let msg = json!({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
                    "textDocument": {"uri": uri, "version": *v},
                    "contentChanges": [{"text": text}],
                }});
                drop(opened);
                self.send(&msg)
            }
            None => {
                opened.insert(uri.clone(), 1);
                let msg = json!({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {
                    "textDocument": {"uri": uri, "languageId": lang_id, "version": 1, "text": text},
                }});
                drop(opened);
                self.send(&msg)
            }
        }
    }

    pub fn kill(&self) {
        // Order matters: the reader thread checks `killed` when the pipe
        // closes, which kill() is about to make happen.
        self.killed.store(true, Ordering::SeqCst);
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.child.lock().unwrap().kill();
    }

    /// The pipe closed under the reader: wake every waiter, and say so —
    /// unless we closed it ourselves, in which case whoever killed it is
    /// already telling the story (a restart's `starting`, or app exit).
    fn on_eof(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.pending.lock().unwrap().clear(); // wakes waiters with an error
        if !self.killed.load(Ordering::SeqCst) {
            self.book.set(self.app.as_ref(), &self.key, ServerStatus::Exited, None);
        }
    }
}

/// Stdout loop: parse Content-Length frames, route responses to their waiting
/// request, stub-answer server-initiated requests, forward diagnostics
/// notifications to the webview, drop the rest (progress, logs).
fn reader_loop(server: Arc<Server>, stdout: std::process::ChildStdout, app: Option<AppHandle>) {
    let mut r = BufReader::new(stdout);
    loop {
        let mut len = 0usize;
        loop {
            let mut line = String::new();
            match r.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    server.on_eof();
                    return;
                }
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
        if r.read_exact(&mut buf).is_err() {
            server.on_eof();
            return;
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&buf) else { continue };
        let id = msg.get("id").cloned();
        let is_request = msg.get("method").is_some();
        match (id, is_request) {
            (Some(id), true) => {
                // Server asked us something. workspace/configuration wants one
                // entry per requested item; workspace/applyEdit carries the
                // actual changes of a command-only code action; everything
                // else is fine with null.
                let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
                let result = match method {
                    "workspace/configuration" => {
                        let n = msg
                            .pointer("/params/items")
                            .and_then(|i| i.as_array())
                            .map_or(1, |a| a.len());
                        json!(vec![Value::Null; n])
                    }
                    "workspace/applyEdit" => {
                        // Hand the WorkspaceEdit to the webview, which owns
                        // open buffers and is the only side that can apply one
                        // without clobbering unsaved edits. We answer applied
                        // before it lands: the reply is synchronous from the
                        // server's point of view, and a server that believes
                        // an edit applied when the user has since closed the
                        // file is a far smaller problem than a stalled server.
                        if let (Some(app), Some(edit)) =
                            (app.as_ref(), msg.pointer("/params/edit"))
                        {
                            crate::web::emit_all(app, "lsp://apply-edit", edit.clone());
                            json!({"applied": true})
                        } else {
                            json!({"applied": false})
                        }
                    }
                    _ => Value::Null,
                };
                let _ = server.send(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
            }
            (Some(id), false) => {
                if let Some(id) = id.as_i64() {
                    if let Some(tx) = server.pending.lock().unwrap().remove(&id) {
                        let _ = tx.send(msg);
                    }
                }
            }
            _ => {
                // Notification. publishDiagnostics goes to the webview keyed
                // by local path; progress/log traffic is dropped.
                if msg.get("method").and_then(|m| m.as_str())
                    == Some("textDocument/publishDiagnostics")
                {
                    if let (Some(app), Some(uri)) = (
                        app.as_ref(),
                        msg.pointer("/params/uri").and_then(|u| u.as_str()),
                    ) {
                        crate::web::emit_all(
                            app,
                            "lsp://diagnostics",
                            json!({
                                "path": from_uri(uri),
                                "diagnostics": msg
                                    .pointer("/params/diagnostics")
                                    .cloned()
                                    .unwrap_or_else(|| json!([])),
                            }),
                        );
                    }
                }
            }
        }
    }
}

/// Spawn `cmd` in `root`. Reports `starting` on success and `failed` (with
/// the reason — most often "<bin> not found") when it can't; the caller
/// still gets the Err for its own reply.
fn spawn_server(
    cmd: &[String],
    root: &str,
    app: Option<AppHandle>,
    book: &StatusBook,
) -> Result<Arc<Server>, String> {
    let key = format!("{}@{root}", cmd.join(" "));
    match spawn_child(cmd, root, app.clone(), book, &key) {
        Ok(server) => {
            book.set(app.as_ref(), &key, ServerStatus::Starting, None);
            Ok(server)
        }
        Err(e) => {
            book.set(app.as_ref(), &key, ServerStatus::Failed, Some(&e));
            Err(e)
        }
    }
}

fn spawn_child(
    cmd: &[String],
    root: &str,
    app: Option<AppHandle>,
    book: &StatusBook,
    key: &str,
) -> Result<Arc<Server>, String> {
    // "xcrun:tool" launches through the Xcode toolchain; anything else is
    // resolved against the widened search dirs (GUI PATH misses brew/bun).
    let (program, extra): (std::path::PathBuf, Vec<&str>) =
        if let Some(tool) = cmd[0].strip_prefix("xcrun:") {
            ("/usr/bin/xcrun".into(), vec![tool])
        } else {
            let p = nav::resolve_bin(&cmd[0]).ok_or_else(|| format!("{} not found", cmd[0]))?;
            (p, vec![])
        };
    let path_env = std::env::join_paths(nav::search_dirs())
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
        writer: Mutex::new(stdin),
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicI64::new(1),
        opened: Mutex::new(HashMap::new()),
        init: tokio::sync::Mutex::new(false),
        alive: AtomicBool::new(true),
        killed: AtomicBool::new(false),
        key: key.to_string(),
        book: book.clone(),
        app: app.clone(),
    });
    let reader_server = server.clone();
    std::thread::spawn(move || reader_loop(reader_server, stdout, app));
    Ok(server)
}

fn get_or_spawn(
    state: &LspState,
    key: &str,
    cmd: &[String],
    root: &str,
    app: Option<AppHandle>,
) -> Result<Arc<Server>, String> {
    let mut map = state.servers.lock().unwrap();
    if let Some(s) = map.get(key) {
        if s.alive.load(Ordering::SeqCst) {
            return Ok(s.clone());
        }
        map.remove(key); // died — reap and respawn below
    }
    let server = spawn_server(cmd, root, app, &state.book)?;
    map.insert(key.to_string(), server.clone());
    Ok(server)
}

/// Spawn/reuse the server for `cmd`@`root` and hand back the live handle. The
/// initialize handshake is idempotent, so every entry point can call this.
/// The handshake's outcome is reported: `ready` the once it completes,
/// `failed` when it doesn't (a timeout is the usual shape — a server that
/// starts but never answers is, to the user, exactly as absent as one that
/// didn't start).
async fn ready_server(
    state: &LspState,
    app: AppHandle,
    root: &str,
    cmd: &[String],
) -> Result<Arc<Server>, String> {
    if cmd.is_empty() {
        return Err("no server command".into());
    }
    let key = format!("{}@{root}", cmd.join(" "));
    let server = get_or_spawn(state, &key, cmd, root, Some(app.clone()))?;
    match server.ensure_init(root).await {
        Ok(true) => state.book.set(Some(&app), &key, ServerStatus::Ready, None),
        Ok(false) => {}
        Err(e) => {
            state.book.set(Some(&app), &key, ServerStatus::Failed, Some(&e));
            return Err(e);
        }
    }
    Ok(server)
}

/// The last reported state for `cmd`@`root` — { key, state, detail? } — or
/// null when nothing has ever been spawned under that key. What the status
/// chip paints from on open, ahead of any event.
#[tauri::command]
pub async fn lsp_status(
    state: State<'_, LspState>,
    root: String,
    cmd: Vec<String>,
) -> Result<Value, String> {
    let key = format!("{}@{root}", cmd.join(" "));
    Ok(state.book.get(&key).unwrap_or(Value::Null))
}

/// Spawn and initialize `cmd`@`root` now, without waiting for the first
/// request to need it — so the chip can show the server coming up as the
/// file opens, and the first completion finds it already warm. Idempotent
/// against a live server. The reply is the status record; the transitions
/// arrive as events on the way.
#[tauri::command]
pub async fn lsp_start(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    cmd: Vec<String>,
) -> Result<Value, String> {
    let key = format!("{}@{root}", cmd.join(" "));
    let _ = ready_server(&state, app, &root, &cmd).await;
    Ok(state.book.get(&key).unwrap_or(Value::Null))
}

/// Kill whatever is running under `cmd`@`root` and start it afresh. The
/// kill is silent (see kill / on_eof), so the only events are the new
/// server's `starting` and `ready` — or its `failed`.
#[tauri::command]
pub async fn lsp_restart(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    cmd: Vec<String>,
) -> Result<Value, String> {
    let key = format!("{}@{root}", cmd.join(" "));
    if let Some(old) = state.servers.lock().unwrap().remove(&key) {
        old.kill();
    }
    let _ = ready_server(&state, app, &root, &cmd).await;
    Ok(state.book.get(&key).unwrap_or(Value::Null))
}

/// Sync the live buffer, then issue `method` with `params` — the caller's
/// params get `textDocument` filled in, since every one of these is about the
/// file we just synced. The shared spine of the document-scoped commands.
#[allow(clippy::too_many_arguments)]
async fn doc_request_params(
    state: &LspState,
    app: AppHandle,
    method: &str,
    root: &str,
    path: &str,
    lang_id: &str,
    cmd: &[String],
    text: &str,
    mut params: Value,
) -> Result<Value, String> {
    let server = ready_server(state, app, root, cmd).await?;
    server.sync_doc(path, lang_id, text)?;
    params["textDocument"] = json!({"uri": to_uri(path)});
    server.request(method, params).await
}

/// The position-based case: definition / hover / completion / signatureHelp.
#[allow(clippy::too_many_arguments)]
async fn doc_request(
    state: &LspState,
    app: AppHandle,
    method: &str,
    root: &str,
    path: &str,
    lang_id: &str,
    cmd: &[String],
    line: u32,
    character: u32,
    text: &str,
) -> Result<Value, String> {
    doc_request_params(
        state, app, method, root, path, lang_id, cmd, text,
        json!({"position": {"line": line, "character": character}}),
    )
    .await
}

/// Location | Location[] | LocationLink[] | null → [{ path, line, character,
/// endLine, endCharacter }] (0-based, UTF-16 characters, LSP's default
/// encoding). Definition callers use the start alone; the references list
/// needs the end too, to highlight the matched span in its preview line.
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
            let line = range.pointer("/start/line").and_then(|l| l.as_u64()).unwrap_or(0);
            let character =
                range.pointer("/start/character").and_then(|c| c.as_u64()).unwrap_or(0);
            Some(json!({
                "path": from_uri(uri),
                "line": line,
                "character": character,
                "endLine": range.pointer("/end/line").and_then(|l| l.as_u64()).unwrap_or(line),
                "endCharacter": range
                    .pointer("/end/character")
                    .and_then(|c| c.as_u64())
                    .unwrap_or(character),
            }))
        })
        .collect()
}

/// Semantic go-to-definition. `cmd` is the launch command the UI resolved
/// (["rust-analyzer"], ["bun","x","typescript-language-server","--stdio"], …);
/// `text` is the live buffer. Errors just mean "use the text-search tier".
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_definition(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Vec<Value>, String> {
    // DEGRADE for remote anchors. A remote LSP would mean running the language
    // server on the host over an `exec_stream` channel (resolve via `"$SHELL"
    // -lc '<server> …'` so the remote PATH/toolchain applies) and speaking the
    // same JSON-RPC over the channel's stdio with remote file URIs — the Server
    // model here is bound to a local std::process::Child, so that's a larger
    // change than this phase takes on. Returning an empty result makes the
    // editor fall back to the nav.rs grep-based find_definition, which already
    // works over SFTP for remote files.
    // TODO(ssh): wire a persistent remote LSP server (channel-backed Server
    // variant + initialize handshake) for semantic go-to-definition on remote.
    if conn.is_some() {
        return Ok(vec![]);
    }
    let result = doc_request(
        &state, app, "textDocument/definition",
        &root, &path, &lang_id, &cmd, line, character, &text,
    )
    .await?;
    Ok(normalize(result))
}

/// textDocument/hover at a position. Returns the raw Hover result (the UI
/// extracts markdown via lspMap.js), Null when the anchor is remote.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_hover(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request(
        &state, app, "textDocument/hover",
        &root, &path, &lang_id, &cmd, line, character, &text,
    )
    .await
}

/// textDocument/completion at a position. Returns the raw CompletionItem[] /
/// CompletionList (mapped to CM options in lspMap.js), Null when remote.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_completion(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request(
        &state, app, "textDocument/completion",
        &root, &path, &lang_id, &cmd, line, character, &text,
    )
    .await
}

/// textDocument/references at a position → every use of the symbol, including
/// its declaration. Same normalized shape as lsp_definition; empty when remote
/// (there is no text-search tier for this one, so the panel says so).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_references(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Vec<Value>, String> {
    if conn.is_some() {
        return Ok(vec![]);
    }
    let result = doc_request_params(
        &state, app, "textDocument/references",
        &root, &path, &lang_id, &cmd, &text,
        json!({
            "position": {"line": line, "character": character},
            "context": {"includeDeclaration": true},
        }),
    )
    .await?;
    Ok(normalize(result))
}

/// textDocument/signatureHelp at a position. Raw SignatureHelp (lspMap.js
/// picks the active signature and parameter out of it), Null when remote.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_signature_help(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request(
        &state, app, "textDocument/signatureHelp",
        &root, &path, &lang_id, &cmd, line, character, &text,
    )
    .await
}

/// textDocument/codeAction over a range. `diagnostics` is the subset of the
/// file's published diagnostics that overlap the range — servers key their
/// quick fixes off those, and an empty context yields refactors only.
/// Returns the raw (CodeAction | Command)[] for lspMap.js to sort out.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_code_action(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    start_line: u32,
    start_character: u32,
    end_line: u32,
    end_character: u32,
    diagnostics: Vec<Value>,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request_params(
        &state, app, "textDocument/codeAction",
        &root, &path, &lang_id, &cmd, &text,
        json!({
            "range": {
                "start": {"line": start_line, "character": start_character},
                "end": {"line": end_line, "character": end_character},
            },
            "context": {"diagnostics": diagnostics},
        }),
    )
    .await
}

/// textDocument/prepareRename — "can this position be renamed, and what is
/// the span". Servers that don't implement it error, and lspMap.js's caller
/// reads that as "go ahead": rename predates prepareRename, and refusing on
/// its absence would disable the feature for every older server.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_prepare_rename(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request(
        &state, app, "textDocument/prepareRename",
        &root, &path, &lang_id, &cmd, line, character, &text,
    )
    .await
}

/// textDocument/rename — the WorkspaceEdit that renames the symbol at a
/// position to `new_name`, across every file the server knows about. The reply
/// goes to workspaceEdit.js unchanged; applying it is editor.js's job, and it
/// is the same path a code action's edit takes.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_rename(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    line: u32,
    character: u32,
    new_name: String,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request_params(
        &state, app, "textDocument/rename",
        &root, &path, &lang_id, &cmd, &text,
        json!({
            "position": {"line": line, "character": character},
            "newName": new_name,
        }),
    )
    .await
}

/// textDocument/formatting — TextEdit[] for the whole buffer. `tab_size` and
/// `insert_spaces` come from the editor's own settings, so a format matches
/// the indentation the user is already typing rather than the server's guess.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_formatting(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    tab_size: u32,
    insert_spaces: bool,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request_params(
        &state, app, "textDocument/formatting",
        &root, &path, &lang_id, &cmd, &text,
        json!({
            "options": {
                "tabSize": tab_size,
                "insertSpaces": insert_spaces,
                // Widely honoured and almost always wanted; a formatter that
                // leaves trailing whitespace behind isn't formatting.
                "trimTrailingWhitespace": true,
                "insertFinalNewline": true,
            },
        }),
    )
    .await
}

/// codeAction/resolve — fill in the `edit` a server deferred at list time.
/// The action goes back exactly as it arrived (its opaque `data` is what the
/// server keys the resolve off).
#[tauri::command]
pub async fn lsp_code_action_resolve(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    cmd: Vec<String>,
    action: Value,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    let server = ready_server(&state, app, &root, &cmd).await?;
    server.request("codeAction/resolve", action).await
}

/// workspace/executeCommand — how a command-only code action runs. The changes
/// come back out-of-band, as a server-initiated workspace/applyEdit that the
/// reader loop forwards to the webview as `lsp://apply-edit`.
#[tauri::command]
pub async fn lsp_execute_command(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    cmd: Vec<String>,
    command: String,
    arguments: Vec<Value>,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    let server = ready_server(&state, app, &root, &cmd).await?;
    server
        .request(
            "workspace/executeCommand",
            json!({"command": command, "arguments": arguments}),
        )
        .await
}

// --- Symbol navigation (⌘⇧O, breadcrumbs) ----------------------------------
// Kept as one block at the end so it merges cleanly beside the other LSP
// work landing in this file.

/// textDocument/documentSymbol — the file's outline. Returns the raw reply,
/// either DocumentSymbol[] (hierarchical; what the capability above asks
/// for) or SymbolInformation[] (flat; what older servers send regardless),
/// Null when the anchor is remote. No normalizing here: ui/src/symbols.js
/// handles both shapes against the live buffer, where the offsets are.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lsp_document_symbols(
    app: AppHandle,
    state: State<'_, LspState>,
    root: String,
    path: String,
    lang_id: String,
    cmd: Vec<String>,
    text: String,
    conn: Option<crate::ssh::SshConn>,
) -> Result<Value, String> {
    if conn.is_some() {
        return Ok(Value::Null);
    }
    doc_request_params(
        &state, app, "textDocument/documentSymbol",
        &root, &path, &lang_id, &cmd, &text,
        json!({}),
    )
    .await
}

// --- end symbol navigation --------------------------------------------------

/// Kill all live servers (app exit).
pub fn shutdown(state: &LspState) {
    for (_, s) in state.servers.lock().unwrap().drain() {
        s.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// End-to-end through a real server via the bun x launch path. tsserver
    /// needs a workspace `typescript` (peer dep), as real TS projects have —
    /// so the fixture is a temp workspace with one installed via bun.
    #[tokio::test(flavor = "multi_thread")]
    async fn definition_via_bun_tsserver() {
        let Some(bun) = nav::resolve_bin("bun") else {
            eprintln!("skipping: bun not installed");
            return;
        };
        let dir = std::env::temp_dir().join(format!("termhut-lsp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let installed = Command::new(&bun)
            // Pinned to 5.x: typescript-language-server needs classic tsserver,
            // which the TS 7 (tsgo) package no longer ships.
            .args(["add", "typescript@5"])
            .current_dir(&dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !installed {
            eprintln!("skipping: bun add typescript failed (offline?)");
            return;
        }
        let root = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let path = format!("{root}/main.ts");
        let text = "export function greet(name: string): string {\n  return `hi ${name}`;\n}\nconst x = greet(\"hut\");\n";
        std::fs::write(&path, text).unwrap();

        let cmd: Vec<String> = ["bun", "x", "typescript-language-server", "--stdio"]
            .map(String::from)
            .to_vec();
        let book = StatusBook::default();
        let ssh = crate::ssh::SshManager::default();
        let target = Target { root: &root, cmd: &cmd, conn: None, ssh: &ssh };
        let server = spawn_server(&target, None, &book).unwrap();
        assert_eq!(book.get(&server.key).unwrap()["state"], "starting");
        assert!(server.ensure_init(&root).await.unwrap());
        server.sync_doc(&path, "typescript", text).unwrap();
        // Definition of `greet` at its call on line 3 → its declaration, line 0.
        let result = server
            .request(
                "textDocument/definition",
                json!({
                    "textDocument": {"uri": to_uri(&path)},
                    "position": {"line": 3, "character": 11},
                }),
            )
            .await
            .unwrap();
        let hits = normalize(result);
        server.kill();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!hits.is_empty(), "tsserver returned no definition");
        assert!(hits[0]["path"].as_str().unwrap().ends_with("main.ts"));
        assert_eq!(hits[0]["line"].as_u64(), Some(0));
        assert_eq!(hits[0]["character"].as_u64(), Some(16)); // start of `greet`
    }

    #[test]
    fn uri_roundtrip() {
        let p = "/Users/dr hütson/src/a.js";
        assert_eq!(from_uri(&to_uri(p)), p);
        assert_eq!(from_uri("file:///a/b%20c.rs"), "/a/b c.rs");
    }

    // --- The transport, without a process or a host ------------------------

    /// One JSON-RPC frame onto a pipe, the way a server writes it.
    fn frame(w: &mut impl Write, v: Value) {
        let body = v.to_string();
        write!(w, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        w.flush().unwrap();
    }

    fn next_msg(r: &mut impl BufRead) -> Option<Value> {
        read_frame(r).and_then(|b| serde_json::from_slice(&b).ok())
    }

    /// Two pipes make a server: what we write it reads, what it writes we
    /// read. Returns our ends (reader, writer) and its ends (reader, writer).
    fn pipe_pair() -> (std::io::PipeReader, std::io::PipeWriter, std::io::PipeReader, std::io::PipeWriter)
    {
        let (our_rx, their_tx) = std::io::pipe().unwrap();
        let (their_rx, our_tx) = std::io::pipe().unwrap();
        (our_rx, our_tx, their_rx, their_tx)
    }

    /// Spin until the reader thread has seen EOF (kill is asynchronous from
    /// the reader's point of view).
    fn wait_dead(server: &Server) {
        for _ in 0..200 {
            if !server.alive.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("reader never saw EOF");
    }

    /// The whole client, over an in-process pipe pair standing in for a
    /// process or an ssh channel: the handshake completes, a notification
    /// the server pushes is forwarded with its uri turned into a path, a
    /// request's answer reaches its waiter, a server-initiated request gets
    /// its stub reply, and our own kill is silent (no `exited`).
    #[tokio::test(flavor = "multi_thread")]
    async fn handshake_over_fake_transport() {
        let (our_rx, our_tx, their_rx, their_tx) = pipe_pair();
        let fake = std::thread::spawn(move || {
            let mut r = BufReader::new(their_rx);
            let mut w = their_tx;
            let init = next_msg(&mut r).expect("initialize");
            assert_eq!(init["method"], "initialize");
            assert_eq!(init["params"]["rootUri"], "file:///srv/app");
            assert_eq!(init["params"]["workspaceFolders"][0]["name"], "app");
            frame(&mut w, json!({"jsonrpc": "2.0", "id": init["id"], "result": {"capabilities": {}}}));
            assert_eq!(next_msg(&mut r).expect("initialized")["method"], "initialized");
            frame(&mut w, json!({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {
                "uri": "file:///srv/app/main%20file.rs", "diagnostics": [{"message": "boom"}],
            }}));
            let hover = next_msg(&mut r).expect("hover");
            assert_eq!(hover["method"], "textDocument/hover");
            frame(&mut w, json!({"jsonrpc": "2.0", "id": hover["id"], "result": {"contents": "doc"}}));
            frame(&mut w, json!({"jsonrpc": "2.0", "id": "s1", "method": "workspace/configuration",
                "params": {"items": [{}, {}]}}));
            let cfg = next_msg(&mut r).expect("stub reply");
            assert_eq!(cfg["id"], "s1");
            assert_eq!(cfg["result"], json!([null, null]));
            // Then nothing until our end closes — that EOF is the kill.
            assert!(next_msg(&mut r).is_none());
        });

        let book = StatusBook::default();
        let key = "fake@/srv/app";
        let server = Server::over(
            Transport::Pipe { write: Mutex::new(Some(our_tx)) },
            Box::new(our_rx),
            key,
            &book,
            None,
        );
        assert!(server.ensure_init("/srv/app").await.unwrap());
        assert!(!server.ensure_init("/srv/app").await.unwrap()); // once
        let hover = server.request("textDocument/hover", json!({})).await.unwrap();
        assert_eq!(hover["contents"], "doc");
        // Same pipe, in order: the diagnostics came before hover's answer.
        assert_eq!(
            server.emitted(),
            vec![(
                "lsp://diagnostics".to_string(),
                json!({"path": "/srv/app/main file.rs", "diagnostics": [{"message": "boom"}]}),
            )]
        );
        book.set(None, key, ServerStatus::Ready, None);
        server.kill();
        fake.join().unwrap();
        wait_dead(&server);
        assert_eq!(book.get(key).unwrap()["state"], "ready", "our own close is not an exit");
    }

    /// A server that dies under us: the waiter fails at once rather than
    /// waiting out the request timeout, and the book says `exited`.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_server_that_dies_mid_handshake_reports_exited() {
        let (our_rx, our_tx, their_rx, their_tx) = pipe_pair();
        let fake = std::thread::spawn(move || {
            let mut r = BufReader::new(their_rx);
            assert_eq!(next_msg(&mut r).unwrap()["method"], "initialize");
            drop(their_tx); // crashed before answering
        });
        let book = StatusBook::default();
        let key = "fake@/srv/app";
        let server = Server::over(
            Transport::Pipe { write: Mutex::new(Some(our_tx)) },
            Box::new(our_rx),
            key,
            &book,
            None,
        );
        let started = std::time::Instant::now();
        let err = server.ensure_init("/srv/app").await.unwrap_err();
        assert!(err.contains("exited"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(5), "waited out the timeout");
        fake.join().unwrap();
        wait_dead(&server);
        assert_eq!(book.get(key).unwrap()["state"], "exited");
    }

    // --- Remote launch -------------------------------------------------------

    /// The remote command: cd into the root, then a login shell (so the
    /// host's brew/bun/cargo PATH applies) running the server. `xcrun:` is the
    /// local Xcode lookup; on a remote it's the bare tool on PATH.
    #[test]
    fn remote_launch_cmd_shape() {
        assert_eq!(
            remote_launch_cmd(&["rust-analyzer".into()], "/srv/app"),
            "cd '/srv/app' && exec \"${SHELL:-/bin/sh}\" -lc 'rust-analyzer'"
        );
        assert_eq!(
            remote_launch_cmd(&["xcrun:clangd".into()], "/srv/app"),
            "cd '/srv/app' && exec \"${SHELL:-/bin/sh}\" -lc 'clangd'"
        );
    }

    /// Quoting proven the only way that counts: through a shell. Spaces, a
    /// single quote, a dollar and a backslash reach the program as the
    /// arguments they were, and it runs in the root — which has a quote in
    /// its name too.
    #[test]
    fn remote_launch_cmd_survives_a_shell() {
        let dir = std::env::temp_dir()
            .join(format!("termhut-lsp-quote-{}", std::process::id()))
            .join("it's a root");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let run = |cmd: &[&str]| {
            let cmd: Vec<String> = cmd.iter().map(|s| s.to_string()).collect();
            let out = Command::new("/bin/sh")
                .arg("-c")
                .arg(remote_launch_cmd(&cmd, &root))
                .env_remove("SHELL") // the `${SHELL:-/bin/sh}` fallback, not this machine's zsh
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap()
        };
        assert_eq!(
            run(&["printf", "%s\\n", "a b", "it's", "$X", "back\\slash"]),
            "a b\nit's\n$X\nback\\slash\n"
        );
        assert_eq!(run(&["pwd"]).trim_end(), root);
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    /// The remote probe is `command -v` under the same login shell the
    /// launch uses, so the answer and the launch agree on PATH.
    #[test]
    fn remote_probe_cmd_through_a_shell() {
        let ok = |bin: &str| {
            Command::new("/bin/sh")
                .arg("-c")
                .arg(remote_probe_cmd(bin))
                .env_remove("SHELL")
                .status()
                .unwrap()
                .success()
        };
        assert!(ok("sh"));
        assert!(ok("xcrun:sh"), "xcrun: is stripped on a remote");
        assert!(!ok("no-such-binary-termhut"));
        assert!(!ok("it's; touch /tmp/pwned"), "quoted, not interpolated");
    }

    /// The server map key: `cmd@root` locally, `cmd@user@host:port:root` over
    /// ssh — the connection's pool key, rendered the way ui/src/lspStatus.js
    /// launchKey renders it, so the chip's key is the one the backend reports
    /// under.
    #[test]
    fn server_key_includes_the_host() {
        let cmd = vec!["rust-analyzer".to_string()];
        assert_eq!(server_key(&cmd, "/srv/app", None), "rust-analyzer@/srv/app");
        let conn = crate::ssh::SshConn { host: "box".into(), user: Some("dr".into()), port: Some(2222) };
        assert_eq!(server_key(&cmd, "/srv/app", Some(&conn)), "rust-analyzer@dr@box:2222:/srv/app");
        let bare = crate::ssh::SshConn { host: "box".into(), user: None, port: None };
        assert_eq!(server_key(&cmd, "/srv/app", Some(&bare)), "rust-analyzer@@box:0:/srv/app");
    }

    /// The lsp://status payload the webview's reducer reads: the launch key,
    /// the state word, and a `detail` only when there is a reason to give.
    #[test]
    fn status_payload_shape() {
        let key = "rust-analyzer@/w/app";
        let p = status_payload(key, ServerStatus::Starting, None);
        assert_eq!(p, json!({"key": key, "state": "starting"}));
        assert!(p.get("detail").is_none());

        let p = status_payload(key, ServerStatus::Failed, Some("rust-analyzer not found"));
        assert_eq!(
            p,
            json!({"key": key, "state": "failed", "detail": "rust-analyzer not found"})
        );

        assert_eq!(status_payload(key, ServerStatus::Ready, None)["state"], "ready");
        assert_eq!(status_payload(key, ServerStatus::Exited, None)["state"], "exited");
    }

    /// The status book answers lsp_status: nothing for a key never seen, the
    /// last record otherwise — with no app handle, so no emit.
    #[test]
    fn status_book_records_last_state() {
        let book = StatusBook::default();
        assert_eq!(book.get("x@/r"), None);
        book.set(None, "x@/r", ServerStatus::Starting, None);
        book.set(None, "x@/r", ServerStatus::Failed, Some("boom"));
        assert_eq!(
            book.get("x@/r"),
            Some(json!({"key": "x@/r", "state": "failed", "detail": "boom"}))
        );
    }
}
