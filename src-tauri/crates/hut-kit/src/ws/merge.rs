//! `kit merge`: land a workspace's work in the integration branch.
//!
//! A workspace lands on its land-target bookmark (or `--onto`) through `hut_core::land::land_stack`,
//! the steps Conch's native land runs too, under the workspace's land lock. In the epic flow (main
//! moves only by pull request) work lands on the active epic's bookmark, and every commit landing
//! there names a Jira child issue of the epic first (ops/epic.rs's `merge_rule`: kit files one when
//! it doesn't). With `[land] pr = true` nothing lands: a `pr/<workspace>` bookmark (or the named
//! branch) is pushed to origin and a draft PR opens into the integration branch.
//!
//! A git branch, checked out in a git worktree from before the repo used jj or nowhere, lands the same
//! way: [`carry`] makes a workspace on it, and [`Carried::settle`] clears up. It lands, or its worktree
//! is left as it was.
//!
//! Landings take turns: each holds the repo's landing lock from before it reads the stack until the
//! target has moved. The target moves only from the commit the work was rebased onto and checked over;
//! when someone outside the lock moved it meanwhile, the landing starts over on the new tip.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use hut_core::land::{land_stack, lock_landing, lock_repo, ConflictChange, Lock, StackHooks, StackOptions, Stacked, BUSY};

use crate::core::config::load_or_default;
use crate::core::drivers::{attr_driver, finish_regen_jj};
use crate::core::integration::{active_epic, integration, is_epic_flow, lands_by_pr};
use crate::core::jj::{self, Tools};
use crate::core::jobs::Job;
use crate::core::kit::{after_main_moved, argv};
use crate::core::pyrepr;
use crate::core::repo::{self, current_branch, is_agent_worktree, is_dirty, resolve, rev, root_of, toplevel_here};
use crate::core::run::{git, git_check, run_git};
use crate::core::worktree::{ahead_count, land_target, land_target_file, remove_worktree, worktrees};
use crate::ops::epic::push_branch;
use crate::ops::pr::draft as draft_pr;
use crate::ws::land_check::Checker;
use crate::Outcome;

/// What `kit merge` was asked to do (its flags, and what callers in-process pass).
#[derive(Debug, Clone, Default)]
pub struct MergeOpts {
    /// The branch (or jj workspace name) to land; None: the checkout `top` is.
    pub branch: Option<String>,
    /// `-m`: the landed commit's message.
    pub message: Option<String>,
    /// `--squash` / `--no-squash`; None: the repo's `squash` setting.
    pub squash: Option<bool>,
    /// `--keep`: never remove the worktree.
    pub keep: bool,
    /// `--onto BOOKMARK` (jj workspaces).
    pub onto: Option<String>,
    /// `--parked`: land other workspaces' bookmarked changes in the stack too (jj workspaces).
    pub parked: bool,
    /// The caller's directory (a worktree the caller is in is kept); None: this process's.
    pub cwd: Option<PathBuf>,
    /// When the caller has to be done (a hook's time runs out): waiting and `[land] check` stop before.
    pub until: Option<Instant>,
    /// What the job list calls it; None: the workspace. A branch goes by its own name, not that of the
    /// workspace made to land it.
    pub label: Option<String>,
}

/// jj's undo, named after every jj failure.
pub const JJ_UNDO: &str = "Every step is in jj's op log: `jj op log` shows them, `jj undo` reverts the last.";

/// How long a second lander of the same workspace waits for the first.
pub const LAND_LOCK_WAIT: std::time::Duration = hut_core::land::LOCK_WAIT;

/// The exit code when `[land] check` refuses, or the work isn't this workspace's to land (1 is a landing that
/// broke off, which `kit land` retries).
pub const REFUSED: i32 = 3;

/// What `kit merge` says of a landing that stopped at conflicts.
const CONFLICTS: &str = "left conflicts, recorded in these changes";

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let mut opts = MergeOpts::default();
    let mut args: Vec<String> = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let a = rest[i].as_str();
        if a == "-h" || a == "--help" {
            println!("{USAGE}");
            return Outcome::Exit(0);
        }
        if a == "-m" || a == "--message" {
            let Some(m) = rest.get(i + 1) else {
                return crate::help::usage_error("kit merge", USAGE, &format!("argument {a}: expected one argument"));
            };
            opts.message = Some(m.clone());
            i += 1;
        } else if a == "--onto" || a.starts_with("--onto=") {
            if a == "--onto" && i + 1 >= rest.len() {
                eprintln!("kit merge: --onto needs a bookmark name");
                return Outcome::Exit(2);
            }
            match a.split_once('=') {
                Some((_, v)) => opts.onto = Some(v.to_string()),
                None => {
                    opts.onto = Some(rest[i + 1].clone());
                    i += 1;
                }
            }
        } else if a == "--no-squash" {
            opts.squash = Some(false);
        } else if a == "--squash" {
            opts.squash = Some(true);
        } else if a == "--keep" {
            opts.keep = true;
        } else if a == "--parked" {
            opts.parked = true;
        } else {
            args.push(a.to_string());
        }
        i += 1;
    }
    let Some(top) = toplevel_here() else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    opts.branch = args.into_iter().next();
    let (mut out, mut err) = (std::io::stdout(), std::io::stderr());
    Outcome::Exit(merge(&top, &opts, &mut out, &mut err))
}

