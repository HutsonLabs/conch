// watch: file-system change events for the tree and the open editor files
// (plan, "Capabilities": `watch`), moved out of main.rs's TreeWatch so the
// local app and hut-server run one watcher.
//
// Two feeds, as in the app:
//
// - `fs://changed` { root, dirs }: a client's tree root, watched
//   recursively. `dirs` are the parent directories of the changed paths,
//   sorted and deduplicated, so the sidebar re-lists only those. Anything
//   under an `fs::EXCLUDED` name (.git, node_modules, .DS_Store) is dropped
//   before it reaches a payload, exactly as the listings drop it. Gitignored
//   paths are still reported: the tree shows them, dimmed.
// - `fs://file-changed` { paths }: a client's open editor files, reported
//   by the path each was registered under (not its canonical form), with
//   their parent directories watched so an atomic replace (write a temp
//   file, rename it over) is seen.
//
// What is new here is coalescing: a burst of changes (a checkout, a build)
// becomes one payload per root per short window instead of one per
// file-system event, because over a remote link every payload is a frame.
//
// A tree watch can also feed the local history (`history`): with
// [`Watches::with_history`], the files a tree root's events name (created,
// written or renamed into place; never a read or a metadata change, which
// the capture's own reads would cause) are recorded on a coalesced feed and
// thread of their own, so a slow capture never holds up `fs://changed`.
//
// Registrations are per client and independent: one client's watch, unwatch
// or departure never touches another's. Clients on the same root share one
// recursive watcher, so a root two browsers show is walked and reported
// once, and it stops only when the last of them lets go.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notify::Watcher;
use serde_json::json;

use crate::history::{self, History};
use crate::{fs, CoreError, EventSink};

/// A window closes once the feed has been quiet this long…
const QUIET: Duration = Duration::from_millis(120);
/// …or this long after it opened, whichever comes first, so a change that
/// never stops (a build writing for a minute) still reports as it goes.
const MAX_WINDOW: Duration = Duration::from_millis(500);

/// The most files one window of a tree's changes records into the history:
/// a checkout of thousands of files is a git event, not an edit worth a
/// version each.
const CAPTURE_MAX: usize = 256;

/// Every client's tree and file watchers, emitting to one sink.
pub struct Watches {
    sink: Arc<dyn EventSink>,
    state: Mutex<State>,
    history: Option<Arc<History>>,
}

#[derive(Default)]
struct State {
    /// client → the root it watches.
    trees: HashMap<String, String>,
    /// root → its shared recursive watcher and how many clients hold it.
    roots: HashMap<String, (usize, TreeWatcher)>,
    /// client → the watcher over its open editor files.
    files: HashMap<String, FileWatcher>,
}

impl Watches {
    /// No watchers yet; everything registered later emits to `sink`.
    pub fn new(sink: Arc<dyn EventSink>) -> Watches {
        Watches { sink, state: Mutex::new(State::default()), history: None }
    }

    /// Record the files tree roots change into `history` (None: don't).
    /// Applies to roots watched from here on.
    pub fn with_history(mut self, history: Option<History>) -> Watches {
        self.history = history.map(Arc::new);
        self
    }

    /// Watch `root` recursively for `client`, replacing that client's
    /// previous tree root. A root that doesn't exist is `NotFound`.
    pub fn watch_tree(&self, client: &str, root: &str) -> Result<(), CoreError> {
        std::fs::metadata(root)?;
        let mut st = self.state.lock().unwrap();
        if st.trees.get(client).is_some_and(|r| r == root) {
            return Ok(());
        }
        let fresh = if st.roots.contains_key(root) {
            None
        } else {
            Some(TreeWatcher::start(root, self.sink.clone(), self.history.clone())?)
        };
        if let Some(w) = fresh {
            st.roots.insert(root.to_string(), (0, w));
        }
        st.roots.get_mut(root).unwrap().0 += 1;
        let previous = st.trees.insert(client.to_string(), root.to_string());
        let released = previous.and_then(|old| release_root(&mut st, &old));
        // A stopping watcher can wait on its event thread; that thread must
        // never need this lock to finish, so the drop happens outside it.
        drop(st);
        drop(released);
        Ok(())
    }

    /// Stop `client`'s tree watcher. Other clients' are untouched.
    pub fn unwatch_tree(&self, client: &str) {
        let released = {
            let mut st = self.state.lock().unwrap();
            let root = st.trees.remove(client);
            root.and_then(|r| release_root(&mut st, &r))
        };
        drop(released);
    }

