// pick: some of a commit's edits, by file, hunk and line, to split off or to
// move into another commit.
//
// A selection names the units and lines of the commit's diff (commit_diff),
// so it carries the id of the commit it was drawn from. What each partly
// chosen file becomes is built here from the exact bytes of both sides: the
// old file with only the chosen lines changed. jj applies it: `jj split` and
// `jj squash` let a diff editor say what is chosen, and the editor here is
// `cp`, copying those files over jj's own, set up for that one call by
// `--config` (no config of the user's is touched and nothing opens).
//
// It is tried first without taking effect. A split or a move may never
// change what the stack adds up to, nor leave a commit in conflict that
// wasn't: either refuses it.

use std::collections::BTreeSet;
use std::path::Path;

use serde::Deserialize;

use crate::changes::MOVED;
use crate::commit_diff::{self, commit_rev, Commit, FileDiff, Unit};
use crate::jj::{exact_file, file_bytes, jj, tool_config, try_out, Stage, Tried, Trial};
use crate::review::commit_of;
use crate::CoreError;

/// The lines chosen of one unit; all of it without `lines`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct PickUnit {
    pub unit: usize,
    /// Places in the unit's `lines`.
    #[serde(default)]
    pub lines: Option<Vec<usize>>,
}

/// What is chosen of one file; the whole file without `units`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Pick {
    pub path: String,
    #[serde(default)]
    pub units: Option<Vec<PickUnit>>,
}

fn refused(m: impl Into<String>) -> CoreError {
    CoreError::Refused(m.into())
}

// --- the selection ----------------------------------------------------------------------

/// Whether a diff line is an edit rather than what is around one.
fn edits(line: &str) -> bool {
    !line.starts_with(' ')
}

/// The chosen lines of each unit of a file, checked. A unit without lines is
/// chosen with a place of its own, 0.
fn chosen_lines(f: &FileDiff, pick: &Pick) -> Result<Vec<BTreeSet<usize>>, CoreError> {
    let every = |u: &Unit| -> BTreeSet<usize> {
        if u.lines.is_empty() {
            return BTreeSet::from([0]);
        }
        u.lines.iter().enumerate().filter(|(_, l)| edits(l)).map(|(i, _)| i).collect()
    };
    let Some(units) = &pick.units else { return Ok(f.units.iter().map(every).collect()) };
    let mut out = vec![BTreeSet::new(); f.units.len()];
    for p in units {
        let u = f.units.get(p.unit).ok_or_else(|| refused(format!("{} doesn't have that part", f.path)))?;
        match &p.lines {
            None => out[p.unit].extend(every(u)),
            Some(lines) => {
                for &l in lines {
                    if !u.lines.get(l).is_some_and(|l| edits(l)) {
                        return Err(refused(format!("{} doesn't have that line", f.path)));
                    }
                    out[p.unit].insert(l);
                }
            }
        }
    }
    Ok(out)
}

/// How much of a file is chosen.
enum Part<'a> {
    Whole(&'a FileDiff),
    Some(&'a FileDiff, Vec<BTreeSet<usize>>),
}

impl Part<'_> {
    fn file(&self) -> &FileDiff {
        match self {
            Part::Whole(f) | Part::Some(f, _) => f,
        }
    }
}

/// The chosen parts of `files`, without the files nothing is chosen of.
/// Nothing at all, and everything, are refused.
fn parts<'a>(c: &Commit, files: &'a [FileDiff], picks: &[Pick]) -> Result<Vec<Part<'a>>, CoreError> {
    let mut out: Vec<Part> = Vec::new();
    for p in picks {
        let f = files.iter().find(|f| f.path == p.path).ok_or_else(|| refused(format!("{} isn't in this commit", p.path)))?;
        if out.iter().any(|o| o.file().path == f.path) {
            return Err(refused(format!("{} is chosen twice", p.path)));
        }
        let lines = chosen_lines(f, p)?;
        if lines.iter().all(BTreeSet::is_empty) {
            continue;
        }
        let all = chosen_lines(f, &Pick { path: f.path.clone(), units: None })?;
        if lines == all {
            out.push(Part::Whole(f));
        } else if !f.lines_pickable || c.parents.len() != 1 {
            return Err(refused(format!("{} can only be chosen whole", f.path)));
        } else {
            out.push(Part::Some(f, lines));
        }
    }
    if out.is_empty() {
        return Err(refused("Choose something first"));
    }
    if out.len() == files.len() && out.iter().all(|p| matches!(p, Part::Whole(_))) {
        return Err(refused("That is everything in this commit: leave something behind"));
    }
    // A file in place of a directory of the same name can't be half done.
    for a in out.iter().filter(|p| matches!(p, Part::Some(..))) {
        let inside = |x: &str, dir: &str| x.strip_prefix(dir).is_some_and(|r| r.starts_with('/'));
        if files.iter().any(|b| inside(&a.file().path, &b.path) || inside(&b.path, &a.file().path)) {
            return Err(refused(format!("{} can only be chosen whole", a.file().path)));
        }
    }
    Ok(out)
}

