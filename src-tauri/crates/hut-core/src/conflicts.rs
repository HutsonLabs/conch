// conflicts: a commit's conflicts, side by side, and settling them.
//
// jj keeps a conflict in the commit. Written out with the "snapshot" marker
// style, each shows both sides and the original whole, with what they come
// from, between markers longer than anything like one in the file; that text
// is what is read here ([`parse`]). A file settled in part keeps jj's own
// text for the conflicts left, and jj reads them back.
//
// [`settle`] applies to the commit itself with `jj resolve` and a tool of
// Conch's that copies the finished text in, so the commits above rebase onto
// it as part of the one operation. It is tried first without taking effect,
// and refused unless the file then reads exactly as put together here.
//
// Where lines can't say it (a binary file, one side deleting the file), a
// side is taken whole. More than two sides is left to the file itself.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::changes::MOVED;
use crate::commit_diff::commits;
use crate::jj::{exact_file, file_bytes, jj, tool_config, try_out, Stage, Tried, Trial};
use crate::review::commit_of;
use crate::CoreError;

/// Lines shown around a conflict.
const NEAR: usize = 3;
/// A file longer than this isn't taken apart.
const MAX_BYTES: usize = 2 * 1024 * 1024;

const SNAPSHOT: &str = "ui.conflict-marker-style=\"snapshot\"";

fn refused(m: impl Into<String>) -> CoreError {
    CoreError::Refused(m.into())
}

// --- jj's text ----------------------------------------------------------------------------

/// One conflict: the sides as they are in the files, and jj's own text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Clash {
    sides: [String; 2],
    base: String,
    raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Text(String),
    Clash(Clash),
}

/// A file with its conflicts taken apart.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Parsed {
    parts: Vec<Part>,
    /// How long jj's markers are here.
    marker: usize,
    /// Each side's label, as jj wrote it.
    labels: [String; 2],
}

/// How many `c`s a line starts with.
fn run_of(line: &str, c: char) -> usize {
    line.chars().take_while(|x| *x == c).count()
}

/// What follows a marker of exactly `n` `c`s and a space.
fn marker(line: &str, c: char, n: usize) -> Option<&str> {
    (run_of(line, c) == n).then(|| line[n..].trim_end_matches(['\r', '\n'])).and_then(|r| r.strip_prefix(' '))
}

/// "conflict 2 of 3" → 3.
fn count_of(rest: &str) -> Option<usize> {
    rest.strip_prefix("conflict ")?.split_once(" of ")?.1.split(' ').next()?.parse().ok()
}

/// jj's text with snapshot markers → its parts. None for anything but
/// two-sided conflicts written the way jj writes them.
fn parse(text: &str) -> Option<Parsed> {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    // jj makes its markers longer than any run like one in the file.
    let start = |l: &str| Some((run_of(l, '<'), count_of(marker(l, '<', run_of(l, '<'))?)?));
    let (n, total) = lines.iter().filter_map(|l| start(l)).filter(|(n, _)| *n >= 7).max_by_key(|(n, _)| *n)?;
    let mut parts = Vec::new();
    let mut labels: Option<[String; 2]> = None;
    let mut plain = String::new();
    let mut i = 0;
    while i < lines.len() {
        if marker(lines[i], '<', n).and_then(count_of).is_none() {
            plain.push_str(lines[i]);
            i += 1;
            continue;
        }
        let from = i;
        // side, original, side
        let mut texts: Vec<String> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        i += 1;
        for c in ['+', '-', '+'] {
            names.push(marker(lines.get(i)?, c, n)?.to_string());
            i += 1;
            let mut t = String::new();
            while !['+', '-', '>', '%', '\\'].iter().any(|c| run_of(lines.get(i).unwrap_or(&""), *c) == n) {
                t.push_str(lines.get(i)?);
                i += 1;
            }
            texts.push(t);
        }
        let end = lines.get(i)?;
        marker(end, '>', n)?.strip_suffix(" ends")?;
        i += 1;
        // At the end of a file where a side has no last line break, jj adds
        // one (of the file's kind, as its markers end) to every side, and
        // leaves the end marker without.
        if !end.ends_with('\n') {
            for t in &mut texts {
                t.pop()?;
                if lines[from].ends_with("\r\n") && t.ends_with('\r') {
                    t.pop();
                }
            }
        }
        if !plain.is_empty() {
            parts.push(Part::Text(std::mem::take(&mut plain)));
        }
        let [a, base, b]: [String; 3] = texts.try_into().ok()?;
        let [one, _, two]: [String; 3] = names.try_into().ok()?;
        labels.get_or_insert([one, two]);
        parts.push(Part::Clash(Clash { sides: [a, b], base, raw: lines[from..i].concat() }));
    }
    if !plain.is_empty() {
        parts.push(Part::Text(plain));
    }
    let found = parts.iter().filter(|p| matches!(p, Part::Clash(_))).count();
    (found == total).then_some(Parsed { parts, marker: n, labels: labels? })
}

