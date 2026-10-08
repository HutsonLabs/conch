// history: local history (improvement #6). A timestamped version of a text
// file for every editor save, every change the tree watcher sees on disk and
// every agent turn that touched it, kept outside git so the edits made
// between two commits (an agent's edit-test-revert loop, a `sed -i` run by
// hand) can still be compared and restored.
//
// It lives in `~/.term-hut/history/` on the machine that owns the file: the
// local app records a local file's versions, hut-server an SSH host's, with
// this one module behind both (remote is not a lesser mode).
//
// Storage is content-addressed blobs plus a JSONL index per file:
//
//   blobs/<h[..2]>/<h>        the file's bytes, named by their SHA-256 (the
//                             same hash a conflict-checked save carries), so
//                             a version that comes back costs nothing
//   index/<sha256(path)[..32]>.jsonl
//                             one [`Entry`] per line, oldest first, appended
//
// Recording never fails a save and never fails a watch: callers log what
// went wrong and carry on. What is recorded is deliberately narrow: regular
// UTF-8 text files of at most [`MAX_FILE`], not gitignored, not under the
// names the walks skip, and never anything inside this directory itself (an
// anchor on `$HOME` watches it). An unchanged file is never recorded twice
// in a row, and a run of autosaves collapses into one entry per
// [`SAVE_RUN`] of continuous typing, so an 800 ms autosave doesn't keep a
// copy per pause. Old versions go after [`RETENTION`], and the oldest go
// first past [`SIZE_CAP`] (each file keeps its newest), checked at most
// hourly on a thread of its own.
//
// An external change is credited to an agent when one of the detached
// agents in `~/.term-hut/agents/` is working in a directory that holds the
// file and wrote to its `out.ndjson` moments ago. Its turn number and the
// agent's own words for the turn come from that stream's turn boundaries,
// read incrementally and never written.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{fs, CoreError};

/// Where the history lives, under `$HOME`.
pub const HISTORY_DIR: &str = ".term-hut/history";

/// Files larger than this are never recorded (2 MiB).
pub const MAX_FILE: u64 = 2 * 1024 * 1024;

/// Versions older than this are pruned.
pub const RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// Past this many bytes of blobs the oldest versions go first (256 MiB).
pub const SIZE_CAP: u64 = 256 * 1024 * 1024;

/// A save within this long of the first save of an unbroken run of saves
/// replaces the run's entry instead of adding one.
pub const SAVE_RUN: Duration = Duration::from_secs(5 * 60);

/// An agent whose `out.ndjson` changed this recently is "working" for
/// attribution.
const AGENT_ACTIVE: Duration = Duration::from_secs(20);

/// How often a recording process prunes.
const PRUNE_EVERY: Duration = Duration::from_secs(60 * 60);

/// How many recent entries a save's look at the disk checks before calling
/// what it finds an unseen external change.
const RECENT: usize = 8;

/// The longest agent summary kept (characters).
const SUMMARY_MAX: usize = 80;

/// Serializes index and blob changes within this process (the app's windows
/// and a server's clients share one).
static LOCK: Mutex<()> = Mutex::new(());

/// Who made a version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// The editor saved it.
    Saved,
    /// It changed on disk under the app (a checkout, a formatter, `sed -i`).
    External,
    /// It changed on disk while an agent working on its directory was mid
    /// turn.
    Agent,
    /// The timeline restored an earlier version (or a hunk of one).
    Restore,
}

/// One recorded version: an index line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Milliseconds since the epoch.
    pub ts: u64,
    pub path: String,
    /// SHA-256 of the bytes, which names the blob.
    pub hash: String,
    pub size: u64,
    pub origin: Origin,
    /// Lines added and removed against the version before it (a multiset
    /// count: moved lines don't count, which is what a glance wants).
    pub added: u32,
    pub deleted: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// A restore: the `ts` of the version it brought back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<u64>,
    /// A coalesced run of saves: when its first save happened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<u64>,
}

/// The agent an external change is credited to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attribution {
    pub agent: String,
    pub turn: u32,
    pub summary: Option<String>,
}

/// One machine's history store.
#[derive(Debug, Clone)]
pub struct History {
    root: PathBuf,
    /// The agent dirs credited for external changes; None credits nobody.
    agents: Option<PathBuf>,
}

/// Milliseconds since the epoch, now.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

fn ms(d: Duration) -> u64 {
    d.as_millis() as u64
}

fn hex_sha(bytes: &[u8]) -> String {
    fs::content_hash(bytes)
}

