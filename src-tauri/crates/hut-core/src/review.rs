// review: which parts of a commit have been read, and the notes on its lines.
//
// Kept on the repo's own machine under the app dir, never in the repo:
// `reviews/<hash of the shared jj repo dir>/<change id>.json`, so every
// checkout of a repo shares it and a rebase or a new message, which give a
// commit a new id, don't lose it. Fields this version doesn't know survive a
// rewrite. A write holds the repo's lock file, reads the record again and
// replaces it atomically, so two processes can't lose each other's.
//
// A mark names a unit of the commit's diff by its fingerprint (commit_diff).
// In the commit it was made on, it is that very unit. In a later version it
// carries over only when the fingerprint is alone in its file in both, so
// identical hunks never take each other's. A mark that no longer applies
// makes its file "changed since review" until the file is marked again.
//
// A mark is `you` or `agent`. An agent's never replaces or removes yours.
//
// A note is anchored to a line, by its text and the lines around it, and is
// never dropped because they moved: it turns `outdated`, or `lost` when the
// commit no longer has the file.
//
// When a part of a commit moves to another (a split, a move, a squash), what
// was marked and noted there is copied along ([`follow`]) and both keep it,
// each naming the other as its twin: an Undo brings the first commit back
// whole. Only the one where the line still is shows it.
//
// Reads never snapshot the working copy.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::changes::{change_rev, root_of, short, MOVED};
use crate::commit_diff::{self, Commit, FileDiff, Unit};
use crate::jj::jj;
use crate::CoreError;

/// The store, under the app dir.
const DIR: &str = "reviews";
const VERSION: u64 = 1;
/// Lines each side of a note's line that say where it is.
const NEAR: usize = 3;
/// The longest note.
const MAX_NOTE: usize = 20_000;

/// Who marked, wrote or resolved something.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Owner {
    You,
    Agent,
}

// --- what is kept -----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Mark {
    path: String,
    unit: String,
    owner: Owner,
    /// The commit it was made on, and which of how many units with this
    /// fingerprint the file had there.
    commit: String,
    nth: usize,
    of: usize,
    /// The commit (by change id) it was copied to or from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    twin: Option<String>,
    #[serde(flatten)]
    more: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Old,
    New,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Resolved {
    by: Owner,
    time: u64,
    #[serde(flatten)]
    more: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Note {
    id: String,
    path: String,
    side: Side,
    line: usize,
    text: String,
    before: Vec<String>,
    after: Vec<String>,
    body: String,
    author: Owner,
    commit: String,
    time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolved: Option<Resolved>,
    /// The commit (by change id) with the same note, and whether this is the
    /// copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    twin: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    copy: bool,
    #[serde(flatten)]
    more: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct Record {
    version: u64,
    /// The commit each owner last marked something on.
    #[serde(default)]
    reviewed: BTreeMap<Owner, String>,
    #[serde(default)]
    marks: Vec<Mark>,
    #[serde(default)]
    notes: Vec<Note>,
    #[serde(flatten)]
    more: Map<String, Value>,
}

// --- what is shown ----------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UnitView {
    #[serde(flatten)]
    pub unit: Unit,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mark: Option<Owner>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub status: String,
    pub lines_pickable: bool,
    pub units: Vec<UnitView>,
    /// Every unit is marked and nothing marked has changed.
    pub reviewed: bool,
    /// Something marked here was edited since, or is gone.
    pub changed: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NoteState {
    Open,
    Outdated,
    Lost,
    Resolved,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoteView {
    pub id: String,
    pub path: String,
    pub side: Side,
    /// Where it is now; for an outdated note, the likeliest place.
    pub line: usize,
    /// Whether `line` is a line of this diff with the note's text.
    pub placed: bool,
    /// The line as it was.
    pub text: String,
    pub body: String,
    pub author: Owner,
    pub time: u64,
    pub state: NoteState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<Owner>,
}

/// How far a review has got: the panel's row, and the head of the view.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub reviewed: usize,
    pub total: usize,
    /// The reviewed files with a mark of an agent's.
    pub by_agent: usize,
    /// Notes not resolved.
    pub notes: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub change: String,
    pub commit: String,
    pub description: String,
    pub current: bool,
    pub immutable: bool,
    pub files: Vec<FileView>,
    pub notes: Vec<NoteView>,
    pub summary: Summary,
    /// The commit you last marked something on, when it isn't this one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// Why what was saved isn't shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

// --- edits ------------------------------------------------------------------------------

/// Some of a file's units, by their place in the commit's diff; all of them
/// without `units`.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Units {
    pub path: String,
    #[serde(default)]
    pub units: Option<Vec<usize>>,
}

/// One edit of a review, as the `jj_review_edit` command takes it. `commit`
/// is the version it was drawn from.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Edit {
    Mark { commit: String, files: Vec<Units> },
    Unmark { commit: String, files: Vec<Units> },
    Note { commit: String, path: String, side: Side, line: usize, body: String },
    EditNote { id: String, body: String },
    DeleteNote { id: String },
    Resolve { id: String },
    Reopen { id: String },
    /// Have jj record the edits on disk, so the working copy reads as it is.
    Refresh,
}

// --- the store --------------------------------------------------------------------------

/// One repo's reviews.
struct Store {
    dir: PathBuf,
}

fn refused(m: impl Into<String>) -> CoreError {
    CoreError::Refused(m.into())
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn home() -> Result<PathBuf, CoreError> {
    std::env::home_dir().ok_or_else(|| CoreError::Io("no home directory to keep reviews in".into()))
}

/// What a read of a record found.
enum Loaded {
    Record(Record),
    /// There, but not readable: why.
    Bad(String),
    /// Written by a newer Conch.
    Newer,
}

impl Store {
    fn of(home: &Path, root: &Path) -> Result<Store, CoreError> {
        let repo = crate::vcs::repo_dir(root).ok_or_else(|| refused("not a jj workspace"))?;
        let repo = std::fs::canonicalize(&repo).unwrap_or(repo);
        let hash: String = Sha256::digest(repo.as_os_str().as_encoded_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect();
        Ok(Store { dir: crate::app_dir::under(home).join(DIR).join(hash) })
    }

    /// `change` is a full change id: jj's own letters, so a plain file name.
    fn file(&self, change: &str) -> PathBuf {
        self.dir.join(format!("{change}.json"))
    }

    fn load(&self, change: &str) -> Loaded {
        let bytes = match std::fs::read(self.file(change)) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Loaded::Record(Record { version: VERSION, ..Default::default() }),
            Err(e) => return Loaded::Bad(e.to_string()),
        };
        // The version first: a newer format may not parse as this one.
        let v: Value = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(e) => return Loaded::Bad(e.to_string()),
        };
        if v["version"].as_u64().is_some_and(|n| n > VERSION) {
            return Loaded::Newer;
        }
        match serde_json::from_value(v) {
            Ok(r) => Loaded::Record(r),
            Err(e) => Loaded::Bad(e.to_string()),
        }
    }

    /// The record to show, and why it isn't what was saved.
    fn show(&self, change: &str) -> (Record, Option<String>) {
        match self.load(change) {
            Loaded::Record(r) => (r, None),
            Loaded::Bad(e) => (
                Record::default(),
                Some(format!("The saved review of this commit can't be read ({e}). Its file is kept: {}", self.file(change).display())),
            ),
            Loaded::Newer => (Record::default(), Some(NEWER.into())),
        }
    }

    /// Change one record under the repo's lock. An unreadable one is set
    /// aside first, and said so. The record is written only if `f` succeeds
    /// and changed it.
    fn update<T>(&self, change: &str, f: impl FnOnce(&mut Record) -> Result<T, CoreError>) -> Result<(T, Option<String>), CoreError> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.dir)?;
        let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(self.dir.join(".lock"))?;
        lock.lock()?; // released when `lock` closes
        let file = self.file(change);
        let (mut record, aside) = match self.load(change) {
            Loaded::Record(r) => (r, None),
            Loaded::Newer => return Err(refused(NEWER)),
            Loaded::Bad(_) => (Record::default(), Some(self.dir.join(format!("{change}.unreadable-{}-{}", now(), std::process::id())))),
        };
        let before = record.clone();
        let out = f(&mut record)?;
        if record == before && aside.is_none() {
            return Ok((out, None));
        }
        let said = match aside {
            Some(to) => {
                std::fs::rename(&file, &to)?;
                Some(format!("The saved review of this commit couldn't be read, so a new one was started. The old file is kept: {}", to.display()))
            }
            None => None,
        };
        record.version = VERSION;
        let bytes = serde_json::to_vec_pretty(&record).map_err(|e| CoreError::Io(e.to_string()))?;
        crate::atomic::write(&file, &bytes, Some(0o600))?;
        Ok((out, said))
    }
}

