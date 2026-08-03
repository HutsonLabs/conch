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
use std::sync::{Arc, Mutex};

use notify::{RecursiveMode, Watcher};
use tauri::State;

use crate::ssh::{SshConn, SshManager};

/// anchor id -> live watcher (dropping it stops watching). Shared (Arc) so a
/// fallback watcher's callback can re-arm — replace itself in the map — when
/// the directory it really wants appears later.
type WatcherMap = Arc<Mutex<HashMap<String, notify::RecommendedWatcher>>>;

/// Where a watch's re-scans go: the command wires this to a
/// `worktree://changed` emit_all; tests wire a channel.
type WorktreeSink = Arc<dyn Fn(Vec<serde_json::Value>) + Send + Sync>;

#[derive(Default)]
pub struct WatchState {
    watchers: WatcherMap,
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
    let app_ev = app.clone();
    let id = anchor_id.clone();
    let repo = repo_path.clone();
    let sink: WorktreeSink = Arc::new(move |worktrees: Vec<serde_json::Value>| {
        let _ = crate::web::emit_all(
            &app_ev,
            "worktree://changed",
            serde_json::json!({
                "anchorId": id,
                "repoPath": repo,
                "worktrees": worktrees,
            }),
        );
    });
    arm_worktree_watch(state.watchers.clone(), anchor_id, repo_path, deduped_sink(sink), false)
}

/// Wrap a sink so identical consecutive scans are delivered once — the
/// fallback watches would otherwise broadcast an (almost always empty)
/// worktree://changed to every client on unrelated churn. Shared across
/// re-arms (the same Arc rides through), so the cache is per anchor.
pub(crate) fn deduped_sink(inner: WorktreeSink) -> WorktreeSink {
    let last: Mutex<Option<Vec<serde_json::Value>>> = Mutex::new(None);
    Arc::new(move |wts: Vec<serde_json::Value>| {
        {
            let mut g = last.lock().unwrap();
            if g.as_ref() == Some(&wts) {
                return;
            }
            *g = Some(wts.clone());
        }
        inner(wts);
    })
}