/// A blob name: 64 lowercase hex digits, nothing that could leave the dir.
fn valid_hash(h: &str) -> bool {
    h.len() == 64 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Lines added and removed going from `old` to `new`, as multisets.
pub fn line_stat(old: &str, new: &str) -> (u32, u32) {
    let mut counts: HashMap<&str, i64> = HashMap::new();
    for l in old.lines() {
        *counts.entry(l).or_default() += 1;
    }
    let mut added = 0u32;
    for l in new.lines() {
        match counts.get_mut(l) {
            Some(n) if *n > 0 => *n -= 1,
            _ => added += 1,
        }
    }
    let deleted = counts.values().filter(|n| **n > 0).sum::<i64>() as u32;
    (added, deleted)
}

/// Write `bytes` to `path` through a scratch name beside it, so a reader
/// never sees half a file.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".tmp-{}-{}", std::process::id(), now_ms()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

impl History {
    /// A store at `root`, crediting the agents under `agents`.
    pub fn at(root: impl Into<PathBuf>, agents: Option<PathBuf>) -> History {
        History { root: root.into(), agents }
    }

    /// The store of the user whose home is `home`.
    pub fn for_home(home: &Path) -> History {
        History::at(home.join(HISTORY_DIR), Some(home.join(crate::agents::AGENTS_DIR)))
    }

    /// This process's user's store (`$HOME`), or None without a home.
    /// `HUT_HISTORY=off` turns recording and listing off.
    pub fn from_env() -> Option<History> {
        if std::env::var("HUT_HISTORY").is_ok_and(|v| v == "off" || v == "0") {
            return None;
        }
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
        Some(History::for_home(Path::new(&home)))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn index_path(&self, path: &str) -> PathBuf {
        let key = hex_sha(path.as_bytes());
        self.root.join("index").join(format!("{}.jsonl", &key[..32]))
    }

    fn blob_path(&self, hash: &str) -> PathBuf {
        self.root.join("blobs").join(&hash[..2]).join(hash)
    }

    /// Whether `p` is inside the store itself (spelled or canonical).
    fn inside(&self, p: &Path) -> bool {
        if p.starts_with(&self.root) {
            return true;
        }
        std::fs::canonicalize(&self.root).is_ok_and(|c| p.starts_with(c))
    }

    /// Every entry recorded for `path`, oldest first. A malformed line (a
    /// write cut short) is skipped, not fatal.
    pub fn entries(&self, path: &str) -> Vec<Entry> {
        let Ok(text) = std::fs::read_to_string(self.index_path(path)) else { return Vec::new() };
        text.lines()
            .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
            .filter(|e| e.path == path)
            .collect()
    }

    /// `path`'s versions, newest first.
    pub fn list(&self, path: &str) -> Vec<Entry> {
        let mut v = self.entries(path);
        v.reverse();
        v
    }

    /// The text of the version named `hash`.
    pub fn read(&self, hash: &str) -> Result<String, CoreError> {
        if !valid_hash(hash) {
            return Err(CoreError::Invalid(format!("bad history hash: {hash:?}")));
        }
        let bytes = std::fs::read(self.blob_path(hash))?;
        String::from_utf8(bytes).map_err(|_| CoreError::NotUtf8)
    }

    /// Record `text` as `path`'s newest version. None when it is what the
    /// newest entry already holds. `now` is milliseconds since the epoch.
    pub fn record(
        &self,
        path: &str,
        text: &str,
        origin: Origin,
        who: Option<Attribution>,
        from: Option<u64>,
        now: u64,
    ) -> Result<Option<Entry>, CoreError> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.entries(path);
        let hash = hex_sha(text.as_bytes());
        if all.last().is_some_and(|e| e.hash == hash) {
            return Ok(None);
        }
        // A save continuing an unbroken run of saves replaces the run's
        // entry: the run is measured from its first save, so a long session
        // still leaves one checkpoint per SAVE_RUN.
        let run = match all.last() {
            Some(last) if origin == Origin::Saved && last.origin == Origin::Saved => {
                let first = last.run.unwrap_or(last.ts);
                (now.saturating_sub(first) < ms(SAVE_RUN)).then_some(first)
            }
            _ => None,
        };
        if run.is_some() {
            all.pop();
        }
        let (added, deleted) = match all.last().and_then(|p| self.read(&p.hash).ok()) {
            Some(prev) => line_stat(&prev, text),
            None => (0, 0),
        };
        let blob = self.blob_path(&hash);
        if !blob.exists() {
            write_atomic(&blob, text.as_bytes())?;
        }
        let entry = Entry {
            ts: now,
            path: path.to_string(),
            hash,
            size: text.len() as u64,
            origin,
            added,
            deleted,
            agent: who.as_ref().map(|w| w.agent.clone()),
            turn: who.as_ref().map(|w| w.turn),
            summary: who.and_then(|w| w.summary),
            from,
            run,
        };
        let index = self.index_path(path);
        if run.is_some() {
            all.push(entry.clone());
            write_atomic(&index, jsonl(&all).as_bytes())?;
        } else {
            std::fs::create_dir_all(index.parent().unwrap())?;
            let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&index)?;
            f.write_all(format!("{}\n", serde_json::to_string(&entry).unwrap()).as_bytes())?;
        }
        Ok(Some(entry))
    }

    /// Whether `path` is in scope, short of its contents: an absolute path
    /// to a regular file of at most [`MAX_FILE`], not gitignored, not under
    /// a name the walks skip, not inside the store. Its metadata when it is.
    fn in_scope(&self, path: &Path) -> Option<std::fs::Metadata> {
        if !path.is_absolute() || self.inside(path) {
            return None;
        }
        if path.components().any(|c| c.as_os_str().to_str().is_some_and(fs::walk_excluded)) {
            return None;
        }
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() > MAX_FILE {
            return None;
        }
        let (dir, name) = (path.parent()?, path.file_name()?.to_str()?);
        if !fs::git_ignored(dir, [(false, name)]).is_empty() {
            return None;
        }
        Some(meta)
    }

    /// The text of `path` if it is in scope ([`Self::in_scope`]) and is
    /// UTF-8 without NULs.
    pub fn eligible_text(&self, path: &Path) -> Option<String> {
        let meta = self.in_scope(path)?;
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        std::fs::File::open(path).ok()?.take(MAX_FILE + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > MAX_FILE || fs::looks_binary(&bytes) {
            return None;
        }
        String::from_utf8(bytes).ok()
    }

    /// A change the watcher saw: record what is on disk now, credited to
    /// the agent working there if there is one.
    pub fn capture(&self, path: &Path, now: u64) -> Result<Option<Entry>, CoreError> {
        let Some(text) = self.eligible_text(path) else { return Ok(None) };
        let who = self.agent_at(path, now);
        let origin = if who.is_some() { Origin::Agent } else { Origin::External };
        self.record(&path.to_string_lossy(), &text, origin, who, None, now)
    }

    /// Before a save overwrites `path`: if what is on disk isn't among the
    /// recent versions (a change no watcher reported: a file outside the
    /// tree, a host whose watch was down), keep it first, so the save
    /// always has a "before".
    pub fn before_save(&self, path: &Path, now: u64) -> Result<Option<Entry>, CoreError> {
        let Some(text) = self.eligible_text(path) else { return Ok(None) };
        let spelled = path.to_string_lossy();
        let hash = hex_sha(text.as_bytes());
        if self.entries(&spelled).iter().rev().take(RECENT).any(|e| e.hash == hash) {
            return Ok(None);
        }
        let who = self.agent_at(path, now);
        let origin = if who.is_some() { Origin::Agent } else { Origin::External };
        self.record(&spelled, &text, origin, who, None, now)
    }

    /// After a save landed: the editor's version.
    pub fn after_save(&self, path: &Path, text: &str, now: u64) -> Result<Option<Entry>, CoreError> {
        // The file now holds `text`: its scope is the path's, and the text
        // is checked as a read would check the file.
        if self.in_scope(path).is_none() || fs::looks_binary(text.as_bytes()) {
            return Ok(None);
        }
        self.record(&path.to_string_lossy(), text, Origin::Saved, None, None, now)
    }

    /// `history_list`'s reply: the versions, newest first, and the store's
    /// size and limits for the timeline's footer.
    pub fn list_reply(&self, path: &str) -> Value {
        json!({
            "entries": self.list(path),
            "bytes": self.usage(),
            "cap": SIZE_CAP,
            "days": RETENTION.as_secs() / 86_400,
            "dir": self.root.to_string_lossy(),
        })
    }

    /// Bytes of blobs on disk, walked at most once a minute per store.
    pub fn usage(&self) -> u64 {
        static CACHE: LazyLock<Mutex<HashMap<PathBuf, (Instant, u64)>>> = LazyLock::new(Default::default);
        let mut g = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, n)) = g.get(&self.root) {
            if at.elapsed() < Duration::from_secs(60) {
                return *n;
            }
        }
        let n = self.blob_sizes().values().sum();
        g.insert(self.root.clone(), (Instant::now(), n));
        n
    }

    /// Every blob on disk with its size.
    fn blob_sizes(&self) -> HashMap<String, u64> {
        let mut out = HashMap::new();
        let Ok(shards) = std::fs::read_dir(self.root.join("blobs")) else { return out };
        for shard in shards.flatten() {
            let Ok(files) = std::fs::read_dir(shard.path()) else { continue };
            for f in files.flatten() {
                let name = f.file_name().to_string_lossy().into_owned();
                if valid_hash(&name) {
                    out.insert(name, f.metadata().map_or(0, |m| m.len()));
                }
            }
        }
        out
    }

    /// Drop versions older than [`RETENTION`], then the oldest past
    /// [`SIZE_CAP`] (never a file's newest), then every blob nothing names
    /// and any scratch file a crash left. Answers the bytes kept.
    pub fn prune(&self, now: u64) -> u64 {
        self.prune_to(now, SIZE_CAP)
    }

    fn prune_to(&self, now: u64, cap: u64) -> u64 {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let cutoff = now.saturating_sub(ms(RETENTION));
        let sizes = self.blob_sizes();
        // index file -> its entries, kept ones only.
        let mut files: Vec<(PathBuf, Vec<Entry>, usize)> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(self.root.join("index")) {
            for f in rd.flatten() {
                let p = f.path();
                if p.extension().is_none_or(|x| x != "jsonl") {
                    let _ = std::fs::remove_file(&p); // a crashed rewrite's scratch
                    continue;
                }
                let text = std::fs::read_to_string(&p).unwrap_or_default();
                let all: Vec<Entry> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
                let before = text.lines().count();
                let kept: Vec<Entry> = all.into_iter().filter(|e| e.ts >= cutoff).collect();
                files.push((p, kept, before));
            }
        }
        // Over the cap: the oldest entries go first, each file's newest stays.
        let named = |files: &[(PathBuf, Vec<Entry>, usize)]| -> HashSet<String> {
            files.iter().flat_map(|(_, es, _)| es.iter().map(|e| e.hash.clone())).collect()
        };
        let mut live = named(&files);
        let mut total: u64 = live.iter().map(|h| sizes.get(h).copied().unwrap_or(0)).sum();
        if total > cap {
            let mut order: Vec<(u64, usize, usize)> = Vec::new(); // (ts, file, entry)
            for (fi, (_, es, _)) in files.iter().enumerate() {
                let older = es.len().saturating_sub(1); // the newest stays
                order.extend(es.iter().take(older).enumerate().map(|(ei, e)| (e.ts, fi, ei)));
            }
            order.sort_unstable();
            let mut drop: HashSet<(usize, usize)> = HashSet::new();
            let mut uses: HashMap<String, usize> = HashMap::new();
            for (_, es, _) in &files {
                for e in es {
                    *uses.entry(e.hash.clone()).or_default() += 1;
                }
            }
            for (_, fi, ei) in order {
                if total <= cap {
                    break;
                }
                drop.insert((fi, ei));
                let h = &files[fi].1[ei].hash;
                let n = uses.get_mut(h).unwrap();
                *n -= 1;
                if *n == 0 {
                    total = total.saturating_sub(sizes.get(h).copied().unwrap_or(0));
                }
            }
            for (fi, (_, es, _)) in files.iter_mut().enumerate() {
                let mut ei = 0;
                es.retain(|_| {
                    let keep = !drop.contains(&(fi, ei));
                    ei += 1;
                    keep
                });
            }
            live = named(&files);
        }
        for (p, es, before) in &files {
            if es.is_empty() {
                let _ = std::fs::remove_file(p);
            } else if es.len() != *before {
                let _ = write_atomic(p, jsonl(es).as_bytes());
            }
        }
        let mut kept = 0;
        for (h, n) in &sizes {
            if live.contains(h) {
                kept += n;
            } else {
                let _ = std::fs::remove_file(self.blob_path(h));
            }
        }
        if let Ok(shards) = std::fs::read_dir(self.root.join("blobs")) {
            for shard in shards.flatten() {
                let Ok(rd) = std::fs::read_dir(shard.path()) else { continue };
                for f in rd.flatten() {
                    if f.file_name().to_string_lossy().starts_with(".tmp-") {
                        let _ = std::fs::remove_file(f.path());
                    }
                }
                let _ = std::fs::remove_dir(shard.path()); // only when empty
            }
        }
        kept
    }

    /// Prune on a thread of its own, at most once per [`PRUNE_EVERY`] per
    /// store in this process. Called after a recording.
    pub fn maybe_prune(&self) {
        static LAST: LazyLock<Mutex<HashMap<PathBuf, Instant>>> = LazyLock::new(Default::default);
        {
            let mut g = LAST.lock().unwrap_or_else(|e| e.into_inner());
            if g.get(&self.root).is_some_and(|t| t.elapsed() < PRUNE_EVERY) {
                return;
            }
            g.insert(self.root.clone(), Instant::now());
        }
        let me = self.clone();
        std::thread::spawn(move || {
            me.prune(now_ms());
        });
    }

    // --- agent attribution ------------------------------------------------------

    /// The agent working on `path` right now: one whose `cwd` holds the file
    /// and whose `out.ndjson` changed within [`AGENT_ACTIVE`] of `now`. The
    /// deepest `cwd` wins (a worktree agent over one on the whole repo).
    pub fn agent_at(&self, path: &Path, now: u64) -> Option<Attribution> {
        let dir = self.agents.as_ref()?;
        let mut best: Option<(usize, String, PathBuf)> = None;
        for d in std::fs::read_dir(dir).ok()?.flatten() {
            let out = d.path().join("out.ndjson");
            let Some(mtime) = std::fs::metadata(&out).ok().and_then(|m| m.modified().ok()) else { continue };
            let mtime = mtime.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
            if now.saturating_sub(mtime) > ms(AGENT_ACTIVE) {
                continue;
            }
            let Some(cwd) = meta_cwd(&d.path().join("meta.jsonl")) else { continue };
            let cwd = PathBuf::from(cwd);
            if cwd.as_os_str().is_empty() || !path.starts_with(&cwd) {
                continue;
            }
            let depth = cwd.components().count();
            if best.as_ref().is_none_or(|(b, _, _)| depth > *b) {
                best = Some((depth, d.file_name().to_string_lossy().into_owned(), out));
            }
        }
        let (_, id, out) = best?;
        let (turn, summary) = turn_of(&out);
        Some(Attribution { agent: id, turn, summary })
    }
}

