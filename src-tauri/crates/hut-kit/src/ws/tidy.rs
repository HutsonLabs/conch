//! `kit tidy`, `kit push`: land and clear finished work, keep main and origin in step.
//!
//! Python: kit/bin/tidy.py (`push`, `Tidy`, `sync_main`, `fast_forward`, `relation`,
//! `push_tags`, `fetch_target`, `net`, `epic_gate`, `open_pr`). In the epic flow (main moves
//! only by pull request) the integration branch is the active epic's: it is pushed once each of
//! its commits names a Jira child issue of the epic, and its draft PR opened; main (the home
//! branch) only fast-forwards from origin, and merged means in origin's main.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::core::integration::{active_epic, home_branch, integration, is_epic_branch, is_epic_flow};
use crate::core::jj;
use crate::core::kit::after_main_moved;
use crate::core::procs::{own_line, process_table};
use crate::core::repo::{self, is_dirty, rev, root_of, toplevel_here};
use crate::core::run::{git, git_cmd, last_line, run_git, run_git_env, Out};
use crate::core::state::{activity, is_working, marker, Activity};
use crate::core::worktree::{
    ahead_count, integrated, jj_pending, parse_age, remove_worktree, worktree_age, worktrees, ws_target, Worktree,
};
use crate::ws::merge::{merge, MergeOpts};
use crate::Outcome;

/// How long a git command that talks to a remote may take.
pub const NET_TIMEOUT: Duration = Duration::from_secs(180);
/// A worktree this young that never had a commit may be an agent just starting.
pub const FRESH: f64 = 600.0;
const QUIET: [(&str, &str); 2] = [("GIT_EDITOR", "true"), ("GIT_MERGE_AUTOEDIT", "no")];

/// Branch names tidy never deletes: main, master, dev, develop, release*.
pub fn protected(name: &str) -> bool {
    matches!(name, "main" | "master" | "dev" | "develop") || name.starts_with("release")
}

/// The first 7 characters of a sha.
pub fn short(sha: Option<&str>) -> String {
    sha.unwrap_or("").chars().take(7).collect()
}

/// `3 worktrees`, `1 branch`, `2 branches`.
pub fn plural(n: usize, word: &str) -> String {
    let suffix = if n == 1 {
        ""
    } else if word.ends_with("ch") {
        "es"
    } else {
        "s"
    };
    format!("{n} {word}{suffix}")
}

/// git that talks to a remote: never prompts, never hangs.
fn net(root: &Path, args: &[&str]) -> Out {
    let mut cmd = git_cmd(root, args).env("GIT_TERMINAL_PROMPT", "0").timeout(NET_TIMEOUT);
    // SAFETY: isatty on fd 0.
    let tty = unsafe { libc::isatty(0) } == 1;
    if !tty && std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd = cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=10");
    }
    let o = cmd.output();
    if o.code == 124 && o.stderr.contains("timed out after") {
        return Out { code: 124, stdout: String::new(), stderr: format!("git {} timed out after {}s", args[0], NET_TIMEOUT.as_secs()) };
    }
    o
}

fn has_remote(root: &Path, remote: &str) -> bool {
    git(root, &["remote"]).unwrap_or_default().split_whitespace().any(|r| r == remote)
}

fn is_ancestor(root: &Path, a: &str, b: &str) -> bool {
    run_git(root, &["merge-base", "--is-ancestor", a, b]).ok()
}

/// How `local` stands to `theirs`: same, behind, ahead, diverged, or missing (no theirs).
fn relation(root: &Path, local: &str, theirs: &str) -> &'static str {
    let a = rev(root, local).unwrap_or_default();
    let Some(b) = rev(root, theirs) else { return "missing" };
    if a == b {
        "same"
    } else if is_ancestor(root, &a, &b) {
        "behind"
    } else if is_ancestor(root, &b, &a) {
        "ahead"
    } else {
        "diverged"
    }
}

/// The checkout that has `branch` out: the worktree on it, or the jj-colocated main checkout whose
/// working copy is on top of it (git's HEAD detached at it: [`repo::on_branch`]) when jj is here to
/// move it (without jj, fast-forwarding there with git would move only the detached HEAD).
fn holder_of(root: &Path, branch: &str) -> Option<PathBuf> {
    worktrees(root).into_iter().find(|w| w.branch.as_deref() == Some(branch) && w.path.is_dir()).map(|w| w.path).or_else(|| {
        let jj_on = jj::is_adopted(root) && jj::binary().is_some() && repo::detached_at(root).is_some();
        (jj_on && repo::on_branch(root, branch)).then(|| root.to_path_buf())
    })
}

/// The repo's landing lock (`hut_core::land::lock_repo`), for a step that moves `target` or reads its checkout.
pub(crate) fn landing_lock(root: &Path, target: &str) -> Result<hut_core::land::Lock, String> {
    let wait = hut_core::land::LOCK_WAIT;
    let got = hut_core::land::lock_repo(root, target, wait, &mut |who| eprintln!("kit: {who} is landing; waiting"));
    match got.map_err(|e| format!("the landing lock: {e}"))? {
        Ok(l) => Ok(l),
        Err(who) => Err(format!("{who} has been landing for over {}s; {}", wait.as_secs(), hut_core::land::BUSY)),
    }
}

