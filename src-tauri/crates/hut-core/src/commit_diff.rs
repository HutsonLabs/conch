// commit_diff: one commit of a jj repo as files and the units a review marks
// or a split picks (`review`, `pick`).
//
// jj prints the diff (`jj diff --git`), and a template names its files, so a
// path is never guessed from the diff's text. A unit is a hunk, or, where
// there are no lines to show (a binary file, a rename without edits, a file
// too large), the file as a whole.
//
// A unit's `id` is its fingerprint: SHA-256 over the hunk's removed and added
// lines and the context around them, without line numbers, so the same edit
// has the same id wherever a rebase puts it. A whole-file unit is identified
// by content (git's blob ids and modes).
//
// A commit id names the same diff forever, so reads are kept in memory by it.
// Every read passes `--ignore-working-copy`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::jj::jj;
use crate::sync::LockExt;
use crate::CoreError;

/// Lines of context around a hunk; part of its fingerprint.
const CONTEXT: &str = "--context=3";

/// A file whose diff is longer than this is one whole-file unit.
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_FILE_LINES: usize = 6000;
/// Past this much text in one commit, the files left are whole-file units.
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

/// The commits kept in memory.
const KEEP: usize = 48;

/// A hunk, or a file as a whole.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Unit {
    pub id: String,
    /// What a unit without lines is: "Binary file", "Renamed from a.txt".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub whole: Option<String>,
    pub old_start: usize,
    pub new_start: usize,
    /// The hunk's lines, each after its " ", "-" or "+".
    pub lines: Vec<String>,
    /// The lines with no line break at the end of the file.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub no_eol: Vec<usize>,
}

impl Unit {
    /// `lines`' rows on one side with their 1-based line numbers there.
    pub fn side(&self, old: bool) -> impl Iterator<Item = (usize, &str)> {
        let skip = if old { '+' } else { '-' };
        let start = if old { self.old_start } else { self.new_start };
        self.lines.iter().filter(move |l| !l.starts_with(skip)).enumerate().map(move |(i, l)| (start + i, &l[1..]))
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    /// The path it was renamed or copied from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// jj's status letter: A, M, D, R or C.
    pub status: String,
    /// Whether lines of it can be picked: a regular text file on both sides,
    /// not renamed, not in conflict.
    pub lines_pickable: bool,
    pub units: Vec<Unit>,
}

/// One file of a commit, as the template names it.
#[derive(Debug, Clone)]
struct Entry {
    status: String,
    source: String,
    target: String,
    /// `file`, `symlink`, `conflict`, … or empty, on each side.
    kinds: (String, String),
}

/// A commit's fields the review and the picker need.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Commit {
    pub change: String,
    pub commit: String,
    pub description: String,
    pub parents: Vec<String>,
    pub immutable: bool,
    pub divergent: bool,
    /// This workspace's `@`.
    pub current: bool,
}

const COMMIT: &str = r#""[" ++ separate(",",
  stringify(change_id).escape_json(),
  stringify(commit_id).escape_json(),
  description.escape_json(),
  "[" ++ parents.map(|p| stringify(p.commit_id()).escape_json()).join(",") ++ "]",
  if(immutable, "true", "false"),
  if(divergent, "true", "false"),
  if(current_working_copy, "true", "false"),
) ++ "]\n""#;

const ENTRIES: &str = r#"self.diff().files().map(|f| "[" ++ separate(",",
  stringify(f.status_char()).escape_json(),
  stringify(f.source().path()).escape_json(),
  stringify(f.target().path()).escape_json(),
  stringify(f.source().file_type()).escape_json(),
  stringify(f.target().file_type()).escape_json(),
) ++ "]").join("\n")"#;

fn read(root: &Path, args: &[&str]) -> Result<String, CoreError> {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    jj(root, &all).map(|o| o.stdout)
}