fn jsonl(entries: &[Entry]) -> String {
    entries.iter().map(|e| serde_json::to_string(e).unwrap() + "\n").collect()
}

/// The `cwd` an agent's meta.jsonl patches settle on (last wins).
fn meta_cwd(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| v.get("cwd").and_then(Value::as_str).map(str::to_string))
        .next_back()
}

/// What an agent's stream has said so far about its turns, read from where
/// the last look stopped.
#[derive(Debug, Default, Clone)]
struct TurnScan {
    offset: u64,
    done: u32,
    mid: bool,
    /// The current turn's latest assistant text, else its prompt.
    current: Option<String>,
    /// The finished turn's closing words.
    last: Option<String>,
}

impl TurnScan {
    fn feed(&mut self, line: &str) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        match v.get("type").and_then(Value::as_str) {
            Some("user") => {
                // A tool result rides a "user" record too; only a prompt
                // (a string, or a text block) opens a turn.
                let content = &v["message"]["content"];
                let prompt = content.as_str().map(str::to_string).or_else(|| {
                    content.as_array()?.iter().find_map(|b| {
                        (b["type"] == "text").then(|| b["text"].as_str().map(str::to_string)).flatten()
                    })
                });
                if let Some(p) = prompt {
                    self.mid = true;
                    self.current = first_line(&p);
                }
            }
            Some("assistant") => {
                self.mid = true;
                if let Some(blocks) = v["message"]["content"].as_array() {
                    for b in blocks {
                        if b["type"] == "text" {
                            if let Some(t) = b["text"].as_str().and_then(first_line) {
                                self.current = Some(t);
                            }
                        }
                    }
                }
            }
            Some("result") => {
                self.done += 1;
                self.mid = false;
                self.last = self.current.take().or_else(|| v["result"].as_str().and_then(first_line));
            }
            _ => {}
        }
    }

    /// (turn number, summary) for a change made now: the turn in progress,
    /// else the one that just closed.
    fn now(&self) -> (u32, Option<String>) {
        if self.mid || self.done == 0 {
            (self.done + 1, self.current.clone())
        } else {
            (self.done, self.last.clone())
        }
    }
}

