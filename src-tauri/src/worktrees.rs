// Worktree awareness. The app *follows* Claude's worktrees — it never creates
// them. Each anchored repo is watched at `.claude/worktrees/`; when Claude
// spins up a worktree there, we surface it as a child anchor nested under the
// repo. Also exposes a git branch + dirty readout for the anchor status.
//
// Every git_* command that operates on a working tree gains `conn:
// Option<SshConn>`. `None` runs the EXACT original local `git` (Command::new);
// `Some(conn)` runs the SAME subcommand on the remote host via ssh `exec`
// (`git -C '<path>' <args>`, every arg shell-quoted), and both arms feed the
// identical parser so return shapes are byte-for-byte the same. Worktree
// management (list/create/watch) is local-filesystem + notify specific, so it
// DEGRADES for remote anchors (see each command).

use std::collections::HashMap;
use std::sync::Mutex;

use notify::{RecursiveMode, Watcher};
use tauri::State;

use crate::ssh::{SshConn, SshManager};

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
/// Remote anchors have no local `.claude/worktrees` tree to follow, so this
/// degrades to an empty list (worktree creation is unsupported remotely too).
#[tauri::command(async)]
pub fn list_worktrees(repo_path: String, conn: Option<SshConn>) -> Vec<serde_json::Value> {
    if conn.is_some() {
        return vec![];
    }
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
///
/// Remote anchors can't participate: the worktree dir + notify watcher are
/// local-filesystem specific and the child anchor would need its own remote
/// working tree. DEGRADE with a clear error so the UI can hide the affordance.
#[tauri::command(async)]
pub fn create_worktree(
    repo_path: String,
    name: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    if conn.is_some() {
        return Err("worktrees not supported on remote workspaces".into());
    }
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

// Single-quote a string for a POSIX shell so arbitrary paths/args can't break
// out of the remote `git` command line.
fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Run `git -C <path> <args>`, locally or on the remote host, and return
/// (stdout, stderr, success). The remote arm rebuilds the same argv, shell-
/// quoted, over ssh `exec`, so stdout parses byte-for-byte like the local path.
fn git_raw(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    path: &str,
    args: &[&str],
) -> Result<(String, String, bool), String> {
    match conn {
        None => {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(path)
                .args(args)
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
                out.status.success(),
            ))
        }
        Some(c) => {
            let mut cmd = format!("git -C {}", sq(path));
            for a in args {
                cmd.push(' ');
                cmd.push_str(&sq(a));
            }
            let (out, err, code) = mgr.exec(c, &cmd)?;
            Ok((out, err, code == 0))
        }
    }
}

/// Run git in `path` and return trimmed-stderr errors, raw stdout on success.
/// conn-aware (`None` = local, `Some` = remote); the same parser consumes both.
fn git_out(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    path: &str,
    args: &[&str],
) -> Result<String, String> {
    let (out, err, ok) = git_raw(mgr, conn, path, args)?;
    if ok {
        Ok(out)
    } else {
        Err(err.trim().to_string())
    }
}