/// Move local `target` to `to` (a fast-forward). Err: why not.
fn fast_forward(root: &Path, target: &str, to: &str, dry_run: bool) -> Result<(), String> {
    let new = rev(root, to).unwrap_or_default();
    let _lock = if dry_run { None } else { Some(landing_lock(root, target)?) };
    let old = rev(root, &format!("refs/heads/{target}")).unwrap_or_default();
    if !is_ancestor(root, &old, &new) {
        return Err(format!("{target} moved meanwhile, and {} is no fast-forward of it now; rerun", short(Some(&new))));
    }
    if let Some(h) = holder_of(root, target) {
        let p = &h;
        if git(p, &["status", "--porcelain", "--untracked-files=no"]).is_some_and(|s| !s.is_empty()) {
            return Err(format!(
                "{} has uncommitted changes to tracked files, so {target} was not fast-forwarded to {}; commit or set them aside, then rerun",
                p.display(),
                short(Some(&new))
            ));
        }
        if !dry_run && p == root && jj::is_adopted(root) && jj::binary().is_some() {
            match hut_core::land::advance_with(&jj::Tools, root, target, &old, &new, &mut |l| eprintln!("{l}")) {
                Ok(true) => {}
                Ok(false) => return Err(format!("{target} moved meanwhile; rerun")),
                Err(why) => return Err(format!("moving {target} to {} failed: {why}", short(Some(&new)))),
            }
        } else if !dry_run {
            let r = run_git_env(p, &["merge", "--ff-only", "-q", &new], &QUIET);
            if !r.ok() {
                return Err(format!("fast-forwarding {target} in {} failed: {}", p.display(), last_line(&r)));
            }
        }
    } else if !dry_run {
        let r = run_git(root, &["update-ref", &format!("refs/heads/{target}"), &new, &old]);
        if !r.ok() {
            return Err(format!("moving {target} to {} failed: {}", short(Some(&new)), last_line(&r)));
        }
    }
    Ok(())
}

/// The epic flow's push gate: the active epic, whose branch is pushed only once every commit on it
/// that origin's main (`home`) lacks names a Jira child issue of the epic.
#[derive(Debug, Clone)]
struct EpicGate {
    epic: String,
    home: String,
}

impl EpicGate {
    /// Why not to push (None: push).
    fn check(&self, root: &Path, remote: &str) -> Option<String> {
        let base = format!("refs/remotes/{remote}/{}", self.home);
        let j = match crate::ops::epic::tracker().transpose()? {
            Ok(j) => j,
            Err(e) => return Some(e),
        };
        crate::ops::epic::check_branch(&j, root, &self.epic, &base).err()
    }
}

/// Epic flow: (no_push, before_push) for sync_main on the integration branch. With no active epic,
/// the integration branch is main itself, which moves only by PR: never pushed.
fn epic_gate(root: &Path) -> (bool, Option<EpicGate>) {
    if !is_epic_flow(root) {
        return (false, None);
    }
    match active_epic(root) {
        None => (true, None),
        Some(epic) => (false, Some(EpicGate { epic, home: home_branch(root) })),
    }
}

/// Epic flow, after the epic branch is pushed: its PR (opened as a draft if missing), or an error line.
fn open_pr(root: &Path) -> String {
    let Some(epic) = active_epic(root) else { return "no PR: no active epic".into() };
    let r = crate::ops::epic::tracker().and_then(|j| crate::ops::epic::ensure_pr(j.as_ref(), root, &epic, None));
    r.unwrap_or_else(|e| format!("no PR: {e}"))
}

/// Bring local `target` and `remote/target` together from the last fetch: fast-forward local, or
/// push, never force. (state, line): same, behind, pushed, stuck, diverged or error.
/// `no_push`: target reaches remote only by pull request (the epic flow's main), so being ahead is
/// stuck. `gate`: the epic's commit rule, checked before any push. What is pushed is the commit `target`
/// was at when this began, the one judged here; a landing meanwhile goes out with the next push.
fn sync_main(root: &Path, target: &str, remote: &str, dry_run: bool, no_push: bool, gate: Option<&EpicGate>) -> (&'static str, String) {
    let local = format!("refs/heads/{target}");
    let theirs = format!("refs/remotes/{remote}/{target}");
    let Some(sha) = rev(root, &local) else { return ("error", format!("no local branch {target}")) };
    let rel = relation(root, &sha, &theirs);
    match rel {
        "same" => ("same", format!("{remote} already at {}", short(Some(&sha)))),
        "behind" => {
            let new = rev(root, &theirs);
            if let Err(why) = fast_forward(root, target, &theirs, dry_run) {
                return ("stuck", why);
            }
            let verb = if dry_run { "would fast-forward" } else { "fast-forwarded" };
            ("behind", format!("{verb} {target} {}..{} from {remote}", short(Some(&sha)), short(new.as_deref())))
        }
        "ahead" | "missing" => {
            if no_push {
                let n = if rel == "ahead" { ahead_count(root, &local, &theirs).to_string() } else { "all its".into() };
                return ("stuck", format!(
                    "{target} has {n} commit(s) {remote} lacks, and here it moves only by pull request, so kit doesn't push it. Put that work on an epic (`kit epic start KEY`, then cherry-pick it there) and reset {target} to {remote}/{target}"
                ));
            }
            if let Some(why) = gate.and_then(|g| g.check(root, remote)) {
                return ("stuck", format!("{target} not pushed: {why}"));
            }
            if dry_run {
                return ("pushed", format!("would push {target} {} → {remote}", short(Some(&sha))));
            }
            if let Err(why) = crate::ws::land_check::push_check(root, target, &sha, &theirs) {
                return ("stuck", format!("{target} not pushed: {why}"));
            }
            let r = net(root, &["push", "--quiet", remote, &format!("{sha}:{local}")]);
            if !r.ok() {
                return ("error", format!("push of {target} to {remote} failed: {}", last_line(&r)));
            }
            ("pushed", format!("pushed {target} {} → {remote}", short(Some(&sha))))
        }
        _ => {
            let ahead = ahead_count(root, &local, &theirs);
            let behind = ahead_count(root, &theirs, &local);
            ("diverged", format!(
                "{target} and {remote}/{target} have diverged ({ahead} commit(s) only here, {behind} only on {remote}); nothing pushed. Bring them together on {target} in {} (`git pull --rebase {remote} {target}`, or merge {remote}/{target}), then rerun",
                root.display()
            ))
        }
    }
}

