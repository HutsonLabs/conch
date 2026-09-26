// housekeep: the footprint an agent run leaves behind, for the dashboard,
// ported from src-tauri/src/housekeep.rs for hut-server. The session tree
// and the footprint have an app copy that still serves its local agents
// (until it moves here a fix to one belongs in both); the sweep (the
// leftover scan and removal) is only here, and the app runs it for every
// host, this machine included.
//
// - The session tree folds an agent's out.ndjson into the main session plus
//   the Task subagents it spawned: which are still running, and the output
//   tokens each produced. It is a pure read of the transcript; nothing opens
//   the FIFO or signals the process.
// - The footprint of an agent's cwd: the Claude worktree it sits in
//   (`<repo>/.claude/worktrees/<name>`), whether that still exists, and its
//   uncommitted changes, read from the tree on disk now, so a finished run's
//   leftover diff keeps showing until it is committed or cleaned.

use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

use crate::agents::{check_id, read_tail, AGENTS_DIR};
use crate::{git, repo, CoreError};

/// How much transcript tail the tree is folded from: the run's recent
/// shape, without reading a days-old transcript whole.
const READ_CAP: u64 = 8 * 1024 * 1024;

/// One subagent: a Task the main session spawned (nested Tasks roll up
/// into it).
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionNode {
    /// The Task's description, else its subagent_type, else "task".
    pub name: String,
    /// No tool_result yet, and the agent process lives.
    pub live: bool,
    /// Output tokens it produced.
    pub tokens: u64,
    /// Spawned in its own worktree: the ones housekeeping may find left over.
    pub isolated: bool,
}

/// The run's session tree. Token counts are output tokens: input and cache
/// counts grow with context refills and would drown a subagent's work.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionTree {
    /// The agent's display label, passed through for the popover.
    pub label: String,
    /// Sessions this run, main included.
    pub total: usize,
    /// Live sessions, main included.
    pub live: usize,
    pub subagents_live: usize,
    pub main_live: bool,
    /// User prompts the main session took (not tool results).
    pub main_turns: u64,
    pub main_tokens: u64,
    pub subagents: Vec<SessionNode>,
}

/// A subagent mid-fold.
struct Sub {
    id: String,
    name: String,
    isolated: bool,
    done: bool,
    tokens: u64,
}

/// Whose a message is: the main session's or a top-level subagent's.
#[derive(Clone, Copy)]
enum Owner {
    Main,
    Sub(usize),
}

