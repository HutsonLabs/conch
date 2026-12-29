// land: a jj workspace's work lands on the bookmark its breadcrumb names.
//
// kit (kit/docs/jj.md, "Land target") and term.hut share one contract, so
// either can land a workspace the other made:
//
// - The target is one line in `<the workspace's own git dir>/devkit/land-target`
//   (`.git/worktrees/<name>/devkit/`, so it goes when the worktree goes): a
//   local bookmark name, whitespace stripped, first line only. Missing or
//   empty is the integration branch (`vcs::integration_branch`).
// - With kit on PATH a land is `kit merge --keep --onto TARGET <workspace>`,
//   run from the main checkout; its exit code and its lines say what happened
//   ([`kit_outcome`]).
// - Without kit, [`land_native`] runs kit's steps itself: an exclusive flock
//   on `<git dir>/devkit/land.lock` (a second lander waits, then finds the
//   work landed), the target file written first, the workspace's stack
//   rebased onto the target, a conflict reported with the bookmark left
//   where it was, the stack squashed only when `.devkit.toml` says
//   `squash = true`, the bookmark moved only if it is still the
//   commit the stack was rebased onto (else the stack is rebased again), and
//   the main checkout carried along when it sat on the target. A missing
//   bookmark is refused before anything is written: neither side ever
//   creates one. The workspace stays (the user keeps it).
// - Both hold the repo's landing lock ([`lock_repo`], `<common git dir>/
//   devkit/landing.lock`) from the rebase until the target has moved, so
//   landings from different worktrees take turns.
//
// When kit's Claude hooks are installed (kit's install record,
// `~/.config/devkit/installed.json`, lists the "generic" or "ops" profile;
// without a record, `~/.claude/settings.json` runs `kit hook …`), kit's Stop/SubagentStop already land the session's
// workspace: an automatic land here would race it, so [`auto_land`] only
// reports what kit did ([`hooks_report`]).

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use crate::git::Output;
use crate::jj::quote;
use crate::vcs;
use crate::CoreError;

/// The target file's name, in `<git dir>/devkit/`.
pub const LAND_TARGET: &str = "land-target";

/// The lock one lander of a workspace holds, in `<git dir>/devkit/`.
pub const LAND_LOCK: &str = "land.lock";

/// How long a second lander waits for the first (kit's LAND_LOCK_WAIT).
pub const LOCK_WAIT: Duration = Duration::from_secs(60);

/// The lock one landing in the whole repo holds, in `<common git dir>/devkit/`.
pub const REPO_LOCK: &str = "landing.lock";

/// What `kit merge` says when a lock stayed held ([`kit_outcome`] reads it).
pub const BUSY: &str = "rerun when it is done";

/// How many times a landing starts over because its target moved under it. The lock keeps other
/// landings out, so only a commit made by hand, or a kit from before the lock, does that.
pub const TRIES: usize = 6;

/// How often a waiting lander retries the lock.
pub const LOCK_POLL: Duration = Duration::from_millis(200);

/// How long `kit merge` may run: the lock wait, then the land itself.
pub const KIT_TIMEOUT: Duration = Duration::from_secs(180);

/// How recent a landed tip must be for a hooks report to call it "landed
/// now" rather than "nothing new": kit's hook runs as the turn ends, and
/// the idle transition that asks is seen seconds later.
pub const RECENT_LAND: Duration = Duration::from_secs(10 * 60);

// --- the workspace -------------------------------------------------------------------

/// A jj workspace under `.worktrees/`: what can land.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    /// The workspace's root (`<repo>/.worktrees/<slug>`).
    pub root: PathBuf,
    /// The main checkout.
    pub repo: PathBuf,
    /// Its jj workspace name (the slug, for the ones kit and term.hut make).
    pub name: String,
}

/// Whether `root` sits directly in a `.worktrees` directory.
pub fn in_worktrees_dir(root: &Path) -> bool {
    root.parent().and_then(Path::file_name).is_some_and(|n| n == ".worktrees")
}

/// The jj workspace `path` is in, when it's a secondary one (a `.jj`
/// directory beside a `.git` pointer file) directly under `.worktrees/`.
/// None for the main checkout, a git worktree, or anything else.
pub fn workspace_of(path: &Path) -> Option<Workspace> {
    let root = vcs::workspace_root(path)?;
    if !vcs::has_jj_dir(&root) || !root.join(".git").is_file() || !in_worktrees_dir(&root) {
        return None;
    }
    let repo = vcs::main_checkout(&root)?;
    let want = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let name = crate::jj::workspaces(&repo)
        .into_iter()
        .find(|(_, r)| std::fs::canonicalize(r).unwrap_or_else(|_| PathBuf::from(r)) == want)
        .map(|(n, _)| n)
        .or_else(|| root.file_name().map(|n| n.to_string_lossy().into_owned()))?;
    Some(Workspace { root, repo, name })
}

// --- the target file -----------------------------------------------------------------

/// The workspace's own git dir (`git rev-parse --path-format=absolute
/// --git-dir`): `.git/worktrees/<name>` of the main checkout.
pub fn git_dir(ws: &Path) -> Option<PathBuf> {
    let o = crate::git::run(ws, &["rev-parse", "--path-format=absolute", "--git-dir"]).ok()?;
    let d = o.stdout.trim();
    (o.success && !d.is_empty()).then(|| PathBuf::from(d))
}

/// `<git dir>/devkit/land-target`. None outside git.
pub fn target_file(ws: &Path) -> Option<PathBuf> {
    git_dir(ws).map(|d| d.join("devkit").join(LAND_TARGET))
}

/// A target file's bookmark: its first line, whitespace stripped. None
/// when that is empty.
pub fn parse_target(text: &str) -> Option<String> {
    let first = text.lines().next().unwrap_or("").trim();
    (!first.is_empty()).then(|| first.to_string())
}

/// The bookmark the workspace's file names, if any.
pub fn read_target(ws: &Path) -> Option<String> {
    parse_target(&std::fs::read_to_string(target_file(ws)?).ok()?)
}

/// Write `name` (and a newline) as the workspace's target.
pub fn write_target(ws: &Path, name: &str) -> Result<(), CoreError> {
    let f = target_file(ws).ok_or_else(|| CoreError::Git(format!("{} is not a git checkout", ws.display())))?;
    if let Some(d) = f.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(&f, format!("{}\n", name.trim()))?;
    Ok(())
}

/// (target, pinned): the file's bookmark, else the integration branch.
pub fn target_of(ws: &Path) -> (String, bool) {
    match read_target(ws) {
        Some(t) => (t, true),
        None => (vcs::integration_branch(ws), false),
    }
}

/// The repo's local bookmarks: `git for-each-ref refs/heads` (colocated jj
/// exports every local bookmark there), sorted.
pub fn local_bookmarks(repo: &Path) -> Vec<String> {
    let Ok(o) = crate::git::run(repo, &["for-each-ref", "--format=%(refname:short)", "refs/heads"]) else {
        return Vec::new();
    };
    let mut names: Vec<String> =
        o.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    names.sort();
    names
}

/// Whether `name` is a local bookmark, as jj sees it.
pub fn bookmark_exists(path: &Path, name: &str) -> bool {
    commit_of(path, &format!("bookmarks(exact:{})", quote(name))).is_some()
}

// --- what the breadcrumb shows ---------------------------------------------------------

/// A workspace's land settings, for the breadcrumb's "land onto" selector.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LandInfo {
    pub workspace: String,
    pub root: String,
    pub repo: String,
    /// Where it lands: the file's bookmark, else the integration branch.
    pub target: String,
    /// The file names the target (kit merge --onto or term.hut wrote it).
    pub pinned: bool,
    pub integration: String,
    /// The local bookmarks to choose from.
    pub bookmarks: Vec<String>,
    /// The target is not a local bookmark: landing is refused until another
    /// is chosen (or it is made).
    pub missing: bool,
    /// kit is on PATH: lands go through `kit merge`.
    pub kit: bool,
    /// kit's Claude hooks land Claude sessions on their own.
    pub kit_hooks: bool,
}

/// [`LandInfo`] for the workspace `path` is in. Refused outside a jj
/// workspace under `.worktrees/`.
pub fn info(path: &Path) -> Result<LandInfo, CoreError> {
    let ws = require(path)?;
    let (target, pinned) = target_of(&ws.root);
    let bookmarks = local_bookmarks(&ws.repo);
    let missing = !bookmarks.contains(&target);
    Ok(LandInfo {
        workspace: ws.name,
        root: ws.root.to_string_lossy().into_owned(),
        repo: ws.repo.to_string_lossy().into_owned(),
        target,
        pinned,
        integration: vcs::integration_branch(&ws.repo),
        bookmarks,
        missing,
        kit: crate::toolpath::resolve("kit").is_some(),
        kit_hooks: home().is_some_and(|h| kit_hooks_installed(&h)),
    })
}

/// Choose where the workspace lands: `name` must be a local bookmark (none
/// is ever made here). Writes the target file; returns the new info.
pub fn set_target(path: &Path, name: &str) -> Result<LandInfo, CoreError> {
    let ws = require(path)?;
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') || name.chars().any(char::is_whitespace) {
        return Err(CoreError::Refused(format!("{name:?} is not a bookmark name")));
    }
    if !local_bookmarks(&ws.repo).iter().any(|b| b == name) {
        return Err(CoreError::Refused(missing_message(&ws, name)));
    }
    write_target(&ws.root, name)?;
    info(path)
}

fn require(path: &Path) -> Result<Workspace, CoreError> {
    workspace_of(path).ok_or_else(|| {
        CoreError::Refused(format!("{} is not a jj workspace under .worktrees/", path.display()))
    })
}

fn missing_message(ws: &Workspace, target: &str) -> String {
    let repo = ws.repo.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    format!("{}'s land target {target} is not a local bookmark in {repo} (Conch never creates one)", ws.name)
}

// --- the outcome -----------------------------------------------------------------------

/// What a land did.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// The target moved to the workspace's work.
    Landed,
    /// Nothing to land: no pending changes, or they were already in the
    /// target (another lander got there first).
    Nothing,
    /// The rebase left conflicts, listed in `changes`; the target didn't move.
    Conflict,
    /// The target isn't a local bookmark; nothing was written or moved.
    MissingBookmark,
    /// Another lander held the lock past [`LOCK_WAIT`] with work pending.
    Busy,
    /// kit's hooks own landing and the work isn't in the target yet.
    Pending,
}

/// Who landed.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Via {
    Kit,
    Native,
    /// kit's Claude hooks landed it; term.hut only read the result.
    KitHooks,
}

/// One conflicted change.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictChange {
    pub change: String,
    pub subject: String,
    pub paths: Vec<String>,
}

/// A land's report, as the UI toasts it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LandReport {
    pub outcome: Outcome,
    pub via: Via,
    pub workspace: String,
    pub root: String,
    pub target: String,
    /// The target's new commit, when it moved.
    pub commit: Option<String>,
    pub changes: Vec<ConflictChange>,
    /// kit's (or jj's) own words, when there are any worth showing.
    pub detail: Option<String>,
}

impl LandReport {
    fn new(ws: &Workspace, target: &str, via: Via, outcome: Outcome) -> LandReport {
        LandReport {
            outcome,
            via,
            workspace: ws.name.clone(),
            root: ws.root.to_string_lossy().into_owned(),
            target: target.to_string(),
            commit: None,
            changes: Vec::new(),
            detail: None,
        }
    }
}

// --- landing ---------------------------------------------------------------------------

/// Land the workspace `path` is in onto `onto`, else its target file's
/// bookmark, else the integration branch: through kit when it's on PATH,
/// natively otherwise.
pub fn land(path: &Path, onto: Option<&str>) -> Result<LandReport, CoreError> {
    let ws = require(path)?;
    let target = onto.map(str::trim).map(str::to_string).unwrap_or_else(|| target_of(&ws.root).0);
    match crate::toolpath::resolve("kit") {
        Some(kit) => land_with_kit(&ws, &target, &kit, &[]),
        None => land_native(&ws, &target, None),
    }
}

