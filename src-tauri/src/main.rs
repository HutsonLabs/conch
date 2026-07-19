#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod anchors;
mod claude;
mod ide;
mod worktrees;

use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tauri::{Emitter, Manager, State};

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    shell_pid: Option<u32>,
    anchor_id: Option<String>,
}

#[derive(Default)]
struct AppState {
    session: Mutex<Option<PtySession>>,
    // Bumped on each spawn so the frontend can ignore the exit event from a
    // terminal we intentionally replaced on an anchor switch.
    gen: AtomicU64,
}

/// The bundled zmx sidecar, which lands next to the app binary in a bundle.
/// None under `cargo tauri dev` (the sidecar is only staged at bundle time) —
/// callers then fall back to a plain login shell.
fn zmx_bin() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join("zmx");
    p.exists().then_some(p)
}

/// Deterministic per-anchor zmx session name, so reattach survives app
/// restarts. FNV-1a over the anchor path, first 32 bits.
fn zmx_session_name(path: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in path.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("hut-{:08x}", h & 0xffff_ffff)
}

/// Stable socket dir for zmx daemons (defaults to $TMPDIR otherwise, which is
/// less predictable across sessions).
fn zmx_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?.join("zmx");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Spawn (or reattach) the terminal for an anchor. Only one terminal is live at
/// a time — the visible xterm — so switching anchors replaces it: the old zmx
/// client exits on EOF (detaching; its daemon keeps the shell + jobs alive) and
/// a fresh `zmx attach hut-<hash>` rehydrates the target anchor's shell. With no
/// anchor (or no zmx, in dev) it falls back to a plain login shell. Returns the
/// spawn generation so the frontend can filter the replaced terminal's exit.
#[tauri::command]
fn pty_spawn(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    anchor_id: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    force: Option<bool>,
) -> Result<u64, String> {
    let mut guard = state.session.lock().unwrap();
    // Same anchor already attached → keep it, unless a fresh reattach is forced
    // (e.g. after killing the anchor's zmx session).
    if !force.unwrap_or(false) && guard.as_ref().is_some_and(|s| s.anchor_id == anchor_id) {
        return Ok(state.gen.load(Ordering::SeqCst));
    }
    // Replace any existing terminal. Dropping the master closes the PTY, so the
    // old client (zmx attach, or the fallback shell) receives EOF and exits.
    let _ = guard.take();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    // Prefer a persistent zmx session per anchor; fall back to a plain login
    // shell (no anchor, or zmx unavailable in dev).
    let mut cmd = match (anchor_id.as_deref(), cwd.as_deref(), zmx_bin()) {
        (Some(_), Some(dir), Some(zmx)) if !dir.is_empty() => {
            let name = zmx_session_name(dir);
            let mut c = CommandBuilder::new(zmx);
            c.args(["attach", &name]);
            if let Some(zdir) = zmx_dir(&app) {
                c.env("ZMX_DIR", zdir);
            }
            c
        }
        _ => {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            let mut c = CommandBuilder::new(shell);
            c.args(["-l"]);
            c
        }
    };
    cmd.env("TERM", "xterm-256color");
    cmd.env("TERM_PROGRAM", "term.hut");
    // Let `claude` launched inside this terminal auto-connect to our IDE
    // server (same env contract the VS Code extension uses).
    if let Some(ide) = app.try_state::<ide::IdeServer>() {
        cmd.env("ENABLE_IDE_INTEGRATION", "true");
        cmd.env("CLAUDE_CODE_SSE_PORT", ide.port.to_string());
    }
    // Working directory: the anchor path, else HOME.
    if let Some(dir) = cwd.as_deref().filter(|s| !s.is_empty()) {
        cmd.cwd(dir);
    } else if let Some(home) = std::env::var_os("HOME") {
        cmd.cwd(home);
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let shell_pid = child.process_id();
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;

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
        let _ = app_reader.emit("pty://exit", serde_json::json!({ "gen": my_gen }));
    });

    // Reap the child so it doesn't linger as a zombie.
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    *guard = Some(PtySession { master: pair.master, writer, shell_pid, anchor_id });
    Ok(my_gen)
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

