// go_back: the repo as it was after an earlier step of the undo list
// (`crate::branches::steps`).
//
// `jj op restore` puts the whole repo back, every checkout included, so it is
// only done when nothing but this checkout's own steps would go: not past a
// step that ran in another checkout, nor one that changed what another
// checkout has open, nor a push, which can't be taken back.
//
// [`plan`] says what going back would undo, for the confirmation, and [`go`]
// does it, only while the newest step is still the one the plan was for. Both
// have jj record the files on disk first, so an edit made a moment ago is a
// step of its own and comes back with Undo.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::branches;
use crate::changes::{root_of, workspace_name, Operation, RESTORES};
use crate::jj::{jj, Trial};
use crate::CoreError;

/// How far back the list goes.
const MAX_STEPS: usize = 1000;

/// The refusal when another step ran since the list was drawn. The UI matches
/// it and asks again.
pub const NEWER: &str = "Something else happened since: look at the list again";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoBack {
    pub op: String,
    /// The newest step this was worked out for.
    pub newest: String,
    /// What would be undone, newest first.
    pub undone: Vec<Undone>,
    /// The files on disk that would change.
    pub disk: Vec<String>,
    /// Why it can't be done.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// One thing going back undoes.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Undone {
    /// What Conch called the step; None for what ran in a terminal, and for
    /// file edits.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// jj's words for the operation.
    pub description: String,
    /// It recorded file edits.
    pub snapshot: bool,
}

fn refused(m: impl Into<String>) -> CoreError {
    CoreError::Refused(m.into())
}

/// One step, and what the checks need of it.
struct Step {
    op: Operation,
    parents: Vec<String>,
    push: bool,
}

/// The newest `n` steps, the newest first.
fn steps(root: &Path, n: usize) -> Result<Vec<Step>, CoreError> {
    let n = n.to_string();
    let out = jj(root, &["--ignore-working-copy", "op", "log", "--no-graph", "-n", &n, "-T", r#"json(self) ++ "\n""#])?.stdout;
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let v: Value = serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj op log printed an unexpected line: {e}")))?;
            let op = crate::changes::operation(&v);
            let args = v["attributes"]["args"].as_str().unwrap_or("");
            let push = op.description.starts_with("push ") || args.contains(" git push");
            let parents = v["parents"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(str::to_string)).collect();
            Ok(Step { op, parents, push })
        })
        .collect()
}

/// The steps that aren't in `op`'s past: what going back to it would undo.
fn after(all: Vec<Step>, op: &str) -> Result<Vec<Step>, CoreError> {
    if !all.iter().any(|s| s.op.id == op) {
        return Err(refused("That step is too far back, or no longer there"));
    }
    let parents: HashMap<&str, &[String]> = all.iter().map(|s| (s.op.id.as_str(), s.parents.as_slice())).collect();
    let mut past = HashSet::new();
    let mut next = vec![op.to_string()];
    while let Some(id) = next.pop() {
        if let Some(p) = parents.get(id.as_str()) {
            next.extend(p.iter().filter(|p| !past.contains(*p)).cloned());
        }
        past.insert(id);
    }
    Ok(all.into_iter().filter(|s| !past.contains(&s.op.id)).collect())
}

/// Each checkout's name and the commit it has open, in the repo as of `op`.
fn checkouts(root: &Path, op: &str) -> Result<HashMap<String, String>, CoreError> {
    let t = r#"name ++ "\t" ++ target.commit_id() ++ "\n""#;
    let out = jj(root, &["--ignore-working-copy", "--at-operation", op, "workspace", "list", "-T", t])?.stdout;
    Ok(out.lines().filter_map(|l| l.split_once('\t')).map(|(n, c)| (n.to_string(), c.to_string())).collect())
}