/// Push the tags on what `remote/target` holds now (dry run: on local `target`, which would be pushed).
fn push_tags(root: &Path, target: &str, remote: &str, dry_run: bool) -> (bool, String) {
    let r = net(root, &["ls-remote", "--tags", "--refs", remote]);
    if !r.ok() {
        return (false, format!("listing {remote}'s tags failed: {}", last_line(&r)));
    }
    let theirs: Vec<String> = r
        .stdout
        .lines()
        .filter_map(|l| l.split_once('\t').map(|(_, n)| n.strip_prefix("refs/tags/").unwrap_or(n).to_string()))
        .collect();
    let tip = if dry_run { format!("refs/heads/{target}") } else { format!("refs/remotes/{remote}/{target}") };
    let mine = git(root, &["tag", "--merged", &tip]).unwrap_or_default();
    let mut missing: Vec<String> = mine.split_whitespace().filter(|t| !theirs.iter().any(|x| x == t)).map(str::to_string).collect();
    missing.sort();
    missing.dedup();
    if missing.is_empty() {
        return (true, format!("{remote} has every tag on {target}"));
    }
    if dry_run {
        return (true, format!("would push {} tag(s): {}", missing.len(), missing.join(", ")));
    }
    let refs: Vec<String> = missing.iter().map(|t| format!("refs/tags/{t}:refs/tags/{t}")).collect();
    let mut args = vec!["push", "--quiet", remote];
    args.extend(refs.iter().map(String::as_str));
    let r = net(root, &args);
    if !r.ok() {
        return (false, format!("pushing tags failed: {}", last_line(&r)));
    }
    (true, format!("pushed {} tag(s): {}", missing.len(), missing.join(", ")))
}

/// Update `remote/target` alone. Origin lacking the branch is fine (the push creates it).
fn fetch_target(root: &Path, target: &str, remote: &str) -> Result<(), String> {
    let spec = format!("+refs/heads/{target}:refs/remotes/{remote}/{target}");
    let r = net(root, &["fetch", "--quiet", "--no-tags", remote, &spec]);
    if r.ok() {
        return Ok(());
    }
    if r.stderr.contains("couldn't find remote ref") {
        run_git(root, &["update-ref", "-d", &format!("refs/remotes/{remote}/{target}")]);
        return Ok(());
    }
    Err(format!("fetching {remote}/{target} failed: {}", last_line(&r)))
}

fn push(top: &Path, remote: &str, tags: bool, dry_run: bool) -> i32 {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let target = integration(&root);
    if !has_remote(&root, remote) {
        eprintln!("kit push: no remote {}", crate::core::pyrepr(remote));
        return 2;
    }
    let (no_push, gate) = epic_gate(&root);
    if no_push {
        eprintln!(
            "kit push: {}'s {target} moves only by pull request, and no epic is active: `kit epic start KEY` (or --new SUMMARY), land the work there, then kit push",
            repo::name_of(&root)
        );
        return 2;
    }
    if let Some(g) = &gate {
        // The epic's commits are judged against origin's main, so fetch that too.
        if let Err(e) = fetch_target(&root, &g.home, remote) {
            eprintln!("kit push: {e}");
            return 1;
        }
    }
    if let Err(e) = fetch_target(&root, &target, remote) {
        eprintln!("kit push: {e}");
        return 1;
    }
    let (state, mut line) = sync_main(&root, &target, remote, dry_run, false, gate.as_ref());
    if matches!(state, "error" | "stuck" | "diverged") {
        eprintln!("kit push: {line}");
        return 1;
    }
    if state == "behind" {
        let at = rev(&root, &format!("refs/remotes/{remote}/{target}"));
        line = format!("{line}; {remote} already at {}", short(at.as_deref()));
        after_main_moved(&root);
    }
    println!("{line}");
    if gate.is_some() && !dry_run && matches!(state, "pushed" | "same") {
        println!("PR: {}", open_pr(&root));
    }
    if tags {
        let (ok, msg) = push_tags(&root, &target, remote, dry_run);
        if ok {
            println!("{msg}");
        } else {
            eprintln!("{msg}");
            return 1;
        }
    }
    0
}

// --- kit tidy -------------------------------------------------------------------------------

struct Tidy {
    root: PathBuf,
    target: String,
    remote: String,
    dry: bool,
    land: bool,
    local: bool,
    min_age: f64,
    here: PathBuf,
    theirs: String,
    /// The epic flow: work lands on the epic (target); main (home) only fast-forwards from origin.
    epic_flow: bool,
    home: String,
    home_theirs: String,
    no_push: bool,
    gate: Option<EpicGate>,
    removed_wt: Vec<String>,
    removed_br: Vec<String>,
    removed_remote: Vec<String>,
    landed: Vec<String>,
    unmerged: Vec<String>,
    dirty: Vec<String>,
    busy: Vec<String>,
    remote_left: Vec<String>,
    attention: bool,
    would_push: bool,
    procs: Option<HashMap<String, Vec<i32>>>,
}

fn say(step: &str, text: &str) {
    println!("{step}: {text}");
    let _ = std::io::stdout().flush();
}

impl Tidy {
    fn new(top: &Path, remote: &str, dry: bool, land: bool, local: bool, min_age: f64) -> Tidy {
        let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
        let target = integration(&root);
        let home = home_branch(&root);
        let (no_push, gate) = epic_gate(&root);
        Tidy {
            theirs: format!("refs/remotes/{remote}/{target}"),
            epic_flow: is_epic_flow(&root),
            home_theirs: format!("refs/remotes/{remote}/{home}"),
            home,
            no_push,
            gate,
            root,
            target,
            remote: remote.to_string(),
            dry,
            land,
            local,
            min_age,
            here: repo::resolve(&repo::cwd()),
            removed_wt: vec![],
            removed_br: vec![],
            removed_remote: vec![],
            landed: vec![],
            unmerged: vec![],
            dirty: vec![],
            busy: vec![],
            remote_left: vec![],
            attention: false,
            would_push: false,
            procs: None,
        }
    }

    fn would(&self, verb: &str) -> String {
        if self.dry {
            format!("would {verb}")
        } else if verb.ends_with('e') {
            format!("{verb}d")
        } else {
            format!("{verb}ed")
        }
    }