/// `kit merge`'s usage.
pub const USAGE: &str = "usage: kit merge [BRANCH|WORKSPACE] [-m MESSAGE] [--squash|--no-squash] [--keep] [--parked] [--onto BOOKMARK]";

/// Land per `opts` from the checkout `top`; what Python printed to stdout goes to `out`, stderr
/// to `err`. The exit code.
pub fn merge(top: &Path, opts: &MergeOpts, out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    let Some(root) = root_of(top) else {
        let _ = writeln!(err, "kit: not in a git checkout");
        return 2;
    };
    match merge_main_flow(top, &root, opts, out, err) {
        Ok(code) => code,
        Err(e) => {
            // A git command kit runs with check=True failed (Python: a traceback).
            let _ = writeln!(err, "kit merge: {e}");
            1
        }
    }
}

/// The epic flow's refusal when no epic is active, or the active epic when work lands on it.
/// Ok(None): not the epic flow, or landing on a feature bookmark (the Jira rule is the epic
/// branch's). Err: the exit code, the refusal written.
fn epic_for(root: &Path, land_on: &str, target: &str, err: &mut dyn Write) -> Result<Option<String>, i32> {
    if land_on != target || !is_epic_flow(root) {
        return Ok(None);
    }
    match active_epic(root) {
        Some(k) => Ok(Some(k)),
        None => {
            let _ = writeln!(
                err,
                "kit merge: {} reaches {target} only by pull request, and no epic is active. `kit epic start KEY` (or `kit epic start --new \"Summary\"`), then rerun",
                repo::name_of(root)
            );
            Err(2)
        }
    }
}

/// How long a landing waits for its turn: [`LAND_LOCK_WAIT`] (`$KIT_LAND_WAIT` seconds), less when `until`
/// leaves less once `check` has had its time.
fn lock_wait(until: Option<Instant>, check: Duration) -> Duration {
    let wait = std::env::var("KIT_LAND_WAIT").ok().and_then(|v| v.trim().parse().ok()).map_or(LAND_LOCK_WAIT, Duration::from_secs);
    until.map_or(wait, |u| wait.min(u.saturating_duration_since(Instant::now()).saturating_sub(check)))
}

/// The repo's landing lock for `name`, or the exit code, the reason written.
fn take_turn(root: &Path, target: &str, name: &str, wt: &Path, until: Option<Instant>, err: &mut dyn Write) -> Result<Lock, i32> {
    let wait = lock_wait(until, crate::ws::land_check::may_take(root, target));
    let got = lock_repo(root, name, wait, &mut |who| {
        let _ = writeln!(err, "kit merge: another landing is under way ({who}); waiting");
    });
    match got {
        Ok(Ok(lock)) => Ok(lock),
        Ok(Err(who)) => {
            let _ = writeln!(
                err,
                "kit merge: another landing ({who}) has been under way for over {}s; {BUSY}. {name}'s work is kept in {}",
                wait.as_secs(),
                wt.display()
            );
            Err(1)
        }
        Err(e) => {
            let _ = writeln!(err, "kit merge: the landing lock: {e}");
            Err(1)
        }
    }
}

/// "first\n\n- first\n- second": the squashed message kit proposes for several commits.
fn bulleted(subjects: &[String]) -> String {
    let bullets: Vec<String> = subjects.iter().map(|s| format!("- {s}")).collect();
    format!("{}\n\n{}", subjects.first().map_or("", String::as_str), bullets.join("\n"))
}

fn here(opts: &MergeOpts) -> PathBuf {
    resolve(&opts.cwd.clone().unwrap_or_else(repo::cwd))
}

fn merge_main_flow(top: &Path, root: &Path, opts: &MergeOpts, out: &mut dyn Write, err: &mut dyn Write) -> Result<i32, String> {
    let target = integration(root);
    // One message is for one change; else the repo says. Unsaid: a stack lands as it is, unless each of its
    // changes would need an issue of its own.
    let said = opts.squash.or(opts.message.as_ref().filter(|m| !m.is_empty()).map(|_| true)).or(load_or_default(root).squash);
    let mut ws: Option<(PathBuf, String)> = None;
    let branch_arg = opts.branch.clone().filter(|b| !b.is_empty());
    if branch_arg.is_none() && top != root && jj::is_workspace(top) {
        let name = jj::workspace_name(top, Some(root)).unwrap_or_else(|| repo::name_of(top));
        ws = Some((top.to_path_buf(), name));
    } else if let Some(b) = &branch_arg {
        if jj::is_adopted(root) && rev(root, &format!("refs/heads/{b}")).is_none() {
            if let Some(found) = jj::workspace(root, b) {
                if found.path != root && jj::is_workspace(&found.path) {
                    ws = Some((found.path, b.clone()));
                }
            }
        }
    }
    if let Some((wpath, wname)) = &ws {
        return land_workspace(root, &target, wpath, wname, opts, said, out, err);
    }
    let Some(branch) = branch_arg.or_else(|| current_branch(top)) else {
        let _ = writeln!(err, "kit merge: detached HEAD; name the workspace or branch to land");
        return Ok(2);
    };
    if branch == target {
        let _ = writeln!(err, "kit merge: {target} is the integration branch; run it in (or name) the workspace to land");
        return Ok(2);
    }
    if rev(root, &format!("refs/heads/{branch}")).is_none() {
        let _ = writeln!(err, "kit merge: no workspace or branch named {branch}");
        return Ok(2);
    }
    if let Err(code) = epic_for(root, opts.onto.as_deref().unwrap_or(&target), &target, err) {
        return Ok(code);
    }
    if lands_by_pr(root) {
        return Ok(land_pr_git(root, &target, &branch, out, err));
    }
    let carried = match carry(root, &branch, &target, opts, out, err)? {
        Ok(c) => c,
        Err(code) => return Ok(code),
    };
    let inner = MergeOpts { branch: Some(carried.name.clone()), parked: true, keep: false, label: Some(branch.clone()), ..opts.clone() };
    let (mut o, mut e) = (Vec::new(), Vec::new());
    let code = land_workspace(root, &target, &carried.path, &carried.name, &inner, said, &mut o, &mut e)?;
    let _ = out.write_all(carried.named(&o).as_bytes());
    carried.settle(root, opts, code, &e, out, err);
    Ok(code)
}