/// Fold `transcript` into the session tree; `agent_live` is the caller's
/// (liveness is a process question). Every Task id joins the owner map when
/// seen, a nested one under the top-level subagent running it, so a deep
/// message's `parent_tool_use_id` finds its subagent; a parent never seen
/// attributes nowhere rather than guessing.
fn derive_session_tree(label: &str, transcript: &str, agent_live: bool) -> SessionTree {
    let mut subs: Vec<Sub> = vec![];
    let mut owner: HashMap<String, Owner> = HashMap::new();
    let (mut main_turns, mut main_tokens) = (0u64, 0u64);

    for line in transcript.lines() {
        let Ok(m) = serde_json::from_str::<Value>(line.trim()) else { continue };
        match m["type"].as_str() {
            Some("assistant") => {
                let at = match m["parent_tool_use_id"].as_str() {
                    None => Owner::Main,
                    Some(pid) => match owner.get(pid) {
                        Some(o) => *o,
                        None => continue,
                    },
                };
                let out_tok = m["message"]["usage"]["output_tokens"].as_u64().unwrap_or(0);
                match at {
                    Owner::Main => main_tokens += out_tok,
                    Owner::Sub(i) => subs[i].tokens += out_tok,
                }
                for block in m["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"].as_str() != Some("tool_use") || block["name"].as_str() != Some("Task") {
                        continue;
                    }
                    let Some(id) = block["id"].as_str() else { continue };
                    match at {
                        Owner::Main => {
                            let input = &block["input"];
                            let name = input["description"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or_else(|| input["subagent_type"].as_str())
                                .unwrap_or("task")
                                .to_string();
                            let isolated = input["isolation"].as_str().is_some_and(|s| !s.is_empty());
                            owner.insert(id.to_string(), Owner::Sub(subs.len()));
                            subs.push(Sub { id: id.to_string(), name, isolated, done: false, tokens: 0 });
                        }
                        Owner::Sub(i) => {
                            owner.insert(id.to_string(), Owner::Sub(i));
                        }
                    }
                }
            }
            Some("user") if m["parent_tool_use_id"].as_str().is_none() => {
                let content = &m["message"]["content"];
                if content.is_string() {
                    main_turns += 1;
                    continue;
                }
                let (mut had_result, mut had_text) = (false, false);
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("tool_result") => {
                            had_result = true;
                            if let Some(tid) = block["tool_use_id"].as_str() {
                                if let Some(s) = subs.iter_mut().find(|s| s.id == tid) {
                                    s.done = true;
                                }
                            }
                        }
                        Some("text") => had_text = true,
                        _ => {}
                    }
                }
                // A prompt echoed back, not a tool round trip.
                if had_text && !had_result {
                    main_turns += 1;
                }
            }
            _ => {}
        }
    }

    let nodes: Vec<SessionNode> = subs
        .into_iter()
        .map(|s| SessionNode { name: s.name, live: agent_live && !s.done, tokens: s.tokens, isolated: s.isolated })
        .collect();
    let subagents_live = nodes.iter().filter(|n| n.live).count();
    SessionTree {
        label: label.to_string(),
        total: 1 + nodes.len(),
        live: subagents_live + usize::from(agent_live),
        subagents_live,
        main_live: agent_live,
        main_turns,
        main_tokens,
        subagents: nodes,
    }
}

/// The session tree of agent `id` on the host whose home is `home`.
pub fn session_tree(home: &Path, id: &str, label: &str, live: bool) -> Result<SessionTree, CoreError> {
    check_id(id)?;
    let path = home.join(AGENTS_DIR).join(id).join("out.ndjson");
    let len = std::fs::metadata(&path).map_err(|e| CoreError::Io(format!("cannot read transcript: {e}")))?.len();
    let tail = read_tail(&path, READ_CAP);
    // A capped read starts mid-line; that half record is dropped.
    let transcript = if len > READ_CAP { tail.split_once('\n').map_or("", |(_, rest)| rest) } else { &tail };
    Ok(derive_session_tree(label, transcript, live))
}

/// The Claude worktree a cwd sits in, `<repo>/.claude/worktrees/<name>`.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMark {
    /// Everything before `/.claude/worktrees/`.
    pub repo: String,
    pub name: String,
    /// The worktree's root (the cwd may be deeper).
    pub path: String,
}

fn worktree_of_cwd(cwd: &str) -> Option<WorktreeMark> {
    const SEG: &str = "/.claude/worktrees/";
    let cwd = cwd.trim_end_matches('/');
    let at = cwd.find(SEG)?;
    let repo = &cwd[..at];
    let name = cwd[at + SEG.len()..].split('/').next().filter(|s| !s.is_empty())?;
    if repo.is_empty() {
        return None;
    }
    Some(WorktreeMark { repo: repo.to_string(), name: name.to_string(), path: format!("{repo}{SEG}{name}") })
}

/// The footprint of an agent's cwd:
/// `{ worktree: {repo,name,path} | null, exists, dirty, added, deleted }`.
/// A broken repo is an error, never "clean".
pub fn footprint(cwd: &str) -> Result<Value, CoreError> {
    let nothing = |mark: Option<&WorktreeMark>| {
        json!({ "worktree": mark, "exists": false, "dirty": false, "added": 0, "deleted": 0 })
    };
    let Some(mark) = worktree_of_cwd(cwd) else { return Ok(nothing(None)) };
    let wt = Path::new(&mark.path);
    if !wt.is_dir() {
        return Ok(nothing(Some(&mark)));
    }
    let (dirty, added, deleted) = dirty_stat(wt)?;
    Ok(json!({ "worktree": mark, "exists": true, "dirty": dirty, "added": added, "deleted": deleted }))
}