// --- what the view shows ---------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    /// The two sides' lines.
    pub sides: [String; 2],
    /// The lines both started from.
    pub original: String,
    /// A few lines around it.
    pub before: String,
    pub after: String,
    /// It is the end of the file: what is chosen is the end, exactly.
    pub last: bool,
}

/// How a conflicted file can be settled.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Conflict by conflict.
    Text,
    /// One side or the other, whole.
    Sides,
    /// Only by editing the file.
    Open,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    pub kind: Kind,
    /// Why it isn't settled conflict by conflict.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// Where each side comes from: "main", "Your commit: <title>".
    pub labels: Vec<String>,
    /// The side that deletes the file, 0 or 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletes: Option<usize>,
    pub conflicts: Vec<Conflict>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Conflicts {
    pub change: String,
    pub commit: String,
    pub description: String,
    /// This workspace's working copy.
    pub current: bool,
    pub files: Vec<ConflictFile>,
}

fn read(root: &Path, args: &[&str]) -> Result<String, CoreError> {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    jj(root, &all).map(|o| o.stdout)
}

/// `path` of commit `rev` as jj writes it, conflicts and all.
fn text_of(root: &Path, rev: &str, path: &str, at: Option<&Trial>) -> Result<Vec<u8>, CoreError> {
    crate::jj::file_bytes_with(root, rev, path, at, &["--config", SNAPSHOT])
}

/// What a file's conflict is, before its text is looked at.
struct Listed {
    path: String,
    sides: usize,
    /// jj's words after the path: "2-sided conflict including 1 deletion".
    said: String,
}

fn listed(root: &Path, rev: &str) -> Result<Vec<Listed>, CoreError> {
    let t = r#"self.conflicted_files().map(|f| "[" ++ stringify(f.path()).escape_json() ++ "," ++ f.conflict_side_count() ++ "]").join("\n")"#;
    let out = read(root, &["log", "--no-graph", "-r", rev, "-T", t])?;
    out.lines()
        .filter(|l| !l.is_empty())
        .map(|l| {
            let (path, sides): (String, usize) =
                serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj log printed an unexpected line: {e}")))?;
            let said = read(root, &["resolve", "--list", "-r", rev, "--", &exact_file(&path)])?;
            let said = said.rfind("-sided conflict").map(|i| said[i..].trim().to_string()).unwrap_or_default();
            Ok(Listed { path, sides, said })
        })
        .collect()
}

/// jj's side label (`kxyzkxyz 4fce77f1 "title" (note)`) in the user's words.
fn label(root: &Path, base: &(String, String), raw: &str, nth: usize) -> String {
    let plain = || format!("Side {}", nth + 1);
    let Some(id) = raw.split(' ').nth(1).filter(|h| h.len() >= 8 && h.bytes().all(|b| b.is_ascii_hexdigit())) else { return plain() };
    let rev = format!("commit_id({id})");
    let Some(c) = commits(root, &rev).ok().and_then(|mut c| c.pop()) else { return plain() };
    let landed = read(root, &["log", "--no-graph", "-r", &format!("{rev} & ::{}", base.0), "-T", "\"x\""]);
    if landed.is_ok_and(|o| !o.is_empty()) {
        return base.1.clone();
    }
    format!("Your commit: {}", c.description.lines().next().filter(|t| !t.is_empty()).unwrap_or("no message"))
}