const NEWER: &str = "A newer Conch saved this commit's review: update this one to see and change it";

/// A short token that changes when any review of `path`'s repo is written;
/// empty with none. The status snapshot carries it beside jj's operation, so
/// a mark made from the command line shows.
pub fn token(path: &Path) -> String {
    let stamp = || {
        let store = Store::of(&home().ok()?, &crate::vcs::workspace_root(path)?).ok()?;
        let m = std::fs::metadata(store.dir).ok()?.modified().ok()?;
        Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos().to_string())
    };
    stamp().unwrap_or_default()
}

/// The status snapshot's token for a jj workspace: its operation, and its
/// reviews. None outside one.
pub fn op_token(path: &Path) -> Option<String> {
    let op = crate::vcs::op_token(path)?;
    let t = token(path);
    Some(if t.is_empty() { op } else { format!("{op}+{t}") })
}

// --- marks ------------------------------------------------------------------------------

/// Which of how many units with its fingerprint unit `i` is in its file.
fn occurrence(units: &[Unit], i: usize) -> (usize, usize) {
    let id = &units[i].id;
    let nth = units[..i].iter().filter(|u| u.id == *id).count();
    (nth, units.iter().filter(|u| u.id == *id).count())
}

/// The unit of `file` a mark is on now, in version `commit`.
fn marked_unit(m: &Mark, file: &FileDiff, commit: &str) -> Option<usize> {
    if m.path != file.path {
        return None;
    }
    let mut hits = file.units.iter().enumerate().filter(|(_, u)| u.id == m.unit).map(|(i, _)| i);
    if m.commit == commit {
        return hits.nth(m.nth);
    }
    match (m.of, hits.next(), hits.next()) {
        (1, Some(i), None) => Some(i),
        _ => None,
    }
}

fn file_views(record: &Record, files: &[FileDiff], commit: &str, twins: &Twins) -> Vec<FileView> {
    files
        .iter()
        .map(|f| {
            let mut marks: Vec<Option<Owner>> = vec![None; f.units.len()];
            let mut changed = false;
            for m in record.marks.iter().filter(|m| m.path == f.path) {
                match marked_unit(m, f, commit) {
                    Some(i) => marks[i] = Some(marks[i].map_or(m.owner, |o| o.min(m.owner))),
                    // It went to another commit, not away.
                    None if m.twin.as_deref().is_some_and(|t| twins.get(t).is_some()) => {}
                    None => changed = true,
                }
            }
            let reviewed = !changed && marks.iter().all(Option::is_some);
            FileView {
                path: f.path.clone(),
                source: f.source.clone(),
                status: f.status.clone(),
                lines_pickable: f.lines_pickable,
                units: f.units.iter().cloned().zip(marks).map(|(unit, mark)| UnitView { unit, mark }).collect(),
                reviewed,
                changed,
            }
        })
        .collect()
}

/// The chosen units as indexes into `files`, checked.
fn chosen<'a>(files: &'a [FileDiff], picks: &[Units]) -> Result<Vec<(&'a FileDiff, Vec<usize>)>, CoreError> {
    if picks.is_empty() {
        return Err(refused("no files chosen"));
    }
    picks
        .iter()
        .map(|p| {
            let f = files.iter().find(|f| f.path == p.path).ok_or_else(|| refused(format!("{} isn't in this commit", p.path)))?;
            let units = p.units.clone().unwrap_or_else(|| (0..f.units.len()).collect());
            if units.iter().any(|&u| u >= f.units.len()) {
                return Err(refused(format!("{} doesn't have that part", p.path)));
            }
            Ok((f, units))
        })
        .collect()
}