/// What an agent going idle in `path` does: nothing when kit's hooks own
/// landing (a report of what they did instead), else [`land`]. kit's hooks
/// are Claude Code's: `claude` says the agent is a Claude session (another
/// agent, Codex or Gemini, is landed here whatever hooks are installed).
pub fn auto_land(path: &Path, claude: bool) -> Result<LandReport, CoreError> {
    if claude && home().is_some_and(|h| kit_hooks_installed(&h)) {
        let ws = require(path)?;
        return hooks_report(&ws);
    }
    land(path, None)
}

/// `kit merge`'s arguments for landing `workspace` onto `target`. `--keep`:
/// the user keeps the workspace (kit would otherwise remove an agent
/// worktree it isn't run from).
pub fn kit_merge_args(workspace: &str, target: &str) -> Vec<String> {
    vec!["merge".into(), "--keep".into(), "--onto".into(), target.into(), workspace.into()]
}

/// A `kit merge` run → what it did. Exit 0: landed (`merged X into T @
/// SHA`) or nothing to merge; 1: a conflict (its changes listed) or the
/// lock timed out with work pending; 2: the target isn't a local bookmark
/// (`MissingBookmark`), `<name> has no worktree` (gone: already landed), or
/// another usage error (`Err`). Anything else is an error with kit's words.
pub fn kit_outcome(code: Option<i32>, stdout: &str, stderr: &str) -> Result<(Outcome, Option<String>, Vec<ConflictChange>), String> {
    let words = || {
        [stderr.trim(), stdout.trim()]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or("kit merge failed")
            .to_string()
    };
    match code {
        Some(0) => {
            let sha = stdout
                .lines()
                .find_map(|l| l.trim().strip_prefix("merged ").and_then(|r| r.rsplit_once(" @ ")).map(|(_, s)| s.trim().to_string()));
            Ok(match sha {
                Some(s) => (Outcome::Landed, Some(s), Vec::new()),
                None => (Outcome::Nothing, None, Vec::new()),
            })
        }
        Some(1) => {
            let changes = parse_kit_conflicts(stderr);
            if !changes.is_empty() || stderr.contains("left conflicts") {
                Ok((Outcome::Conflict, None, changes))
            } else if stderr.contains(BUSY) || stderr.contains("another kit merge") {
                Ok((Outcome::Busy, None, Vec::new()))
            } else {
                Err(words())
            }
        }
        Some(2) => {
            if stderr.contains("has no worktree") {
                Ok((Outcome::Nothing, None, Vec::new()))
            } else if stderr.contains("is not a local bookmark") {
                Ok((Outcome::MissingBookmark, None, Vec::new()))
            } else {
                Err(words())
            }
        }
        _ => Err(words()),
    }
}

/// The changes kit lists after "left conflicts": `  <change> <subject>:
/// <path>, <path>` lines.
pub fn parse_kit_conflicts(stderr: &str) -> Vec<ConflictChange> {
    let mut out = Vec::new();
    let mut on = false;
    for line in stderr.lines() {
        if line.contains("left conflicts") {
            on = true;
            continue;
        }
        if !on {
            continue;
        }
        let Some(rest) = line.strip_prefix("  ") else { break };
        let Some((head, paths)) = rest.rsplit_once(": ") else { break };
        let (change, subject) = head.split_once(' ').unwrap_or((head, ""));
        out.push(ConflictChange {
            change: change.trim().to_string(),
            subject: subject.trim().to_string(),
            paths: paths.split(", ").map(str::trim).filter(|p| !p.is_empty()).map(str::to_string).collect(),
        });
    }
    out
}

/// Land through `kit merge` (`program` + `prefix`: kit itself, or an
/// interpreter and kit's script). Run from the main checkout.
pub fn land_with_kit(ws: &Workspace, target: &str, program: &Path, prefix: &[&str]) -> Result<LandReport, CoreError> {
    let mut args: Vec<String> = prefix.iter().map(|s| s.to_string()).collect();
    args.extend(kit_merge_args(&ws.name, target));
    let (code, stdout, stderr) = run_code(program, &ws.repo, &args, KIT_TIMEOUT)?;
    let (outcome, commit, changes) = kit_outcome(code, &stdout, &stderr).map_err(CoreError::Git)?;
    let mut r = LandReport::new(ws, target, Via::Kit, outcome);
    r.commit = commit;
    r.changes = changes;
    if matches!(outcome, Outcome::Conflict | Outcome::MissingBookmark | Outcome::Busy) {
        r.detail = Some(stderr.trim().to_string()).filter(|s| !s.is_empty());
    }
    Ok(r)
}

/// `program args` in `dir` under `limit`: (exit code, stdout, stderr). On
/// the login shell's PATH, stdin closed, killed past the deadline.
fn run_code(program: &Path, dir: &Path, args: &[String], limit: Duration) -> Result<(Option<i32>, String, String), CoreError> {
    let mut cmd = Command::new(program);
    if let Some(p) = crate::toolpath::own_path() {
        cmd.env("PATH", p);
    }
    let mut child = cmd
        .current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("JJ_EDITOR", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Process(format!("{}: {e}", program.display())))?;
    let out_h = crate::git::drain(child.stdout.take());
    let err_h = crate::git::drain(child.stderr.take());
    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait().map_err(|e| CoreError::Process(e.to_string()))? {
            Some(s) => break s,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Process(format!("kit merge timed out after {}s", limit.as_secs())));
            }
            None => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    let stdout = String::from_utf8_lossy(&out_h.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err_h.join().unwrap_or_default()).into_owned();
    Ok((status.code(), stdout, stderr))
}