/// The visible commits `revset` names, without a snapshot.
pub fn commits(root: &Path, revset: &str) -> Result<Vec<Commit>, CoreError> {
    let out = read(root, &["log", "--no-graph", "-r", revset, "-T", COMMIT])?;
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            type Row = (String, String, String, Vec<String>, bool, bool, bool);
            let r: Row = serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj log printed an unexpected line: {e}")))?;
            Ok(Commit {
                change: r.0,
                commit: r.1,
                description: r.2.trim_end().to_string(),
                parents: r.3,
                immutable: r.4,
                divergent: r.5,
                current: r.6,
            })
        })
        .collect()
}

/// A full commit id, as jj prints it, as a revset. A hidden commit (an
/// earlier version) can be named this way too.
pub fn commit_rev(id: &str) -> Result<String, CoreError> {
    if id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(format!("commit_id({id})"))
    } else {
        Err(CoreError::Refused(format!("not a commit id: {id:?}")))
    }
}

type Kept = Vec<((PathBuf, String), Arc<Vec<FileDiff>>)>;
static KEPT: Mutex<Kept> = Mutex::new(Vec::new());

/// `commit`'s diff against its parents. `commit` is a full commit id.
pub fn of_commit(root: &Path, commit: &str) -> Result<Arc<Vec<FileDiff>>, CoreError> {
    let rev = commit_rev(commit)?;
    let repo = crate::vcs::repo_dir(root).unwrap_or_else(|| root.to_path_buf());
    let key = (std::fs::canonicalize(&repo).unwrap_or(repo), commit.to_string());
    if let Some((_, d)) = KEPT.lock_unpoisoned().iter().find(|(k, _)| *k == key) {
        return Ok(d.clone());
    }
    let names = read(root, &["log", "--no-graph", "-r", &rev, "-T", ENTRIES])?;
    let entries = parse_entries(&names)?;
    let text = if entries.is_empty() { String::new() } else { read(root, &["diff", "--git", CONTEXT, PREFIX.0, PREFIX.1, "-r", &rev])? };
    let files = Arc::new(build(&entries, &text, commit));
    let mut kept = KEPT.lock_unpoisoned();
    if kept.len() >= KEEP {
        kept.remove(0);
    }
    kept.push((key, files.clone()));
    Ok(files)
}

/// The user's config can drop the `a/` and `b/`; the parser wants them.
const PREFIX: (&str, &str) = ("--config", "diff.git.show-path-prefix=true");

/// What `to` changes that `from` didn't: the edits between two versions of a
/// commit, whatever each was rebased onto. The second value says whether the
/// commit message differs. Both are full commit ids.
pub fn between(root: &Path, from: &str, to: &str) -> Result<(Vec<FileDiff>, bool), CoreError> {
    let (a, b) = (commit_rev(from)?, commit_rev(to)?);
    let text = read(root, &["interdiff", "--git", CONTEXT, PREFIX.0, PREFIX.1, "--from", &a, "--to", &b])?;
    let mut sections = sections(&text);
    // jj shows a reworded message as a file of its own, first, with no a/ b/.
    let message = sections.first().is_some_and(|s| s.meta.iter().any(|l| l == "--- JJ-COMMIT-DESCRIPTION"));
    if message {
        sections.remove(0);
    }
    let files = sections.into_iter().map(|s| from_section(&entry_from_head(&s), Some(s), to, false)).collect();
    Ok((files, message))
}

fn parse_entries(out: &str) -> Result<Vec<Entry>, CoreError> {
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let r: (String, String, String, String, String) =
                serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj log printed an unexpected line: {e}")))?;
            Ok(Entry { status: r.0, source: r.1, target: r.2, kinds: (r.3, r.4) })
        })
        .collect()
}

// --- jj's git-format text --------------------------------------------------------------

/// One `diff --git` section.
#[derive(Debug, Default)]
struct Section {
    head: String,
    /// The lines between the head and the first hunk.
    meta: Vec<String>,
    hunks: Vec<Unit>,
    bytes: usize,
    rows: usize,
}