fn mark(record: &mut Record, files: &[FileDiff], commit: &str, owner: Owner, picks: &[Units]) -> Result<(), CoreError> {
    for (f, units) in chosen(files, picks)? {
        for &i in &units {
            let (nth, of) = occurrence(&f.units, i);
            record.marks.retain(|m| !(m.owner == owner && marked_unit(m, f, commit) == Some(i)));
            record.marks.push(Mark {
                path: f.path.clone(),
                unit: f.units[i].id.clone(),
                owner,
                commit: commit.to_string(),
                nth,
                of,
                twin: None,
                more: Map::new(),
            });
        }
        // With all of it marked, the file as it is now is what was reviewed:
        // marks on what it used to hold go. Yours only when you did it.
        let all = (0..f.units.len()).all(|i| {
            record.marks.iter().any(|m| (owner == Owner::Agent || m.owner == Owner::You) && marked_unit(m, f, commit) == Some(i))
        });
        if all {
            record.marks.retain(|m| {
                m.path != f.path || (owner == Owner::Agent && m.owner == Owner::You) || marked_unit(m, f, commit).is_some()
            });
        }
    }
    record.reviewed.insert(owner, commit.to_string());
    Ok(())
}

fn unmark(record: &mut Record, files: &[FileDiff], commit: &str, owner: Owner, picks: &[Units]) -> Result<(), CoreError> {
    for (f, units) in chosen(files, picks)? {
        for i in units {
            let on = |m: &Mark, o: Owner| m.owner == o && marked_unit(m, f, commit) == Some(i);
            // Yours first; an agent's goes only when it is what shows.
            let target = match owner {
                Owner::You if !record.marks.iter().any(|m| on(m, Owner::You)) => Owner::Agent,
                o => o,
            };
            record.marks.retain(|m| !on(m, target));
        }
    }
    Ok(())
}

// --- notes ------------------------------------------------------------------------------

/// A line a note can be on, with its text and what is around it.
struct Spot<'a> {
    line: usize,
    text: &'a str,
    before: Vec<&'a str>,
    after: Vec<&'a str>,
}

fn spots(file: &FileDiff, side: Side) -> Vec<Spot<'_>> {
    let mut out = Vec::new();
    for u in &file.units {
        let rows: Vec<(usize, &str)> = u.side(side == Side::Old).collect();
        for (i, (line, text)) in rows.iter().enumerate() {
            out.push(Spot {
                line: *line,
                text,
                before: rows[i.saturating_sub(NEAR)..i].iter().map(|r| r.1).collect(),
                after: rows[i + 1..(i + 1 + NEAR).min(rows.len())].iter().map(|r| r.1).collect(),
            });
        }
    }
    out
}

/// Where note `n` is now, and in what state.
fn place(n: &Note, files: &[FileDiff], commit: &str) -> (NoteState, usize, bool) {
    let Some(file) = files.iter().find(|f| f.path == n.path) else { return (NoteState::Lost, n.line, false) };
    let same: Vec<Spot> = spots(file, n.side).into_iter().filter(|s| s.text == n.text).collect();
    if n.commit == commit && same.iter().any(|s| s.line == n.line) {
        return (NoteState::Open, n.line, true);
    }
    let around: Vec<&Spot> = same.iter().filter(|s| s.before == n.before && s.after == n.after).collect();
    if let [one] = around.as_slice() {
        return (NoteState::Open, one.line, true);
    }
    let near = if around.is_empty() { same.iter().collect() } else { around };
    match near.into_iter().min_by_key(|s| s.line.abs_diff(n.line)) {
        Some(s) => (NoteState::Outdated, s.line, true),
        None => (NoteState::Outdated, n.line, false),
    }
}

/// Whether the twin of `n`, which stands at `state` here, is the one to
/// show: it is still on its line and this isn't, or, both being off theirs,
/// this is the copy.
fn shown_by_twin(n: &Note, state: NoteState, twins: &Twins) -> bool {
    let rank = |s: NoteState| match s {
        NoteState::Open => 0,
        NoteState::Outdated => 1,
        _ => 2,
    };
    if state == NoteState::Open {
        return false;
    }
    let Some(t) = n.twin.as_deref().and_then(|t| twins.get(t)) else { return false };
    let Some(other) = t.record.notes.iter().find(|o| o.id == n.id) else { return false };
    let there = rank(place(other, &t.files, &t.commit).0);
    there < rank(state) || (there == rank(state) && n.copy)
}

fn note_views(record: &Record, files: &[FileDiff], commit: &str, twins: &Twins) -> Vec<NoteView> {
    record
        .notes
        .iter()
        .filter_map(|n| {
            let (state, line, placed) = place(n, files, commit);
            if shown_by_twin(n, state, twins) {
                return None;
            }
            Some(NoteView {
                id: n.id.clone(),
                path: n.path.clone(),
                side: n.side,
                line,
                placed,
                text: n.text.clone(),
                body: n.body.clone(),
                author: n.author,
                time: n.time,
                state: if n.resolved.is_some() { NoteState::Resolved } else { state },
                resolved_by: n.resolved.as_ref().map(|r| r.by),
            })
        })
        .collect()
}

static SEQ: AtomicU64 = AtomicU64::new(0);

fn new_note_id(record: &Record) -> String {
    loop {
        let mut h = Sha256::new();
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        h.update(format!("{nanos} {} {}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        let id: String = h.finalize().iter().take(4).map(|b| format!("{b:02x}")).collect();
        if !record.notes.iter().any(|n| n.id == id) {
            return id;
        }
    }
}

fn checked_body(body: &str) -> Result<String, CoreError> {
    let body = body.trim();
    if body.is_empty() {
        return Err(refused("a note needs some text"));
    }
    if body.len() > MAX_NOTE {
        return Err(refused(format!("a note can be {MAX_NOTE} bytes at most")));
    }
    Ok(body.to_string())
}

/// The note `id` (or a prefix that names just one) is.
fn note_at(record: &Record, id: &str) -> Result<usize, CoreError> {
    let hits: Vec<usize> = record.notes.iter().enumerate().filter(|(_, n)| !id.is_empty() && n.id.starts_with(id)).map(|(i, _)| i).collect();
    match hits.as_slice() {
        [one] => Ok(*one),
        [] => Err(refused(format!("no note {id:?} on this commit"))),
        _ => Err(refused(format!("{id:?} names several notes: use more of its id"))),
    }
}

// --- commands ---------------------------------------------------------------------------

/// The one visible commit change `id` is.
pub(crate) fn commit_of(root: &Path, id: &str) -> Result<Commit, CoreError> {
    let mut all = commit_diff::commits(root, &change_rev(id)?)?;
    match all.len() {
        1 => Ok(all.remove(0)),
        0 => Err(refused(format!("commit {} is no longer in this repo", short(id)))),
        _ => Err(refused(format!("commit {} has {} versions: keep one of them first", short(id), all.len()))),
    }
}

/// Another commit a mark or a note was copied to or from, as it is now.
struct Twin {
    commit: String,
    record: Record,
    files: Arc<Vec<FileDiff>>,
}

/// The twins one answer needs, each read once.
struct Twins<'a> {
    root: &'a Path,
    store: &'a Store,
    read: std::cell::RefCell<BTreeMap<String, Option<std::rc::Rc<Twin>>>>,
}

impl<'a> Twins<'a> {
    fn new(root: &'a Path, store: &'a Store) -> Twins<'a> {
        Twins { root, store, read: Default::default() }
    }

    /// None when that commit is gone (undone, or squashed away).
    fn get(&self, change: &str) -> Option<std::rc::Rc<Twin>> {
        if let Some(t) = self.read.borrow().get(change) {
            return t.clone();
        }
        let read = || {
            let c = commit_of(self.root, change).ok()?;
            let Loaded::Record(record) = self.store.load(change) else { return None };
            let files = commit_diff::of_commit(self.root, &c.commit).ok()?;
            Some(std::rc::Rc::new(Twin { commit: c.commit, record, files }))
        };
        let t = read();
        self.read.borrow_mut().insert(change.to_string(), t.clone());
        t
    }
}

