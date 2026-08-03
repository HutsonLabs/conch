// Persistence for anchored workspaces. A single JSON blob in the app config
// dir holds the anchor list + the active anchor id — including each anchor's
// detached-agent binding (`agentId`), the only handle that can ever re-attach
// to an agent process that outlives the app. That makes this file the one
// piece of state whose loss orphans running processes, so the backend owns it:
//
//  - the doc lives in one in-process store (AnchorStore) behind a mutex, so
//    every surface (GUI webview + serve-web browsers via web/dispatch) goes
//    through the same serialized path;
//  - clients mutate via `anchors_apply` ops (upsert / patch / remove /
//    setActive) instead of writing whole blobs, so two clients' changes
//    interleave instead of last-writer-wins clobbering each other;
//  - every change is persisted tmp+rename (mirroring workspace.rs::persist)
//    so a crash mid-save can't leave a half-written file;
//  - a corrupt file is never silently replaced: the bytes are preserved as
//    anchors.json.corrupt-<ts> and the load result carries a `loadError` the
//    frontend surfaces, distinguishable from a clean missing-file default;
//  - each successful mutation broadcasts `anchors://changed` (doc + rev) via
//    web::emit_all so every client converges on the same state.
//
// The frontend still owns the anchor schema (Anchor { id, path,
// lastSessionId, agentId, permMode, parentId?, connection? }); the ops here
// only address anchors by `id` and never interpret the rest.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::Manager;

fn anchors_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("anchors.json"))
}

fn default_doc() -> Value {
    json!({ "anchors": [], "activeAnchorId": null })
}

/// Read the anchors doc from disk.
///  - missing file → the default empty doc (a clean first launch);
///  - corrupt file (unparseable, or valid JSON that isn't an object — the
///    store would panic indexing into `[]` or `3`) → the bytes are renamed
///    aside to anchors.json.corrupt-<ts> (never left where a later save could
///    overwrite the only copy) and the default doc is returned carrying a
///    `loadError` marker so the caller can tell this apart from the
///    missing-file case;
///  - unreadable file → Err (the store stays unloaded and mutations fail,
///    rather than risking a write over state we couldn't read).
fn load_doc(path: &Path) -> Result<Value, String> {
    let s = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(default_doc()),
        Err(e) => return Err(e.to_string()),
    };
    let parsed = serde_json::from_str::<Value>(&s)
        .map_err(|e| e.to_string())
        .and_then(|v| {
            if v.is_object() {
                Ok(v)
            } else {
                Err("not a JSON object".to_string())
            }
        });
    match parsed {
        Ok(v) => Ok(v),
        Err(e) => {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup = path.with_file_name(format!("anchors.json.corrupt-{ts}"));
            // If even the rename fails, refuse to proceed: returning a default
            // here would put the corrupt file back in the line of fire.
            std::fs::rename(path, &backup)
                .map_err(|re| format!("anchors.json is corrupt ({e}) and could not be preserved: {re}"))?;
            let mut doc = default_doc();
            doc["loadError"] = json!({
                "message": format!("anchors.json was corrupt: {e}"),
                "backup": backup.to_string_lossy(),
            });
            Ok(doc)
        }
    }
}

/// Write the doc pretty-printed via tmp+rename (same shape as
/// workspace.rs::persist), so a crash mid-save — or any concurrent reader —
/// can never see a half-written anchors.json.
fn persist_doc(path: &Path, doc: &Value) -> Result<(), String> {
    let s = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, s).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Apply a batch of mutation ops to the doc. Schema-light on purpose: ops
