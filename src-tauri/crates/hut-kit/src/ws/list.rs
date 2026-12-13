//! `kit list [--json]`: every worktree, its changes, ahead/behind main, merged, agent.
//!
//! Python: kit/bin/kit `listing`, `describe`, `describe_workspace`, `dirty_flags`, `age`,
//! `print_listing`, `STATE_SYMBOL`, `CONFLICT_CODES`.
//!
//! [`listing`] is also `kit status`'s source (ws/status.rs) and what term.hut reads
//! (`hut_core::land::kit_list_row`): its JSON keys and order are the Python's.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::core::integration::integration;
use crate::core::pyjson::{dumps_with, loads, Py};
use crate::core::repo::{common_state, cwd, resolve, rev, root_of, toplevel_here};
use crate::core::run::{git, run_git};
use crate::core::state::{activity, marker, now, Activity};
use crate::core::worktree::{integrated, jj_pending, owner_of, worktrees, ws_target, Worktree};
use crate::pyobj;
use crate::Outcome;

/// A row's state → its symbol in the table.
pub fn state_symbol(state: Option<&str>) -> &'static str {
    match state {
        Some("is_main") => "^",
        Some("empty") => "_",
        Some("same_commit") => "–",
        Some("integrated") => "⊂",
        Some("would_conflict") => "✗",
        Some("diverged") => "↕",
        Some("ahead") => "↑",
        Some("behind") => "↓",
        _ => "",
    }
}

/// Unmerged status codes.
pub const CONFLICT_CODES: [&str; 7] = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];

/// A checkout's working-tree flags.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Dirty {
    pub staged: bool,
    pub modified: bool,
    pub untracked: bool,
    pub conflicted: bool,
}

impl Dirty {
    pub fn any(&self) -> bool {
        self.staged || self.modified || self.untracked || self.conflicted
    }
    pub fn json(&self) -> Py {
        pyobj! { "staged" => self.staged, "modified" => self.modified, "untracked" => self.untracked, "conflicted" => self.conflicted }
    }
}

/// `git status --porcelain=v1 -z` → the flags.
pub fn parse_dirty(out: &str) -> Dirty {
    let mut f = Dirty::default();
    let entries: Vec<&str> = out.split('\0').collect();
    let mut i = 0;
    while i < entries.len() {
        let e = entries[i];
        i += 1;
        if e.chars().count() < 3 {
            continue;
        }
        let xy: String = e.chars().take(2).collect();
        let (x, y) = (xy.chars().next().unwrap_or(' '), xy.chars().nth(1).unwrap_or(' '));
        if x == 'R' || x == 'C' {
            i += 1; // a rename carries its source path as the next entry
        }
        if xy == "??" {
            f.untracked = true;
        } else if CONFLICT_CODES.contains(&xy.as_str()) {
            f.conflicted = true;
        } else {
            f.staged |= !" ?!".contains(x);
            f.modified |= !" ?!".contains(y);
        }
    }
    f
}

/// kit's `dirty_flags`.
pub fn dirty_flags(path: &Path) -> Dirty {
    parse_dirty(&run_git(path, &["status", "--porcelain=v1", "-z", "--untracked-files=normal"]).stdout)
}

/// One `kit list` row.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub branch: Option<String>,
    pub workspace: Option<String>,
    pub path: String,
    pub head: Option<String>,
    pub detached: bool,
    pub locked: bool,
    pub prunable: bool,
    pub ahead: i64,
    pub behind: i64,
    pub state: Option<&'static str>,
    pub integration: Option<&'static str>,
    pub dirty: Option<Dirty>,
    pub activity: Option<&'static str>,
    pub session: Option<String>,
    pub age_s: Option<i64>,
    pub target: String,
}

impl Row {
    pub fn json(&self) -> Py {
        pyobj! {
            "branch" => self.branch.clone(), "workspace" => self.workspace.clone(), "path" => self.path.as_str(),
            "head" => self.head.clone(), "detached" => self.detached, "locked" => self.locked,
            "prunable" => self.prunable, "ahead" => self.ahead, "behind" => self.behind, "state" => self.state,
            "integration" => self.integration, "dirty" => self.dirty.map(|d| d.json()), "activity" => self.activity,
            "session" => self.session.clone(), "age_s" => self.age_s, "target" => self.target.as_str(),
        }
    }
}