/// The commits remote branches have as of `op`: their newest.
fn on_remotes(root: &Path, op: &str) -> Result<Vec<String>, CoreError> {
    let args = ["--ignore-working-copy", "--at-operation", op, "log", "--no-graph", "-r", "remote_bookmarks()", "-T", r#"commit_id ++ "\n""#];
    Ok(jj(root, &args)?.stdout.lines().map(str::to_string).collect())
}

/// Whether a commit made in this repo reached a remote after `op`. jj has no
/// step for a push git itself made (kit's, or one in a terminal): it only
/// sees the remote's branch move, as it does after a fetch. But what a fetch
/// brings was made elsewhere.
fn pushed_since(root: &Path, op: &str, now: &str) -> Result<bool, CoreError> {
    let (was, is) = (on_remotes(root, op)?, on_remotes(root, now)?);
    let new: Vec<&String> = is.iter().filter(|c| !was.contains(c)).collect();
    if new.is_empty() {
        return Ok(false);
    }
    let set = |v: &[String]| if v.is_empty() { "none()".to_string() } else { v.iter().map(|c| format!("commit_id({c})")).collect::<Vec<_>>().join(" | ") };
    let revset = format!("::({}) ~ ::({})", set(&is), set(&was));
    // What made each version of those commits.
    let t = r#"if(operation, operation.description().first_line(), "") ++ "\n""#;
    let made = jj(root, &["--ignore-working-copy", "evolog", "--no-graph", "-n", "2000", "-r", &revset, "-T", t])?.stdout;
    let elsewhere = |m: &str| m.is_empty() || m.starts_with("import git ") || m.starts_with("fetch ");
    Ok(made.lines().any(|m| !elsewhere(m.trim())))
}

/// Why the repo can't go back past `undone`, if so.
fn blocked(root: &Path, op: &str, newest: &str, undone: &[Step], here: &str) -> Result<Option<String>, CoreError> {
    if let Some(s) = undone.iter().find(|s| s.op.workspace != here) {
        let what = "Going back would undo work of another checkout";
        return Ok(Some(match s.op.workspace.as_str() {
            "" => format!("{what}, or a step from before this one was made"),
            w => format!("{what}: {w} has done something since"),
        }));
    }
    if undone.iter().any(|s| s.push) || pushed_since(root, op, newest)? {
        return Ok(Some("Commits were pushed since. Going back stops at a push".into()));
    }
    let (was, is) = (checkouts(root, op)?, checkouts(root, newest)?);
    let mut names: Vec<&String> = was.keys().chain(is.keys()).filter(|n| *n != here).collect();
    names.sort();
    Ok(names.into_iter().find(|n| was.get(*n) != is.get(*n)).map(|n| match (was.get(n), is.get(n)) {
        (None, _) => format!("The checkout {n} was made since, and going back would lose it"),
        (_, None) => format!("The checkout {n} was removed since, and going back would bring it half back"),
        _ => format!("What the checkout {n} has open changed since, and going back would change it again"),
    }))
}

/// What the user did since `op`, the newest first: Conch's steps by their
/// names, and the operations outside of any. A step undone since isn't one
/// any more, so what lies between an undo and the operation it went back to
/// is left out.
fn said(root: &Path, op: &str, raw: &[Step]) -> Vec<Undone> {
    let named = branches::steps(root);
    let mut out = Vec::new();
    let mut until: Option<&str> = None; // everything before this one is accounted for
    for Step { op: o, .. } in raw {
        if until.is_some_and(|id| id != o.id) {
            continue;
        }
        until = None;
        let step = named.iter().find(|s| s.after == o.id && !s.before.is_empty());
        let back = RESTORES.iter().find_map(|r| o.description.strip_prefix(r));
        match (step, back) {
            (Some(s), _) => until = Some(&s.before),
            (None, Some(id)) if id == op || raw.iter().any(|s| s.op.id == id) => {
                until = Some(id);
                continue;
            }
            _ => {}
        }
        out.push(Undone { label: step.map(|s| s.label.clone()), description: o.description.clone(), snapshot: o.snapshot });
    }
    out
}

/// Record the files, then work out what going back to `op` does.
fn work_out(root: &Path, op: &str) -> Result<GoBack, CoreError> {
    if op.len() < 32 || !op.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(refused(format!("not a step: {op:?}")));
    }
    jj(root, &["log", "--no-graph", "-r", "@", "-T", ""])?;
    let all = steps(root, MAX_STEPS)?;
    let newest = all.first().map(|s| s.op.id.clone()).unwrap_or_default();
    let undone = after(all, op)?;
    let here = workspace_name(root)?;
    let words = said(root, op, &undone);
    let mut why = if words.is_empty() { Some("That is where you are".into()) } else { blocked(root, op, &newest, &undone, &here)? };
    // A checkout made later has nothing open there.
    let mut disk = Vec::new();
    if why.is_none() {
        if checkouts(root, op)?.contains_key(&here) {
            disk = Trial::at(op).disk(root)?;
        } else {
            why = Some("This checkout didn't exist yet then".into());
        }
    }
    Ok(GoBack { op: op.to_string(), newest, undone: words, disk, why })
}

