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

/// Run git in `path` and return trimmed-stderr errors, raw stdout on success.
fn git_out(path: &str, args: &[&str]) -> Result<String, String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Porcelain status byte -> the single letter the sidebar shows.
fn status_letter(c: u8) -> &'static str {
    match c {
        b'M' | b'T' | b'U' => "M",
        b'A' | b'C' => "A",
        b'D' => "D",
        b'R' => "R",
        _ => "",
    }
}

/// Changed files for the sidebar git view: porcelain status entries as
/// { path, status, index, work }. `status` is the combined letter the tree
/// decorations use (M/A/D/R/U, untracked = U); `index`/`work` split it into
/// staged and unstaged letters ("" = no change on that side) so the git view
/// can render separate sections. Renamed entries report the new path.
#[tauri::command]
pub fn git_changed_files(path: String) -> Result<Vec<serde_json::Value>, String> {
    let stdout = git_out(&path, &["status", "--porcelain"])?;
    let mut files = vec![];
    for line in stdout.lines() {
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
        let (x, y) = (xy.as_bytes()[0], xy.as_bytes()[1]);
        let (index, work) = if xy == "??" {
            ("", "U")
        } else {
            (status_letter(x), status_letter(y))
        };
        files.push(serde_json::json!({
            "path": p, "status": status, "index": index, "work": work,
        }));
    }
    Ok(files)
}

/// Unified diff for one changed file: the index vs HEAD when `staged`, the
/// worktree vs index otherwise. Untracked files (no diff against the index)
/// synthesize an all-additions diff via --no-index, which exits 1 whenever it
/// produces output — so its stdout is taken regardless of status.
#[tauri::command]
pub fn git_file_diff(path: String, file: String, staged: bool) -> Result<String, String> {
    let text = if staged {
        git_out(&path, &["diff", "--cached", "--", &file])?
    } else {
        git_out(&path, &["diff", "--", &file])?
    };
    if !text.is_empty() || staged {
        return Ok(text);
    }
    let out = std::process::Command::new("git")
        .args(["-C", &path, "diff", "--no-index", "--", "/dev/null", &file])
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Stage one path (file, or directory for untracked trees).
#[tauri::command]
pub fn git_stage(path: String, file: String) -> Result<(), String> {
    git_out(&path, &["add", "--", &file]).map(|_| ())
}

/// Unstage one path. `restore --staged` needs a HEAD to restore from; in a
/// repo with no commits yet fall back to dropping the path from the index.
#[tauri::command]
pub fn git_unstage(path: String, file: String) -> Result<(), String> {
    git_out(&path, &["restore", "--staged", "--", &file])
        .or_else(|_| git_out(&path, &["rm", "-r", "--cached", "-q", "--", &file]))
        .map(|_| ())
}

/// Throw away unstaged worktree changes to one tracked path. Untracked files
/// are discarded by the frontend via fs_trash instead, so they stay
/// recoverable.
#[tauri::command]
pub fn git_discard(path: String, file: String) -> Result<(), String> {
    git_out(&path, &["restore", "--", &file]).map(|_| ())
}

/// Commit the index with `message`.
#[tauri::command]
pub fn git_commit(path: String, message: String) -> Result<String, String> {
    git_out(&path, &["commit", "-m", &message]).map(|s| s.trim().to_string())
}

/// Push the current branch. When it has no upstream yet, retry with
/// `-u origin <branch>` so first pushes work without a terminal round-trip.
/// When the remote rejects the push because the branch is protected (GitHub
/// GH006, Gitea/GitLab wording all contains "protected"), fall back to
/// pushing HEAD to `push/<branch>-<short-sha>` — local refs stay untouched,
/// and the name is derived from HEAD so retrying the same commit is
/// idempotent. Returns { fallback, branch, prUrl }, where prUrl is the
/// PR-create link the remote advertises in its push response, if any.
#[tauri::command]
pub fn git_push(path: String) -> Result<serde_json::Value, String> {
    let direct = git_out(&path, &["push"]).map(|_| ()).or_else(|first_err| {
        if !first_err.contains("no upstream") {
            return Err(first_err);
        }
        let branch = git_out(&path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        git_out(&path, &["push", "-u", "origin", branch.trim()]).map(|_| ())
    });
    let err = match direct {
        Ok(()) => return Ok(serde_json::json!({ "fallback": false })),
        Err(e) => e,
    };
    let lower = err.to_lowercase();
    if !lower.contains("protected") && !lower.contains("gh006") {
        return Err(err);
    }
    let branch = git_out(&path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let short = git_out(&path, &["rev-parse", "--short", "HEAD"])?;
    let fallback = format!("push/{}-{}", branch.trim(), short.trim());
    let out = std::process::Command::new("git")
        .args(["-C", &path, "push", "origin", &format!("HEAD:refs/heads/{fallback}")])
        .output()
        .map_err(|e| e.to_string())?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.status.success() {
        return Err(format!("{err}\nfallback push to {fallback} also failed: {}", stderr.trim()));
    }
    let pr_url = stderr
        .lines()
        .filter(|l| l.trim_start().starts_with("remote:"))
        .find_map(|l| l.find("https://").map(|i| l[i..].trim().to_string()));
    Ok(serde_json::json!({ "fallback": true, "branch": fallback, "prUrl": pr_url }))
}

/// Pull the current branch, fast-forward only — a diverged branch surfaces as
/// an error toast instead of a surprise merge commit. Returns git's summary
/// line ("Already up to date.", "Updating ab12..cd34", ...) for the toast.
#[tauri::command]
pub fn git_pull(path: String) -> Result<String, String> {
    git_out(&path, &["pull", "--ff-only"]).map(|s| s.trim().to_string())
}

/// Draft a commit message for the staged diff with a one-shot headless
/// `claude -p` call (haiku — this is a subject line, not a code task). The
/// prompt carries recent subjects so the draft matches the repo's style; big
/// diffs degrade to --stat so the call stays fast.
#[tauri::command]
pub fn git_commit_message(path: String) -> Result<String, String> {
    use std::io::Write;
    let mut diff = git_out(&path, &["diff", "--cached"])?;
    if diff.trim().is_empty() {
        return Err("nothing staged".into());
    }
    if diff.len() > 60_000 {
        let stat = git_out(&path, &["diff", "--cached", "--stat"]).unwrap_or_default();
        diff = format!("(diff too large — per-file summary instead)\n{stat}");
    }
    let log = git_out(&path, &["log", "--oneline", "-15"]).unwrap_or_default();
    let prompt = format!(
        "Write a git commit message for the staged diff below. Match the style of the \
         recent commit subjects (short imperative summary; body only if genuinely needed). \
         Reply with the commit message only — no quotes, no code fences, no commentary.\n\n\
         Recent commits:\n{log}\nStaged diff:\n{diff}"
    );
    let bin = crate::claude::find_claude().ok_or("claude CLI not found")?;
    let mut child = std::process::Command::new(bin)
        .args(["-p", "--model", "haiku"])
        .current_dir(&path)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn claude: {e}"))?;
    child
        .stdin
        .take()
        .ok_or("no stdin")?
        .write_all(prompt.as_bytes())
        .map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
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
