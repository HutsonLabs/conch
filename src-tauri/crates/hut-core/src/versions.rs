// versions: the earlier versions of a commit, what changed between two of
// them, and putting one back.
//
// jj keeps every version of a change (`jj evolog`). Two are compared with
// `jj interdiff`, which leaves out what a rebase brought in, so a commit that
// only moved compares as equal.
//
// Restoring copies the old version's whole tree into the commit. On top of
// other parents that would also take back what the commits below changed
// since, so it is refused unless the parents' trees are the same.
//
// Every read passes `--ignore-working-copy`.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::changes::{change_rev, root_of, short, MOVED};
use crate::commit_diff::{self, commit_rev, FileDiff};
use crate::jj::{jj, try_out, Tried};
use crate::review::commit_of;
use crate::CoreError;

/// The versions read before folding, and shown at a time.
const READ: &str = "2000";
const SHOWN: usize = 30;

/// Why a version can't be put back.
pub const BELOW_CHANGED: &str = "The commits below have changed since this version";

/// One version, or a run of file edits folded into the newest of them.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub commit: String,
    /// The first line of its message.
    pub title: String,
    /// When it was made, RFC 3339; empty when jj didn't record it.
    pub time: String,
    /// The operation that made it, in jj's words.
    pub what: String,
    /// jj recording edits to files.
    pub snapshot: bool,
    /// How many versions this row stands for.
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Versions {
    pub change: String,
    pub description: String,
    /// The newest first: the commit as it is now.
    pub versions: Vec<Version>,
    /// There are older ones.
    pub more: bool,
}

const TEMPLATE: &str = r#""[" ++ separate(",",
  stringify(commit.change_id()).escape_json(),
  stringify(commit.commit_id()).escape_json(),
  commit.description().first_line().escape_json(),
  if(operation, json(operation), "null"),
) ++ "]\n""#;

/// Every version of `change` in the repo, newest first. A version of another
/// commit that was folded into this one isn't one of them.
fn all(root: &Path, change: &str) -> Result<Vec<Version>, CoreError> {
    let args = ["--ignore-working-copy", "evolog", "--no-graph", "-n", READ, "-r", &change_rev(change)?, "-T", TEMPLATE];
    let out = jj(root, &args)?.stdout;
    let mut rows = Vec::new();
    for l in out.lines().filter(|l| !l.trim().is_empty()) {
        let (id, commit, title, op): (String, String, String, Value) =
            serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj evolog printed an unexpected line: {e}")))?;
        if id == change {
            rows.push(Version {
                commit,
                title,
                time: op["time"]["start"].as_str().unwrap_or("").to_string(),
                what: op["description"].as_str().unwrap_or("").lines().next().unwrap_or("").to_string(),
                snapshot: op["is_snapshot"].as_bool().unwrap_or(false),
                count: 1,
            });
        }
    }
    Ok(rows)
}

/// Runs of file edits as one row each. The version it is now stays alone, so
/// the one before the last edit can be picked.
fn fold(rows: Vec<Version>) -> Vec<Version> {
    let mut out: Vec<Version> = Vec::new();
    for v in rows {
        let folds = v.snapshot && out.len() > 1 && out.last().is_some_and(|l| l.snapshot);
        match out.last_mut() {
            Some(l) if folds => l.count += 1,
            _ => out.push(v),
        }
    }
    out
}

/// The versions of `change`, `shown` rows of them (a page without it).
pub fn list(path: &Path, change: &str, shown: Option<usize>) -> Result<Versions, CoreError> {
    let root = root_of(path)?;
    let c = commit_of(&root, change)?;
    let mut versions = fold(all(&root, &c.change)?);
    let shown = shown.unwrap_or(SHOWN).max(1);
    let more = versions.len() > shown;
    versions.truncate(shown);
    Ok(Versions { change: c.change, description: c.description, versions, more })
}