// --- a file with some of its edits --------------------------------------------------------

/// `text`'s lines, each with its line break.
fn lines(text: &[u8]) -> Vec<&[u8]> {
    text.split_inclusive(|b| *b == b'\n').collect()
}

fn bare(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

/// `old` with only the `chosen` lines of `units` changed towards `new`.
/// None when the diff doesn't fit those bytes.
fn apply(old: &[u8], new: &[u8], units: &[Unit], chosen: &[BTreeSet<usize>]) -> Option<Vec<u8>> {
    let (olds, news) = (lines(old), lines(new));
    let mut out: Vec<&[u8]> = Vec::new();
    let mut o = 0;
    for (u, picked) in units.iter().zip(chosen).filter(|(u, _)| !u.lines.is_empty()) {
        // A side with no lines is named by the line before it.
        let start = |at: usize, skip: char| if u.lines.iter().all(|l| l.starts_with(skip)) { at } else { at.saturating_sub(1) };
        let first = start(u.old_start, '+');
        out.extend(olds.get(o..first)?);
        o = first;
        let mut n = start(u.new_start, '-');
        for (i, l) in u.lines.iter().enumerate() {
            let (kind, text) = (l.as_bytes()[0], &l.as_bytes()[1..]);
            let take = picked.contains(&i);
            if kind != b'+' {
                let line = *olds.get(o)?;
                if bare(line) != text {
                    return None;
                }
                if kind == b' ' || !take {
                    out.push(line);
                }
                o += 1;
            }
            if kind != b'-' {
                let line = *news.get(n)?;
                if bare(line) != text {
                    return None;
                }
                if kind == b'+' && take {
                    out.push(line);
                }
                n += 1;
            }
        }
    }
    out.extend(olds.get(o..)?);
    // The file's last line may have no line break. Where a line now follows
    // it, it gets the one the file uses.
    let brk: &[u8] = if olds.iter().chain(&news).any(|l| l.ends_with(b"\r\n")) { b"\r\n" } else { b"\n" };
    let last = out.len().saturating_sub(1);
    let mut bytes = Vec::with_capacity(old.len().max(new.len()));
    for (i, l) in out.iter().enumerate() {
        bytes.extend_from_slice(l);
        if i < last && !l.ends_with(b"\n") {
            bytes.extend_from_slice(brk);
        }
    }
    Some(bytes)
}

/// Whether `file` is executable in `rev`.
fn executable(root: &Path, rev: &str, file: &str) -> Result<bool, CoreError> {
    let fs = exact_file(file);
    let out = jj(root, &["--ignore-working-copy", "file", "list", "-r", rev, "-T", r#"if(executable, "x")"#, "--", &fs])?;
    Ok(out.stdout.trim() == "x")
}

// --- applying it --------------------------------------------------------------------------

/// What a selection comes to: the paths jj is given, and the partly chosen
/// files as they should be, in a directory of their own.
pub(crate) struct Prepared {
    paths: Vec<String>,
    stage: Option<Stage>,
    built: Vec<(String, Vec<u8>)>,
}

/// Check `picks` against `change` as it is now, and build the files. `commit`
/// is the version they were drawn from.
pub(crate) fn prepare(root: &Path, change: &str, commit: Option<&str>, picks: &[Pick]) -> Result<Prepared, CoreError> {
    let c = commit_of(root, change)?;
    if commit != Some(c.commit.as_str()) {
        return Err(refused(MOVED));
    }
    let files = commit_diff::of_commit(root, &c.commit)?;
    let parts = parts(&c, &files, picks)?;
    let mut paths = Vec::new();
    let mut built = Vec::new();
    let mut stage = None;
    for p in &parts {
        // A renamed file's old name goes with it; a copied one's stays.
        if p.file().status == "R" {
            paths.extend(p.file().source.iter().map(|s| exact_file(s)));
        }
        paths.push(exact_file(&p.file().path));
        let Part::Some(f, chosen) = p else { continue };
        let (was, is) = (commit_rev(&c.parents[0])?, commit_rev(&c.commit)?);
        let old = if f.status == "A" { Vec::new() } else { file_bytes(root, &was, &f.path, None)? };
        let new = if f.status == "D" { Vec::new() } else { file_bytes(root, &is, &f.path, None)? };
        let bytes = apply(&old, &new, &f.units, chosen).ok_or_else(|| refused(format!("{} can only be chosen whole", f.path)))?;
        // A new mode is a part of its own, without lines.
        let mode = f.units.iter().zip(chosen).any(|(u, p)| u.lines.is_empty() && !p.is_empty());
        let side = if f.status == "A" || (mode && f.status != "D") { &is } else { &was };
        let dir = match &stage {
            Some(Stage(d)) => d.clone(),
            None => stage.insert(Stage::new()?).0.clone(),
        };
        write_staged(&dir, &f.path, &bytes, executable(root, side, &f.path)?)?;
        built.push((f.path.clone(), bytes));
    }
    Ok(Prepared { paths, stage, built })
}

fn write_staged(dir: &Path, file: &str, bytes: &[u8], executable: bool) -> Result<(), CoreError> {
    use std::os::unix::fs::PermissionsExt;
    if file.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return Err(refused(format!("not a path in this repo: {file:?}")));
    }
    let to = dir.join(file);
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&to, bytes)?;
    std::fs::set_permissions(&to, std::fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 }))?;
    Ok(())
}

