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

/// Lowercase alnum slug (non-alnum runs collapse to a single dash), capped so a
/// long task prompt still yields a tidy worktree/branch name.
fn slugify(s: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in s.chars() {
        if c.is_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

/// Create a git worktree under `<repo>/.claude/worktrees/<slug>` on a fresh
/// `hut/<slug>` branch off HEAD, for an autonomous background agent to work in
/// isolation. Returns { path, name, branch }. This is the one place the app
/// *creates* a worktree (elsewhere it only follows Claude's); the caller
/// registers it eagerly as a child anchor so it can key a session to it, and the
/// existing watcher de-dupes by path.
#[tauri::command]
pub fn create_worktree(repo_path: String, name: String) -> Result<serde_json::Value, String> {
    let base = {
        let s = slugify(&name);
        if s.is_empty() { "task".to_string() } else { s }
    };
    let wt_root = std::path::Path::new(&repo_path).join(".claude/worktrees");
    std::fs::create_dir_all(&wt_root).map_err(|e| e.to_string())?;

    // Find a slug whose worktree dir AND branch are both free.
    let (slug, dir, branch) = {
        let mut n = 0;
        loop {
            let slug = if n == 0 { base.clone() } else { format!("{base}-{n}") };
            let dir = wt_root.join(&slug);
            let branch = format!("hut/{slug}");
            let branch_taken = std::process::Command::new("git")
                .args(["-C", &repo_path, "rev-parse", "--verify", "--quiet"])
                .arg(format!("refs/heads/{branch}"))
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !dir.exists() && !branch_taken {
                break (slug, dir, branch);
            }
            n += 1;
            if n > 99 {
                return Err("too many worktrees with this name".into());
            }
        }
    };

    let out = std::process::Command::new("git")
        .args(["-C", &repo_path, "worktree", "add", "-b", &branch])
        .arg(&dir)
        .arg("HEAD")
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(serde_json::json!({
        "path": dir.to_string_lossy().into_owned(),
        "name": slug,
        "branch": branch,
    }))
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

/// Changed files for the sidebar git view: porcelain status entries as
/// { path, status } with status one of M/A/D/R/U (untracked = U). Renamed
/// entries report the new path.
#[tauri::command]
pub fn git_changed_files(path: String) -> Result<Vec<serde_json::Value>, String> {
    let out = std::process::Command::new("git")
        .args(["-C", &path, "status", "--porcelain"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let mut files = vec![];
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        if line.len() < 4 {
            continue;
        }
        let (xy, rest) = line.split_at(2);
        // "R  old -> new" reports the new path.
        let p = rest[1..].rsplit(" -> ").next().unwrap_or(&rest[1..]);
        let status = match xy.trim() {
            "??" => "U",
            s if s.contains('D') => "D",
            s if s.contains('R') => "R",
            s if s.contains('A') => "A",
            _ => "M",
        };
        files.push(serde_json::json!({ "path": p, "status": status }));
    }
    Ok(files)
}

/// Local branch names for the titlebar branch selector.
#[tauri::command]
pub fn git_branches(path: String) -> Result<Vec<String>, String> {
    let out = std::process::Command::new("git")
        .args(["-C", &path, "branch", "--list", "--format=%(refname:short)"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

/// Switch a repo to a local branch (titlebar branch selector). Errors (dirty
/// conflicts, branch checked out in another worktree, …) surface verbatim.
#[tauri::command]
pub fn git_checkout(path: String, branch: String) -> Result<(), String> {
    let out = std::process::Command::new("git")
        .args(["-C", &path, "checkout", &branch])
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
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
