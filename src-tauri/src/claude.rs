// Claude Code chat backend: spawns the user's installed `claude` CLI in
// headless bidirectional stream-json mode and relays NDJSON lines to the
// webview. Auth is inherited from the CLI's own credential store, so this
// app never touches Anthropic credentials.
//
// Sessions are keyed by anchor id: one concurrent `claude` child per anchored
// workspace, each kept alive when you switch away. Every emitted event carries
// its anchor id so the frontend can route inactive anchors' streams to badges
// instead of the visible conversation.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{Emitter, State};

use crate::ssh::{self, RemoteClaude, SshConn};

// A live session for one anchor. Either a local `claude` child (the original,
// unchanged path) or a remote `claude` running over an ssh exec channel. Both
// speak the same NDJSON stdin/stdout contract; only the transport differs, so
// claude_send/control/stop route through the enum. Modeled like Phase 1's
// PtyKind.
pub enum ClaudeSession {
    Local { child: Child, stdin: ChildStdin },
    Remote(RemoteClaude),
}

impl ClaudeSession {
    // Write one already-newline-terminated NDJSON line to the session's stdin.
    fn write_line(&mut self, line: &str) -> Result<(), String> {
        match self {
            ClaudeSession::Local { stdin, .. } => stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.flush())
                .map_err(|e| e.to_string()),
            ClaudeSession::Remote(r) => r.write_line(line),
        }
    }

    // Terminate and reap the session.
    fn stop(&mut self) {
        match self {
            ClaudeSession::Local { child, .. } => {
                let _ = child.kill();
                let _ = child.wait();
            }
            ClaudeSession::Remote(r) => r.stop(),
        }
    }
}

#[derive(Default)]
pub struct ClaudeState {
    // anchor id -> live session
    sessions: Mutex<HashMap<String, ClaudeSession>>,
    // Bumped per spawn so the frontend can ignore the exit event from a session
    // we intentionally replaced (resume / restart) for the same anchor.
    gen: AtomicU64,
}

pub(crate) fn find_claude() -> Option<std::path::PathBuf> {
    // GUI apps on macOS don't inherit the shell PATH; ask a login shell,
    // then fall back to common install locations.
    if let Ok(out) = Command::new("/bin/zsh")
        .args(["-lc", "command -v claude"])
        .output()
    {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                return Some(p.into());
            }
        }
    }
    let home = std::env::var("HOME").ok()?;
    for cand in [
        format!("{home}/.local/bin/claude"),
        "/usr/local/bin/claude".into(),
        "/opt/homebrew/bin/claude".into(),
    ] {
        let p = std::path::PathBuf::from(&cand);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// Version of the installed Claude Code CLI, e.g. "2.1.215". Shown in the
/// chat context row; cached by the frontend so this runs once per launch.
#[tauri::command]
pub fn claude_version() -> Result<String, String> {
    let bin = find_claude().ok_or("claude CLI not found")?;
    let out = Command::new(bin)
        .arg("--version")
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("claude --version failed".into());
    }
    // Output looks like "2.1.215 (Claude Code)"; keep just the number.
    let text = String::from_utf8_lossy(&out.stdout);
    let ver = text.split_whitespace().next().unwrap_or("").to_string();
    if ver.is_empty() {
        return Err("could not parse claude version".into());
    }
    Ok(ver)
}