/// A git branch on its way in: the workspace made on it, and the git worktree that has it checked out.
struct Carried {
    branch: String,
    tip: String,
    name: String,
    path: PathBuf,
    old: Option<PathBuf>,
    /// One branch at a time is on its way: two landings of the same one would rewrite it twice.
    _turn: Lock,
}

/// Make a workspace on `branch`. Its git worktree, if it has one, is left detached at the same commit, its
/// uncommitted work committed first. Err: the exit code, when there is nothing to land or it can't be done.
fn carry(root: &Path, branch: &str, target: &str, opts: &MergeOpts, out: &mut dyn Write, err: &mut dyn Write) -> Result<Result<Carried, i32>, String> {
    let wait = lock_wait(opts.until, Duration::ZERO);
    let turn = lock_landing(root, wait, &mut || {
        let _ = writeln!(err, "kit merge: another branch is landing; waiting");
    });
    let turn = match turn {
        Ok(Some(l)) => l,
        Ok(None) => {
            let _ = writeln!(err, "kit merge: another branch has been landing for over {}s; {BUSY}", wait.as_secs());
            return Ok(Err(1));
        }
        Err(e) => return Err(format!("the landing lock: {e}")),
    };
    if rev(root, &format!("refs/heads/{branch}")).is_none() {
        // The one before landed it.
        let _ = writeln!(out, "kit merge: nothing to merge from {branch}");
        return Ok(Err(0));
    }
    let old = worktrees(root).into_iter().find(|w| w.branch.as_deref() == Some(branch) && w.path.is_dir()).map(|w| w.path);
    if old.as_deref() == Some(root) {
        let _ = writeln!(err, "kit merge: {branch} is checked out in the main checkout; switch that back to its own branch first");
        return Ok(Err(2));
    }
    let onto = opts.onto.as_deref().unwrap_or(target);
    if let Some(wt) = &old {
        if is_dirty(wt) {
            git_check(wt, &["add", "-A"])?;
            let msg = opts.message.clone().filter(|m| !m.is_empty()).unwrap_or_else(|| format!("{branch}: uncommitted work"));
            git_check(wt, &["commit", "-q", "-m", &msg])?;
        }
    }
    if ahead_count(root, branch, onto) == 0 {
        let _ = writeln!(out, "kit merge: nothing to merge from {branch}");
        if let Some(wt) = old.filter(|wt| !opts.keep && !here(opts).starts_with(wt) && is_agent_worktree(root, wt)) {
            remove_worktree(root, &wt, err);
        }
        return Ok(Err(0));
    }
    if let Err(why) = crate::ws::jj::ensure(root) {
        let _ = writeln!(err, "kit merge: {branch} lands through jj: {why}");
        return Ok(Err(2));
    }
    let tip = rev(root, &format!("refs/heads/{branch}")).unwrap_or_default();
    let base = old.as_deref().map_or_else(|| branch.replace('/', "-"), repo::name_of);
    let taken = jj::workspaces(root);
    let (name, path) = (0..)
        .map(|n| if n == 0 { format!("{base}-jj") } else { format!("{base}-jj{n}") })
        .map(|n| (n.clone(), root.join(".worktrees").join(n)))
        .find(|(n, p)| !p.exists() && taken.iter().all(|w| w.name != *n))
        .unwrap_or_default();
    // jj rewrites the commits and takes the branch along: nothing may have it checked out.
    if let Some(wt) = &old {
        git_check(wt, &["checkout", "-q", "--detach"])?;
    }
    let carried = Carried { branch: branch.into(), tip, name, path, old, _turn: turn };
    jj::snapshot(root); // jj takes the branch in
    if rev(root, &format!("refs/remotes/origin/{branch}")).is_some() {
        // An untracked remote bookmark makes its commits immutable.
        jj::run(root, &["bookmark", "track", &format!("exact:{}", jj::sym(branch)), "--remote", "origin"], false, &[]);
    }
    if let Err(e) = hut_core::jj::add_workspace(&Tools, root, &carried.name, &carried.path, &jj::sym(branch)) {
        carried.put_back(root);
        let _ = writeln!(err, "kit merge: a workspace for {branch}: {e}");
        return Ok(Err(1));
    }
    Ok(Ok(carried))
}

