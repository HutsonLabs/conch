// Claude Code chat backend: spawns the user's installed `claude` CLI in
// headless bidirectional stream-json mode and relays NDJSON lines to the
// webview. Auth is inherited from the CLI's own credential store, so this
// app never touches Anthropic credentials.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;

use tauri::{Emitter, State};

pub struct ClaudeSession {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct ClaudeState {
    session: Mutex<Option<ClaudeSession>>,
}

fn find_claude() -> Option<std::path::PathBuf> {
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

/// Start (or restart) a Claude session. `resume` is a prior session_id.
#[tauri::command]
pub fn claude_start(
    app: tauri::AppHandle,
    state: State<'_, ClaudeState>,
    cwd: Option<String>,
    permission_mode: Option<String>,
    resume: Option<String>,
    fork: Option<bool>,
) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    if let Some(mut old) = guard.take() {
        let _ = old.child.kill();
        let _ = old.child.wait();
    }

    let bin = find_claude().ok_or("claude CLI not found — install Claude Code first")?;

    let mut cmd = Command::new(bin);
    cmd.args([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
    ]);
    cmd.args([
        "--permission-mode",
        permission_mode.as_deref().unwrap_or("default"),
    ]);
    // `stdio` routes tool-permission checks over the stdin/stdout control channel
    // as can_use_tool control_requests, which the chat panel answers inline.
    // Without this flag the CLI resolves permissions locally and never asks us.
    cmd.args(["--permission-prompt-tool", "stdio"]);
    if let Some(id) = resume.as_deref().filter(|s| !s.is_empty()) {
        cmd.args(["--resume", id]);
        if fork == Some(true) {
            cmd.arg("--fork-session");
        }
    }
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

    let app_out = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            match line {
                Ok(l) if !l.trim().is_empty() => {
                    let _ = app_out.emit("claude://message", l);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        let _ = app_out.emit("claude://exit", ());
    });

    let app_err = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app_err.emit("claude://stderr", line);
        }
    });

    *guard = Some(ClaudeSession { child, stdin });
    Ok(())
}

/// Send one user turn.
#[tauri::command]
pub fn claude_send(state: State<'_, ClaudeState>, text: String) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    let s = guard.as_mut().ok_or("no claude session")?;
    let msg = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": text },
        "parent_tool_use_id": null
    });
    let line = format!("{}\n", msg);
    s.stdin
        .write_all(line.as_bytes())
        .and_then(|_| s.stdin.flush())
        .map_err(|e| e.to_string())
}

/// Write a raw control message (interrupt, permission response, set_permission_mode,
/// initialize, …) to the CLI's stdin as one NDJSON line. The frontend owns the
/// wire shape of the stream-json control protocol; this just delivers it.
#[tauri::command]
pub fn claude_control(state: State<'_, ClaudeState>, msg: serde_json::Value) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    let s = guard.as_mut().ok_or("no claude session")?;
    let line = format!("{}\n", msg);
    s.stdin
        .write_all(line.as_bytes())
        .and_then(|_| s.stdin.flush())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn claude_stop(state: State<'_, ClaudeState>) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    if let Some(mut s) = guard.take() {
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
    Ok(())
}
