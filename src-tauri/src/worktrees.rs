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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use notify::{RecursiveMode, Watcher};
use tauri::{Manager, State};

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

/// Parse `git worktree list --porcelain`: blank-line-separated blocks, each
/// with a `worktree <path>` line and optionally `branch refs/heads/<name>`.
fn parse_worktree_list(out: &str) -> Vec<(String, Option<String>)> {
    let mut res = vec![];
    let mut path: Option<String> = None;
    let mut branch: Option<String> = None;
    for line in out.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            if let Some(p) = path.take() {
                res.push((p, branch.take()));
            }
            branch = None;
        } else if let Some(p) = line.strip_prefix("worktree ") {
            path = Some(p.to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
        }
    }
    res
}

/// The worktrees currently present under a repo (for the initial scan), from
/// `git worktree list --porcelain` — git is the source of truth, and the SSH
/// seam makes this work for remote anchors too. Still filtered to
/// `.claude/worktrees` paths: the auto-follow flow only tracks Claude's
/// worktrees. Falls back to the original directory scan if git fails (e.g.
/// the anchor isn't a repo yet).
#[tauri::command(async)]
pub fn list_worktrees(
    ssh_mgr: State<'_, SshManager>,
    repo_path: String,
    conn: Option<SshConn>,
) -> Vec<serde_json::Value> {
    let listed = git_raw(ssh_mgr.inner(), &conn, &repo_path, &["worktree", "list", "--porcelain"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| parse_worktree_list(&o));
    let Some(entries) = listed else {
        return if conn.is_some() { vec![] } else { scan_worktrees(&repo_path) };
    };
    entries
        .into_iter()
        .filter(|(p, _)| p.contains("/.claude/worktrees/"))
        .map(|(p, b)| {
            let name = p.rsplit('/').next().unwrap_or(&p).to_string();
            serde_json::json!({ "name": name, "path": p, "branch": b })
        })
        .collect()
}

/// Remove a worktree via `git worktree remove` (never `--force` unless the
/// caller asked), then `git worktree prune`, then delete its `hut/<slug>`
/// branch — but only when merged (`branch -d`, which refuses otherwise) and
/// only for hut/-namespaced branches, so user branches are never touched.
/// Returns { branch, branchDeleted }.
#[tauri::command(async)]
pub fn remove_worktree(
    ssh_mgr: State<'_, SshManager>,
    repo_path: String,
    worktree_path: String,
    force: Option<bool>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    let mgr = ssh_mgr.inner();
    // Capture the branch before removal; afterwards git no longer knows it.
    let branch = git_raw(mgr, &conn, &repo_path, &["worktree", "list", "--porcelain"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .and_then(|(o, _, _)| {
            parse_worktree_list(&o)
                .into_iter()
                .find(|(p, _)| *p == worktree_path)
                .and_then(|(_, b)| b)
        });
    let mut args = vec!["worktree", "remove"];
    if force.unwrap_or(false) {
        args.push("--force");
    }
    args.push("--");
    args.push(&worktree_path);
    git_out(mgr, &conn, &repo_path, &args)?;
    let _ = git_raw(mgr, &conn, &repo_path, &["worktree", "prune"]);
    let branch_deleted = match &branch {
        Some(b) if b.starts_with("hut/") => {
            git_raw(mgr, &conn, &repo_path, &["branch", "-d", "--", b])
                .map(|(_, _, ok)| ok)
                .unwrap_or(false)
        }
        _ => false,
    };
    Ok(serde_json::json!({ "branch": branch, "branchDeleted": branch_deleted }))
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

/// How long a git invocation may run before it's declared hung. Network
/// commands get a longer leash; everything else is local index/tree work
/// where 15s already means something is wedged.
fn git_timeout(args: &[&str]) -> std::time::Duration {
    match args.first() {
        Some(&"push") | Some(&"pull") | Some(&"fetch") => std::time::Duration::from_secs(60),
        _ => std::time::Duration::from_secs(15),
    }
}

/// Run `git -C <path> <args>`, locally or on the remote host, and return
/// (stdout, stderr, success). The remote arm rebuilds the same argv, shell-
/// quoted, over ssh `exec`, so stdout parses byte-for-byte like the local path.
///
/// Every invocation runs with GIT_TERMINAL_PROMPT=0 and under a deadline
/// (git_timeout): a credential prompt or a hung remote must fail fast with a
/// clear error instead of parking a runtime worker behind a spinner.
/// GIT_OPTIONAL_LOCKS=0 rides along on every call too: the status service
/// polls repos every few seconds, and an optional-lock status run rewrites
/// the index — contending with the user's own git (index.lock) for a refresh
/// nobody asked to persist.
fn git_raw(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    path: &str,
    args: &[&str],
) -> Result<(String, String, bool), String> {
    let timeout = git_timeout(args);
    let timed_out = || {
        format!("git {} timed out after {}s", args.first().unwrap_or(&""), timeout.as_secs())
    };
    match conn {
        None => {
            use std::io::Read;
            let mut child = std::process::Command::new("git")
                .arg("-C")
                .arg(path)
                .args(args)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_OPTIONAL_LOCKS", "0")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .map_err(|e| e.to_string())?;
            // Drain the pipes off-thread so a chatty command can't deadlock
            // against a full pipe buffer while this thread polls for exit.
            let mut stdout = child.stdout.take().ok_or("no stdout")?;
            let mut stderr = child.stderr.take().ok_or("no stderr")?;
            let out_h = std::thread::spawn(move || {
                let mut b = Vec::new();
                let _ = stdout.read_to_end(&mut b);
                b
            });
            let err_h = std::thread::spawn(move || {
                let mut b = Vec::new();
                let _ = stderr.read_to_end(&mut b);
                b
            });
            let deadline = std::time::Instant::now() + timeout;
            let status = loop {
                match child.try_wait().map_err(|e| e.to_string())? {
                    Some(s) => break s,
                    None if std::time::Instant::now() >= deadline => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(timed_out());
                    }
                    None => std::thread::sleep(std::time::Duration::from_millis(25)),
                }
            };
            let out = out_h.join().unwrap_or_default();
            let err = err_h.join().unwrap_or_default();
            Ok((
                String::from_utf8_lossy(&out).into_owned(),
                String::from_utf8_lossy(&err).into_owned(),
                status.success(),
            ))
        }
        Some(c) => {
            let mut cmd = format!("GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -C {}", sq(path));
            for a in args {
                cmd.push(' ');
                cmd.push_str(&sq(a));
            }
            // exec_deadline evicts the pooled connection on expiry — the same
            // self-healing "Reconnect workspace" relies on.
            match mgr.exec_deadline(c, &cmd, timeout)? {
                Some((out, err, code)) => Ok((out, err, code == 0)),
                None => Err(timed_out()),
            }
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

/// Which multi-step git operation is mid-flight, from the git-dir's marker
/// files. The git-dir is resolved via `rev-parse --absolute-git-dir` because
/// a worktree's `.git` is a pointer file, not the directory holding the
/// markers. Remote: the probes collapse into one shell line, one ssh exec.
fn repo_op_state(mgr: &SshManager, conn: &Option<SshConn>, path: &str) -> Option<&'static str> {
    match conn {
        None => {
            let (out, _, ok) =
                git_raw(mgr, conn, path, &["rev-parse", "--absolute-git-dir"]).ok()?;
            if !ok {
                return None;
            }
            let gd = std::path::PathBuf::from(out.trim());
            if gd.join("MERGE_HEAD").exists() {
                Some("merge")
            } else if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
                Some("rebase")
            } else if gd.join("CHERRY_PICK_HEAD").exists() {
                Some("cherry-pick")
            } else {
                None
            }
        }
        Some(c) => {
            let cmd = format!(
                "d=$(GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -C {} rev-parse --absolute-git-dir 2>/dev/null) || exit 0; \
                 if test -e \"$d/MERGE_HEAD\"; then echo merge; \
                 elif test -e \"$d/rebase-merge\" -o -e \"$d/rebase-apply\"; then echo rebase; \
                 elif test -e \"$d/CHERRY_PICK_HEAD\"; then echo cherry-pick; fi",
                sq(path)
            );
            let (out, _, _) = mgr.exec_deadline(c, &cmd, std::time::Duration::from_secs(15)).ok()??;
            match out.trim() {
                "merge" => Some("merge"),
                "rebase" => Some("rebase"),
                "cherry-pick" => Some("cherry-pick"),
                _ => None,
            }
        }
    }
}

/// Git branch + dirty flag for a directory, for the anchor's status readout.
/// A git failure no longer reads as "clean": `error` carries git's stderr so
/// the UI can distinguish a broken repo from a spotless one, and `op` reports
/// an in-progress merge/rebase/cherry-pick.
///
/// When the status service (git_status_watch) already polls this repo, the
/// answer comes from its last snapshot — zero extra git processes; unwatched
/// repos (anchors.js startup fan-out) still run git directly.
#[tauri::command(async)]
pub fn git_status(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    if let Some(s) = service_snapshot(&path, &conn) {
        // Legacy branch semantics: rev-parse --abbrev-ref prints "HEAD" when
        // detached, so the snapshot's detached flag maps back to that.
        let branch = if s["detached"].as_bool().unwrap_or(false) {
            serde_json::Value::String("HEAD".into())
        } else {
            s["branch"].clone()
        };
        return Ok(serde_json::json!({
            "branch": branch, "dirty": s["dirty"], "error": s["error"], "op": s["op"],
        }));
    }
    let mgr = ssh_mgr.inner();
    // Branch stays lenient: an unborn HEAD or a non-repo reads as "no branch".
    let branch = git_raw(mgr, &conn, &path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| o.trim().to_string())
        .filter(|b| !b.is_empty());
    let (dirty, error) = match git_raw(mgr, &conn, &path, &["status", "--porcelain", "-z"]) {
        Ok((o, _, true)) => (!o.is_empty(), None),
        Ok((_, e, false)) => (false, Some(e.trim().to_string())),
        Err(e) => (false, Some(e)),
    };
    let op = if error.is_none() { repo_op_state(mgr, &conn, &path) } else { None };
    Ok(serde_json::json!({ "branch": branch, "dirty": dirty, "error": error, "op": op }))
}

/// Porcelain status byte -> the single letter the sidebar shows. `U` (an
/// unmerged side) maps to "C" — conflicts must not masquerade as plain edits.
fn status_letter(c: u8) -> &'static str {
    match c {
        b'M' | b'T' => "M",
        b'A' | b'C' => "A",
        b'D' => "D",
        b'R' => "R",
        b'U' => "C",
        _ => "",
    }
}

/// The porcelain XY pairs that mean "unmerged" (git-status(1)): both-modified,
/// both-added, both-deleted, and the added/deleted-by-us/them mixes.
fn is_conflict(xy: &str) -> bool {
    matches!(xy, "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU")
}

/// Parse `git status --porcelain -z` output. Records are NUL-delimited with
/// paths verbatim — no core.quotePath quoting, so spaces, quotes, and UTF-8
/// survive. A rename/copy record is followed by one extra NUL-separated
/// record holding the ORIGINAL path; the entry reports the new path.
fn parse_status_z(stdout: &str) -> Vec<serde_json::Value> {
    let mut files = vec![];
    let mut records = stdout.split('\0');
    while let Some(rec) = records.next() {
        if rec.len() < 4 || rec.as_bytes()[2] != b' ' {
            continue;
        }
        let (xy, rest) = rec.split_at(2);
        let p = &rest[1..];
        let (x, y) = (xy.as_bytes()[0], xy.as_bytes()[1]);
        let orig = if x == b'R' || x == b'C' || y == b'R' || y == b'C' {
            records.next().filter(|o| !o.is_empty())
        } else {
            None
        };
        let conflicted = is_conflict(xy);
        let status = if conflicted {
            "C"
        } else {
            match xy {
                "??" => "U",
                s if s.contains('D') => "D",
                s if s.contains('R') => "R",
                s if s.contains('A') => "A",
                _ => "M",
            }
        };
        // A conflicted path isn't meaningfully "staged"; show it on the
        // working side only, so the stage button doesn't invite a half-merge.
        let (index, work) = if conflicted {
            ("", "C")
        } else if xy == "??" {
            ("", "U")
        } else {
            (status_letter(x), status_letter(y))
        };
        files.push(serde_json::json!({
            "path": p, "status": status, "index": index, "work": work,
            "conflicted": conflicted, "orig": orig,
        }));
    }
    files
}

/// Changed files for the sidebar git view: porcelain status entries as
/// { path, status, index, work, conflicted, orig }. `status` is the combined
/// letter the tree decorations use (M/A/D/R, untracked = U, conflicted = C);
/// `index`/`work` split it into staged and unstaged letters ("" = no change
/// on that side) so the git view can render separate sections. Renamed
/// entries report the new path (`orig` carries the old one). Errors propagate
/// — a broken repo must not render as "no changes".
#[tauri::command(async)]
pub fn git_changed_files(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<Vec<serde_json::Value>, String> {
    if let Some(s) = service_snapshot(&path, &conn) {
        // The service snapshot carries the same entry shape; a snapshot with
        // an error still propagates it, matching the direct arm's contract.
        if let Some(e) = s["error"].as_str() {
            return Err(e.to_string());
        }
        return Ok(s["entries"].as_array().cloned().unwrap_or_default());
    }
    let stdout = git_out(ssh_mgr.inner(), &conn, &path, &["status", "--porcelain", "-z"])?;
    Ok(parse_status_z(&stdout))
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

/// How many untracked files get individual line counts per tick. The totals
/// beyond the cap are no longer silently lost: `untracked_capped` and
/// `untracked_total` report the truncation so the UI can say "and N more".
const MAX_UNTRACKED: usize = 64;

/// NUL sniff over the first 8KB — the same heuristic git uses to decide a
/// file is binary (which it then scores `-` = 0 lines in numstat).
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|&b| b == 0)
}

/// Lines an all-additions diff of `bytes` would count: newlines, plus one for
/// a final line missing its terminator (git counts the incomplete line too).
fn count_lines(bytes: &[u8]) -> u64 {
    if bytes.is_empty() {
        return 0;
    }
    let nl = bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    if bytes.ends_with(b"\n") { nl } else { nl + 1 }
}

/// Added-lines count for one local untracked file, without spawning git
/// (#58): read it in Rust. Binary (NUL in the first 8KB) or oversized (>1MB)
/// files report 0, like git's `-` numstat for binaries; the row still counts
/// toward files_changed.
fn local_untracked_adds(root: &str, rel: &str) -> u64 {
    let p = std::path::Path::new(root).join(rel);
    let Ok(md) = std::fs::metadata(&p) else { return 0 };
    if !md.is_file() || md.len() > 1_000_000 {
        return 0;
    }
    let Ok(bytes) = std::fs::read(&p) else { return 0 };
    if looks_binary(&bytes) {
        return 0;
    }
    count_lines(&bytes)
}

/// One shell line that line-counts every untracked file in a single ssh exec
/// (#58 — this used to be one `git diff --no-index` round-trip per file).
/// `wc -l < file` prints a bare number, one per line, in argument order;
/// unreadable/vanished files print 0 so the output stays aligned.
fn remote_wc_cmd(root: &str, files: &[String]) -> String {
    let mut cmd = format!("cd {} 2>/dev/null || exit 0; for f in", sq(root));
    for f in files {
        cmd.push(' ');
        cmd.push_str(&sq(f));
    }
    cmd.push_str(
        "; do if [ -f \"$f\" ]; then wc -l < \"$f\" 2>/dev/null || echo 0; else echo 0; fi; done",
    );
    cmd
}

/// Parse the per-line `wc -l` output back into counts, padded/truncated to
/// the request size so a garbled response can't misalign file↔count pairs.
fn parse_wc_lines(out: &str, n: usize) -> Vec<u64> {
    let mut v: Vec<u64> = out.lines().map(|l| l.trim().parse().unwrap_or(0)).collect();
    v.resize(n, 0);
    v.truncate(n);
    v
}

/// Untracked paths (verbatim — `-z`, so quotePath never mangles them).
fn untracked_list(mgr: &SshManager, conn: &Option<SshConn>, path: &str) -> Vec<String> {
    git_raw(mgr, conn, path, &["ls-files", "--others", "--exclude-standard", "-z"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| o.split('\0').filter(|s| !s.is_empty()).map(String::from).collect())
        .unwrap_or_default()
}

/// The stats block shared by the service snapshot and the standalone
/// git_diff_stat: one `diff --numstat HEAD` for tracked churn, then batched
/// untracked line counts (local reads / one remote shell line — never a git
/// subprocess per file). Lenient: a non-repo or unborn HEAD reads as
/// "nothing changed" rather than erroring a poll tick.
fn diff_stats(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    path: &str,
    untracked: &[String],
) -> serde_json::Value {
    let mut rows: Vec<(String, u64, u64)> = vec![];
    if let Ok((out, _, true)) = git_raw(mgr, conn, path, &["diff", "--numstat", "HEAD"]) {
        parse_numstat(&out, &mut rows);
    }
    let untracked_total = untracked.len();
    let untracked_capped = untracked_total > MAX_UNTRACKED;
    let batch = &untracked[..untracked_total.min(MAX_UNTRACKED)];
    match conn {
        None => {
            for f in batch {
                rows.push((f.clone(), local_untracked_adds(path, f), 0));
            }
        }
        Some(c) if !batch.is_empty() => {
            let counts = mgr
                .exec_deadline(c, &remote_wc_cmd(path, batch), std::time::Duration::from_secs(15))
                .ok()
                .flatten()
                .map(|(out, _, _)| parse_wc_lines(&out, batch.len()))
                .unwrap_or_else(|| vec![0; batch.len()]);
            for (f, a) in batch.iter().zip(counts) {
                rows.push((f.clone(), a, 0));
            }
        }
        Some(_) => {}
    }
    let added: u64 = rows.iter().map(|r| r.1).sum();
    let deleted: u64 = rows.iter().map(|r| r.2).sum();
    let files: Vec<serde_json::Value> = rows
        .iter()
        .map(|(p, a, d)| serde_json::json!({ "path": p, "added": a, "deleted": d }))
        .collect();
    serde_json::json!({
        "files": files,
        "added": added,
        "deleted": deleted,
        "files_changed": rows.len(),
        "untracked_capped": untracked_capped,
        "untracked_total": untracked_total,
    })
}

/// Per-file and repo-wide added/deleted line counts for the working tree, for
/// the titlebar's `+N −M` readout and the git view's per-row badges. Returns
/// { files: [{path, added, deleted}], added, deleted, files_changed,
/// untracked_capped, untracked_total }.
///
/// Serves from the status service's snapshot when this repo is watched;
/// otherwise one `diff --numstat HEAD` (staged *and* unstaged in one
/// round-trip) plus the batched untracked counts from diff_stats.
#[tauri::command(async)]
pub fn git_diff_stat(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    if let Some(s) = service_snapshot(&path, &conn) {
        return Ok(s["stats"].clone());
    }
    let mgr = ssh_mgr.inner();
    let untracked = untracked_list(mgr, &conn, &path);
    Ok(diff_stats(mgr, &conn, &path, &untracked))
}

// ---------------------------------------------------------------------------
// Consolidated git status service (#53). One poller thread per watched repo
// root runs `status --porcelain=v2 --branch -z` (branch + upstream +
// ahead/behind + every entry in ONE call) plus the numstat pass, folds both
// into a single snapshot, and emits `git://status` {root, snapshot} only when
// the snapshot changed. Local repos additionally get a narrow notify watch on
// the resolved git dir (#57) so terminal-side commits/checkouts surface in
// ~200ms instead of a poll interval; remote repos poll only, with
// git_status_poke for the frontend's OSC-133 command-finished hook.

/// Fallback poll interval — local repos usually tick sooner via the git-dir
/// watcher; for SSH repos this is the only mechanism.
const GIT_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);
/// Settle time between a git-dir event (or a poke) and the tick it triggers,
/// so a burst (checkout touching hundreds of refs) costs one snapshot.
const GIT_WATCH_DEBOUNCE: std::time::Duration = std::time::Duration::from_millis(200);

/// Everything `status --porcelain=v2 --branch -z` yields in one call.
#[derive(Default, Debug, PartialEq)]
struct StatusV2 {
    branch: Option<String>,
    detached: bool,
    upstream: Option<String>,
    ahead: Option<i64>,
    behind: Option<i64>,
    entries: Vec<serde_json::Value>,
}

/// Build one snapshot entry with the exact semantics git_changed_files
/// established for the v1 parser: combined `status` letter, split
/// `index`/`work` letters, conflicts as "C" on the working side only.
fn v2_entry(
    xy: &str,
    path: &str,
    orig: Option<&str>,
    unmerged: bool,
    untracked: bool,
) -> serde_json::Value {
    let status = if unmerged {
        "C"
    } else if untracked {
        "U"
    } else if xy.contains('D') {
        "D"
    } else if xy.contains('R') {
        "R"
    } else if xy.contains('A') {
        "A"
    } else {
        "M"
    };
    let (index, work) = if unmerged {
        ("", "C")
    } else if untracked {
        ("", "U")
    } else {
        let b = xy.as_bytes();
        (status_letter(b[0]), status_letter(b[1]))
    };
    serde_json::json!({
        "path": path, "status": status, "index": index, "work": work,
        "conflicted": unmerged, "orig": orig,
    })
}

/// Parse `git status --porcelain=v2 --branch -z`. Records are NUL-terminated
/// with verbatim paths; a rename (`2`) record's ORIGINAL path follows as one
/// extra NUL-separated record. Header records:
///   `# branch.head <name|(detached)>`
///   `# branch.upstream <remote/branch>`
///   `# branch.ab +<ahead> -<behind>`   (only when an upstream is set)
/// Entry records (fixed space-separated fields, path last, so splitn keeps
/// spaces in paths intact): `1` ordinary (9 fields), `2` rename/copy (10 +
/// origin record), `u` unmerged (11), `?` untracked (2).
fn parse_status_v2_z(stdout: &str) -> StatusV2 {
    let mut st = StatusV2::default();
    let mut records = stdout.split('\0');
    while let Some(rec) = records.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.head ") {
                if v == "(detached)" {
                    st.detached = true;
                } else {
                    st.branch = Some(v.to_string());
                }
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                st.upstream = Some(v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                for part in v.split(' ') {
                    if let Some(a) = part.strip_prefix('+') {
                        st.ahead = a.parse().ok();
                    } else if let Some(b) = part.strip_prefix('-') {
                        st.behind = b.parse().ok();
                    }
                }
            }
            continue;
        }
        match rec.as_bytes()[0] {
            b'1' => {
                let mut f = rec.splitn(9, ' ');
                let xy = f.nth(1).unwrap_or("..");
                let Some(path) = f.nth(6) else { continue };
                st.entries.push(v2_entry(xy, path, None, false, false));
            }
            b'2' => {
                let mut f = rec.splitn(10, ' ');
                let xy = f.nth(1).unwrap_or("..");
                let Some(path) = f.nth(7) else { continue };
                let orig = records.next().filter(|o| !o.is_empty());
                st.entries.push(v2_entry(xy, path, orig, false, false));
            }
            b'u' => {
                let mut f = rec.splitn(11, ' ');
                let xy = f.nth(1).unwrap_or("UU");
                let Some(path) = f.nth(8) else { continue };
                st.entries.push(v2_entry(xy, path, None, true, false));
            }
            b'?' => {
                let Some(path) = rec.get(2..).filter(|p| !p.is_empty()) else { continue };
                st.entries.push(v2_entry("??", path, None, false, true));
            }
            _ => {}
        }
    }
    st
}

/// One full snapshot: status v2 (branch/upstream/ahead-behind/entries) + op
/// markers + numstat stats, all in a single tick. A status failure carries
/// `error` with empty entries/stats — a broken repo must not read as clean.
fn compute_snapshot(mgr: &SshManager, conn: &Option<SshConn>, root: &str) -> serde_json::Value {
    let (v2, error) =
        match git_raw(mgr, conn, root, &["status", "--porcelain=v2", "--branch", "-z"]) {
            Ok((o, _, true)) => (parse_status_v2_z(&o), None),
            Ok((_, e, false)) => (StatusV2::default(), Some(e.trim().to_string())),
            Err(e) => (StatusV2::default(), Some(e)),
        };
    let op = if error.is_none() { repo_op_state(mgr, conn, root) } else { None };
    let stats = if error.is_none() {
        // The v2 pass already listed every untracked path — no ls-files run.
        let untracked: Vec<String> = v2
            .entries
            .iter()
            .filter(|e| e["status"] == "U")
            .filter_map(|e| e["path"].as_str().map(String::from))
            .collect();
        diff_stats(mgr, conn, root, &untracked)
    } else {
        serde_json::json!({
            "files": [], "added": 0, "deleted": 0, "files_changed": 0,
            "untracked_capped": false, "untracked_total": 0,
        })
    };
    serde_json::json!({
        "branch": v2.branch,
        "detached": v2.detached,
        "upstream": v2.upstream,
        "ahead": v2.ahead,
        "behind": v2.behind,
        "dirty": !v2.entries.is_empty(),
        "op": op,
        "error": error,
        "entries": v2.entries,
        "stats": stats,
    })
}

/// Poller mailbox messages: a poke asks for an immediate (debounced) tick,
/// Stop ends the thread.
enum Tick {
    Poke,
    Stop,
}

/// One watched repo: which clients want it, the poller's mailbox, its latest
/// snapshot (what the legacy commands serve from), and — local repos only —
/// the git-dir notify watcher (dropping it stops the watch).
struct RepoWatch {
    clients: std::collections::HashSet<String>,
    tx: std::sync::mpsc::Sender<Tick>,
    last: Arc<Mutex<Option<serde_json::Value>>>,
    gen: u64,
    _watcher: Option<notify::RecommendedWatcher>,
}

/// Watched repos, keyed by (conn, root) — a local and a remote repo can share
/// a path string. A static (like DRAFTS) rather than managed state so the
/// client-expiry path in main.rs can release without an AppHandle.
static GIT_WATCHES: Mutex<Option<HashMap<String, RepoWatch>>> = Mutex::new(None);
static GIT_WATCH_GEN: AtomicU64 = AtomicU64::new(0);

fn with_git_watches<R>(f: impl FnOnce(&mut HashMap<String, RepoWatch>) -> R) -> R {
    let mut g = GIT_WATCHES.lock().unwrap();
    f(g.get_or_insert_with(HashMap::new))
}

fn repo_key(root: &str, conn: &Option<SshConn>) -> String {
    match conn {
        None => format!("local\0{root}"),
        Some(c) => format!(
            "{}@{}:{}\0{root}",
            c.user.clone().unwrap_or_default(),
            c.host,
            c.port.unwrap_or(0)
        ),
    }
}

/// The service's latest snapshot for a repo, if it's being watched — the
/// legacy git_status/git_changed_files/git_diff_stat serve from this instead
/// of spawning their own git processes.
fn service_snapshot(root: &str, conn: &Option<SshConn>) -> Option<serde_json::Value> {
    let last = with_git_watches(|m| m.get(&repo_key(root, conn)).map(|w| w.last.clone()))?;
    let s = last.lock().unwrap().clone();
    s
}

/// Narrow notify watch on the resolved git dir (#57): the git dir itself
/// non-recursively (HEAD, index, MERGE_HEAD, CHERRY_PICK_HEAD, packed-refs,
/// rebase-merge/rebase-apply appearing) plus refs/ recursively. `*.lock`
/// events are dropped — polling with optional locks off doesn't write, but
/// other tools' lock churn must not feed a tick loop. The git dir comes from
/// `rev-parse --absolute-git-dir` because a worktree's `.git` is a pointer
/// file, not the directory holding HEAD/index.
fn arm_git_dir_watch(
    mgr: &SshManager,
    root: &str,
    tx: std::sync::mpsc::Sender<Tick>,
) -> Option<notify::RecommendedWatcher> {
    let (out, _, ok) = git_raw(mgr, &None, root, &["rev-parse", "--absolute-git-dir"]).ok()?;
    if !ok {
        return None;
    }
    let git_dir = std::path::PathBuf::from(out.trim());
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if !ev.paths.is_empty()
            && ev.paths.iter().all(|p| p.extension().is_some_and(|e| e == "lock"))
        {
            return;
        }
        let _ = tx.send(Tick::Poke);
    })
    .ok()?;
    watcher.watch(&git_dir, RecursiveMode::NonRecursive).ok()?;
    // refs/ may be fully packed away; the non-recursive watch above still
    // sees packed-refs rewrites, so a missing refs dir is not fatal.
    let _ = watcher.watch(&git_dir.join("refs"), RecursiveMode::Recursive);
    Some(watcher)
}