    /// {cwd: [pid]} of every process but this one's own line, terminals included.
    fn processes(&mut self) -> &HashMap<String, Vec<i32>> {
        if self.procs.is_none() {
            let table = process_table();
            let mine = own_line(&table);
            let mut m: HashMap<String, Vec<i32>> = HashMap::new();
            for (pid, p) in &table {
                if !mine.contains(pid) && !p.zombie {
                    if let Some(c) = &p.cwd {
                        m.entry(c.clone()).or_default().push(*pid);
                    }
                }
            }
            self.procs = Some(m);
        }
        self.procs.as_ref().expect("filled")
    }

    fn why_busy(&mut self, path: &Path, branch: Option<&str>, marks: &HashMap<String, Activity>, fresh: bool) -> Option<String> {
        if self.here.starts_with(path) {
            return Some("you're in it".into());
        }
        if is_working(marker(marks, path)) {
            return Some("an agent is working in it".into());
        }
        let real = repo::resolve(path).to_string_lossy().into_owned();
        let mut pids: Vec<i32> = self
            .processes()
            .iter()
            .filter(|(cwd, _)| *cwd == &real || cwd.starts_with(&format!("{real}/")))
            .flat_map(|(_, ps)| ps.iter().copied())
            .collect();
        pids.sort();
        if !pids.is_empty() {
            let list: Vec<String> = pids.iter().take(5).map(i32::to_string).collect();
            return Some(format!("process(es) {} run in it", list.join(", ")));
        }
        if fresh && worktree_age(path) < FRESH {
            let Some(b) = branch else {
                return Some("just created, no changes yet (an agent may be starting)".into());
            };
            let log = git(&self.root, &["reflog", "show", "--format=%H", &format!("refs/heads/{b}"), "--"]).unwrap_or_default();
            if log.lines().count() <= 1 {
                return Some("just created, no commit yet (an agent may be starting)".into());
            }
        }
        None
    }

    fn fetch(&mut self) -> bool {
        if self.local {
            say("fetch", "skipped (--local)");
            return false;
        }
        if !has_remote(&self.root, &self.remote) {
            say("fetch", &format!("skipped (no remote {})", self.remote));
            return false;
        }
        let r = net(&self.root, &["fetch", "--prune", "--quiet", &self.remote]);
        if !r.ok() {
            say("fetch", &format!("{} failed ({}); skipping the steps that need it", self.remote, last_line(&r)));
            self.attention = true;
            return false;
        }
        say("fetch", &format!("{} (--prune)", self.remote));
        true
    }

