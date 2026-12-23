// git_watch: the git capability's two pushers, ported from
// src-tauri/src/worktrees.rs for conch-server (the app's own copies still run
// its local and SSH workspaces; until they move here a fix to one belongs in
// both).
//
// - The status service (`Statuses`): one poller thread per watched repo
//   root runs `status --porcelain=v2 --branch -z` (branch, upstream,
//   ahead/behind and every entry in one call) plus the numstat pass, folds
//   both into one snapshot, and emits `git://status` { root, snapshot } only
//   when the snapshot changed. A narrow watcher on the resolved git dir
//   (HEAD, index, refs) makes a terminal's commit or checkout show within
//   ~200 ms; a 5 s poll covers everything else, and `poke` (the frontend's
//   command-finished hook) asks for a tick now.
// - The worktree watcher (`Worktrees`): per anchor, non-recursive watches on
//   `<repo>/.worktrees` and `<repo>/.claude/worktrees` (or the nearest parent
//   that exists, re-armed deeper once the directory appears) that emits `worktree://changed`
//   { anchorId, repoPath, worktrees } with a fresh scan whenever it changes.
//
// Both emit to an `EventSink` under the app's event names, so conch-server
// relays them to the client verbatim. A registration lives as long as the
// owner keeps it; nothing here is per connection. A repo's status watch is
// held by a set of subscribers (the app's per-client registry): one
// subscriber's unwatch never stops another's pushes, and the poller stops
// when the last one lets go.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::Watcher;
use serde_json::{json, Value};

use crate::git::{operation, run, status_letter};
use crate::repo::{diff_stat_with, scan_worktrees, worktree_event_matters, worktree_watch_paths};
use crate::sync::LockExt;
use crate::{vcs, EventSink};

/// Fallback poll interval: the git-dir watcher usually ticks sooner.
const POLL_INTERVAL: Duration = Duration::from_secs(5);

/// Settle time between a git-dir event (or a poke) and the tick it
/// triggers, so a burst (a checkout touching hundreds of refs) costs one
/// snapshot.
const DEBOUNCE: Duration = Duration::from_millis(200);

// --- the status service ------------------------------------------------------------

/// What a repo's poller is told.
enum Tick {
    /// Take a (debounced) snapshot now.
    Poke,
    Stop,
}

/// One watched repo: its subscribers, its poller's mailbox, and the git-dir
/// watcher feeding it (dropping it stops the watch).
struct RepoWatch {
    clients: HashSet<String>,
    tx: Sender<Tick>,
    /// The poller's latest snapshot, re-sent to a second subscriber.
    last: Arc<Mutex<Option<Value>>>,
    _watcher: Option<notify::RecommendedWatcher>,
}

/// Every watched repo root, emitting `git://status` to one sink.
pub struct Statuses {
    sink: Arc<dyn EventSink>,
    repos: Mutex<HashMap<String, RepoWatch>>,
}

impl Statuses {
    pub fn new(sink: Arc<dyn EventSink>) -> Statuses {
        Statuses { sink, repos: Mutex::new(HashMap::new()) }
    }

    /// Watch `root` for `client`: an immediate first `git://status`, then
    /// one per change. Watching a root already watched (by this subscriber
    /// or another) re-sends its latest snapshot, so "watch means an
    /// immediate first event" holds for every caller.
    pub fn watch(&self, client: &str, root: &str) {
        self.watch_in(client, root, None)
    }

    /// [`Statuses::watch`], first setting this host's `vcsBackend` mode
    /// when the client sent one. A mode that changed re-snapshots every
    /// watched repo, so a jj workspace turns back into a git one (or the
    /// reverse) without waiting for the poll.
    pub fn watch_in(&self, client: &str, root: &str, mode: Option<vcs::Mode>) {
        if mode.is_some_and(vcs::set_mode) {
            for w in self.repos.lock_unpoisoned().values() {
                let _ = w.tx.send(Tick::Poke);
            }
        }
        let mut repos = self.repos.lock_unpoisoned();
        if let Some(w) = repos.get_mut(root) {
            w.clients.insert(client.to_string());
            match w.last.lock_unpoisoned().clone() {
                Some(snap) => self.sink.emit("git://status", json!({ "root": root, "snapshot": snap })),
                // The poller hasn't finished its first tick; it will emit.
                None => drop(w.tx.send(Tick::Poke)),
            }
            return;
        }
        let (tx, rx) = mpsc::channel();
        let last = Arc::new(Mutex::new(None));
        let watcher = arm_git_dir_watch(Path::new(root), tx.clone());
        let clients = HashSet::from([client.to_string()]);
        repos.insert(root.to_string(), RepoWatch { clients, tx, last: last.clone(), _watcher: watcher });
        let (sink, root) = (self.sink.clone(), root.to_string());
        std::thread::spawn(move || poll(&root, &rx, &last, sink.as_ref()));
    }

