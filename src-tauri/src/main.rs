#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod claude;

use std::io::{Read, Write};
use std::sync::Mutex;

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tauri::{Emitter, Manager, State};

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    shell_pid: Option<u32>,
}

#[derive(Default)]
struct AppState {
    session: Mutex<Option<PtySession>>,
}

#[tauri::command]
fn pty_spawn(app: tauri::AppHandle, state: State<'_, AppState>, cols: u16, rows: u16) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    if guard.is_some() {
        return Ok(());
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(shell);
    cmd.args(["-l"]);
    cmd.env("TERM", "xterm-256color");
    if let Some(home) = std::env::var_os("HOME") {
        cmd.cwd(home);
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let shell_pid = child.process_id();
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    // Reader loop: forward raw PTY bytes to the webview. Sending bytes (not a
    // lossy String) keeps multi-byte UTF-8 sequences intact across chunk splits.
    let app_reader = app.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let _ = app_reader.emit("pty://output", buf[..n].to_vec());
                }
            }
        }
        let _ = app_reader.emit("pty://exit", ());
    });

    // Reap the child so it doesn't linger as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    *guard = Some(PtySession { master: pair.master, writer, shell_pid });
    Ok(())
}

/// Current shell cwd (via lsof on the shell pid) and git branch, for the
/// titlebar status. Returns (cwd, branch); branch is None outside a repo.
#[tauri::command]
fn session_info(state: State<'_, AppState>) -> Result<(Option<String>, Option<String>), String> {
    let pid = {
        let guard = state.session.lock().unwrap();
        guard.as_ref().and_then(|s| s.shell_pid)
    };
    let Some(pid) = pid else { return Ok((None, None)) };

    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        .output()
        .map_err(|e| e.to_string())?;
    let cwd = String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n').map(str::to_string));

    let branch = cwd.as_deref().and_then(|dir| {
        let out = std::process::Command::new("git")
            .args(["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"])
            .output()
            .ok()?;
        if out.status.success() {
            let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (!b.is_empty()).then_some(b)
        } else {
            None
        }
    });

    Ok((cwd, branch))
}

#[tauri::command]
fn pty_write(state: State<'_, AppState>, data: String) -> Result<(), String> {
    let mut guard = state.session.lock().unwrap();
    match guard.as_mut() {
        Some(s) => s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string()),
        None => Err("no pty session".into()),
    }
}

#[tauri::command]
fn pty_resize(state: State<'_, AppState>, cols: u16, rows: u16) -> Result<(), String> {
    let guard = state.session.lock().unwrap();
    match guard.as_ref() {
        Some(s) => s
            .master
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string()),
        None => Err("no pty session".into()),
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            app.manage(AppState::default());
            app.manage(claude::ClaudeState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pty_spawn,
            pty_write,
            pty_resize,
            session_info,
            claude::claude_start,
            claude::claude_send,
            claude::claude_stop
        ])
        .run(tauri::generate_context!())
        .expect("error while running term.hut");
}