// ---- the sweep ------------------------------------------------------------
//
// The broom drawer's git, on the host that holds the repo: the app sweeps a
// repo on this machine with it directly, and one on an SSH host (or a
// paired device) through that host's hut-server (`housekeep_scan_repo`,
// `housekeep_remove_leftover`). `git worktree list` is the source of truth,
// so leftovers from runs the app never saw still show up. Triage: clean and
// merged is safe; clean and unmerged is keep-or-PR; dirty is never removed.

/// The branch namespaces an agent leaves behind: the app's own worktree
/// branches (`hut/`) and Claude's (`claude/`). User branches are never
/// inventoried, let alone deleted.
pub const AGENT_BRANCH_NS: [&str; 2] = ["hut/", "claude/"];

/// One leftover: a Claude worktree (`kind: "wt"`) or a stranded agent
/// branch (`kind: "br"`).
#[derive(Serialize, serde::Deserialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Leftover {
    pub kind: String,
    pub repo: String,
    /// The app's label for the host the repo is on, for grouping; the host
    /// itself leaves it `None`.
    #[serde(default)]
    pub host: Option<String>,
    /// Worktree name and path (wt rows only).
    pub name: Option<String>,
    pub path: Option<String>,
    pub branch: Option<String>,
    pub dirty: bool,
    pub added: u64,
    pub deleted: u64,
    pub merged: bool,
    pub ahead: u64,
    pub age_days: u64,
    pub safe: bool,
}

/// The triage rule in one place: safe is clean AND fully merged.
pub fn is_safe(dirty: bool, merged: bool) -> bool {
    !dirty && merged
}

/// Whole days between a last-activity time and `now`, clamped at zero.
pub fn age_days(now_secs: u64, activity_secs: u64) -> u64 {
    now_secs.saturating_sub(activity_secs) / 86_400
}

/// Seconds since the epoch on this host.
pub fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Dirty flag and line counts for a worktree, read from the tree on disk
/// now. A broken repo is an error, never clean.
pub fn dirty_stat(wt: &Path) -> Result<(bool, u64, u64), CoreError> {
    let status = git::run(wt, &["status", "--porcelain", "-z"])?;
    if !status.success {
        return Err(CoreError::Git(status.stderr.trim().to_string()));
    }
    if status.stdout.is_empty() {
        return Ok((false, 0, 0));
    }
    let stat = repo::diff_stat(wt);
    Ok((true, stat.added, stat.deleted))
}

/// git's stdout when it succeeded.
fn git_ok(repo: &Path, args: &[&str]) -> Option<String> {
    git::run(repo, args).ok().filter(|o| o.success).map(|o| o.stdout)
}

/// Last activity on a branch: its newest reflog entry (the last time the
/// ref moved), else its tip commit's time.
fn branch_activity(repo: &Path, branch: &str) -> u64 {
    let parse = |out: String| out.trim().parse::<u64>().ok();
    git_ok(repo, &["log", "-g", "-1", "--format=%ct", branch])
        .and_then(parse)
        .or_else(|| git_ok(repo, &["log", "-1", "--format=%ct", branch, "--"]).and_then(parse))
        .unwrap_or(0)
}

/// Whether `branch` is fully merged into the repo's HEAD. A git failure
/// reads as not merged: a branch nobody can vouch for is not safe.
fn branch_merged(repo: &Path, branch: &str) -> bool {
    git::run(repo, &["merge-base", "--is-ancestor", branch, "HEAD"]).is_ok_and(|o| o.success)
}

/// Commits on `branch` that HEAD doesn't have.
fn branch_ahead(repo: &Path, branch: &str) -> u64 {
    git_ok(repo, &["rev-list", "--count", &format!("HEAD..{branch}")]).and_then(|o| o.trim().parse().ok()).unwrap_or(0)
}