    /// `client` stops watching `root`; the poller stops once no subscriber
    /// is left. A root or subscriber not watching is a no-op.
    pub fn unwatch(&self, client: &str, root: &str) {
        let stopped = {
            let mut repos = self.repos.lock_unpoisoned();
            match repos.get_mut(root) {
                Some(w) => {
                    w.clients.remove(client);
                    if w.clients.is_empty() { repos.remove(root) } else { None }
                }
                None => None,
            }
        };
        if let Some(w) = stopped {
            let _ = w.tx.send(Tick::Stop);
            // The git-dir watcher drops here, outside the lock: stopping a
            // backend can wait on its event thread.
        }
    }

    /// Ask a watched repo for a tick now; an unwatched root is a no-op.
    pub fn poke(&self, root: &str) {
        if let Some(w) = self.repos.lock_unpoisoned().get(root) {
            let _ = w.tx.send(Tick::Poke);
        }
    }
}

impl Drop for Statuses {
    fn drop(&mut self) {
        for (_, w) in self.repos.lock_unpoisoned().drain() {
            let _ = w.tx.send(Tick::Stop);
        }
    }
}

/// A repo's poller: snapshot, emit if it changed, wait for the poll
/// interval or a poke, until stopped. One thread per repo, so ticks never
/// overlap.
fn poll(root: &str, rx: &mpsc::Receiver<Tick>, last: &Mutex<Option<Value>>, sink: &dyn EventSink) {
    let mut fingerprint = String::new();
    loop {
        let snap = snapshot(Path::new(root));
        // A stop that arrived mid-tick wins over the tick's emit.
        match rx.try_recv() {
            Ok(Tick::Stop) | Err(TryRecvError::Disconnected) => return,
            Ok(Tick::Poke) | Err(TryRecvError::Empty) => {}
        }
        *last.lock_unpoisoned() = Some(snap.clone());
        let fp = snap.to_string();
        if fp != fingerprint {
            fingerprint = fp;
            sink.emit("git://status", json!({ "root": root, "snapshot": snap }));
        }
        match rx.recv_timeout(POLL_INTERVAL) {
            Ok(Tick::Stop) | Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
            Ok(Tick::Poke) => {
                // Let the burst settle, then drain the mailbox so N events
                // cost one snapshot.
                std::thread::sleep(DEBOUNCE);
                loop {
                    match rx.try_recv() {
                        Ok(Tick::Poke) => {}
                        Ok(Tick::Stop) | Err(TryRecvError::Disconnected) => return,
                        Err(TryRecvError::Empty) => break,
                    }
                }
            }
        }
    }
}

/// A narrow watch on the resolved git dir: the dir itself non-recursively
/// (HEAD, index, MERGE_HEAD, packed-refs, rebase dirs appearing) and refs/
/// recursively. `*.lock` churn is dropped: it must not feed a tick loop.
/// The git dir comes from `rev-parse --absolute-git-dir` because a
/// worktree's `.git` is a pointer file. None outside a repo: the poll alone
/// then reports the error. A jj workspace's `.jj/repo/op_heads/heads` is
/// watched too, whatever the `vcsBackend` mode: every jj operation, from a
/// terminal or an agent, replaces a file there.
fn arm_git_dir_watch(root: &Path, tx: Sender<Tick>) -> Option<notify::RecommendedWatcher> {
    let out = run(root, &["rev-parse", "--absolute-git-dir"]).ok().filter(|o| o.success)?;
    let git_dir = PathBuf::from(out.stdout.trim());
    let tx = Mutex::new(tx);
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if !ev.paths.is_empty() && ev.paths.iter().all(|p| p.extension().is_some_and(|e| e == "lock")) {
            return;
        }
        let _ = tx.lock_unpoisoned().send(Tick::Poke);
    })
    .ok()?;
    watcher.watch(&git_dir, notify::RecursiveMode::NonRecursive).ok()?;
    // refs/ may be fully packed away; packed-refs rewrites are still seen.
    let _ = watcher.watch(&git_dir.join("refs"), notify::RecursiveMode::Recursive);
    if let Some(heads) = vcs::workspace_root(root).and_then(|r| vcs::op_heads_dir(&r)) {
        let _ = watcher.watch(&heads, notify::RecursiveMode::NonRecursive);
    }
    Some(watcher)
}

