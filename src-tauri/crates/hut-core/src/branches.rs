// branches: Git's branches over a jj stack.
//
// jj has no current branch: a bookmark stays where it is when you commit, and
// a commit needs none. The Source control panel (ui/src/changesPanel.js) and
// the phone talk about branches, so this module supplies what git would: the
// branch each commit of the stack belongs to ([`segment`]), a commit that
// takes its branch along ([`commit`]), and a pull and a push for a stack of
// branches ([`pull`], [`push`]).
//
// The stack runs from `@` down to main. Each bookmark in it starts a branch,
// which holds the commits from there down to the next bookmark. Commits above
// the first bookmark belong to that first branch: they were made on it, by a
// jj that didn't move it. With no bookmark at all they are main's in the main
// checkout, and a branch with no name yet in a workspace.
//
// Fetching moves a bookmark that has no local commits of its own straight to
// where the remote has it, away from the stack that was built on it. So the
// branches are also recorded per workspace, with the change each one ended
// at (`<git dir>/conch/branches`), and a bookmark that went ahead of its
// recorded change is still the branch you're on, with commits to pull.
//
// A pushed commit that was rewritten here stays on the remote as the old
// version of the same change. Those are "replaced", not commits to pull.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::changes::{self, Change};
use crate::jj::{jj, quote, read, validate_push_name, NEEDS_BOOKMARK};
use crate::vcs::{self, IntegrationSource};
use crate::CoreError;

/// How long a merge waits for another landing in the repo.
const LOCK_WAIT: Duration = Duration::from_secs(20);

/// The steps [`grouped`] remembers for undo.
const MAX_STEPS: usize = 40;

/// The ends of branches the record keeps, older ones included: an undo goes
/// back to one.
const MAX_RECORD: usize = 80;

/// One branch of the stack, the top one first.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// None: a workspace's commits that no bookmark names yet.
    pub name: Option<String>,
    /// The repo's main branch.
    pub integration: bool,
    /// Its commits' change ids, newest first; never `@`'s.
    pub changes: Vec<String>,
    /// The remote has it.
    pub published: bool,
    /// Commits no remote branch has.
    pub ahead: usize,
    /// Commits on the remote that aren't here.
    pub incoming: usize,
    /// Commits on the remote that were rewritten here: a push replaces them.
    pub replaced: usize,
}

/// The branch the stack sits on.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Base {
    pub name: String,
    /// Its commits that aren't under the stack yet.
    pub incoming: usize,
}

/// A branch as [`segment`] finds it, before the remote is asked about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub name: Option<String>,
    pub integration: bool,
    pub changes: Vec<String>,
    /// The change the branch ends at: its newest commit, or `@` for a branch
    /// just made with nothing committed.
    pub tip: Option<String>,
}

/// The stack's rows (`@` first) as branches. `fallback`: the branch of
/// commits no bookmark names. `recorded`: bookmarks that moved away from the
/// change they are listed with.
pub fn segment(rows: &[Change], fallback: Option<&str>, integration: &str, recorded: &[(String, String)]) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    let mut loose: Vec<String> = Vec::new();
    for r in rows {
        let moved = recorded.iter().filter(|(_, tip)| *tip == r.change).map(|(n, _)| n);
        let name = r.bookmarks.iter().chain(moved).next();
        if let Some(name) = name {
            out.push(Segment {
                name: Some(name.clone()),
                integration: name == integration,
                changes: std::mem::take(&mut loose),
                tip: Some(r.change.clone()),
            });
        }
        if r.current {
            continue;
        }
        match out.last_mut() {
            Some(s) => s.changes.push(r.change.clone()),
            None => loose.push(r.change.clone()),
        }
    }
    if out.is_empty() {
        out.push(Segment {
            name: fallback.map(str::to_string),
            integration: fallback == Some(integration),
            changes: loose,
            tip: None,
        });
    }
    for s in &mut out {
        s.tip = s.changes.first().cloned().or(s.tip.take());
    }
    out
}

// --- the record ----------------------------------------------------------------------

fn state_file(root: &Path, name: &str) -> Option<PathBuf> {
    vcs::git_dir(root).map(|d| d.join("conch").join(name))
}