fn one_file(root: &Path, rev: &str, base: &(String, String), l: &Listed) -> Result<ConflictFile, CoreError> {
    let mut file = ConflictFile {
        path: l.path.clone(),
        kind: Kind::Open,
        why: Some("More than two versions of this file meet here".into()),
        labels: Vec::new(),
        deletes: None,
        conflicts: Vec::new(),
    };
    if l.sides != 2 {
        return Ok(file);
    }
    let bytes = text_of(root, rev, &l.path, None)?;
    let labels = |raw: &[String; 2]| raw.iter().enumerate().map(|(i, r)| label(root, base, r, i)).collect();
    let special = l.said.contains(" including ");
    let text = std::str::from_utf8(&bytes).ok().filter(|t| !t.contains('\0') && t.len() <= MAX_BYTES);
    if let (false, Some(p)) = (special, text.and_then(parse)) {
        file.kind = Kind::Text;
        file.why = None;
        file.labels = labels(&p.labels);
        file.conflicts = shown(&p);
        return Ok(file);
    }
    file.kind = Kind::Sides;
    let lossy = String::from_utf8_lossy(&bytes);
    match parse(&lossy) {
        Some(p) => {
            file.labels = labels(&p.labels);
            if l.said.contains("deletion") {
                let empty = |s: usize| p.parts.iter().all(|x| matches!(x, Part::Clash(c) if c.sides[s].is_empty()));
                file.deletes = [0, 1].into_iter().find(|s| empty(*s));
            }
        }
        None => file.labels = vec!["Side 1".into(), "Side 2".into()],
    }
    file.why = Some(match (file.deletes, special) {
        (Some(_), _) => "One side deleted this file and the other edited it".into(),
        (None, true) => "The sides aren't both ordinary files".into(),
        _ if bytes.len() > MAX_BYTES => "This file is too large to settle line by line".into(),
        _ => "This isn't text that can be settled line by line".into(),
    });
    Ok(file)
}

fn shown(p: &Parsed) -> Vec<Conflict> {
    let near = |part: Option<&Part>, end: bool| -> String {
        let Some(Part::Text(t)) = part else { return String::new() };
        let lines: Vec<&str> = t.split_inclusive('\n').collect();
        if end { lines[lines.len().saturating_sub(NEAR)..].concat() } else { lines[..lines.len().min(NEAR)].concat() }
    };
    p.parts
        .iter()
        .enumerate()
        .filter_map(|(i, part)| {
            let Part::Clash(c) = part else { return None };
            Some(Conflict {
                sides: c.sides.clone(),
                original: c.base.clone(),
                before: near(i.checked_sub(1).and_then(|i| p.parts.get(i)), true),
                after: near(p.parts.get(i + 1), false),
                last: i + 1 == p.parts.len(),
            })
        })
        .collect()
}

/// The conflicts of `change`, file by file. A read: no snapshot.
pub fn list(path: &Path, change: &str) -> Result<Conflicts, CoreError> {
    let root = crate::changes::root_of(path)?;
    let c = commit_of(&root, change)?;
    let rev = crate::commit_diff::commit_rev(&c.commit)?;
    let base = crate::changes::base_of(&root);
    let files = listed(&root, &rev)?.iter().map(|l| one_file(&root, &rev, &base, l)).collect::<Result<_, _>>()?;
    Ok(Conflicts { change: c.change, commit: c.commit, description: c.description, current: c.current, files })
}

// --- settling ----------------------------------------------------------------------------------

/// How one conflict is settled: some of what it is made of, in order (0 the
/// original, 1 and 2 the sides), or a text of your own.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Settle {
    Take(Vec<usize>),
    Text(String),
}

/// What to do with a conflicted file: a side of it whole (1 or 2), or each
/// of its conflicts in turn, null for one left as it is.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Settled {
    Side(usize),
    Conflicts(Vec<Option<Settle>>),
}

/// The line break a conflict's lines use.
fn line_break(c: &Clash) -> &'static str {
    let all = [&c.sides[0], &c.sides[1], &c.base];
    let breaks: usize = all.iter().map(|t| t.matches('\n').count()).sum();
    let dos: usize = all.iter().map(|t| t.matches("\r\n").count()).sum();
    if dos * 2 > breaks { "\r\n" } else { "\n" }
}