/// address anchors by id and pass anchor objects/patches through verbatim.
///
/// The caller passes a scratch copy: any Err must leave the authoritative doc
/// untouched, so a malformed op mid-batch (any serve-web client can send
/// arbitrary JSON) can never leak a half-applied prefix.
///
/// Returns the batch's alias map (freshly minted id → surviving id, see the
/// upsert collapse below): the mutating client stored the minted id before it
/// learned it lost the race, so the response must carry the rename.
fn apply_ops(
    doc: &mut Value,
    ops: &[Value],
) -> Result<std::collections::HashMap<String, String>, String> {
    if !doc.get("anchors").map(|a| a.is_array()).unwrap_or(false) {
        doc["anchors"] = json!([]);
    }
    // Freshly-minted ids that collapsed onto an existing anchor at the same
    // place (see upsert): later ops in the batch — and the final active-id
    // heal — follow the alias to the survivor.
    let mut alias: std::collections::HashMap<String, String> = Default::default();
    for op in ops {
        let kind = op.get("op").and_then(|o| o.as_str()).unwrap_or("");
        match kind {
            "upsert" => {
                let anchor = op.get("anchor").cloned().ok_or("upsert: missing anchor")?;
                let id = anchor
                    .get("id")
                    .and_then(|i| i.as_str())
                    .ok_or("upsert: anchor has no id")?
                    .to_string();
                let arr = doc["anchors"].as_array_mut().unwrap();
                if let Some(slot) = arr.iter_mut().find(|a| a["id"].as_str() == Some(&id)) {
                    *slot = anchor;
                    continue;
                }
                // No id match — but the place may already be anchored. Every
                // client reacts to worktree://changed by upserting unknown
                // paths under its own freshly minted id, so a second client's
                // copy of the same worktree must collapse onto the first
                // anchor (which may already carry an agentId binding), not
                // become a durable twin. "Same place" is path AND connection:
                // /home/u/repo on host2 is not /home/u/repo locally (absent
                // and null connection both mean local).
                fn conn_of(a: &Value) -> &Value {
                    a.get("connection").unwrap_or(&Value::Null)
                }
                let path = anchor.get("path").and_then(|p| p.as_str());
                let twin = path.and_then(|p| {
                    arr.iter()
                        .find(|a| a["path"].as_str() == Some(p) && conn_of(a) == conn_of(&anchor))
                        .map(|a| a["id"].clone())
                });
                match twin {
                    Some(Value::String(existing)) => {
                        alias.insert(id, existing);
                    }
                    _ => arr.push(anchor),
                }
            }
            "patch" => {
                let id = op.get("id").and_then(|i| i.as_str()).ok_or("patch: missing id")?;
                let id = alias.get(id).map(String::as_str).unwrap_or(id);
                let patch =
                    op.get("patch").and_then(|p| p.as_object()).ok_or("patch: missing patch")?;
                let arr = doc["anchors"].as_array_mut().unwrap();
                if let Some(a) = arr.iter_mut().find(|a| a["id"].as_str() == Some(id)) {
                    for (k, v) in patch {
                        a[k] = v.clone();
                    }
                }
                // A patch for an id another client already removed is dropped
                // silently: the removal won.
            }
            "remove" => {
                let ids: Vec<String> = op
                    .get("ids")
                    .and_then(|v| v.as_array())
                    .map(|v| {
                        v.iter()
                            .filter_map(|i| i.as_str())
                            .map(|i| alias.get(i).cloned().unwrap_or_else(|| i.to_string()))
                            .collect()
                    })
                    .ok_or("remove: missing ids")?;
                let arr = doc["anchors"].as_array_mut().unwrap();
                arr.retain(|a| {
                    a["id"].as_str().map(|id| !ids.iter().any(|x| x == id)).unwrap_or(true)
                });
            }
            "setActive" => {
                let mut id = op.get("id").cloned().unwrap_or(Value::Null);
                if let Some(target) = id.as_str().and_then(|i| alias.get(i)) {
                    id = Value::String(target.clone());
                }
                doc["activeAnchorId"] = id;
            }
            other => return Err(format!("unknown anchors op: {other:?}")),
        }
    }
    // Heal a dangling active id (e.g. this batch — or a concurrent one —
    // removed the anchor a setActive named).
    let active = doc["activeAnchorId"].as_str().map(String::from);
    let arr = doc["anchors"].as_array().unwrap();
    let dangling = match &active {
        Some(id) => !arr.iter().any(|a| a["id"].as_str() == Some(id)),
        None => false,
    };
    if dangling {
        doc["activeAnchorId"] = arr.first().and_then(|a| a.get("id").cloned()).unwrap_or(Value::Null);
    }
    Ok(alias)
}