/// Everything `status --porcelain=v2 --branch -z` yields in one call.
#[derive(Default, Debug, PartialEq)]
struct StatusV2 {
    branch: Option<String>,
    detached: bool,
    upstream: Option<String>,
    ahead: Option<i64>,
    behind: Option<i64>,
    entries: Vec<Value>,
}

/// One snapshot entry: the combined `status` letter, split `index`/`work`
/// letters, conflicts as "C" on the working side only, so the stage button
/// doesn't invite a half-merge.
fn entry(xy: &str, path: &str, orig: Option<&str>, unmerged: bool, untracked: bool) -> Value {
    let status = if unmerged {
        "C"
    } else if untracked {
        "U"
    } else if xy.contains('D') {
        "D"
    } else if xy.contains('R') {
        "R"
    } else if xy.contains('A') {
        "A"
    } else {
        "M"
    };
    let (index, work) = if unmerged {
        ("", "C")
    } else if untracked {
        ("", "U")
    } else {
        let b = xy.as_bytes();
        (status_letter(b[0]), status_letter(b[1]))
    };
    json!({ "path": path, "status": status, "index": index, "work": work, "conflicted": unmerged, "orig": orig })
}

/// Parse `git status --porcelain=v2 --branch -z`. Records are
/// NUL-terminated with verbatim paths; a rename (`2`) record's original path
/// follows as one extra record. Headers: `# branch.head <name|(detached)>`,
/// `# branch.upstream <remote/branch>`, `# branch.ab +<ahead> -<behind>`.
/// Entries have fixed space-separated fields with the path last: `1`
/// ordinary (9 fields), `2` rename/copy (10), `u` unmerged (11), `?`
/// untracked.
fn parse_status_v2_z(stdout: &str) -> StatusV2 {
    let mut st = StatusV2::default();
    let mut records = stdout.split('\0');
    while let Some(rec) = records.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.head ") {
                if v == "(detached)" {
                    st.detached = true;
                } else {
                    st.branch = Some(v.to_string());
                }
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                st.upstream = Some(v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                for part in v.split(' ') {
                    if let Some(a) = part.strip_prefix('+') {
                        st.ahead = a.parse().ok();
                    } else if let Some(b) = part.strip_prefix('-') {
                        st.behind = b.parse().ok();
                    }
                }
            }
            continue;
        }
        match rec.as_bytes()[0] {
            b'1' => {
                let mut f = rec.splitn(9, ' ');
                let xy = f.nth(1).unwrap_or("..");
                let Some(path) = f.nth(6) else { continue };
                st.entries.push(entry(xy, path, None, false, false));
            }
            b'2' => {
                let mut f = rec.splitn(10, ' ');
                let xy = f.nth(1).unwrap_or("..");
                let Some(path) = f.nth(7) else { continue };
                let orig = records.next().filter(|o| !o.is_empty());
                st.entries.push(entry(xy, path, orig, false, false));
            }
            b'u' => {
                let mut f = rec.splitn(11, ' ');
                let xy = f.nth(1).unwrap_or("UU");
                let Some(path) = f.nth(8) else { continue };
                st.entries.push(entry(xy, path, None, true, false));
            }
            b'?' => {
                let Some(path) = rec.get(2..).filter(|p| !p.is_empty()) else { continue };
                st.entries.push(entry("??", path, None, false, true));
            }
            _ => {}
        }
    }
    st
}

