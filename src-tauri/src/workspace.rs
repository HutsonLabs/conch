// term.hut.workspace — one portable JSON file carrying configuration and
// folder setup, reloaded live whenever the file changes.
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
// The document lives in one file, loaded with `th web --workspace` and
// watched there: an edit in a text editor, or a copy another machine wrote to
// shared storage, reloads it under the rule above. Nothing here listens or
// dials: the WebSocket that once took the document from other instances
// (`th web`'s sync listener) was removed on 2026-09-26 along with the device
// pairing that was its only dialer.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};

const FILE_NAME: &str = "term.hut.workspace";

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

/// Write the doc pretty-printed via tmp+rename, so another instance watching
/// the same file (shared storage) can never read a half-written doc.
fn persist(path: &Path, doc: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Everything a doc change entails, from one place so no path forgets a step:
/// persist, then tell the frontend.
/// `write_file` is false when the change *came from* the file — rewriting the
/// same bytes would only churn other watchers.
fn after_change(app: &AppHandle, doc: Value, write_file: bool) {
    let state = app.state::<WorkspaceState>();
    if write_file {
        let path = state.cfg.lock().unwrap().as_ref().map(|c| c.path.clone());
        if let Some(path) = path {
            if let Err(e) = persist(&path, &doc) {
                eprintln!("workspace: persist failed: {e}");
            }
        }
    }
    crate::web::emit_all(
        app,
        "workspace://changed",
        json!({ "rev": doc_rev(&doc), "doc": doc, "origin": doc_origin(&doc) }),
    );
}

/// Apply an incoming doc under the LWW rule. Returns true when the local doc
/// actually changed (and after_change has persisted and announced it).
fn apply_incoming(app: &AppHandle, incoming: &Value, write_file: bool) -> bool {
    let state = app.state::<WorkspaceState>();
    let Some(inc) = incoming.as_object() else { return false };
    let inc_rev = doc_rev(incoming);
    let inc_origin = doc_origin(incoming).to_string();
    state.seen_rev.fetch_max(inc_rev, Ordering::SeqCst);

    let changed: Option<Value> = {
        let mut guard = state.inner.lock().unwrap();
        match guard.take() {
            None => {
                *guard = Some(incoming.clone());
                guard.clone()
            }
            Some(local) => {
                let (lrev, lorigin) = (doc_rev(&local), doc_origin(&local).to_string());
                // LWW: higher rev wins; equal rev from a different origin is
                // broken by string order; our own rev echoed back is ignored —
                // that silence is the ping-pong breaker.
                let wins = inc_rev > lrev || (inc_rev == lrev && inc_origin > lorigin);
                if !wins {
                    *guard = Some(local);
                    None
                } else {
                    // The winner overlays the top-level keys it carries;
                    // sections it doesn't mention survive locally.
                    let mut merged = local.clone();
                    if let Some(obj) = merged.as_object_mut() {
                        for (k, v) in inc {
                            obj.insert(k.clone(), v.clone());
                        }
                    }
                    let out = (merged != local).then(|| merged.clone());
                    *guard = Some(if out.is_some() { merged } else { local });
                    out
                }
            }
        }
    };
    match changed {
        Some(doc) => {
            after_change(app, doc, write_file);
            true
        }
        None => false,
    }
}

/// Merge `patch`'s top-level keys into the doc as a local mutation: bump rev
/// past everything seen, stamp our origin, persist and announce it.
/// `replace` swaps the whole doc for the patch instead of overlaying it —
/// that's the file-edit path, where a key the user deleted should stay gone.
fn local_mutate(app: &AppHandle, patch: Map<String, Value>, replace: bool) -> Result<Value, String> {
    let state = app.state::<WorkspaceState>();
    let instance = state
        .cfg
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.instance.clone())
        .ok_or("no workspace configured")?;
    let doc = {
        let mut guard = state.inner.lock().unwrap();
        let mut doc = guard.take().unwrap_or_else(|| minimal_doc(&instance));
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
        let next = state.seen_rev.load(Ordering::SeqCst).max(cur_rev).max(doc_rev(&doc)) + 1;
        state.seen_rev.fetch_max(next, Ordering::SeqCst);
        doc["rev"] = json!(next);
        doc["origin"] = json!(instance);
        if doc.get("version").is_none() {
            doc["version"] = json!(1);
        }
        *guard = Some(doc.clone());
        doc
    };
    after_change(app, doc.clone(), true);
    Ok(doc)
}

