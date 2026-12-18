// IDE registration: term.hut advertises itself the way editor extensions do —
// a WebSocket MCP server plus a lock file in ~/.claude/ide/<port>.lock. A
// `claude` process launched inside the terminal (with ENABLE_IDE_INTEGRATION
// + CLAUDE_CODE_SSE_PORT in its env) connects back and gains mcp__ide__*
// tools. Tool calls are forwarded to the webview, which answers with
// `ide_tool_result` (it owns the xterm buffer/selection).

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response, ErrorResponse};
use tokio_tungstenite::tungstenite::Message;

pub struct IdeServer {
    pub port: u16,
    pub lock_path: std::path::PathBuf,
}

#[derive(Default)]
pub struct IdePending(pub Mutex<HashMap<String, tokio::sync::oneshot::Sender<Value>>>);

/// True if a process with this pid exists (kill(pid, 0)).
unsafe fn libc_kill_probe(pid: i32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    kill(pid, 0) == 0
}

fn random_token() -> String {
    use std::io::Read;
    let mut b = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut b);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn tools_json() -> Value {
    json!([
        {
            "name": "getCurrentSelection",
            "description": "Get the text currently selected in the Conch terminal",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "getTerminalContents",
            "description": "Get the visible contents (recent scrollback) of the Conch terminal",
            "inputSchema": {"type": "object", "properties": {
                "lines": {"type": "number", "description": "How many trailing lines to return (default 200)"}
            }}
        },
        {
            "name": "getWorkspaceFolders",
            "description": "Get the current working directory of the Conch shell",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "openFile",
            "description": "Reveal a file in the Conch file tree",
            "inputSchema": {"type": "object", "properties": {
                "filePath": {"type": "string"}
            }, "required": ["filePath"]}
        }
    ])
}

/// Forward a tool call to the webview and await its answer.
///
/// Addressed to one GUI window (`window`, crate::front_window): the calls read
/// "the terminal in front" and reveal files, so with several windows only the
/// one the user is looking at may answer — any other would report its own
/// selection or reveal the file somewhere unseen. `window: null` (no GUI
/// window, a headless `th web`) leaves it to the browser clients, as before.
async fn call_frontend(app: &AppHandle, name: &str, args: Value) -> Value {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let req_id = format!("{}-{}", name, random_token());
    app.state::<IdePending>()
        .0
        .lock()
        .unwrap()
        .insert(req_id.clone(), tx);
    let window = crate::front_window(app);
    crate::web::emit_all(
        app,
        "ide://tool_call",
        json!({"id": req_id, "name": name, "args": args, "window": window}),
    );
    match tokio::time::timeout(Duration::from_secs(10), rx).await {
        Ok(Ok(v)) => v,
        _ => {
            app.state::<IdePending>().0.lock_unpoisoned().remove(&req_id);
            json!({"error": "Conch UI did not respond"})
        }
    }
}

async fn handle_rpc(app: &AppHandle, msg: Value) -> Option<Value> {
    let id = msg.get("id").cloned()?; // notifications (no id) need no reply
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {"listChanged": true}},
            "serverInfo": {"name": "Conch", "version": "0.1.0"}
        }),
        "tools/list" => json!({"tools": tools_json()}),
        "tools/call" => {
            let params = msg.get("params").cloned().unwrap_or(json!({}));
            let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let out = call_frontend(app, name, args).await;
            let text = if out.is_string() {
                out.as_str().unwrap().to_string()
            } else {
                out.to_string()
            };
            json!({"content": [{"type": "text", "text": text}]})
        }
        "ping" => json!({}),
        _ => {
            return Some(json!({
                "jsonrpc": "2.0", "id": id,
                "error": {"code": -32601, "message": format!("method not found: {method}")}
            }))
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn start(app: AppHandle) -> std::io::Result<IdeServer> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let token = random_token();

    // Lock file so `claude --ide` (and lock-file discovery) can find us.
    let home = std::env::var("HOME").map_err(|_| std::io::Error::other("no HOME"))?;
    let dir = std::path::PathBuf::from(&home).join(".claude/ide");
    std::fs::create_dir_all(&dir)?;

    // Remove stale locks of ours from processes that died without cleanup
    // (e.g. dev-watcher restarts). Builds before 27.1 wrote ideName "term.hut".
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            let Ok(text) = std::fs::read_to_string(e.path()) else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            if !matches!(v.get("ideName").and_then(|n| n.as_str()), Some("Conch" | "term.hut")) {
                continue;
            }
            let alive = v
                .get("pid")
                .and_then(|p| p.as_u64())
                .is_some_and(|pid| unsafe { libc_kill_probe(pid as i32) });
            if !alive {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let lock_path = dir.join(format!("{port}.lock"));
    let lock = json!({
        "pid": std::process::id(),
        "workspaceFolders": [home],
        "ideName": "Conch",
        "transport": "ws",
        "authToken": token,
        "runningInWindows": false
    });
    std::fs::write(&lock_path, serde_json::to_string(&lock)?)?;

    let expected_token = token.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("ide server runtime");
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).expect("tokio listener");
            loop {
                let Ok((stream, _)) = listener.accept().await else { break };
                let app = app.clone();
                let expected = expected_token.clone();
                tokio::spawn(async move {
                    // tungstenite's accept callback fixes the Err type (ErrorResponse).
                    #[allow(clippy::result_large_err)]
                    let check_auth = |req: &Request, resp: Response| {
                        let ok = req
                            .headers()
                            .get("x-claude-code-ide-authorization")
                            .and_then(|v| v.to_str().ok())
                            == Some(expected.as_str());
                        if ok {
                            Ok(resp)
                        } else {
                            Err(ErrorResponse::new(Some("unauthorized".into())))
                        }
                    };
                    let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, check_auth).await
                    else {
                        return;
                    };
                    let (mut write, mut read) = ws.split();
                    while let Some(Ok(msg)) = read.next().await {
                        if let Message::Text(text) = msg {
                            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                            if let Some(reply) = handle_rpc(&app, v).await {
                                if write.send(Message::text(reply.to_string())).await.is_err() {
                                    break;
                                }
                            }
                        } else if let Message::Ping(p) = msg {
                            let _ = write.send(Message::Pong(p)).await;
                        }
                    }
                });
            }
        });
    });

    Ok(IdeServer { port, lock_path })
}

/// The webview answers a forwarded tool call.
#[tauri::command]
pub fn ide_tool_result(pending: State<'_, IdePending>, id: String, result: Value) -> Result<(), String> {
    if let Some(tx) = pending.0.lock_unpoisoned().remove(&id) {
        let _ = tx.send(result);
    }
    Ok(())
}