/// What going back to step `op` would undo, or why it can't be done.
pub fn plan(path: &Path, op: &str) -> Result<GoBack, CoreError> {
    work_out(&root_of(path)?, op)
}

/// Go back to step `op`; `newest` is the plan's. One step itself, so one
/// Undo takes it back.
pub(crate) fn go(root: &Path, op: &str, newest: &str) -> Result<String, CoreError> {
    let now = work_out(root, op)?;
    if now.newest != newest {
        return Err(refused(NEWER));
    }
    if let Some(why) = now.why {
        return Err(refused(why));
    }
    restore(root, op, newest)
}

/// Restore `op`, and name it as a step for undo. `newest`: the last operation
/// when it was found to be safe.
fn restore(root: &Path, op: &str, newest: &str) -> Result<String, CoreError> {
    // What a fetch brought stays known, as with Undo.
    jj(root, &["op", "restore", "--what", "repo", op])?;
    let mark = format!("restore to operation {op}");
    let Some(ours) = steps(root, 50)?.into_iter().find(|s| s.op.description == mark) else {
        return Err(CoreError::Git("jj has no record of going back".into()));
    };
    // Another checkout's step can land between the check and the restore,
    // which then undid it too: take only the restore back.
    if ours.parents != [newest] {
        jj(root, &["op", "revert", &ours.op.id])?;
        return Err(refused(NEWER));
    }
    let mut all = branches::steps(root);
    let to = all.iter().find(|s| s.after == op).map_or("an earlier step".to_string(), |s| s.label.clone());
    all.push(branches::Step { after: ours.op.id, before: newest.into(), label: format!("Went back to: {to}") });
    branches::write_steps(root, &all);
    Ok("Went back".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::{act, list, Action};
    use crate::vcs::fixture::{colocated, jj_in};
    use std::path::PathBuf;

    struct T {
        d: PathBuf,
        lane: PathBuf,
    }

    impl Drop for T {
        fn drop(&mut self) {
            for d in [&self.d, &self.lane, &self.d.with_extension("remote")] {
                let _ = std::fs::remove_dir_all(d);
            }
        }
    }

    impl T {
        /// `main`, `two` and an empty `@`, with a second checkout, `lane`,
        /// on main.
        fn new(name: &str) -> Option<T> {
            let d = colocated(name)?;
            for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
                jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
            }
            jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
            let lane = d.with_extension("lane");
            let _ = std::fs::remove_dir_all(&lane);
            jj_in(&d, &["workspace", "add", "--name", "lane", "-r", "main", lane.to_str().unwrap()]);
            put(&d, "b.txt", "b\n");
            jj_in(&d, &["commit", "-m", "two"]);
            Some(T { d, lane })
        }
        fn head(&self) -> String {
            steps(&self.d, 1).unwrap().remove(0).op.id
        }
        fn go(&self, op: &str, newest: &str) -> Result<String, CoreError> {
            act(&self.d, &Action::GoBack { to: op.into(), newest: newest.into() })
        }
        fn titles(&self) -> Vec<String> {
            list(&self.d).unwrap().stack.into_iter().map(|c| c.description).collect()
        }
        /// Both the plan and the act say `why`, and nothing changes.
        fn refuses(&self, op: &str, why: &str) {
            let p = plan(&self.d, op).unwrap();
            assert!(p.why.as_deref().is_some_and(|w| w.contains(why)), "{p:?}");
            assert_eq!(p.disk, Vec::<String>::new());
            let e = self.go(op, &p.newest).unwrap_err().to_string();
            assert!(e.contains(why), "{e}");
            assert_eq!(self.head(), p.newest, "a refusal does nothing");
        }
    }

    fn put(d: &Path, f: &str, text: &str) {
        std::fs::write(d.join(f), text).unwrap();
    }

    fn disk(d: &Path, f: &str) -> Option<String> {
        std::fs::read_to_string(d.join(f)).ok()
    }

    fn undo(t: &T) -> String {
        act(&t.d, &Action::Undo { edits: false }).unwrap()
    }

    #[test]
    fn going_back_undoes_what_the_plan_lists_and_one_undo_returns() {
        let Some(t) = T::new("gb-go") else { return };
        let go = |a: Action| act(&t.d, &a).unwrap();
        let reword = |to: &str| {
            let change = list(&t.d).unwrap().stack[1].change.clone();
            go(Action::Describe { change, message: to.into() });
        };
        crate::jj::branch_create(&t.d, "feat").unwrap();
        reword("two, first");
        put(&t.d, "c.txt", "c\n");
        go(Action::Commit { message: "three".into(), files: vec![] });
        // A step that was undone isn't one that going back undoes.
        reword("not this");
        undo(&t);
        reword("three, reworded");
        let l = list(&t.d).unwrap();
        assert_eq!(l.undo, ["Reworded a commit", "Committed “three”", "Reworded a commit", "Created feat"]);
        let was = l.undo_ops[2].clone();
        let p = plan(&t.d, &was).unwrap();
        assert_eq!((p.why.as_deref(), p.disk.as_slice()), (None, ["c.txt".to_string()].as_slice()));
        let what: Vec<(Option<&str>, bool)> = p.undone.iter().map(|o| (o.label.as_deref(), o.snapshot)).collect();
        assert_eq!(what, [(Some("Reworded a commit"), false), (Some("Committed “three”"), false), (None, true)]);
        t.go(&was, &p.newest).unwrap();
        assert_eq!((t.titles(), disk(&t.d, "c.txt")), (vec![String::new(), "two, first".into()], None));
        assert_eq!(list(&t.d).unwrap().undo[0], "Went back to: Reworded a commit");
        // Work goes on from there, and undo walks back through all of it.
        reword("two, second");
        undo(&t);
        assert_eq!(t.titles(), ["", "two, first"]);
        assert_eq!(undo(&t), "Undid: Went back to: Reworded a commit");
        assert_eq!(t.titles(), ["", "three, reworded", "two, first"]);
        assert_eq!(disk(&t.d, "c.txt").as_deref(), Some("c\n"));
        undo(&t);
        assert_eq!(t.titles(), ["", "three", "two, first"]);
    }

    #[test]
    fn going_back_can_be_undone_after_another_checkout_worked() {
        let Some(t) = T::new("gb-undo-lane") else { return };
        let was = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, reworded"]);
        let p = plan(&t.d, &was).unwrap();
        assert_eq!((p.undone.len(), p.undone[0].label.as_deref()), (1, None), "a terminal's step has no name");
        t.go(&was, &p.newest).unwrap();
        put(&t.lane, "theirs.txt", "theirs\n");
        jj_in(&t.lane, &["commit", "-m", "theirs"]);
        undo(&t);
        assert_eq!(t.titles(), ["", "two, reworded"]);
        let there = crate::jj::read(&t.lane, &["log", "--no-graph", "-r", "@-", "-T", "description"]);
        assert_eq!(there.trim(), "theirs");
    }

    #[test]
    fn an_edit_made_just_before_is_asked_about_and_comes_back_with_undo() {
        let Some(t) = T::new("gb-edit") else { return };
        let was = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, reworded"]);
        let p = plan(&t.d, &was).unwrap();
        // Typed while the confirmation was up: it isn't in that plan.
        put(&t.d, "b.txt", "typed just now\n");
        assert_eq!(t.go(&was, &p.newest).unwrap_err().to_string(), NEWER);
        assert_eq!(disk(&t.d, "b.txt").as_deref(), Some("typed just now\n"));
        let p = plan(&t.d, &was).unwrap();
        assert!(p.undone[0].snapshot && p.disk == ["b.txt"], "{p:?}");
        t.go(&was, &p.newest).unwrap();
        assert_eq!(disk(&t.d, "b.txt").as_deref(), Some("b\n"));
        act(&t.d, &Action::Undo { edits: false }).unwrap();
        assert_eq!(disk(&t.d, "b.txt").as_deref(), Some("typed just now\n"));
    }

    #[test]
    fn a_step_of_another_checkout_stops_it() {
        let Some(t) = T::new("gb-lane") else { return };
        let was = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, reworded"]);
        put(&t.lane, "theirs.txt", "theirs\n");
        jj_in(&t.lane, &["st"]);
        t.refuses(&was, "lane has done something since");
        // Up to their step it is this checkout's own to undo.
        let theirs = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, again"]);
        let p = plan(&t.d, &theirs).unwrap();
        t.go(&theirs, &p.newest).unwrap();
        assert_eq!(t.titles(), ["", "two, reworded"]);
        jj_in(&t.lane, &["st"]);
        assert_eq!(disk(&t.lane, "theirs.txt").as_deref(), Some("theirs\n"));
    }

    #[test]
    fn a_step_that_lands_between_the_check_and_the_restore_survives_it() {
        let Some(t) = T::new("gb-race") else { return };
        let was = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, reworded"]);
        let checked = t.head();
        put(&t.lane, "theirs.txt", "theirs\n");
        jj_in(&t.lane, &["commit", "-m", "theirs"]);
        assert_eq!(restore(&t.d, &was, &checked).unwrap_err().to_string(), NEWER);
        assert_eq!(t.titles(), ["", "two, reworded"]);
        jj_in(&t.lane, &["st"]);
        assert_eq!(disk(&t.lane, "theirs.txt").as_deref(), Some("theirs\n"));
        assert_eq!(list(&t.lane).unwrap().stack[1].description, "theirs");
    }

    #[test]
    fn a_checkout_made_or_moved_since_stops_it() {
        let Some(t) = T::new("gb-made") else { return };
        // This checkout rewrites what the other stands on.
        jj_in(&t.lane, &["new", "description(substring:\"two\")"]);
        let was = t.head();
        jj_in(&t.d, &["describe", "@-", "-m", "two, reworded"]);
        t.refuses(&was, "What the checkout lane has open changed since");
        let was = t.head();
        jj_in(&t.d, &["workspace", "forget", "lane"]);
        t.refuses(&was, "lane was removed since");
        let was = t.head();
        let third = t.d.with_extension("third");
        let _ = std::fs::remove_dir_all(&third);
        jj_in(&t.d, &["workspace", "add", "--name", "third", third.to_str().unwrap()]);
        t.refuses(&was, "third was made since");
        let _ = std::fs::remove_dir_all(&third);
    }

    #[test]
    fn a_push_stops_it_by_jj_or_by_git_and_a_fetch_does_not() {
        let Some(t) = T::new("gb-push") else { return };
        let remote = t.d.with_extension("remote");
        let _ = std::fs::remove_dir_all(&remote);
        let git = |d: &Path, args: &[&str]| {
            let o = crate::git::run(d, args).unwrap();
            assert!(o.success, "git {args:?}: {}", o.stderr);
        };
        git(&t.d, &["init", "--bare", "-q", remote.to_str().unwrap()]);
        jj_in(&t.d, &["git", "remote", "add", "origin", remote.to_str().unwrap()]);
        // A branch of your own is no push.
        let was = t.head();
        jj_in(&t.d, &["bookmark", "create", "feat", "-r", "@-"]);
        assert_eq!(plan(&t.d, &was).unwrap().why, None);
        let was = t.head();
        jj_in(&t.d, &["git", "push", "-b", "main"]);
        t.refuses(&was, "stops at a push");
        // git's own push: jj only sees the remote branch appear.
        let was = t.head();
        git(&t.d, &["push", "-q", "origin", "feat"]);
        jj_in(&t.d, &["st"]);
        assert!(!steps(&t.d, 1).unwrap()[0].push, "jj has no push step for it");
        t.refuses(&was, "stops at a push");
        // Someone else's commit comes in.
        let other = t.d.with_extension("third");
        let _ = std::fs::remove_dir_all(&other);
        git(&t.d, &["clone", "-q", "-b", "main", remote.to_str().unwrap(), other.to_str().unwrap()]);
        put(&other, "o.txt", "o\n");
        git(&other, &["add", "o.txt"]);
        git(&other, &["-c", "user.name=o", "-c", "user.email=o@e.c", "commit", "-q", "-m", "other"]);
        git(&other, &["push", "-q", "origin", "main"]);
        let was = t.head();
        jj_in(&t.d, &["git", "fetch"]);
        assert_ne!(t.head(), was);
        let p = plan(&t.d, &was).unwrap();
        assert_eq!(p.why, None, "{p:?}");
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn a_place_that_isnt_one_is_refused() {
        let Some(t) = T::new("gb-bad") else { return };
        for bad in ["", "@-", "--help", "abc"] {
            assert!(plan(&t.d, bad).is_err(), "{bad:?}");
        }
        assert!(plan(&t.d, &"a".repeat(128)).unwrap_err().to_string().contains("no longer there"));
        let head = t.head();
        assert_eq!(plan(&t.d, &head).unwrap().why.as_deref(), Some("That is where you are"));
    }
}
