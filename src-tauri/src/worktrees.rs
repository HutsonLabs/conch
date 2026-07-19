// Worktree awareness. The app *follows* Claude's worktrees — it never creates
// them. Each anchored repo is watched at `.claude/worktrees/`; when Claude
// spins up a worktree there, we surface it as a child anchor nested under the
// repo. Also exposes a git branch + dirty readout for the anchor status.

use std::collections::HashMap;
use std::sync::Mutex;

use notify::{RecursiveMode, Watcher};
use tauri::{Emitter, State};

#[derive(Default)]
pub struct WatchState {
    // anchor id -> live watcher (dropping it stops watching)
    watchers: Mutex<HashMap<String, notify::RecommendedWatcher>>,
}

/// Immediate subdirectories of `<repo>/.claude/worktrees` — the worktrees
/// Claude has created. Empty if the dir doesn't exist.
fn scan_worktrees(repo: &str) -> Vec<serde_json::Value> {
    let dir = std::path::Path::new(repo).join(".claude/worktrees");
    let mut out = vec![];
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                out.push(serde_json::json!({
                    "name": e.file_name().to_string_lossy().into_owned(),
                    "path": p.to_string_lossy().into_owned(),
                }));
            }
        }
    }
    out
}

/// The worktrees currently present under a repo (for the initial scan).
#[tauri::command]
pub fn list_worktrees(repo_path: String) -> Vec<serde_json::Value> {
    scan_worktrees(&repo_path)
}

/// Git branch + dirty flag for a directory, for the anchor's status readout.
#[tauri::command]
pub fn git_status(path: String) -> Result<serde_json::Value, String> {
    let branch = std::process::Command::new("git")
        .args(["-C", &path, "rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty());
    let dirty = std::process::Command::new("git")
        .args(["-C", &path, "status", "--porcelain"])
        .output()
        .ok()
        .map(|o| !o.stdout.is_empty())
        .unwrap_or(false);
    Ok(serde_json::json!({ "branch": branch, "dirty": dirty }))
}

/// Watch `<repo>/.claude/worktrees` for Claude-created worktrees. On any change
/// we re-scan and emit the full list, so the frontend reconciles nested anchors
/// (robust against FSEvents coalescing / empty event paths). Replaces any
/// existing watcher for this anchor.
#[tauri::command]
pub fn watch_worktrees(
    app: tauri::AppHandle,
    state: State<'_, WatchState>,
    anchor_id: String,
    repo_path: String,
) -> Result<(), String> {
    // The worktrees dir may not exist yet; watch `.claude` if present so we see
    // it appear, else give up quietly (nothing to follow yet).
    let base = std::path::Path::new(&repo_path).join(".claude/worktrees");
    let claude = std::path::Path::new(&repo_path).join(".claude");
    let watch_path = if base.exists() {
        base
    } else if claude.exists() {
        claude
    } else {
        return Ok(());
    };

    let app_ev = app.clone();
    let id = anchor_id.clone();
    let repo = repo_path.clone();
    let mut watcher =
        notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if res.is_ok() {
                let _ = app_ev.emit(
                    "worktree://changed",
                    serde_json::json!({
                        "anchorId": id,
                        "repoPath": repo,
                        "worktrees": scan_worktrees(&repo),
                    }),
                );
            }
        })
        .map_err(|e| e.to_string())?;
    watcher
        .watch(&watch_path, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;

    state.watchers.lock().unwrap().insert(anchor_id, watcher);
    Ok(())
}

/// Stop watching an anchor's worktrees (on removal).
#[tauri::command]
pub fn unwatch_worktrees(state: State<'_, WatchState>, anchor_id: String) -> Result<(), String> {
    state.watchers.lock().unwrap().remove(&anchor_id);
    Ok(())
}