    /// Watch `client`'s open editor files, replacing its previous set. An
    /// empty set drops the file watcher. Never touches the tree watcher.
    pub fn watch_files(&self, client: &str, paths: Vec<String>) -> Result<(), CoreError> {
        let fresh = if paths.is_empty() { None } else { Some(FileWatcher::start(paths, self.sink.clone())?) };
        let replaced = {
            let mut st = self.state.lock().unwrap();
            match fresh {
                Some(w) => st.files.insert(client.to_string(), w),
                None => st.files.remove(client),
            }
        };
        drop(replaced);
        Ok(())
    }

    /// `client` is gone: drop its tree and file watchers.
    pub fn release_client(&self, client: &str) {
        self.unwatch_tree(client);
        let removed = { self.state.lock().unwrap().files.remove(client) };
        drop(removed);
    }
}

/// One client let go of `root`: the watcher, when that was the last client,
/// for the caller to drop outside the lock.
fn release_root(st: &mut State, root: &str) -> Option<TreeWatcher> {
    let slot = st.roots.get_mut(root)?;
    slot.0 -= 1;
    if slot.0 > 0 {
        return None;
    }
    st.roots.remove(root).map(|(_, w)| w)
}

// --- coalescing -----------------------------------------------------------------

/// Collects the strings a feed reports and hands them to `flush` a window at
/// a time, from a thread of its own. Closing it (the owning watcher's drop)
/// discards whatever is pending: a feed nobody watches any more says nothing.
struct Coalescer {
    shared: Arc<(Mutex<Pending>, Condvar)>,
}

#[derive(Default)]
struct Pending {
    items: BTreeSet<String>,
    /// When the current window opened (its first item arrived).
    opened: Option<Instant>,
    /// When the latest item arrived.
    last: Option<Instant>,
    closed: bool,
}

impl Coalescer {
    fn start(flush: impl Fn(Vec<String>) + Send + 'static) -> Coalescer {
        let shared = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
        let theirs = shared.clone();
        std::thread::spawn(move || {
            let (lock, cv) = &*theirs;
            let mut p = lock.lock().unwrap();
            loop {
                if p.closed {
                    return;
                }
                let (Some(opened), Some(last)) = (p.opened, p.last) else {
                    p = cv.wait(p).unwrap();
                    continue;
                };
                let due = (last + QUIET).min(opened + MAX_WINDOW);
                let now = Instant::now();
                if now < due {
                    p = cv.wait_timeout(p, due - now).unwrap().0;
                    continue;
                }
                let items: Vec<String> = std::mem::take(&mut p.items).into_iter().collect();
                p.opened = None;
                p.last = None;
                drop(p);
                flush(items);
                p = lock.lock().unwrap();
            }
        });
        Coalescer { shared }
    }

    fn add(&self, items: Vec<String>) {
        if items.is_empty() {
            return;
        }
        let (lock, cv) = &*self.shared;
        let mut p = lock.lock().unwrap();
        if p.closed {
            return;
        }
        p.items.extend(items);
        let now = Instant::now();
        p.opened.get_or_insert(now);
        p.last = Some(now);
        cv.notify_all();
    }

    /// Stop the thread and discard anything pending.
    fn close(&self) {
        let (lock, cv) = &*self.shared;
        lock.lock().unwrap().closed = true;
        cv.notify_all();
    }
}

// --- the tree -------------------------------------------------------------------

/// A root's recursive watcher. Dropping it closes the feed first, so
/// nothing the stopping backend still delivers reaches a payload.
struct TreeWatcher {
    _watcher: notify::RecommendedWatcher,
    coalescer: Arc<Coalescer>,
    /// The history feed, when the watch records one.
    capture: Option<Arc<Coalescer>>,
}

impl Drop for TreeWatcher {
    fn drop(&mut self) {
        self.coalescer.close();
        if let Some(c) = &self.capture {
            c.close();
        }
    }
}

/// Whether an event says a file's contents may have changed: what the
/// history records. Reads and metadata changes never qualify, so the
/// capture's own reads can't feed it back.
fn changes_contents(kind: &notify::EventKind) -> bool {
    use notify::event::{AccessKind, AccessMode, ModifyKind};
    use notify::EventKind;
    match kind {
        EventKind::Create(_) | EventKind::Any => true,
        EventKind::Modify(m) => !matches!(m, ModifyKind::Metadata(_)),
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => true,
        _ => false,
    }
}