/// One conflict's settled lines. `last`: nothing follows it in the file.
fn settled_text(c: &Clash, s: &Settle, last: bool) -> Result<String, CoreError> {
    let brk = line_break(c);
    let mut out = String::new();
    match s {
        Settle::Take(parts) => {
            if parts.is_empty() {
                return Err(refused("nothing was chosen for a conflict"));
            }
            for p in parts {
                // Lines after one with no line break start on their own line.
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push_str(brk);
                }
                out.push_str(match p {
                    0 => &c.base,
                    1 | 2 => &c.sides[p - 1],
                    _ => return Err(refused("a conflict has two sides and an original")),
                });
            }
        }
        // [`assemble`] marks the conflicts left with it.
        Settle::Text(t) if t.contains('\0') => return Err(refused("That has a character a text file can't")),
        // A text field knows only one kind of line break.
        Settle::Text(t) => out = t.replace("\r\n", "\n").replace('\n', brk),
    }
    if !last && !out.is_empty() && !out.ends_with('\n') {
        out.push_str(brk);
    }
    Ok(out)
}

/// The file with `how` applied, as parts: text joined up, and the conflicts
/// left.
fn assemble(p: &Parsed, how: &[Option<Settle>]) -> Result<Vec<Part>, CoreError> {
    let mut out: Vec<Part> = Vec::new();
    let mut add = |t: &str| match out.last_mut() {
        Some(Part::Text(have)) => have.push_str(t),
        _ => out.push(Part::Text(t.to_string())),
    };
    let mut at = how.iter();
    let mut left = Vec::new();
    for (i, part) in p.parts.iter().enumerate() {
        match part {
            Part::Text(t) => add(t),
            Part::Clash(c) => match at.next().ok_or_else(|| refused(MOVED))? {
                Some(s) => add(&settled_text(c, s, i + 1 == p.parts.len())?),
                None => {
                    // Marked by an empty text of its own, put back below.
                    left.push(c.clone());
                    add("\u{0}");
                }
            },
        }
    }
    if at.next().is_some() {
        return Err(refused(MOVED));
    }
    if left.is_empty() {
        return Ok(out);
    }
    let text = match out.pop() {
        Some(Part::Text(t)) => t,
        _ => String::new(),
    };
    let mut parts = Vec::new();
    for (i, t) in text.split('\u{0}').enumerate() {
        if i > 0 {
            parts.push(Part::Clash(left[i - 1].clone()));
        }
        if !t.is_empty() {
            parts.push(Part::Text(t.to_string()));
        }
    }
    Ok(parts)
}

fn written(parts: &[Part]) -> String {
    parts.iter().map(|p| match p { Part::Text(t) => t.as_str(), Part::Clash(c) => c.raw.as_str() }).collect()
}

/// Whether two files have the same text around the same conflicts; how jj
/// labels and numbers them may differ.
fn same_parts(a: &[Part], b: &[Part]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(a, b)| match (a, b) {
            (Part::Text(a), Part::Text(b)) => a == b,
            (Part::Clash(a), Part::Clash(b)) => a.sides == b.sides && a.base == b.base,
            _ => false,
        })
}