struct StoreState {
    doc: Value,
    rev: u64,
    // Identifies this store's lifetime. Revs restart at 1 with every process,
    // but a serve-web page outlives a backend restart via WS reconnect: its
    // remembered rev would gag every fresh (lower-rev) doc. A changed epoch
    // tells clients "different life — adopt regardless of rev".
    epoch: String,
    load_error: Option<Value>,
}

/// The one in-process owner of anchors.json. All loads and mutations — from
/// the GUI webview and every serve-web client alike — serialize on `inner`.
pub struct AnchorStore {
    path: PathBuf,
    inner: Mutex<Option<StoreState>>,
}

impl AnchorStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, inner: Mutex::new(None) }
    }

    fn ensure_loaded<'a>(
        &self,
        guard: &'a mut Option<StoreState>,
    ) -> Result<&'a mut StoreState, String> {
        if guard.is_none() {
            let mut doc = load_doc(&self.path)?;
            let load_error = match doc.as_object_mut() {
                Some(o) => o.remove("loadError"),
                None => None,
            };
            let epoch = format!(
                "{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            );
            *guard = Some(StoreState { doc, rev: 1, epoch, load_error });
        }
        Ok(guard.as_mut().unwrap())
    }

    fn response(st: &StoreState) -> Value {
        let mut doc = st.doc.clone();
        doc["rev"] = json!(st.rev);
        doc["epoch"] = json!(st.epoch);
        if let Some(err) = &st.load_error {
            doc["loadError"] = err.clone();
        }
        doc
    }

    /// Current doc + rev (+ loadError while a corrupt-file recovery is
    /// pending). Loads from disk on first use; later callers (e.g. a browser
    /// client booting after the GUI) get the live in-memory state.
    pub fn load(&self) -> Result<Value, String> {
        let mut guard = self.inner.lock().unwrap();
        let st = self.ensure_loaded(&mut guard)?;
        Ok(Self::response(st))
    }

    /// Apply a mutation batch, persist atomically, and return the new
    /// authoritative doc (+ bumped rev). Serialized with every other load /
    /// apply, so concurrent clients' batches interleave whole — neither is
    /// lost.
    pub fn apply(&self, ops: &[Value]) -> Result<Value, String> {
        let mut guard = self.inner.lock().unwrap();
        let st = self.ensure_loaded(&mut guard)?;
        // Work on a scratch copy and commit only after the disk write lands:
        // a malformed op mid-batch or a failed persist must leave the
        // authoritative doc and rev exactly as they were — memory never runs
        // ahead of disk, and no half-applied prefix leaks into later saves.
        let mut doc = st.doc.clone();
        let aliases = apply_ops(&mut doc, ops)?;
        persist_doc(&self.path, &doc)?;
        st.doc = doc;
        st.rev += 1;
        // A fresh good file exists now; the corrupt copy (already preserved
        // under its backup name) no longer needs announcing on every load.
        st.load_error = None;
        let mut resp = Self::response(st);
        // Ids this batch collapsed away (minted id → survivor): the caller
        // stored the minted id before it learned it lost the race, so it must
        // remap its references (conversation keys, transient maps).
        resp["aliases"] = json!(aliases);
        Ok(resp)
    }
}

static STORE: OnceLock<AnchorStore> = OnceLock::new();

fn store(app: &tauri::AppHandle) -> Result<&'static AnchorStore, String> {
    let path = anchors_path(app)?;
    Ok(STORE.get_or_init(|| AnchorStore::new(path)))
}