impl Carried {
    /// What the landing said, about the branch and its worktree instead of the workspace made for it.
    fn named(&self, text: &[u8]) -> String {
        let text = String::from_utf8_lossy(text);
        let Some(old) = &self.old else { return text.into_owned() };
        let text = text.replace(&repo::py_str(&self.path), &repo::py_str(old));
        // Not in a path: a check's log is named after the workspace.
        let mut said = String::with_capacity(text.len());
        let mut rest = text.as_str();
        while let Some(at) = rest.find(&self.name) {
            said.push_str(&rest[..at]);
            said.push_str(if said.ends_with('/') { &self.name } else { &self.branch });
            rest = &rest[at + self.name.len()..];
        }
        said + rest
    }

    /// The branch and its git worktree as they were, the workspace gone.
    fn put_back(&self, root: &Path) {
        if self.path.is_dir() {
            // Only this landing's copies: what another branch (an epic) or workspace has stays.
            let (at, own) = (format!("{}@", jj::sym(&self.name)), format!("bookmarks(exact:{})", jj::sym(&self.branch)));
            let others = format!("::((bookmarks() ~ {own}) | (working_copies() ~ {at}))");
            let copies = format!("({}..{at}) & mutable() ~ {others}", jj::sym(&integration(root)));
            jj::run(root, &["abandon", &copies], false, &[]);
            jj::run(root, &["workspace", "forget", &self.name], false, &[]);
            let _ = std::fs::remove_dir_all(&self.path);
            run_git(root, &["worktree", "prune"]);
        }
        // jj writes what it did to the branch now, not over the ref put back next.
        jj::snapshot(root);
        run_git(root, &["update-ref", &format!("refs/heads/{}", self.branch), &self.tip]);
        if let Some(wt) = &self.old {
            // Only the name: the files, and a commit made meanwhile, stay as they are.
            if rev(wt, "HEAD").as_deref() == Some(self.tip.as_str()) {
                run_git(wt, &["symbolic-ref", "HEAD", &format!("refs/heads/{}", self.branch)]);
            }
        }
        jj::snapshot(root);
    }

    /// After the landing ended with `code`, saying `said` on stderr.
    fn settle(&self, root: &Path, opts: &MergeOpts, code: i32, said: &[u8], out: &mut dyn Write, err: &mut dyn Write) {
        let text = String::from_utf8_lossy(said);
        let Some(wt) = &self.old else {
            // Nowhere else to fix it: a landing that failed keeps its workspace, which its message names.
            let _ = err.write_all(text.as_bytes());
            if code == 0 {
                self.drop_branch(root);
            }
            return;
        };
        let wts = wt.display();
        if code != 0 {
            self.put_back(root);
            if text.contains(CONFLICTS) {
                let onto = opts.onto.clone().unwrap_or_else(|| integration(root));
                let at: Vec<&str> = text.lines().filter(|l| l.starts_with("  ")).collect();
                let _ = writeln!(
                    err,
                    "kit merge: rebasing {} onto {onto} left conflicts:\n{}\n{wts} is a git worktree from before this repo used jj, \
                     and is as it was: there, `git rebase {onto}`, resolve the conflicts, `git rebase --continue`, then rerun kit merge.",
                    self.branch,
                    at.join("\n")
                );
            } else {
                let _ = err.write_all(self.named(said).as_bytes());
            }
            return;
        }
        let _ = err.write_all(self.named(said).as_bytes());
        if rev(wt, "HEAD").as_deref() != Some(self.tip.as_str()) || is_dirty(wt) {
            let _ = writeln!(err, "kit: {wts} was changed while it landed; kept");
            return;
        }
        self.drop_branch(root);
        run_git(wt, &["checkout", "-q", "--detach", &integration(root)]);
        if opts.keep {
            let _ = writeln!(out, "kept {wts} (--keep)");
        } else if here(opts).starts_with(wt) {
            let _ = writeln!(out, "kept {wts}: you're in it. It goes when the session ends (or `kit prune`).");
        } else {
            remove_worktree(root, wt, err);
        }
    }

    /// Delete the branch, now that its commits are in what it landed on.
    fn drop_branch(&self, root: &Path) {
        run_git(root, &["update-ref", "-d", &format!("refs/heads/{}", self.branch)]);
        jj::snapshot(root);
    }
}