    fn sync(&mut self) -> &'static str {
        let (state, line) = sync_main(&self.root, &self.target, &self.remote, self.dry, self.no_push, self.gate.as_ref());
        self.would_push = state == "pushed";
        say(&self.target, &line);
        if matches!(state, "error" | "stuck" | "diverged") {
            self.attention = true;
        }
        if state == "pushed" && self.gate.is_some() && !self.dry {
            say("PR", &open_pr(&self.root));
        }
        if self.home != self.target && rev(&self.root, &format!("refs/heads/{}", self.home)).is_some() {
            let (h, line) = sync_main(&self.root, &self.home, &self.remote, self.dry, true, None);
            say(&self.home, &line);
            if matches!(h, "error" | "stuck" | "diverged") {
                self.attention = true;
            }
        }
        state
    }

    fn merged(&self, r: &str, onto: &str) -> Option<&'static str> {
        let reason = integrated(&self.root, r, onto);
        let name = r.rsplit('/').next().unwrap_or(r);
        if reason == Some("no_added_changes") && is_epic_branch(&self.root, name) && ahead_count(&self.root, r, onto) != 0 {
            return None;
        }
        reason
    }

    fn worktrees(&mut self) {
        let root = self.root.clone();
        let target = self.target.clone();
        if !self.dry {
            run_git(&root, &["worktree", "prune"]);
        }
        let marks = activity(&root);
        let (mut done, mut left): (Vec<String>, Vec<String>) = (vec![], vec![]);
        for w in worktrees(&root) {
            let path = w.path.clone();
            if path == root || !path.is_dir() || w.branch.as_deref() == Some(target.as_str()) || !repo::is_agent_worktree(&root, &path) {
                continue;
            }
            let name = w.branch.clone().unwrap_or_else(|| repo::name_of(&path));
            if w.jj.is_some() && !w.locked {
                self.workspace(&w, &marks, &mut done, &mut left);
                continue;
            }
            let Some(branch) = w.branch.clone().filter(|_| !w.locked) else {
                left.push(format!("{name} (kept: {})", if w.locked { "locked" } else { "detached HEAD" }));
                self.unmerged.push(name);
                continue;
            };
            if is_dirty(&path) {
                self.dirty.push(name.clone());
                left.push(format!("{name} (dirty, untouched)"));
                continue;
            }
            let reason = if self.epic_flow && is_epic_branch(&self.root, &branch) {
                // Another epic's worktree: gone only once origin's main has it, never landed here.
                let reason = if rev(&root, &self.home_theirs).is_some() {
                    self.merged(&format!("refs/heads/{branch}"), &self.home_theirs)
                } else {
                    None
                };
                if reason.is_none() {
                    self.unmerged.push(name.clone());
                    left.push(format!("{name} (epic, not in {}/{})", self.remote, self.home));
                    continue;
                }
                reason
            } else {
                self.merged(&format!("refs/heads/{branch}"), &target)
            };
            let busy = self.why_busy(&path, Some(&branch), &marks, true);
            if let Some(reason) = reason {
                if let Some(b) = busy {
                    self.busy.push(name.clone());
                    left.push(format!("{name} (merged; kept: {b})"));
                } else if worktree_age(&path) < self.min_age {
                    self.busy.push(name.clone());
                    left.push(format!("{name} (merged; kept: younger than --min-age)"));
                } else {
                    self.remove(&path, &branch, reason, &mut done, &mut left, true);
                }
                continue;
            }
            let n = ahead_count(&root, &branch, &target);
            if !self.land {
                self.unmerged.push(name.clone());
                left.push(format!("{name} (↑{n})"));
            } else if let Some(b) = busy {
                self.busy.push(name.clone());
                left.push(format!("{name} (↑{n}; not landed: {b})"));
            } else if !run_git(&root, &["merge-tree", "--write-tree", &target, &branch]).ok() {
                self.unmerged.push(name.clone());
                self.attention = true;
                left.push(format!("{name} (↑{n}; conflicts with {target}, not landed)"));
            } else if self.dry {
                self.landed.push(name.clone());
                done.push(format!("would land {name} (↑{n})"));
            } else {
                self.land_one(&path, &branch, n, &mut done, &mut left);
            }
        }
        let all: Vec<String> = done.into_iter().chain(left).collect();
        say("worktrees", if all.is_empty() { "none".into() } else { all.join(" · ") }.as_str());
    }

    fn workspace(&mut self, w: &Worktree, marks: &HashMap<String, Activity>, done: &mut Vec<String>, left: &mut Vec<String>) {
        let root = self.root.clone();
        let path = w.path.clone();
        let (target, missing) = ws_target(&root, w, &self.target);
        let ws_name = w.jj.clone().unwrap_or_default();
        let name = format!("{ws_name}@{}", if target != self.target { format!(" → {target}") } else { String::new() });
        if let Some(m) = missing {
            self.unmerged.push(name.clone());
            self.attention = true;
            left.push(format!("{name} (kept: its land target {m} is not a bookmark)"));
            return;
        }
        if is_dirty(&path) {
            self.dirty.push(name.clone());
            left.push(format!("{name} (uncommitted edits, untouched)"));
            return;
        }
        let work = jj_pending(&root, w, &target);
        let n = work.len();
        let busy = self.why_busy(&path, None, marks, n == 0);
        if n == 0 {
            if let Some(b) = busy {
                self.busy.push(name.clone());
                left.push(format!("{name} (merged; kept: {b})"));
            } else if worktree_age(&path) < self.min_age {
                self.busy.push(name.clone());
                left.push(format!("{name} (merged; kept: younger than --min-age)"));
            } else {
                self.remove(&path, &name, "no_pending_changes", done, left, false);
            }
            return;
        }
        let conflicted = work.iter().any(|c| c.conflict)
            || w.jj_commit.as_deref().is_some_and(|c| !run_git(&root, &["merge-tree", "--write-tree", &target, c]).ok());
        if !self.land {
            self.unmerged.push(name.clone());
            left.push(format!("{name} (↑{n})"));
        } else if let Some(b) = busy {
            self.busy.push(name.clone());
            left.push(format!("{name} (↑{n}; not landed: {b})"));
        } else if conflicted {
            self.unmerged.push(name.clone());
            self.attention = true;
            left.push(format!("{name} (↑{n}; conflicts with {target}, not landed)"));
        } else if self.dry {
            self.landed.push(name.clone());
            done.push(format!("would land {name} (↑{n})"));
        } else {
            let opts = MergeOpts { branch: Some(ws_name), cwd: Some(self.here.clone()), ..Default::default() };
            let (code, text) = run_merge_captured(&root, &opts);
            if code == 0 {
                self.landed.push(name.clone());
                if !path.exists() {
                    self.removed_wt.push(name.clone());
                }
                done.push(format!("landed {name} (↑{n})"));
                return;
            }
            self.unmerged.push(name.clone());
            self.attention = true;
            let first = first_line(&text).unwrap_or_else(|| format!("exit {code}"));
            left.push(format!("{name} (↑{n}; landing failed: {first}; `jj op log` / `jj undo` in {})", path.display()));
        }
    }

    fn remove(&mut self, path: &Path, branch: &str, reason: &str, done: &mut Vec<String>, left: &mut Vec<String>, branch_ref: bool) {
        if self.dry {
            self.removed_wt.push(branch.into());
            if branch_ref {
                self.removed_br.push(branch.into());
            }
            done.push(format!("would remove {branch} ({reason})"));
            return;
        }
        let mut log: Vec<u8> = Vec::new();
        if !remove_worktree(&self.root, path, &mut log) {
            self.attention = true;
            left.push(format!("{branch} (removal failed: {})", String::from_utf8_lossy(&log).trim()));
            return;
        }
        self.removed_wt.push(branch.into());
        if branch_ref && rev(&self.root, &format!("refs/heads/{branch}")).is_none() {
            self.removed_br.push(branch.into());
        }
        done.push(format!("removed {branch} ({reason})"));
    }

    /// kit merge, abandoned cleanly on a conflict: the branch is put back exactly as it was.
    fn land_one(&mut self, path: &Path, branch: &str, n: i64, done: &mut Vec<String>, left: &mut Vec<String>) {
        let opts = MergeOpts { branch: Some(branch.into()), cwd: Some(self.here.clone()), ..Default::default() };
        let root = self.root.clone();
        self.land_with(path, branch, n, done, left, || run_merge_captured(&root, &opts));
    }

    /// [`Tidy::land_one`] with the merge given: (exit code, its output).
    fn land_with(&mut self, path: &Path, branch: &str, n: i64, done: &mut Vec<String>, left: &mut Vec<String>, merge: impl FnOnce() -> (i32, String)) {
        let orig = rev(path, "HEAD").unwrap_or_default();
        let (code, text) = merge();
        if code == 0 {
            self.landed.push(branch.into());
            if !path.exists() {
                self.removed_wt.push(branch.into());
            }
            if rev(&self.root, &format!("refs/heads/{branch}")).is_none() {
                self.removed_br.push(branch.into());
            }
            done.push(format!("landed {branch} (↑{n})"));
            return;
        }
        run_git(path, &["rebase", "--abort"]); // kit merge leaves a conflicted rebase open
        let tree = |r: &str| git(path, &["rev-parse", &format!("{r}^{{tree}}")]);
        if rev(path, "HEAD").as_deref() != Some(orig.as_str()) && tree("HEAD") == tree(&orig) && !is_dirty(path) {
            run_git(path, &["reset", "-q", "--keep", &orig]); // undo the squash: same files, original commits
        }
        self.unmerged.push(branch.into());
        self.attention = true;
        let first = first_line(&text).unwrap_or_else(|| format!("exit {code}"));
        left.push(format!("{branch} (↑{n}; landing failed, left as it was: {first})"));
    }

    fn branches(&mut self) {
        let root = self.root.clone();
        let target = self.target.clone();
        let checked_out: Vec<String> = worktrees(&root).into_iter().filter_map(|w| w.branch).collect();
        let (mut done, mut left): (Vec<String>, Vec<String>) = (vec![], vec![]);
        let refs = git(&root, &["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).unwrap_or_default();
        for b in refs.split_whitespace() {
            if b == target || checked_out.iter().any(|c| c == b) {
                continue;
            }
            let reason = self.merged(&format!("refs/heads/{b}"), &target);
            if let (Some(reason), false) = (reason, protected(b)) {
                let sha = rev(&root, &format!("refs/heads/{b}"));
                if !self.dry {
                    let r = run_git(&root, &["branch", "-D", b]);
                    if !r.ok() {
                        self.attention = true;
                        left.push(format!("{b} (delete failed: {})", last_line(&r)));
                        continue;
                    }
                }
                self.removed_br.push(b.into());
                done.push(format!("{} {b} ({reason}, was {})", self.would("delete"), short(sha.as_deref())));
            } else if reason.is_none() {
                let n = ahead_count(&root, &format!("refs/heads/{b}"), &target);
                let unique = git(&root, &["rev-list", "-n1", &format!("refs/heads/{b}"), "--not", "--remotes", &target])
                    .is_some_and(|s| !s.is_empty());
                self.unmerged.push(b.into());
                left.push(format!("{b} (↑{n}{})", if unique { ", on no remote" } else { ", pushed" }));
            }
        }
        let all: Vec<String> = done.into_iter().chain(left).collect();
        say("branches", if all.is_empty() { "none".into() } else { all.join(" · ") }.as_str());
    }

    fn remote_branches(&mut self) {
        let root = self.root.clone();
        let remote = self.remote.clone();
        let theirs = if self.home != self.target {
            // Epic flow: merged means in origin's main, which only PRs move.
            self.home_theirs.clone()
        } else if self.dry && self.would_push {
            // Judge against what origin would hold after the push.
            format!("refs/heads/{}", self.target)
        } else {
            self.theirs.clone()
        };
        let head = git(&root, &["symbolic-ref", "-q", &format!("refs/remotes/{remote}/HEAD")]).unwrap_or_default();
        let head = head.strip_prefix(&format!("refs/remotes/{remote}/")).unwrap_or(&head).to_string();
        let mut doomed: Vec<(String, String, &'static str)> = Vec::new();
        let mut left: Vec<String> = Vec::new();
        let fmt = "%(refname)%09%(objectname)%09%(committerdate:short)%09%(symref)";
        let refs = git(&root, &["for-each-ref", &format!("--format={fmt}"), &format!("refs/remotes/{remote}/")]).unwrap_or_default();
        for line in refs.lines() {
            let mut f: Vec<&str> = line.split('\t').collect();
            f.resize(4, "");
            let (r, sha, date, symref) = (f[0], f[1], f[2], f[3]);
            let name = r.strip_prefix(&format!("refs/remotes/{remote}/")).unwrap_or(r);
            if !symref.is_empty() || name == "HEAD" || name == self.target || name == self.home || name == head || protected(name) {
                continue;
            }
            match self.merged(r, &theirs) {
                Some(reason) => doomed.push((name.into(), sha.into(), reason)),
                None => {
                    self.remote_left.push(name.into());
                    left.push(format!("{name} (↑{}, {date})", ahead_count(&root, r, &theirs)));
                }
            }
        }
        let mut done: Vec<String> = Vec::new();
        if !doomed.is_empty() && !self.dry {
            let mut args: Vec<String> = vec!["push".into(), "--porcelain".into()];
            args.extend(doomed.iter().map(|(n, s, _)| format!("--force-with-lease=refs/heads/{n}:{s}")));
            args.push(remote.clone());
            args.extend(doomed.iter().map(|(n, _, _)| format!(":refs/heads/{n}")));
            let argv: Vec<&str> = args.iter().map(String::as_str).collect();
            let r = net(&root, &argv);
            let deleted: Vec<String> = r
                .stdout
                .lines()
                .filter(|l| l.starts_with("-\t"))
                .filter_map(|l| l.split('\t').nth(1).map(|x| x.strip_prefix(":refs/heads/").unwrap_or(x).to_string()))
                .collect();
            for (n, _, reason) in &doomed {
                if deleted.contains(n) {
                    self.removed_remote.push(n.clone());
                    done.push(format!("deleted {n} ({reason})"));
                } else {
                    self.attention = true;
                    left.push(format!("{n} (delete refused: it moved since the fetch, or {})", last_line(&r)));
                }
            }
        } else {
            for (n, _, reason) in &doomed {
                self.removed_remote.push(n.clone());
                done.push(format!("would delete {n} ({reason})"));
            }
        }
        let all: Vec<String> = done.into_iter().chain(left).collect();
        say(&remote, if all.is_empty() { "no other branches".into() } else { all.join(" · ") }.as_str());
    }

    fn main_label(&self, fetched: bool) -> String {
        let t = &self.target;
        let sha = short(rev(&self.root, &format!("refs/heads/{t}")).as_deref());
        if !fetched {
            let why = if self.local { "--local".to_string() } else { format!("{} not checked", self.remote) };
            return format!("{t} {sha} ({why})");
        }
        let local = format!("refs/heads/{t}");
        match relation(&self.root, &local, &self.theirs) {
            "same" => format!("{t}={} {sha}", self.remote),
            "missing" => format!("{t} {sha} (not on {})", self.remote),
            "diverged" => format!("{t} {sha} diverged from {}", self.remote),
            rel => {
                let (n, arrow) = if rel == "ahead" {
                    (ahead_count(&self.root, &local, &self.theirs), '↑')
                } else {
                    (ahead_count(&self.root, &self.theirs, &local), '↓')
                };
                format!("{t} {sha} {arrow}{n} {}", self.remote)
            }
        }
    }

    fn run(&mut self) -> i32 {
        let start = rev(&self.root, &format!("refs/heads/{}", self.target));
        let fetched = self.fetch();
        let (mut can_push, mut remote_ok) = (fetched, fetched);
        if fetched {
            let state = self.sync();
            remote_ok = state != "diverged" && state != "error";
            can_push = matches!(state, "same" | "behind" | "pushed");
        } else {
            say(&self.target, "not compared with a remote");
        }
        self.worktrees();
        self.branches();
        let moved = rev(&self.root, &format!("refs/heads/{}", self.target)) != start;
        if !self.landed.is_empty() && can_push && !self.dry {
            let (state, line) = sync_main(&self.root, &self.target, &self.remote, false, self.no_push, self.gate.as_ref());
            say(&self.target, &line);
            if state != "same" && state != "pushed" {
                self.attention = true;
            } else if state == "pushed" && self.gate.is_some() {
                say("PR", &open_pr(&self.root));
            }
        }
        let judge = if self.home != self.target { &self.home_theirs } else { &self.theirs };
        if remote_ok && rev(&self.root, judge).is_some() {
            self.remote_branches();
        } else if fetched {
            say(&self.remote, &format!("skipped ({} is not in step with {})", self.target, self.remote));
        }
        if moved && !self.dry {
            after_main_moved(&self.root);
        }
        self.summary(fetched);
        i32::from(self.attention)
    }

    fn summary(&self, fetched: bool) {
        let w = if self.dry { "would remove" } else { "removed" };
        let first = if self.dry {
            format!("{} {}", self.target, short(rev(&self.root, &format!("refs/heads/{}", self.target)).as_deref()))
        } else {
            self.main_label(fetched)
        };
        let mut parts = vec![
            first,
            format!(
                "{w} {}, {}, {} remote",
                plural(self.removed_wt.len(), "worktree"),
                plural(self.removed_br.len(), "branch"),
                self.removed_remote.len()
            ),
        ];
        if !self.landed.is_empty() {
            let verb = if self.dry { "would land" } else { "landed" };
            parts.push(format!("{verb} {} ({})", self.landed.len(), self.landed.join(", ")));
        }
        let mut left = Vec::new();
        if !self.unmerged.is_empty() {
            left.push(format!("{} unmerged ({})", self.unmerged.len(), self.unmerged.join(", ")));
        }
        if !self.remote_left.is_empty() {
            left.push(format!("{} unmerged on {} ({})", self.remote_left.len(), self.remote, self.remote_left.join(", ")));
        }
        if !left.is_empty() {
            parts.push(format!("left: {}", left.join(", ")));
        }
        if !self.dirty.is_empty() {
            parts.push(format!("{} dirty ({})", self.dirty.len(), self.dirty.join(", ")));
        }
        if !self.busy.is_empty() {
            parts.push(format!("{} in use ({})", self.busy.len(), self.busy.join(", ")));
        }
        println!("tidy{}: {}", if self.dry { " (dry run)" } else { "" }, parts.join(" · "));
    }
}

/// kit merge in-process, its stdout and stderr captured into one text (in the order written).
fn run_merge_captured(root: &Path, opts: &MergeOpts) -> (i32, String) {
    let buf = std::cell::RefCell::new(Vec::new());
    struct Shared<'a>(&'a std::cell::RefCell<Vec<u8>>);
    impl Write for Shared<'_> {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.borrow_mut().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let code = merge(root, opts, &mut Shared(&buf), &mut Shared(&buf));
    let text = String::from_utf8_lossy(&buf.borrow()).into_owned();
    (code, text)
}

fn first_line(text: &str) -> Option<String> {
    text.trim().lines().find(|l| !l.trim().is_empty()).map(str::to_string)
}

/// The flags each command takes.
#[derive(Debug, Default, PartialEq)]
struct Flags {
    remote: String,
    tags: bool,
    dry_run: bool,
    land: bool,
    local: bool,
    min_age: String,
    help: bool,
}

/// `kit push`'s and `kit tidy`'s usage lines.
fn usage(cmd: &str) -> String {
    if cmd == "push" {
        "usage: kit push [-h] [--remote REMOTE] [--tags] [--dry-run]".into()
    } else {
        "usage: kit tidy [-h] [--remote REMOTE] [--dry-run] [--land] [--local] [--min-age MIN_AGE]".into()
    }
}

/// `kit push -h` / `kit tidy -h`.
fn help(cmd: &str) -> String {
    let opts = if cmd == "push" {
        "  --tags           also push tags on main that the remote lacks\n  --dry-run"
    } else {
        "  --dry-run          show what it would do; change nothing\n  --land             land clean unmerged worktrees (kit merge) first\n  --local            don't fetch, push or touch the remote\n  --min-age MIN_AGE  keep merged worktrees younger than this (30m, 2h, 1d)"
    };
    format!(
        "{}\n\nkit tidy, kit push: land and clear finished work, keep main and origin in step, from any checkout.\n\noptions:\n  -h, --help         show this help message and exit\n  --remote REMOTE\n{opts}",
        usage(cmd)
    )
}

/// The flags, or argparse's complaint (`kit X: error: ...`, exit 2).
fn parse(cmd: &str, args: &[String]) -> Result<Flags, String> {
    let mut f = Flags { remote: "origin".into(), min_age: "0".into(), ..Default::default() };
    let mut i = 0;
    let mut unknown: Vec<&str> = Vec::new();
    while i < args.len() {
        let a = args[i].as_str();
        let (flag, inline) = match a.split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k, Some(v.to_string())),
            _ => (a, None),
        };
        let value = |i: &mut usize| -> Result<String, String> {
            if let Some(v) = &inline {
                return Ok(v.clone());
            }
            let v = args.get(*i + 1).filter(|v| !v.starts_with('-')).ok_or_else(|| format!("argument {flag}: expected one argument"))?.clone();
            *i += 1;
            Ok(v)
        };
        match (cmd, flag) {
            (_, "-h" | "--help") => f.help = true,
            (_, "--remote") => f.remote = value(&mut i)?,
            (_, "--dry-run") if inline.is_none() => f.dry_run = true,
            ("push", "--tags") if inline.is_none() => f.tags = true,
            ("tidy", "--land") if inline.is_none() => f.land = true,
            ("tidy", "--local") if inline.is_none() => f.local = true,
            ("tidy", "--min-age") => f.min_age = value(&mut i)?,
            _ => unknown.push(a),
        }
        i += 1;
    }
    if !unknown.is_empty() && !f.help {
        return Err(format!("unrecognized arguments: {}", unknown.join(" ")));
    }
    Ok(f)
}