/// Load the current anchor state: `{ anchors, activeAnchorId, rev,
/// loadError? }`. `loadError` is only present after a corrupt anchors.json was
/// preserved aside — the frontend must surface it rather than silently
/// starting empty.
#[tauri::command(async)]
pub fn anchors_load(app: tauri::AppHandle) -> Result<Value, String> {
    store(&app)?.load()
}

/// Apply a batch of anchor mutations (upsert / patch / remove / setActive),
/// persist, and broadcast the new doc to every client. Returns the
/// authoritative doc the caller should adopt.
#[tauri::command(async)]
pub fn anchors_apply(app: tauri::AppHandle, ops: Vec<Value>) -> Result<Value, String> {
    let doc = store(&app)?.apply(&ops)?;
    crate::web::emit_all(&app, "anchors://changed", doc.clone());
    Ok(doc)
}

// These tests pin the durability contract for anchors.json — the file holding
// every workspace and detached-agent binding, i.e. the only re-attach handle
// for agent processes that keep running when the app is gone.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut-anchors-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn anchor(id: &str) -> serde_json::Value {
        json!({ "id": id, "path": format!("/w/{id}"), "agentId": null })
    }

    /// Atomicity: anchors.json must never exist in a partial state — a crash
    /// (or concurrent reader) mid-save must find either the old complete doc
    /// or the new one, never the truncated window a bare truncate+write opens.
    /// The observer stats the file: with tmp+rename the size only ever jumps
    /// between complete documents; a bare write exposes 0..len intermediates.
    #[test]
    fn persist_never_exposes_a_partial_file() {
        let dir = tmp_dir("atomic");
        let path = dir.join("anchors.json");
        // Both docs serialize to the same length, so "complete" is one size.
        let big: String = "a".repeat(1024 * 1024);
        let doc_a = json!({ "anchors": [{ "id": "a", "blob": big }], "activeAnchorId": "a" });
        let doc_b = json!({ "anchors": [{ "id": "b", "blob": doc_a["anchors"][0]["blob"] }],
                            "activeAnchorId": "b" });
        let complete = serde_json::to_string_pretty(&doc_a).unwrap().len() as u64;
        assert_eq!(complete, serde_json::to_string_pretty(&doc_b).unwrap().len() as u64);
        persist_doc(&path, &doc_a).unwrap();

        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let observer = {
            let (path, stop) = (path.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut partial = 0u64;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Ok(m) = std::fs::metadata(&path) {
                        if m.len() != complete {
                            partial += 1;
                        }
                    }
                }
                partial
            })
        };
        for i in 0..50 {
            persist_doc(&path, if i % 2 == 0 { &doc_b } else { &doc_a }).unwrap();
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let partial = observer.join().unwrap();
        assert_eq!(
            partial, 0,
            "an observer caught anchors.json in a partial state {partial} times during \
             saves — persist must go tmp+rename so the file is always a complete document"
        );
        // And the survivor is a parseable doc.
        assert!(serde_json::from_str::<serde_json::Value>(
            &std::fs::read_to_string(&path).unwrap()
        )
        .is_ok());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A corrupt anchors.json must never be silently replaced by empty state:
    /// the load must (a) preserve the corrupt bytes on disk under a backup
    /// name, and (b) return a value the frontend can distinguish from the
    /// clean missing-file default, so the next mutation can't clobber the only
    /// copy of every workspace + agent binding.
    #[test]
    fn corrupt_file_is_preserved_and_load_error_is_distinguishable() {
        let dir = tmp_dir("corrupt");
        let path = dir.join("anchors.json");
        std::fs::write(&path, r#"{"anchors":[{"id"#).unwrap(); // truncated mid-write

        let loaded = load_doc(&path);
        let doc = loaded.expect(
            "corrupt anchors.json must load as a recoverable default carrying a loadError \
             marker, not a bare Err the frontend swallows into silent empty state",
        );
        assert!(
            doc.get("loadError").is_some(),
            "load of a corrupt file must be distinguishable from a clean missing-file \
             default; got {doc}"
        );
        let backup = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .find(|e| e.file_name().to_string_lossy().starts_with("anchors.json.corrupt-"));
        assert!(
            backup.is_some(),
            "the corrupt bytes must be preserved as anchors.json.corrupt-<ts> before \
             anything can overwrite them"
        );

        // And the clean missing-file path must NOT carry the marker.
        let missing = load_doc(&dir.join("nope.json")).unwrap();
        assert!(missing.get("loadError").is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Two clients (GUI + serve-web browser) mutate concurrently. Both go
    /// through the one AnchorStore — exactly how the commands route in the
    /// app, since both surfaces share the process — and neither mutation may
    /// be lost. (Pre-fix, each client saved its whole stale blob back and the
    /// last writer silently destroyed the other's new workspace.)
    #[test]
    fn racing_mutations_are_serialized_and_neither_is_lost() {
        let dir = tmp_dir("race");
        let path = dir.join("anchors.json");
        let store = AnchorStore::new(path.clone());

        std::thread::scope(|s| {
            s.spawn(|| {
                store.apply(&[json!({ "op": "upsert", "anchor": anchor("added-by-a") })]).unwrap()
            });
            s.spawn(|| {
                store.apply(&[json!({ "op": "upsert", "anchor": anchor("added-by-b") })]).unwrap()
            });
        });

        // Re-read from disk cold: the persisted file must carry both.
        let final_doc = load_doc(&path).unwrap();
        let ids: Vec<&str> = final_doc["anchors"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|a| a["id"].as_str())
            .collect();
        assert!(
            ids.contains(&"added-by-a") && ids.contains(&"added-by-b"),
            "one client's save destroyed the other's just-added workspace; final ids: \
             {ids:?} — mutations must go through a serialized backend merge path"
        );
        // Revs are monotonic per mutation, so clients can drop stale echoes.
        assert_eq!(final_doc.get("rev"), None, "rev is in-memory only, never persisted");
        assert_eq!(store.load().unwrap()["rev"], json!(3));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// After a corrupt file was preserved aside, the next mutation writes a
    /// fresh anchors.json — and must leave the preserved corrupt bytes
    /// untouched for manual recovery.
    #[test]
    fn mutating_after_a_corrupt_load_never_touches_the_preserved_bytes() {
        let dir = tmp_dir("corrupt-mutate");
        let path = dir.join("anchors.json");
        let garbage = r#"{"anchors":[{"id":"precious","agentId":"agent-7""#;
        std::fs::write(&path, garbage).unwrap();

        let store = AnchorStore::new(path.clone());
        let loaded = store.load().unwrap();
        assert!(loaded.get("loadError").is_some());
        let backup = std::path::PathBuf::from(
            loaded["loadError"]["backup"].as_str().unwrap(),
        );
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), garbage);

        // The next mutation starts a fresh file; the backup keeps its bytes
        // and the loadError stops being announced.
        let doc =
            store.apply(&[json!({ "op": "upsert", "anchor": anchor("fresh") })]).unwrap();
        assert!(doc.get("loadError").is_none());
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), garbage);
        let on_disk = load_doc(&path).unwrap();
        assert_eq!(on_disk["anchors"][0]["id"], json!("fresh"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A batch is atomic: if any op in it is malformed (a hostile or buggy
    /// serve-web client can send arbitrary JSON), the whole batch is rejected
    /// and store memory, rev, and the file are all left exactly as they were —
    /// no half-applied prefix may leak into the next broadcast.
    #[test]
    fn a_bad_op_mid_batch_leaves_store_and_file_untouched() {
        let dir = tmp_dir("badbatch");
        let path = dir.join("anchors.json");
        let store = AnchorStore::new(path.clone());
        store.apply(&[json!({ "op": "upsert", "anchor": anchor("keep") })]).unwrap();
        let before_mem = store.load().unwrap();
        let before_disk = std::fs::read_to_string(&path).unwrap();

        let err = store.apply(&[
            json!({ "op": "upsert", "anchor": anchor("half-applied") }),
            json!({ "op": "explode" }),
        ]);
        assert!(err.is_err());

        assert_eq!(store.load().unwrap(), before_mem, "memory must not keep the prefix");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before_disk);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// If the disk write fails, the store must not pretend the mutation
    /// happened: memory and rev stay put, so the caller's "not saved" error is
    /// the truth and the in-memory authority never diverges ahead of disk.
    #[test]
    fn a_failed_persist_rolls_the_mutation_back() {
        let dir = tmp_dir("persistfail");
        let path = dir.join("anchors.json");
        let store = AnchorStore::new(path.clone());
        store.apply(&[json!({ "op": "upsert", "anchor": anchor("keep") })]).unwrap();
        let before = store.load().unwrap();

        // A directory squatting on the tmp name makes persist_doc fail.
        std::fs::create_dir(path.with_extension("json.tmp")).unwrap();
        assert!(store.apply(&[json!({ "op": "upsert", "anchor": anchor("lost") })]).is_err());
        std::fs::remove_dir(path.with_extension("json.tmp")).unwrap();

        assert_eq!(store.load().unwrap(), before, "memory/rev must not run ahead of disk");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// worktree://changed fans out to every client, and each one that hasn't
    /// seen a worktree yet upserts it under a freshly minted id. The path is
    /// the identity of such an anchor: a second upsert for an already-known
    /// path must collapse onto the existing anchor (its id, its fields — it
    /// may already hold an agentId binding), not create a durable twin.
    #[test]
    fn duplicate_path_upserts_collapse_to_the_first_anchor() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[json!({ "op": "upsert",
                      "anchor": { "id": "w1", "path": "/repo/.claude/worktrees/x",
                                   "agentId": "agent-1" } })],
        )
        .unwrap();
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsert",
                        "anchor": { "id": "w2", "path": "/repo/.claude/worktrees/x",
                                     "agentId": null } }),
                // The late client may go on to reference its own minted id.
                json!({ "op": "setActive", "id": "w2" }),
            ],
        )
        .unwrap();
        let arr = doc["anchors"].as_array().unwrap();
        assert_eq!(arr.len(), 1, "same path must not become twin anchors: {arr:?}");
        assert_eq!(arr[0]["id"], json!("w1"));
        assert_eq!(arr[0]["agentId"], json!("agent-1"), "first anchor's binding survives");
        assert_eq!(doc["activeAnchorId"], json!("w1"), "the dropped twin's id aliases");
    }

    /// Path collapse must respect the connection: the "same" path on two
    /// different hosts (or local vs. remote) is two different workspaces.
    /// Absent and null `connection` are both "local".
    #[test]
    fn same_path_on_a_different_host_is_not_collapsed() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[json!({ "op": "upsert", "anchor": { "id": "local1", "path": "/home/u/repo" } })],
        )
        .unwrap();
        // Same path over SSH: a distinct workspace — must survive, and the
        // setActive must land on it, not silently teleport to the local one.
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsert",
                        "anchor": { "id": "ssh1", "path": "/home/u/repo",
                                     "connection": { "host": "host2", "user": "u" } } }),
                json!({ "op": "setActive", "id": "ssh1" }),
            ],
        )
        .unwrap();
        assert_eq!(
            doc["anchors"].as_array().unwrap().len(),
            2,
            "local and host2 workspaces at the same path must both survive: {doc}"
        );
        assert_eq!(doc["activeAnchorId"], json!("ssh1"));

        // Same path AND same connection still collapses...
        apply_ops(
            &mut doc,
            &[json!({ "op": "upsert",
                      "anchor": { "id": "ssh2", "path": "/home/u/repo",
                                   "connection": { "host": "host2", "user": "u" } } })],
        )
        .unwrap();
        assert_eq!(doc["anchors"].as_array().unwrap().len(), 2);
        // ...and an explicit null connection is the same identity as absent.
        apply_ops(
            &mut doc,
            &[json!({ "op": "upsert",
                      "anchor": { "id": "local2", "path": "/home/u/repo",
                                   "connection": null } })],
        )
        .unwrap();
        assert_eq!(doc["anchors"].as_array().unwrap().len(), 2);
    }

    /// When an upsert collapses onto an existing anchor, the minting client
    /// keeps referencing its dead id (conversation keys, later patches) — so
    /// the apply response must report the batch's aliases for the client to
    /// remap. A batch with no collapse reports an empty map.
    #[test]
    fn the_apply_response_reports_batch_aliases() {
        let dir = tmp_dir("aliases");
        let store = AnchorStore::new(dir.join("anchors.json"));
        let clean = store
            .apply(&[json!({ "op": "upsert",
                             "anchor": { "id": "w1", "path": "/p", "agentId": "agent-1" } })])
            .unwrap();
        assert_eq!(clean["aliases"], json!({}));

        let doc = store
            .apply(&[json!({ "op": "upsert", "anchor": { "id": "w2", "path": "/p" } })])
            .unwrap();
        assert_eq!(
            doc["aliases"],
            json!({ "w2": "w1" }),
            "the losing client must learn its minted id was collapsed: {doc}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Valid JSON that is not an object (`[]`, `3`) must take the same
    /// preserve-and-report path as unparseable bytes — not panic later when
    /// the store indexes into it while holding the mutex.
    #[test]
    fn non_object_json_is_treated_as_corrupt() {
        let dir = tmp_dir("nonobject");
        let path = dir.join("anchors.json");
        std::fs::write(&path, "[]").unwrap();

        let store = AnchorStore::new(path.clone());
        let loaded = store.load().unwrap();
        assert!(loaded.get("loadError").is_some(), "non-object doc must carry loadError");
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().starts_with("anchors.json.corrupt-")));
        // And the store stays usable.
        let doc = store.apply(&[json!({ "op": "upsert", "anchor": anchor("fresh") })]).unwrap();
        assert_eq!(doc["anchors"][0]["id"], json!("fresh"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The op vocabulary the frontend relies on: upsert replaces by id, patch
    /// merges fields, remove drops ids and a dangling active id heals.
    #[test]
    fn apply_ops_upsert_patch_remove_set_active() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsert", "anchor": anchor("a1") }),
                json!({ "op": "upsert", "anchor": anchor("a2") }),
                json!({ "op": "setActive", "id": "a2" }),
                json!({ "op": "patch", "id": "a1", "patch": { "agentId": "agent-9" } }),
            ],
        )
        .unwrap();
        assert_eq!(doc["anchors"][0]["agentId"], json!("agent-9"));
        assert_eq!(doc["anchors"][0]["path"], json!("/w/a1")); // patch merges, not replaces
        assert_eq!(doc["activeAnchorId"], json!("a2"));

        // Patching an id someone else removed is a no-op, not an error.
        apply_ops(&mut doc, &[json!({ "op": "patch", "id": "gone", "patch": { "x": 1 } })])
            .unwrap();

        // Removing the active anchor heals activeAnchorId to a survivor.
        apply_ops(&mut doc, &[json!({ "op": "remove", "ids": ["a2"] })]).unwrap();
        assert_eq!(doc["activeAnchorId"], json!("a1"));
        apply_ops(&mut doc, &[json!({ "op": "remove", "ids": ["a1"] })]).unwrap();
        assert_eq!(doc["activeAnchorId"], json!(null));

        assert!(apply_ops(&mut doc, &[json!({ "op": "explode" })]).is_err());
    }
}