/// Whether a version can be put back, and what that does to the disk.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Restorable {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// The files on disk it would change.
    pub disk: Vec<String>,
}

/// What `to` changes that `from` didn't.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// The version compared to.
    pub to: String,
    pub files: Vec<FileDiff>,
    /// The commit message differs too.
    pub message: bool,
    /// `from` is no longer in the repo, so there is nothing to compare.
    pub gone: bool,
    /// For an earlier version of the commit: whether it can be put back.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore: Option<Restorable>,
}

/// Whether jj still has the commit `id`.
fn exists(root: &Path, id: &str) -> Result<bool, CoreError> {
    let args = ["--ignore-working-copy", "log", "--no-graph", "-r", &commit_rev(id)?, "-T", "commit_id"];
    match jj(root, &args) {
        Ok(o) => Ok(o.stdout.trim() == id),
        Err(CoreError::Git(e)) if e.contains("doesn't exist") => Ok(false),
        Err(e) => Err(e),
    }
}

/// The edits between version `from` and version `to` of `change` (its
/// commit now without `to`). `restore`: also whether `from` can be put back.
pub fn compare(path: &Path, change: &str, from: &str, to: Option<&str>, restore: bool) -> Result<Comparison, CoreError> {
    let root = root_of(path)?;
    let to = match to {
        Some(id) => id.to_string(),
        None => commit_of(&root, change)?.commit,
    };
    if !exists(&root, from)? {
        return Ok(Comparison { to, files: Vec::new(), message: false, gone: true, restore: None });
    }
    let (files, message) = commit_diff::between(&root, from, &to)?;
    let restore = if restore { Some(restorable(&root, from, &to)?) } else { None };
    Ok(Comparison { to, files, message, gone: false, restore })
}

fn restorable(root: &Path, old: &str, now: &str) -> Result<Restorable, CoreError> {
    let no = |why: &str| Restorable { ok: false, why: Some(why.into()), disk: Vec::new() };
    if !same_parents(root, old, now)? {
        return Ok(no(BELOW_CHANGED));
    }
    Ok(match try_out(root, &restore_args(&commit_rev(old)?, &commit_rev(now)?)) {
        Ok(Tried::Nothing) => no("Its files are the same as now"),
        Ok(Tried::Would(t)) => Restorable { ok: true, why: None, disk: t.disk(root)? },
        // Immutable, say: jj's own words.
        Err(e) => no(&e.to_string()),
    })
}

fn restore_args<'a>(from: &'a str, into: &'a str) -> [&'a str; 5] {
    ["restore", "--from", from, "--into", into]
}

/// Whether two commits sit on the same files: the same parents, or one
/// parent each whose trees are equal.
fn same_parents(root: &Path, a: &str, b: &str) -> Result<bool, CoreError> {
    let parents = |id: &str| -> Result<Vec<String>, CoreError> {
        let c = commit_diff::commits(root, &commit_rev(id)?)?;
        Ok(c.into_iter().next().map(|c| c.parents).unwrap_or_default())
    };
    let (a, b) = (parents(a)?, parents(b)?);
    if a == b {
        return Ok(true);
    }
    let ([a], [b]) = (a.as_slice(), b.as_slice()) else { return Ok(false) };
    let args = ["--ignore-working-copy", "diff", "--summary", "--from", &commit_rev(a)?, "--to", &commit_rev(b)?];
    Ok(jj(root, &args)?.stdout.trim().is_empty())
}