/// One full snapshot: status v2, the in-progress operation, and the line
/// stats. A status failure carries `error` with empty entries and stats: a
/// broken repo must not read as clean. `vcs` is "jj" in a jj workspace
/// (`vcs::detect`), where a detached HEAD's `branch` is `@-`'s bookmarks or
/// short change id (`vcs::head_label`, which reads without a snapshot).
pub fn snapshot(root: &Path) -> Value {
    let (mut v2, error) = match run(root, &["status", "--porcelain=v2", "--branch", "-z"]) {
        Ok(o) if o.success => (parse_status_v2_z(&o.stdout), None),
        Ok(o) => (StatusV2::default(), Some(o.stderr.trim().to_string())),
        Err(e) => (StatusV2::default(), Some(e.to_string())),
    };
    let backend = vcs::detect(root);
    if backend == vcs::Backend::Jj && v2.detached && v2.branch.is_none() {
        v2.branch = vcs::workspace_root(root).and_then(|r| vcs::head_label(&r));
    }
    let (op, stats) = if error.is_none() {
        // The status pass already listed every untracked path.
        let untracked: Vec<String> = v2
            .entries
            .iter()
            .filter(|e| e["status"] == "U")
            .filter_map(|e| e["path"].as_str().map(String::from))
            .collect();
        (operation(root), json!(diff_stat_with(root, &untracked)))
    } else {
        let empty = json!({
            "files": [], "added": 0, "deleted": 0, "files_changed": 0,
            "untracked_capped": false, "untracked_total": 0,
        });
        (None, empty)
    };
    json!({
        "branch": v2.branch,
        "detached": v2.detached,
        "upstream": v2.upstream,
        "ahead": v2.ahead,
        "behind": v2.behind,
        "dirty": !v2.entries.is_empty(),
        "op": op,
        "error": error,
        "entries": v2.entries,
        "stats": stats,
        "vcs": backend.name(),
    })
}

// --- Claude's worktrees -------------------------------------------------------------

/// A worktree scan's delivery: the `worktree://changed` emit, deduplicated.
type ScanSink = Arc<dyn Fn(Vec<Value>) + Send + Sync>;

/// anchor id → its live watcher. Shared, so a fallback watcher's callback
/// can re-arm (replace itself) when the directory it wants appears.
type WatcherMap = Arc<Mutex<HashMap<String, notify::RecommendedWatcher>>>;

/// Every anchor's worktree watcher, emitting `worktree://changed`.
pub struct Worktrees {
    sink: Arc<dyn EventSink>,
    watchers: WatcherMap,
}

impl Worktrees {
    pub fn new(sink: Arc<dyn EventSink>) -> Worktrees {
        Worktrees { sink, watchers: WatcherMap::default() }
    }

    /// Follow `repo`'s worktree dirs (`repo::WORKTREE_DIRS`) for `anchor`, replacing that
    /// anchor's previous watch; a scan is emitted at once. A repo directory
    /// that doesn't exist has nothing to follow.
    pub fn watch(&self, anchor: &str, repo: &str) -> Result<(), crate::CoreError> {
        let (sink, id, path) = (self.sink.clone(), anchor.to_string(), repo.to_string());
        let scans: ScanSink = Arc::new(move |worktrees: Vec<Value>| {
            sink.emit("worktree://changed", json!({ "anchorId": id, "repoPath": path, "worktrees": worktrees }));
        });
        arm(self.watchers.clone(), anchor.to_string(), repo.to_string(), deduped(scans), false)
    }

    /// Stop following `anchor`; an unknown anchor is a no-op.
    pub fn unwatch(&self, anchor: &str) {
        let removed = self.watchers.lock_unpoisoned().remove(anchor);
        drop(removed);
    }
}

/// `sink`, delivering identical consecutive scans once: a fallback watch
/// sees unrelated churn, which must not re-send an unchanged list.
fn deduped(sink: ScanSink) -> ScanSink {
    let last: Mutex<Option<Vec<Value>>> = Mutex::new(None);
    Arc::new(move |wts: Vec<Value>| {
        {
            let mut g = last.lock_unpoisoned();
            if g.as_ref() == Some(&wts) {
                return;
            }
            *g = Some(wts.clone());
        }
        sink(wts);
    })
}

/// The worktrees under `<repo>`'s worktree dirs, as the app emits them:
/// `{ name, path }`.
fn scan(repo: &str) -> Vec<Value> {
    scan_worktrees(Path::new(repo)).into_iter().map(|w| json!({ "name": w.name, "path": w.path })).collect()
}