fn read_pairs(root: &Path, name: &str) -> Vec<(String, String)> {
    let text = state_file(root, name).and_then(|f| std::fs::read_to_string(f).ok()).unwrap_or_default();
    text.lines().filter_map(|l| l.split_once('\t')).map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

/// Best effort: without the record a fetched branch just reads as moved away.
fn write_pairs(root: &Path, name: &str, pairs: &[(String, String)]) {
    let Some(file) = state_file(root, name) else { return };
    let text: String = pairs.iter().map(|(a, b)| format!("{a}\t{b}\n")).collect();
    if std::fs::read_to_string(&file).unwrap_or_default() == text {
        return;
    }
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(file, text);
}

const RECORD: &str = "branches";

fn record(root: &Path, segments: &[Segment]) {
    let mut pairs = read_pairs(root, RECORD);
    for now in segments.iter().filter_map(|s| Some((s.name.clone()?, s.tip.clone()?))) {
        if !pairs.contains(&now) {
            pairs.push(now);
        }
    }
    let skip = pairs.len().saturating_sub(MAX_RECORD);
    write_pairs(root, RECORD, &pairs[skip..]);
}

fn bookmark(name: &str) -> String {
    format!("bookmarks(exact:{})", quote(name))
}

/// The recorded branches whose bookmark went on past the change they ended at.
fn moved_on(root: &Path, rows: &[Change]) -> Vec<(String, String)> {
    let mut all = read_pairs(root, RECORD);
    all.retain(|(name, tip)| {
        rows.iter().any(|r| r.change == *tip)
            && !rows.iter().any(|r| r.bookmarks.contains(name))
            && tip.bytes().all(|b| b.is_ascii_lowercase())
            && !read(root, &["log", "--no-graph", "-r", &format!("change_id({tip}) & ::{}", bookmark(name)), "-T", "\"1\""]).is_empty()
    });
    // One place each: the newest commit it is known to have ended at.
    let place = |tip: &str| rows.iter().position(|r| r.change == tip);
    all.sort_by_key(|(_, tip)| place(tip));
    let mut seen: Vec<String> = Vec::new();
    all.retain(|(name, _)| {
        let new = !seen.contains(name);
        seen.push(name.clone());
        new
    });
    all
}

/// The branch of commits no bookmark names: main in the main checkout, when
/// there is a main; none in a workspace.
fn fallback(root: &Path) -> (String, Option<String>) {
    let (main, source) = vcs::integration_source(root, false);
    let here = root.join(".jj/repo").is_dir()
        && source != IntegrationSource::Default
        && !read(root, &["log", "--no-graph", "-r", &bookmark(&main), "-T", "\"1\""]).is_empty();
    (main.clone(), here.then_some(main))
}

/// The stack's branches, the top one first; never empty.
pub fn segments(root: &Path, rows: &[Change]) -> Vec<Segment> {
    let (main, fallback) = fallback(root);
    let segs = segment(rows, fallback.as_deref(), &main, &moved_on(root, rows));
    record(root, &segs);
    segs
}

// --- against the remote ------------------------------------------------------------

/// The remote `name` tracks ("origin" preferred).
fn remote_of(root: &Path, name: &str) -> Option<String> {
    let out = read(
        root,
        &["bookmark", "list", "--tracked", "-T", r#"if(remote, remote ++ "\n")"#, &format!("exact:{}", quote(name))],
    );
    let all: Vec<&str> = out.lines().map(str::trim).filter(|r| !r.is_empty() && *r != "git").collect();
    all.iter().find(|r| **r == "origin").or(all.first()).map(|r| r.to_string())
}

fn at_remote(name: &str, remote: &str) -> String {
    format!("{}@{}", quote(name), quote(remote))
}

/// What a branch has elsewhere and `@` doesn't.
#[derive(Debug, Default)]
struct Elsewhere {
    remote: Option<String>,
    /// Commit ids to pull, newest first.
    incoming: Vec<String>,
    /// Old versions of commits rewritten here: commit id, and whether jj
    /// still shows it (a fetch brings one back into view).
    replaced: Vec<(String, bool)>,
}

/// `local`: also what the bookmark itself has (main, which other checkouts move).
fn elsewhere(root: &Path, name: &str, local: bool, rows: &[Change]) -> Elsewhere {
    let remote = remote_of(root, name);
    let mut from: Vec<String> = Vec::new();
    if let Some(r) = &remote {
        from.push(format!("::present({})", at_remote(name, r)));
    }
    if local {
        from.push(format!("::{}", bookmark(name)));
    }
    let mut out = Elsewhere { remote, ..Default::default() };
    if from.is_empty() {
        return out;
    }
    let revset = format!("({}) ~ ::@", from.join(" | "));
    let template = r#"change_id ++ "\t" ++ commit_id ++ "\t" ++ if(hidden, "1", "0") ++ "\n""#;
    for l in read(root, &["log", "--no-graph", "-n", "1000", "-r", &revset, "-T", template]).lines() {
        let f: Vec<&str> = l.split('\t').collect();
        let [change, commit, hidden] = f[..] else { continue };
        if hidden == "1" || rows.iter().any(|r| r.change == change) {
            out.replaced.push((commit.to_string(), hidden != "1"));
        } else {
            out.incoming.push(commit.to_string());
        }
    }
    out
}

/// What the panel shows of the branches, and of `base` under them.
pub fn describe(root: &Path, rows: &[Change], base: &str) -> (Vec<Branch>, Base) {
    let segs = segments(root, rows);
    let on_base = segs.iter().any(|s| s.name.as_deref() == Some(base));
    std::thread::scope(|scope| {
        let each: Vec<_> = segs
            .iter()
            .map(|s| {
                scope.spawn(move || {
                    let e = s.name.as_deref().map(|n| elsewhere(root, n, s.integration, rows)).unwrap_or_default();
                    let pushed = |id: &String| rows.iter().any(|r| r.change == *id && r.pushed);
                    Branch {
                        name: s.name.clone(),
                        integration: s.integration,
                        ahead: s.changes.iter().filter(|c| !pushed(c)).count(),
                        changes: s.changes.clone(),
                        published: e.remote.is_some(),
                        incoming: e.incoming.len(),
                        replaced: e.replaced.len(),
                    }
                })
            })
            .collect();
        let incoming = if on_base { 0 } else { elsewhere(root, base, true, rows).incoming.len() };
        let branches = each.into_iter().filter_map(|h| h.join().ok()).collect();
        (branches, Base { name: base.to_string(), incoming })
    })
}

/// The host `origin` is on ("github.com"), for the panel's header. A path
/// (a remote on this disk) is "local".
pub fn remote_host(root: &Path) -> Option<String> {
    let o = crate::git::run(root, &["config", "--get", "remote.origin.url"]).ok()?;
    host_of(o.stdout.trim())
}

/// `ssh://git@host:22/x`, `https://user@host/x` and `git@host:x` → `host`.
pub fn host_of(url: &str) -> Option<String> {
    if url.is_empty() {
        return None;
    }
    let rest = match url.split_once("://") {
        Some(("file", _)) => return Some("local".into()),
        Some((_, r)) => r.split('/').next().unwrap_or(""),
        None => match url.split_once(':') {
            Some((h, _)) if !h.contains('/') => h,
            _ => return Some("local".into()),
        },
    };
    let host = rest.rsplit('@').next().unwrap_or(rest);
    let host = if host.starts_with('[') { host } else { host.split(':').next().unwrap_or(host) };
    (!host.is_empty()).then(|| host.to_string())
}

// --- one step, whatever it takes ----------------------------------------------------

const STEPS: &str = "undo";

/// One step taken here, for undo: the operation it ended at, the one before
/// it, and what it was in a few words. A push has no `before`: undo stops there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub after: String,
    pub before: String,
    pub label: String,
}

/// The steps taken in this workspace, the oldest first.
pub fn steps(root: &Path) -> Vec<Step> {
    read_pairs(root, STEPS)
        .into_iter()
        .filter_map(|(after, rest)| {
            let (before, label) = rest.split_once('\t')?;
            Some(Step { after, before: before.into(), label: label.into() })
        })
        .collect()
}

pub fn write_steps(root: &Path, steps: &[Step]) {
    let skip = steps.len().saturating_sub(MAX_STEPS);
    let line = |s: &str| s.replace(['\t', '\n', '\r'], " ");
    let pairs: Vec<(String, String)> =
        steps[skip..].iter().map(|s| (s.after.clone(), format!("{}\t{}", s.before, line(&s.label)))).collect();
    write_pairs(root, STEPS, &pairs);
}

fn snapshot(root: &Path) -> Result<(), CoreError> {
    jj(root, &["log", "--no-graph", "-r", "@", "-T", ""]).map(drop)
}

fn op_id(root: &Path) -> String {
    read(root, &["op", "log", "--no-graph", "-n", "1", "-T", "id"]).trim().to_string()
}

/// Run `f`, whose jj commands are one step for undo, called `label`. Undo
/// covers only these: the operation log is the whole repo's, and has what kit
/// and other checkouts do too.
pub fn grouped<T>(root: &Path, label: &str, f: impl FnOnce() -> Result<T, CoreError>) -> Result<T, CoreError> {
    snapshot(root)?;
    let before = op_id(root);
    let out = f();
    let after = op_id(root);
    if before != after && !before.is_empty() {
        let mut all = steps(root);
        all.push(Step { after, before, label: label.into() });
        write_steps(root, &all);
    }
    out
}

/// A push went out: nothing before it can be undone.
pub fn pushed(root: &Path) {
    write_steps(root, &[Step { after: op_id(root), before: String::new(), label: "Pushed".into() }]);
}

/// Put each branch back on its newest commit, after an edit moved, split or
/// dropped the one it was on. `rows`: the stack before the edit. The other
/// half of a split newest commit is the branch's too, and so is what was
/// split off the working copy: that is a commit made on it.
pub fn settle(root: &Path, rows: &[Change], before: &[Segment]) -> Result<(), CoreError> {
    let now = changes::stack_rows(root)?;
    for s in before {
        let Some(name) = s.name.as_ref().filter(|n| rows.iter().any(|r| r.bookmarks.contains(n))) else { continue };
        let Some(mut at) = now.iter().position(|r| s.changes.contains(&r.change)) else { continue };
        let old = |id: &str| rows.iter().any(|r| !r.current && r.change == id);
        while at > 0 && !now[at - 1].current && !old(&now[at - 1].change) {
            at -= 1;
        }
        let top = &now[at];
        if !top.bookmarks.contains(name) && !top.divergent {
            jj(root, &["bookmark", "set", name, "-r", &top.commit, "--allow-backwards"])?;
        }
    }
    segments(root, &changes::stack_rows(root)?);
    Ok(())
}

/// The steps the next undos take back, the last one first, up to a push.
pub fn undoable(root: &Path) -> Vec<Step> {
    steps(root).into_iter().rev().take_while(|s| !s.before.is_empty()).collect()
}

// --- commit ----------------------------------------------------------------------------

/// Commit with `args` (`crate::jj::commit_args`) and take the branch along.
/// Says so when the branch couldn't follow (main moved on elsewhere).
pub fn commit(root: &Path, args: &[&str], subject: &str, amend: bool) -> Result<Option<String>, CoreError> {
    let rows = changes::stack_rows(root)?;
    let top = segments(root, &rows).into_iter().next();
    let label = if amend { "Amended the last commit".to_string() } else { format!("Committed “{subject}”") };
    grouped(root, &label, || {
        let name = top.as_ref().and_then(|s| s.name.clone()).filter(|_| !amend);
        // One operation when jj moves the branch itself; `follow` checks.
        let advance = name.as_deref().filter(|n| !n.contains(['"', '\'', '\\'])).map(|n| {
            format!("--config=experimental-advance-branches.enabled-branches=['exact:{n}']")
        });
        let mut all: Vec<&str> = advance.iter().map(String::as_str).collect();
        all.extend_from_slice(args);
        jj(root, &all)?;
        follow_review(root, &rows, amend);
        let note = name.as_deref().and_then(|n| follow(root, n));
        segments(root, &changes::stack_rows(root)?);
        Ok(note)
    })
}

/// The working copy's marks and notes go with its edits: into the commit an
/// amend added them to, or to the working copy they were left in.
fn follow_review(root: &Path, rows: &[Change], amend: bool) {
    let Some(at) = rows.iter().find(|r| r.current) else { return };
    let to = if amend {
        rows.iter().find(|r| !r.current).map(|r| r.change.clone())
    } else {
        Some(read(root, &["log", "--no-graph", "-r", "@", "-T", "change_id"])).filter(|id| !id.is_empty())
    };
    if let Some(to) = to {
        crate::review::follow(root, &at.change, &to);
    }
}

/// Move `name` up to `@-`, when it isn't there.
fn follow(root: &Path, name: &str) -> Option<String> {
    let there = read(root, &["log", "--no-graph", "-r", &format!("@- & {}", bookmark(name)), "-T", "\"1\""]);
    if !there.is_empty() {
        return None;
    }
    jj(root, &["bookmark", "move", &format!("exact:{}", quote(name)), "--to", "@-"])
        .err()
        .map(|_| format!("{name} has moved on: pull to put this commit on top of it"))
}

// --- pull --------------------------------------------------------------------------------

/// Fetch, then put the stack on top of what came: each branch's own commits
/// first, the lowest branch first, then main's.
pub fn pull(root: &Path) -> Result<String, CoreError> {
    let (_, base) = changes::base_of(root);
    // Recorded before the fetch moves any of them.
    segments(root, &changes::stack_rows(root)?);
    grouped(root, "Pulled", || {
        crate::jj::fetch(root)?;
        let mut said: Vec<String> = Vec::new();
        let names: Vec<(String, bool)> = segments(root, &changes::stack_rows(root)?)
            .into_iter()
            .rev()
            .filter_map(|s| Some((s.name?, s.integration)))
            .collect();
        for (name, integration) in &names {
            let n = pull_branch(root, name, *integration)?;
            if n > 0 {
                said.push(format!("{} from {name}", commits(n)));
            }
        }
        if !names.iter().any(|(n, _)| *n == base) {
            let n = pull_base(root, &base)?;
            if n > 0 {
                said.push(format!("{} from {base}", commits(n)));
            }
        }
        let rows = changes::stack_rows(root)?;
        segments(root, &rows);
        if said.is_empty() {
            return Ok("Already up to date".into());
        }
        let said = format!("Pulled {}", said.join(" and "));
        Ok(match rows.iter().filter(|r| r.conflict && !r.current).count() {
            0 => said,
            n => format!("{said}. {} to fix", if n == 1 { "1 conflict".into() } else { format!("{n} conflicts") }),
        })
    })
}

fn commits(n: usize) -> String {
    if n == 1 { "1 commit".into() } else { format!("{n} commits") }
}

/// Bring one branch's new commits under the stack; how many there were.
fn pull_branch(root: &Path, name: &str, integration: bool) -> Result<usize, CoreError> {
    let rows = changes::stack_rows(root)?;
    let segs = segments(root, &rows);
    let Some(seg) = segs.iter().find(|s| s.name.as_deref() == Some(name)) else { return Ok(0) };
    let e = elsewhere(root, name, integration, &rows);
    if e.incoming.is_empty() {
        return Ok(0);
    }
    let set = |rev: &str| {
        jj(root, &["bookmark", "set", name, "-r", rev, "--allow-backwards"]).map(drop)
    };
    let incoming = e.incoming.join(" | ");
    let tip = seg.tip.as_deref().and_then(|t| rows.iter().find(|r| r.change == t));
    match tip.filter(|_| !e.replaced.is_empty()) {
        // Theirs sits on the old version of a commit rewritten here: move
        // theirs onto the new one, or both versions would be in the stack.
        Some(tip) => {
            jj(root, &["rebase", "-s", &format!("roots({incoming})"), "--insert-after", &tip.commit])?;
            for (old, _) in e.replaced.iter().filter(|(_, shown)| *shown) {
                jj(root, &["abandon", "--retain-bookmarks", old])?;
            }
            let last = changes::stack_rows(root)?;
            let at = last.iter().position(|r| r.change == tip.change).unwrap_or(0);
            let top = last.get(at.saturating_sub(e.incoming.len())).map(|r| r.commit.clone());
            set(&top.unwrap_or_else(|| tip.commit.clone()))?;
        }
        // Theirs first, ours on top.
        None => {
            let onto = format!("heads({incoming})");
            jj(root, &["rebase", "-b", "@", "--onto", &onto])?;
            let ours = changes::stack_rows(root)?;
            let top = tip.and_then(|t| ours.iter().find(|r| r.change == t.change && !r.pushed && !r.current));
            match top {
                Some(t) => set(&t.commit)?,
                None if seg.changes.is_empty() && !integration => {}
                None => set(&onto)?,
            }
        }
    }
    Ok(e.incoming.len())
}

/// Put the stack on `base`'s newest commit, here or on the remote. Commits
/// that turn out empty there (already merged) go.
fn pull_base(root: &Path, base: &str) -> Result<usize, CoreError> {
    let rows = changes::stack_rows(root)?;
    let e = elsewhere(root, base, true, &rows);
    if e.incoming.is_empty() {
        return Ok(0);
    }
    let local = bookmark(base);
    // The one that has the other; the local one when they parted ways.
    let onto = match &e.remote {
        Some(r) => {
            let remote = at_remote(base, r);
            let ahead = read(root, &["log", "--no-graph", "-r", &format!("present({remote}) & {local}::"), "-T", "\"1\""]);
            if ahead.is_empty() { local } else { remote }
        }
        None => local,
    };
    jj(root, &["rebase", "-b", "@", "--onto", &onto, "--skip-emptied"])?;
    Ok(e.incoming.len())
}

// --- push -------------------------------------------------------------------------------

/// The branches a push sends, the lowest first: every one of the stack with
/// something on it, or main when that is what you're on. A branch that
/// commits were made on without it moving is moved up to them first. With no
/// branch to send, `create` names one; without it that is [`NEEDS_BOOKMARK`].
pub fn prepare_push(root: &Path, create: Option<&str>) -> Result<Vec<String>, CoreError> {
    let rows = changes::stack_rows(root)?;
    let mut segs = segments(root, &rows);
    let main = vcs::integration_branch(root);
    let on_main = segs.first().is_some_and(|s| s.integration);
    if let Some(name) = create.map(str::trim) {
        validate_push_name(name, &main).map_err(CoreError::Refused)?;
        let top = rows.iter().find(|r| !r.current).map_or("@-", |r| r.commit.as_str());
        jj(root, &["bookmark", "create", name, "-r", top])?;
        segs = segments(root, &changes::stack_rows(root)?);
    } else if segs.first().is_none_or(|s| s.name.is_none()) {
        return Err(CoreError::Refused(NEEDS_BOOKMARK.into()));
    }
    let mut out = Vec::new();
    for s in segs.iter().rev() {
        let Some(name) = &s.name else { continue };
        if s.integration && !(on_main && create.is_none()) {
            continue;
        }
        let Some(tip) = s.changes.first() else { continue };
        let e = elsewhere(root, name, s.integration, &rows);
        if !e.incoming.is_empty() {
            return Err(CoreError::Refused(format!("{name} has {} you don't have yet: pull first", commits(e.incoming.len()))));
        }
        if let Some(c) = rows.iter().find(|r| s.changes.contains(&r.change) && r.conflict) {
            return Err(CoreError::Refused(format!(
                "Fix the conflict in “{}” first",
                c.description.lines().next().unwrap_or("a commit")
            )));
        }
        let at_tip = rows.iter().any(|r| r.change == *tip && r.bookmarks.contains(name));
        if !at_tip && create.is_none() {
            jj(root, &["bookmark", "move", &format!("exact:{}", quote(name)), "--to", &format!("change_id({tip})")])?;
        }
        out.push(name.clone());
    }
    if out.is_empty() {
        return Err(CoreError::Refused("Nothing to push: this branch has no commits yet".into()));
    }
    Ok(out)
}

// --- switching ------------------------------------------------------------------------

/// Start a branch here: the edits in the working copy, and the next commit,
/// are its.
pub fn create(root: &Path, name: &str) -> Result<(), CoreError> {
    segments(root, &changes::stack_rows(root)?);
    grouped(root, &format!("Created {name}"), || jj(root, &["bookmark", "create", name, "-r", "@"]).map(drop))?;
    segments(root, &changes::stack_rows(root)?);
    Ok(())
}

const PARKED: &str = "parked";

/// Switch to branch `name`. Edits not committed stay on the branch they were
/// made on ([`PARKED`]: the change holding them), and are the working copy
/// again on the way back.
pub fn switch(root: &Path, name: &str) -> Result<(), CoreError> {
    let rows = changes::stack_rows(root)?;
    let from = segments(root, &rows).into_iter().next().and_then(|s| s.name).unwrap_or_default();
    let mut parked = read_pairs(root, PARKED);
    parked.retain(|(n, _)| *n != from);
    if let Some(at) = rows.iter().find(|r| r.current && !r.empty) {
        parked.push((from.clone(), at.change.clone()));
    }
    // Only if it still is what was left: on the branch, unfinished, and
    // nobody's working copy.
    let back = parked.iter().find(|(n, _)| n == name).and_then(|(_, id)| {
        let rev = format!(
            "change_id({id}) & ({b} | children({b})) & mutable() & description(exact:\"\") ~ working_copies()",
            b = bookmark(name)
        );
        let id = read(root, &["log", "--no-graph", "-r", &rev, "-T", "commit_id"]);
        (id.len() >= 40 && !id.contains('\n')).then_some(id)
    });
    grouped(root, &format!("Switched to {name}"), || match &back {
        Some(id) => jj(root, &["edit", id]),
        None => jj(root, &["new", &quote(name)]),
    })?;
    if from != name {
        parked.retain(|(n, _)| n != name);
    }
    write_pairs(root, PARKED, &parked);
    write_pairs(root, RECORD, &[]);
    segments(root, &changes::stack_rows(root)?);
    Ok(())
}

// --- merge ------------------------------------------------------------------------------

/// Merge the stack's lowest branch into main, in the main checkout: rebase it
/// onto main, then move main up to it. A workspace's work lands instead
/// (`crate::land`). A conflict leaves everything as it was.
pub fn merge(root: &Path, name: &str) -> Result<String, CoreError> {
    let refuse = |m: String| Err(CoreError::Refused(m));
    let main = vcs::integration_branch(root);
    let rows = changes::stack_rows(root)?;
    let segs = segments(root, &rows);
    let Some(at) = segs.iter().position(|s| s.name.as_deref() == Some(name) && !s.integration) else {
        return refuse(format!("{name} isn't in this stack"));
    };
    if let Some(below) = segs.get(at + 1).filter(|s| !s.integration) {
        return refuse(format!("Merge {} first: {name} is stacked on it", below.name.as_deref().unwrap_or("the branch below")));
    }
    let Some(tip) = segs[at].changes.first() else { return refuse(format!("{name} has no commits yet")) };
    let tip = format!("change_id({tip})");
    let _lock = match crate::land::lock_repo(root, name, LOCK_WAIT, &mut |_| {})? {
        Ok(l) => l,
        Err(who) => return refuse(format!("{who} is landing in this repo; try again when it's done")),
    };
    grouped(root, &format!("Merged {name} into {main}"), || {
        let before = op_id(root);
        let target = bookmark(&main);
        let under = read(root, &["log", "--no-graph", "-r", &format!("{target} & ::{tip}"), "-T", "\"1\""]);
        if under.is_empty() {
            jj(root, &["rebase", "-b", &tip, "--onto", &target])?;
        }
        let bad = read(root, &["log", "--no-graph", "-r", &format!("({target}..{tip}) & conflicts()"), "-T", "\"1\""]);
        if !bad.is_empty() {
            jj(root, &["op", "restore", &before])?;
            return refuse(format!("{name} conflicts with {main}: pull {main} into it and fix that first"));
        }
        jj(root, &["bookmark", "move", &format!("exact:{}", quote(&main)), "--to", &tip])?;
        segments(root, &changes::stack_rows(root)?);
        Ok(format!("Merged {name} into {main}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::{act, list, Action, Changes};
    use crate::jj::{branch_create, checkout, push};
    use crate::vcs::fixture::{colocated, jj_in, scratch};
    use std::process::{Command, Stdio};

    fn row(change: &str, bookmarks: &[&str]) -> Change {
        Change {
            change: change.into(),
            commit: String::new(),
            description: change.into(),
            parents: vec![],
            empty: false,
            conflict: false,
            immutable: false,
            divergent: false,
            current: change == "at",
            files: vec![],
            more_files: 0,
            conflicts: vec![],
            bookmarks: bookmarks.iter().map(|b| b.to_string()).collect(),
            pushed: false,
            review: None,
        }
    }

    /// `name: commits` per branch, "?" for no name.
    fn shape(segs: &[Segment]) -> Vec<String> {
        segs.iter().map(|s| format!("{}: {}", s.name.as_deref().unwrap_or("?"), s.changes.join(" "))).collect()
    }

    #[test]
    fn commits_belong_to_the_bookmark_above_or_on_them() {
        let rows = [row("at", &[]), row("c", &["top"]), row("b", &[]), row("a", &["low"])];
        let segs = segment(&rows, Some("main"), "main", &[]);
        assert_eq!(shape(&segs), ["top: c b", "low: a"]);
        assert_eq!(segs[0].tip.as_deref(), Some("c"));
        // Made without the bookmark following: still the branch's.
        let rows = [row("at", &[]), row("b", &[]), row("a", &["low"])];
        assert_eq!(shape(&segment(&rows, None, "main", &[])), ["low: b a"]);
        // A new branch with nothing committed, on another.
        let rows = [row("at", &["new"]), row("a", &["low"])];
        let segs = segment(&rows, None, "main", &[]);
        assert_eq!(shape(&segs), ["new: ", "low: a"]);
        assert_eq!(segs[0].tip.as_deref(), Some("at"));
        // No bookmark: main's here, nobody's in a workspace.
        let rows = [row("at", &[]), row("a", &[])];
        let segs = segment(&rows, Some("main"), "main", &[]);
        assert_eq!((shape(&segs), segs[0].integration), (vec!["main: a".to_string()], true));
        assert_eq!(shape(&segment(&rows, None, "main", &[])), ["?: a"]);
        // A bookmark a fetch moved away counts where it was.
        let gone = [("low".to_string(), "a".to_string())];
        assert_eq!(shape(&segment(&rows, Some("main"), "main", &gone)), ["low: a"]);
    }

    #[test]
    fn the_host_is_read_from_every_kind_of_url() {
        for (url, host) in [
            ("ssh://repos.hutson.cloud:2222/HutsonLabs/conch.git", Some("repos.hutson.cloud")),
            ("git@github.com:a/b.git", Some("github.com")),
            ("https://user:tok@github.com/a/b", Some("github.com")),
            ("/srv/git/x.git", Some("local")),
            ("../o.git", Some("local")),
            ("file:///srv/x", Some("local")),
            ("", None),
        ] {
            assert_eq!(host_of(url).as_deref(), host, "{url}");
        }
    }

    struct Repo {
        d: PathBuf,
        bare: PathBuf,
        other: PathBuf,
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            for p in [&self.d, &self.bare, &self.other] {
                let _ = std::fs::remove_dir_all(p);
            }
        }
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=o", "-c", "user.email=o@example.com"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    impl Repo {
        /// A repo on main, published to a bare remote on this disk, and
        /// someone else's clone of it.
        fn new(name: &str) -> Option<Repo> {
            let d = colocated(name)?;
            let (bare, other) = (scratch(&format!("{name}-remote")), scratch(&format!("{name}-other")));
            for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
                jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
            }
            jj_in(&d, &["config", "set", "--repo", r#"revset-aliases."immutable_heads()""#, "none()"]);
            git(&bare, &["init", "-q", "--bare", "-b", "main"]);
            jj_in(&d, &["git", "remote", "add", "origin", &bare.to_string_lossy()]);
            git(&d, &["config", "devkit.mainPinned", "main"]);
            jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
            git(&d, &["push", "-q", "origin", "refs/heads/main:refs/heads/main"]);
            jj_in(&d, &["git", "fetch"]);
            jj_in(&d, &["bookmark", "track", "main@origin"]);
            git(&other, &["clone", "-q", &bare.to_string_lossy(), "."]);
            Some(Repo { d, bare, other })
        }

        fn write(&self, file: &str, text: &str) {
            std::fs::write(self.d.join(file), text).unwrap();
        }

        fn commit(&self, file: &str, message: &str) {
            self.write(file, message);
            self.go(Action::Commit { message: message.into(), files: vec![] });
        }

        fn go(&self, a: Action) -> String {
            act(&self.d, &a).unwrap_or_else(|e| panic!("{a:?}: {e}"))
        }

        fn list(&self) -> Changes {
            list(&self.d).unwrap()
        }

        /// `name(ahead,incoming,replaced): subjects` per branch.
        fn shape(&self) -> Vec<String> {
            let l = self.list();
            let subject = |id: &String| {
                l.stack.iter().find(|c| c.change == *id).map(|c| c.description.lines().next().unwrap_or("").to_string())
            };
            l.branches
                .iter()
                .map(|b| {
                    let names: Vec<String> = b.changes.iter().filter_map(subject).collect();
                    format!(
                        "{}({},{},{}): {}",
                        b.name.as_deref().unwrap_or("?"),
                        b.ahead,
                        b.incoming,
                        b.replaced,
                        names.join(", ")
                    )
                })
                .collect()
        }

        /// Someone else commits `file` on `branch` and pushes it.
        fn theirs(&self, branch: &str, file: &str) {
            git(&self.other, &["fetch", "-q"]);
            git(&self.other, &["checkout", "-q", "-B", branch, &format!("origin/{branch}")]);
            std::fs::write(self.other.join(file), file).unwrap();
            git(&self.other, &["add", "."]);
            git(&self.other, &["commit", "-q", "-m", file]);
            git(&self.other, &["push", "-q", "origin", branch]);
        }

        fn remote_log(&self, branch: &str) -> Vec<String> {
            git(&self.bare, &["log", "--format=%s", branch]).lines().map(str::to_string).collect()
        }
    }

    #[test]
    fn a_commit_takes_its_branch_along() {
        let Some(r) = Repo::new("br-commit") else { return };
        r.commit("a", "on main");
        assert_eq!(r.shape(), ["main(1,0,0): on main"]);
        branch_create(&r.d, "feat/x").unwrap();
        assert_eq!(r.shape(), ["feat/x(0,0,0): ", "main(1,0,0): on main"]);
        r.commit("b", "one");
        // Only one of two files; the other stays in the working copy.
        r.write("c", "c");
        r.write("d", "d");
        r.go(Action::Commit { message: "two".into(), files: vec!["c".into()] });
        assert_eq!(r.shape(), ["feat/x(2,0,0): two, one", "main(1,0,0): on main"]);
        let at = r.list().stack.into_iter().find(|c| c.current).unwrap();
        assert_eq!(at.files.len(), 1);
        // Into an older commit: the ones above follow, and so does the branch.
        let one = r.list().stack.into_iter().find(|c| c.description == "one").unwrap().change;
        r.go(Action::Amend { into: Some(one), files: vec!["d".into()] });
        assert_eq!(r.shape()[0], "feat/x(2,0,0): two, one");
        assert!(r.list().stack.iter().any(|c| c.description == "one" && c.files.iter().any(|f| f.path == "d")));
        // Reordered, then dropped: the branch ends at its newest commit still.
        let two = r.list().stack.into_iter().find(|c| c.description == "two").unwrap().change;
        r.go(Action::Reorder { change: two.clone(), dir: changes::Dir::Down });
        assert_eq!(r.shape(), ["feat/x(2,0,0): one, two", "main(1,0,0): on main"]);
        undo(&r);
        assert_eq!(r.shape()[0], "feat/x(2,0,0): two, one");
        r.go(Action::Abandon { change: two });
        assert_eq!(r.shape()[0], "feat/x(1,0,0): one");
        undo(&r);
        // A jj that doesn't move the branch: the next commit catches it up.
        r.write("e", "e");
        jj_in(&r.d, &["commit", "-m", "by hand"]);
        assert_eq!(r.shape()[0], "feat/x(3,0,0): by hand, two, one");
        r.commit("f", "after");
        assert!(r.list().stack.iter().any(|c| c.description == "after" && c.bookmarks == ["feat/x"]));
    }

    #[test]
    fn a_push_sends_the_stack_and_never_overwrites_anothers_commits() {
        let Some(r) = Repo::new("br-push") else { return };
        branch_create(&r.d, "low").unwrap();
        r.commit("a", "low one");
        branch_create(&r.d, "top").unwrap();
        r.commit("b", "top one");
        push(&r.d, None).unwrap();
        assert_eq!(r.shape(), ["top(0,0,0): top one", "low(0,0,0): low one"]);
        assert_eq!(r.remote_log("top"), ["top one", "low one", "one"]);
        assert_eq!(r.remote_log("low"), ["low one", "one"]);
        assert_eq!(r.remote_log("main"), ["one"]);
        // Rewritten since: said so, and replaced on both.
        let low = r.list().stack.into_iter().find(|c| c.description == "low one").unwrap().change;
        r.go(Action::Describe { change: low, message: "low, reworded".into() });
        assert_eq!(r.shape(), ["top(1,0,2): top one", "low(1,0,1): low, reworded"]);
        push(&r.d, None).unwrap();
        assert_eq!(r.remote_log("top"), ["top one", "low, reworded", "one"]);
        // Someone pushed meanwhile, and this side hasn't fetched: refused.
        r.theirs("top", "theirs");
        r.commit("c", "top two");
        assert!(push(&r.d, None).is_err());
        assert_eq!(r.remote_log("top")[0], "theirs");
        // Fetched (as the background fetch does): pull first.
        jj_in(&r.d, &["git", "fetch"]);
        assert_eq!(r.shape()[0], "top(1,1,0): top two, top one");
        assert!(push(&r.d, None).unwrap_err().to_string().contains("pull first"));
        assert_eq!(pull(&r.d).unwrap(), "Pulled 1 commit from top");
        assert_eq!(r.shape()[0], "top(1,0,0): top two, theirs, top one");
        push(&r.d, None).unwrap();
        assert_eq!(r.remote_log("top"), ["top two", "theirs", "top one", "low, reworded", "one"]);
    }

    #[test]
    fn a_fetch_that_moved_the_branch_ahead_is_still_yours_to_pull() {
        let Some(r) = Repo::new("br-ahead") else { return };
        branch_create(&r.d, "feat").unwrap();
        r.commit("a", "mine");
        push(&r.d, None).unwrap();
        r.shape(); // the panel reads, and records where feat was
        r.theirs("feat", "theirs");
        r.write("wip", "wip");
        jj_in(&r.d, &["git", "fetch"]);
        assert_eq!(r.shape(), ["feat(0,1,0): mine"]);
        assert_eq!(pull(&r.d).unwrap(), "Pulled 1 commit from feat");
        assert_eq!(r.shape(), ["feat(0,0,0): theirs, mine"]);
        assert_eq!(std::fs::read_to_string(r.d.join("wip")).unwrap(), "wip");
        // Undo takes the pull back; what was fetched stays known.
        undo(&r);
        assert_eq!(r.shape(), ["feat(0,1,0): mine"]);
    }

    fn undo(r: &Repo) -> String {
        r.go(Action::Undo { edits: false })
    }

    #[test]
    fn theirs_on_a_commit_rewritten_here_moves_onto_the_new_one() {
        let Some(r) = Repo::new("br-both") else { return };
        branch_create(&r.d, "feat").unwrap();
        r.commit("a", "first");
        r.commit("b", "second");
        push(&r.d, None).unwrap();
        branch_create(&r.d, "above").unwrap();
        r.commit("z", "above");
        r.theirs("feat", "theirs");
        let second = r.list().stack.into_iter().find(|c| c.description == "second").unwrap().change;
        r.go(Action::Describe { change: second, message: "second, reworded".into() });
        jj_in(&r.d, &["git", "fetch"]);
        assert_eq!(r.shape(), ["above(1,0,0): above", "feat(1,1,1): second, reworded, first"]);
        pull(&r.d).unwrap();
        assert_eq!(r.shape(), ["above(1,0,0): above", "feat(2,0,2): theirs, second, reworded, first"]);
        push(&r.d, None).unwrap();
        assert_eq!(r.remote_log("feat"), ["theirs", "second, reworded", "first", "one"]);
    }

    #[test]
    fn main_moving_is_pulled_under_the_stack() {
        let Some(r) = Repo::new("br-main") else { return };
        branch_create(&r.d, "feat").unwrap();
        r.commit("a", "mine");
        r.theirs("main", "upstream");
        jj_in(&r.d, &["git", "fetch"]);
        let l = r.list();
        assert_eq!((l.under.name.as_str(), l.under.incoming, l.remote.as_deref()), ("main", 1, Some("local")));
        assert_eq!(pull(&r.d).unwrap(), "Pulled 1 commit from main");
        assert_eq!(r.list().under.incoming, 0);
        assert!(r.d.join("upstream").exists());
        assert_eq!(pull(&r.d).unwrap(), "Already up to date");
        // On main itself, with a commit of its own.
        checkout(&r.d, "main").unwrap();
        r.commit("m", "on main");
        r.theirs("main", "more");
        pull(&r.d).unwrap();
        assert_eq!(r.shape(), ["main(1,0,0): on main"]);
        assert!(r.d.join("more").exists());
    }

    #[test]
    fn switching_leaves_edits_on_their_branch() {
        let Some(r) = Repo::new("br-switch") else { return };
        branch_create(&r.d, "one").unwrap();
        r.commit("a", "a");
        r.write("wip", "one's");
        checkout(&r.d, "main").unwrap();
        assert!(!r.d.join("wip").exists() && !r.d.join("a").exists());
        branch_create(&r.d, "two").unwrap();
        r.write("wip", "two's");
        checkout(&r.d, "one").unwrap();
        assert_eq!(std::fs::read_to_string(r.d.join("wip")).unwrap(), "one's");
        assert_eq!(r.shape(), ["one(1,0,0): a"]);
        checkout(&r.d, "two").unwrap();
        assert_eq!(std::fs::read_to_string(r.d.join("wip")).unwrap(), "two's");
        r.go(Action::Commit { message: "t".into(), files: vec![] });
        assert_eq!(r.shape(), ["two(1,0,0): t"]);
    }

    #[test]
    fn a_branch_merges_into_main_from_the_bottom() {
        let Some(r) = Repo::new("br-merge") else { return };
        branch_create(&r.d, "low").unwrap();
        r.commit("a", "low");
        branch_create(&r.d, "top").unwrap();
        r.commit("b", "top");
        let err = act(&r.d, &Action::Merge { branch: "top".into() }).unwrap_err().to_string();
        assert!(err.contains("Merge low first"), "{err}");
        assert_eq!(r.go(Action::Merge { branch: "low".into() }), "Merged low into main");
        assert_eq!(git(&r.d, &["log", "--format=%s", "main"]).lines().next(), Some("low"));
        undo(&r);
        assert_eq!(git(&r.d, &["log", "--format=%s", "main"]).lines().next(), Some("one"));
        assert_eq!(r.shape(), ["top(1,0,0): top", "low(1,0,0): low"]);
    }

    #[test]
    fn a_split_commit_stays_whole_on_its_branch() {
        let Some(r) = Repo::new("br-split") else { return };
        crate::jj::branch_create(&r.d, "low").unwrap();
        r.write("a", "a\n");
        r.write("b", "b\n");
        r.go(Action::Commit { message: "both".into(), files: vec![] });
        crate::jj::branch_create(&r.d, "feat").unwrap();
        r.commit("c", "top");
        let split = |of: usize, file: &str, message: &str| {
            let change = r.list().stack[of].change.clone();
            r.go(Action::Split { change, files: vec![file.into()], message: message.into(), picks: None, commit: None });
        };
        split(2, "a", "a only");
        assert_eq!(r.shape(), ["feat(1,0,0): top", "low(2,0,0): both, a only"]);
        // From the working copy it is a commit on the branch you're on.
        r.write("d", "d\n");
        r.write("e", "e\n");
        split(0, "d", "d only");
        assert_eq!(r.shape(), ["feat(2,0,0): d only, top", "low(2,0,0): both, a only"]);
        assert_eq!(r.list().stack[1].bookmarks, ["feat"]);
        undo(&r);
        assert_eq!(r.shape(), ["feat(1,0,0): top", "low(2,0,0): both, a only"]);
    }

    #[test]
    fn undo_takes_whole_steps_stops_at_a_push_and_leaves_others_alone() {
        let Some(r) = Repo::new("br-undo") else { return };
        branch_create(&r.d, "feat").unwrap();
        r.commit("a", "first");
        r.commit("b", "second");
        undo(&r);
        assert_eq!(r.shape(), ["feat(1,0,0): first"]);
        assert!(r.d.join("b").exists(), "undoing a commit keeps its edits");
        r.go(Action::Commit { message: "second again".into(), files: vec![] });
        push(&r.d, None).unwrap();
        let err = act(&r.d, &Action::Undo { edits: false }).unwrap_err().to_string();
        assert!(err.starts_with(changes::UNDO_PUSH), "{err}");
        // Another workspace is made and works meanwhile.
        r.commit("c", "third");
        assert_eq!(r.list().undo.first().map(String::as_str), Some("Committed “third”"));
        let ws = r.d.join(".worktrees/w");
        std::fs::create_dir_all(r.d.join(".worktrees")).unwrap();
        jj_in(&r.d, &["workspace", "add", ".worktrees/w", "-r", "main"]);
        std::fs::write(ws.join("w"), "w").unwrap();
        jj_in(&ws, &["commit", "-m", "theirs"]);
        undo(&r);
        assert_eq!(r.shape(), ["feat(0,0,0): second again, first"]);
        assert!(r.d.join("c").exists());
        let there = crate::jj::read(&ws, &["log", "--no-graph", "-r", "@-", "-T", "description"]);
        assert_eq!(there.trim(), "theirs");
        // A step before that, over the edits it left in the working copy: asked first.
        let Some(r) = Repo::new("br-undo2") else { return };
        r.commit("a", "first");
        r.write("b", "b");
        let err = act(&r.d, &Action::Undo { edits: false }).unwrap_err().to_string();
        assert!(err.starts_with(changes::UNDO_EDITS) && r.d.join("b").exists(), "{err}");
        r.go(Action::Undo { edits: true });
        assert!(!r.d.join("b").exists() && r.d.join("a").exists());
        assert!(act(&r.d, &Action::Undo { edits: false }).unwrap_err().to_string().contains("Nothing to undo"));
    }
}