/// `@@ -a,b +c,d @@ …` → (a, b, c, d).
fn hunk_header(line: &str) -> Option<(usize, usize, usize, usize)> {
    let body = line.strip_prefix("@@ -")?;
    let (ranges, _) = body.split_once(" @@")?;
    let (old, new) = ranges.split_once(" +")?;
    let range = |r: &str| -> Option<(usize, usize)> {
        match r.split_once(',') {
            Some((a, n)) => Some((a.parse().ok()?, n.parse().ok()?)),
            None => Some((r.parse().ok()?, 1)),
        }
    };
    let ((a, b), (c, d)) = (range(old)?, range(new)?);
    Some((a, b, c, d))
}

/// The text's sections. A hunk takes exactly the lines its header counts, so
/// nothing a file contains reads as a header.
fn sections(text: &str) -> Vec<Section> {
    let mut out: Vec<Section> = Vec::new();
    let mut lines = text.split('\n').peekable();
    while let Some(line) = lines.next() {
        if line.starts_with("diff --git ") {
            out.push(Section { head: line.to_string(), ..Default::default() });
            continue;
        }
        let Some(cur) = out.last_mut() else { continue };
        let Some((old_start, mut old, new_start, mut new)) = hunk_header(line) else {
            if cur.hunks.is_empty() && !line.is_empty() {
                cur.meta.push(line.to_string());
            }
            continue;
        };
        let mut unit = Unit { id: String::new(), whole: None, old_start, new_start, lines: Vec::new(), no_eol: Vec::new() };
        while old > 0 || new > 0 {
            let Some(l) = lines.next() else { break };
            match l.as_bytes().first() {
                Some(b'+') => new = new.saturating_sub(1),
                Some(b'-') => old = old.saturating_sub(1),
                Some(b' ') => {
                    old = old.saturating_sub(1);
                    new = new.saturating_sub(1);
                }
                Some(b'\\') => {
                    unit.no_eol.push(unit.lines.len().saturating_sub(1));
                    continue;
                }
                _ => break,
            }
            cur.bytes += l.len() + 1;
            cur.rows += 1;
            unit.lines.push(l.to_string());
        }
        if lines.peek().is_some_and(|l| l.starts_with('\\')) {
            lines.next();
            unit.no_eol.push(unit.lines.len().saturating_sub(1));
        }
        cur.hunks.push(unit);
    }
    out
}

fn head_of(e: &Entry) -> String {
    format!("diff --git a/{} b/{}", e.source, e.target)
}

/// An entry read off a section, for a diff no template lists (interdiff).
fn entry_from_head(s: &Section) -> Entry {
    let meta = |p: &str| s.meta.iter().find_map(|l| l.strip_prefix(p)).map(str::to_string);
    let status = if meta("new file mode ").is_some() {
        "A"
    } else if meta("deleted file mode ").is_some() {
        "D"
    } else if meta("rename from ").is_some() {
        "R"
    } else if meta("copy from ").is_some() {
        "C"
    } else {
        "M"
    };
    let source = meta("rename from ").or_else(|| meta("copy from "));
    let target = meta("rename to ").or_else(|| meta("copy to ")).unwrap_or_else(|| {
        // Both halves are the same path: "a/P b/P".
        let rest = s.head.strip_prefix("diff --git a/").unwrap_or("");
        rest.get(..rest.len().saturating_sub(3) / 2).unwrap_or("").to_string()
    });
    let source = source.unwrap_or_else(|| target.clone());
    Entry { status: status.into(), source, target, kinds: ("file".into(), "file".into()) }
}