/// Register (or re-register) one anchor's watcher. The watches are
/// non-recursive (a recursive one would walk whole checkouts), so a watch on
/// a fallback parent re-arms itself deeper once the directory it waits for
/// exists (`repo::worktree_watch_paths`). A scan follows every (re-)arm, catching anything created before
/// the new watch went live.
fn arm(watchers: WatcherMap, anchor: String, repo: String, sink: ScanSink, rearm: bool) -> Result<(), crate::CoreError> {
    let watch_paths = worktree_watch_paths(Path::new(&repo));
    if watch_paths.is_empty() {
        return Ok(());
    }
    let armed = watch_paths.clone();
    let (cb_watchers, cb_anchor, cb_repo, cb_sink) = (watchers.clone(), anchor.clone(), repo.clone(), sink.clone());
    // FSEvents reports resolved paths (/private/var/…, a symlinked checkout's
    // target), inotify the path as watched: match events against both.
    let real_repo = std::fs::canonicalize(&repo).unwrap_or_else(|_| repo.clone().into());
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        // inotify reports opens: the scan's own open of a watched dir would
        // trigger the next scan, forever. Reads never change the list.
        if ev.kind.is_access() {
            return;
        }
        // A fallback watch sees every child's churn; only the dirs it waits
        // for matter. Pathless events pass: better a spurious scan than a
        // missed re-arm.
        let matters = |p: &std::path::PathBuf| {
            worktree_event_matters(Path::new(&cb_repo), p) || worktree_event_matters(&real_repo, p)
        };
        if !ev.paths.is_empty() && !ev.paths.iter().any(matters) {
            return;
        }
        // Off-thread: re-arming drops this very watcher, and a backend must
        // not be torn down from its own callback.
        let want = worktree_watch_paths(Path::new(&cb_repo));
        if !want.is_empty() && want != armed {
            let (w, a, r, s) = (cb_watchers.clone(), cb_anchor.clone(), cb_repo.clone(), cb_sink.clone());
            std::thread::spawn(move || arm(w, a, r, s, true));
        }
        cb_sink(scan(&cb_repo));
    })
    .map_err(|e| crate::CoreError::Io(e.to_string()))?;
    for p in &watch_paths {
        watcher.watch(p, notify::RecursiveMode::NonRecursive).map_err(|e| crate::CoreError::Io(e.to_string()))?;
    }
    // A re-arm only lands while the anchor is still watched: an unwatch may
    // have raced it. The replaced watcher drops outside the lock.
    let replaced = {
        let mut g = watchers.lock_unpoisoned();
        if rearm && !g.contains_key(&anchor) {
            return Ok(());
        }
        g.insert(anchor, watcher)
    };
    drop(replaced);
    sink(scan(&repo));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcs::fixture::{colocated, jj_in, scratch};

    #[test]
    fn a_plain_repo_snapshots_as_git() {
        let d = scratch("watch-git");
        assert!(run(&d, &["init", "-q", "-b", "main"]).unwrap().success);
        let snap = snapshot(&d);
        assert_eq!(snap["vcs"], "git", "{snap}");
        assert_eq!(snap["branch"], "main", "{snap}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_jj_workspace_names_its_detached_head_by_bookmark_or_change() {
        let Some(d) = colocated("watch-jj") else { return };
        let snap = snapshot(&d);
        assert_eq!(snap["vcs"], "jj", "{snap}");
        assert_eq!(snap["detached"], true, "{snap}");
        let id = snap["branch"].as_str().unwrap_or_else(|| panic!("no change id: {snap}"));
        assert_eq!(id.len(), 8, "{snap}");
        jj_in(&d, &["bookmark", "create", "feat", "-r", "@-"]);
        assert_eq!(snapshot(&d)["branch"], "feat");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_jj_operation_wakes_the_git_dir_watch() {
        let Some(d) = colocated("watch-ops") else { return };
        let (tx, rx) = mpsc::channel();
        let _w = arm_git_dir_watch(&d, tx).expect("a watch");
        std::thread::sleep(Duration::from_millis(300));
        while rx.try_recv().is_ok() {}
        // What every jj operation does last: a new op head replaces the
        // old one. Written by hand, since a real operation in a colocated
        // repo also moves git refs, which the git-dir watch would see anyway.
        let heads = vcs::op_heads_dir(&d).expect("op heads");
        std::fs::write(heads.join("0123456789abcdef"), "").unwrap();
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(3)), Ok(Tick::Poke)),
            "no poke after a jj operation"
        );
        let _ = std::fs::remove_dir_all(&d);
    }
}