impl TreeWatcher {
    fn start(root: &str, sink: Arc<dyn EventSink>, history: Option<Arc<History>>) -> Result<TreeWatcher, CoreError> {
        let payload_root = root.to_string();
        let coalescer = Arc::new(Coalescer::start(move |dirs| {
            sink.emit("fs://changed", json!({ "root": payload_root, "dirs": dirs }));
        }));
        let capture = history.map(|h| {
            Arc::new(Coalescer::start(move |files| {
                let mut recorded = false;
                for f in files.iter().take(CAPTURE_MAX) {
                    match h.capture(Path::new(f), history::now_ms()) {
                        Ok(e) => recorded |= e.is_some(),
                        Err(e) => eprintln!("history: {f}: {e}"),
                    }
                }
                if recorded {
                    h.maybe_prune();
                }
            }))
        });
        let capture_feed = capture.clone();
        // Backends report canonical paths (FSEvents resolves /var to
        // /private/var); payloads speak the root as it was registered.
        let spelled = PathBuf::from(root);
        let canon = std::fs::canonicalize(root).unwrap_or_else(|_| spelled.clone());
        let feed = coalescer.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            // notify has no exclusion API at registration, so excluded
            // subtrees are filtered here, on arrival, against the names the
            // listings drop.
            let rels = ev.paths.iter().filter_map(|p| {
                let rel = p.strip_prefix(&canon).or_else(|_| p.strip_prefix(&spelled)).ok()?;
                // The root itself (its own metadata) has no parent inside
                // the tree worth re-listing.
                if rel.as_os_str().is_empty()
                    || rel.components().any(|c| c.as_os_str().to_str().is_some_and(fs::excluded)) {
                    return None;
                }
                Some(spelled.join(rel))
            });
            let paths: Vec<PathBuf> = rels.collect();
            if let Some(cf) = &capture_feed {
                if changes_contents(&ev.kind) {
                    cf.add(paths.iter().map(|p| p.to_string_lossy().into_owned()).collect());
                }
            }
            let dirs = paths.iter().filter_map(|p| p.parent().map(|d| d.to_string_lossy().into_owned()));
            feed.add(dirs.collect::<Vec<_>>());
        })
        .map_err(notify_err)?;
        watcher.watch(Path::new(root), notify::RecursiveMode::Recursive).map_err(notify_err)?;
        Ok(TreeWatcher { _watcher: watcher, coalescer, capture })
    }
}

// --- open files -----------------------------------------------------------------

/// One client's open-file watcher; closes its feed on drop, as
/// [`TreeWatcher`] does.
struct FileWatcher {
    _watcher: notify::RecommendedWatcher,
    coalescer: Arc<Coalescer>,
}

impl Drop for FileWatcher {
    fn drop(&mut self) {
        self.coalescer.close();
    }
}

impl FileWatcher {
    fn start(paths: Vec<String>, sink: Arc<dyn EventSink>) -> Result<FileWatcher, CoreError> {
        // Matched on both the canonical form (what the backend reports) and
        // the raw one (backends that don't resolve, files canonicalize can't
        // reach), reported as registered: that is the string the
        // frontend's tabs hold.
        let mut files: HashMap<PathBuf, String> = HashMap::new();
        for p in &paths {
            files.insert(PathBuf::from(p), p.clone());
            if let Ok(canon) = std::fs::canonicalize(p) {
                files.insert(canon, p.clone());
            }
        }
        let dirs: HashSet<PathBuf> =
            files.keys().filter_map(|p| p.parent().map(Path::to_path_buf)).collect();
        let coalescer = Arc::new(Coalescer::start(move |paths| {
            sink.emit("fs://file-changed", json!({ "paths": paths }));
        }));
        let feed = coalescer.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            feed.add(ev.paths.iter().filter_map(|p| files.get(p).cloned()).collect::<Vec<_>>());
        })
        .map_err(notify_err)?;
        for d in &dirs {
            // Best effort per directory: one vanished parent must not sink
            // the registrations of every other open file.
            let _ = watcher.watch(d, notify::RecursiveMode::NonRecursive);
        }
        Ok(FileWatcher { _watcher: watcher, coalescer })
    }
}

fn notify_err(e: notify::Error) -> CoreError {
    match e.kind {
        notify::ErrorKind::PathNotFound => CoreError::NotFound(e.to_string()),
        notify::ErrorKind::Io(io) => io.into(),
        _ => CoreError::Io(e.to_string()),
    }
}