/// The row for one worktree, measured against `target`.
pub fn describe(root: &Path, w: &Worktree, target: &str, marks: &HashMap<String, Activity>) -> Row {
    let path = &w.path;
    let mut row = Row {
        branch: w.branch.clone(),
        workspace: w.jj.clone(),
        path: crate::core::repo::py_str(path),
        head: w.head.clone(),
        detached: w.detached,
        locked: w.locked,
        prunable: w.prunable || !path.is_dir(),
        ahead: 0,
        behind: 0,
        state: None,
        integration: None,
        dirty: None,
        activity: None,
        session: owner_of(root, w),
        age_s: None,
        target: target.to_string(),
    };
    if row.prunable {
        return row;
    }
    let dirty = dirty_flags(path);
    row.dirty = Some(dirty);
    let t = w.head.as_deref().and_then(|h| git(root, &["log", "-1", "--format=%ct", h]));
    row.age_s = t.and_then(|t| t.parse::<i64>().ok()).map(|t| (now() - t as f64) as i64);
    if let Some(rec) = marker(marks, path) {
        row.activity = Some(if rec.is_working() { "working" } else { "idle" });
    }
    if w.jj.is_some() && rev(root, target).is_some() {
        return describe_workspace(root, w, target, row);
    }
    let Some(r) = w.branch.clone().or_else(|| w.head.clone()).filter(|r| !r.is_empty()) else { return row };
    if rev(root, target).is_none() {
        return row;
    }
    if let Some(counts) = git(root, &["rev-list", "--left-right", "--count", &format!("{target}...{r}")]) {
        let n: Vec<i64> = counts.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if n.len() == 2 {
            row.behind = n[0];
            row.ahead = n[1];
        }
    }
    let clean = !dirty.any();
    if w.branch.as_deref() == Some(target) {
        row.state = Some("is_main");
        return row;
    }
    row.integration = integrated(root, &r, target);
    row.state = Some(if row.integration == Some("same_commit") {
        if clean {
            "empty"
        } else {
            "same_commit"
        }
    } else if row.ahead == 0 {
        "behind"
    } else if row.integration.is_some() {
        "integrated"
    } else if run_git(root, &["merge-tree", "--write-tree", target, &r]).code == 1 {
        "would_conflict"
    } else if row.behind != 0 {
        "diverged"
    } else {
        "ahead"
    });
    row
}

/// [`describe`] for a jj workspace: ahead counts its pending changes, merged means none, against
/// its own target (its land-target bookmark, else the integration branch).
fn describe_workspace(root: &Path, w: &Worktree, target: &str, mut row: Row) -> Row {
    let (target, missing) = ws_target(root, w, target);
    row.target = missing.unwrap_or_else(|| target.clone());
    let work = jj_pending(root, w, &target);
    row.ahead = work.len() as i64;
    if let Some(h) = &w.head {
        row.behind = git(root, &["rev-list", "--count", &format!("{h}..{target}")]).and_then(|n| n.parse().ok()).unwrap_or(0);
    }
    let mut dirty = row.dirty.unwrap_or_default();
    if work.iter().any(|c| c.conflict) {
        dirty.conflicted = true;
    }
    row.dirty = Some(dirty);
    let clean = !dirty.any();
    row.state = Some(if work.is_empty() {
        row.integration = Some("no_pending_changes");
        if clean {
            "empty"
        } else {
            "ahead"
        }
    } else if dirty.conflicted
        || w.jj_commit.as_deref().is_some_and(|c| run_git(root, &["merge-tree", "--write-tree", &target, c]).code == 1)
    {
        "would_conflict"
    } else if row.behind != 0 {
        "diverged"
    } else {
        "ahead"
    });
    row
}

/// Main's line: the integration branch, its sha, its last verify.
#[derive(Debug, Clone, PartialEq)]
pub struct Main {
    pub branch: String,
    pub sha: Option<String>,
    pub verify: Py,
    pub verify_sha: Py,
    pub failed: Py,
}