/// Whether a persistent zmx session backs the given workspace. `persistent` is
/// true when `zmx list` shows a still-running session (no exit_code) whose name
/// matches the anchor's deterministic name. `available` is false in dev, where
/// the sidecar isn't staged and the terminal falls back to a plain login shell.
#[tauri::command]
fn zmx_status(app: tauri::AppHandle, cwd: String) -> Result<serde_json::Value, String> {
    let Some(bin) = zmx_bin() else {
        return Ok(serde_json::json!({ "available": false, "persistent": false, "name": null }));
    };
    if cwd.is_empty() {
        return Ok(serde_json::json!({ "available": true, "persistent": false, "name": null }));
    }
    let name = zmx_session_name(&cwd);
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("list");
    if let Some(zdir) = zmx_dir(&app) {
        cmd.env("ZMX_DIR", zdir);
    }
    // A live session line has `name=<name>` and no `exit_code=` field (ended
    // sessions linger in the list with an exit code until reaped).
    let persistent = cmd.output().is_ok_and(|o| {
        String::from_utf8_lossy(&o.stdout).lines().any(|l| {
            !l.contains("exit_code=")
                && l.split_whitespace().any(|f| f == format!("name={name}"))
        })
    });
    Ok(serde_json::json!({ "available": true, "persistent": persistent, "name": name }))
}

/// Kill the workspace's persistent zmx session (and its running jobs). The
/// caller is expected to force a fresh reattach afterwards.
#[tauri::command]
fn zmx_kill(app: tauri::AppHandle, cwd: String) -> Result<(), String> {
    let bin = zmx_bin().ok_or("zmx unavailable")?;
    if cwd.is_empty() {
        return Err("no workspace".into());
    }
    let name = zmx_session_name(&cwd);
    let mut cmd = std::process::Command::new(bin);
    cmd.args(["kill", &name, "--force"]);
    if let Some(zdir) = zmx_dir(&app) {
        cmd.env("ZMX_DIR", zdir);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// List a directory for the file tree. Dirs first, then files, capped.
#[tauri::command]
fn fs_list(path: String) -> Result<Vec<serde_json::Value>, String> {
    let mut entries: Vec<(bool, String)> = std::fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| (e.path().is_dir(), e.file_name().to_string_lossy().into_owned()))
        .collect();
    entries.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    entries.truncate(500);
    Ok(entries
        .into_iter()
        .map(|(is_dir, name)| serde_json::json!({"name": name, "isDir": is_dir}))
        .collect())
}

/// Read a text file for the editor pane. Caps size and rejects non-UTF-8
/// (binary) files so the webview never tries to load a huge/garbage buffer.
#[tauri::command]
fn fs_read_text(path: String) -> Result<String, String> {
    const MAX: u64 = 12 * 1024 * 1024; // 12 MB
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("path is a directory".into());
    }
    if meta.len() > MAX {
        return Err(format!("file too large ({} bytes)", meta.len()));
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "not a UTF-8 text file".into())
}