/// An exclusive flock on a workspace's `land.lock`, released when dropped.
pub struct Lock(#[allow(dead_code)] File);

/// Try `LOCK_EX|LOCK_NB` on `f`.
fn try_flock(f: &File) -> bool {
    // SAFETY: flock on a descriptor this File owns.
    unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
}

/// Open (creating) `<git dir>/devkit/land.lock`.
fn open_lock(ws: &Path) -> Result<File, CoreError> {
    let dir = git_dir(ws)
        .ok_or_else(|| CoreError::Git(format!("{} is not a git checkout", ws.display())))?
        .join("devkit");
    std::fs::create_dir_all(&dir)?;
    Ok(OpenOptions::new().create(true).append(true).open(dir.join(LAND_LOCK))?)
}

/// The lock, waiting up to `wait` (retrying every [`LOCK_POLL`]). None when
/// it stayed held.
fn acquire(ws: &Path, wait: Duration) -> Result<Option<Lock>, CoreError> {
    lock_landing(ws, wait, &mut || {})
}

/// One lander per workspace: the exclusive lock on `<ws's git dir>/devkit/
/// land.lock`, waiting up to `wait` and calling `waiting` once when it has
/// to wait. None when it stayed held; an error when the workspace has no git
/// dir (it's gone).
pub fn lock_landing(ws: &Path, wait: Duration, waiting: &mut dyn FnMut()) -> Result<Option<Lock>, CoreError> {
    let f = open_lock(ws)?;
    let deadline = Instant::now() + wait;
    let mut said = false;
    loop {
        if try_flock(&f) {
            return Ok(Some(Lock(f)));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        if !said {
            waiting();
            said = true;
        }
        std::thread::sleep(LOCK_POLL);
    }
}

/// One landing in the repo at a time, whatever worktree it is from: the exclusive lock on
/// `<common git dir>/devkit/landing.lock`, waiting up to `wait` and calling `waiting` once, with the
/// holder's own words, when it has to. `Ok(Err(holder))` when it stayed held. The lock is the
/// kernel's, on an open file: a landing that crashes or is killed lets go of it, and the children it
/// started never had it.
pub fn lock_repo(
    repo: &Path,
    who: &str,
    wait: Duration,
    waiting: &mut dyn FnMut(&str),
) -> Result<Result<Lock, String>, CoreError> {
    let o = crate::git::run(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    if !o.success {
        return Err(CoreError::Git(format!("{} is not a git checkout", repo.display())));
    }
    let dir = Path::new(o.stdout.trim()).join("devkit");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(REPO_LOCK);
    let mut f = OpenOptions::new().create(true).append(true).open(&path)?;
    let deadline = Instant::now() + wait;
    let mut said = false;
    loop {
        if try_flock(&f) {
            // Who holds it, for whoever waits; the lock doesn't depend on it.
            let _ = f.set_len(0).and_then(|()| f.write_all(format!("{who}, pid {}\n", std::process::id()).as_bytes()));
            return Ok(Ok(Lock(f)));
        }
        let e = std::io::Error::last_os_error();
        if !matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted) {
            return Err(CoreError::Io(format!("{}: {e}", path.display())));
        }
        let holder = || {
            let t = std::fs::read_to_string(&path).unwrap_or_default();
            t.lines().next().filter(|l| !l.is_empty()).unwrap_or("another landing").to_string()
        };
        if Instant::now() >= deadline {
            return Ok(Err(holder()));
        }
        if !said {
            waiting(&holder());
            said = true;
        }
        std::thread::sleep(LOCK_POLL);
    }
}

/// The repo's squash setting: `squash = true` at the top of the main
/// checkout's `.devkit.toml` lands a stack as one change; anything else keeps every change.
pub fn manifest_squash(toml: &str) -> bool {
    for line in toml.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            break;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        if key.trim() == "squash" {
            return value.split('#').next().unwrap_or("").trim() == "true";
        }
    }
    false
}

fn squash_setting(repo: &Path) -> bool {
    std::fs::read_to_string(repo.join(".devkit.toml")).is_ok_and(|t| manifest_squash(&t))
}

/// Land natively, kit's steps (module comment). `squash`: None reads the
/// repo's setting.
pub fn land_native(ws: &Workspace, target: &str, squash: Option<bool>) -> Result<LandReport, CoreError> {
    let report = |o| LandReport::new(ws, target, Via::Native, o);
    let target = target.trim();
    if target.is_empty() || target.chars().any(char::is_whitespace) || target.starts_with('-') {
        return Err(CoreError::Refused(format!("{target:?} is not a bookmark name")));
    }
    if !bookmark_exists(&ws.repo, target) {
        let mut r = report(Outcome::MissingBookmark);
        r.detail = Some(missing_message(ws, target));
        return Ok(r);
    }
    let Some(_lock) = acquire(&ws.root, LOCK_WAIT)? else {
        // Held past the wait: landed meanwhile, or still going.
        if ws.root.is_dir() && !pending(&ws.root, target, "@").is_empty() {
            let mut r = report(Outcome::Busy);
            r.detail = Some(format!("another lander has been landing {} for over {}s", ws.name, LOCK_WAIT.as_secs()));
            return Ok(r);
        }
        return Ok(report(Outcome::Nothing));
    };
    if !ws.root.is_dir() {
        return Ok(report(Outcome::Nothing));
    }
    write_target(&ws.root, target)?;
    let _repo = match lock_repo(&ws.repo, &ws.name, LOCK_WAIT, &mut |_| {})? {
        Ok(l) => l,
        Err(holder) => {
            let mut r = report(Outcome::Busy);
            r.detail = Some(format!("{holder} has been landing in this repo for over {}s", LOCK_WAIT.as_secs()));
            return Ok(r);
        }
    };
    land_locked(ws, target, squash.unwrap_or_else(|| squash_setting(&ws.repo)))
}

fn land_locked(ws: &Workspace, target: &str, squash: bool) -> Result<LandReport, CoreError> {
    let report = |o| LandReport::new(ws, target, Via::Native, o);
    let opts = StackOptions { message: None, squash, parked: false };
    match land_stack(&Native, &ws.root, &ws.name, target, &opts, &mut NoHooks).map_err(CoreError::Git)? {
        Stacked::Nothing | Stacked::AlreadyIn => Ok(report(Outcome::Nothing)),
        Stacked::Conflict(left) => {
            let mut r = report(Outcome::Conflict);
            r.changes = left;
            Ok(r)
        }
        Stacked::Held(why) | Stacked::Refused(why) => Err(CoreError::Git(why)),
        Stacked::Landed(new) => {
            let mut r = report(Outcome::Landed);
            r.commit = Some(new);
            Ok(r)
        }
    }
}

// --- the land itself: kit merge's jj path and land_native ----------------------------
//
// One implementation of the steps, so kit (`kit merge` on a jj workspace, the
// Rust kit in crates/hut-kit) and term.hut's native land can't drift apart.
// What differs is only how jj and git are run ([`Tools`]: hut-core's runners
// with the login shell's PATH and timeouts, or kit's) and what kit adds
// around the steps ([`StackHooks`]: its merge drivers, its regenerated
// files, its notes on stderr).

/// How the land runs jj and git.
pub trait Tools {
    /// `jj --no-pager --color=never <args>` in `dir` (a snapshot unless
    /// `args` holds `--ignore-working-copy`).
    fn jj(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError>;
    /// `git -C <dir> <args>`.
    fn git(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError>;
}

/// hut-core's own runners ([`vcs::run`], [`crate::git::run`]).
pub struct Native;

impl Tools for Native {
    fn jj(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
        vcs::run(dir, args)
    }
    fn git(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
        crate::git::run(dir, args)
    }
}

/// How the stack lands.
#[derive(Debug, Clone, Default)]
pub struct StackOptions<'a> {
    /// The landed change's message (kit merge `-m`): describes an undescribed
    /// working copy, and replaces the squashed (or single) change's.
    pub message: Option<&'a str>,
    /// Squash the stack into one change (`squash = true`); else each change lands as it is.
    pub squash: bool,
    /// Land other workspaces' bookmarked changes in the stack too ([`held`]).
    pub parked: bool,
}

/// What kit adds around the steps. The defaults are term.hut's native land.
pub trait StackHooks {
    /// After the rebase: settle what can be settled (kit's merge drivers) and
    /// return the changes still conflicted, oldest first.
    fn resolve(&mut self, tools: &dyn Tools, ws_root: &Path, target: &str) -> Vec<ConflictChange> {
        conflicted(tools, ws_root, target)
    }
    /// After the squash: regenerate files a merge driver deferred (kit-regen);
    /// true when it ran something (what changed is in `@`, folded into `@-`).
    fn regenerate(&mut self, _ws_root: &Path) -> bool {
        false
    }
    /// Last, before the target moves from `old` to `new`, whose tree `ws_root` holds: Err (why) keeps
    /// the target where it is.
    fn check(&mut self, _ws_root: &Path, _old: &str, _new: &str) -> Result<(), String> {
        Ok(())
    }
    /// A note for the user (the main checkout's update failed or conflicts).
    fn note(&mut self, _line: &str) {}
}

/// No hooks: term.hut's native land. Its conflict report leaves out empty changes (the empty `@`
/// on top carries its parent's conflict); kit lists them, as its Python did.
pub struct NoHooks;
impl StackHooks for NoHooks {
    fn resolve(&mut self, tools: &dyn Tools, ws_root: &Path, target: &str) -> Vec<ConflictChange> {
        changes_with(tools, ws_root, &format!("(conflicts() & ({}..@)) ~ empty()", quote(target)))
            .into_iter()
            .map(|c| ConflictChange { change: c.change, subject: c.subject, paths: c.paths })
            .collect()
    }
}

/// What [`land_stack`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stacked {
    /// No pending changes ("nothing to merge").
    Nothing,
    /// Pending before the rebase, none after: already in the target.
    AlreadyIn,
    /// The rebase left these conflicted; the target didn't move.
    Conflict(Vec<ConflictChange>),
    /// The stack holds changes that aren't this workspace's to land ([`held`]): why, and what to do.
    /// Nothing was rewritten.
    Held(String),
    /// [`StackHooks::check`] said no: why. The target didn't move.
    Refused(String),
    /// The target moved to this commit.
    Landed(String),
}

/// The changes `ws_root`'s stack holds conflicted against `target`:
/// `conflicts() & (target..@)`, oldest first (kit's `jjvcs.conflicts`).
pub fn conflicted(tools: &dyn Tools, ws_root: &Path, target: &str) -> Vec<ConflictChange> {
    changes_with(tools, ws_root, &format!("conflicts() & ({}..@)", quote(target)))
        .into_iter()
        .map(|c| ConflictChange { change: c.change, subject: c.subject, paths: c.paths })
        .collect()
}

/// The one commit the local bookmark `target` is at. Err when there is none, or jj holds it
/// conflicted (two writers moved it at once): then nothing measured against it means anything.
pub fn tip_with(tools: &dyn Tools, path: &Path, target: &str) -> Result<String, String> {
    let at = try_changes(tools, path, &format!("bookmarks(exact:{})", quote(target)))?;
    match at.as_slice() {
        [one] => Ok(one.commit.clone()),
        [] => Err(format!("{target} is not a local bookmark")),
        many => {
            let ids: Vec<&str> = many.iter().map(|c| &c.commit[..c.commit.len().min(12)]).collect();
            Err(format!(
                "{target} is conflicted in jj: two writers moved it at once, to {}. Someone has to say which it is, \
                 in the main checkout: `jj bookmark set --allow-backwards {target} -r <commit>`, then rebase the \
                 other's changes onto it and move {target} up to them, or {target} is left without them",
                ids.join(" and ")
            ))
        }
    }
}

/// Why the stack `target..@` of the workspace `name` is not all its own to land, or None.
///
/// - Bookmarked changes this workspace isn't known to have made. Changes another workspace made and put
///   a local bookmark on are parked there, for a review or for a workspace of their own. Landing over them would squash them into the target and strand the
///   bookmarks. Who made a change is in jj's operation log: the workspace whose operation first gave
///   it content. A bookmark on a change this workspace made holds nothing. Where the log doesn't say who
///   made one, it may be this workspace's own: the words then don't call it someone else's, and never
///   say how to leave it behind, since a workspace moved off its work looks empty and is removed.
/// - The integration branch's own commits, when the target is a feature bookmark behind it.
pub fn held(tools: &dyn Tools, ws_root: &Path, name: &str, target: &str) -> Result<Option<String>, String> {
    let t = quote(target);
    let range = format!("({t}..@) & bookmarks()");
    let row = r#"commit_id ++ "\t" ++ local_bookmarks.map(|b| b.name()).join("\t") ++ "\n""#;
    let out = try_read(tools, ws_root, &["log", "--no-graph", "--reversed", "-r", &range, "-T", row])?;
    let rows: Vec<Vec<&str>> = out.lines().map(|l| l.split('\t').collect()).collect();
    if rows.is_empty() {
        return Ok(None);
    }
    let main = vcs::integration_branch(ws_root);
    if main != target && rows.iter().any(|r| r[1..].contains(&main.as_str())) {
        return Ok(Some(format!(
            "{target} is behind {main}, and {name} starts from {main}: landing it would bring {main}'s own commits \
             into {target}. Bring {target} up to {main} first, or land only {name}'s changes: \
             `jj rebase -s 'roots({}..@)' -o {t}`",
            quote(&main)
        )));
    }
    let own = format!("pr/{name}");
    let (mut names, mut ids): (Vec<&str>, Vec<&str>) = (Vec::new(), Vec::new());
    for r in &rows {
        let theirs: Vec<&str> = r[1..].iter().copied().filter(|b| *b != target && *b != own).collect();
        if !theirs.is_empty() && maker(tools, ws_root, r[0]).as_deref() != Some(name) {
            names.extend(theirs);
            ids.push(r[0]);
        }
    }
    if ids.is_empty() {
        return Ok(None);
    }
    names.sort_unstable();
    let (names, ids) = (names.join(", "), ids.join("|"));
    // All that moving off them would leave behind, with a bookmark of its own or not.
    let under = try_changes(tools, ws_root, &format!("({ids}) | (({t}..({ids})) ~ empty())"))?;
    if under.iter().any(|c| maker(tools, ws_root, &c.commit).is_none_or(|w| w == name)) {
        return Ok(Some(format!(
            "it holds bookmarked changes ({names}) that may be parked for someone else, and kit can't tell that none of \
             {name}'s own work is among them or under them. Leave them where they are. If they are {name}'s to \
             land, or the user wants them all in {target}: `kit merge --parked {name}`. If you can't tell, ask the user"
        )));
    }
    let rest = format!("({t}..@) ~ ::({ids}) ~ empty()");
    let mine = match try_changes(tools, ws_root, &rest)?.first() {
        Some(c) => format!("To land only {name}'s own: `jj rebase -s {} -o {t}`", &c.change[..c.change.len().min(12)]),
        None => format!("{name} has no changes of its own on top of them, so there is nothing else to land"),
    };
    Ok(Some(format!(
        "it sits on changes made in another workspace and bookmarked there ({names}), which are parked, not \
         {name}'s to land. {mine}. If the user wants the parked ones in {target} too: `kit merge --parked {name}`"
    )))
}

/// The workspace that made the change at `commit`: where the operation ran that first gave it a file or
/// a description. (jj makes a workspace's first, empty change from the checkout that added the
/// workspace.) None when nothing says: the change came with a fetch or from git, or jj has dropped that
/// operation (`jj op abandon`).
fn maker(tools: &dyn Tools, ws_root: &Path, commit: &str) -> Option<String> {
    let row = r#"commit.change_id() ++ "\t" ++ if(commit.empty() && !commit.description(), "0", "1") ++ "\t" ++ if(operation, operation.workspace_name() ++ "\t" ++ operation.description().first_line(), "\t") ++ "\n""#;
    let Ok(log) = try_read(tools, ws_root, &["evolog", "--no-graph", "-r", commit, "-T", row]) else { return None };
    let rows: Vec<Vec<&str>> = log.lines().map(|l| l.splitn(4, '\t').collect()).filter(|r: &Vec<&str>| r.len() == 4).collect();
    // Newest first. Other changes squashed into this one have histories of their own.
    let change = rows.first()?[0];
    let r = rows.iter().rev().find(|r| r[0] == change && r[1] == "1")?;
    let from_git = r[3].starts_with("import git") || r[3].starts_with("fetch from git");
    let at = r[2].trim_end_matches('@').trim_matches('"');
    (!from_git && !at.is_empty()).then(|| at.to_string())
}

/// Land the jj workspace at `ws_root` (named `name`) on `target`, with the
/// locks held: snapshot; nothing pending → Nothing; changes that aren't its own
/// ([`held`]) → Held, with nothing rewritten. Else the working copy
/// joins the stack (described `<name>: uncommitted work`, or the message,
/// when undescribed; then `jj new`), undescribed changes become
/// `<name>: work`, the stack is rebased onto the target unless it's already
/// on it, conflicts stop it ([`StackHooks::resolve`]), the stack is squashed
/// into one change when asked (`squash`, more than one change: the first subject, then
/// each as a bullet, unless a message is given; else empty undescribed changes are dropped), regenerated files are folded
/// in, [`StackHooks::check`] may still refuse, and the target advances ([`advance_with`]),
/// provided it is still the commit the stack was rebased onto and checked over;
/// when it isn't, the stack is rebased and checked again, up to [`TRIES`] times. An error is the failed
/// step and jj's words (`jj squash: …`).
pub fn land_stack(
    tools: &dyn Tools,
    ws_root: &Path,
    name: &str,
    target: &str,
    opts: &StackOptions,
    hooks: &mut dyn StackHooks,
) -> Result<Stacked, String> {
    let mut before: Option<String> = None;
    for _ in 0..TRIES {
        let _ = tools.jj(ws_root, &["status"]); // snapshot the working copy, import git's refs
        let old = tip_with(tools, ws_root, target)?;
        if let Some(done) = land_on(tools, ws_root, name, target, &old, before.as_deref(), opts, hooks)? {
            return Ok(done);
        }
        hooks.note(&format!("kit merge: {target} moved while {name} was landing; starting over on its new tip"));
        before = Some(old);
    }
    Err(format!("{target} moved {TRIES} times while {name} was landing; {name}'s work is kept, rerun kit merge"))
}

/// One try of [`land_stack`] on `old`, the target's tip: None when the target left it meanwhile.
/// `before`: the tip an earlier try rebased onto (its commits aren't this stack's, even if the target
/// has since dropped them).
#[allow(clippy::too_many_arguments)]
fn land_on(
    tools: &dyn Tools,
    w: &Path,
    name: &str,
    target: &str,
    old: &str,
    before: Option<&str>,
    opts: &StackOptions,
    hooks: &mut dyn StackHooks,
) -> Result<Option<Stacked>, String> {
    let step = |args: &[&str], what: &str| -> Result<(), String> {
        let o = tools.jj(w, args).map_err(|e| format!("{what}: {e}"))?;
        if o.success {
            return Ok(());
        }
        let words = if o.stderr.is_empty() { &o.stdout } else { &o.stderr };
        Err(format!("{what}: {}", words.trim()))
    };
    // The stack is `base..@`.
    let base = before.map_or_else(|| old.to_string(), |b| format!("({old}|{b})"));
    if try_changes(tools, w, &format!("{base}..@ ~ empty()"))?.is_empty() {
        return Ok(Some(if before.is_none() { Stacked::Nothing } else { Stacked::AlreadyIn }));
    }
    if !opts.parked {
        if let Some(why) = held(tools, w, name, target)? {
            return Ok(Some(Stacked::Held(why)));
        }
    }
    if let Some(at) = changes_with(tools, w, "@").into_iter().next().filter(|c| !c.empty) {
        // Land the working copy too, then sit on an empty @ (as after `jj commit`).
        if at.subject.is_empty() {
            let msg = opts.message.map(str::to_string).unwrap_or_else(|| format!("{name}: uncommitted work"));
            step(&["describe", "-r", "@", "-m", &msg], "jj describe")?;
        }
        step(&["new"], "jj new")?;
    }
    for c in try_changes(tools, w, &format!("{base}..@- ~ empty()"))? {
        if c.subject.is_empty() {
            step(&["describe", "-r", &c.change, "-m", &format!("{name}: work")], "jj describe")?;
        }
    }
    let on_it = commit_with(tools, w, &format!("{old} & ::@-")).is_some();
    let dropped = before.is_some_and(|b| commit_with(tools, w, &format!("{b} & ::{old}")).is_none());
    if !on_it || dropped {
        step(
            &["rebase", "-s", &format!("roots({base}..@)"), "-o", old, "--skip-emptied"],
            &format!("jj rebase onto {target}"),
        )?;
    }
    let left = hooks.resolve(tools, w, old);
    if !left.is_empty() {
        return Ok(Some(Stacked::Conflict(left)));
    }
    let work = try_changes(tools, w, &format!("{old}..@- ~ empty()"))?;
    if work.is_empty() {
        return Ok(Some(Stacked::AlreadyIn));
    }
    if !opts.squash {
        // An empty change nobody described says nothing in the target's history.
        let blank = format!("({old}..@-) & empty() & description(exact:\"\") ~ merges() ~ working_copies()");
        if commit_with(tools, w, &format!("heads({blank})")).is_some() {
            step(&["abandon", "-r", &blank], "jj abandon (empty changes)")?;
        }
    }
    let subjects: Vec<&str> = work.iter().map(|c| c.subject.as_str()).filter(|s| !s.is_empty()).collect();
    let full = read_with(tools, w, &["log", "--no-graph", "-r", "@-", "-T", "description"]);
    if opts.squash && work.len() > 1 {
        let msg = match opts.message {
            Some(m) => m.to_string(),
            None => {
                let first = subjects.first().copied().unwrap_or("");
                let bullets: Vec<String> = subjects.iter().map(|s| format!("- {s}")).collect();
                format!("{first}\n\n{}", bullets.join("\n"))
            }
        };
        let end = commit_with(tools, w, "@-");
        step(&["squash", "--from", &format!("{old}..@- ~ @-"), "--into", "@-", "-m", &msg], "jj squash")?;
        // The squash replays the older changes' diffs onto the newest, so a file one of them added and a
        // later one deleted comes back. What lands is the tree the stack ended in.
        if let Some(end) = end {
            step(&["restore", "--from", &end, "--into", "@-"], "jj restore (the stack's own tree)")?;
        }
    } else if let Some(m) = opts.message.filter(|m| opts.squash && !m.is_empty() && m.trim() != full.trim()) {
        step(&["describe", "-r", "@-", "-m", m], "jj describe")?;
    }
    if hooks.regenerate(w) && commit_with_snapshot(tools, w, "@ ~ empty()").is_some() {
        step(&["squash", "--from", "@", "--into", "@-", "-u"], "jj squash (regenerated files)")?;
    }
    let new = commit_with(tools, w, "@-").ok_or_else(|| "jj: no @- to land".to_string())?;
    if let Err(why) = hooks.check(w, old, &new) {
        return Ok(Some(Stacked::Refused(why)));
    }
    let repo = vcs::main_checkout(w).unwrap_or_else(|| w.to_path_buf());
    let moved = advance_with(tools, &repo, target, old, &new, &mut |l| hooks.note(l))
        .map_err(|why| format!("moving {target} to {}: {why}", &new[..new.len().min(8)]))?;
    Ok(moved.then_some(Stacked::Landed(new)))
}

/// Move `target` from `old` to `new`, a descendant of it, and carry the main checkout along when it
/// sat on the old tip: `default@` rebased onto `new`, and a git HEAD that named the
/// target (or nothing) reattached to it. A target the main checkout isn't
/// on moves alone. kit's `jjvcs.advance`.
///
/// `Ok(false)`: `target` is not at `old` any more, and nothing moved; whoever moved it keeps their
/// commits, and the caller starts over from the new tip. jj 0.48's `bookmark set` only warns when it moves a
/// bookmark sideways, which drops commits, so the move names both ends (`bookmark move --from old
/// --to new`, which takes in what git did to the branch first) and is read back afterwards: two jj
/// processes that start from one operation both succeed, and jj then holds the bookmark conflicted.
/// That is settled for the other writer.
///
/// A commit no ref names (git's merge-commit path) is given a temporary branch so jj can see it. The error
/// is jj's words.
pub fn advance_with(
    tools: &dyn Tools,
    repo: &Path,
    target: &str,
    old: &str,
    new: &str,
    note: &mut dyn FnMut(&str),
) -> Result<bool, String> {
    let git_out = |args: &[&str]| tools.git(repo, args).ok().filter(|o| o.success).map(|o| o.stdout.trim().to_string());
    let branch_ref = format!("refs/heads/{target}");
    let was_on = git_out(&["symbolic-ref", "-q", "HEAD"]).as_deref() == Some(branch_ref.as_str());
    let moved = advance_to(tools, repo, target, old, new, note);
    if was_on && !matches!(moved, Ok(true)) {
        // jj may have had HEAD off the target before it turned out that nothing moves.
        if let Some(at) = git_out(&["rev-parse", "-q", "--verify", &branch_ref]) {
            reattach(repo, &branch_ref, &at, true);
        }
    }
    moved
}

/// [`advance_with`], which puts HEAD back where this leaves it off a target that didn't move.
fn advance_to(
    tools: &dyn Tools,
    repo: &Path,
    target: &str,
    old: &str,
    new: &str,
    note: &mut dyn FnMut(&str),
) -> Result<bool, String> {
    let git_out = |args: &[&str]| {
        tools.git(repo, args).ok().filter(|o| o.success).map(|o| o.stdout.trim().to_string())
    };
    let is_in = |a: &str, b: &str| tools.git(repo, &["merge-base", "--is-ancestor", a, b]).is_ok_and(|o| o.success);
    if !is_in(old, new) {
        return Err(format!("it is not on top of {}, so commits would be lost", &old[..old.len().min(8)]));
    }
    let head = git_out(&["symbolic-ref", "-q", "HEAD"]).filter(|h| !h.is_empty());
    let branch_ref = format!("refs/heads/{target}");
    // A HEAD that names the target is on it, whatever jj last saw: a commit just made with git isn't in jj yet.
    let on_target = match &head {
        Some(h) => *h == branch_ref,
        None => commit_with(tools, repo, "default@-").as_deref() == Some(old),
    };
    let temp = commit_with(tools, repo, new).is_none().then(|| format!("refs/heads/devkit-landing-{}", std::process::id()));
    if let Some(t) = &temp {
        git_out(&["update-ref", t, new]);
        let _ = tools.jj(repo, &["status"]); // jj takes the commit in
    }
    let exact = format!("exact:{}", quote(target));
    // A plain git worktree that has the target checked out (an epic's) is moved by git, which brings its files
    // along and refuses to overwrite edits there; jj takes that in below. Moved by jj, the branch would leave the
    // files behind, and the next commit there would undo what landed.
    let holder = git_out(&["worktree", "list", "--porcelain"]).and_then(|l| git_holder(&l, &branch_ref));
    let set = if let Some(h) = &holder {
        if git_out(&["rev-parse", "-q", "--verify", &branch_ref]).as_deref() != Some(old) {
            if let Some(t) = &temp {
                git_out(&["update-ref", "-d", t]);
            }
            return Ok(false);
        }
        tools.git(h, &["merge", "--ff-only", "-q", new]).map(|mut o| {
            if !o.success {
                o.stderr = format!("{target} is checked out in {}, which couldn't be brought along: {}", h.display(), o.stderr.trim());
            }
            o
        })
    } else {
        tools.jj(repo, &["bookmark", "move", &exact, "--from", old, "--to", new])
    };
    if let Some(t) = &temp {
        git_out(&["update-ref", "-d", t]);
    }
    match set {
        Ok(o) if o.success => {}
        Ok(o) => return Err(if o.stderr.is_empty() { o.stdout } else { o.stderr }.trim().to_string()),
        Err(e) => return Err(e.to_string()),
    }
    if !settle(tools, repo, target, new)? {
        return Ok(false);
    }
    if on_target {
        // A failure here leaves the main checkout where it was; the land stands.
        match tools.jj(repo, &["rebase", "-r", "default@", "-o", new]) {
            Ok(o) if !o.success => {
                let words = if o.stderr.is_empty() { o.stdout } else { o.stderr };
                note(&format!("kit: updating the main checkout {}: {}", repo.display(), words.trim()));
            }
            Err(e) => note(&format!("kit: updating the main checkout {}: {e}", repo.display())),
            Ok(_) => {
                if commit_with(tools, repo, "conflicts() & default@").is_some() {
                    note(&format!(
                        "kit: the main checkout's uncommitted edits conflict with {target} now; they are kept as a \
                         conflict in {} (`jj resolve --list` there, or `jj undo`)",
                        repo.display()
                    ));
                }
            }
        }
        reattach(repo, &branch_ref, new, head.is_some());
        if head.is_some() {
            take_strays(tools, repo, target, old, new, note);
        }
    }
    Ok(true)
}

/// [`reattach`] where git can't compare and write at once: HEAD goes on `branch_ref`, and its reflog says
/// what it was then. A commit made since `now` was read is put on the branch after all.
fn reattach_old_git(repo: &Path, branch_ref: &str, now: &str, at: &str) {
    let git = |args: &[&str]| crate::git::run(repo, args).ok().filter(|o| o.success).map(|o| o.stdout.trim().to_string());
    if now != at && git(&["update-ref", branch_ref, now, at]).is_none() {
        return;
    }
    git(&["symbolic-ref", "-m", "kit: back on the branch", "HEAD", branch_ref]);
    let was = git(&["rev-parse", "-q", "--verify", "HEAD@{1}"]).unwrap_or_default();
    if was != now && git(&["merge-base", "--is-ancestor", now, &was]).is_some() {
        git(&["update-ref", branch_ref, &was, now]);
    }
}

/// Whether `target`, just moved to `new`, is there or past it. Two writers that start from one operation both
/// succeed, and jj then holds the bookmark conflicted: that is settled for the other one.
fn settle(tools: &dyn Tools, repo: &Path, target: &str, new: &str) -> Result<bool, String> {
    let is_in = |a: &str, b: &str| tools.git(repo, &["merge-base", "--is-ancestor", a, b]).is_ok_and(|o| o.success);
    let _ = tools.jj(repo, &["status"]); // merges a jj operation, and imports a git move, made meanwhile
    let at: Vec<String> = try_changes(tools, repo, &format!("bookmarks(exact:{})", quote(target)))?
        .into_iter()
        .map(|c| c.commit)
        .collect();
    let others: Vec<&String> = at.iter().filter(|c| !is_in(new, c)).collect();
    match (at.len(), others.as_slice()) {
        (1, []) => Ok(true),
        (1, _) => Ok(false),
        (_, [other]) => {
            let o = tools.jj(repo, &["bookmark", "set", "--allow-backwards", target, "-r", other]).map_err(|e| e.to_string())?;
            if !o.success {
                return Err(o.stderr.trim().to_string());
            }
            Ok(false)
        }
        _ => tip_with(tools, repo, target).map(|_| false),
    }
}

/// Commits made with git in the main checkout while jj had its HEAD off `target`, which went from `old` to
/// `new` meanwhile: whoever made them was on `target`, so they go on top of it, and the checkout with them.
/// Those that conflict there, or that amend what was landed on, stay beside it, and `note` says so.
fn take_strays(tools: &dyn Tools, repo: &Path, target: &str, old: &str, new: &str, note: &mut dyn FnMut(&str)) {
    let branch_ref = format!("refs/heads/{target}");
    let exact = format!("exact:{}", quote(target));
    let is_in = |a: &str, b: &str| tools.git(repo, &["merge-base", "--is-ancestor", a, b]).is_ok_and(|o| o.success);
    let jj = |args: &[&str]| tools.jj(repo, args).is_ok_and(|o| o.success);
    let (mut from, mut to) = (old.to_string(), new.to_string());
    for _ in 0..5 {
        let strays = stray_commits(repo, &from, &branch_ref);
        let Some((tip, _)) = strays.last().cloned() else { return };
        let _ = tools.jj(repo, &["status"]); // jj takes them in
        let made = changes_with(tools, repo, &format!("{from}..{tip}"));
        let movable = is_in(&from, &tip) && strays.iter().all(|(c, _)| is_in(c, &tip));
        let mut landed = None;
        let (first, last) = (made.first().map(|c| c.change.clone()), made.last().map(|c| c.change.clone()));
        if let (true, Some(first), Some(last)) = (movable, first, last) {
            for _ in 0..5 {
                if !jj(&["rebase", "-s", &first, "-o", &to]) {
                    break;
                }
                let Some(n) = commit_with(tools, repo, &last).filter(|n| is_in(&to, n)) else { break };
                if !changes_with(tools, repo, &format!("conflicts() & {to}..{n}")).is_empty() {
                    break;
                }
                // It says it succeeded when `target` wasn't at `to` and nothing moved.
                jj(&["bookmark", "move", &exact, "--from", &to, "--to", &n]);
                let there = settle(tools, repo, target, &n);
                match commit_with(tools, repo, &format!("bookmarks({exact})")) {
                    Some(at) if there == Ok(true) => {
                        landed = Some(at);
                        break;
                    }
                    Some(at) if at != to && is_in(&to, &at) => to = at, // a commit made on it meanwhile
                    _ => break,
                }
            }
        }
        // Moving `target` detached HEAD again, so another commit may have slipped in: round again for it.
        let Some(landed) = landed else {
            for (commit, subject) in strays {
                note(&format!(
                    "kit: \"{subject}\" ({}) was committed with git in {} while this landed, and couldn't be put on {target}: it is \
                     beside it (`jj log`), to rebase there",
                    &commit[..commit.len().min(8)],
                    repo.display(),
                ));
            }
            return;
        };
        if commit_with(tools, repo, "default@-").as_deref() != Some(landed.as_str()) {
            jj(&["rebase", "-r", "default@", "-o", &landed]);
        }
        reattach(repo, &branch_ref, &landed, true);
        (from, to) = (to, landed);
    }
}

/// Put the main checkout's git HEAD, which jj leaves detached at `at`, back on `branch_ref`. The two are
/// compared and written in one step: a commit someone makes with git in between is never let go of. When
/// `follow` (HEAD was on the branch before jj detached it), such a commit takes the branch along; else, and
/// for anything not on top of `at`, HEAD stays where it is.
pub(crate) fn reattach(repo: &Path, branch_ref: &str, at: &str, follow: bool) {
    let git = |args: &[&str]| crate::git::run(repo, args).ok().filter(|o| o.success).map(|o| o.stdout.trim().to_string());
    for _ in 0..5 {
        if git(&["symbolic-ref", "-q", "HEAD"]).is_some_and(|h| !h.is_empty()) {
            return;
        }
        let Some(now) = git(&["rev-parse", "HEAD"]) else { return };
        let mut steps = String::new();
        if now != at {
            if !follow || git(&["merge-base", "--is-ancestor", at, &now]).is_none() {
                return;
            }
            steps = format!("update {branch_ref} {now} {at}\n");
        }
        steps.push_str(&format!("symref-update HEAD {branch_ref} oid {now}\n"));
        match crate::git::run_input(repo, &["update-ref", "--no-deref", "--stdin"], steps.as_bytes()) {
            Ok(o) if o.success => return,
            // git before 2.46 has no symref-update.
            Ok(o) if o.stderr.contains("unknown command") => return reattach_old_git(repo, branch_ref, &now, at),
            _ => {}
        }
    }
}

/// Commits made with git in the main checkout since its HEAD was at `old` that `branch_ref` doesn't have, as
/// (commit, subject), oldest first: jj had HEAD off the branch while they were made.
fn stray_commits(repo: &Path, old: &str, branch_ref: &str) -> Vec<(String, String)> {
    let git = |args: &[&str]| crate::git::run(repo, args).ok().filter(|o| o.success).map(|o| o.stdout);
    let log = git(&["log", "-g", "-n", "50", "--format=%H%x09%gs%x09%s", "HEAD"]).unwrap_or_default();
    let mut found: Vec<(String, String)> = log
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .take_while(|(c, _)| *c != old)
        .filter_map(|(c, rest)| {
            let (how, subject) = rest.split_once('\t')?;
            (how.starts_with("commit") && git(&["merge-base", "--is-ancestor", c, branch_ref]).is_none())
                .then(|| (c.to_string(), subject.to_string()))
        })
        .collect();
    found.reverse();
    found
}

/// The linked worktree of `git worktree list --porcelain` that has `branch_ref` checked out and is plain git's
/// (a jj workspace is never on a branch); the first entry is the main checkout, which jj moves.
fn git_holder(listing: &str, branch_ref: &str) -> Option<PathBuf> {
    listing.split("\n\n").skip(1).find_map(|w| {
        let field = |k: &str| w.lines().find_map(|l| l.strip_prefix(k));
        let path = PathBuf::from(field("worktree ")?);
        (field("branch ")? == branch_ref && path.is_dir() && !path.join(".jj").is_dir()).then_some(path)
    })
}

// --- jj reads and writes ---------------------------------------------------------------

/// The template behind [`changes`]: change, commit, conflict, empty,
/// subject, then the conflicted paths, tab-separated (kit's).
pub const TEMPLATE: &str = r#"change_id ++ "\t" ++ commit_id ++ "\t" ++ if(conflict, "1", "0") ++ "\t" ++ if(empty, "1", "0") ++ "\t" ++ description.first_line() ++ "\t" ++ self.conflicted_files().map(|f| f.path()).join("\t") ++ "\n""#;

/// One change, as [`TEMPLATE`] prints it (kit's `jjvcs.changes` rows).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub change: String,
    pub commit: String,
    pub conflict: bool,
    pub empty: bool,
    pub subject: String,
    pub paths: Vec<String>,
}