/// Settle `path` in `change`; `commit` is the version that was on screen and
/// `rev` names it once checked to be in the stack. One operation.
pub(crate) fn settle(root: &Path, change: &str, rev: &str, commit: &str, path: &str, how: &Settled) -> Result<String, CoreError> {
    let c = commit_of(root, change)?;
    if c.commit != commit {
        return Err(refused(MOVED));
    }
    let at = crate::commit_diff::commit_rev(commit)?;
    let l = listed(root, &at)?.into_iter().find(|l| l.path == path).ok_or_else(|| refused(format!("{path} has no conflict in this commit")))?;
    if l.sides != 2 {
        return Err(refused(format!("{path} has more than two sides: open the file and edit it")));
    }
    let file = exact_file(path);
    let how = match how {
        Settled::Side(n) => {
            let tool = match n {
                1 => ":ours",
                2 => ":theirs",
                _ => return Err(refused("a conflict has two sides")),
            };
            jj(root, &["resolve", "-r", rev, "--tool", tool, "--", &file])?;
            return Ok("Conflict fixed".into());
        }
        Settled::Conflicts(how) => how,
    };
    if how.iter().all(Option::is_none) {
        return Err(refused("Choose something for at least one conflict first"));
    }
    let bytes = text_of(root, &at, path, None)?;
    let cant = || refused(format!("{path} can't be settled line by line: take a side, or open the file"));
    let text = String::from_utf8(bytes).ok().filter(|t| !t.contains('\0') && t.len() <= MAX_BYTES).ok_or_else(cant)?;
    let parsed = parse(&text).filter(|_| !l.said.contains(" including ")).ok_or_else(cant)?;
    let parts = assemble(&parsed, how)?;
    let left = parts.iter().filter(|p| matches!(p, Part::Clash(_))).count();
    let one_by_one = || refused("What you wrote looks like jj's own conflict markers, so this file can only be saved once every conflict in it is settled");
    if left > 0 {
        let like = |l: &str| ['<', '>', '+', '-', '%', '=', '|', '\\'].iter().any(|c| run_of(l, *c) >= parsed.marker);
        if parts.iter().any(|p| matches!(p, Part::Text(t) if t.lines().any(like))) {
            return Err(one_by_one());
        }
    }
    let out = written(&parts);

    let stage = Stage::new()?;
    let from = stage.0.join("settled");
    std::fs::write(&from, &out)?;
    let from = from.to_str().ok_or_else(|| CoreError::Io("the temp directory's name isn't UTF-8".into()))?;
    let mut args: Vec<String> = ["resolve", "-r", rev].map(str::to_string).to_vec();
    let markers = [
        "merge-tools.conch-settle.conflict-marker-style=\"snapshot\"".to_string(),
        // Off, whatever the text says is the text.
        format!("merge-tools.conch-settle.merge-tool-edits-conflict-markers={}", left > 0),
    ];
    for c in tool_config("conch-settle", "/bin/cp", "merge-args", &["-f", from, "$output"]).into_iter().chain(markers) {
        args.extend(["--config".to_string(), c]);
    }
    args.extend(["--tool", "conch-settle", "--", &file].map(str::to_string));
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let Tried::Would(t) = try_out(root, &args)? else { return Err(refused("That changes nothing")) };
    let after = text_of(root, rev, path, Some(&t))?;
    let right = if left == 0 {
        after == out.as_bytes() && !still_conflicted(root, &t, rev, path)?
    } else {
        std::str::from_utf8(&after).ok().and_then(parse).is_some_and(|p| same_parts(&p.parts, &parts))
    };
    if !right {
        return Err(refused(if left == 0 {
            "The file didn't come out as shown, so nothing was saved"
        } else {
            "These conflicts can't be kept apart: settle all of them in this file, then save"
        }));
    }
    jj(root, &args)?;
    Ok(if left == 0 { "Conflict fixed".into() } else { format!("Saved, {left} left in this file") })
}

