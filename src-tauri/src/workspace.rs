// conch.workspace — one portable JSON file carrying configuration and
// folder setup, reloaded live whenever the file changes.
//
// Named `*.conch.workspace`; before the rename it was `*.term.hut.workspace`,
// and that name is read forever (`locate` below): a legacy document is
// copied to its new name on open and written there from then on. The old
// file is left where it was — it is the user's, and an older build on
// another machine may still be reading it — so nothing is ever deleted.
//
// The document is `{"version":1,"name":…,"rev":<u64>,"origin":…}` plus any
// number of opaque top-level sections (folders, layout, ssh, prefs, …).
// We deliberately know nothing about the sections: merging and persistence treat
// them as JSON blobs so the frontend can grow the schema without touching
// this file.
//
// Conflict rule (kept deliberately small and deterministic): last-writer-wins
// by whole-doc `rev`. An incoming doc with a higher rev overlays the top-level
// keys it carries; an equal rev from a different origin is broken by origin
// string ordering (higher wins), so two instances that raced to the same rev
// still converge on the same answer without a vector clock. Local mutations
// bump rev to max(local, highest rev ever seen)+1 and stamp our origin, so a
// write always outranks everything we've observed.
//
// The document lives in one file, loaded with `conch web --workspace` and
// watched there: an edit in a text editor, or a copy another machine wrote to
// shared storage, reloads it under the rule above. Nothing here listens or
// dials: the WebSocket that once took the document from other instances
// (`th web`'s sync listener) was removed on 2026-09-26 along with the device
// pairing that was its only dialer.

use hut_core::sync::LockExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};

/// The file a directory gets, and the suffix a named document is saved under.
const FILE_NAME: &str = "conch.workspace";
/// The same two before the rename: read, never written.
const LEGACY_FILE_NAME: &str = "term.hut.workspace";

/// Where a named workspace lives: `path`, the file read when it exists and
/// written always, and `legacy`, the pre-rename file read when `path` doesn't
/// exist yet.
///  - a directory: `conch.workspace` inside it (`term.hut.workspace` read);
///  - `x.term.hut.workspace` (or a bare `term.hut.workspace`): saved as its
///    sibling `x.conch.workspace`, the named file read;
///  - any other file name is used as named, with no legacy.
#[derive(Debug, PartialEq, Eq)]
struct Located {
    path: PathBuf,
    legacy: Option<PathBuf>,
}

fn locate(named: &Path) -> Located {
    if named.is_dir() {
        return Located { path: named.join(FILE_NAME), legacy: Some(named.join(LEGACY_FILE_NAME)) };
    }
    let name = named.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let stem = if name == LEGACY_FILE_NAME { Some("") } else { name.strip_suffix(&format!(".{LEGACY_FILE_NAME}")) };
    match stem {
        Some(stem) => {
            let new = if stem.is_empty() { FILE_NAME.to_string() } else { format!("{stem}.{FILE_NAME}") };
            Located { path: named.with_file_name(new), legacy: Some(named.to_path_buf()) }
        }
        None => Located { path: named.to_path_buf(), legacy: None },
    }
}

// --- state ------------------------------------------------------------------

/// Resolved-at-init configuration; None until `init` runs (plain GUI launch),
/// which is what makes every command safely refuse instead of guessing paths.
struct Cfg {
    /// Where the doc lives on disk.
    path: PathBuf,
    /// Our origin name for rev stamping.
    instance: String,
}

pub struct WorkspaceState {
    /// The live document (None until a workspace is loaded).
    pub inner: Mutex<Option<Value>>,
    cfg: Mutex<Option<Cfg>>,
    /// Highest rev observed anywhere (including docs we rejected), so a local
    /// bump always lands above everything we've seen.
    seen_rev: AtomicU64,
    /// Keeps the file watcher alive (dropping it stops watching).
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
            cfg: Mutex::new(None),
            seen_rev: AtomicU64::new(0),
            watcher: Mutex::new(None),
        }
    }
}

// --- doc helpers ------------------------------------------------------------

fn doc_rev(doc: &Value) -> u64 {
    doc.get("rev").and_then(|r| r.as_u64()).unwrap_or(0)
}