/// Everything `kit list --json` prints.
#[derive(Debug, Clone, PartialEq)]
pub struct Listing {
    pub root: PathBuf,
    pub main: Main,
    pub rows: Vec<Row>,
}

impl Listing {
    pub fn json(&self) -> Py {
        let m = &self.main;
        pyobj! {
            "root" => crate::core::repo::py_str(&self.root),
            "main" => pyobj! { "branch" => m.branch.as_str(), "sha" => m.sha.clone(), "verify" => m.verify.clone(),
                               "verify_sha" => m.verify_sha.clone(), "failed" => m.failed.clone() },
            "worktrees" => Py::List(self.rows.iter().map(Row::json).collect()),
        }
    }
}

/// Every worktree's row (described 8 at a time, in `git worktree list`'s order) and main's.
pub fn listing(top: &Path) -> Listing {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let target = integration(&root);
    let marks = activity(&root);
    let wts = worktrees(&root);
    let mut rows: Vec<Option<Row>> = vec![None; wts.len()];
    std::thread::scope(|s| {
        for (chunk_rows, chunk_wts) in rows.chunks_mut(wts.len().div_ceil(8).max(1)).zip(wts.chunks(wts.len().div_ceil(8).max(1))) {
            let (root, target, marks) = (&root, &target, &marks);
            s.spawn(move || {
                for (slot, w) in chunk_rows.iter_mut().zip(chunk_wts) {
                    *slot = Some(describe(root, w, target, marks));
                }
            });
        }
    });
    let v = common_state(&root).join("verify.json");
    let rec = std::fs::read_to_string(&v).ok().and_then(|t| loads(&t).ok()).unwrap_or(Py::Obj(vec![]));
    let main = Main {
        branch: target.clone(),
        sha: rev(&root, &target),
        verify: rec.get("status").cloned().unwrap_or_else(|| "never".into()),
        verify_sha: rec.get("sha").cloned().unwrap_or(Py::Null),
        failed: rec.get("failed").cloned().unwrap_or(Py::List(vec![])),
    };
    Listing { root, main, rows: rows.into_iter().flatten().collect() }
}

/// `90s`, `5m`, `3h`, `2d`; "" for none.
pub fn age(seconds: Option<i64>) -> String {
    let Some(s) = seconds else { return String::new() };
    for (unit, n) in [("d", 86400), ("h", 3600), ("m", 60)] {
        if s >= n {
            return format!("{}{unit}", s.div_euclid(n));
        }
    }
    format!("{s}s")
}

/// A JSON value as Python's `str()` would print it in an f-string.
pub fn py_text(v: &Py) -> String {
    match v {
        Py::Str(s) => s.clone(),
        other => crate::core::pyjson::repr(other),
    }
}

fn joined(list: &Py) -> String {
    match list {
        Py::List(items) => items.iter().map(py_text).collect::<Vec<_>>().join(", "),
        Py::Str(s) => s.chars().map(String::from).collect::<Vec<_>>().join(", "),
        _ => String::new(),
    }
}