fn still_conflicted(root: &Path, t: &Trial, rev: &str, path: &str) -> Result<bool, CoreError> {
    let out = t.read(root, &["log", "--no-graph", "-r", rev, "-T", r#"self.conflicted_files().map(|f| stringify(f.path()).escape_json()).join("\n")"#])?;
    Ok(out.lines().any(|l| serde_json::from_str::<String>(l).is_ok_and(|p| p == path)))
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

    /// One file as the original, `main` and the commit have it; None: gone.
    type Case<'a> = (&'a str, Option<&'a [u8]>, Option<&'a [u8]>, Option<&'a [u8]>);

    fn put(d: &Path, f: &str, b: Option<&[u8]>) {
        match b {
            Some(b) => std::fs::write(d.join(f), b).unwrap(),
            None => {
                let _ = std::fs::remove_file(d.join(f));
            }
        }
    }

    impl T {
        /// `mine` rebased from under `main`'s edits onto them, with `above`
        /// and `@` on top.
        fn new(name: &str, files: &[Case]) -> Option<T> {
            let d = colocated(name)?;
            for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
                jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
            }
            files.iter().for_each(|f| put(&d, f.0, f.1));
            jj_in(&d, &["commit", "-m", "base"]);
            files.iter().for_each(|f| put(&d, f.0, f.2));
            jj_in(&d, &["commit", "-m", "upstream"]);
            jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
            jj_in(&d, &["new", "@--"]);
            files.iter().for_each(|f| put(&d, f.0, f.3));
            jj_in(&d, &["commit", "-m", "mine \"q\""]);
            put(&d, "above.txt", Some(b"above\n"));
            jj_in(&d, &["commit", "-m", "above"]);
            jj_in(&d, &["rebase", "-s", "@--", "-o", "main"]);
            let id = commits(&d, "@--").unwrap()[0].change.clone();
            Some(T { d, id })
        }
        fn see(&self) -> Conflicts {
            list(&self.d, &self.id).unwrap()
        }
        fn file(&self, p: &str) -> ConflictFile {
            self.see().files.into_iter().find(|f| f.path == p).unwrap_or_else(|| panic!("{p}"))
        }
        fn settle(&self, path: &str, how: Settled) -> Result<String, CoreError> {
            let a = Action::Resolve { change: self.id.clone(), commit: self.see().commit, path: path.into(), how };
            act(&self.d, &a)
        }
        fn each(&self, path: &str, how: Vec<Option<Settle>>) -> Result<String, CoreError> {
            self.settle(path, Settled::Conflicts(how))
        }
        fn show(&self, rev: &str, f: &str) -> Vec<u8> {
            file_bytes(&self.d, rev, f, None).unwrap()
        }
        fn mine(&self) -> String {
            format!("change_id({})", self.id)
        }
        fn conflicted(&self) -> String {
            read(&self.d, &["log", "--no-graph", "-r", "conflicts() & main..@", "-T", "description.first_line() ++ \"|\""]).unwrap()
        }
        fn undo(&self) {
            act(&self.d, &Action::Undo { edits: false }).unwrap();
        }
    }

    fn take(v: &[usize]) -> Option<Settle> {
        Some(Settle::Take(v.to_vec()))
    }

    const F: Case = (
        "f.txt",
        Some(b"top\none\nm1\nm2\nm3\nm4\nm5\ntwo\nend\n"),
        Some(b"top\none B\nm1\nm2\nm3\nm4\nm5\ntwo B\nend\n"),
        Some(b"top\none A\nm1\nm2\nm3\nm4\nm5\ntwo A\nend\n"),
    );

    #[test]
    fn both_sides_and_the_original_show_with_where_they_come_from() {
        let Some(t) = T::new("cf-show", &[F]) else { return };
        let op = crate::vcs::op_token(&t.d);
        let f = t.file("f.txt");
        assert_eq!(crate::vcs::op_token(&t.d), op, "a read adds no operation");
        assert_eq!((f.kind, f.labels.as_slice()), (Kind::Text, ["main".to_string(), "Your commit: mine \"q\"".to_string()].as_slice()));
        assert_eq!(f.conflicts.len(), 2);
        let c = &f.conflicts[0];
        assert_eq!((c.sides[0].as_str(), c.sides[1].as_str(), c.original.as_str()), ("one B\n", "one A\n", "one\n"));
        assert_eq!((c.before.as_str(), c.after.as_str(), c.last), ("top\n", "m1\nm2\nm3\n", false));
    }

    #[test]
    fn settling_below_clears_it_above_exactly_as_chosen_and_undoes_in_one_step() {
        let Some(t) = T::new("cf-settle", &[F]) else { return };
        assert_eq!(t.conflicted(), "|above|mine \"q\"|");
        let was = t.see().commit;
        t.each("f.txt", vec![take(&[2, 1]), Some(Settle::Text("mine and\ntheirs".into()))]).unwrap();
        let want = b"top\none A\none B\nm1\nm2\nm3\nm4\nm5\nmine and\ntheirs\nend\n";
        assert_eq!(t.show(&t.mine(), "f.txt"), want);
        assert_eq!(t.conflicted(), "");
        assert_eq!(std::fs::read(t.d.join("f.txt")).unwrap(), want, "the file on disk is the settled one");
        t.undo();
        assert_eq!(t.see().commit, was);
        // The original, and a text with nothing in it.
        t.each("f.txt", vec![take(&[0]), Some(Settle::Text(String::new()))]).unwrap();
        assert_eq!(t.show(&t.mine(), "f.txt"), b"top\none\nm1\nm2\nm3\nm4\nm5\nend\n");
    }

    #[test]
    fn a_file_saved_part_way_keeps_the_rest_as_a_conflict() {
        let Some(t) = T::new("cf-part", &[F]) else { return };
        let second = t.file("f.txt").conflicts[1].clone();
        assert!(t.each("f.txt", vec![take(&[1]), None]).unwrap().contains("1 left"));
        let f = t.file("f.txt");
        assert_eq!(f.conflicts.len(), 1);
        assert_eq!((&f.conflicts[0].sides, &f.conflicts[0].original), (&second.sides, &second.original));
        assert_eq!(f.labels, ["main", "Your commit: mine \"q\""]);
        t.each("f.txt", vec![take(&[2])]).unwrap();
        assert_eq!(t.show(&t.mine(), "f.txt"), b"top\none B\nm1\nm2\nm3\nm4\nm5\ntwo A\nend\n");
        assert_eq!(t.conflicted(), "");
    }

    /// Taking one side everywhere gives what jj's own `:ours` and `:theirs`
    /// give, byte for byte, whatever the file's endings.
    #[test]
    fn every_kind_of_ending_comes_out_as_jj_itself_would_write_it() {
        let cases: Vec<Case> = vec![
            F,
            ("eol.txt", Some(b"one\ntwo"), Some(b"one\n2\n"), Some(b"one\nTWO")),
            ("eol2.txt", Some(b"one\ntwo"), Some(b"one\n2"), Some(b"one\n")),
            ("dos.txt", Some(b"a\r\nb\r\nc\r\n"), Some(b"a\r\nB\r\nc\r\n"), Some(b"a\r\nbb\r\nc\r\n")),
            ("doseol.txt", Some(b"a\r\nb"), Some(b"a\r\nB\r\n"), Some(b"a\r\nbb")),
            ("marks.txt", Some(b"x\n<<<<<<< conflict 1 of 1\ny\n"), Some(b"x\n<<<<<<< conflict 1 of 1\nY\n"), Some(b"x\n<<<<<<< conflict 1 of 1\nyy\n")),
            ("add.txt", None, Some(b"theirs\n"), Some(b"mine\n")),
            ("cut.txt", Some(b"1\n2\n"), Some(b"1\n"), Some(b"1\n3\n")),
        ];
        let Some(t) = T::new("cf-bytes", &cases) else { return };
        assert_eq!(t.see().files.len(), cases.len());
        for (path, _, main, mine) in &cases {
            let f = t.file(path);
            assert_eq!(f.kind, Kind::Text, "{path}: {f:?}");
            for (side, want) in [(1, main), (2, mine)] {
                t.each(path, f.conflicts.iter().map(|_| take(&[side])).collect()).unwrap_or_else(|e| panic!("{path} {side}: {e}"));
                assert_eq!(Some(t.show(&t.mine(), path).as_slice()), *want, "{path} {side}");
                t.undo();
                t.settle(path, Settled::Side(side)).unwrap();
                assert_eq!(Some(t.show(&t.mine(), path).as_slice()), *want, "{path} {side} whole");
                t.undo();
            }
        }
        // Both, where the first has no line break; and typed text in a file
        // with Windows line breaks.
        t.each("eol.txt", vec![take(&[2, 1])]).unwrap();
        assert_eq!(t.show(&t.mine(), "eol.txt"), b"one\nTWO\n2\n");
        t.each("dos.txt", vec![Some(Settle::Text("p\nq\n".into()))]).unwrap();
        assert_eq!(t.show(&t.mine(), "dos.txt"), b"a\r\np\r\nq\r\nc\r\n");
        // At the end of the file the text is the end, as it is.
        t.each("eol2.txt", vec![Some(Settle::Text("no break".into()))]).unwrap();
        assert_eq!(t.show(&t.mine(), "eol2.txt"), b"one\nno break");
    }

    #[test]
    fn binary_files_and_deletions_are_settled_by_side() {
        let cases: Vec<Case> = vec![
            ("b.bin", Some(b"\0a"), Some(b"\0b"), Some(b"\0c")),
            ("gone.txt", Some(b"1\n"), None, Some(b"2\n")),
            ("latin.txt", Some(b"caf\xe9\n"), Some(b"caf\xe9 B\n"), Some(b"caf\xe9 A\n")),
        ];
        let Some(t) = T::new("cf-sides", &cases) else { return };
        for f in t.see().files {
            assert_eq!((f.kind, f.labels[0].as_str()), (Kind::Sides, "main"), "{f:?}");
            assert_eq!(f.deletes, (f.path == "gone.txt").then_some(0));
            assert!(t.each(&f.path, vec![take(&[1])]).is_err());
        }
        t.settle("b.bin", Settled::Side(2)).unwrap();
        assert_eq!(t.show(&t.mine(), "b.bin"), b"\0c");
        t.settle("latin.txt", Settled::Side(1)).unwrap();
        assert_eq!(t.show(&t.mine(), "latin.txt"), b"caf\xe9 B\n");
        t.settle("gone.txt", Settled::Side(2)).unwrap();
        assert_eq!(t.show(&t.mine(), "gone.txt"), b"2\n");
        t.undo();
        t.settle("gone.txt", Settled::Side(1)).unwrap();
        assert!(!t.d.join("gone.txt").exists());
        assert_eq!(t.conflicted(), "");
    }

    #[test]
    fn what_cant_be_saved_as_shown_is_refused_and_changes_nothing() {
        let Some(t) = T::new("cf-refuse", &[F]) else { return };
        let was = t.see().commit;
        let said = |how: Vec<Option<Settle>>| t.each("f.txt", how).unwrap_err().to_string();
        assert!(said(vec![None, None]).contains("Choose something"));
        assert!(said(vec![take(&[1])]).contains(MOVED));
        assert!(said(vec![take(&[1]), take(&[2]), take(&[1])]).contains(MOVED));
        assert!(said(vec![take(&[3]), None]).contains("two sides"));
        assert!(said(vec![Some(Settle::Text("<<<<<<< conflict 1 of 1\n".into())), None]).contains("markers"));
        assert!(t.settle("above.txt", Settled::Side(1)).unwrap_err().to_string().contains("no conflict"));
        assert_eq!(t.see().commit, was);
        // With every conflict settled, text like a marker is only text.
        t.each("f.txt", vec![Some(Settle::Text("<<<<<<< conflict 1 of 1\n".into())), take(&[1])]).unwrap();
        assert!(t.show(&t.mine(), "f.txt").starts_with(b"top\n<<<<<<< conflict 1 of 1\nm1\n"));
        t.undo();
        jj_in(&t.d, &["describe", "-m", "reworded", &t.id]);
        let a = Action::Resolve { change: t.id.clone(), commit: was, path: "f.txt".into(), how: Settled::Side(1) };
        assert_eq!(act(&t.d, &a).unwrap_err().to_string(), MOVED);
    }

    #[test]
    fn a_file_with_three_sides_is_left_to_the_editor() {
        let Some(t) = T::new("cf-many", &[]) else { return };
        put(&t.d, "f", Some(b"0\n"));
        jj_in(&t.d, &["commit", "-m", "zero"]);
        let mut heads = Vec::new();
        for n in ["1\n", "2\n", "3\n"] {
            jj_in(&t.d, &["new", "description(substring:\"zero\")", "-m", &format!("v{}", n.trim())]);
            put(&t.d, "f", Some(n.as_bytes()));
            jj_in(&t.d, &["st"]);
            heads.push(commits(&t.d, "@").unwrap()[0].change.clone());
        }
        jj_in(&t.d, &["new", &heads[0], &heads[1], &heads[2]]);
        let at = commits(&t.d, "@").unwrap().remove(0);
        let f = list(&t.d, &at.change).unwrap().files.remove(0);
        assert_eq!((f.kind, f.conflicts.len()), (Kind::Open, 0));
        let a = Action::Resolve { change: at.change, commit: at.commit, path: "f".into(), how: Settled::Side(1) };
        assert!(act(&t.d, &a).unwrap_err().to_string().contains("more than two sides"));
    }
}