fn doc_origin(doc: &Value) -> &str {
    doc.get("origin").and_then(|o| o.as_str()).unwrap_or("")
}

fn minimal_doc(name: &str) -> Value {
    json!({ "version": 1, "name": name, "rev": 0, "origin": name })
}

/// Write the doc pretty-printed, durably (`hut_core::atomic::write`: a temp
/// name unique to this write, fsync, rename, directory fsync), so another
/// instance watching the same file (shared storage) can never read a
/// half-written doc, and no two writers share a temp file.
fn persist(path: &Path, doc: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    hut_core::atomic::write(path, text.as_bytes(), None).map_err(|e| e.to_string())
}

/// Tell every frontend about a new doc. Persisting already happened, under
/// the state lock, in the `WorkspaceState` method that made the change.
fn announce(app: &AppHandle, doc: &Value) {
    crate::web::emit_all(
        app,
        "workspace://changed",
        json!({ "rev": doc_rev(doc), "doc": doc, "origin": doc_origin(doc) }),
    );
}

/// LWW: does `incoming` beat `local`? Higher rev wins; an equal rev from a
/// different origin is broken by string order; our own rev echoed back
/// loses, and that silence is the ping-pong breaker.
fn incoming_wins(incoming: &Value, local: &Value) -> bool {
    let (irev, lrev) = (doc_rev(incoming), doc_rev(local));
    irev > lrev || (irev == lrev && doc_origin(incoming) > doc_origin(local))
}

// Every change to the doc happens in one of the methods below, with
// `inner` held from the read of the current doc through the write of the
// file. That ordering is what keeps the file's rev in step with memory: a
// later mutation can't persist before an earlier one, and the watcher's
// rev check (`file_changed`) compares against the doc that the file will
// end up holding, so an echo of an older write is recognised as one
// instead of being re-adopted as a hand edit.
impl WorkspaceState {
    fn configured(&self) -> Option<(PathBuf, String)> {
        self.cfg.lock_unpoisoned().as_ref().map(|c| (c.path.clone(), c.instance.clone()))
    }

    /// Apply an incoming doc under the LWW rule (the caller holds `inner`).
    /// Returns the new doc when it actually changed. Nothing is written: the
    /// one incoming source is the file itself, and rewriting the same bytes
    /// would only churn other watchers.
    fn incoming_locked(&self, guard: &mut Option<Value>, incoming: &Value) -> Option<Value> {
        let inc = incoming.as_object()?;
        self.seen_rev.fetch_max(doc_rev(incoming), Ordering::SeqCst);
        match guard.as_ref() {
            None => {
                *guard = Some(incoming.clone());
                guard.clone()
            }
            Some(local) if !incoming_wins(incoming, local) => None,
            Some(local) => {
                // The winner overlays the top-level keys it carries;
                // sections it doesn't mention survive locally.
                let mut merged = local.clone();
                if let Some(obj) = merged.as_object_mut() {
                    for (k, v) in inc {
                        obj.insert(k.clone(), v.clone());
                    }
                }
                if &merged == local {
                    return None;
                }
                *guard = Some(merged.clone());
                Some(merged)
            }
        }
    }

    /// Merge `patch`'s top-level keys into the doc as a local mutation: bump
    /// rev past everything seen, stamp our origin, persist (under the lock),
    /// and return the new doc for the caller to announce.
    /// `replace` swaps the whole doc for the patch instead of overlaying it —
    /// that's the file-edit path, where a key the user deleted should stay gone.
    fn mutate(&self, patch: Map<String, Value>, replace: bool) -> Result<Value, String> {
        let (path, instance) = self.configured().ok_or("no workspace configured")?;
        let mut guard = self.inner.lock_unpoisoned();
        Ok(self.mutate_locked(&mut guard, &path, &instance, patch, replace))
    }