/// Land the workspace `name` at `wpath`: on `--onto`, its land target, or the integration branch.
#[allow(clippy::too_many_arguments)]
fn land_workspace(
    root: &Path,
    target: &str,
    wpath: &Path,
    wname: &str,
    opts: &MergeOpts,
    said: Option<bool>,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<i32, String> {
    let (land_on, pinned) = match &opts.onto {
        Some(onto) => {
            let name = onto.trim().to_string();
            if name.is_empty() || name.chars().any(char::is_whitespace) {
                let _ = writeln!(err, "kit merge: --onto {} is not a bookmark name", pyrepr(onto));
                return Ok(2);
            }
            (name, true)
        }
        None => land_target(root, wpath),
    };
    if pinned && !jj::bookmark_exists(root, &land_on) {
        let _ = writeln!(
            err,
            "kit merge: {wname}'s land target {land_on} is not a local bookmark in {} (kit never creates one)",
            repo::name_of(root)
        );
        return Ok(2);
    }
    if opts.onto.is_some() {
        if let Some(f) = land_target_file(wpath) {
            if let Some(d) = f.parent() {
                let _ = std::fs::create_dir(d);
            }
            std::fs::write(&f, format!("{land_on}\n")).map_err(|e| e.to_string())?;
        }
    }
    if lands_by_pr(root) {
        return Ok(land_pr_jj(root, &land_on, wpath, wname, out, err));
    }
    let epic = match epic_for(root, &land_on, target, err) {
        Ok(e) => e,
        Err(code) => return Ok(code),
    };
    let main = land_on == target;
    let squash = said.unwrap_or(epic.is_some() && crate::ops::epic::tracker()?.is_some());
    Ok(merge_jj(root, &land_on, wpath, wname, opts, squash, main, epic.as_deref(), out, err))
}

/// The body of a `[land] pr` draft PR.
fn pr_body(name: &str, target: &str) -> String {
    format!(
        "Opened by `kit merge` (`[land] pr = true`) for {name}. Merging this PR lands it in {target}; \
         kit never moves {target} itself."
    )
}

/// `[land] pr`: a git worktree's branch goes to origin and a draft PR opens into `target`. The
/// local integration branch doesn't move, and neither the branch nor the worktree is removed (the
/// PR's review needs them). Squash doesn't apply: the commits go up as they are. The exit code.
fn land_pr_git(root: &Path, target: &str, branch: &str, out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    if ahead_count(root, branch, target) == 0 {
        let _ = writeln!(out, "kit merge: {branch} has no commits past {target}; nothing to open");
        return 0;
    }
    let title = git(root, &["log", "-1", "--format=%s", branch]).filter(|t| !t.is_empty()).unwrap_or_else(|| branch.to_string());
    let pushed = push_branch(root, branch).and_then(|()| draft_pr(root, branch, target, &title, &pr_body(branch, target)));
    match pushed {
        Ok(url) => {
            let _ = writeln!(out, "kit merge: draft PR for {branch} into {target}: {url}");
            0
        }
        Err(e) => {
            let _ = writeln!(err, "kit merge: {e}");
            1
        }
    }
}

/// `[land] pr` for a jj workspace: its work (the changes past `land_on`) goes to a `pr/<workspace>`
/// bookmark, pushed to origin, and a draft PR opens into `land_on`. `land_on` is the integration
/// bookmark unless the land-target file (or `--onto`) names another. The exit code.
fn land_pr_jj(root: &Path, land_on: &str, top: &Path, name: &str, out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    jj::snapshot(top);
    let work = jj::pending(top, land_on, "@");
    let Some(tip) = work.last() else {
        let _ = writeln!(out, "kit merge: {name}@ has no changes past {land_on}; nothing to open");
        return 0;
    };
    let bookmark = format!("pr/{name}");
    let title = work.iter().rev().find(|c| !c.subject.is_empty()).map_or_else(|| name.to_string(), |c| c.subject.clone());
    let set = jj::run(top, &["bookmark", "set", "--allow-backwards", "-r", &tip.change, &bookmark], true, &[]);
    if !set.ok() {
        let _ = writeln!(err, "kit merge: jj bookmark set {bookmark}: {}\n{JJ_UNDO}", set.stderr.trim());
        return 1;
    }
    let exact = format!("exact:{bookmark}");
    let pushed = jj::run(top, &["git", "push", "-b", &exact], true, &[]);
    if !pushed.ok() {
        let _ = writeln!(err, "kit merge: pushing {bookmark} to origin failed: {}", pushed.stderr.trim());
        return 1;
    }
    match draft_pr(root, &bookmark, land_on, &title, &pr_body(name, land_on)) {
        Ok(url) => {
            let _ = writeln!(out, "kit merge: draft PR for {name}@ into {land_on}: {url}");
            0
        }
        Err(e) => {
            let _ = writeln!(err, "kit merge: {e}");
            1
        }
    }
}

/// `[land] check` refused: say so, and where the work still is. The exit code.
fn refused(why: &str, target: &str, name: &str, wt: &Path, err: &mut dyn Write) -> i32 {
    let _ = writeln!(
        err,
        "kit merge: {}\n{target} has not moved; {name}'s work is kept in {}. Fix it there, then rerun kit merge.",
        why.trim_end(),
        wt.display()
    );
    REFUSED
}

/// The epic rule for a jj workspace's stack, worked out before `land_stack` from what it will
/// land: the pending changes (a non-empty `@` too), named as land_stack names undescribed ones.
/// The message to land with (None: land_stack's default).
fn epic_message_jj(wt: &Path, name: &str, target: &str, epic: &str, squash: bool, message: Option<&str>) -> Result<Option<String>, String> {
    let _ = jj::run(wt, &["status"], true, &[]); // snapshot the working copy
    let work = jj::pending(wt, target, "@");
    if work.is_empty() {
        return Ok(message.map(str::to_string));
    }
    let last = work.len() - 1;
    let at = jj::changes(wt, "@", false).into_iter().next().map(|c| c.change);
    let named = |i: usize, c: &hut_core::land::Change| -> String {
        if !c.subject.is_empty() {
            c.subject.clone()
        } else if i == last && at.as_deref() == Some(c.change.as_str()) {
            message.map(str::to_string).unwrap_or_else(|| format!("{name}: uncommitted work"))
        } else {
            format!("{name}: work")
        }
    };
    let subjects: Vec<String> = work.iter().enumerate().map(|(i, c)| named(i, c)).collect();
    let tip = &work[last];
    let proposed = || -> Result<String, String> {
        Ok(if work.len() == 1 {
            let full = jj::out(wt, &["log", "--no-graph", "-r", &tip.change, "-T", "description"], false).unwrap_or_default();
            let full = full.trim().to_string();
            if full.is_empty() {
                subjects[0].clone()
            } else {
                full
            }
        } else {
            bulleted(&subjects)
        })
    };
    crate::ops::epic::merge_rule(epic, squash, message, &subjects, proposed)
}

/// kit's additions to the shared land: its merge drivers settle what they own, kit-regen's
/// commands run after the squash, and notes go to `err`.
struct KitHooks<'a> {
    /// `[land] check`, when the integration branch is what moves.
    guard: Option<Checker>,
    err: &'a mut dyn Write,
    job: &'a mut Job,
}