/// Sweep one repo for leftovers. `exclude` are the worktrees of running
/// agents (the caller knows liveness), compared as given and resolved, since
/// git prints resolved paths. A branch any worktree has checked out is not
/// a `br` row: it belongs to that worktree's row, or to the user.
pub fn scan_repo(repo_path: &str, exclude: &[String], now: u64) -> Result<Vec<Leftover>, CoreError> {
    let repo = Path::new(repo_path);
    let listed = git::run(repo, &["worktree", "list", "--porcelain"])?;
    if !listed.success {
        return Err(CoreError::Git(listed.stderr.trim().to_string()));
    }
    let mut excluded: Vec<String> = exclude.to_vec();
    excluded.extend(exclude.iter().filter_map(|e| std::fs::canonicalize(e).ok()).map(|p| p.to_string_lossy().into_owned()));
    let row = |kind: &str, branch: Option<&str>| Leftover {
        kind: kind.into(),
        repo: repo_path.to_string(),
        host: None,
        name: None,
        path: None,
        branch: branch.map(str::to_string),
        dirty: false,
        added: 0,
        deleted: 0,
        merged: branch.is_some_and(|b| branch_merged(repo, b)),
        ahead: branch.map_or(0, |b| branch_ahead(repo, b)),
        age_days: age_days(now, branch.map_or(0, |b| branch_activity(repo, b))),
        safe: false,
    };
    let mut rows = vec![];
    let mut checked_out: Vec<String> = vec![];
    for (path, branch) in repo::parse_worktree_list(&listed.stdout) {
        if let Some(b) = &branch {
            checked_out.push(b.clone());
        }
        if !path.contains("/.claude/worktrees/") || excluded.contains(&path) {
            continue;
        }
        // An unreadable worktree counts as dirty, which keeps it out of safe.
        let (dirty, added, deleted) = dirty_stat(Path::new(&path)).unwrap_or((true, 0, 0));
        let mut r = row("wt", branch.as_deref());
        r.name = Some(path.rsplit('/').next().unwrap_or(&path).to_string());
        r.path = Some(path);
        (r.dirty, r.added, r.deleted) = (dirty, added, deleted);
        r.safe = is_safe(dirty, r.merged);
        rows.push(r);
    }
    let refs = git::run(repo, &["for-each-ref", "--format=%(refname:short)", "refs/heads/hut", "refs/heads/claude"])?;
    if refs.success {
        for b in refs.stdout.lines().map(str::trim) {
            if !AGENT_BRANCH_NS.iter().any(|ns| b.starts_with(ns)) || checked_out.iter().any(|c| c == b) {
                continue;
            }
            let mut r = row("br", Some(b));
            r.safe = is_safe(false, r.merged);
            rows.push(r);
        }
    }
    Ok(rows)
}

/// git, with a failure as its trimmed stderr.
fn git_must(repo: &Path, args: &[&str]) -> Result<String, CoreError> {
    let out = git::run(repo, args)?;
    if out.success {
        Ok(out.stdout)
    } else {
        Err(CoreError::Git(out.stderr.trim().to_string()))
    }
}

/// Remove one leftover: `{ removed, branchDeleted }`. A worktree is
/// re-checked now and refused if dirty, whatever the scan said, removed
/// without `--force`, pruned, and its branch deleted with `-d` (a branch
/// that gained commits since survives, reported). A branch row is deleted
/// with `-d`, and only inside [`AGENT_BRANCH_NS`], so a forged call can't
/// reach a user branch.
pub fn remove_leftover(kind: &str, repo_path: &str, path: Option<&str>, branch: Option<&str>) -> Result<Value, CoreError> {
    let repo = Path::new(repo_path);
    match kind {
        "wt" => {
            let path = path.ok_or_else(|| CoreError::Invalid("worktree row without a path".into()))?;
            let (dirty, added, deleted) = dirty_stat(Path::new(path))?;
            if dirty {
                return Err(CoreError::Refused(format!(
                    "refusing to remove {path}: +{added} -{deleted} uncommitted — review or commit first"
                )));
            }
            git_must(repo, &["worktree", "remove", "--", path])?;
            let _ = git::run(repo, &["worktree", "prune"]);
            let branch_deleted = branch.is_some_and(|b| git::run(repo, &["branch", "-d", "--", b]).is_ok_and(|o| o.success));
            Ok(json!({ "removed": path, "branchDeleted": branch_deleted }))
        }
        "br" => {
            let b = branch.ok_or_else(|| CoreError::Invalid("branch row without a branch".into()))?;
            if !AGENT_BRANCH_NS.iter().any(|ns| b.starts_with(ns)) {
                return Err(CoreError::Refused(format!("refusing to delete non-agent branch {b}")));
            }
            git_must(repo, &["branch", "-d", "--", b])?;
            Ok(json!({ "removed": b, "branchDeleted": true }))
        }
        k => Err(CoreError::Invalid(format!("unknown leftover kind: {k}"))),
    }
}