    fn mutate_locked(
        &self,
        guard: &mut Option<Value>,
        path: &Path,
        instance: &str,
        patch: Map<String, Value>,
        replace: bool,
    ) -> Value {
        let mut doc = guard.take().unwrap_or_else(|| minimal_doc(instance));
        let cur_rev = doc_rev(&doc);
        if replace {
            let name = doc.get("name").cloned();
            doc = Value::Object(patch);
            // A hand-edited file rarely bumps rev or keeps name — restore what
            // it dropped rather than losing the workspace's identity.
            if doc.get("name").is_none() {
                if let Some(n) = name {
                    doc["name"] = n;
                }
            }
        } else if let Some(obj) = doc.as_object_mut() {
            for (k, v) in patch {
                if k != "rev" && k != "origin" {
                    obj.insert(k, v);
                }
            }
        }
        let next = self.seen_rev.load(Ordering::SeqCst).max(cur_rev).max(doc_rev(&doc)) + 1;
        self.seen_rev.fetch_max(next, Ordering::SeqCst);
        doc["rev"] = json!(next);
        doc["origin"] = json!(instance);
        if doc.get("version").is_none() {
            doc["version"] = json!(1);
        }
        if let Err(e) = persist(path, &doc) {
            eprintln!("workspace: persist failed: {e}");
        }
        *guard = Some(doc.clone());
        doc
    }

    /// The watcher read `parsed` from the file. Returns the new doc when it
    /// changed anything (the caller announces it).
    ///  - Our own write echoing back (equal to memory) is nothing.
    ///  - A doc whose rev is below the current one is a stale read: an
    ///    earlier write of ours whose event arrived after a later mutation,
    ///    or an old copy synced over the file. Re-adopting it would bring an
    ///    old doc back as a new revision, so it is ignored.
    ///  - A synced copy carries a rev that speaks for itself: normal LWW.
    ///  - Anything LWW rejects but that still differs (at the current rev)
    ///    is a hand edit that didn't bother bumping rev — adopt it as a
    ///    local mutation so it wins and propagates instead of being
    ///    silently overwritten. Every rev this process writes is written
    ///    once, with the doc memory holds for it, so an equal rev that
    ///    differs can only be an edit.
    fn file_changed(&self, parsed: Value) -> Option<Value> {
        let (path, instance) = self.configured()?;
        let mut guard = self.inner.lock_unpoisoned();
        if let Some(cur) = guard.as_ref() {
            if cur == &parsed || doc_rev(&parsed) < doc_rev(cur) {
                return None;
            }
        }
        if let Some(doc) = self.incoming_locked(&mut guard, &parsed) {
            return Some(doc);
        }
        let Value::Object(map) = parsed else { return None };
        Some(self.mutate_locked(&mut guard, &path, &instance, map, true))
    }
}

// --- commands ---------------------------------------------------------------

/// Load (or report) the active workspace document.
#[tauri::command(async)]
pub fn workspace_load(_app: AppHandle, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    Ok(state.inner.lock_unpoisoned().clone().unwrap_or(Value::Null))
}

/// Merge a patch into the workspace (bumps rev, persists, announces it).
#[tauri::command(async)]
pub fn workspace_update(
    app: AppHandle,
    _state: State<'_, WorkspaceState>,
    patch: Value,
) -> Result<Value, String> {
    let Value::Object(patch) = patch else { return Err("patch must be a JSON object".into()) };
    let doc = app.state::<WorkspaceState>().mutate(patch, false)?;
    announce(&app, &doc);
    Ok(doc)
}

// --- init -------------------------------------------------------------------

/// Resolve what `--workspace` names (`locate`) and read the document there.
/// The document is read from its own file when that exists, else from the
/// pre-rename one, which is then copied to the new name (and left in place:
/// see the top of the file). A missing document is created on the spot at the
/// new name with a minimal doc stamped `instance`, so `workspace_load` has
/// something to say. A file that isn't a JSON object is reported and left
/// alone (None), so a typo'd path never overwrites someone's unrelated file.
/// The answer is the path every later write goes to.
fn open_doc(named: &Path, instance: &str) -> (PathBuf, Option<Value>) {
    let Located { path, legacy } = locate(named);
    let from = match legacy {
        Some(old) if !path.exists() && old.is_file() => old,
        _ => path.clone(),
    };
    let doc = match std::fs::read_to_string(&from) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(v) if v.is_object() => {
                if from != path {
                    match persist(&path, &v) {
                        Ok(()) => eprintln!(
                            "workspace: {} is now saved as {} (the old file is left as it was)",
                            from.display(),
                            path.display()
                        ),
                        Err(e) => eprintln!("workspace: cannot write {}: {e}", path.display()),
                    }
                }
                Some(v)
            }
            _ => {
                eprintln!("workspace: {} is not a JSON object — ignored", from.display());
                None
            }
        },
        Err(_) => {
            let doc = minimal_doc(instance);
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Err(e) = persist(&path, &doc) {
                eprintln!("workspace: cannot create {}: {e}", path.display());
            }
            Some(doc)
        }
    };
    (path, doc)
}