/// [`TEMPLATE`]'s output → its changes (lines with fewer than five fields skipped).
pub fn parse_changes(out: &str) -> Vec<Change> {
    out.lines()
        .filter_map(|l| {
            let p: Vec<&str> = l.split('\t').collect();
            (p.len() >= 5).then(|| Change {
                change: p[0].to_string(),
                commit: p[1].to_string(),
                conflict: p[2] == "1",
                empty: p[3] == "1",
                subject: p[4].to_string(),
                paths: p[5..].iter().filter(|x| !x.is_empty()).map(|x| x.to_string()).collect(),
            })
        })
        .collect()
}

/// A read with no snapshot; empty on failure.
fn read_with(tools: &dyn Tools, path: &Path, args: &[&str]) -> String {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    tools.jj(path, &all).ok().filter(|o| o.success).map(|o| o.stdout).unwrap_or_default()
}

/// A read with no snapshot; Err (jj's words) on failure, for an answer that decides whether work is
/// landed, kept or removed.
fn try_read(tools: &dyn Tools, path: &Path, args: &[&str]) -> Result<String, String> {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    let o = tools.jj(path, &all).map_err(|e| format!("jj {}: {e}", args[0]))?;
    if o.success {
        Ok(o.stdout)
    } else {
        Err(format!("jj {}: {}", args[0], o.stderr.trim()))
    }
}