#[cfg(test)]
mod footprint_tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().expect("git runs");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A fresh repo on `main` with one commit, in a unique temp dir.
    fn temp_repo(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("hut-core-hk-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@t"]);
        git(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "init"]);
        dir
    }

    /// A Claude worktree `<repo>/.claude/worktrees/<name>` on `branch`.
    fn add_worktree(repo: &Path, name: &str, branch: &str) -> std::path::PathBuf {
        let wt = repo.join(".claude/worktrees").join(name);
        std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
        git(repo, &["worktree", "add", "-q", "-b", branch, wt.to_str().unwrap(), "HEAD"]);
        wt
    }

    #[test]
    fn worktree_of_cwd_parses_the_claude_convention() {
        let m = worktree_of_cwd("/Users/x/code/term.hut/.claude/worktrees/release-notes-0816")
            .expect("a worktree cwd");
        assert_eq!(m.repo, "/Users/x/code/term.hut");
        assert_eq!(m.name, "release-notes-0816");
        assert_eq!(m.path, "/Users/x/code/term.hut/.claude/worktrees/release-notes-0816");
    }

    #[test]
    fn worktree_of_cwd_maps_deep_cwds_to_the_worktree_root() {
        let m = worktree_of_cwd("/r/.claude/worktrees/wt/src/deep/dir/").unwrap();
        assert_eq!(m.path, "/r/.claude/worktrees/wt");
        assert_eq!(m.name, "wt");
    }

    #[test]
    fn worktree_of_cwd_rejects_plain_and_degenerate_paths() {
        assert_eq!(worktree_of_cwd("/Users/x/code/term.hut"), None);
        assert_eq!(worktree_of_cwd("/r/.claude/worktrees/"), None);
        assert_eq!(worktree_of_cwd("/.claude/worktrees/wt"), None, "empty repo root");
        assert_eq!(worktree_of_cwd(""), None);
    }

    #[test]
    fn dirty_stat_reads_the_leftover_tree_clean_and_dirty() {
        let repo = temp_repo("dirtystat");
        let wt = add_worktree(&repo, "wt1", "hut/wt1");

        let (dirty, a, d) = dirty_stat(&wt).unwrap();
        assert!(!dirty, "a fresh worktree is clean");
        assert_eq!((a, d), (0, 0));

        // Dirty it the way a run does: edit tracked, drop an untracked file.
        std::fs::write(wt.join("a.txt"), "one\nchanged\nplus\n").unwrap();
        std::fs::write(wt.join("new.txt"), "x\ny\n").unwrap();
        let (dirty, a, d) = dirty_stat(&wt).unwrap();
        assert!(dirty);
        assert_eq!(a, 4, "2 tracked additions + 2 untracked lines");
        assert_eq!(d, 1, "the replaced tracked line");

        // The chip's whole point: the numbers are derivable with no process
        // state at all — this very call IS the after-the-run read.
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_stat_errors_on_a_broken_repo_instead_of_reading_clean() {
        let dir = std::env::temp_dir().join(format!("hut-hk-norepo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let err = dirty_stat(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(err.is_err(), "a non-repo must error, not report clean");
    }
}