/// Write the editor buffer back to disk (autosave). Refuses to create a new
/// file or clobber a directory — the path must already be a regular file.
#[tauri::command]
fn fs_write_text(path: String, contents: String) -> Result<(), String> {
    match std::fs::metadata(&path) {
        Ok(m) if m.is_dir() => return Err("path is a directory".into()),
        Ok(_) => {}
        Err(e) => return Err(e.to_string()),
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}

/// Fuzzy file search under `root` for the @-mention typeahead. Bounded walk
/// (skips heavy/hidden dirs, caps the number visited) so it stays snappy on
/// large trees. Returns repo-relative paths whose basename subsequence-matches
/// `query`, best matches first.
#[tauri::command]
fn fs_search(root: String, query: String) -> Result<Vec<String>, String> {
    let root_path = std::path::PathBuf::from(&root);
    let q = query.to_lowercase();
    let mut out: Vec<(i64, String)> = Vec::new();
    let mut stack = vec![root_path.clone()];
    let mut visited = 0usize;
    const SKIP: [&str; 6] = [".git", "node_modules", "target", "dist", ".DS_Store", ".claude"];
    while let Some(dir) = stack.pop() {
        if visited > 20000 || out.len() > 400 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || SKIP.contains(&name.as_str()) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Some(score) = subseq_score(&name.to_lowercase(), &q) {
                if let Ok(rel) = path.strip_prefix(&root_path) {
                    out.push((score, rel.to_string_lossy().into_owned()));
                }
            }
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
    out.truncate(30);
    Ok(out.into_iter().map(|(_, p)| p).collect())
}

/// Subsequence match with a small bonus for a contiguous/prefix hit. None if no
/// match; an empty query matches everything with score 0.
fn subseq_score(hay: &str, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        return Some(0);
    }
    if let Some(pos) = hay.find(needle) {
        return Some(1000 - pos as i64); // contiguous hit ranks highest
    }
    let mut ni = needle.chars();
    let mut want = ni.next();
    let mut hits = 0i64;
    for c in hay.chars() {
        if Some(c) == want {
            hits += 1;
            want = ni.next();
            if want.is_none() {
                return Some(hits);
            }
        }
    }
    None
}

/// Recent Claude Code sessions from ~/.claude/projects/*/*.jsonl.
#[tauri::command]
fn sessions_list() -> Result<Vec<serde_json::Value>, String> {
    use std::io::BufRead;
    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let root = std::path::PathBuf::from(home).join(".claude/projects");
    let mut sessions = vec![];
    for proj in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let Ok(files) = std::fs::read_dir(proj.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = f.metadata() else { continue };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            // First user prompt = title; cwd from any early record.
            let (mut title, mut cwd) = (None::<String>, None::<String>);
            if let Ok(file) = std::fs::File::open(&p) {
                for line in std::io::BufReader::new(file).lines().take(40).flatten() {
                    let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                    if cwd.is_none() {
                        cwd = v.get("cwd").and_then(|c| c.as_str()).map(String::from);
                    }
                    if title.is_none() && v.get("type").and_then(|t| t.as_str()) == Some("user") {
                        if let Some(text) = v.pointer("/message/content").and_then(|c| c.as_str()) {
                            title = Some(text.chars().take(90).collect());
                        }
                    }
                    if title.is_some() && cwd.is_some() {
                        break;
                    }
                }
            }
            let Some(title) = title else { continue };
            sessions.push(serde_json::json!({
                "id": p.file_stem().map(|s| s.to_string_lossy().into_owned()),
                "title": title,
                "cwd": cwd,
                "mtime": mtime,
            }));
        }
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s["mtime"].as_u64().unwrap_or(0)));
    sessions.truncate(40);
    Ok(sessions)
}

/// Other running `claude` processes (background/external sessions).
#[tauri::command]
fn claude_processes() -> Result<Vec<serde_json::Value>, String> {
    let out = std::process::Command::new("ps")
        .args(["-axo", "pid=,command="])
        .output()
        .map_err(|e| e.to_string())?;
    let mine = std::process::id();
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let (pid, cmd) = l.split_once(' ')?;
            let exe = cmd.split_whitespace().next()?;
            let is_claude = exe == "claude" || exe.ends_with("/claude");
            let pid: u32 = pid.trim().parse().ok()?;
            (is_claude && pid != mine).then(|| {
                serde_json::json!({"pid": pid, "command": cmd.chars().take(120).collect::<String>()})
            })
        })
        .collect())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // Persist + restore the window's size and position across restarts.
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            app.manage(AppState::default());
            app.manage(claude::ClaudeState::default());
            app.manage(worktrees::WatchState::default());
            app.manage(ide::IdePending::default());
            match ide::start(app.handle().clone()) {
                Ok(server) => {
                    app.manage(server);
                }
                Err(e) => eprintln!("ide server failed to start: {e}"),
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pty_spawn,
            pty_write,
            pty_resize,
            zmx_status,
            zmx_kill,
            session_info,
            fs_list,
            fs_read_text,
            fs_write_text,
            fs_search,
            sessions_list,
            claude_processes,
            anchors::anchors_load,
            anchors::anchors_save,
            worktrees::list_worktrees,
            worktrees::git_status,
            worktrees::watch_worktrees,
            worktrees::unwatch_worktrees,
            claude::claude_start,
            claude::claude_send,
            claude::claude_control,
            claude::claude_stop,
            ide::ide_tool_result
        ])
        .build(tauri::generate_context!())
        .expect("error while building term.hut")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(ide) = app.try_state::<ide::IdeServer>() {
                    let _ = std::fs::remove_file(&ide.lock_path);
                }
            }
        });
}