/// Called when `conch web --workspace` starts serving (directly, or forwarded
/// to the running app) and names a document: load or create it (`open_doc`)
/// and watch it from then on.
/// Without `--workspace` there is no document and this does nothing.
pub fn init(app: AppHandle, opts: &crate::cli::WebOpts) {
    let state = app.state::<WorkspaceState>();
    if state.cfg.lock_unpoisoned().is_some() {
        return; // a second `conch web` forwarded through single-instance
    }
    let Some(named) = &opts.workspace else { return };
    let instance = opts.instance_name();

    let (path, doc) = open_doc(Path::new(named), &instance);
    if let Some(doc) = &doc {
        state.seen_rev.fetch_max(doc_rev(doc), Ordering::SeqCst);
    }
    *state.inner.lock_unpoisoned() = doc;
    *state.cfg.lock_unpoisoned() = Some(Cfg { path: path.clone(), instance });
    start_watcher(&app, &state, path);
}

// --- file watcher -----------------------------------------------------------

/// Watch the doc's directory so an external edit — the user in a text editor,
/// or a synced copy landing on shared storage — reloads it. Our own writes
/// come back through here too; the content-equality check swallows them.
fn start_watcher(app: &AppHandle, state: &WorkspaceState, path: PathBuf) {
    use notify::Watcher;
    let Some(dir) = path.parent().map(Path::to_path_buf) else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let app = app.clone();
    let file = path.clone();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if !ev.paths.iter().any(|p| p == &file) {
            return;
        }
        let Ok(text) = std::fs::read_to_string(&file) else { return };
        // A half-saved edit parses as garbage; the next event gets the whole
        // file, so silently skipping is the right recovery.
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else { return };
        if !parsed.is_object() {
            return;
        }
        if let Some(doc) = app.state::<WorkspaceState>().file_changed(parsed) {
            announce(&app, &doc);
        }
    });
    match watcher {
        Ok(mut w) => {
            if w.watch(&dir, notify::RecursiveMode::NonRecursive).is_ok() {
                *state.watcher.lock_unpoisoned() = Some(w);
            }
        }
        Err(e) => eprintln!("workspace: watcher failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh directory under the system temp dir, unique to this test.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("th-workspace-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn an_existing_document_loads() {
        let dir = scratch("existing");
        let file = dir.join("main.conch.workspace");
        let doc = json!({ "version": 1, "name": "main", "rev": 7, "origin": "other", "folders": [1] });
        std::fs::write(&file, doc.to_string()).unwrap();

        let (path, loaded) = open_doc(&file, "here");
        assert_eq!(path, file);
        assert_eq!(loaded, Some(doc.clone()));
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(on_disk, doc, "loading must not rewrite the file");
    }

    #[test]
    fn a_missing_document_is_created() {
        let dir = scratch("missing");
        let file = dir.join("nested").join("new.conch.workspace");

        let (path, loaded) = open_doc(&file, "here");
        assert_eq!(path, file);
        assert_eq!(loaded, Some(minimal_doc("here")));
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(on_disk, minimal_doc("here"));
    }

    #[test]
    fn a_directory_gets_the_default_file_name_inside_it() {
        let dir = scratch("directory");

        let (path, loaded) = open_doc(&dir, "here");
        assert_eq!(path, dir.join(FILE_NAME));
        assert_eq!(loaded, Some(minimal_doc("here")));
        assert!(dir.join(FILE_NAME).is_file(), "the document is created inside the directory");
    }

    #[test]
    fn a_non_object_file_is_ignored_and_left_untouched() {
        let dir = scratch("non-object");
        let file = dir.join("odd.conch.workspace");
        for text in ["[1, 2, 3]", "not json at all"] {
            std::fs::write(&file, text).unwrap();
            let (path, loaded) = open_doc(&file, "here");
            assert_eq!(path, file);
            assert_eq!(loaded, None, "{text:?} is not a workspace document");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "the file must not be overwritten");
        }
    }

    // --- the name before the rename ---

    #[test]
    fn where_each_kind_of_name_is_read_and_saved() {
        let dir = scratch("locate");
        assert_eq!(
            locate(&dir),
            Located { path: dir.join("conch.workspace"), legacy: Some(dir.join("term.hut.workspace")) }
        );
        assert_eq!(
            locate(&dir.join("main.term.hut.workspace")),
            Located { path: dir.join("main.conch.workspace"), legacy: Some(dir.join("main.term.hut.workspace")) }
        );
        assert_eq!(
            locate(&dir.join("term.hut.workspace")),
            Located { path: dir.join("conch.workspace"), legacy: Some(dir.join("term.hut.workspace")) }
        );
        for plain in ["main.conch.workspace", "conch.workspace", "notes.json", "xterm.hut.workspace.bak"] {
            assert_eq!(locate(&dir.join(plain)), Located { path: dir.join(plain), legacy: None }, "{plain}");
        }
    }

    #[test]
    fn an_old_document_is_read_saved_under_the_new_name_and_left_in_place() {
        let dir = scratch("legacy-file");
        let old = dir.join("main.term.hut.workspace");
        let new = dir.join("main.conch.workspace");
        let doc = json!({ "version": 1, "name": "main", "rev": 7, "origin": "other", "folders": [1] });
        std::fs::write(&old, doc.to_string()).unwrap();

        let state = configured(&old, "here");
        assert_eq!(state.inner.lock_unpoisoned().clone(), Some(doc.clone()));
        assert_eq!(on_disk(&new), doc, "copied to the new name on open");
        let saved = state.mutate(patch(json!({ "folders": [1, 2] })), false).unwrap();
        assert_eq!(on_disk(&new), saved, "a save writes the new name");
        assert_eq!(on_disk(&old), doc, "the old file is never written or deleted");

        // The next launch, still naming the old file, reads the new one.
        let (path, again) = open_doc(&old, "here");
        assert_eq!(path, new);
        assert_eq!(again, Some(saved));
    }

    #[test]
    fn a_directory_reads_its_old_document_and_prefers_the_new_one() {
        let dir = scratch("legacy-dir");
        let old_doc = json!({ "version": 1, "name": "old", "rev": 3, "origin": "a" });
        std::fs::write(dir.join("term.hut.workspace"), old_doc.to_string()).unwrap();
        let (path, loaded) = open_doc(&dir, "here");
        assert_eq!(path, dir.join("conch.workspace"));
        assert_eq!(loaded, Some(old_doc.clone()));

        let new_doc = json!({ "version": 1, "name": "new", "rev": 9, "origin": "b" });
        std::fs::write(dir.join("conch.workspace"), new_doc.to_string()).unwrap();
        assert_eq!(open_doc(&dir, "here").1, Some(new_doc), "both there: the new one wins");
        assert_eq!(on_disk(&dir.join("term.hut.workspace")), old_doc);
    }

    #[test]
    fn a_missing_old_name_is_created_under_the_new_one() {
        let dir = scratch("legacy-missing");
        let (path, loaded) = open_doc(&dir.join("x.term.hut.workspace"), "here");
        assert_eq!(path, dir.join("x.conch.workspace"));
        assert_eq!(loaded, Some(minimal_doc("here")));
        assert!(path.is_file());
        assert!(!dir.join("x.term.hut.workspace").exists());
    }

    #[test]
    fn an_old_file_that_isnt_a_document_is_left_alone_and_not_copied() {
        let dir = scratch("legacy-odd");
        let old = dir.join("odd.term.hut.workspace");
        std::fs::write(&old, "not json").unwrap();
        let (_, loaded) = open_doc(&old, "here");
        assert_eq!(loaded, None);
        assert_eq!(std::fs::read_to_string(&old).unwrap(), "not json");
        assert!(!dir.join("odd.conch.workspace").exists());
    }

    /// A configured state over `file`, loaded the way `init` loads it (no
    /// watcher: the tests play the watcher by calling `file_changed`).
    fn configured(file: &Path, instance: &str) -> WorkspaceState {
        let state = WorkspaceState::default();
        let (path, doc) = open_doc(file, instance);
        if let Some(doc) = &doc {
            state.seen_rev.fetch_max(doc_rev(doc), Ordering::SeqCst);
        }
        *state.inner.lock_unpoisoned() = doc;
        *state.cfg.lock_unpoisoned() = Some(Cfg { path, instance: instance.into() });
        state
    }

    fn on_disk(file: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
    }

    fn patch(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    /// Two quick sequential mutations, with the watcher's event for the
    /// first write arriving after the second: the stale rev-N doc it read
    /// must not be re-adopted as a new revision (it used to come back as
    /// rev N+2, undoing the second edit).
    #[test]
    fn a_stale_echo_of_an_earlier_write_is_not_re_adopted() {
        let dir = scratch("sequential");
        let file = dir.join("seq.conch.workspace");
        let state = configured(&file, "here");

        let first = state.mutate(patch(json!({ "prefs": { "theme": "dark" } })), false).unwrap();
        let stale = on_disk(&file); // what the watcher read for the first write
        assert_eq!(stale, first);
        let second = state.mutate(patch(json!({ "prefs": { "theme": "light" } })), false).unwrap();
        assert_eq!(doc_rev(&second), doc_rev(&first) + 1);

        assert_eq!(state.file_changed(stale), None, "an older rev is an echo, not an edit");
        assert_eq!(state.file_changed(on_disk(&file)), None, "the latest write echoing back");
        let live = state.inner.lock_unpoisoned().clone().unwrap();
        assert_eq!(live, second);
        assert_eq!(on_disk(&file), second, "the file holds the latest revision");
    }

    /// Every mutation persists before the next one starts, so whatever
    /// order threads interleave in, the file ends on the in-memory doc.
    #[test]
    fn concurrent_mutations_leave_the_file_at_the_in_memory_rev() {
        let dir = scratch("concurrent");
        let file = dir.join("conc.conch.workspace");
        let state = configured(&file, "here");
        std::thread::scope(|s| {
            for t in 0..4 {
                let state = &state;
                s.spawn(move || {
                    for i in 0..10 {
                        state.mutate(patch(json!({ format!("t{t}"): i })), false).unwrap();
                    }
                });
            }
        });
        let live = state.inner.lock_unpoisoned().clone().unwrap();
        assert_eq!(doc_rev(&live), 40);
        assert_eq!(on_disk(&file), live);
        let strays: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(strays.is_empty(), "no temp files left: {strays:?}");
    }

    /// A hand edit that keeps the current rev is still adopted (re-stamped
    /// above it), and a synced copy with a higher rev wins by LWW.
    #[test]
    fn hand_edits_and_newer_copies_are_still_adopted() {
        let dir = scratch("hand-edit");
        let file = dir.join("edit.conch.workspace");
        let state = configured(&file, "here");
        let cur = state.mutate(patch(json!({ "folders": ["a"] })), false).unwrap();

        let mut edited = cur.clone();
        edited["folders"] = json!(["a", "b"]);
        let adopted = state.file_changed(edited).expect("a same-rev edit is adopted");
        assert_eq!(adopted["folders"], json!(["a", "b"]));
        assert_eq!(doc_rev(&adopted), doc_rev(&cur) + 1);
        assert_eq!(on_disk(&file), adopted, "the adopted edit is written back re-stamped");

        let newer = json!({ "version": 1, "name": "x", "rev": 99, "origin": "elsewhere", "ssh": [1] });
        let merged = state.file_changed(newer).expect("a newer synced copy wins");
        assert_eq!(doc_rev(&merged), 99);
        assert_eq!(merged["folders"], json!(["a", "b"]), "sections it doesn't carry survive");
        assert_eq!(merged["ssh"], json!([1]));
    }
}