/// The first non-empty line of `s`, clipped to [`SUMMARY_MAX`] characters.
fn first_line(s: &str) -> Option<String> {
    let line = s.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.chars().count() <= SUMMARY_MAX {
        return Some(line.to_string());
    }
    Some(line.chars().take(SUMMARY_MAX - 1).collect::<String>() + "…")
}

/// The turn an agent's `out.ndjson` is on, scanning only what was appended
/// since the last look (a long transcript is read whole once).
fn turn_of(out: &Path) -> (u32, Option<String>) {
    static SCANS: LazyLock<Mutex<HashMap<PathBuf, TurnScan>>> = LazyLock::new(Default::default);
    let mut g = SCANS.lock().unwrap_or_else(|e| e.into_inner());
    let scan = g.entry(out.to_path_buf()).or_default();
    let Ok(mut f) = std::fs::File::open(out) else { return scan.now() };
    let len = f.metadata().map_or(0, |m| m.len());
    if len < scan.offset {
        *scan = TurnScan::default(); // truncated or replaced: start over
    }
    if f.seek(SeekFrom::Start(scan.offset)).is_ok() {
        let mut buf = Vec::new();
        let _ = f.read_to_end(&mut buf);
        // Only whole lines: the record being written stays for next time.
        if let Some(end) = buf.iter().rposition(|&b| b == b'\n') {
            for line in String::from_utf8_lossy(&buf[..end]).lines() {
                scan.feed(line);
            }
            scan.offset += end as u64 + 1;
        }
    }
    scan.now()
}