/// Start (or restart) an anchor's Claude session. `resume` is a prior
/// session_id. Any existing session for this anchor is replaced.
#[tauri::command]
pub fn claude_start(
    app: tauri::AppHandle,
    state: State<'_, ClaudeState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    anchor_id: String,
    cwd: Option<String>,
    permission_mode: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    resume: Option<String>,
    fork: Option<bool>,
    conn: Option<SshConn>,
) -> Result<u64, String> {
    let mut guard = state.sessions.lock().unwrap();
    if let Some(mut old) = guard.remove(&anchor_id) {
        old.stop();
    }
    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;

    // The exact CLI arg contract, shared by the local child and the remote host
    // so both speak the identical stream-json protocol.
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        "--permission-mode".into(),
        permission_mode.as_deref().unwrap_or("default").into(),
    ];
    // Empty string = "whatever the CLI would pick on its own", so the picker's
    // default option stays a true passthrough rather than pinning a model.
    if let Some(m) = model.as_deref().filter(|s| !s.is_empty()) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = effort.as_deref().filter(|s| !s.is_empty()) {
        args.push("--effort".into());
        args.push(e.into());
    }
    // `stdio` routes tool-permission checks over the stdin/stdout control channel
    // as can_use_tool control_requests, which the chat panel answers inline.
    // Without this flag the CLI resolves permissions locally and never asks us.
    args.push("--permission-prompt-tool".into());
    args.push("stdio".into());
    if let Some(id) = resume.as_deref().filter(|s| !s.is_empty()) {
        args.push("--resume".into());
        args.push(id.into());
        if fork == Some(true) {
            args.push("--fork-session".into());
        }
    }

    // Remote anchor: run claude ON THE HOST over ssh. The reader task inside
    // spawn_claude emits the same claude:// events keyed by anchor id, so the
    // frontend is transport-agnostic.
    if let Some(c) = conn {
        let remote = ssh_mgr.spawn_claude(app.clone(), &c, cwd, &args, anchor_id.clone(), my_gen)?;
        guard.insert(anchor_id, ClaudeSession::Remote(remote));
        return Ok(my_gen);
    }

    // Local anchor: the original child-spawn path, byte-for-byte unchanged.
    let bin = find_claude().ok_or("claude CLI not found — install Claude Code first")?;

    let mut cmd = Command::new(bin);
    cmd.args(&args);
    if let Some(dir) = cwd.as_deref().filter(|s| !s.is_empty()) {
        cmd.current_dir(dir);
    } else if let Some(home) = std::env::var_os("HOME") {
        cmd.current_dir(home);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn claude: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    // Each event is tagged with the anchor id so the UI routes background
    // anchors' streams to badges rather than the active conversation.
    let app_out = app.clone();
    let id_out = anchor_id.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(l) if !l.trim().is_empty() => {
                    let _ = app_out.emit(
                        "claude://message",
                        serde_json::json!({ "anchorId": id_out, "data": l }),
                    );
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        let _ = app_out.emit(
            "claude://exit",
            serde_json::json!({ "anchorId": id_out, "gen": my_gen }),
        );
    });

    let app_err = app.clone();
    let id_err = anchor_id.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app_err.emit(
                "claude://stderr",
                serde_json::json!({ "anchorId": id_err, "data": line }),
            );
        }
    });

    guard.insert(anchor_id, ClaudeSession::Local { child, stdin });
    Ok(my_gen)
}

/// Send one user turn to an anchor's session. `content`, when present, is a
/// pre-built content-block array (e.g. pasted images + text) and takes
/// precedence over the plain `text` form.
#[tauri::command]
pub fn claude_send(
    state: State<'_, ClaudeState>,
    anchor_id: String,
    text: String,
    content: Option<serde_json::Value>,
) -> Result<(), String> {
    let mut guard = state.sessions.lock().unwrap();
    let s = guard.get_mut(&anchor_id).ok_or("no claude session")?;
    let content = content.unwrap_or(serde_json::Value::String(text));
    let msg = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null
    });
    s.write_line(&format!("{}\n", msg))
}

/// Write a raw control message (interrupt, permission response, set_permission_mode,
/// initialize, …) to an anchor's session stdin as one NDJSON line. The frontend
/// owns the wire shape of the stream-json control protocol; this just delivers it.
#[tauri::command]
pub fn claude_control(
    state: State<'_, ClaudeState>,
    anchor_id: String,
    msg: serde_json::Value,
) -> Result<(), String> {
    let mut guard = state.sessions.lock().unwrap();
    let s = guard.get_mut(&anchor_id).ok_or("no claude session")?;
    s.write_line(&format!("{}\n", msg))
}

/// Stop and drop an anchor's session.
#[tauri::command]
pub fn claude_stop(state: State<'_, ClaudeState>, anchor_id: String) -> Result<(), String> {
    let mut guard = state.sessions.lock().unwrap();
    if let Some(mut s) = guard.remove(&anchor_id) {
        s.stop();
    }
    Ok(())
}