/// [`changes_with`], Err when jj can't say.
pub fn try_changes(tools: &dyn Tools, path: &Path, revset: &str) -> Result<Vec<Change>, String> {
    try_read(tools, path, &["log", "--no-graph", "--reversed", "-r", revset, "-T", TEMPLATE]).map(|o| parse_changes(&o))
}

/// `revset`'s changes, oldest first.
pub fn changes_with(tools: &dyn Tools, path: &Path, revset: &str) -> Vec<Change> {
    parse_changes(&read_with(tools, path, &["log", "--no-graph", "--reversed", "-r", revset, "-T", TEMPLATE]))
}

/// The workspace's changes not in `target`: `target..at ~ empty()`.
pub fn pending_with(tools: &dyn Tools, path: &Path, target: &str, at: &str) -> Vec<Change> {
    changes_with(tools, path, &format!("{}..{at} ~ empty()", quote(target)))
}

fn one_commit(out: &str) -> Option<String> {
    let ids: Vec<&str> = out.split_whitespace().collect();
    (ids.len() == 1).then(|| ids[0].to_string())
}

/// The one commit `revset` names, else None.
pub fn commit_with(tools: &dyn Tools, path: &Path, revset: &str) -> Option<String> {
    one_commit(&read_with(tools, path, &["log", "--no-graph", "-r", revset, "-T", "commit_id ++ \"\\n\""]))
}

/// [`commit_with`] after a snapshot (files written since the last jj command count).
pub fn commit_with_snapshot(tools: &dyn Tools, path: &Path, revset: &str) -> Option<String> {
    let o = tools.jj(path, &["log", "--no-graph", "-r", revset, "-T", "commit_id ++ \"\\n\""]).ok()?;
    o.success.then(|| one_commit(&o.stdout)).flatten()
}

fn changes(path: &Path, revset: &str) -> Vec<Change> {
    changes_with(&Native, path, revset)
}

fn pending(path: &Path, target: &str, at: &str) -> Vec<Change> {
    pending_with(&Native, path, target, at)
}

fn commit_of(path: &Path, revset: &str) -> Option<String> {
    commit_with(&Native, path, revset)
}

// --- kit's hooks -----------------------------------------------------------------------

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Whether a hook command runs `kit hook …`. kit's installer quotes kit's
/// path (`'/…/kit' hook stop`), so quotes are dropped before looking.
pub fn is_kit_hook(command: &str) -> bool {
    let bare: String = command.chars().filter(|c| *c != '\'' && *c != '"').collect();
    let words: Vec<&str> = bare.split_whitespace().collect();
    words.windows(2).any(|w| (w[0] == "kit" || w[0].ends_with("/kit")) && w[1] == "hook")
}