// --- the commands' halves --------------------------------------------------------

/// A save through `write`, with this host's history on either side of it:
/// what was on disk first (if no version holds it), then what was saved.
/// History never fails or changes the save; its failures are logged.
pub fn around_save<T>(path: &Path, contents: &str, write: impl FnOnce() -> Result<T, CoreError>) -> Result<T, CoreError> {
    let Some(h) = History::from_env() else { return write() };
    if let Err(e) = h.before_save(path, now_ms()) {
        eprintln!("history: before saving {}: {e}", path.display());
    }
    let out = write()?;
    match h.after_save(path, contents, now_ms()) {
        Ok(Some(_)) => h.maybe_prune(),
        Ok(None) => {}
        Err(e) => eprintln!("history: after saving {}: {e}", path.display()),
    }
    Ok(out)
}

/// `history_list`: `path`'s versions on this host.
pub fn list_cmd(path: &str) -> Value {
    match History::from_env() {
        Some(h) => h.list_reply(path),
        None => json!({ "entries": [], "bytes": 0, "cap": SIZE_CAP, "days": RETENTION.as_secs() / 86_400, "dir": null }),
    }
}

/// `history_read`: one version's text.
pub fn read_cmd(hash: &str) -> Result<String, CoreError> {
    History::from_env().ok_or_else(|| CoreError::Io("local history is off".into()))?.read(hash)
}