fn build(entries: &[Entry], text: &str, commit: &str) -> Vec<FileDiff> {
    let mut found = sections(text).into_iter().map(Some).collect::<Vec<_>>();
    let mut at = 0;
    let mut total = 0;
    entries
        .iter()
        .map(|e| {
            let head = head_of(e);
            let hit = (at..found.len()).find(|&i| found[i].as_ref().is_some_and(|s| s.head == head));
            let section = hit.and_then(|i| {
                at = i + 1;
                found[i].take()
            });
            total += section.as_ref().map_or(0, |s| s.bytes);
            from_section(e, section, commit, total > MAX_TOTAL_BYTES)
        })
        .collect()
}

fn from_section(e: &Entry, section: Option<Section>, commit: &str, over: bool) -> FileDiff {
    let renamed = e.source != e.target;
    let mut file = FileDiff {
        path: e.target.clone(),
        source: renamed.then(|| e.source.clone()),
        status: e.status.clone(),
        lines_pickable: false,
        units: Vec::new(),
    };
    let whole = |why: &str, content: &str| Unit {
        id: whole_id(&e.status, content),
        whole: Some(why.to_string()),
        old_start: 0,
        new_start: 0,
        lines: Vec::new(),
        no_eol: Vec::new(),
    };
    let Some(mut s) = section else {
        // jj's text couldn't be matched to it: its content is this commit's.
        file.units.push(whole("Can't show this file's lines", commit));
        return file;
    };
    let all = s.meta.iter().filter(|l| !l.starts_with("--- ") && !l.starts_with("+++ ")).cloned().collect::<Vec<_>>().join("\n");
    let conflicted = e.kinds.0 == "conflict" || e.kinds.1 == "conflict";
    // A conflict's blob ids are all zeros, so they say nothing of its content.
    let content = if conflicted { format!("{all}\n{commit}") } else { all };
    let binary = s.meta.iter().any(|l| l.starts_with("Binary files "));
    let garbled = s.hunks.iter().any(|h| h.lines.iter().any(|l| l.contains('\u{fffd}')));
    if over || s.bytes > MAX_FILE_BYTES || s.rows > MAX_FILE_LINES {
        file.units.push(whole("Too large to show here", &content));
        return file;
    }
    if binary || garbled {
        file.units.push(whole(if binary { "Binary file" } else { "Not UTF-8 text" }, &content));
        return file;
    }
    for h in &mut s.hunks {
        h.id = fingerprint(h);
    }
    let attrs = attributes(&s.meta);
    if s.hunks.is_empty() {
        let why = match (attrs.first(), e.status.as_str()) {
            (Some((why, _)), _) => why.clone(),
            (None, "A") => "Empty file added".into(),
            (None, "D") => "Empty file deleted".into(),
            _ => "No lines to show".into(),
        };
        file.units.push(whole(&why, &content));
        return file;
    }
    let plain = |k: &str| k == "file" || k.is_empty();
    let linked = s.meta.iter().any(|l| l.ends_with("120000"));
    file.lines_pickable = !renamed && !conflicted && !linked && plain(&e.kinds.0) && plain(&e.kinds.1);
    if !attrs.is_empty() {
        let why = attrs.iter().map(|(w, _)| w.as_str()).collect::<Vec<_>>().join(", ");
        let content = attrs.iter().map(|(_, l)| l.as_str()).collect::<Vec<_>>().join("\n");
        file.units.push(whole(&why, &content));
    }
    file.units.append(&mut s.hunks);
    file
}

/// What the lines before the hunks say beyond the text: a rename, a new
/// mode. Each with the line it came from.
fn attributes(meta: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for l in meta {
        let why = if let Some(p) = l.strip_prefix("rename from ") {
            format!("Renamed from {p}")
        } else if let Some(p) = l.strip_prefix("copy from ") {
            format!("Copied from {p}")
        } else if l == "new mode 100755" {
            "Made executable".into()
        } else if l == "new mode 100644" {
            "No longer executable, or no longer a link".into()
        } else if l == "new file mode 100755" {
            "Executable file".into()
        } else if l == "new file mode 120000" || l == "new mode 120000" {
            "Symbolic link".into()
        } else {
            continue;
        };
        out.push((why, l.clone()));
    }
    out
}

