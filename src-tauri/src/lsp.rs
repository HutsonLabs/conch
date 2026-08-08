// Minimal LSP client for the editor's go-to-definition. One server process
// per (launch command, workspace root), spawned from whatever the user has
// installed (ui/src/lsp.js resolves the command — a PATH binary or `bun x`).
// Nothing is bundled with the app; a missing/broken server just means the
// caller falls back to the text-search tier.
//
// Scope is deliberately small: initialize, full-text document sync, and the
// position-based requests the editor speaks — textDocument/definition, hover,
// and completion. Server-pushed textDocument/publishDiagnostics notifications
// are forwarded to the webview as `lsp://diagnostics` events; other
// server-initiated requests get stub replies so chatty servers
// (rust-analyzer's progress/config traffic) don't stall.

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
}

#[derive(Default)]
pub struct LspState(pub Mutex<HashMap<String, Arc<Server>>>);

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
    async fn ensure_init(&self, root: &str) -> Result<(), String> {
        let mut done = self.init.lock().await;
        if *done {
            return Ok(());
        }
        let name = root.rsplit('/').next().unwrap_or("workspace");
        self.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": to_uri(root),
                "workspaceFolders": [{"uri": to_uri(root), "name": name}],
                "capabilities": {"textDocument": {
                    "definition": {},
                    "publishDiagnostics": {},
                    "hover": {"contentFormat": ["markdown", "plaintext"]},
                    "completion": {"completionItem": {
                        "snippetSupport": false,
                        "documentationFormat": ["markdown", "plaintext"],
                    }},
                }},
            }),
        )
        .await?;
        self.send(&json!({"jsonrpc": "2.0", "method": "initialized", "params": {}}))?;
        *done = true;
        Ok(())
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
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.child.lock().unwrap().kill();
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
                    server.alive.store(false, Ordering::SeqCst);
                    server.pending.lock().unwrap().clear(); // wakes waiters with an error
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
            server.alive.store(false, Ordering::SeqCst);
            server.pending.lock().unwrap().clear();
            return;
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&buf) else { continue };
        let id = msg.get("id").cloned();
        let is_request = msg.get("method").is_some();
        match (id, is_request) {
            (Some(id), true) => {
                // Server asked us something. workspace/configuration wants one
                // entry per requested item; everything else is fine with null.
                let result = if msg.get("method").and_then(|m| m.as_str())
                    == Some("workspace/configuration")
                {
                    let n = msg
                        .pointer("/params/items")
                        .and_then(|i| i.as_array())
                        .map_or(1, |a| a.len());
                    json!(vec![Value::Null; n])
                } else {
                    Value::Null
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

fn spawn_server(cmd: &[String], root: &str, app: Option<AppHandle>) -> Result<Arc<Server>, String> {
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
    let mut map = state.0.lock().unwrap();
    if let Some(s) = map.get(key) {
        if s.alive.load(Ordering::SeqCst) {
            return Ok(s.clone());
        }
        map.remove(key); // died — reap and respawn below
    }
    let server = spawn_server(cmd, root, app)?;
    map.insert(key.to_string(), server.clone());
    Ok(server)
}

/// Spawn/reuse the server for `cmd`@`root`, sync the live buffer, and issue
/// one position-based request (`method`) at line/character. The shared spine
/// of the definition / hover / completion commands.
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
    if cmd.is_empty() {
        return Err("no server command".into());
    }
    let key = format!("{}@{root}", cmd.join(" "));
    let server = get_or_spawn(state, &key, cmd, root, Some(app))?;
    server.ensure_init(root).await?;
    server.sync_doc(path, lang_id, text)?;
    server
        .request(
            method,
            json!({
                "textDocument": {"uri": to_uri(path)},
                "position": {"line": line, "character": character},
            }),
        )
        .await
}

/// Location | Location[] | LocationLink[] | null → [{ path, line, character }]
/// (0-based, UTF-16 characters, LSP's default encoding).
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
            Some(json!({
                "path": from_uri(uri),
                "line": range.pointer("/start/line").and_then(|l| l.as_u64()).unwrap_or(0),
                "character": range.pointer("/start/character").and_then(|c| c.as_u64()).unwrap_or(0),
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

/// Kill all live servers (app exit).
pub fn shutdown(state: &LspState) {
    for (_, s) in state.0.lock().unwrap().drain() {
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
        let server = spawn_server(&cmd, &root, None).unwrap();
        server.ensure_init(&root).await.unwrap();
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
}