/// `history_record`: a restore the timeline is about to save, recorded
/// first so the save that follows dedups against it and the timeline names
/// it a restore. Answers the entry, or null when nothing changed.
pub fn restore_cmd(path: &str, contents: &str, from: Option<u64>) -> Result<Value, CoreError> {
    let h = History::from_env().ok_or_else(|| CoreError::Io("local history is off".into()))?;
    let e = h.record(path, contents, Origin::Restore, None, from, now_ms())?;
    Ok(json!(e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hut-history-{}-{name}-{}", std::process::id(), now_ms()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(d).unwrap()
    }

    fn store(base: &Path) -> History {
        History::at(base.join("hist"), Some(base.join("agents")))
    }

    const MIN: u64 = 60_000;

    #[test]
    fn records_dedups_and_reads_back() {
        let base = temp("dedup");
        let h = store(&base);
        let p = "/w/a.txt";
        let e = h.record(p, "one\n", Origin::External, None, None, 1_000).unwrap().unwrap();
        assert_eq!(h.read(&e.hash).unwrap(), "one\n");
        assert!(h.record(p, "one\n", Origin::Saved, None, None, 2_000).unwrap().is_none());
        let e2 = h.record(p, "one\ntwo\n", Origin::External, None, None, 3_000).unwrap().unwrap();
        assert_eq!((e2.added, e2.deleted), (1, 0));
        let listed = h.list(p);
        assert_eq!(listed.iter().map(|e| e.ts).collect::<Vec<_>>(), vec![3_000, 1_000]);
        assert!(h.read("../../etc/passwd").is_err());
        assert!(h.list("/w/other.txt").is_empty());
    }

    #[test]
    fn a_run_of_saves_collapses_into_one_entry() {
        let base = temp("run");
        let h = store(&base);
        let p = "/w/a.txt";
        h.record(p, "a\n", Origin::External, None, None, 0).unwrap();
        h.record(p, "a\nb\n", Origin::Saved, None, None, MIN).unwrap();
        h.record(p, "a\nb\nc\n", Origin::Saved, None, None, 2 * MIN).unwrap();
        let es = h.entries(p);
        assert_eq!(es.len(), 2);
        assert_eq!(es[1].run, Some(MIN));
        assert_eq!(es[1].ts, 2 * MIN);
        // Stat against the version before the run, not the replaced save.
        assert_eq!((es[1].added, es[1].deleted), (2, 0));
        // Past SAVE_RUN from the run's first save: a new checkpoint.
        h.record(p, "a\n", Origin::Saved, None, None, MIN + ms(SAVE_RUN) + 1).unwrap();
        assert_eq!(h.entries(p).len(), 3);
        // Something else in between breaks the run.
        h.record(p, "x\n", Origin::External, None, None, 20 * MIN).unwrap();
        h.record(p, "y\n", Origin::Saved, None, None, 21 * MIN).unwrap();
        assert_eq!(h.entries(p).len(), 5);
    }

    #[test]
    fn line_stat_counts_multisets() {
        assert_eq!(line_stat("a\nb\nc\n", "a\nc\nd\ne\n"), (2, 1));
        assert_eq!(line_stat("", "x\n"), (1, 0));
        assert_eq!(line_stat("x\nx\n", "x\n"), (0, 1));
    }

    #[test]
    fn scope_skips_big_binary_ignored_and_the_store() {
        let base = temp("scope");
        let h = store(&base);
        let w = base.join("w");
        std::fs::create_dir_all(w.join(".git")).unwrap();
        std::fs::create_dir_all(w.join("node_modules")).unwrap();
        std::fs::write(w.join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(w.join("ok.txt"), "fine\n").unwrap();
        std::fs::write(w.join("x.log"), "ignored\n").unwrap();
        std::fs::write(w.join("bin.dat"), b"a\0b").unwrap();
        std::fs::write(w.join("node_modules/m.js"), "x").unwrap();
        std::fs::write(w.join("big.txt"), "a".repeat(MAX_FILE as usize + 1)).unwrap();
        assert_eq!(h.eligible_text(&w.join("ok.txt")).as_deref(), Some("fine\n"));
        for n in ["x.log", "bin.dat", "node_modules/m.js", "big.txt", "missing.txt"] {
            assert!(h.eligible_text(&w.join(n)).is_none(), "{n}");
        }
        std::fs::create_dir_all(base.join("hist")).unwrap();
        std::fs::write(base.join("hist/note.txt"), "x").unwrap();
        assert!(h.eligible_text(&base.join("hist/note.txt")).is_none());
    }

    #[test]
    fn a_save_keeps_the_unseen_disk_version_first() {
        let base = temp("save");
        let h = store(&base);
        let f = base.join("a.txt");
        std::fs::write(&f, "disk\n").unwrap();
        h.before_save(&f, 1_000).unwrap().expect("unseen disk version kept");
        std::fs::write(&f, "mine\n").unwrap();
        h.after_save(&f, "mine\n", 2_000).unwrap().expect("save recorded");
        // Seen already: nothing new.
        assert!(h.before_save(&f, 3_000).unwrap().is_none());
        let es = h.list(&f.to_string_lossy());
        assert_eq!(es.iter().map(|e| e.origin).collect::<Vec<_>>(), vec![Origin::Saved, Origin::External]);
        // A restore recorded ahead of its save dedups the save.
        h.record(&f.to_string_lossy(), "disk\n", Origin::Restore, None, Some(1_000), 4_000).unwrap();
        assert!(h.before_save(&f, 4_500).unwrap().is_none());
        std::fs::write(&f, "disk\n").unwrap();
        assert!(h.after_save(&f, "disk\n", 5_000).unwrap().is_none());
        assert_eq!(h.list(&f.to_string_lossy())[0].from, Some(1_000));
    }

    #[test]
    fn external_changes_are_credited_to_the_working_agent_and_its_turn() {
        let base = temp("agent");
        let h = store(&base);
        let w = base.join("repo");
        std::fs::create_dir_all(&w).unwrap();
        let ag = base.join("agents/ag_test1");
        std::fs::create_dir_all(&ag).unwrap();
        std::fs::write(ag.join("meta.jsonl"), format!("{}\n", json!({ "cwd": w }))).unwrap();
        let lines = [
            json!({ "type": "user", "message": { "content": "fix the resize bug" } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Reproduce the bug first." }] } }),
            json!({ "type": "result", "result": "Reproduced." }),
            json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "now fix it" }] } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Inline the resize observer.\nDetails…" }, { "type": "tool_use", "name": "Edit" }] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "ok" }] } }),
        ];
        let out: String = lines.iter().map(|l| l.to_string() + "\n").collect();
        std::fs::write(ag.join("out.ndjson"), out).unwrap();
        let f = w.join("layout.js");
        std::fs::write(&f, "fit()\n").unwrap();
        let e = h.capture(&f, now_ms()).unwrap().unwrap();
        assert_eq!(e.origin, Origin::Agent);
        assert_eq!(e.agent.as_deref(), Some("ag_test1"));
        assert_eq!(e.turn, Some(2));
        assert_eq!(e.summary.as_deref(), Some("Inline the resize observer."));
        // The turn closes: a change right after is still that turn's.
        let mut o = std::fs::OpenOptions::new().append(true).open(ag.join("out.ndjson")).unwrap();
        writeln!(o, "{}", json!({ "type": "result", "result": "Done." })).unwrap();
        std::fs::write(&f, "fit2()\n").unwrap();
        let e = h.capture(&f, now_ms()).unwrap().unwrap();
        assert_eq!((e.turn, e.summary.as_deref()), (Some(2), Some("Inline the resize observer.")));
        // Long quiet: nobody is credited.
        std::fs::write(&f, "fit3()\n").unwrap();
        let e = h.capture(&f, now_ms() + ms(AGENT_ACTIVE) + 5_000).unwrap().unwrap();
        assert_eq!((e.origin, e.agent), (Origin::External, None));
        // A file outside the agent's cwd is never its.
        let other = base.join("elsewhere.txt");
        std::fs::write(&other, "x\n").unwrap();
        assert_eq!(h.capture(&other, now_ms()).unwrap().unwrap().origin, Origin::External);
    }

    #[test]
    fn prune_drops_old_versions_and_unnamed_blobs() {
        let base = temp("prune");
        let h = store(&base);
        let now = 100 * 24 * 60 * MIN;
        let old = now - ms(RETENTION) - 1;
        h.record("/w/a", "ancient\n", Origin::External, None, None, old).unwrap();
        h.record("/w/a", "recent\n", Origin::External, None, None, now - MIN).unwrap();
        h.record("/w/b", "gone\n", Origin::External, None, None, old).unwrap();
        let kept = h.prune(now);
        assert_eq!(kept, "recent\n".len() as u64);
        assert_eq!(h.entries("/w/a").len(), 1);
        assert!(h.entries("/w/b").is_empty());
        assert!(h.read(&hex_sha(b"ancient\n")).is_err());
        assert_eq!(h.blob_sizes().len(), 1);
    }

    #[test]
    fn over_the_cap_the_oldest_go_but_each_files_newest_stays() {
        let base = temp("cap");
        let h = store(&base);
        let now = 10 * MIN;
        h.record("/w/a", &"1".repeat(100), Origin::External, None, None, MIN).unwrap();
        h.record("/w/b", &"2".repeat(100), Origin::External, None, None, 2 * MIN).unwrap();
        h.record("/w/a", &"3".repeat(100), Origin::External, None, None, 3 * MIN).unwrap();
        h.record("/w/b", &"4".repeat(100), Origin::External, None, None, 4 * MIN).unwrap();
        assert_eq!(h.prune_to(now, 250), 200);
        assert_eq!(h.entries("/w/a").iter().map(|e| e.ts).collect::<Vec<_>>(), vec![3 * MIN]);
        assert_eq!(h.entries("/w/b").iter().map(|e| e.ts).collect::<Vec<_>>(), vec![4 * MIN]);
        // Under the cap with only newest entries left: nothing more goes.
        assert_eq!(h.prune_to(now, 10), 200);
    }

    #[test]
    fn first_line_clips() {
        assert_eq!(first_line("\n  hello \nworld").as_deref(), Some("hello"));
        let long = "x".repeat(200);
        assert_eq!(first_line(&long).unwrap().chars().count(), SUMMARY_MAX);
        assert_eq!(first_line("  \n "), None);
    }
}