fn first_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The table `kit list` prints.
pub fn print_listing(data: &Listing, cwd: &Path) -> String {
    let m = &data.main;
    let verify = py_text(&m.verify);
    let failed = joined(&m.failed);
    let verify = if verify == "red" && m.failed.truthy() { format!("{verify} ({failed})") } else { verify };
    let at = m.sha.as_deref().map(|s| format!(" @ {}", first_chars(s, 8))).unwrap_or_default();
    let vsha = match &m.verify_sha {
        Py::Str(s) if !s.is_empty() && Some(s.as_str()) != m.sha.as_deref() => format!(" at {}", first_chars(s, 8)),
        _ => String::new(),
    };
    let mut out = format!("{}{at}  verify: {verify}{vsha}\n", m.branch);
    let here = resolve(cwd);
    let current = data
        .rows
        .iter()
        .filter(|r| here.starts_with(&r.path))
        .max_by_key(|r| r.path.chars().count())
        .map(|r| r.path.clone());
    let mut lines: Vec<Vec<String>> = Vec::new();
    for r in &data.rows {
        let d = r.dirty.unwrap_or_default();
        let mut status = String::new();
        for (on, c) in [(d.conflicted, "✘"), (d.staged, "+"), (d.modified, "!"), (d.untracked, "?")] {
            if on {
                status.push_str(c);
            }
        }
        status.push_str(state_symbol(r.state));
        if r.prunable {
            status = "⊟".into();
        }
        let counts: Vec<String> =
            [(r.ahead, "↑"), (r.behind, "↓")].iter().filter(|(n, _)| *n != 0).map(|(n, a)| format!("{a}{n}")).collect();
        let path = PathBuf::from(&r.path);
        let shown = match path.strip_prefix(&data.root) {
            Ok(rel) if path != data.root => rel.to_string_lossy().into_owned(),
            _ => r.path.clone(),
        };
        let name = match (&r.branch, &r.workspace) {
            (Some(b), _) if !b.is_empty() => b.clone(),
            (_, Some(ws)) if !ws.is_empty() => format!("{ws}@"),
            _ => format!("({})", first_chars(r.head.as_deref().unwrap_or(""), 8)),
        };
        lines.push(vec![
            if Some(&r.path) == current.as_ref() { "@" } else { " " }.into(),
            name,
            status,
            counts.join(" "),
            r.activity.unwrap_or("").into(),
            first_chars(r.session.as_deref().unwrap_or(""), 8),
            age(r.age_s),
            shown,
        ]);
    }
    let widths: Vec<usize> = (0..8).map(|i| lines.iter().map(|l| l[i].chars().count()).max().unwrap_or(0)).collect();
    for l in &lines {
        let cells: Vec<String> = l.iter().zip(&widths).map(|(c, w)| format!("{c}{}", " ".repeat(w - c.chars().count()))).collect();
        out.push_str(cells.join("  ").trim_end());
        out.push('\n');
    }
    out
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let Some(top) = toplevel_here() else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let data = listing(&top);
    if args.iter().any(|a| a == "--json") {
        println!("{}", dumps_with(&data.json(), Some(1), false));
    } else {
        print!("{}", print_listing(&data, &cwd()));
    }
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirty_parsing() {
        assert_eq!(parse_dirty(""), Dirty::default());
        let d = parse_dirty(" M f\0?? new\0");
        assert_eq!(d, Dirty { modified: true, untracked: true, ..Default::default() });
        let d = parse_dirty("R  new\0old\0UU c\0");
        assert_eq!(d, Dirty { staged: true, conflicted: true, ..Default::default() });
        let d = parse_dirty("MM x\0");
        assert_eq!(d, Dirty { staged: true, modified: true, ..Default::default() });
    }

    #[test]
    fn ages() {
        assert_eq!(age(None), "");
        assert_eq!(age(Some(59)), "59s");
        assert_eq!(age(Some(60)), "1m");
        assert_eq!(age(Some(7200)), "2h");
        assert_eq!(age(Some(86400 * 3 + 5)), "3d");
    }

    #[test]
    fn table_layout() {
        let row = |branch: &str, path: &str, state| Row {
            branch: Some(branch.into()),
            workspace: None,
            path: path.into(),
            head: Some("0123456789".into()),
            detached: false,
            locked: false,
            prunable: false,
            ahead: 1,
            behind: 0,
            state: Some(state),
            integration: None,
            dirty: Some(Dirty { modified: true, ..Default::default() }),
            activity: Some("working"),
            session: Some("sess-1234567890".into()),
            age_s: Some(120),
            target: "main".into(),
        };
        let data = Listing {
            root: "/r".into(),
            main: Main {
                branch: "main".into(),
                sha: Some("a".repeat(40)),
                verify: "red".into(),
                verify_sha: Py::Str("b".repeat(40)),
                failed: vec!["tests"].into(),
            },
            rows: vec![row("main", "/r", "is_main"), row("worktree-x", "/r/.worktrees/x", "ahead")],
        };
        let out = print_listing(&data, Path::new("/r/.worktrees/x/sub"));
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "main @ aaaaaaaa  verify: red (tests) at bbbbbbbb");
        assert_eq!(lines[1], "   main        !^  ↑1  working  sess-123  2m  /r");
        assert_eq!(lines[2], "@  worktree-x  !↑  ↑1  working  sess-123  2m  .worktrees/x");
    }
}