/// Git branch + dirty flag for a directory, for the anchor's status readout.
#[tauri::command(async)]
pub fn git_status(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    let mgr = ssh_mgr.inner();
    // Same leniency as the original local probe: any failure/absence reads as
    // "no branch" / "clean" rather than erroring the status readout.
    let branch = git_raw(mgr, &conn, &path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| o.trim().to_string())
        .filter(|b| !b.is_empty());
    let dirty = git_raw(mgr, &conn, &path, &["status", "--porcelain"])
        .map(|(o, _, _)| !o.is_empty())
        .unwrap_or(false);
    Ok(serde_json::json!({ "branch": branch, "dirty": dirty }))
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
#[tauri::command(async)]
pub fn git_changed_files(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<Vec<serde_json::Value>, String> {
    let stdout = git_out(ssh_mgr.inner(), &conn, &path, &["status", "--porcelain"])?;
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

/// numstat spells renames as `old => new` or `pre{a => b}post`. The sidebar
/// keys everything on the NEW path (git_changed_files reports that), so collapse
/// both forms to it here — otherwise a renamed file's counts would never line up
/// with its row.
fn numstat_path(p: &str) -> String {
    let Some(arrow) = p.find(" => ") else {
        return p.to_string();
    };
    if let (Some(open), Some(close)) = (p.find('{'), p.find('}')) {
        if open < arrow && arrow < close {
            // `a/{ => b}/c` can leave an empty segment; collapse it.
            let joined = format!("{}{}{}", &p[..open], &p[arrow + 4..close], &p[close + 1..]);
            return joined.replace("//", "/");
        }
    }
    p[arrow + 4..].to_string()
}

/// Parse `git diff --numstat` output onto `rows`. Binary files report "-" for
/// both counts; they're real changes, so keep the row and score them 0 rather
/// than dropping or erroring on them.
fn parse_numstat(out: &str, rows: &mut Vec<(String, u64, u64)>) {
    for line in out.lines() {
        let mut f = line.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        rows.push((numstat_path(p), a.parse().unwrap_or(0), d.parse().unwrap_or(0)));
    }
}

/// Per-file and repo-wide added/deleted line counts for the working tree, for
/// the titlebar's `+N −M` readout and the git view's per-row badges. Returns
/// { files: [{path, added, deleted}], added, deleted, files_changed }.
///
/// One `diff --numstat HEAD` covers staged *and* unstaged edits in a single
/// round-trip (this is polled every few seconds, and each call is an ssh exec
/// for remote anchors). Untracked files aren't in that diff, so they're listed
/// once and then diffed against /dev/null — `--no-index` takes two paths, so
/// that costs one call per file; capped, since a readout of a 500-file untracked
/// dump isn't worth 500 ssh round-trips (the totals stay honest for every real
/// working-tree state, and the cap only bites on freshly-cloned-junk trees).
///
/// Lenient like git_status: a non-repo, or a repo with no HEAD yet, reads as
/// "nothing changed" rather than raising an error dialog on a 3s poll.
#[tauri::command(async)]
pub fn git_diff_stat(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    const MAX_UNTRACKED: usize = 64;
    let mgr = ssh_mgr.inner();
    let mut rows: Vec<(String, u64, u64)> = vec![];
    if let Ok((out, _, true)) = git_raw(mgr, &conn, &path, &["diff", "--numstat", "HEAD"]) {
        parse_numstat(&out, &mut rows);
    }
    let untracked = git_raw(mgr, &conn, &path, &["ls-files", "--others", "--exclude-standard"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| o)
        .unwrap_or_default();
    for f in untracked.lines().filter(|l| !l.is_empty()).take(MAX_UNTRACKED) {
        // --no-index exits 1 whenever it emits a diff, so take stdout regardless.
        if let Ok((out, _, _)) =
            git_raw(mgr, &conn, &path, &["diff", "--no-index", "--numstat", "--", "/dev/null", f])
        {
            parse_numstat(&out, &mut rows);
        }
    }
    let added: u64 = rows.iter().map(|r| r.1).sum();
    let deleted: u64 = rows.iter().map(|r| r.2).sum();
    let files: Vec<serde_json::Value> = rows
        .iter()
        .map(|(p, a, d)| serde_json::json!({ "path": p, "added": a, "deleted": d }))
        .collect();
    Ok(serde_json::json!({
        "files": files,
        "added": added,
        "deleted": deleted,
        "files_changed": rows.len(),
    }))
}

/// Unified diff for one changed file: the index vs HEAD when `staged`, the
/// worktree vs index otherwise. Untracked files (no diff against the index)
/// synthesize an all-additions diff via --no-index, which exits 1 whenever it
/// produces output — so its stdout is taken regardless of status.
#[tauri::command(async)]
pub fn git_file_diff(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    file: String,
    staged: bool,
    conn: Option<SshConn>,
) -> Result<String, String> {
    let mgr = ssh_mgr.inner();
    let text = if staged {
        git_out(mgr, &conn, &path, &["diff", "--cached", "--", &file])?
    } else {
        git_out(mgr, &conn, &path, &["diff", "--", &file])?
    };
    if !text.is_empty() || staged {
        return Ok(text);
    }
    // --no-index against /dev/null exits 1 while still emitting the diff; take
    // its stdout regardless of status (same as the local path did).
    let (out, _, _) = git_raw(mgr, &conn, &path, &["diff", "--no-index", "--", "/dev/null", &file])?;
    Ok(out)
}

/// Stage one path (file, or directory for untracked trees).
#[tauri::command(async)]
pub fn git_stage(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    file: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    git_out(ssh_mgr.inner(), &conn, &path, &["add", "--", &file]).map(|_| ())
}

/// Unstage one path. `restore --staged` needs a HEAD to restore from; in a
/// repo with no commits yet fall back to dropping the path from the index.
#[tauri::command(async)]
pub fn git_unstage(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    file: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let mgr = ssh_mgr.inner();
    git_out(mgr, &conn, &path, &["restore", "--staged", "--", &file])
        .or_else(|_| git_out(mgr, &conn, &path, &["rm", "-r", "--cached", "-q", "--", &file]))
        .map(|_| ())
}

/// Throw away unstaged worktree changes to one tracked path. Untracked files
/// are discarded by the frontend via fs_trash instead, so they stay
/// recoverable.
#[tauri::command(async)]
pub fn git_discard(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    file: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    git_out(ssh_mgr.inner(), &conn, &path, &["restore", "--", &file]).map(|_| ())
}

/// Commit the index with `message`.
#[tauri::command(async)]
pub fn git_commit(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    message: String,
    conn: Option<SshConn>,
) -> Result<String, String> {
    git_out(ssh_mgr.inner(), &conn, &path, &["commit", "-m", &message]).map(|s| s.trim().to_string())
}

/// Push the current branch. When it has no upstream yet, retry with
/// `-u origin <branch>` so first pushes work without a terminal round-trip.
/// When the remote rejects the push because the branch is protected (GitHub
/// GH006, Gitea/GitLab wording all contains "protected"), fall back to
/// pushing HEAD to `push/<branch>-<short-sha>` — local refs stay untouched,
/// and the name is derived from HEAD so retrying the same commit is
/// idempotent. Returns { fallback, branch, prUrl }, where prUrl is the
/// PR-create link the remote advertises in its push response, if any.
#[tauri::command(async)]
pub fn git_push(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    let mgr = ssh_mgr.inner();
    let direct = git_out(mgr, &conn, &path, &["push"]).map(|_| ()).or_else(|first_err| {
        if !first_err.contains("no upstream") {
            return Err(first_err);
        }
        let branch = git_out(mgr, &conn, &path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        git_out(mgr, &conn, &path, &["push", "-u", "origin", branch.trim()]).map(|_| ())
    });
    let err = match direct {
        Ok(()) => return Ok(serde_json::json!({ "fallback": false })),
        Err(e) => e,
    };
    let lower = err.to_lowercase();
    if !lower.contains("protected") && !lower.contains("gh006") {
        return Err(err);
    }
    let branch = git_out(mgr, &conn, &path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let short = git_out(mgr, &conn, &path, &["rev-parse", "--short", "HEAD"])?;
    let fallback = format!("push/{}-{}", branch.trim(), short.trim());
    let refspec = format!("HEAD:refs/heads/{fallback}");
    let (_, stderr, ok) = git_raw(mgr, &conn, &path, &["push", "origin", &refspec])?;
    if !ok {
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
#[tauri::command(async)]
pub fn git_pull(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<String, String> {
    git_out(ssh_mgr.inner(), &conn, &path, &["pull", "--ff-only"]).map(|s| s.trim().to_string())
}

/// The in-flight draft child, so `git_commit_message_cancel` can kill it and
/// the watchdog can time it out. Only one draft runs at a time — starting a
/// second one kills the first.
static DRAFT_CHILD: Mutex<Option<std::process::Child>> = Mutex::new(None);

/// Kill whatever draft is in flight. The reader loop sees stdout close and
/// unwinds on its own, so this only has to pull the trigger.
fn kill_draft() {
    if let Ok(mut g) = DRAFT_CHILD.lock() {
        if let Some(mut c) = g.take() {
            let _ = c.kill();
        }
    }
}

/// Cancel an in-flight draft (the ✨ button doubles as a stop button).
#[tauri::command(async)]
pub fn git_commit_message_cancel() {
    kill_draft();
}

/// Draft a commit message for the staged diff with a one-shot headless
/// `claude -p` call (haiku — this is a subject line, not a code task). The
/// prompt carries recent subjects so the draft matches the repo's style; big
/// diffs degrade to --stat so the call stays fast. For a remote anchor the
/// diff/log are read over ssh, but `claude` still runs LOCALLY on the fetched
/// text — it only needs the diff, not the working tree — so we don't set a
/// (nonexistent-locally) remote current_dir in that arm.
///
/// The call takes 5-25s, so it *streams*: stdout is `--output-format
/// stream-json`, and every text delta goes out as a `git://draft` event that
/// the composer appends live. The return value is still the whole message, so
/// callers that don't listen behave exactly as before.
///
/// The flags matter. `--tools ""` keeps a text task from turning into a file-
/// reading agent loop (the biggest source of latency variance);
/// `--no-session-persistence` keeps one throwaway transcript per draft out of
/// ~/.claude/projects, which is the same directory the sessions drawer lists;
/// no MCP servers and no settings files mean no server boot and no user hooks
/// firing for a commit subject.
#[tauri::command(async)]
pub fn git_commit_message(
    app: tauri::AppHandle,
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<String, String> {
    use std::io::{BufRead, Write};
    let mgr = ssh_mgr.inner();
    let mut diff = git_out(mgr, &conn, &path, &["diff", "--cached"])?;
    if diff.trim().is_empty() {
        return Err("nothing staged".into());
    }
    if diff.len() > 60_000 {
        let stat = git_out(mgr, &conn, &path, &["diff", "--cached", "--stat"]).unwrap_or_default();
        diff = format!("(diff too large — per-file summary instead)\n{stat}");
    }
    let log = git_out(mgr, &conn, &path, &["log", "--oneline", "-15"]).unwrap_or_default();
    let prompt = format!(
        "Write a git commit message for the staged diff below. Match the style of the \
         recent commit subjects (short imperative summary; body only if genuinely needed). \
         Reply with the commit message only — no quotes, no code fences, no commentary.\n\n\
         Recent commits:\n{log}\nStaged diff:\n{diff}"
    );
    let bin = crate::claude::find_claude().ok_or("claude CLI not found")?;
    let mut command = std::process::Command::new(bin);
    command.args([
        "-p",
        "--model",
        "haiku",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose", // stream-json + -p requires it
        "--tools",
        "",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--mcp-config",
        r#"{"mcpServers":{}}"#,
        "--setting-sources",
        "",
    ]);
    // Local anchor: run in the repo so claude picks up its config. Remote path
    // doesn't exist on this host, so skip cwd (message drafting doesn't need it).
    if conn.is_none() {
        command.current_dir(&path);
    }
    let mut child = command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn claude: {e}"))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;

    // Register before writing: the prompt can be ~60KB, more than a pipe buffer
    // holds, so the write below blocks until claude drains it — and cancelling
    // during *that* has to work too.
    kill_draft(); // a second click supersedes the first draft
    if let Ok(mut g) = DRAFT_CHILD.lock() {
        *g = Some(child);
    }
    // Watchdog: a wedged CLI must not leave the button spinning forever.
    let app_wd = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(90));
        let live = DRAFT_CHILD.lock().map(|g| g.is_some()).unwrap_or(false);
        if live {
            kill_draft();
            let _ = crate::web::emit_all(&app_wd, "git://draft", serde_json::json!({ "phase": "timeout" }));
        }
    });

    let _ = crate::web::emit_all(&app, "git://draft", serde_json::json!({ "phase": "start" }));
    // A dead child turns this into EPIPE rather than a hang, so it's safe to
    // write the whole prompt before reading a line back.
    let wrote = stdin.write_all(prompt.as_bytes());
    drop(stdin); // EOF — claude waits for it before answering
    wrote.map_err(|_| "claude exited before reading the prompt".to_string())?;

    let mut text = String::new();
    for line in std::io::BufReader::new(stdout).lines().map_while(Result::ok) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let ev = &v["event"];
        match ev["delta"]["type"].as_str() {
            // The visible message, token by token.
            Some("text_delta") => {
                let d = ev["delta"]["text"].as_str().unwrap_or("");
                text.push_str(d);
                let _ = crate::web::emit_all(&app, "git://draft", serde_json::json!({ "phase": "text", "delta": d }));
            }
            // Haiku thinks before it writes; say so rather than showing nothing.
            Some("thinking_delta") => {
                let _ = crate::web::emit_all(&app, "git://draft", serde_json::json!({ "phase": "thinking" }));
            }
            _ => {}
        }
    }

    // Take the child back before waiting: a cancel that lands now finds the
    // slot empty and leaves this reap alone.
    let child = DRAFT_CHILD.lock().ok().and_then(|mut g| g.take());
    let Some(mut child) = child else {
        return Err("cancelled".into());
    };
    let status = child.wait().map_err(|e| e.to_string())?;
    let text = text.trim().to_string();
    if !status.success() && text.is_empty() {
        let mut err = String::new();
        let _ = std::io::Read::read_to_string(&mut std::io::BufReader::new(stderr), &mut err);
        let err = err.trim();
        return Err(if err.is_empty() { "claude failed".into() } else { err.to_string() });
    }
    let _ = crate::web::emit_all(&app, "git://draft", serde_json::json!({ "phase": "done" }));
    Ok(text)
}

/// Local branch names for the titlebar branch selector.
#[tauri::command(async)]
pub fn git_branches(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<Vec<String>, String> {
    let stdout = git_out(
        ssh_mgr.inner(),
        &conn,
        &path,
        &["branch", "--list", "--format=%(refname:short)"],
    )?;
    Ok(stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect())
}

/// Switch a repo to a local branch (titlebar branch selector). Errors (dirty
/// conflicts, branch checked out in another worktree, …) surface verbatim.
#[tauri::command(async)]
pub fn git_checkout(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    branch: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    git_out(ssh_mgr.inner(), &conn, &path, &["checkout", &branch]).map(|_| ())
}

/// Watch `<repo>/.claude/worktrees` for Claude-created worktrees. On any change
/// we re-scan and emit the full list, so the frontend reconciles nested anchors
/// (robust against FSEvents coalescing / empty event paths). Replaces any
/// existing watcher for this anchor.
///
/// Remote anchors have no local worktrees tree and notify can't watch a remote
/// filesystem, so this is a no-op for them (worktrees don't apply remotely).
#[tauri::command(async)]
pub fn watch_worktrees(
    app: tauri::AppHandle,
    state: State<'_, WatchState>,
    anchor_id: String,
    repo_path: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    if conn.is_some() {
        return Ok(());
    }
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
                let _ = crate::web::emit_all(&app_ev, 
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

/// Stop watching an anchor's worktrees (on removal). A remote anchor never
/// registered a watcher, so removing a missing key is a harmless no-op.
#[tauri::command(async)]
pub fn unwatch_worktrees(state: State<'_, WatchState>, anchor_id: String) -> Result<(), String> {
    state.watchers.lock().unwrap().remove(&anchor_id);
    Ok(())
}