/// Put version `version` of `change`'s files back into it; `commit` is what
/// it was when that was chosen, and `rev` names it once checked to be in the
/// stack. One operation; the message stays.
pub(crate) fn restore(root: &Path, change: &str, rev: &str, commit: &str, version: &str) -> Result<String, CoreError> {
    let refused = |m: &str| Err(CoreError::Refused(m.into()));
    let c = commit_of(root, change)?;
    if c.commit != commit {
        return refused(MOVED);
    }
    if !all(root, &c.change)?.iter().any(|v| v.commit == version) {
        return Err(CoreError::Refused(format!("that isn't an earlier version of commit {}", short(change))));
    }
    if !same_parents(root, version, commit)? {
        return refused(BELOW_CHANGED);
    }
    jj(root, &restore_args(&commit_rev(version)?, rev))?;
    Ok("Restored".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::{act, Action};
    use crate::vcs::fixture::{colocated, jj_in};
    use std::path::PathBuf;

    struct T {
        d: PathBuf,
        id: String,
    }

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
        }
    }

    impl T {
        /// `main`, `below` (b.txt), `work` (w.txt), an empty `@`.
        fn new(name: &str) -> Option<T> {
            let d = colocated(name)?;
            for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
                jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
            }
            jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
            put(&d, "b.txt", "b\n");
            jj_in(&d, &["commit", "-m", "below"]);
            put(&d, "w.txt", "w1\n");
            jj_in(&d, &["commit", "-m", "work"]);
            let id = commit_diff::commits(&d, "@-").unwrap()[0].change.clone();
            Some(T { d, id })
        }
        fn now(&self) -> String {
            commit_of(&self.d, &self.id).unwrap().commit
        }
        fn amend(&self, rev: &str, f: &str, text: &str) {
            jj_in(&self.d, &["edit", rev]);
            put(&self.d, f, text);
            jj_in(&self.d, &["new", &self.id]);
        }
        fn show(&self, rev: &str, f: &str) -> String {
            jj(&self.d, &["--ignore-working-copy", "file", "show", "-r", rev, f]).unwrap().stdout
        }
        fn restore(&self, commit: &str, version: &str) -> Result<String, CoreError> {
            act(&self.d, &Action::RestoreVersion { change: self.id.clone(), commit: commit.into(), version: version.into() })
        }
    }

    fn put(d: &Path, f: &str, text: &str) {
        std::fs::write(d.join(f), text).unwrap();
    }

    #[test]
    fn a_pure_rebase_compares_as_equal_and_an_edit_shows_only_itself() {
        let Some(t) = T::new("vs-since") else { return };
        let was = t.now();
        t.amend("@--", "b.txt", "b, reworked\n");
        assert_ne!(t.now(), was);
        let c = compare(&t.d, &t.id, &was, None, false).unwrap();
        assert_eq!((c.files.len(), c.message, c.gone, c.to.as_str()), (0, false, false, t.now().as_str()));
        t.amend(&t.id, "w.txt", "w1\nw2\n");
        jj_in(&t.d, &["describe", &t.id, "-m", "work, more"]);
        let c = compare(&t.d, &t.id, &was, None, false).unwrap();
        assert!(c.message);
        assert_eq!(c.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["w.txt"]);
        assert_eq!(c.files[0].units[0].lines, [" w1", "+w2"]);
        // A version the repo no longer has is said, not an error.
        let c = compare(&t.d, &t.id, &"0".repeat(39).replace('0', "a").chars().chain(['1']).collect::<String>(), None, true).unwrap();
        assert!(c.gone && c.files.is_empty() && c.restore.is_none());
        assert!(compare(&t.d, &t.id, "@-", None, false).is_err());
    }

    #[test]
    fn versions_are_listed_newest_first_with_runs_of_edits_folded() {
        let Some(t) = T::new("vs-list") else { return };
        jj_in(&t.d, &["edit", &t.id]);
        for n in 2..=5 {
            put(&t.d, "w.txt", &format!("w{n}\n"));
            jj_in(&t.d, &["st"]);
        }
        let op = crate::vcs::op_token(&t.d);
        let v = list(&t.d, &t.id, None).unwrap();
        assert_eq!(crate::vcs::op_token(&t.d), op, "reads add no operation");
        assert_eq!(v.versions[0].commit, t.now());
        assert_eq!(v.versions.iter().map(|v| (v.snapshot, v.count)).take(3).collect::<Vec<_>>(), [(true, 1), (true, 3), (false, 1)]);
        assert!(v.versions[2].what.starts_with("commit "), "{v:?}");
        assert!(!v.versions[0].time.is_empty() && !v.more);
        let v = list(&t.d, &t.id, Some(2)).unwrap();
        assert!(v.more && v.versions.len() == 2);
    }

    #[test]
    fn a_version_goes_back_as_one_undo_and_says_what_it_does_to_the_disk() {
        let Some(t) = T::new("vs-restore") else { return };
        let was = t.now();
        t.amend(&t.id, "w.txt", "w2\n");
        jj_in(&t.d, &["describe", &t.id, "-m", "new words"]);
        // An unrelated edit on disk stays out of it.
        put(&t.d, "mine.txt", "mine\n");
        let now = t.now();
        let r = compare(&t.d, &t.id, &was, None, true).unwrap().restore.unwrap();
        assert_eq!(r, Restorable { ok: true, why: None, disk: vec!["w.txt".into()] });
        assert_eq!(t.now(), now, "asking changes nothing");
        t.restore(&now, &was).unwrap();
        assert_eq!((t.show(&t.id, "w.txt").as_str(), std::fs::read_to_string(t.d.join("w.txt")).unwrap().as_str()), ("w1\n", "w1\n"));
        assert_eq!(commit_of(&t.d, &t.id).unwrap().description, "new words");
        act(&t.d, &Action::Undo { edits: false }).unwrap();
        assert_eq!(t.now(), now);
        assert_eq!(std::fs::read_to_string(t.d.join("w.txt")).unwrap(), "w2\n");
        assert_eq!(std::fs::read_to_string(t.d.join("mine.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn a_version_with_other_commits_below_is_refused_so_nothing_of_theirs_reverts() {
        let Some(t) = T::new("vs-below") else { return };
        let was = t.now();
        t.amend(&t.id, "w.txt", "w2\n");
        t.amend("@--", "b.txt", "b, reworked\n");
        let now = t.now();
        let r = compare(&t.d, &t.id, &was, None, true).unwrap().restore.unwrap();
        assert_eq!((r.ok, r.why.as_deref()), (false, Some(BELOW_CHANGED)));
        assert_eq!(t.restore(&now, &was).unwrap_err().to_string(), BELOW_CHANGED);
        assert_eq!((t.now(), t.show(&t.id, "b.txt").as_str()), (now, "b, reworked\n"));
        // The same files below under another commit id are fine.
        jj_in(&t.d, &["describe", "-m", "below, reworded", "@--"]);
        let w2 = t.now();
        t.amend(&t.id, "w.txt", "w3\n");
        jj_in(&t.d, &["describe", "-m", "below, again", "@--"]);
        t.restore(&t.now(), &w2).unwrap();
        assert_eq!((t.show(&t.id, "w.txt").as_str(), t.show(&t.id, "b.txt").as_str()), ("w2\n", "b, reworked\n"));
    }

    #[test]
    fn a_moved_commit_or_a_strangers_version_is_refused() {
        let Some(t) = T::new("vs-moved") else { return };
        let was = t.now();
        t.amend(&t.id, "w.txt", "w2\n");
        assert_eq!(t.restore(&was, &was).unwrap_err().to_string(), MOVED);
        let other = commit_diff::commits(&t.d, "@--").unwrap()[0].commit.clone();
        assert!(t.restore(&t.now(), &other).unwrap_err().to_string().contains("isn't an earlier version"));
        // The working copy, edited on disk since it was read, has moved too.
        jj_in(&t.d, &["edit", &t.id]);
        let now = t.now();
        put(&t.d, "w.txt", "typed just now\n");
        assert_eq!(t.restore(&now, &was).unwrap_err().to_string(), MOVED);
        assert_eq!(std::fs::read_to_string(t.d.join("w.txt")).unwrap(), "typed just now\n");
    }
}