impl StackHooks for KitHooks<'_> {
    /// kit's `resolve_jj`: the conflicts a kit merge driver owns (.gitattributes) are resolved
    /// with `jj resolve --tool`, oldest change first (resolving one can settle its descendants);
    /// the changes still conflicted are returned.
    fn resolve(&mut self, _tools: &dyn hut_core::land::Tools, wt: &Path, target: &str) -> Vec<ConflictChange> {
        let config: Vec<String> =
            jj::tool_config(&argv()).into_iter().flat_map(|(k, v)| ["--config".to_string(), format!("{k}={v}")]).collect();
        let mut tried: Vec<(String, String)> = Vec::new();
        loop {
            let left = jj::conflicts(wt, target);
            let todo = left.iter().find_map(|c| {
                c.paths.iter().find_map(|p| {
                    let key = (c.change.clone(), p.clone());
                    (!tried.contains(&key)).then(|| attr_driver(wt, p).map(|d| (c.change.clone(), p.clone(), d))).flatten()
                })
            });
            let Some((change, path, driver)) = todo else {
                return left.into_iter().map(|c| ConflictChange { change: c.change, subject: c.subject, paths: c.paths }).collect();
            };
            tried.push((change.clone(), path.clone()));
            self.job.step(&format!("resolving {path}"));
            let fileset = format!("root:{}", crate::core::pyjson::string(&path));
            let mut args: Vec<&str> = config.iter().map(String::as_str).collect();
            args.extend(["resolve", "--tool", driver, "-r", &change, &fileset]);
            let r = jj::run(wt, &args, true, &[]);
            if !r.ok() {
                let _ = writeln!(self.err, "kit merge: {path} in {}: {}", &change[..change.len().min(12)], r.words());
            }
        }
    }

    fn regenerate(&mut self, wt: &Path) -> bool {
        self.job.step("regenerating derived files");
        !finish_regen_jj(wt, self.err).is_empty()
    }

    fn check(&mut self, wt: &Path, old: &str, new: &str) -> Result<(), String> {
        let Some(checker) = &mut self.guard else { return Ok(()) };
        checker.run(wt, old, new, || {
            self.job.step("running [land] check");
            jj::snapshot(wt);
            if jj::changes(wt, "@ ~ empty()", false).is_empty() {
                return Ok(());
            }
            Err(format!("{} changed while it was landing", wt.display()))
        })
    }

    fn note(&mut self, line: &str) {
        let _ = writeln!(self.err, "{line}");
    }
}