impl Prepared {
    /// `command` (a split or a squash) with this selection: tried, checked,
    /// then run. `selected`: the revset that will name the chosen part alone,
    /// for a split, whose files can then be checked against the ones built.
    pub(crate) fn run(&self, root: &Path, command: &[&str], selected: Option<&str>) -> Result<(), CoreError> {
        let mut args: Vec<String> = command.iter().map(|s| s.to_string()).collect();
        if let Some(Stage(dir)) = &self.stage {
            let from = format!("{}/.", dir.to_str().ok_or_else(|| CoreError::Io("the temp directory's name isn't UTF-8".into()))?);
            for c in tool_config("conch-pick", "/bin/cp", "edit-args", &["-Rpf", &from, "$right"]) {
                args.extend(["--config".to_string(), c]);
            }
            args.extend(["--tool".to_string(), "conch-pick".to_string()]);
        }
        args.push("--".into());
        args.extend(self.paths.iter().cloned());
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        match try_out(root, &args)? {
            Tried::Nothing => return Err(refused("That changes nothing")),
            Tried::Would(t) => self.check(root, &t, selected)?,
        }
        jj(root, &args).map(|_| ())
    }

    fn check(&self, root: &Path, t: &Trial, selected: Option<&str>) -> Result<(), CoreError> {
        if !t.disk(root)?.is_empty() {
            return Err(refused("That would change what the commits add up to, so nothing was done"));
        }
        let args = ["log", "--no-graph", "-r", "conflicts() & mutable()", "-T", r#""x""#];
        let mut now = vec!["--ignore-working-copy"];
        now.extend(args);
        if t.read(root, &args)?.len() > jj(root, &now)?.stdout.len() {
            return Err(refused("Those edits build on others that would stay behind, so this would leave a conflict. Choose those too"));
        }
        if let Some(rev) = selected {
            for (path, bytes) in &self.built {
                // Every line of a new file left out leaves no file; that is
                // "nothing chosen", so a built file is always there.
                if file_bytes(root, rev, path, Some(t))? != *bytes {
                    return Err(refused(format!("{path} didn't come out as chosen, so nothing was done")));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::{act, Action};
    use crate::vcs::fixture::{colocated, jj_in};
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct T {
        d: PathBuf,
        id: String,
        below: String,
    }

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
        }
    }

    fn numbered(n: usize) -> String {
        (1..=n).map(|i| format!("l{i}\n")).collect()
    }

    impl T {
        /// `main`, `below` (made by `before`), `work` (made by `after`), then
        /// `above` and `@`, each with an edit.
        fn new(name: &str, before: impl Fn(&Path), after: impl Fn(&Path)) -> Option<T> {
            let d = colocated(name)?;
            for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
                jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
            }
            jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
            before(&d);
            jj_in(&d, &["commit", "-m", "below"]);
            after(&d);
            jj_in(&d, &["commit", "-m", "work"]);
            put(&d, "above.txt", b"above\n");
            jj_in(&d, &["commit", "-m", "above"]);
            put(&d, "mine.txt", b"mine\n");
            jj_in(&d, &["st"]);
            let at = |rev: &str| commit_diff::commits(&d, rev).unwrap()[0].change.clone();
            let (id, below) = (at("@--"), at("@---"));
            Some(T { d, id, below })
        }
        fn commit(&self) -> String {
            commit_of(&self.d, &self.id).unwrap().commit
        }
        fn files(&self) -> Vec<FileDiff> {
            commit_diff::of_commit(&self.d, &self.commit()).unwrap().to_vec()
        }
        fn split(&self, picks: Vec<Pick>) -> Result<String, CoreError> {
            let a = Action::Split { change: self.id.clone(), files: vec![], message: "first".into(), picks: Some(picks), commit: Some(self.commit()) };
            self.unchanged(|| act(&self.d, &a))
        }
        fn mv(&self, into: &str, picks: Vec<Pick>) -> Result<String, CoreError> {
            let a = Action::Move { change: self.id.clone(), into: into.into(), files: vec![], picks: Some(picks), commit: Some(self.commit()) };
            self.unchanged(|| act(&self.d, &a))
        }
        /// Run it: whatever it does, the stack adds up to the same files, the
        /// disk isn't touched, nothing new is in conflict, no stage is left,
        /// and one Undo takes it back.
        fn unchanged(&self, f: impl Fn() -> Result<String, CoreError>) -> Result<String, CoreError> {
            let (tree, disk, log) = (self.tree("@"), self.disk(), self.log());
            let out = f();
            assert_eq!(self.tree("@"), tree, "the final tree");
            assert_eq!(self.disk(), disk, "the disk");
            assert!(!self.log().contains("conflict"), "{}", self.log());
            if out.is_ok() {
                let done = (self.log(), jj(&self.d, &["op", "log", "--no-graph", "-n", "1", "-T", "id"]).unwrap().stdout);
                act(&self.d, &Action::Undo { edits: false }).unwrap();
                assert_eq!(self.log(), log, "one undo takes it back");
                jj(&self.d, &["op", "restore", done.1.trim()]).unwrap();
                assert_eq!(self.log(), done.0);
            } else {
                assert_eq!(self.log(), log, "a refusal changes nothing");
            }
            out
        }
        fn log(&self) -> String {
            let t = r#"commit_id ++ if(conflict, " conflict") ++ "\n""#;
            jj(&self.d, &["--ignore-working-copy", "log", "--no-graph", "-r", "main..@", "-T", t]).unwrap().stdout
        }
        /// git's tree id: every path, mode and byte.
        fn tree(&self, rev: &str) -> String {
            let c = commit_diff::commits(&self.d, rev).unwrap()[0].commit.clone();
            crate::git::run(&self.d, &["rev-parse", &format!("{c}^{{tree}}")]).unwrap().stdout
        }
        fn disk(&self) -> Vec<(String, u32, Vec<u8>)> {
            let mut out: Vec<_> = std::fs::read_dir(&self.d)
                .unwrap()
                .flatten()
                .filter(|e| e.file_type().unwrap().is_file())
                .map(|e| (e.file_name().to_string_lossy().into_owned(), e.metadata().unwrap().permissions().mode(), std::fs::read(e.path()).unwrap()))
                .collect();
            out.sort();
            out
        }
        fn show(&self, rev: &str, f: &str) -> Vec<u8> {
            file_bytes(&self.d, rev, f, None).unwrap_or_else(|e| panic!("{f} in {rev}: {e}"))
        }
        fn paths(&self, rev: &str) -> Vec<String> {
            let c = commit_diff::commits(&self.d, rev).unwrap()[0].commit.clone();
            commit_diff::of_commit(&self.d, &c).unwrap().iter().map(|f| f.path.clone()).collect()
        }
        fn first(&self) -> String {
            format!("change_id({})", self.id)
        }
    }

    fn put(d: &Path, f: &str, bytes: &[u8]) {
        let p = d.join(f);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, bytes).unwrap();
    }

    fn mode(d: &Path, f: &str, m: u32) {
        std::fs::set_permissions(d.join(f), std::fs::Permissions::from_mode(m)).unwrap();
    }

    fn whole(path: &str) -> Pick {
        Pick { path: path.into(), units: None }
    }

    fn some(path: &str, unit: usize, lines: Option<&[usize]>) -> Pick {
        Pick { path: path.into(), units: Some(vec![PickUnit { unit, lines: lines.map(<[usize]>::to_vec) }]) }
    }

    #[test]
    fn two_hunks_of_one_file_land_in_two_commits() {
        let edited = numbered(30).replace("l5\n", "five\n").replace("l25\n", "twentyfive\n");
        let Some(t) = T::new("pk-hunks", |d| put(d, "f.txt", numbered(30).as_bytes()), |d| put(d, "f.txt", edited.as_bytes())) else { return };
        t.split(vec![some("f.txt", 1, None)]).unwrap();
        assert_eq!(t.show(&t.first(), "f.txt"), numbered(30).replace("l25\n", "twentyfive\n").as_bytes());
        let rest = format!("{}+", t.first());
        assert_eq!(t.show(&rest, "f.txt"), edited.as_bytes());
        let c = &commit_diff::commits(&t.d, &rest).unwrap()[0];
        assert_eq!(c.description, "work", "the rest keeps the message");
    }

    #[test]
    fn one_line_of_a_hunk_moves_down_or_up() {
        let edited = numbered(9).replace("l5\n", "five\nand\nmore\n");
        let Some(t) = T::new("pk-line", |d| put(d, "f.txt", numbered(9).as_bytes()), |d| put(d, "f.txt", edited.as_bytes())) else { return };
        let u = &t.files()[0].units[0];
        let and = u.lines.iter().position(|l| l == "+and").unwrap();
        let below = t.below.clone();
        t.mv(&below, vec![some("f.txt", 0, Some(&[and]))]).unwrap();
        assert_eq!(t.show(&format!("change_id({below})"), "f.txt"), numbered(9).replace("l5\n", "l5\nand\n").as_bytes());
        // And one into the working copy, above.
        let u = &t.files()[0].units[0];
        let more = u.lines.iter().position(|l| l == "+more").unwrap();
        let top = commit_diff::commits(&t.d, "@").unwrap()[0].change.clone();
        t.mv(&top, vec![some("f.txt", 0, Some(&[more]))]).unwrap();
        assert!(!String::from_utf8(t.show(&t.first(), "f.txt")).unwrap().contains("more"));
        assert_eq!(t.show("@", "f.txt"), edited.as_bytes());
    }

    #[test]
    fn endings_modes_and_odd_names_round_trip() {
        let odd = "sub dir/-o \"q\" \\ é $right.txt";
        let before = |d: &Path| {
            put(d, "dos.txt", b"a\r\nb\r\nc\r\n");
            put(d, "tail.txt", b"one\ntwo");
            put(d, "gone.txt", b"1\n2\n3\n");
            put(d, "run.sh", b"#!/bin/sh\necho 1\n");
            put(d, ".gitignore", b"*.log\n");
            put(d, odd, b"x\n");
        };
        let after = |d: &Path| {
            put(d, "dos.txt", b"a\r\nB\r\nB2\r\nc\r\n");
            put(d, "tail.txt", b"one\ntwo\nthree");
            std::fs::remove_file(d.join("gone.txt")).unwrap();
            put(d, "run.sh", b"#!/bin/sh\necho 2\n");
            mode(d, "run.sh", 0o755);
            put(d, "new.sh", b"one of its own\nand more, unlike the others\n");
            mode(d, "new.sh", 0o755);
            put(d, odd, b"x\ny\nz\n");
        };
        let Some(t) = T::new("pk-odd", before, after) else { return };
        let files = t.files();
        let line = |path: &str, text: &str| {
            let f = files.iter().find(|f| f.path == path).unwrap_or_else(|| panic!("{path}"));
            assert!(f.lines_pickable, "{f:?}");
            let (u, unit) = f.units.iter().enumerate().find(|(_, u)| u.lines.iter().any(|l| l == text)).unwrap_or_else(|| panic!("{f:?}"));
            some(path, u, Some(&[unit.lines.iter().position(|l| l == text).unwrap()]))
        };
        t.split(vec![
            line("dos.txt", "+B2\r"),
            // The old last line had no line break; a line after it needs one.
            line("tail.txt", "+three"),
            line("gone.txt", "-2"),
            line("run.sh", "+echo 2"),
            line("new.sh", "+one of its own"),
            line(odd, "+z"),
        ])
        .unwrap();
        let f = t.first();
        assert_eq!(t.show(&f, "dos.txt"), b"a\r\nb\r\nB2\r\nc\r\n");
        assert_eq!(t.show(&f, "tail.txt"), b"one\ntwo\nthree");
        assert_eq!(t.show(&f, "gone.txt"), b"1\n3\n");
        assert_eq!(t.show(&f, "run.sh"), b"#!/bin/sh\necho 1\necho 2\n");
        assert_eq!(t.show(&f, "new.sh"), b"one of its own\n");
        assert_eq!(t.show(&f, odd), b"x\nz\n");
        let x = |rev: &str, p: &str| executable(&t.d, rev, p).unwrap();
        assert!(!x(&f, "run.sh") && x(&f, "new.sh") && x("@", "run.sh"), "the mode wasn't chosen, the new file's is its own");
    }

    #[test]
    fn a_new_mode_alone_can_be_chosen() {
        let after = |d: &Path| {
            put(d, "run.sh", b"a\nb\n");
            mode(d, "run.sh", 0o755);
        };
        let Some(t) = T::new("pk-mode", |d| put(d, "run.sh", b"a\n"), after) else { return };
        let f = &t.files()[0];
        assert!(f.units[0].whole.is_some() && f.units.len() == 2, "{f:?}");
        t.split(vec![some("run.sh", 0, None)]).unwrap();
        assert_eq!(t.show(&t.first(), "run.sh"), b"a\n");
        assert!(executable(&t.d, &t.first(), "run.sh").unwrap());
    }

    #[test]
    fn whole_files_of_every_kind_split_off_and_a_rename_stays_one() {
        let before = |d: &Path| {
            put(d, "old name.txt", numbered(20).as_bytes());
            put(d, "b.bin", &[0, 1, 2]);
            put(d, "from.txt", b"a file to copy\nwith some lines\nin it\n");
            std::os::unix::fs::symlink("z", d.join("link")).unwrap();
        };
        let after = |d: &Path| {
            std::fs::rename(d.join("old name.txt"), d.join("new name.txt")).unwrap();
            put(d, "b.bin", &[0, 3, 4]);
            std::fs::remove_file(d.join("link")).unwrap();
            std::os::unix::fs::symlink("b.bin", d.join("link")).unwrap();
            put(d, "from.txt", b"a file to copy\nwith some lines\nin it\nedited\n");
            put(d, "copy.txt", b"a file to copy\nwith some lines\nin it\n");
            put(d, "f.txt", b"1\n2\n");
        };
        let Some(t) = T::new("pk-whole", before, after) else { return };
        for f in ["b.bin", "link", "new name.txt"] {
            let file = t.files().into_iter().find(|x| x.path == f).unwrap();
            assert!(!file.lines_pickable, "{file:?}");
        }
        assert!(t.split(vec![some("link", 0, Some(&[0]))]).unwrap_err().to_string().contains("whole"));
        // Whole ones beside a partly chosen one, in one go.
        t.split(vec![whole("new name.txt"), whole("b.bin"), whole("copy.txt"), whole("link"), some("f.txt", 0, Some(&[1]))]).unwrap();
        assert_eq!(t.paths(&t.first()), ["b.bin", "copy.txt", "f.txt", "link", "new name.txt"]);
        assert_eq!(t.paths(&format!("{}+", t.first())), ["f.txt", "from.txt"], "a copy leaves its source's own edits behind");
        assert_eq!(t.show(&t.first(), "f.txt"), b"2\n");
    }

    #[test]
    fn nothing_everything_a_moved_commit_and_wrong_places_are_refused() {
        let after = |d: &Path| {
            put(d, "f.txt", b"1\n2\n");
            put(d, "g.txt", b"g\n");
        };
        let Some(t) = T::new("pk-refuse", |d| put(d, "z", b"z\n"), after) else { return };
        let says = |picks: Vec<Pick>, what: &str| {
            for r in [t.split(picks.clone()), t.mv(&t.below, picks.clone())] {
                let e = r.expect_err(what).to_string();
                assert!(e.contains(what), "{e}");
            }
        };
        says(vec![], "Choose something");
        says(vec![some("f.txt", 0, Some(&[])), Pick { path: "g.txt".into(), units: Some(vec![]) }], "Choose something");
        says(vec![whole("f.txt"), whole("g.txt")], "everything");
        says(vec![some("f.txt", 0, Some(&[0, 1])), whole("g.txt")], "everything");
        says(vec![some("f.txt", 0, Some(&[9]))], "doesn't have that line");
        says(vec![some("f.txt", 4, None)], "doesn't have that part");
        says(vec![whole("above.txt")], "isn't in this commit");
        says(vec![whole("f.txt"), whole("f.txt")], "twice");
        // Drawn from an older version, or from none.
        let was = t.commit();
        jj_in(&t.d, &["describe", "-m", "reworded", &t.id]);
        for commit in [Some(was), None] {
            let a = Action::Split { change: t.id.clone(), files: vec![], message: "x".into(), picks: Some(vec![whole("f.txt")]), commit };
            assert_eq!(t.unchanged(|| act(&t.d, &a)).unwrap_err().to_string(), MOVED);
        }
    }

    /// `work` edits a line `below` wrote; what came before it can't take that.
    #[test]
    fn a_move_that_would_leave_a_conflict_is_refused() {
        let Some(t) = T::new("pk-conflict", |d| put(d, "f.txt", b"new\n"), |d| put(d, "f.txt", b"edited\nplus\n")) else { return };
        let plus = t.files()[0].units[0].lines.iter().position(|l| l == "+edited").unwrap();
        // Into the commit above it is fine; under `below` it isn't.
        let base = commit_diff::commits(&t.d, "main").unwrap()[0].commit.clone();
        jj_in(&t.d, &["new", "--no-edit", "--insert-before", &t.below, "-m", "lowest"]);
        let _ = base;
        let lowest = commit_diff::commits(&t.d, "description(substring:\"lowest\")").unwrap()[0].change.clone();
        let e = t.mv(&lowest, vec![some("f.txt", 0, Some(&[plus]))]).unwrap_err().to_string();
        assert!(e.contains("would leave a conflict"), "{e}");
    }

    #[test]
    fn the_working_copy_splits_with_the_disk_untouched() {
        let Some(t) = T::new("pk-wc", |d| put(d, "f.txt", numbered(20).as_bytes()), |d| put(d, "g.txt", b"g\n")) else { return };
        put(&t.d, "f.txt", numbered(20).replace("l2\n", "two\n").replace("l18\n", "eighteen\n").as_bytes());
        jj_in(&t.d, &["st"]);
        let c = commit_diff::commits(&t.d, "@").unwrap().remove(0);
        let a = Action::Split { change: c.change, files: vec![], message: "a part".into(), picks: Some(vec![some("f.txt", 0, None)]), commit: Some(c.commit) };
        t.unchanged(|| act(&t.d, &a)).unwrap();
        assert_eq!(t.paths("@-"), ["f.txt"]);
        assert_eq!(t.paths("@"), ["f.txt", "mine.txt"]);
        assert_eq!(t.show("@-", "f.txt"), numbered(20).replace("l2\n", "two\n").as_bytes());
    }
}