/// Whether `settings` (a `~/.claude/settings.json`) has a hook command that
/// runs `kit hook`.
pub fn settings_have_kit_hooks(settings: &Value) -> bool {
    let Some(events) = settings.get("hooks").and_then(Value::as_object) else { return false };
    events.values().filter_map(Value::as_array).flatten().any(|m| {
        m.get("hooks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|h| h.get("command").and_then(Value::as_str))
            .any(is_kit_hook)
    })
}

/// What kit's install record (`~/.config/devkit/installed.json`) says: its
/// `profiles` include "generic" or "ops" (ops installs generic too), the
/// profiles that wire kit's Claude hooks.
pub fn profiles_have_kit_hooks(installed: &Value) -> bool {
    installed
        .get("profiles")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|p| p == "generic" || p == "ops")
}

/// Whether kit's Claude hooks (kit/install.sh) are installed for `home`:
/// kit's install record decides when it exists ([`profiles_have_kit_hooks`]);
/// only without one (or one that isn't JSON) are `~/.claude/settings.json`'s
/// hook commands searched for `kit hook`.
pub fn kit_hooks_installed(home: &Path) -> bool {
    let record = std::fs::read_to_string(home.join(".config/devkit/installed.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    if let Some(r) = record {
        return profiles_have_kit_hooks(&r);
    }
    std::fs::read_to_string(home.join(".claude/settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .is_some_and(|v| settings_have_kit_hooks(&v))
}

/// kit list's row for a workspace: (target, ahead, conflicted).
pub fn kit_list_row(listing: &Value, root: &Path) -> Option<(String, u64, bool)> {
    let want = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    listing.get("worktrees")?.as_array()?.iter().find_map(|row| {
        let p = PathBuf::from(row.get("path")?.as_str()?);
        if std::fs::canonicalize(&p).unwrap_or(p) != want {
            return None;
        }
        let target = row.get("target")?.as_str()?.to_string();
        let ahead = row.get("ahead").and_then(Value::as_u64).unwrap_or(0);
        let conflicted = row.get("state").and_then(Value::as_str) == Some("would_conflict")
            || row.pointer("/dirty/conflicted").and_then(Value::as_bool).unwrap_or(false);
        Some((target, ahead, conflicted))
    })
}

/// What kit's hooks made of the workspace: waits out a land in progress
/// (kit's lock), then reads `kit list --json` (else the same facts from jj).
/// Landed when nothing is pending and the target's tip is the workspace's
/// `@-`, committed within [`RECENT_LAND`]; Nothing when it's older (the
/// turn changed nothing); Pending or Conflict while work isn't in it.
pub fn hooks_report(ws: &Workspace) -> Result<LandReport, CoreError> {
    drop(acquire(&ws.root, LOCK_WAIT)?);
    let (file_target, pinned) = target_of(&ws.root);
    let mut from_kit = None;
    if let Some(kit) = crate::toolpath::resolve("kit") {
        if let Ok((Some(0), out, _)) = run_code(&kit, &ws.root, &["list".into(), "--json".into()], KIT_TIMEOUT) {
            from_kit = serde_json::from_str::<Value>(&out).ok().and_then(|v| kit_list_row(&v, &ws.root));
        }
    }
    let target = from_kit.as_ref().map(|r| r.0.clone()).unwrap_or(file_target);
    let report = |o| LandReport::new(ws, &target, Via::KitHooks, o);
    if pinned && !bookmark_exists(&ws.repo, &target) {
        let mut r = report(Outcome::MissingBookmark);
        r.detail = Some(missing_message(ws, &target));
        return Ok(r);
    }
    let t = quote(&target);
    let conflicts: Vec<ConflictChange> = changes(&ws.root, &format!("(conflicts() & ({t}..@)) ~ empty()"))
        .into_iter()
        .map(|c| ConflictChange { change: c.change, subject: c.subject, paths: c.paths })
        .collect();
    let (ahead, conflicted) = match &from_kit {
        Some((_, a, c)) => (*a as usize, *c || !conflicts.is_empty()),
        None => (pending(&ws.root, &target, "@").len(), !conflicts.is_empty()),
    };
    if conflicted {
        let mut r = report(Outcome::Conflict);
        r.changes = conflicts;
        return Ok(r);
    }
    if ahead > 0 {
        return Ok(report(Outcome::Pending));
    }
    let tip = commit_of(&ws.root, &format!("bookmarks(exact:{t})"));
    let parent = changes(&ws.root, "@-").into_iter().next().map(|c| c.commit);
    let recent = tip.as_deref().and_then(|c| committed_at(&ws.root, c)).is_some_and(|at| {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        now.saturating_sub(at) <= RECENT_LAND.as_secs()
    });
    if tip.is_some() && tip == parent && recent {
        let mut r = report(Outcome::Landed);
        r.commit = tip;
        return Ok(r);
    }
    Ok(report(Outcome::Nothing))
}

/// A commit's committer time (unix seconds).
fn committed_at(path: &Path, commit: &str) -> Option<u64> {
    let o = crate::git::run(path, &["log", "-1", "--format=%ct", commit]).ok()?;
    o.stdout.trim().parse().ok()
}

#[cfg(test)]
mod tests {
    // land's tests: the pure parts everywhere, the landing itself against real
    // temporary jj repos (skipped where jj isn't installed, as vcs's are).

    use super::*;
    use crate::vcs::fixture::{colocated, jj_in};
    use std::process::{Command, Stdio};

    fn git_in(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn jj_read(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("jj")
            .current_dir(dir)
            .args(["--ignore-working-copy", "--no-pager", "--color=never"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// The commit a revset names.
    fn id(dir: &Path, rev: &str) -> String {
        jj_read(dir, &["log", "--no-graph", "-r", rev, "-T", "commit_id"])
    }

    fn desc(dir: &Path, rev: &str) -> String {
        jj_read(dir, &["log", "--no-graph", "-r", rev, "-T", "description"])
    }

    /// How many non-empty changes `from..to` holds.
    fn count(dir: &Path, from: &str, to: &str) -> usize {
        jj_read(dir, &["log", "--no-graph", "-r", &format!("{from}..{to} ~ empty()"), "-T", r#"change_id ++ "\n""#])
            .lines()
            .filter(|l| !l.trim().is_empty())
            .count()
    }

    /// A colocated repo with `main` on its first change and the workspace dirs
    /// excluded, as kit adopts one. None (skip) without jj.
    fn repo(name: &str) -> Option<PathBuf> {
        let d = colocated(name)?;
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        crate::jj::ensure_excludes(&d).unwrap();
        Some(d)
    }

    /// A jj workspace `.worktrees/<name>` on `main`.
    fn workspace(repo: &Path, name: &str) -> Workspace {
        let dir = repo.join(".worktrees").join(name);
        std::fs::create_dir_all(repo.join(".worktrees")).unwrap();
        jj_in(repo, &["workspace", "add", "--colocate", "-r", "main", "--name", name, &dir.to_string_lossy()]);
        workspace_of(&dir).expect("a workspace")
    }

    /// A described change in `dir` writing `file`.
    fn change(dir: &Path, file: &str, text: &str, msg: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        jj_in(dir, &["commit", "-m", msg]);
    }

    fn file_text(ws: &Workspace) -> Option<String> {
        std::fs::read_to_string(target_file(&ws.root)?).ok()
    }

    // --- pure ------------------------------------------------------------------------------

    #[test]
    fn target_files_count_their_first_line_stripped() {
        assert_eq!(parse_target("feat\n").as_deref(), Some("feat"));
        assert_eq!(parse_target("  feat/x  \nignored\n").as_deref(), Some("feat/x"));
        assert_eq!(parse_target("feat"), Some("feat".into()));
        assert_eq!(parse_target(""), None);
        assert_eq!(parse_target("   \nmain\n"), None);
    }

    #[test]
    fn the_squash_setting_defaults_off() {
        assert!(!manifest_squash(""));
        assert!(!manifest_squash("main = \"dev\"\n"));
        assert!(manifest_squash("squash = true\n"));
        assert!(!manifest_squash("squash = false\n"));
        assert!(manifest_squash("squash=true # one change\n"));
        // Only the top level counts.
        assert!(!manifest_squash("[jira]\nsquash = true\n"));
    }

    #[test]
    fn kit_merge_args_keep_the_workspace_and_name_the_target() {
        assert_eq!(kit_merge_args("fix-parser", "feat/x"), vec!["merge", "--keep", "--onto", "feat/x", "fix-parser"]);
    }

    #[test]
    fn kit_exit_codes_map_to_outcomes() {
        let ok = kit_outcome(Some(0), "merged w into main @ 1a2b3c4d\nkept /r/.worktrees/w (--keep)\n", "").unwrap();
        assert_eq!((ok.0, ok.1.as_deref()), (Outcome::Landed, Some("1a2b3c4d")));
        assert_eq!(kit_outcome(Some(0), "kit merge: nothing to merge from w\n", "").unwrap().0, Outcome::Nothing);
        assert_eq!(kit_outcome(Some(0), "kit merge: w's changes are already in main\n", "").unwrap().0, Outcome::Nothing);
        let conflict = "kit merge: rebasing w onto feat left conflicts, recorded in these changes in /r/.worktrees/w:\n  \
                        kxryzmorabcd fix: the parser: a.txt, src/b c.rs\n  \
                        lmnopqrstuvw (no description): x.txt\nFix each, oldest first: …\n";
        let (o, _, changes) = kit_outcome(Some(1), "", conflict).unwrap();
        assert_eq!(o, Outcome::Conflict);
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].change, "kxryzmorabcd");
        assert_eq!(changes[0].subject, "fix: the parser");
        assert_eq!(changes[0].paths, vec!["a.txt", "src/b c.rs"]);
        assert_eq!(changes[1].paths, vec!["x.txt"]);
        let busy = "kit merge: another kit merge has been landing w for over 60s; rerun when it is done\n";
        assert_eq!(kit_outcome(Some(1), "", busy).unwrap().0, Outcome::Busy);
        assert!(kit_outcome(Some(1), "", "kit merge: jj squash: boom\n").unwrap_err().contains("boom"));
        let missing = "kit merge: w's land target nope is not a local bookmark in r (kit never creates one)\n";
        assert_eq!(kit_outcome(Some(2), "", missing).unwrap().0, Outcome::MissingBookmark);
        assert_eq!(kit_outcome(Some(2), "", "kit merge: w has no worktree\n").unwrap().0, Outcome::Nothing);
        assert!(kit_outcome(Some(2), "", "kit merge: --onto 'a b' is not a bookmark name\n").is_err());
        assert!(kit_outcome(None, "", "").is_err());
        assert!(kit_outcome(Some(3), "", "x").is_err());
    }

    #[test]
    fn kit_hooks_are_found_quoted_or_not() {
        assert!(is_kit_hook("'/opt/homebrew/bin/python3' '/Users/h/code/term.hut/kit/bin/kit' hook stop"));
        assert!(is_kit_hook("kit hook stop"));
        assert!(is_kit_hook("\"/x/kit\" hook guard"));
        assert!(!is_kit_hook("curl … /claude-code/stop"));
        assert!(!is_kit_hook("toolkit hooks"));
        let with = serde_json::json!({ "hooks": { "Stop": [
            { "hooks": [{ "type": "command", "command": "curl x" }] },
            { "hooks": [{ "type": "command", "command": "'/p/python3' '/k/bin/kit' hook stop" }] },
        ] } });
        assert!(settings_have_kit_hooks(&with));
        let without = serde_json::json!({ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "curl x" }] }] } });
        assert!(!settings_have_kit_hooks(&without));
        assert!(!settings_have_kit_hooks(&serde_json::json!({})));
    }

    #[test]
    fn kit_hooks_are_known_from_the_install_record_else_from_settings() {
        let home = crate::vcs::fixture::scratch("kit-hooks-home");
        let write = |rel: &str, text: &str| {
            let f = home.join(rel);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, text).unwrap();
        };
        let hooked = r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"'/p/python3' '/k/bin/kit' hook stop"}]}]}}"#;
        let plain = r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl x"}]}]}}"#;
        // Nothing installed at all.
        assert!(!kit_hooks_installed(&home));
        // No install record: settings.json decides.
        write(".claude/settings.json", plain);
        assert!(!kit_hooks_installed(&home));
        write(".claude/settings.json", hooked);
        assert!(kit_hooks_installed(&home));
        // An install record decides whatever settings.json says.
        write(".config/devkit/installed.json", r#"{"profiles":["python"]}"#);
        assert!(!kit_hooks_installed(&home), "a record without generic/ops: no hooks");
        write(".claude/settings.json", plain);
        write(".config/devkit/installed.json", r#"{"profiles":["generic"]}"#);
        assert!(kit_hooks_installed(&home));
        write(".config/devkit/installed.json", r#"{"profiles":["ops"],"items":{}}"#);
        assert!(kit_hooks_installed(&home), "ops implies generic");
        write(".config/devkit/installed.json", r#"{"items":{}}"#);
        assert!(!kit_hooks_installed(&home));
        // A record that isn't JSON counts as missing: back to settings.json.
        write(".config/devkit/installed.json", "not json");
        write(".claude/settings.json", hooked);
        assert!(kit_hooks_installed(&home));
        assert!(profiles_have_kit_hooks(&serde_json::json!({ "profiles": ["python", "ops"] })));
        assert!(!profiles_have_kit_hooks(&serde_json::json!({ "profiles": "generic" })));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn kit_list_rows_are_found_by_path() {
        let d = crate::vcs::fixture::scratch("kit-list");
        let listing = serde_json::json!({ "worktrees": [
            { "path": "/elsewhere", "target": "main", "ahead": 3, "state": "ahead", "dirty": { "conflicted": false } },
            { "path": d.to_string_lossy(), "target": "feat", "ahead": 0, "state": "empty", "dirty": { "conflicted": false } },
        ] });
        assert_eq!(kit_list_row(&listing, &d), Some(("feat".into(), 0, false)));
        let conflicted = serde_json::json!({ "worktrees": [
            { "path": d.to_string_lossy(), "target": "main", "ahead": 1, "state": "would_conflict", "dirty": {} },
        ] });
        assert_eq!(kit_list_row(&conflicted, &d), Some(("main".into(), 1, true)));
        assert_eq!(kit_list_row(&serde_json::json!({}), &d), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_a_dir_in_worktrees_counts() {
        assert!(in_worktrees_dir(Path::new("/r/.worktrees/w")));
        assert!(!in_worktrees_dir(Path::new("/r/.claude/worktrees/w")));
        assert!(!in_worktrees_dir(Path::new("/r")));
    }

    // --- real repos ------------------------------------------------------------------------

    #[test]
    fn the_target_file_is_written_and_read_and_defaults_to_the_integration_branch() {
        let Some(r) = repo("land-file") else { return };
        let ws = workspace(&r, "w");
        assert_eq!(ws.name, "w");
        assert!(workspace_of(&r).is_none(), "the main checkout isn't a landing workspace");
        // The file lives in the workspace's own git dir.
        let f = target_file(&ws.root).unwrap();
        assert!(f.ends_with("worktrees/w/devkit/land-target"), "{}", f.display());
        assert_eq!(target_of(&ws.root), ("main".to_string(), false));
        jj_in(&r, &["bookmark", "create", "feat", "-r", "main"]);
        let got = set_target(&ws.root, "feat").unwrap();
        assert_eq!((got.target.as_str(), got.pinned, got.missing), ("feat", true, false));
        assert_eq!(got.bookmarks, vec!["feat", "main"]);
        assert_eq!(got.integration, "main");
        assert_eq!(file_text(&ws).as_deref(), Some("feat\n"));
        // kit's own file, hand-written: whitespace and later lines don't count.
        std::fs::write(&f, "  main \nfeat\n").unwrap();
        assert_eq!(target_of(&ws.root), ("main".to_string(), true));
        // A bookmark that doesn't exist is refused and nothing is written.
        assert!(set_target(&ws.root, "nope").is_err());
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "  main \nfeat\n");
        // A missing target reads as missing.
        std::fs::write(&f, "gone\n").unwrap();
        assert!(info(&ws.root).unwrap().missing);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn landing_onto_main_squashes_moves_main_and_carries_the_main_checkout() {
        let Some(r) = repo("land-main") else { return };
        // The main checkout is on main, as kit keeps it.
        git_in(&r, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        let ws = workspace(&r, "w");
        let old = id(&r, "main");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        change(&ws.root, "c.txt", "c\n", "feat: c");
        std::fs::write(ws.root.join("d.txt"), "d\n").unwrap(); // uncommitted, lands too
        let rep = land_native(&ws, "main", Some(true)).unwrap();
        assert_eq!(rep.outcome, Outcome::Landed, "{rep:?}");
        assert_eq!(rep.via, Via::Native);
        let new = id(&r, "main");
        assert_eq!(rep.commit.as_deref(), Some(new.as_str()));
        assert_ne!(new, old);
        // One squashed change, its first subject first.
        assert_eq!(id(&r, "main-"), old);
        let d = desc(&r, "main");
        assert!(d.starts_with("feat: b\n\n- feat: b\n- feat: c\n- w: uncommitted work"), "{d}");
        // The workspace sits on an empty change on top; the file names main.
        assert_eq!(id(&ws.root, "@-"), new);
        assert_eq!(file_text(&ws).as_deref(), Some("main\n"));
        // The main checkout followed, and HEAD is main again.
        assert_eq!(id(&r, "default@-"), new);
        assert!(r.join("b.txt").is_file());
        assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        // Again: nothing to merge.
        assert_eq!(land_native(&ws, "main", Some(true)).unwrap().outcome, Outcome::Nothing);
        assert!(ws.root.is_dir(), "the workspace stays");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn head_goes_back_on_the_branch_with_an_older_git_too() {
        let Some(r) = repo("old-git") else { return };
        let at = git_in(&r, &["rev-parse", "main"]);
        let commit = |name: &str| {
            std::fs::write(r.join(name), name).unwrap();
            git_in(&r, &["add", name]);
            git_in(&r, &["commit", "-q", "-m", name]);
            git_in(&r, &["rev-parse", "HEAD"])
        };
        git_in(&r, &["checkout", "-q", "--detach", "main"]);
        reattach_old_git(&r, "refs/heads/main", &at, &at);
        assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        // One made on the detached HEAD before it was read, and one after.
        git_in(&r, &["checkout", "-q", "--detach", "main"]);
        let one = commit("one");
        reattach_old_git(&r, "refs/heads/main", &one, &at);
        assert_eq!(git_in(&r, &["rev-parse", "main"]), one);
        git_in(&r, &["checkout", "-q", "--detach", "main"]);
        let two = commit("two");
        reattach_old_git(&r, "refs/heads/main", &one, &one);
        assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(git_in(&r, &["rev-parse", "main"]), two);
        let _ = std::fs::remove_dir_all(&r);
    }

    /// [`Native`], with a person who commits `text` to `file` with git in the main checkout just before jj
    /// carries it along: jj has HEAD off main then.
    struct Interloper {
        repo: PathBuf,
        text: &'static str,
        done: std::cell::Cell<bool>,
    }

    impl Tools for Interloper {
        fn jj(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
            if args.starts_with(&["rebase", "-r", "default@"]) && !self.done.replace(true) {
                assert!(!git_in(&self.repo, &["rev-parse", "HEAD"]).is_empty());
                std::fs::write(self.repo.join("late.txt"), self.text).unwrap();
                git_in(&self.repo, &["add", "late.txt"]);
                git_in(&self.repo, &["commit", "-q", "-m", "late"]);
            }
            Native.jj(dir, args)
        }
        fn git(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
            Native.git(dir, args)
        }
    }

    #[test]
    fn a_git_commit_made_while_the_main_checkout_moves_goes_on_main_or_is_named() {
        for (landed, on_main) in [("b.txt", true), ("late.txt", false)] {
            let Some(r) = repo(if on_main { "late-fits" } else { "late-conflicts" }) else { return };
            git_in(&r, &["symbolic-ref", "HEAD", "refs/heads/main"]);
            let ws = workspace(&r, "w");
            let old = id(&r, "main");
            change(&ws.root, landed, "landed\n", "feat: b");
            let new = id(&ws.root, "heads(@ ~ empty() | @-)");
            let mut notes = Vec::new();
            let tools = Interloper { repo: r.clone(), text: "late\n", done: Default::default() };
            assert_eq!(advance_with(&tools, &r, "main", &old, &new, &mut |l| notes.push(l.to_string())), Ok(true));
            assert!(tools.done.get());
            jj_in(&r, &["status"]);
            assert!(count(&r, &new, "main") == usize::from(on_main), "{notes:?}");
            assert_eq!(id(&r, "description(exact:\"late\\n\")").len(), 40, "never gone");
            if on_main {
                assert_eq!(desc(&r, "main").trim(), "late");
                assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/main");
                assert!(notes.is_empty(), "{notes:?}");
            } else {
                assert_eq!(id(&r, "main"), new);
                assert!(notes.iter().any(|n| n.contains("\"late\"") && n.contains("beside it")), "{notes:?}");
            }
            let _ = std::fs::remove_dir_all(&r);
        }
    }

    #[test]
    fn landing_onto_a_feature_bookmark_leaves_main_and_the_main_checkout_alone() {
        let Some(r) = repo("land-feat") else { return };
        git_in(&r, &["symbolic-ref", "HEAD", "refs/heads/main"]);
        // feat starts where main is: the main checkout's HEAD names main, not feat.
        jj_in(&r, &["bookmark", "create", "feat", "-r", "main"]);
        let ws = workspace(&r, "w");
        let main = id(&r, "main");
        let default = id(&r, "default@");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        let rep = land_native(&ws, "feat", None).unwrap();
        assert_eq!(rep.outcome, Outcome::Landed, "{rep:?}");
        assert_eq!(id(&r, "feat"), id(&ws.root, "@-"));
        assert_eq!(desc(&r, "feat"), "feat: b");
        assert_eq!(id(&r, "main"), main);
        assert_eq!(id(&r, "default@"), default, "the main checkout didn't move");
        assert!(!r.join("b.txt").exists());
        assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(file_text(&ws).as_deref(), Some("feat\n"));
        // land() with no target reads the file.
        change(&ws.root, "c.txt", "c\n", "feat: c");
        let rep = land(&ws.root, None);
        // Through kit when it's installed here, else natively: feat either way.
        let rep = rep.unwrap();
        assert_eq!((rep.outcome, rep.target.as_str()), (Outcome::Landed, "feat"), "{rep:?}");
        assert_eq!(id(&r, "main"), main);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn the_main_checkout_moves_only_when_it_sat_on_the_target_and_head_allows() {
        let Some(r) = repo("land-head") else { return };
        // HEAD names another branch at the same commit: main moves alone.
        jj_in(&r, &["bookmark", "create", "other", "-r", "main"]);
        git_in(&r, &["symbolic-ref", "HEAD", "refs/heads/other"]);
        let ws = workspace(&r, "w");
        let default = id(&r, "default@");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        assert_eq!(land_native(&ws, "main", Some(true)).unwrap().outcome, Outcome::Landed);
        assert_eq!(id(&r, "default@"), default);
        assert_eq!(git_in(&r, &["symbolic-ref", "HEAD"]), "refs/heads/other");
        // A detached HEAD (no branch; jj's own) with default@- on main: carried
        // along and reattached to main.
        let r2 = repo("land-head-2").unwrap();
        let ws2 = workspace(&r2, "w");
        assert!(Command::new("git").current_dir(&r2).args(["symbolic-ref", "-q", "HEAD"]).status().unwrap().code() != Some(0));
        change(&ws2.root, "b.txt", "b\n", "feat: b");
        assert_eq!(land_native(&ws2, "main", Some(true)).unwrap().outcome, Outcome::Landed);
        assert_eq!(id(&r2, "default@-"), id(&r2, "main"));
        assert_eq!(git_in(&r2, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        let _ = std::fs::remove_dir_all(&r);
        let _ = std::fs::remove_dir_all(&r2);
    }

    #[test]
    fn every_change_is_kept_unless_the_repo_squashes() {
        let Some(r) = repo("land-nosquash") else { return };
        let ws = workspace(&r, "w");
        let old = id(&r, "main");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        jj_in(&ws.root, &["new"]); // an empty change left in the middle doesn't land
        change(&ws.root, "c.txt", "c\n", "feat: c");
        // None: the repo's setting.
        assert_eq!(land_native(&ws, "main", None).unwrap().outcome, Outcome::Landed);
        assert_eq!(count(&r, &old, "main"), 2);
        assert_eq!(desc(&r, "main"), "feat: c");
        assert_eq!(desc(&r, "main-"), "feat: b");
        // The same stack with squash on is one change.
        let Some(r2) = repo("land-squash") else { return };
        std::fs::write(r2.join(".devkit.toml"), "squash = true\n").unwrap();
        let ws2 = workspace(&r2, "w");
        let old2 = id(&r2, "main");
        change(&ws2.root, "b.txt", "b\n", "feat: b");
        change(&ws2.root, "c.txt", "c\n", "feat: c");
        assert_eq!(land_native(&ws2, "main", None).unwrap().outcome, Outcome::Landed);
        assert_eq!(count(&r2, &old2, "main"), 1);
        let _ = std::fs::remove_dir_all(&r);
        let _ = std::fs::remove_dir_all(&r2);
    }

    #[test]
    fn a_conflict_is_reported_and_the_bookmark_stays() {
        let Some(r) = repo("land-conflict") else { return };
        let ws = workspace(&r, "w");
        // main moves on, editing a.txt…
        jj_in(&r, &["new", "main", "-m", "main: a"]);
        std::fs::write(r.join("a.txt"), "main's a\n").unwrap();
        jj_in(&r, &["bookmark", "set", "main", "-r", "@"]);
        jj_in(&r, &["new"]);
        let main = id(&r, "main");
        // …and the workspace edits it too.
        change(&ws.root, "a.txt", "workspace's a\n", "ws: a");
        let rep = land_native(&ws, "main", Some(true)).unwrap();
        assert_eq!(rep.outcome, Outcome::Conflict, "{rep:?}");
        assert_eq!(rep.changes.len(), 1);
        assert_eq!(rep.changes[0].subject, "ws: a");
        assert_eq!(rep.changes[0].paths, vec!["a.txt"]);
        assert_eq!(id(&r, "main"), main, "main didn't move");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn a_missing_bookmark_is_refused_and_nothing_changes() {
        let Some(r) = repo("land-missing") else { return };
        let ws = workspace(&r, "w");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        let before = (id(&ws.root, "@"), id(&r, "main"), jj_read(&r, &["bookmark", "list"]));
        let rep = land_native(&ws, "nope", Some(true)).unwrap();
        assert_eq!(rep.outcome, Outcome::MissingBookmark);
        assert!(rep.detail.unwrap().contains("nope is not a local bookmark"));
        assert_eq!((id(&ws.root, "@"), id(&r, "main"), jj_read(&r, &["bookmark", "list"])), before);
        assert_eq!(file_text(&ws), None, "no target file written");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn two_concurrent_lands_land_once() {
        let Some(r) = repo("land-race") else { return };
        let ws = workspace(&r, "w");
        let old = id(&r, "main");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        change(&ws.root, "c.txt", "c\n", "feat: c");
        let (a, b) = (ws.clone(), ws.clone());
        let ta = std::thread::spawn(move || land_native(&a, "main", Some(true)).unwrap().outcome);
        let tb = std::thread::spawn(move || land_native(&b, "main", Some(true)).unwrap().outcome);
        let mut got = vec![ta.join().unwrap(), tb.join().unwrap()];
        got.sort_by_key(|o| format!("{o:?}"));
        assert_eq!(got, vec![Outcome::Landed, Outcome::Nothing]);
        assert_eq!(count(&r, &old, "main"), 1, "squashed once, not twice");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn different_workspaces_landing_at_once_all_land() {
        let Some(r) = repo("land-many") else { return };
        let old = id(&r, "main");
        let all: Vec<Workspace> = (0..4).map(|i| workspace(&r, &format!("w{i}"))).collect();
        for w in &all {
            change(&w.root, &format!("{}.txt", w.name), "x\n", &format!("add {}", w.name));
        }
        let ts: Vec<_> = all
            .iter()
            .cloned()
            .map(|w| std::thread::spawn(move || land_native(&w, "main", Some(true)).unwrap().outcome))
            .collect();
        for t in ts {
            assert_eq!(t.join().unwrap(), Outcome::Landed);
        }
        assert_eq!(count(&r, &old, "main"), 4);
        for w in &all {
            git_in(&r, &["cat-file", "-e", &format!("refs/heads/main:{}.txt", w.name)]);
        }
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn a_target_that_moved_is_never_moved_sideways() {
        let Some(r) = repo("land-moved") else { return };
        let old = id(&r, "main");
        let (a, b) = (workspace(&r, "a"), workspace(&r, "b"));
        change(&a.root, "a.txt", "a\n", "a");
        change(&b.root, "b.txt", "b\n", "b");
        let (na, nb) = (id(&a.root, "@-"), id(&b.root, "@-"));
        let go = |old: &str, new: &str| advance_with(&Native, &r, "main", old, new, &mut |_| {});
        assert_eq!(go(&old, &na), Ok(true));
        assert_eq!(go(&old, &nb), Ok(false), "main left `old`");
        assert_eq!(id(&r, "main"), na);
        assert!(go(&na, &nb).unwrap_err().contains("commits would be lost"));
        assert_eq!(id(&r, "main"), na);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn a_target_jj_cannot_name_is_an_error_not_nothing_to_land() {
        let Some(r) = repo("land-tip") else { return };
        let ws = workspace(&r, "w");
        change(&ws.root, "b.txt", "b\n", "feat: b");
        assert_eq!(tip_with(&Native, &ws.root, "main").as_deref(), Ok(id(&r, "main").as_str()));
        assert!(tip_with(&Native, &ws.root, "nope").unwrap_err().contains("not a local bookmark"));
        assert!(land_stack(&Native, &ws.root, "w", "nope", &StackOptions::default(), &mut NoHooks).is_err());
        assert!(try_changes(&Native, &ws.root, "nope..@").is_err());
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn only_other_workspaces_bookmarked_changes_hold_a_stack() {
        let Some(r) = repo("land-held") else { return };
        let (a, b) = (workspace(&r, "a"), workspace(&r, "b"));
        change(&a.root, "a.txt", "a\n", "a");
        jj_in(&a.root, &["bookmark", "create", "review", "-r", "@-"]);
        assert_eq!(held(&Native, &a.root, "a", "main"), Ok(None), "its own");
        jj_in(&b.root, &["new", "review"]);
        change(&b.root, "b.txt", "b\n", "b");
        jj_in(&b.root, &["describe", "-r", "review", "-m", "reworded in b"]);
        let why = held(&Native, &b.root, "b", "main").unwrap().expect("a's");
        assert!(why.contains("(review)") && why.contains("jj rebase -s"), "{why}");
        jj_in(&b.root, &["bookmark", "delete", "review"]);
        assert_eq!(held(&Native, &b.root, "b", "main"), Ok(None), "no bookmark, not parked");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn a_change_of_unknown_origin_is_never_advised_away() {
        let Some(r) = repo("land-origin") else { return };
        let (a, b) = (workspace(&r, "a"), workspace(&r, "b"));
        change(&a.root, "a.txt", "a\n", "a");
        jj_in(&a.root, &["bookmark", "create", "mine", "-r", "@-"]);
        let unsure = |when: &str| {
            let why = held(&Native, &a.root, "a", "main").unwrap().expect(when);
            assert!(why.contains("(mine)") && why.contains("`kit merge --parked a`"), "{when}: {why}");
            assert!(!why.contains("another workspace") && !why.contains("jj new") && !why.contains("jj rebase"), "{when}: {why}");
        };
        // The commit and the snapshot before it, not the operations the other checkouts are at.
        jj_in(&a.root, &["op", "abandon", "@---..@-"]);
        unsure("its origin dropped");
        // Whoever rewords it since didn't make it.
        jj_in(&b.root, &["describe", "-r", "mine", "-m", "reworded in b"]);
        jj_in(&a.root, &["workspace", "update-stale"]);
        unsure("reworded elsewhere since");
        change(&a.root, "a2.txt", "a\n", "a2");
        unsure("with more on top");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn the_repo_lock_names_its_holder_and_goes_with_it() {
        let Some(r) = repo("land-repo-lock") else { return };
        let ws = workspace(&r, "w");
        let one = lock_repo(&r, "one", Duration::ZERO, &mut |_| {}).unwrap().expect("free");
        let mut told = Vec::new();
        // From a workspace: the same lock.
        let busy = lock_repo(&ws.root, "two", Duration::from_millis(300), &mut |w| told.push(w.to_string())).unwrap();
        let holder = format!("one, pid {}", std::process::id());
        assert_eq!(busy.err().as_deref(), Some(holder.as_str()));
        assert_eq!(told, [holder]);
        drop(one);
        assert!(lock_repo(&ws.root, "two", Duration::ZERO, &mut |_| {}).unwrap().is_ok());
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn the_lock_is_exclusive_between_descriptors() {
        let Some(r) = repo("land-lock") else { return };
        let ws = workspace(&r, "w");
        let held = acquire(&ws.root, Duration::ZERO).unwrap().expect("free");
        assert!(acquire(&ws.root, Duration::from_millis(300)).unwrap().is_none(), "held elsewhere");
        drop(held);
        assert!(acquire(&ws.root, Duration::ZERO).unwrap().is_some());
        assert!(git_dir(&ws.root).unwrap().join("devkit/land.lock").is_file());
        let _ = std::fs::remove_dir_all(&r);
    }

    /// kit's own `kit merge --onto` (the kit binary, hut-kit, from this workspace's target dir)
    /// and the native land, on two identical repos: the same tree on the same bookmark, the same
    /// description and the same target file.
    #[test]
    fn kit_and_the_native_land_agree() {
        let target = std::env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
        let Some(kit) = ["debug", "release", "kit"].iter().map(|p| target.join(p).join("kit")).find(|k| k.is_file()) else {
            eprintln!("no kit binary (cargo build -p hut-kit); skipped");
            return;
        };
        let kit = std::fs::canonicalize(kit).unwrap();
        let build = |name: &str| -> Option<(PathBuf, Workspace)> {
            let r = repo(name)?;
            jj_in(&r, &["bookmark", "create", "feat", "-r", "main"]);
            let ws = workspace(&r, "w");
            change(&ws.root, "b.txt", "b\n", "feat: b");
            change(&ws.root, "c.txt", "c\n", "feat: c");
            Some((r, ws))
        };
        let Some((rk, wk)) = build("land-kit") else { return };
        let (rn, wn) = build("land-native").unwrap();
        let k = land_with_kit(&wk, "feat", &kit, &[]).unwrap();
        let n = land_native(&wn, "feat", None).unwrap();
        assert_eq!((k.outcome, n.outcome), (Outcome::Landed, Outcome::Landed), "{k:?}\n{n:?}");
        assert_eq!(k.via, Via::Kit);
        let tree = |r: &Path| git_in(r, &["rev-parse", "refs/heads/feat^{tree}"]);
        assert_eq!(tree(&rk), tree(&rn));
        assert_eq!(desc(&rk, "feat"), desc(&rn, "feat"));
        assert_eq!(id(&rk, "feat"), id(&wk.root, "@-"));
        assert_eq!(id(&rn, "feat"), id(&wn.root, "@-"));
        assert_eq!(count(&rk, "main", "feat"), count(&rn, "main", "feat"));
        assert_eq!(file_text(&wk), file_text(&wn));
        assert_eq!(file_text(&wn).as_deref(), Some("feat\n"));
        assert!(wk.root.is_dir(), "--keep kept kit's workspace");
        // A missing bookmark: kit's exit 2, the same outcome.
        let km = land_with_kit(&wk, "nope", &kit, &[]).unwrap();
        assert_eq!(km.outcome, Outcome::MissingBookmark);
        let _ = std::fs::remove_dir_all(&rk);
        let _ = std::fs::remove_dir_all(&rn);
    }
}