/// Registry seam shared by the GUI command and the WS dispatch: `client`
/// starts watching `root`. First watcher spawns the poller (its first tick
/// emits immediately); joiners get the latest snapshot re-broadcast so their
/// "watch = immediate first event" contract holds even when nothing changed.
pub(crate) fn git_status_watch_for_client(
    app: tauri::AppHandle,
    client: &str,
    root: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let key = repo_key(&root, &conn);
    let joined = with_git_watches(|m| {
        m.get_mut(&key).map(|w| {
            w.clients.insert(client.to_string());
            (w.last.clone(), w.tx.clone())
        })
    });
    if let Some((last, tx)) = joined {
        let snap = last.lock().unwrap().clone();
        match snap {
            Some(snap) => crate::web::emit_all(
                &app,
                "git://status",
                serde_json::json!({ "root": root, "snapshot": snap }),
            ),
            // Poller exists but hasn't finished its first tick; it will emit.
            None => drop(tx.send(Tick::Poke)),
        }
        return Ok(());
    }

    let (tx, rx) = std::sync::mpsc::channel::<Tick>();
    let last: Arc<Mutex<Option<serde_json::Value>>> = Arc::default();
    let gen = GIT_WATCH_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    let watcher = if conn.is_none() {
        arm_git_dir_watch(app.state::<SshManager>().inner(), &root, tx.clone())
    } else {
        None
    };
    let mut clients = std::collections::HashSet::new();
    clients.insert(client.to_string());
    let replaced = with_git_watches(|m| {
        m.insert(key.clone(), RepoWatch { clients, tx, last: last.clone(), gen, _watcher: watcher })
    });
    drop(replaced); // paranoia: any stale entry's watcher drops outside the map lock

    std::thread::spawn(move || {
        use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
        let mgr_state = app.state::<SshManager>();
        let mgr = mgr_state.inner();
        let mut fingerprint = String::new();
        loop {
            // A stop+rewatch can supersede this poller while it's mid-tick;
            // only the registered generation may emit or serve snapshots.
            let live = |m: &mut HashMap<String, RepoWatch>| {
                m.get(&key).is_some_and(|w| w.gen == gen)
            };
            if !with_git_watches(&live) {
                break;
            }
            let snap = compute_snapshot(mgr, &conn, &root);
            if !with_git_watches(&live) {
                break;
            }
            *last.lock().unwrap() = Some(snap.clone());
            let fp = snap.to_string();
            if fp != fingerprint {
                fingerprint = fp;
                crate::web::emit_all(
                    &app,
                    "git://status",
                    serde_json::json!({ "root": root, "snapshot": snap }),
                );
            }
            match rx.recv_timeout(GIT_POLL_INTERVAL) {
                Ok(Tick::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {}
                Ok(Tick::Poke) => {
                    // Debounce: let the burst settle, then drain the mailbox
                    // so N events cost one snapshot (single-flight per repo —
                    // one thread, never overlapping ticks).
                    std::thread::sleep(GIT_WATCH_DEBOUNCE);
                    loop {
                        match rx.try_recv() {
                            Ok(Tick::Poke) => {}
                            Ok(Tick::Stop) | Err(TryRecvError::Disconnected) => return,
                            Err(TryRecvError::Empty) => break,
                        }
                    }
                }
            }
        }
    });
    Ok(())
}

/// Registry seam: `client` stops watching `root`. The repo keeps polling
/// while any other client still watches it; the last leaver stops the poller
/// and drops the git-dir watcher.
pub(crate) fn git_status_unwatch_for_client(client: &str, root: &str, conn: &Option<SshConn>) {
    let key = repo_key(root, conn);
    let stopped = with_git_watches(|m| {
        let w = m.get_mut(&key)?;
        w.clients.remove(client);
        if w.clients.is_empty() { m.remove(&key) } else { None }
    });
    if let Some(w) = stopped {
        let _ = w.tx.send(Tick::Stop);
        // w (and its notify watcher) drops here, outside the registry lock.
    }
}

/// A web client is truly gone (WS disconnect grace expired): its git watches
/// go with it. Called from tree_release_client in main.rs.
pub(crate) fn git_watch_release_client(client: &str) {
    let stopped: Vec<RepoWatch> = with_git_watches(|m| {
        let empty: Vec<String> = m
            .iter_mut()
            .filter_map(|(k, w)| {
                w.clients.remove(client);
                w.clients.is_empty().then(|| k.clone())
            })
            .collect();
        empty.into_iter().filter_map(|k| m.remove(&k)).collect()
    });
    for w in &stopped {
        let _ = w.tx.send(Tick::Stop);
    }
    drop(stopped);
}

/// The web surface is being torn down: every browser client's git watch goes;
/// the GUI webview's survive. Mirror of tree_release_web_clients.
pub(crate) fn git_watch_release_web_clients() {
    let stopped: Vec<RepoWatch> = with_git_watches(|m| {
        let empty: Vec<String> = m
            .iter_mut()
            .filter_map(|(k, w)| {
                w.clients.retain(|c| c == crate::GUI_CLIENT);
                w.clients.is_empty().then(|| k.clone())
            })
            .collect();
        empty.into_iter().filter_map(|k| m.remove(&k)).collect()
    });
    for w in &stopped {
        let _ = w.tx.send(Tick::Stop);
    }
    drop(stopped);
}

/// Start the consolidated status service for a repo root: an immediate first
/// `git://status` snapshot event, then change-driven events (git-dir watcher
/// locally, 5s poll as fallback / the only mechanism remotely). GUI webview
/// entry point; browsers reach git_status_watch_for_client through web
/// dispatch with their own client id.
#[tauri::command(async)]
pub fn git_status_watch(
    app: tauri::AppHandle,
    root: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    git_status_watch_for_client(app, crate::GUI_CLIENT, root, conn)
}

/// Stop watching a repo root (GUI webview entry point; see git_status_watch).
#[tauri::command(async)]
pub fn git_status_unwatch(root: String, conn: Option<SshConn>) {
    git_status_unwatch_for_client(crate::GUI_CLIENT, &root, &conn);
}

/// Trigger an immediate (debounced) tick for a watched repo — the frontend
/// wires its OSC-133 command-finished debounce to this for SSH anchors, where
/// no filesystem watcher can run. Unwatched roots are a no-op.
#[tauri::command(async)]
pub fn git_status_poke(root: String, conn: Option<SshConn>) {
    with_git_watches(|m| {
        if let Some(w) = m.get(&repo_key(&root, &conn)) {
            let _ = w.tx.send(Tick::Poke);
        }
    });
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

/// Unstage one path. `restore --staged` needs a HEAD to restore from; only
/// when HEAD is unborn (no commits yet) fall back to dropping the path from
/// the index — any other restore failure propagates, since `rm --cached` on a
/// repo with commits would UNTRACK the file, not unstage it.
#[tauri::command(async)]
pub fn git_unstage(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    file: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let mgr = ssh_mgr.inner();
    match git_out(mgr, &conn, &path, &["restore", "--staged", "--", &file]) {
        Ok(_) => Ok(()),
        Err(e) => {
            let head_born = git_raw(mgr, &conn, &path, &["rev-parse", "--verify", "--quiet", "HEAD"])
                .map(|(_, _, ok)| ok)
                .unwrap_or(false);
            if head_born {
                return Err(e);
            }
            git_out(mgr, &conn, &path, &["rm", "-r", "--cached", "-q", "--", &file]).map(|_| ())
        }
    }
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

/// Commit the index with `message`. On failure the error carries BOTH
/// streams in full — hooks write their diagnostics to stdout as often as
/// stderr, and a truncated toast is useless for a multi-line hook report.
#[tauri::command(async)]
pub fn git_commit(
    ssh_mgr: State<'_, SshManager>,
    path: String,
    message: String,
    conn: Option<SshConn>,
) -> Result<String, String> {
    let (out, err, ok) = git_raw(ssh_mgr.inner(), &conn, &path, &["commit", "-m", &message])?;
    if ok {
        return Ok(out.trim().to_string());
    }
    let mut msg = out.trim().to_string();
    if !err.trim().is_empty() {
        if !msg.is_empty() {
            msg.push('\n');
        }
        msg.push_str(err.trim());
    }
    Err(if msg.is_empty() { "git commit failed".into() } else { msg })
}

/// Does a failed push read as "the branch is protected"? Hosts word this
/// differently, so several signals count: the classic substrings (GitHub's
/// GH006, the word every forge uses), server-side hook refusals, and a
/// "[remote rejected]" ref update — a plain non-fast-forward says
/// "[rejected]", not "[remote rejected]", so it stays a real error.
fn looks_protected(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("protected")
        || lower.contains("gh006")
        || lower.contains("pre-receive hook declined")
        || lower.contains("[remote rejected]")
        || (lower.contains("refusing to update") && lower.contains("refs/heads"))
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
    if !looks_protected(&err) {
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

/// One in-flight draft child plus the generation it was armed with, so a
/// watchdog can tell "my draft is still running" from "a newer draft took
/// the slot".
struct DraftSlot {
    child: std::process::Child,
    gen: u64,
}

/// In-flight drafts, keyed by repo path: one draft per repo (a second draft
/// for the SAME repo supersedes the first), while concurrent serve-web
/// clients drafting on different anchors don't cancel each other.
static DRAFTS: Mutex<Option<HashMap<String, DraftSlot>>> = Mutex::new(None);
static DRAFT_GEN: AtomicU64 = AtomicU64::new(0);

fn with_drafts<R>(f: impl FnOnce(&mut HashMap<String, DraftSlot>) -> R) -> Option<R> {
    let mut g = DRAFTS.lock().ok()?;
    Some(f(g.get_or_insert_with(HashMap::new)))
}

/// Kill the draft for one repo, or every draft when `path` is None. The
/// reader loop sees stdout close and unwinds on its own, so this only has to
/// pull the trigger.
fn kill_draft(path: Option<&str>) {
    with_drafts(|m| {
        let keys: Vec<String> = match path {
            Some(p) => m.keys().filter(|k| k.as_str() == p).cloned().collect(),
            None => m.keys().cloned().collect(),
        };
        for k in keys {
            if let Some(mut s) = m.remove(&k) {
                let _ = s.child.kill();
            }
        }
    });
}

/// Cancel an in-flight draft (the ✨ button doubles as a stop button).
/// `path` scopes the cancel to one repo; omitting it cancels every draft
/// (what the pre-scoping frontend sends).
#[tauri::command(async)]
pub fn git_commit_message_cancel(path: Option<String>) {
    kill_draft(path.as_deref());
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
    kill_draft(Some(&path)); // a second click on this repo supersedes its draft
    let gen = DRAFT_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    with_drafts(|m| m.insert(path.clone(), DraftSlot { child, gen }));
    // Watchdog: a wedged CLI must not leave the button spinning forever. It
    // only fires on the exact (repo, generation) it armed for — a draft that
    // finished and was replaced must not get the newcomer killed.
    let app_wd = app.clone();
    let path_wd = path.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(90));
        let mine = with_drafts(|m| {
            if m.get(&path_wd).map(|s| s.gen) == Some(gen) {
                if let Some(mut s) = m.remove(&path_wd) {
                    let _ = s.child.kill();
                }
                true
            } else {
                false
            }
        })
        .unwrap_or(false);
        if mine {
            let _ = crate::web::emit_all(
                &app_wd,
                "git://draft",
                serde_json::json!({ "phase": "timeout", "path": path_wd }),
            );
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

    // Take the child back before waiting — but only if the slot still holds
    // THIS generation: a cancel (or a superseding draft) that landed leaves
    // this reap alone.
    let child = with_drafts(|m| {
        if m.get(&path).map(|s| s.gen) == Some(gen) {
            m.remove(&path).map(|s| s.child)
        } else {
            None
        }
    })
    .flatten();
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

// Pure-parser tests: everything here feeds off strings, no git or filesystem.
#[cfg(test)]
mod git_parse_tests {
    use super::*;

    #[test]
    fn status_letter_maps_each_porcelain_byte() {
        assert_eq!(status_letter(b'M'), "M");
        assert_eq!(status_letter(b'T'), "M");
        assert_eq!(status_letter(b'A'), "A");
        assert_eq!(status_letter(b'C'), "A");
        assert_eq!(status_letter(b'D'), "D");
        assert_eq!(status_letter(b'R'), "R");
        assert_eq!(status_letter(b'U'), "C", "an unmerged side must not read as a plain edit");
        assert_eq!(status_letter(b' '), "");
        assert_eq!(status_letter(b'?'), "");
    }

    #[test]
    fn porcelain_z_paths_are_verbatim_spaces_quotes_utf8() {
        let out = "?? my file.txt\0 M \"quoted\" naïve — файл.rs\0";
        let files = parse_status_z(out);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["path"], "my file.txt");
        assert_eq!(files[0]["status"], "U");
        assert_eq!(files[0]["index"], "");
        assert_eq!(files[0]["work"], "U");
        assert_eq!(files[0]["conflicted"], false);
        assert_eq!(files[1]["path"], "\"quoted\" naïve — файл.rs");
        assert_eq!(files[1]["status"], "M");
        assert_eq!(files[1]["index"], "");
        assert_eq!(files[1]["work"], "M");
    }

    #[test]
    fn porcelain_z_rename_consumes_the_origin_record() {
        // -z renames are two records: "R  <new>" then "<old>". A filename
        // containing " -> " must survive — the old line-splitting choked on it.
        let out = "R  new -> name.rs\0old name.rs\0M  other.rs\0";
        let files = parse_status_z(out);
        assert_eq!(files.len(), 2, "the origin record must not parse as its own entry");
        assert_eq!(files[0]["path"], "new -> name.rs");
        assert_eq!(files[0]["status"], "R");
        assert_eq!(files[0]["index"], "R");
        assert_eq!(files[0]["work"], "");
        assert_eq!(files[0]["orig"], "old name.rs");
        assert_eq!(files[1]["path"], "other.rs");
        assert_eq!(files[1]["status"], "M");
        assert_eq!(files[1]["index"], "M");
    }

    #[test]
    fn conflict_codes_map_to_c_and_conflicted() {
        for xy in ["UU", "AA", "DU", "UD", "AU", "UA", "DD"] {
            let out = format!("{xy} clash.rs\0");
            let files = parse_status_z(&out);
            assert_eq!(files.len(), 1, "{xy}");
            assert_eq!(files[0]["status"], "C", "{xy} must surface as a conflict");
            assert_eq!(files[0]["conflicted"], true, "{xy}");
            assert_eq!(files[0]["index"], "", "{xy}: a conflict is not 'staged'");
            assert_eq!(files[0]["work"], "C", "{xy}");
        }
        // …while ordinary two-letter states stay unconflicted.
        let files = parse_status_z("MM both.rs\0");
        assert_eq!(files[0]["status"], "M");
        assert_eq!(files[0]["conflicted"], false);
        assert_eq!(files[0]["index"], "M");
        assert_eq!(files[0]["work"], "M");
    }

    #[test]
    fn porcelain_z_skips_malformed_records() {
        let files = parse_status_z("\0M\0 M ok.rs\0");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "ok.rs");
    }

    #[test]
    fn numstat_path_collapses_both_rename_spellings() {
        assert_eq!(numstat_path("plain/path.rs"), "plain/path.rs");
        assert_eq!(numstat_path("old.rs => new.rs"), "new.rs");
        assert_eq!(numstat_path("src/{a => b}/mod.rs"), "src/b/mod.rs");
        assert_eq!(numstat_path("a/{ => b}/c.rs"), "a/b/c.rs");
        assert_eq!(numstat_path("dir with space/naïve.rs"), "dir with space/naïve.rs");
    }

    #[test]
    fn parse_numstat_handles_spaces_utf8_binary_and_renames() {
        let mut rows = vec![];
        parse_numstat(
            "3\t1\tsrc/main.rs\n-\t-\tassets/img — naïve.png\n2\t0\tsrc/{old => new}/mod.rs\n0\t4\tdir with space/f.txt\nnot a numstat line\n",
            &mut rows,
        );
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0], ("src/main.rs".into(), 3, 1));
        assert_eq!(rows[1], ("assets/img — naïve.png".into(), 0, 0), "binary counts score 0");
        assert_eq!(rows[2], ("src/new/mod.rs".into(), 2, 0));
        assert_eq!(rows[3], ("dir with space/f.txt".into(), 0, 4));
    }

    #[test]
    fn worktree_list_porcelain_parses_paths_and_branches() {
        let out = "worktree /repo\nHEAD abc123\nbranch refs/heads/main\n\n\
                   worktree /repo/.claude/worktrees/fix bug\nHEAD def456\nbranch refs/heads/hut/fix-bug\n\n\
                   worktree /elsewhere/detached\nHEAD 0123\ndetached\n";
        let wts = parse_worktree_list(out);
        assert_eq!(
            wts,
            vec![
                ("/repo".to_string(), Some("main".to_string())),
                ("/repo/.claude/worktrees/fix bug".to_string(), Some("hut/fix-bug".to_string())),
                ("/elsewhere/detached".to_string(), None),
            ]
        );
    }

    // --- porcelain v2 (the status service's one-call parse) ---

    #[test]
    fn v2_branch_headers_with_upstream_and_ahead_behind() {
        let out = "# branch.oid 8e5650\0# branch.head main\0\
                   # branch.upstream origin/main\0# branch.ab +3 -1\0";
        let st = parse_status_v2_z(out);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert!(!st.detached);
        assert_eq!(st.upstream.as_deref(), Some("origin/main"));
        assert_eq!(st.ahead, Some(3));
        assert_eq!(st.behind, Some(1));
        assert!(st.entries.is_empty());
    }

    #[test]
    fn v2_detached_head_and_no_upstream() {
        let st = parse_status_v2_z("# branch.oid abc123\0# branch.head (detached)\0");
        assert!(st.detached);
        assert_eq!(st.branch, None);
        assert_eq!(st.upstream, None);
        assert_eq!(st.ahead, None, "no branch.ab header means unknown, not 0");
        assert_eq!(st.behind, None);
    }

    #[test]
    fn v2_unborn_branch_still_has_a_name() {
        let st = parse_status_v2_z("# branch.oid (initial)\0# branch.head main\0");
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert!(!st.detached);
    }

    #[test]
    fn v2_ordinary_entries_split_index_and_work_sides() {
        let out = "1 .M N... 100644 100644 100644 aaa bbb src/staged nowhere.rs\0\
                   1 MM N... 100644 100644 100644 aaa bbb both.rs\0\
                   1 A. N... 000000 100644 100644 000 bbb naïve — файл.rs\0\
                   1 .D N... 100644 100644 000000 aaa 000 gone.rs\0";
        let e = parse_status_v2_z(out).entries;
        assert_eq!(e.len(), 4);
        assert_eq!(e[0]["path"], "src/staged nowhere.rs", "spaces in paths survive the field split");
        assert_eq!((&e[0]["status"], &e[0]["index"], &e[0]["work"]), (&"M".into(), &"".into(), &"M".into()));
        assert_eq!((&e[1]["status"], &e[1]["index"], &e[1]["work"]), (&"M".into(), &"M".into(), &"M".into()));
        assert_eq!(e[2]["path"], "naïve — файл.rs");
        assert_eq!((&e[2]["status"], &e[2]["index"], &e[2]["work"]), (&"A".into(), &"A".into(), &"".into()));
        assert_eq!((&e[3]["status"], &e[3]["index"], &e[3]["work"]), (&"D".into(), &"".into(), &"D".into()));
        for x in &e {
            assert_eq!(x["conflicted"], false);
            assert_eq!(x["orig"], serde_json::Value::Null);
        }
    }

    #[test]
    fn v2_rename_consumes_the_nul_separated_origin_record() {
        // `2` records carry the NEW path; the ORIGINAL follows as its own
        // NUL-separated record — including when either name contains " -> ".
        let out = "2 R. N... 100644 100644 100644 aaa aaa R100 new -> name.rs\0old name.rs\0\
                   1 .M N... 100644 100644 100644 aaa bbb after.rs\0";
        let e = parse_status_v2_z(out).entries;
        assert_eq!(e.len(), 2, "the origin record must not parse as its own entry");
        assert_eq!(e[0]["path"], "new -> name.rs");
        assert_eq!(e[0]["status"], "R");
        assert_eq!(e[0]["index"], "R");
        assert_eq!(e[0]["work"], "");
        assert_eq!(e[0]["orig"], "old name.rs");
        assert_eq!(e[1]["path"], "after.rs");
    }

    #[test]
    fn v2_unmerged_entries_surface_as_conflicts() {
        let out = "u UU N... 100644 100644 100644 100644 h1 h2 h3 clash file.rs\0";
        let e = parse_status_v2_z(out).entries;
        assert_eq!(e.len(), 1);
        assert_eq!(e[0]["path"], "clash file.rs");
        assert_eq!(e[0]["status"], "C");
        assert_eq!(e[0]["conflicted"], true);
        assert_eq!(e[0]["index"], "", "a conflict is not 'staged'");
        assert_eq!(e[0]["work"], "C");
    }

    #[test]
    fn v2_untracked_and_malformed_records() {
        let out = "? my file.txt\0\0?\01\0garbage record\0";
        let e = parse_status_v2_z(out).entries;
        assert_eq!(e.len(), 1, "empty/truncated records are skipped");
        assert_eq!(e[0]["path"], "my file.txt");
        assert_eq!(e[0]["status"], "U");
        assert_eq!(e[0]["index"], "");
        assert_eq!(e[0]["work"], "U");
    }

    #[test]
    fn v2_full_mixed_stream_matches_the_v1_entry_shape() {
        // Header + one of each entry type, as `git status --porcelain=v2
        // --branch -z` emits them (verified against git 2.x output).
        let out = "# branch.oid b2fe5d\0# branch.head main\0\
                   # branch.upstream origin/main\0# branch.ab +0 -2\0\
                   1 .M N... 100644 100644 100644 789819 789819 a.txt\0\
                   2 R. N... 100644 100644 100644 617807 617807 R100 renamed.txt\0sp ace.txt\0\
                   u AA N... 000000 100644 100644 100644 000000 cbb9aa 1b9074 conflict.txt\0\
                   ? untracked.txt\0";
        let st = parse_status_v2_z(out);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!((st.ahead, st.behind), (Some(0), Some(2)));
        let statuses: Vec<&str> =
            st.entries.iter().map(|e| e["status"].as_str().unwrap()).collect();
        assert_eq!(statuses, vec!["M", "R", "C", "U"]);
        assert_eq!(st.entries[1]["orig"], "sp ace.txt");
    }

    // --- untracked stat batching (#58) ---

    #[test]
    fn binary_sniff_checks_only_the_first_8kb() {
        assert!(!looks_binary(b"plain text\nwith lines\n"));
        assert!(looks_binary(b"PNG\x00binary"));
        assert!(!looks_binary(b""));
        let mut late_nul = vec![b'a'; 9000];
        late_nul[8500] = 0;
        assert!(!looks_binary(&late_nul), "a NUL past 8KB is out of sniffing range");
        let mut early_nul = vec![b'a'; 9000];
        early_nul[100] = 0;
        assert!(looks_binary(&early_nul));
    }

    #[test]
    fn count_lines_matches_gits_all_additions_scoring() {
        assert_eq!(count_lines(b""), 0);
        assert_eq!(count_lines(b"one\ntwo\n"), 2);
        assert_eq!(count_lines(b"one\ntwo"), 2, "an incomplete last line still counts");
        assert_eq!(count_lines(b"\n"), 1);
        assert_eq!(count_lines(b"no newline at all"), 1);
    }

    #[test]
    fn wc_output_parses_and_stays_aligned() {
        assert_eq!(parse_wc_lines("      12\n0\n  3\n", 3), vec![12, 0, 3]);
        // Short or garbled output pads with zeros rather than misaligning
        // file↔count pairs; extra lines are dropped.
        assert_eq!(parse_wc_lines("5\n", 3), vec![5, 0, 0]);
        assert_eq!(parse_wc_lines("1\n2\n3\n4\n", 2), vec![1, 2]);
        assert_eq!(parse_wc_lines("nonsense\n7\n", 2), vec![0, 7]);
    }

    #[test]
    fn remote_wc_cmd_quotes_every_path() {
        let cmd = remote_wc_cmd(
            "/srv/repo",
            &["plain.txt".to_string(), "it's a file.txt".to_string()],
        );
        assert!(cmd.starts_with("cd '/srv/repo' 2>/dev/null || exit 0; for f in"));
        assert!(cmd.contains(" 'plain.txt' "));
        assert!(cmd.contains(r#"'it'\''s a file.txt'"#), "quotes must not break the shell line");
        assert!(cmd.ends_with("done"));
    }

    #[test]
    fn protected_branch_detection_uses_several_signals() {
        assert!(looks_protected("remote: GH006: Protected branch update failed"));
        assert!(looks_protected("remote: branch main is protected"));
        assert!(looks_protected("remote: pre-receive hook declined"));
        assert!(looks_protected("! [remote rejected] main -> main (hook declined)"));
        assert!(looks_protected("refusing to update ref refs/heads/main"));
        assert!(
            !looks_protected("! [rejected] main -> main (non-fast-forward)"),
            "a plain non-fast-forward is a real error, not a protected branch"
        );
        assert!(!looks_protected("fatal: could not read from remote repository"));
    }
}

// One real-git integration check for the snapshot pipeline: parse assumptions
// about porcelain v2 -z are pinned above against captured output, but this
// proves the live plumbing (status → entries → batched untracked stats) end
// to end against whatever git the machine actually has.
#[cfg(test)]
mod git_snapshot_tests {
    use super::*;

    fn git(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn snapshot_of_a_real_repo_reports_branch_entries_and_batched_stats() {
        let dir = std::env::temp_dir().join(format!("hut-snap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@t"]);
        git(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "init"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap(); // +1 tracked
        std::fs::write(dir.join("untracked file.txt"), "x\ny\nz").unwrap(); // 3 lines, no trailing \n
        std::fs::write(dir.join("blob.bin"), b"BIN\x00DATA").unwrap(); // binary → 0

        let mgr = SshManager::default();
        let snap = compute_snapshot(&mgr, &None, dir.to_str().unwrap());

        assert_eq!(snap["branch"], "main");
        assert_eq!(snap["detached"], false);
        assert_eq!(snap["dirty"], true);
        assert_eq!(snap["error"], serde_json::Value::Null);
        assert_eq!(snap["op"], serde_json::Value::Null);
        let by_path = |p: &str| {
            snap["entries"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["path"] == p)
                .unwrap_or_else(|| panic!("{p} in entries"))
                .clone()
        };
        assert_eq!(by_path("a.txt")["status"], "M");
        assert_eq!(by_path("untracked file.txt")["status"], "U");
        assert_eq!(by_path("blob.bin")["status"], "U");

        let stats = &snap["stats"];
        assert_eq!(stats["untracked_total"], 2);
        assert_eq!(stats["untracked_capped"], false);
        let stat_of = |p: &str| {
            stats["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == p)
                .unwrap_or_else(|| panic!("{p} in stats"))
                .clone()
        };
        assert_eq!(stat_of("a.txt")["added"], 1);
        assert_eq!(stat_of("untracked file.txt")["added"], 3, "incomplete last line counts");
        assert_eq!(stat_of("blob.bin")["added"], 0, "binary scores 0, like git");
        assert_eq!(stats["files_changed"], 3);
        assert_eq!(stats["added"], 4);

        let _ = std::fs::remove_dir_all(&dir);
    }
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