/// Copy the marks and notes whose lines moved from commit `from` to commit
/// `to` (change ids) along with them; all the notes, when `from` is gone.
/// Best effort: the move itself is done, and a review can't fail it.
pub(crate) fn follow(root: &Path, from: &str, to: &str) {
    if let Ok(home) = home() {
        let _ = follow_at(&home, root, from, to);
    }
}

fn follow_at(home: &Path, root: &Path, from: &str, to: &str) -> Result<(), CoreError> {
    let store = Store::of(home, root)?;
    if !store.file(from).is_file() {
        return Ok(());
    }
    let into = commit_of(root, to)?;
    let there = commit_diff::of_commit(root, &into.commit)?;
    let here = match commit_of(root, from) {
        Ok(c) => Some((commit_diff::of_commit(root, &c.commit)?, c.commit)),
        Err(CoreError::Refused(_)) => None,
        Err(e) => return Err(e),
    };
    let on = |m: &Mark, files: &[FileDiff], commit: &str| files.iter().any(|f| marked_unit(m, f, commit).is_some());
    let open = |n: &Note, files: &[FileDiff], commit: &str| place(n, files, commit).0 == NoteState::Open;
    let ((marks, notes), _) = store.update(from, |r| {
        let (mut marks, mut notes) = (Vec::new(), Vec::new());
        for m in &mut r.marks {
            if on(m, &there, &into.commit) && !here.as_ref().is_some_and(|(f, c)| on(m, f, c)) {
                marks.push(Mark { twin: Some(from.to_string()), ..m.clone() });
                m.twin = Some(to.to_string());
            }
        }
        for n in &mut r.notes {
            if here.as_ref().is_none_or(|(f, c)| !open(n, f, c) && open(n, &there, &into.commit)) {
                notes.push(Note { twin: Some(from.to_string()), copy: true, ..n.clone() });
                n.twin = Some(to.to_string());
            }
        }
        Ok((marks, notes))
    })?;
    if marks.is_empty() && notes.is_empty() {
        return Ok(());
    }
    store.update(to, |r| {
        for m in marks {
            let same = |o: &Mark| o.owner == m.owner && o.path == m.path && o.unit == m.unit;
            if !r.marks.iter().any(same) {
                r.marks.push(m);
            }
        }
        r.notes.retain(|o| !notes.iter().any(|n| n.id == o.id));
        r.notes.extend(notes);
        Ok(())
    })?;
    Ok(())
}

fn build(c: &Commit, files: &[FileDiff], record: &Record, problem: Option<String>, twins: &Twins) -> Review {
    let views = file_views(record, files, &c.commit, twins);
    let notes = note_views(record, files, &c.commit, twins);
    let summary = Summary {
        reviewed: views.iter().filter(|f| f.reviewed).count(),
        total: views.len(),
        by_agent: views.iter().filter(|f| f.reviewed && f.units.iter().any(|u| u.mark == Some(Owner::Agent))).count(),
        notes: notes.iter().filter(|n| n.state != NoteState::Resolved).count(),
    };
    Review {
        change: c.change.clone(),
        commit: c.commit.clone(),
        description: c.description.clone(),
        current: c.current,
        immutable: c.immutable,
        files: views,
        notes,
        summary,
        since: record.reviewed.get(&Owner::You).filter(|a| **a != c.commit).cloned(),
        problem,
    }
}

/// The review of change `change`, in the workspace `path` is in.
pub fn view(path: &Path, change: &str) -> Result<Review, CoreError> {
    view_at(&home()?, path, change)
}

fn view_at(home: &Path, path: &Path, change: &str) -> Result<Review, CoreError> {
    let root = root_of(path)?;
    let c = commit_of(&root, change)?;
    let files = commit_diff::of_commit(&root, &c.commit)?;
    let store = Store::of(home, &root)?;
    let (record, problem) = store.show(&c.change);
    Ok(build(&c, &files, &record, problem, &Twins::new(&root, &store)))
}

/// One [`Edit`] by `owner`; the review as it is after it.
pub fn edit(path: &Path, change: &str, e: &Edit, owner: Owner) -> Result<Review, CoreError> {
    edit_at(&home()?, path, change, e, owner)
}