pub fn run(cmd: &str, args: &[String]) -> Outcome {
    let flags = match parse(cmd, args) {
        Ok(f) if f.help => {
            println!("{}", help(cmd));
            return Outcome::Exit(0);
        }
        Ok(f) => f,
        Err(e) => return crate::help::usage_error(&format!("kit {cmd}"), &usage(cmd), &e),
    };
    let Some(top) = toplevel_here() else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    if cmd == "push" {
        return Outcome::Exit(push(&top, &flags.remote, flags.tags, flags.dry_run));
    }
    let min_age = match parse_age(&flags.min_age) {
        Ok(s) => s as f64,
        Err(e) => {
            eprintln!("kit tidy: {e}");
            return Outcome::Exit(2);
        }
    };
    Outcome::Exit(Tidy::new(&top, &flags.remote, flags.dry_run, flags.land, flags.local, min_age).run())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words() {
        assert_eq!(plural(1, "worktree"), "1 worktree");
        assert_eq!(plural(0, "branch"), "0 branches");
        assert_eq!(plural(2, "worktree"), "2 worktrees");
        assert_eq!(short(Some("0123456789")), "0123456");
        assert_eq!(short(None), "");
        assert!(protected("release-1.2") && protected("dev") && !protected("feature") && !protected("mainline"));
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git")
            .args(["-c", "user.name=kit test", "-c", "user.email=kit@test.invalid", "-c", "advice.detachedHead=false"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
        std::fs::write(dir.join(file), text).unwrap();
        git_ok(dir, &["add", file]);
        git_ok(dir, &["commit", "-q", "-m", msg]);
        git_ok(dir, &["rev-parse", "HEAD"])
    }

    /// merge-tree is clean but kit merge's rebase still stops (its squash then rebase conflicts):
    /// tidy aborts the rebase and puts the branch back on its own commits.
    #[test]
    fn a_hidden_rebase_conflict_puts_the_branch_back() {
        let t = crate::core::sys::TempDir::new("kit-tidy-").unwrap();
        let root = std::fs::canonicalize(&t.0).unwrap().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        git_ok(&root, &["init", "-q", "-b", "main"]);
        commit(&root, "f", "a\n", "initial");
        let bad = root.join(".worktrees/bad");
        git_ok(&root, &["worktree", "add", "-q", "-b", "worktree-bad", &bad.to_string_lossy(), "main"]);
        commit(&bad, "bad.txt", "bad\n", "add bad");
        let tip = commit(&bad, "f", "theirs\n", "edit f");
        let mut tidy = Tidy::new(&root, "origin", false, true, true, 0.0);
        let (mut done, mut left) = (Vec::new(), Vec::new());
        let mut calls = 0;
        tidy.land_with(&bad, "worktree-bad", 2, &mut done, &mut left, || {
            calls += 1;
            git_ok(&bad, &["reset", "-q", "--soft", "HEAD~2"]);
            git_ok(&bad, &["commit", "-q", "-m", "squashed"]);
            commit(&root, "f", "ours\n", "main moves");
            git_ok(&bad, &["rebase", "-q", "main"]);
            (1, "kit merge: conflict in f".into())
        });
        assert_eq!(calls, 1);
        assert_eq!(git_ok(&bad, &["rev-parse", "HEAD"]), tip, "the branch is on its own commits again");
        assert!(!git_ok(&bad, &["status"]).contains("rebase"));
        assert_eq!(tidy.unmerged, ["worktree-bad"]);
        assert!(done.is_empty());
        assert_eq!(left, ["worktree-bad (↑2; landing failed, left as it was: kit merge: conflict in f)"]);
    }

    /// kit push fast-forwarding main in a jj main checkout whose HEAD jj detached (its `@` on top of
    /// main): jj moves main and takes `@` along, rather than a bare update-ref leaving `@` behind.
    #[test]
    fn fast_forward_takes_a_detached_jj_main_checkout_along() {
        use crate::core::repo::testrepo;
        let (_t, root) = testrepo::repo("kit-tidy-jj-");
        if !testrepo::colocate(&root, true) {
            return; // no jj installed
        }
        assert!(repo::detached_at(&root).is_some(), "jj detached HEAD");
        assert_eq!(holder_of(&root, "main").as_deref(), Some(root.as_path()));
        assert_eq!(holder_of(&root, "other"), None);
        let next = testrepo::git(&root, &["commit-tree", "main^{tree}", "-p", "main", "-m", "from origin"]);
        testrepo::git(&root, &["update-ref", "refs/remotes/origin/main", &next]);
        fast_forward(&root, "main", "refs/remotes/origin/main", false).unwrap();
        assert_eq!(rev(&root, "refs/heads/main").as_deref(), Some(next.as_str()));
        assert_eq!(rev(&root, "HEAD").as_deref(), Some(next.as_str()), "the working copy is on top of the new main");
        assert!(repo::on_branch(&root, "main"));
        assert!(!is_dirty(&root));
    }

    #[test]
    fn flags() {
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(parse("tidy", &v(&["--land", "--min-age", "1d"])).unwrap().min_age, "1d");
        assert_eq!(parse("push", &v(&["--remote=up", "--tags"])).unwrap().remote, "up");
        assert_eq!(parse("push", &v(&["--land"])).unwrap_err(), "unrecognized arguments: --land");
        assert!(parse("tidy", &v(&["--tags"])).is_err());
        assert!(parse("tidy", &v(&["-h"])).unwrap().help);
        assert_eq!(parse("tidy", &v(&["--min-age"])).unwrap_err(), "argument --min-age: expected one argument");
        assert!(help("tidy").starts_with("usage: kit tidy"));
    }
}