fn hex(h: Sha256) -> String {
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn whole_id(status: &str, content: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"whole\0");
    h.update(status.as_bytes());
    h.update(b"\0");
    h.update(content.as_bytes());
    hex(h)
}

/// A hunk's id: its lines with their sides, and which have no line break.
fn fingerprint(u: &Unit) -> String {
    let mut h = Sha256::new();
    h.update(b"hunk\0");
    for (i, l) in u.lines.iter().enumerate() {
        h.update(l.as_bytes());
        h.update(if u.no_eol.contains(&i) { b"\0" } else { b"\n" });
    }
    hex(h)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "diff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@ a\n-a\n+A\n b\n-diff --git a/x b/x\n+@@ -1,1 +1,1 @@\n@@ -9,1 +9,2 @@ z\n-z\n\\ No newline at end of file\n+z\n+y\n\\ No newline at end of file\ndiff --git a/bin b/bin\nindex 3..4 100644\nBinary files a/bin and b/bin differ\ndiff --git a/old b/new\nrename from old\nrename to new\n";

    fn e(status: &str, source: &str, target: &str) -> Entry {
        Entry { status: status.into(), source: source.into(), target: target.into(), kinds: ("file".into(), "file".into()) }
    }

    #[test]
    fn a_hunk_takes_the_lines_its_header_counts() {
        let files = build(&[e("M", "f.txt", "f.txt"), e("M", "bin", "bin"), e("R", "old", "new")], TEXT, "c");
        assert_eq!(files.len(), 3);
        let f = &files[0];
        assert!(f.lines_pickable);
        assert_eq!(f.units.len(), 2, "{f:?}");
        assert_eq!(f.units[0].lines, ["-a", "+A", " b", "-diff --git a/x b/x", "+@@ -1,1 +1,1 @@"]);
        assert_eq!((f.units[1].old_start, f.units[1].no_eol.as_slice()), (9, &[0, 2][..]));
        assert_eq!(files[1].units[0].whole.as_deref(), Some("Binary file"));
        assert_eq!((files[2].source.as_deref(), files[2].units[0].whole.as_deref()), (Some("old"), Some("Renamed from old")));
    }

    #[test]
    fn an_id_ignores_line_numbers_but_not_text_side_context_or_the_last_newline() {
        let unit = |text: &str| {
            let t = format!("diff --git a/f b/f\n--- a/f\n+++ b/f\n{text}");
            build(&[e("M", "f", "f")], &t, "c")[0].units[0].id.clone()
        };
        let a = unit("@@ -1,2 +1,2 @@\n x\n-a\n+b\n");
        assert_eq!(a, unit("@@ -40,2 +51,2 @@ fn main\n x\n-a\n+b\n"));
        for other in [
            "@@ -1,2 +1,2 @@\n y\n-a\n+b\n",
            "@@ -1,2 +1,2 @@\n x\n-b\n+a\n",
            "@@ -1,2 +1,2 @@\n x\n-a\n+b\r\n",
            "@@ -1,2 +1,2 @@\n x\n-a\n+b\n\\ No newline at end of file\n",
        ] {
            assert_ne!(a, unit(other), "{other:?}");
        }
    }

    #[test]
    fn text_that_does_not_match_the_listing_is_never_shown_as_another_file() {
        let files = build(&[e("A", "new\nline", "new\nline"), e("M", "bin", "bin")], TEXT, "c1");
        assert_eq!(files[0].units[0].whole.as_deref(), Some("Can't show this file's lines"));
        assert_eq!(files[1].units[0].whole.as_deref(), Some("Binary file"));
        let again = build(&[e("A", "new\nline", "new\nline")], TEXT, "c2");
        assert_ne!(files[0].units[0].id, again[0].units[0].id);
    }
}