fn edit_at(home: &Path, path: &Path, change: &str, e: &Edit, owner: Owner) -> Result<Review, CoreError> {
    let root = root_of(path)?;
    if *e == Edit::Refresh {
        jj(&root, &["log", "--no-graph", "-r", "@", "-T", ""])?;
        return view_at(home, path, change);
    }
    let c = commit_of(&root, change)?;
    let files = commit_diff::of_commit(&root, &c.commit)?;
    let current = |commit: &str| if commit == c.commit { Ok(()) } else { Err(refused(MOVED)) };
    let store = Store::of(home, &root)?;
    // A note's words and whether it is resolved are one with its twin's.
    let twin = match e {
        Edit::EditNote { id, .. } | Edit::DeleteNote { id } | Edit::Resolve { id } | Edit::Reopen { id } => {
            let (r, _) = store.show(&c.change);
            note_at(&r, id).ok().and_then(|i| Some((r.notes[i].id.clone(), r.notes[i].twin.clone()?)))
        }
        _ => None,
    };
    let ((), problem) = store.update(&c.change, |r| {
        match e {
            Edit::Mark { commit, files: picks } => {
                current(commit)?;
                mark(r, &files, &c.commit, owner, picks)?;
            }
            Edit::Unmark { commit, files: picks } => {
                current(commit)?;
                unmark(r, &files, &c.commit, owner, picks)?;
            }
            Edit::Note { commit, path, side, line, body } => {
                current(commit)?;
                let body = checked_body(body)?;
                let file = files.iter().find(|f| f.path == *path).ok_or_else(|| refused(format!("{path} isn't in this commit")))?;
                let all = spots(file, *side);
                let s = all.iter().find(|s| s.line == *line).ok_or_else(|| {
                    refused(format!("line {line} of {path} isn't one this commit changes, or within {NEAR} lines of one"))
                })?;
                let own = |v: &[&str]| v.iter().map(|l| l.to_string()).collect();
                let note = Note {
                    id: new_note_id(r),
                    path: path.clone(),
                    side: *side,
                    line: *line,
                    text: s.text.to_string(),
                    before: own(&s.before),
                    after: own(&s.after),
                    body,
                    author: owner,
                    commit: c.commit.clone(),
                    time: now(),
                    resolved: None,
                    twin: None,
                    copy: false,
                    more: Map::new(),
                };
                r.notes.push(note);
            }
            Edit::EditNote { id, .. } | Edit::DeleteNote { id } | Edit::Resolve { id } | Edit::Reopen { id } => {
                edit_note(r, id, e, owner)?;
            }
            Edit::Refresh => {}
        }
        Ok(())
    })?;
    if let Some((id, change)) = twin {
        // It may have lost the note, or be unreadable: this one is written.
        let _ = store.update(&change, |r| edit_note(r, &id, e, owner));
    }
    let (record, unreadable) = store.show(&c.change);
    Ok(build(&c, &files, &record, problem.or(unreadable), &Twins::new(&root, &store)))
}

/// An edit of note `id` itself.
fn edit_note(r: &mut Record, id: &str, e: &Edit, owner: Owner) -> Result<(), CoreError> {
    let i = note_at(r, id)?;
    match e {
        Edit::EditNote { body, .. } => r.notes[i].body = checked_body(body)?,
        Edit::DeleteNote { .. } => {
            r.notes.remove(i);
        }
        Edit::Resolve { .. } if r.notes[i].resolved.is_none() => {
            r.notes[i].resolved = Some(Resolved { by: owner, time: now(), more: Map::new() });
        }
        Edit::Reopen { .. } => r.notes[i].resolved = None,
        _ => {}
    }
    Ok(())
}

/// Each change's progress, for those with anything saved; `(change, commit)`
/// each. Best effort: a review that can't be read shows nothing in the panel.
pub fn summaries(root: &Path, stack: &[(&str, &str)]) -> BTreeMap<String, Summary> {
    home().map(|h| summaries_at(&h, root, stack)).unwrap_or_default()
}

fn summaries_at(home: &Path, root: &Path, stack: &[(&str, &str)]) -> BTreeMap<String, Summary> {
    let Ok(store) = Store::of(home, root) else { return BTreeMap::new() };
    let twins = Twins::new(root, &store);
    let one = |change: &str, commit: &str| -> Option<Summary> {
        if !store.file(change).is_file() {
            return None;
        }
        let Loaded::Record(record) = store.load(change) else { return None };
        if record.marks.is_empty() && record.notes.is_empty() {
            return None;
        }
        let files: Arc<Vec<FileDiff>> = commit_diff::of_commit(root, commit).ok()?;
        let c = Commit {
            change: change.into(),
            commit: commit.into(),
            description: String::new(),
            parents: Vec::new(),
            immutable: false,
            divergent: false,
            current: false,
        };
        Some(build(&c, &files, &record, None, &twins).summary)
    };
    stack.iter().filter_map(|(change, commit)| Some((change.to_string(), one(change, commit)?))).collect()
}