// --- commands ---------------------------------------------------------------

/// Load (or report) the active workspace document.
#[tauri::command(async)]
pub fn workspace_load(_app: AppHandle, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    Ok(state.inner.lock().unwrap().clone().unwrap_or_else(|| json!(null)))
}

/// Merge a patch into the workspace (bumps rev, persists, announces it).
#[tauri::command(async)]
pub fn workspace_update(
    app: AppHandle,
    _state: State<'_, WorkspaceState>,
    patch: Value,
) -> Result<Value, String> {
    let Value::Object(patch) = patch else { return Err("patch must be a JSON object".into()) };
    local_mutate(&app, patch, false)
}

// --- init -------------------------------------------------------------------

/// Resolve what `--workspace` names and read the document there. A directory
/// gets `term.hut.workspace` inside it. A missing file is created on the spot
/// with a minimal doc stamped `instance`, so `workspace_load` has something to
/// say. A file that isn't a JSON object is reported and left alone (None), so
/// a typo'd path never overwrites someone's unrelated file.
fn open_doc(named: &Path, instance: &str) -> (PathBuf, Option<Value>) {
    let path = if named.is_dir() { named.join(FILE_NAME) } else { named.to_path_buf() };
    let doc = match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(v) if v.is_object() => Some(v),
            _ => {
                eprintln!("workspace: {} is not a JSON object — ignored", path.display());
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

/// Called when `th web --workspace` starts serving (directly, or forwarded
/// to the running app) and names a document: load or create it (`open_doc`)
/// and watch it from then on.
/// Without `--workspace` there is no document and this does nothing.
pub fn init(app: AppHandle, opts: &crate::cli::WebOpts) {
    let state = app.state::<WorkspaceState>();
    if state.cfg.lock().unwrap().is_some() {
        return; // a second `th web` forwarded through single-instance
    }
    let Some(named) = &opts.workspace else { return };
    let instance = opts.instance_name();

    let (path, doc) = open_doc(Path::new(named), &instance);
    if let Some(doc) = &doc {
        state.seen_rev.fetch_max(doc_rev(doc), Ordering::SeqCst);
    }
    *state.inner.lock().unwrap() = doc;
    *state.cfg.lock().unwrap() = Some(Cfg { path: path.clone(), instance });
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
        let state = app.state::<WorkspaceState>();
        if state.inner.lock().unwrap().as_ref() == Some(&parsed) {
            return; // our own write echoing back
        }
        // A synced copy carries a rev that speaks for itself: normal LWW.
        // Anything LWW rejects but that still differs is a hand edit that
        // didn't bother bumping rev — adopt it as a local mutation so it wins
        // and propagates instead of being silently overwritten.
        if !apply_incoming(&app, &parsed, false) {
            if let Value::Object(map) = parsed {
                if let Err(e) = local_mutate(&app, map, true) {
                    eprintln!("workspace: file edit not applied: {e}");
                }
            }
        }
    });
    match watcher {
        Ok(mut w) => {
            if w.watch(&dir, notify::RecursiveMode::NonRecursive).is_ok() {
                *state.watcher.lock().unwrap() = Some(w);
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
        let file = dir.join("main.term.hut.workspace");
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
        let file = dir.join("nested").join("new.term.hut.workspace");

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
        let file = dir.join("odd.term.hut.workspace");
        for text in ["[1, 2, 3]", "not json at all"] {
            std::fs::write(&file, text).unwrap();
            let (path, loaded) = open_doc(&file, "here");
            assert_eq!(path, file);
            assert_eq!(loaded, None, "{text:?} is not a workspace document");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "the file must not be overwritten");
        }
    }
}