/// The deepest existing dir on the way to `<repo>/.claude/worktrees` — what a
/// NonRecursive watch should sit on right now. `.claude/worktrees` if present,
/// else `.claude` (we'll see worktrees/ appear), else the repo root (we'll see
/// .claude appear). None only if the repo itself is gone.
fn desired_watch_path(repo: &str) -> Option<std::path::PathBuf> {
    let root = std::path::Path::new(repo);
    for p in [root.join(".claude/worktrees"), root.join(".claude"), root.to_path_buf()] {
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// The watch seam: register (or re-register) the notify watcher for one
/// anchor's worktrees, reporting every re-scan through `sink`.
///
/// The watch is NonRecursive (recursively watching `.claude/worktrees` would
/// mean watching entire checked-out trees), so a watch armed on a fallback
/// parent dir cannot see one level deeper. When an event shows a deeper
/// target dir now exists, the callback RE-ARMS: it re-runs this fn off the
/// event thread, replacing itself in the map with a watcher on the real dir.
/// A scan is emitted right after every (re-)arm, so anything created in the
/// gap before the new watch went live is caught, and the frontend's
/// reconcile is idempotent.
pub(crate) fn arm_worktree_watch(
    watchers: WatcherMap,
    anchor_id: String,
    repo_path: String,
    sink: WorktreeSink,
    rearm: bool,
) -> Result<(), String> {
    let Some(watch_path) = desired_watch_path(&repo_path) else {
        // Repo dir itself is missing (deleted anchor path): nothing to follow.
        return Ok(());
    };

    // Is this watch sitting on a fallback parent (waiting for `.claude` /
    // `worktrees` to appear) rather than the worktrees dir itself?
    let on_fallback = watch_path != std::path::Path::new(&repo_path).join(".claude/worktrees");

    let armed = watch_path.clone();
    let cb_watchers = watchers.clone();
    let cb_id = anchor_id.clone();
    let cb_repo = repo_path.clone();
    let cb_sink = sink.clone();
    let mut watcher =
        notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            // A fallback parent watch sees every immediate-child event (file
            // saves, .git churn). Only the dirs it is waiting for matter;
            // drop everything else before any stat/scan/broadcast. Pathless
            // events (FSEvents coalescing) pass through — better a spurious
            // scan than a missed re-arm.
            if on_fallback
                && !ev.paths.is_empty()
                && !ev.paths.iter().any(|p| {
                    matches!(
                        p.file_name().and_then(|n| n.to_str()),
                        Some(".claude") | Some("worktrees")
                    )
                })
            {
                return;
            }
            // A deeper target dir appeared since we armed: re-point the watch.
            // Off-thread because re-arming drops this very watcher, and a
            // notify backend must not be torn down from its own callback.
            if desired_watch_path(&cb_repo).is_some_and(|want| want != armed) {
                let (w, id, repo, s) =
                    (cb_watchers.clone(), cb_id.clone(), cb_repo.clone(), cb_sink.clone());
                std::thread::spawn(move || {
                    let _ = arm_worktree_watch(w, id, repo, s, true);
                });
            }
            cb_sink(scan_worktrees(&cb_repo));
        })
        .map_err(|e| e.to_string())?;
    watcher
        .watch(&watch_path, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;

    // Insert under the lock; drop any replaced watcher after releasing it
    // (stopping a notify backend can wait on its event thread, which must
    // never need this lock to finish). A RE-arm only lands if the anchor is
    // still watched: unwatch_worktrees may have removed it while the re-arm
    // thread was in flight, and inserting then would resurrect a watcher (and
    // its AppHandle) under a dead id forever.
    let replaced = {
        let mut g = watchers.lock().unwrap();
        if rearm && !g.contains_key(&anchor_id) {
            drop(g);
            // The fresh watcher drops on return (outside the lock) and stops;
            // no post-arm emit for an anchor nobody follows anymore.
            return Ok(());
        }
        g.insert(anchor_id, watcher)
    };
    drop(replaced);

    // Post-arm scan: covers anything created between the triggering event and
    // the new watch going live (and is a harmless no-op reconcile otherwise).
    sink(scan_worktrees(&repo_path));
    Ok(())
}

/// Stop watching an anchor's worktrees (on removal). A remote anchor never
/// registered a watcher, so removing a missing key is a harmless no-op.
#[tauri::command(async)]
pub fn unwatch_worktrees(state: State<'_, WatchState>, anchor_id: String) -> Result<(), String> {
    state.watchers.lock().unwrap().remove(&anchor_id);
    Ok(())
}

// Real-filesystem tests: notify's FSEvents backend with its default config
// (latency 0, NoDefer) delivers events near-instantly and proved reliable
// here, so these use a real tempdir + notify events with generous timeouts
// rather than extracting the decision logic.
#[cfg(test)]
mod watch_rearm_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn temp_repo(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-wt-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn channel_sink() -> (WorktreeSink, mpsc::Receiver<Vec<serde_json::Value>>) {
        let (tx, rx) = mpsc::channel();
        (
            Arc::new(move |wts: Vec<serde_json::Value>| {
                let _ = tx.send(wts);
            }),
            rx,
        )
    }

    /// Drain scans until one lists `name`, or the timeout passes.
    fn saw_worktree(
        rx: &mpsc::Receiver<Vec<serde_json::Value>>,
        name: &str,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(wts) => {
                    if wts.iter().any(|w| w["name"] == name) {
                        return true;
                    }
                }
                Err(_) => break,
            }
        }
        false
    }

    /// The confirmed sev-3: repo has `.claude/` but no worktrees dir yet, so
    /// the watch falls back to `.claude`. When `.claude/worktrees` appears the
    /// watch must re-arm onto it, so a worktree created afterwards (one level
    /// below the fallback watch — invisible to it) still reaches the sink.
    #[test]
    fn fallback_claude_watch_rearms_when_the_worktrees_dir_appears() {
        let repo = temp_repo("rearm");
        std::fs::create_dir(repo.join(".claude")).unwrap();
        let map: WatcherMap = Arc::default();
        let (sink, rx) = channel_sink();
        arm_worktree_watch(
            map.clone(),
            "anchor-rearm".into(),
            repo.to_string_lossy().into_owned(),
            sink,
            false,
        )
        .unwrap();

        // Let the watch go live, then create the dir the watch really wants…
        std::thread::sleep(Duration::from_millis(250));
        std::fs::create_dir(repo.join(".claude/worktrees")).unwrap();
        // …and give the fallback event (and any re-arm) time to land, so the
        // worktree below is deterministically "created after the dir existed" —
        // the case the one-shot fallback can never see.
        std::thread::sleep(Duration::from_millis(750));
        std::fs::create_dir(repo.join(".claude/worktrees/demo")).unwrap();

        let seen = saw_worktree(&rx, "demo", Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&repo);
        assert!(
            seen,
            "a worktree created after .claude/worktrees appeared must be scanned \
             and reported without re-registering the watch"
        );
    }

    /// Harder variant: no `.claude` at all at watch time. Registering nothing
    /// (today's behavior) leaves worktree-following silently dead for the whole
    /// run; the watch must arm on the repo root and climb down as dirs appear.
    #[test]
    fn repo_without_claude_dir_still_follows_later_worktrees() {
        let repo = temp_repo("noclaude");
        let map: WatcherMap = Arc::default();
        let (sink, rx) = channel_sink();
        arm_worktree_watch(
            map.clone(),
            "anchor-noclaude".into(),
            repo.to_string_lossy().into_owned(),
            sink,
            false,
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(250));
        std::fs::create_dir_all(repo.join(".claude/worktrees")).unwrap();
        std::thread::sleep(Duration::from_millis(750));
        std::fs::create_dir(repo.join(".claude/worktrees/demo")).unwrap();

        let seen = saw_worktree(&rx, "demo", Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&repo);
        assert!(
            seen,
            "an anchor with no .claude dir yet must still surface worktrees \
             created later in the run"
        );
    }

    /// A re-arm that lands AFTER unwatch_worktrees removed the anchor must not
    /// resurrect the watcher: inserting under a dead id would leak a live
    /// notify backend (and its AppHandle) broadcasting for a deleted anchor
    /// forever. Exercised at the seam: rearm=true against a map the anchor is
    /// no longer in — exactly the in-flight-thread interleaving.
    #[test]
    fn a_rearm_landing_after_unwatch_does_not_resurrect_the_watcher() {
        let repo = temp_repo("resurrect");
        std::fs::create_dir_all(repo.join(".claude/worktrees")).unwrap();
        let map: WatcherMap = Arc::default();
        let (sink, _rx) = channel_sink();

        // The anchor was unwatched while the re-arm thread was in flight.
        arm_worktree_watch(
            map.clone(),
            "anchor-gone".into(),
            repo.to_string_lossy().into_owned(),
            sink.clone(),
            true,
        )
        .unwrap();
        assert!(
            map.lock().unwrap().is_empty(),
            "a re-arm for an unwatched anchor must not re-insert a watcher"
        );

        // While one that IS still present re-arms in place.
        arm_worktree_watch(
            map.clone(),
            "anchor-live".into(),
            repo.to_string_lossy().into_owned(),
            sink.clone(),
            false,
        )
        .unwrap();
        arm_worktree_watch(
            map.clone(),
            "anchor-live".into(),
            repo.to_string_lossy().into_owned(),
            sink,
            true,
        )
        .unwrap();
        assert!(
            map.lock().unwrap().contains_key("anchor-live"),
            "a re-arm for a still-watched anchor replaces its watcher"
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// The repo-root fallback watch sees every immediate-child event (file
    /// saves, .git churn). Only `.claude`/`worktrees` events — the dirs it is
    /// waiting for — may trigger a scan/emit; everything else must be dropped
    /// before any stat/scan/broadcast. The re-arm path must survive the filter.
    #[test]
    fn root_file_churn_is_filtered_but_claude_creation_still_rearms() {
        let repo = temp_repo("churn");
        let map: WatcherMap = Arc::default();
        let (sink, rx) = channel_sink();
        arm_worktree_watch(
            map.clone(),
            "anchor-churn".into(),
            repo.to_string_lossy().into_owned(),
            sink,
            false,
        )
        .unwrap();
        // Drain the post-arm scan (and any FSEvents settle noise).
        std::thread::sleep(Duration::from_millis(250));
        while rx.try_recv().is_ok() {}

        // Unrelated churn on the watched root: no emits at all.
        std::fs::write(repo.join("noise.txt"), "x").unwrap();
        std::fs::write(repo.join("noise.txt"), "xy").unwrap();
        std::thread::sleep(Duration::from_millis(1000));
        assert!(
            rx.try_recv().is_err(),
            "root file churn must not produce worktree://changed emits"
        );

        // The event it exists for still re-arms and follows worktrees.
        std::fs::create_dir_all(repo.join(".claude/worktrees")).unwrap();
        std::thread::sleep(Duration::from_millis(750));
        std::fs::create_dir(repo.join(".claude/worktrees/demo")).unwrap();
        let seen = saw_worktree(&rx, "demo", Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&repo);
        assert!(seen, "filtering must not eat the .claude/worktrees creation events");
    }

    /// The emit dedupe seam: identical consecutive scans reach the inner sink
    /// once; a changed scan passes through.
    #[test]
    fn deduped_sink_swallows_identical_consecutive_scans() {
        let count = Arc::new(Mutex::new(0usize));
        let c = count.clone();
        let sink = deduped_sink(Arc::new(move |_| {
            *c.lock().unwrap() += 1;
        }));
        sink(vec![]);
        sink(vec![]);
        assert_eq!(
            *count.lock().unwrap(),
            1,
            "an unchanged scan must not be re-broadcast to every client"
        );
        sink(vec![serde_json::json!({ "name": "demo" })]);
        assert_eq!(*count.lock().unwrap(), 2, "a changed scan passes through");
        sink(vec![serde_json::json!({ "name": "demo" })]);
        assert_eq!(*count.lock().unwrap(), 2, "…and is then deduped in turn");
    }
}