/// The change a revision an agent typed names: one, mutable, with one
/// version. `@` is read as the files are now, as any jj command would.
pub fn resolve_rev(path: &Path, rev: &str) -> Result<Commit, CoreError> {
    let root = root_of(path)?;
    if rev.is_empty() || rev.starts_with('-') {
        return Err(refused(format!("invalid revision: {rev:?}")));
    }
    let mut all = commit_diff::commits(&root, rev)?;
    if all.len() != 1 {
        return Err(refused(format!("{rev:?} names {} commits: name one", all.len())));
    }
    let c = all.remove(0);
    if c.immutable {
        return Err(refused(format!("{rev:?} can't be changed any more, so it isn't one to review here")));
    }
    if c.divergent {
        return Err(refused(format!("commit {} has two versions: keep one of them first", short(&c.change))));
    }
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcs::fixture::{colocated, jj_in, scratch};

    /// A repo with `main`, then `work` changing f.txt in two places and
    /// adding g.txt; and a home for the store.
    fn setup(name: &str) -> Option<(PathBuf, PathBuf)> {
        let d = colocated(name)?;
        for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
            jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
        }
        put(&d, "f.txt", &lines(1..=30));
        jj_in(&d, &["squash", "-u"]);
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        put(&d, "f.txt", &lines(1..=30).replace("l5\n", "five\n").replace("l25\n", "twentyfive\n"));
        put(&d, "g.txt", "g\n");
        jj_in(&d, &["commit", "-m", "work"]);
        let home = scratch(&format!("{name}-home"));
        Some((d, home))
    }

    fn lines(r: std::ops::RangeInclusive<usize>) -> String {
        r.map(|n| format!("l{n}\n")).collect()
    }

    fn put(d: &Path, f: &str, text: &str) {
        std::fs::write(d.join(f), text).unwrap();
    }

    fn change(d: &Path, rev: &str) -> String {
        commit_diff::commits(d, rev).unwrap()[0].change.clone()
    }

    fn all_of(path: &str) -> Vec<Units> {
        vec![Units { path: path.into(), units: None }]
    }

    fn one(path: &str, unit: usize) -> Vec<Units> {
        vec![Units { path: path.into(), units: Some(vec![unit]) }]
    }

    struct T {
        d: PathBuf,
        home: PathBuf,
        id: String,
    }

    impl T {
        fn new(name: &str) -> Option<T> {
            let (d, home) = setup(name)?;
            let id = change(&d, "@-");
            Some(T { d, home, id })
        }
        fn see(&self) -> Review {
            view_at(&self.home, &self.d, &self.id).unwrap()
        }
        fn go(&self, e: Edit, o: Owner) -> Review {
            edit_at(&self.home, &self.d, &self.id, &e, o).unwrap_or_else(|x| panic!("{e:?}: {x}"))
        }
        fn mark(&self, files: Vec<Units>, o: Owner) -> Review {
            self.go(Edit::Mark { commit: self.see().commit, files }, o)
        }
        fn note(&self, line: usize, body: &str) -> Review {
            let e = Edit::Note { commit: self.see().commit, path: "f.txt".into(), side: Side::New, line, body: body.into() };
            self.go(e, Owner::You)
        }
        /// Edit the reviewed commit's own files.
        fn amend(&self, f: impl FnOnce(&Path)) {
            jj_in(&self.d, &["edit", &self.id]);
            f(&self.d);
            jj_in(&self.d, &["new"]);
        }
        fn marks(&self) -> Vec<Option<Owner>> {
            self.file("f.txt").units.iter().map(|u| u.mark).collect()
        }
        fn file(&self, path: &str) -> FileView {
            self.see().files.into_iter().find(|f| f.path == path).expect(path)
        }
    }

    impl Drop for T {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }

    const YOU: Option<Owner> = Some(Owner::You);

    #[test]
    fn marks_and_notes_survive_a_rebase_onto_a_moved_main_and_a_new_message() {
        let Some(t) = T::new("rv-rebase") else { return };
        assert_eq!(t.see().summary, Summary { reviewed: 0, total: 2, by_agent: 0, notes: 0 });
        t.mark(all_of("f.txt"), Owner::You);
        let r = t.note(25, "why?");
        assert_eq!((r.summary.reviewed, r.summary.notes, r.since), (1, 1, None));
        let was = r.commit;
        // main moves, with new lines above and between both hunks.
        jj_in(&t.d, &["new", "main"]);
        put(&t.d, "f.txt", &format!("top\n{}", lines(1..=30).replace("l14\n", "l14\nmid\n")));
        jj_in(&t.d, &["commit", "-m", "upstream"]);
        jj_in(&t.d, &["bookmark", "set", "main", "-r", "@-"]);
        jj_in(&t.d, &["rebase", "-s", &t.id, "-o", "main"]);
        jj_in(&t.d, &["describe", &t.id, "-m", "work, reworded"]);
        let r = t.see();
        assert_ne!(r.commit, was);
        assert_eq!(r.since.as_deref(), Some(was.as_str()));
        assert_eq!(t.marks(), [YOU, YOU]);
        assert!(t.file("f.txt").reviewed && !t.file("f.txt").changed && !t.file("g.txt").reviewed);
        assert_eq!((r.notes[0].state, r.notes[0].line, r.notes[0].placed), (NoteState::Open, 27, true));
    }

    #[test]
    fn an_edited_hunk_alone_loses_its_mark_and_the_file_says_so() {
        let Some(t) = T::new("rv-edit") else { return };
        t.mark(all_of("f.txt"), Owner::You);
        t.amend(|d| put(d, "f.txt", &lines(1..=30).replace("l5\n", "FIVE\n").replace("l25\n", "twentyfive\n")));
        assert_eq!(t.marks(), [None, YOU]);
        assert!(t.file("f.txt").changed && !t.file("f.txt").reviewed);
        // Marking what's left marks the file as it is now.
        t.mark(one("f.txt", 0), Owner::You);
        assert!(t.file("f.txt").reviewed && !t.file("f.txt").changed);
    }

    #[test]
    fn a_reviewed_hunk_that_vanished_keeps_its_file_changed_until_marked_again() {
        let Some(t) = T::new("rv-gone") else { return };
        t.mark(all_of("f.txt"), Owner::You);
        t.amend(|d| put(d, "f.txt", &lines(1..=30).replace("l25\n", "twentyfive\n")));
        assert_eq!(t.marks(), [YOU]);
        let f = t.file("f.txt");
        assert!(f.changed && !f.reviewed);
        // An agent can't settle it for you.
        t.mark(all_of("f.txt"), Owner::Agent);
        assert!(t.file("f.txt").changed);
        t.mark(all_of("f.txt"), Owner::You);
        assert!(t.file("f.txt").reviewed);
    }

    #[test]
    fn identical_hunks_never_take_each_others_mark() {
        let Some(t) = T::new("rv-twins") else { return };
        let twin = |n: &str| format!("a\nb\nc\n{n}\nd\ne\nf\n");
        let body = |x: &str, y: &str| format!("{}{}{}", twin(x), "-\n".repeat(9), twin(y));
        jj_in(&t.d, &["new", "main"]);
        put(&t.d, "t.txt", &body("old", "old"));
        jj_in(&t.d, &["squash", "-u"]);
        jj_in(&t.d, &["new", "main"]);
        put(&t.d, "t.txt", &body("new", "new"));
        jj_in(&t.d, &["commit", "-m", "twins"]);
        let mut t = t;
        t.id = change(&t.d, "@-");
        let marks = |t: &T| t.file("t.txt").units.iter().map(|u| u.mark).collect::<Vec<_>>();
        t.mark(one("t.txt", 1), Owner::You);
        assert_eq!(marks(&t), [None, YOU], "on the commit it was made on, it is the one that was marked");
        jj_in(&t.d, &["describe", &t.id, "-m", "again"]);
        assert_eq!(marks(&t), [None, None]);
        assert!(t.file("t.txt").changed);
        // One left: its twin's mark was ambiguous, so it isn't this one's.
        t.amend(|d| put(d, "t.txt", &body("new", "old")));
        assert_eq!(marks(&t), [None]);
        // Marked alone, then a twin appears.
        t.mark(one("t.txt", 0), Owner::You);
        t.amend(|d| put(d, "t.txt", &body("new", "new")));
        assert_eq!(marks(&t), [None, None]);
    }

    #[test]
    fn an_agent_never_replaces_or_removes_yours() {
        let Some(t) = T::new("rv-agent") else { return };
        t.mark(one("f.txt", 0), Owner::You);
        let r = t.mark(all_of("f.txt"), Owner::Agent);
        assert_eq!(t.marks(), [YOU, Some(Owner::Agent)]);
        assert_eq!((r.summary.reviewed, r.summary.by_agent), (1, 1));
        assert_eq!(r.since, None);
        let commit = r.commit;
        t.go(Edit::Unmark { commit: commit.clone(), files: all_of("f.txt") }, Owner::Agent);
        assert_eq!(t.marks(), [YOU, None]);
        // You can take both back, yours first.
        t.mark(one("f.txt", 0), Owner::Agent);
        t.go(Edit::Unmark { commit: commit.clone(), files: one("f.txt", 0) }, Owner::You);
        assert_eq!(t.marks(), [Some(Owner::Agent), None]);
        t.go(Edit::Unmark { commit, files: one("f.txt", 0) }, Owner::You);
        assert_eq!(t.marks(), [None, None]);
        // Only your marks say what you last read.
        jj_in(&t.d, &["describe", &t.id, "-m", "x"]);
        t.mark(all_of("f.txt"), Owner::Agent);
        jj_in(&t.d, &["describe", &t.id, "-m", "y"]);
        let since = t.see().since.expect("yours");
        assert_ne!(since, t.see().commit);
    }

    #[test]
    fn a_note_is_outdated_or_lost_but_never_dropped() {
        let Some(t) = T::new("rv-note") else { return };
        t.note(5, "on five");
        let r = t.note(26, "beside it");
        let (five, beside) = (r.notes[0].id.clone(), r.notes[1].id.clone());
        let state = |id: &str| {
            let n = t.see().notes.into_iter().find(|n| n.id == id).expect("kept");
            (n.state, n.line, n.placed)
        };
        assert_eq!(state(&beside), (NoteState::Open, 26, true));
        // Its surroundings changed: outdated, still placed.
        t.amend(|d| put(d, "f.txt", &lines(1..=30).replace("l5\n", "FIVE\n").replace("l25\n", "x\n")));
        assert_eq!(state(&beside), (NoteState::Outdated, 26, true));
        assert_eq!(state(&five), (NoteState::Outdated, 5, false));
        t.amend(|d| put(d, "f.txt", &lines(1..=30)));
        assert_eq!(state(&five).0, NoteState::Lost);
        t.go(Edit::Resolve { id: five[..5].into() }, Owner::Agent);
        let n = t.see().notes.into_iter().find(|n| n.id == five).unwrap();
        assert_eq!((n.state, n.resolved_by), (NoteState::Resolved, Some(Owner::Agent)));
        assert_eq!(t.see().summary.notes, 1);
        t.go(Edit::Reopen { id: five.clone() }, Owner::You);
        t.go(Edit::EditNote { id: five.clone(), body: " new words ".into() }, Owner::You);
        assert_eq!(t.see().notes[0].body, "new words");
        t.go(Edit::DeleteNote { id: five }, Owner::You);
        assert_eq!(t.see().notes.len(), 1);
    }

    #[test]
    fn a_stale_commit_id_writes_nothing() {
        let Some(t) = T::new("rv-stale") else { return };
        let old = t.see().commit;
        jj_in(&t.d, &["describe", &t.id, "-m", "moved"]);
        for e in [
            Edit::Mark { commit: old.clone(), files: all_of("f.txt") },
            Edit::Unmark { commit: old.clone(), files: all_of("f.txt") },
            Edit::Note { commit: old, path: "f.txt".into(), side: Side::New, line: 5, body: "x".into() },
        ] {
            let said = edit_at(&t.home, &t.d, &t.id, &e, Owner::You).unwrap_err().to_string();
            assert_eq!(said, MOVED);
        }
        assert!(!Store::of(&t.home, &t.d).unwrap().file(&t.id).exists());
        let now = t.see().commit;
        for (line, path) in [(15, "f.txt"), (1, "nope")] {
            let e = Edit::Note { commit: now.clone(), path: path.into(), side: Side::New, line, body: "x".into() };
            assert!(edit_at(&t.home, &t.d, &t.id, &e, Owner::You).is_err());
        }
    }

    /// Splitting a commit takes the marks and notes of the part along, an
    /// undo brings them back, and a note is always shown somewhere.
    #[test]
    fn marks_and_notes_go_with_a_part_that_moves_and_come_back_with_undo() {
        let Some(t) = T::new("rv-follow") else { return };
        t.mark(all_of("f.txt"), Owner::You);
        t.note(5, "on five");
        t.note(25, "on twentyfive");
        let whole = t.see();
        let pick = crate::pick::Pick { path: "f.txt".into(), units: Some(vec![crate::pick::PickUnit { unit: 0, lines: None }]) };
        let split = crate::changes::Action::Split {
            change: t.id.clone(),
            files: vec![],
            message: "part".into(),
            picks: Some(vec![pick]),
            commit: Some(whole.commit.clone()),
        };
        crate::changes::act(&t.d, &split).unwrap();
        // The app's own store is under the real home; this is the test's.
        let rest = change(&t.d, "@-");
        assert_ne!(rest, t.id);
        follow_at(&t.home, &t.d, &t.id, &rest).unwrap();
        let bodies = |id: &str| view_at(&t.home, &t.d, id).unwrap().notes.iter().map(|n| (n.body.clone(), n.state)).collect::<Vec<_>>();
        assert_eq!(bodies(&t.id), [("on five".to_string(), NoteState::Open)]);
        assert_eq!(bodies(&rest), [("on twentyfive".to_string(), NoteState::Open)]);
        assert!(t.file("f.txt").reviewed && !t.file("f.txt").changed);
        let there = view_at(&t.home, &t.d, &rest).unwrap();
        assert!(there.files.iter().find(|f| f.path == "f.txt").unwrap().reviewed);
        // Resolved there, it is resolved here too once the split is undone.
        let id = there.notes[0].id.clone();
        edit_at(&t.home, &t.d, &rest, &Edit::Resolve { id }, Owner::Agent).unwrap();
        jj_in(&t.d, &["undo"]);
        let back = t.see();
        assert_eq!(back.commit, whole.commit);
        assert_eq!(back.notes.iter().map(|n| n.state).collect::<Vec<_>>(), [NoteState::Open, NoteState::Resolved]);
        assert_eq!(t.marks(), [YOU, YOU]);
        // Squashed into its parent, all of them go along, even one whose
        // line isn't there; undone, the parent has none.
        let below = commit_diff::commits(&t.d, "@--").unwrap()[0].change.clone();
        jj_in(&t.d, &["config", "set", "--repo", "revset-aliases.\"immutable_heads()\"", "none()"]);
        jj_in(&t.d, &["squash", "-u", "--from", &t.id, "--into", &below]);
        follow_at(&t.home, &t.d, &t.id, &below).unwrap();
        assert_eq!(bodies(&below).len(), 2);
        jj_in(&t.d, &["undo"]);
        assert_eq!((bodies(&below).len(), bodies(&t.id).len()), (0, 2));
    }

    #[test]
    fn whole_files_are_marked_by_content() {
        let Some(t) = T::new("rv-whole") else { return };
        t.amend(|d| {
            std::fs::write(d.join("b.bin"), [0u8, 1, 2]).unwrap();
            std::fs::rename(d.join("a.txt"), d.join("moved.txt")).unwrap();
            put(d, "big.txt", &lines(1..=7000));
        });
        for f in ["b.bin", "moved.txt", "big.txt"] {
            assert!(t.file(f).units[0].unit.whole.is_some(), "{f}");
            t.mark(all_of(f), Owner::You);
        }
        jj_in(&t.d, &["describe", &t.id, "-m", "again"]);
        assert_eq!(t.see().summary.reviewed, 3);
        t.amend(|d| {
            std::fs::write(d.join("b.bin"), [0u8, 1, 3]).unwrap();
            put(d, "big.txt", &lines(1..=7001));
        });
        assert!(t.file("b.bin").changed && t.file("big.txt").changed && t.file("moved.txt").reviewed);
    }

    #[test]
    fn reading_adds_no_operation_and_the_working_copy_keeps_its_review_when_committed() {
        let Some(mut t) = T::new("rv-wc") else { return };
        put(&t.d, "wip.txt", "w\n");
        t.id = change(&t.d, "@");
        let op = crate::vcs::op_token(&t.d);
        assert!(t.see().current && t.see().files.is_empty(), "a read doesn't see the edit yet");
        assert_eq!(crate::vcs::op_token(&t.d), op);
        assert_eq!(t.go(Edit::Refresh, Owner::You).files.len(), 1);
        t.mark(all_of("wip.txt"), Owner::You);
        jj_in(&t.d, &["commit", "-m", "wip"]);
        assert!(!t.see().current && t.file("wip.txt").reviewed);
    }

    #[test]
    fn every_checkout_shares_one_store_and_the_repo_is_left_alone() {
        let Some(t) = T::new("rv-shared") else { return };
        t.mark(all_of("g.txt"), Owner::You);
        let other = t.d.join(".worktrees/w");
        std::fs::create_dir_all(t.d.join(".worktrees")).unwrap();
        jj_in(&t.d, &["workspace", "add", "--name", "w", "-r", &t.id, &other.to_string_lossy()]);
        assert_eq!(view_at(&t.home, &other, &t.id).unwrap().summary.reviewed, 1);
        let store = Store::of(&t.home, &other).unwrap();
        assert!(store.dir.starts_with(&t.home) && store.file(&t.id).is_file());
        let sums = summaries_at(&t.home, &t.d, &[(&t.id, &t.see().commit), ("zzzzzzzzzzzz", "x")]);
        assert_eq!(sums.keys().collect::<Vec<_>>(), [&t.id]);
    }

    #[test]
    fn unknown_fields_survive_and_an_unreadable_file_is_set_aside() {
        let Some(t) = T::new("rv-file") else { return };
        t.mark(all_of("g.txt"), Owner::You);
        let file = Store::of(&t.home, &t.d).unwrap().file(&t.id);
        let mut v: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        v["later"] = "kept".into();
        v["marks"][0]["later"] = 7.into();
        std::fs::write(&file, v.to_string()).unwrap();
        t.mark(all_of("f.txt"), Owner::You);
        let v: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!((v["later"].as_str(), v["marks"][0]["later"].as_u64()), (Some("kept"), Some(7)));
        // A newer format is neither shown nor written over.
        std::fs::write(&file, r#"{"version":2,"marks":"else"}"#).unwrap();
        assert_eq!(t.see().problem.as_deref(), Some(NEWER));
        let e = Edit::Mark { commit: t.see().commit, files: all_of("f.txt") };
        assert!(edit_at(&t.home, &t.d, &t.id, &e, Owner::You).is_err());
        assert!(std::fs::read_to_string(&file).unwrap().contains("else"));
        std::fs::write(&file, "{half").unwrap();
        assert!(t.see().problem.is_some_and(|p| p.contains("can't be read")));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{half", "a read moves nothing");
        let r = t.mark(all_of("f.txt"), Owner::You);
        assert!(r.problem.is_some_and(|p| p.contains("kept")) && r.summary.reviewed == 1);
        let aside = std::fs::read_dir(file.parent().unwrap()).unwrap().flatten().find(|e| e.file_name().to_string_lossy().contains("unreadable")).unwrap();
        assert_eq!(std::fs::read_to_string(aside.path()).unwrap(), "{half");
    }

    /// Writers in other processes, through this test binary run again.
    #[test]
    fn two_processes_writing_at_once_lose_nothing() {
        const JOB: &str = "RV_WRITER";
        if let Ok(job) = std::env::var(JOB) {
            let v: Vec<&str> = job.split('|').collect();
            for n in 0..15 {
                let e = Edit::Note { commit: v[3].into(), path: "f.txt".into(), side: Side::New, line: 5, body: format!("{} {n}", v[4]) };
                edit_at(Path::new(v[0]), Path::new(v[1]), v[2], &e, Owner::Agent).unwrap();
            }
            return;
        }
        let Some(t) = T::new("rv-race") else { return };
        let commit = t.see().commit;
        let kids: Vec<_> = ["a", "b", "c"]
            .iter()
            .map(|w| {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "review::tests::two_processes_writing_at_once_lose_nothing"])
                    .env(JOB, format!("{}|{}|{}|{commit}|{w}", t.home.display(), t.d.display(), t.id))
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for mut k in kids {
            assert!(k.wait().unwrap().success());
        }
        assert_eq!(t.see().notes.len(), 45);
    }

    #[test]
    fn a_revision_an_agent_types_must_name_one_mutable_commit() {
        let Some(t) = T::new("rv-rev") else { return };
        assert_eq!(resolve_rev(&t.d, "@-").unwrap().change, t.id);
        jj_in(&t.d, &["config", "set", "--repo", r#"revset-aliases."immutable_heads()""#, "main"]);
        for bad in ["", "--ignore-immutable", "main", "main::@", "none()", "nope"] {
            assert!(resolve_rev(&t.d, bad).is_err(), "{bad:?} passed");
        }
    }
}