/// `merge()` for a jj workspace, under its land lock: a second lander waits up to
/// [`LAND_LOCK_WAIT`], then finds the work landed ("nothing to merge", 0).
#[allow(clippy::too_many_arguments)]
fn merge_jj(
    root: &Path,
    target: &str,
    wt: &Path,
    name: &str,
    opts: &MergeOpts,
    squash: bool,
    main: bool,
    epic: Option<&str>,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    let lock = {
        let mut waiting = || {
            let _ = writeln!(err, "kit merge: another kit merge is landing {name}; waiting");
        };
        lock_landing(wt, lock_wait(opts.until, crate::ws::land_check::may_take(root, target)), &mut waiting)
    };
    let _lock = match lock {
        Err(_) => {
            let _ = writeln!(out, "kit merge: nothing to merge from {name} (its workspace is gone)");
            return 0;
        }
        Ok(None) => {
            if wt.is_dir() && !jj::pending(wt, target, "@").is_empty() {
                let _ = writeln!(
                    err,
                    "kit merge: another kit merge is still landing {name}; {BUSY}"
                );
                return 1;
            }
            let _ = writeln!(out, "kit merge: nothing to merge from {name}");
            return 0;
        }
        Ok(Some(l)) => l,
    };
    if !wt.is_dir() {
        let _ = writeln!(out, "kit merge: nothing to merge from {name}");
        return 0;
    }
    let inside = here(opts).starts_with(resolve(wt));
    let mut message = opts.message.clone().filter(|m| !m.is_empty());
    if let Some(epic) = epic {
        match epic_message_jj(wt, name, target, epic, squash, message.as_deref()) {
            Ok(m) => message = m,
            Err(e) => {
                let _ = writeln!(err, "kit merge: {e}");
                return 1;
            }
        }
    }
    let turn = match take_turn(root, target, name, wt, opts.until, err) {
        Ok(l) => l,
        Err(code) => return code,
    };
    let stack = StackOptions { message: message.as_deref(), squash, parked: opts.parked };
    let mut job = Job::start(root, "merge", opts.label.as_deref().unwrap_or(name), &format!("rebasing onto {target}"));
    let guard = main.then(|| Checker::new(root, name, opts.until));
    let landed = land_stack(&Tools, wt, name, target, &stack, &mut KitHooks { guard, err: &mut *err, job: &mut job });
    match &landed {
        Ok(Stacked::Nothing | Stacked::AlreadyIn) => drop(job),
        Ok(Stacked::Landed(new)) => job.finish(true, &format!("landed on {target} @ {}", &new[..new.len().min(8)])),
        Ok(Stacked::Conflict(left)) => {
            let n = left.len();
            job.finish(false, &format!("conflicts in {n} change{}", if n == 1 { "" } else { "s" }));
        }
        Ok(Stacked::Held(_)) => job.finish(false, "held: it sits on bookmarked changes that may not be its own"),
        Ok(Stacked::Refused(_)) => job.finish(false, "[land] check refused it"),
        Err(_) => job.finish(false, "failed; kit merge says why"),
    }
    let cleanup = |out: &mut dyn Write, err: &mut dyn Write| {
        if opts.keep {
            let _ = writeln!(out, "kept {} (--keep)", wt.display());
        } else if inside {
            let _ = writeln!(out, "kept {}: you're in it. It goes when the session ends (or `kit prune`).", wt.display());
        } else if is_agent_worktree(root, wt) {
            remove_worktree(root, wt, err);
        }
    };
    match landed {
        Ok(Stacked::Nothing) => {
            let _ = writeln!(out, "kit merge: nothing to merge from {name}");
            if !opts.keep && !inside && is_agent_worktree(root, wt) {
                remove_worktree(root, wt, err);
            }
            0
        }
        Ok(Stacked::AlreadyIn) => {
            let _ = writeln!(out, "kit merge: {name}'s changes are already in {target}");
            cleanup(out, err);
            0
        }
        Ok(Stacked::Conflict(left)) => {
            let lines: Vec<String> = left
                .iter()
                .map(|c| {
                    let subject = if c.subject.is_empty() { "(no description)" } else { &c.subject };
                    format!("  {} {subject}: {}", &c.change[..c.change.len().min(12)], c.paths.join(", "))
                })
                .collect();
            let _ = writeln!(
                err,
                "kit merge: rebasing {name} onto {target} {CONFLICTS} in {}:\n{}\nFix each, oldest first: `jj new <change>`, edit the files (resolve the markers), `jj squash -u` (moves the fix into the change, keeping its description), then rerun kit merge. {JJ_UNDO}",
                wt.display(),
                lines.join("\n")
            );
            1
        }
        Ok(Stacked::Held(why)) => {
            let _ = writeln!(err, "kit merge: {name} not landed: {why}. Nothing was changed; the work is in {}.", wt.display());
            REFUSED
        }
        Ok(Stacked::Refused(why)) => refused(&why, target, name, wt, err),
        Ok(Stacked::Landed(new)) => {
            let _ = writeln!(out, "merged {name} into {target} @ {}", &new[..new.len().min(8)]);
            cleanup(out, err);
            drop(turn);
            if main {
                after_main_moved(root);
            }
            0
        }
        Err(e) => {
            let _ = writeln!(err, "kit merge: {e}\n{JJ_UNDO}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::repo::testrepo;

    #[test]
    fn squashed_message() {
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(bulleted(&v(&["one", "two"])), "one\n\n- one\n- two");
        assert_eq!(bulleted(&v(&["only"])), "only\n\n- only");
    }

    #[test]
    fn no_epic_outside_the_epic_flow() {
        let mut err = Vec::new();
        let dir = std::env::temp_dir();
        // A feature bookmark never takes the epic rule, whatever the flow.
        assert_eq!(epic_for(&dir, "feature", "main", &mut err), Ok(None));
        assert!(err.is_empty());
    }

    /// A bare origin for `root`, and a fake `gh` in `dir/bin`: it logs its argv to `dir/gh.log`,
    /// answers `pr list` with no PRs and `pr create` with a URL. (bin, log)
    fn fake_gh(dir: &Path) -> (PathBuf, PathBuf) {
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let log = dir.join("gh.log");
        let gh = bin.join("gh");
        std::fs::write(
            &gh,
            format!(
                "#!/bin/sh\necho \"$@\" >> '{}'\nif [ \"$1 $2\" = 'pr list' ]; then echo '[]'; else echo 'https://example.invalid/pull/7'; fi\n",
                log.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        (bin, log)
    }

    /// `f` with the fake gh first on PATH, one test at a time: PATH is the whole process's.
    fn with_path<T>(bin: &Path, f: impl FnOnce() -> T) -> T {
        static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let old = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{old}", bin.display()));
        let r = f();
        std::env::set_var("PATH", old);
        r
    }

    fn bare_origin(dir: &Path, root: &Path) -> PathBuf {
        let origin = dir.join("origin.git");
        std::process::Command::new("git").args(["init", "-q", "--bare"]).arg(&origin).status().unwrap();
        testrepo::git(root, &["remote", "add", "origin", &origin.to_string_lossy()]);
        origin
    }

    #[test]
    fn pr_flow_pushes_a_git_branch_and_opens_a_draft_pr() {
        // Guard tests swap git's global config for a file they delete; a push that reads it then fails.
        let _env = crate::hooks::guard::tests::env_lock();
        let (t, root) = testrepo::repo("kit-pr-git");
        let origin = bare_origin(&t.0, &root);
        std::fs::write(root.join(".devkit.toml"), "[land]\npr = true\n").unwrap();
        testrepo::git(&root, &["checkout", "-q", "-b", "feat"]);
        testrepo::commit(&root, "g", "new\n", "add g");
        testrepo::git(&root, &["checkout", "-q", "main"]);
        let (bin, log) = fake_gh(&t.0);
        let main_before = testrepo::git(&root, &["rev-parse", "main"]);
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let opts = MergeOpts { branch: Some("feat".into()), cwd: Some(root.clone()), ..Default::default() };
        let code = with_path(&bin, || merge(&root, &opts, &mut out, &mut err));
        assert_eq!(code, 0, "{}", String::from_utf8_lossy(&err));
        assert_eq!(testrepo::git(&root, &["rev-parse", "main"]), main_before, "the integration branch never moves");
        assert_eq!(
            testrepo::git(&origin, &["rev-parse", "refs/heads/feat"]),
            testrepo::git(&root, &["rev-parse", "feat"]),
            "the branch is pushed"
        );
        let gh = std::fs::read_to_string(&log).unwrap();
        assert!(gh.contains("pr create --draft --base main --head feat --title add g"), "{gh}");
        assert!(String::from_utf8_lossy(&out).contains("https://example.invalid/pull/7"));
    }

    #[test]
    fn pr_flow_in_a_jj_workspace_keeps_onto_working() {
        if crate::core::jj::binary().is_none() {
            return; // jj isn't installed: the jj half can't run here
        }
        // Guard tests swap git's global config for a file they delete; a push that reads it then fails.
        let _env = crate::hooks::guard::tests::env_lock();
        let (t, root) = testrepo::repo("kit-pr-jj");
        let origin = bare_origin(&t.0, &root);
        // jj reads its identity from this config (kit's own jj calls inherit the environment).
        let cfg = t.0.join("jj-config.toml");
        std::fs::write(&cfg, "user.name = \"kit test\"\nuser.email = \"kit@test.invalid\"\n").unwrap();
        std::env::set_var("JJ_CONFIG", &cfg);
        testrepo::colocate(&root, true);
        // After colocate: jj checks main out there, which would delete an untracked file.
        std::fs::write(root.join(".devkit.toml"), "[land]\npr = true\n").unwrap();
        std::fs::create_dir_all(root.join(".worktrees")).unwrap();
        let ws = root.join(".worktrees").join("agent1");
        testrepo::jj(&root, &["workspace", "add", "--colocate", "-r", "main", "--name", "agent1", &ws.to_string_lossy()]);
        std::fs::write(ws.join("g"), "new\n").unwrap();
        testrepo::jj(&ws, &["describe", "-m", "add g"]);
        let (bin, log) = fake_gh(&t.0);
        let main_before = testrepo::git(&root, &["rev-parse", "main"]);
        let (mut out, mut err) = (Vec::new(), Vec::new());
        // --onto names the integration bookmark itself: the land target file is written, the PR
        // goes into it.
        let opts = MergeOpts { onto: Some("main".into()), cwd: Some(ws.clone()), ..Default::default() };
        let code = with_path(&bin, || merge(&ws, &opts, &mut out, &mut err));
        assert_eq!(code, 0, "{}", String::from_utf8_lossy(&err));
        assert_eq!(testrepo::git(&root, &["rev-parse", "main"]), main_before, "the integration bookmark never moves");
        assert_eq!(testrepo::git(&origin, &["rev-parse", "refs/heads/pr/agent1"]).len(), 40, "the pr bookmark is pushed");
        let gh = std::fs::read_to_string(&log).unwrap();
        assert!(gh.contains("pr create --draft --base main --head pr/agent1"), "{gh}");
        let file = crate::core::worktree::land_target_file(&ws).unwrap();
        assert_eq!(std::fs::read_to_string(file).unwrap().trim(), "main");
        std::env::remove_var("JJ_CONFIG");
    }
}
