// Persistence for anchored workspaces. A single JSON blob in the app config
// dir holds the anchor list + the active anchor id — including each anchor's
// detached-agent binding (`agentId`), the only handle that can ever find
// again an agent process that outlives the app. That makes this file the one
// piece of state whose loss orphans running processes, so the backend owns it:
//
//  - the doc lives in one in-process store (AnchorStore) behind a mutex, so
//    every surface (GUI webview + serve-web browsers via web/dispatch) goes
//    through the same serialized path;
//  - clients mutate via `anchors_apply` ops (upsert / patch / remove / move /
//    setActive, upsertServer / removeServer for the saved remote servers the
//    titlebar's server menu lists, setLocation for the location selected
//    there — "local" or a server's key — so standing in No project on a
//    server survives a restart, trustForge for the Spaces forges Open in
//    term.hut may open from, and nameServer for this device's display names
//    of its servers and of itself, `serverNames`) instead of writing whole
//    blobs, so two
//    clients' changes interleave instead of last-writer-wins clobbering each
//    other;
//  - every change is persisted durably (hut_core::atomic: unique temp,
//    fsync, rename, directory fsync) so a crash mid-save can't leave a
//    half-written file, and the replaced file is kept as anchors.json.bak,
//    which a load falls back to when the main file is empty or corrupt;
//  - a corrupt file is never silently replaced: the bytes are preserved as
//    anchors.json.corrupt-<ts> and the load result carries a `loadError` the
//    frontend surfaces, distinguishable from a clean missing-file default;
//  - each successful mutation broadcasts `anchors://changed` (doc + rev) via
//    web::emit_all so every client converges on the same state;
//  - anchors and servers a removed feature left behind are dropped as the
//    doc loads (`drop_removed_peer_anchors`, `drop_removed_space_servers`,
//    `drop_this_mac`), and the next save persists that.
//
// The frontend still owns the anchor schema (Anchor { id, path,
// lastSessionId, agentId, permMode, parentId?, connection? }); the ops here
// only address anchors by `id` and never interpret the rest.

use hut_core::sync::LockExt;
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
///    missing-file case — unless anchors.json.bak (the previous save) is a
///    good document, which is then returned instead, still carrying the
///    `loadError` (with `restored: true`) so the frontend says so;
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
            // The last good save (persist_doc keeps it) beats starting over:
            // a power loss can leave the renamed file empty, and the previous
            // version is one save behind at worst.
            if let Some(mut doc) = read_backup(path) {
                eprintln!("[anchors] anchors.json was corrupt ({e}); restored the previous save from anchors.json.bak");
                doc["loadError"] = json!({
                    "message": format!("anchors.json was corrupt ({e}); the previous save was restored"),
                    "backup": backup.to_string_lossy(),
                    "restored": true,
                });
                return Ok(doc);
            }
            let mut doc = default_doc();
            doc["loadError"] = json!({
                "message": format!("anchors.json was corrupt: {e}"),
                "backup": backup.to_string_lossy(),
            });
            Ok(doc)
        }
    }
}

/// anchors.json.bak when it holds a JSON object; anything else is no backup.
fn read_backup(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(hut_core::atomic::backup_path(path)).ok()?;
    serde_json::from_str::<Value>(&text).ok().filter(Value::is_object)
}

/// Drop the workspaces device pairing left behind (owner decision
/// 2026-09-26: pairing is removed). An anchor whose `connection` is
/// `{kind:"peer", …}` named a paired device, or was mirrored from one; none
/// can be opened any more, so it goes, with any anchor whose `parentId` is
/// one that went. An `activeAnchorId` naming a dropped anchor becomes null.
/// Local and SSH anchors are left exactly as they are. Returns the one log
/// line saying how many were dropped (`[anchors] …`, which the store prints
/// when it loads the document), or `None` when nothing was.
pub(crate) fn drop_removed_peer_anchors(doc: &mut Value) -> Option<String> {
    let anchors = doc.get_mut("anchors")?.as_array_mut()?;
    let on_device = |a: &Value| a["connection"]["kind"].as_str() == Some("peer");
    let mut dropped: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut count = 0;
    // To a fixed point: a worktree of a worktree of a device's workspace
    // goes too, wherever it sits in the list.
    loop {
        let before = anchors.len();
        anchors.retain(|a| {
            let parent_dropped = a["parentId"].as_str().is_some_and(|p| dropped.contains(p));
            if !on_device(a) && !parent_dropped {
                return true;
            }
            if let Some(id) = a["id"].as_str() {
                dropped.insert(id.to_string());
            }
            false
        });
        if anchors.len() == before {
            break;
        }
        count += before - anchors.len();
    }
    if count == 0 {
        return None;
    }
    let active = doc.get("activeAnchorId").and_then(Value::as_str);
    if active.is_some_and(|id| dropped.contains(id)) {
        doc["activeAnchorId"] = Value::Null;
    }
    Some(format!(
        "[anchors] dropped {count} workspace(s) on paired devices: device pairing was removed"
    ))
}

/// Drop the servers Open in term.hut saved for a Spaces space (`kind:
/// "space"`): spaces are gone, and Open in term.hut clones to this computer
/// now. A `location` naming one goes back to this machine. Workspaces on
/// them stay, like any on a server that is no longer saved. Returns the log
/// line, or `None` when there were none.
pub(crate) fn drop_removed_space_servers(doc: &mut Value) -> Option<String> {
    let servers = doc.get_mut("servers")?.as_array_mut()?;
    let mut dropped = Vec::new();
    servers.retain(|s| {
        let space = s["kind"].as_str() == Some("space");
        if space {
            dropped.push(server_key(s));
        }
        !space
    });
    if dropped.is_empty() {
        return None;
    }
    if doc.get("location").and_then(Value::as_str).is_some_and(|l| dropped.iter().any(|k| k == l)) {
        doc["location"] = json!("local");
    }
    Some(format!("[anchors] dropped {} Spaces space server(s): spaces were removed", dropped.len()))
}

/// Drop This Mac (remote::this_mac), which the iPad app could save as a server
/// while it ran on a Mac: its server, name and projects, and the active
/// project or `location` when that was there. Only while no build has it.
/// Returns the log line, or `None` when there was nothing of it.
pub(crate) fn drop_this_mac(doc: &mut Value) -> Option<String> {
    if crate::remote::this_mac::available() {
        return None;
    }
    let host = |v: &Value| v["host"].as_str().is_some_and(|h| h.eq_ignore_ascii_case(crate::remote::this_mac::HOST));
    let key = server_key(&json!({ "host": crate::remote::this_mac::HOST }));
    let before = doc.clone();
    if let Some(servers) = doc.get_mut("servers").and_then(Value::as_array_mut) {
        servers.retain(|s| !host(s));
    }
    if let Some(names) = doc.get_mut("serverNames").and_then(Value::as_object_mut) {
        names.remove(&key);
    }
    let mut gone = Vec::new();
    if let Some(anchors) = doc.get_mut("anchors").and_then(Value::as_array_mut) {
        anchors.retain(|a| {
            let on_it = host(&a["connection"]);
            if on_it {
                gone.push(a["id"].clone());
            }
            !on_it
        });
    }
    if doc.get("activeAnchorId").is_some_and(|id| gone.contains(id)) {
        doc["activeAnchorId"] = Value::Null;
    }
    if doc.get("location").and_then(Value::as_str) == Some(key.as_str()) {
        doc["location"] = json!("local");
    }
    (*doc != before).then(|| format!("[anchors] dropped This Mac and {} project(s) on it: the iPad app no longer has it", gone.len()))
}

/// Write the doc pretty-printed, durably (`hut_core::atomic`: a temp name
/// unique to this write, fsync, rename, directory fsync), so a crash
/// mid-save, a power loss or any concurrent reader can never see a
/// half-written anchors.json. The file being replaced is kept as
/// anchors.json.bak first: the copy `load_doc` falls back to when the main
/// file turns out empty or corrupt.
fn persist_doc(path: &Path, doc: &Value) -> Result<(), String> {
    let s = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    hut_core::atomic::write_keeping_backup(path, s.as_bytes(), None).map_err(|e| e.to_string())
}

/// A saved server's identity: the connection-pool key (`SshConn::key()`,
/// mirrored by the frontend's connKey), defaults spelled out, so
/// `{host}` and `{host, port: null}` are one server.
fn server_key(s: &Value) -> String {
    format!(
        "{}@{}:{}",
        s.get("user").and_then(|u| u.as_str()).unwrap_or(""),
        s.get("host").and_then(|h| h.as_str()).unwrap_or(""),
        s.get("port").and_then(|p| p.as_u64()).unwrap_or(0),
    )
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
            // Reorder (the project menu lists anchors in doc order): `id`
            // lands just before `before`, or last when `before` is null or
            // gone. An id another client already removed is dropped
            // silently, like a patch.
            "move" => {
                let id = op.get("id").and_then(|i| i.as_str()).ok_or("move: missing id")?;
                let id = alias.get(id).cloned().unwrap_or_else(|| id.to_string());
                let before = op
                    .get("before")
                    .and_then(|b| b.as_str())
                    .map(|b| alias.get(b).cloned().unwrap_or_else(|| b.to_string()));
                if before.as_deref() == Some(id.as_str()) {
                    continue;
                }
                let arr = doc["anchors"].as_array_mut().unwrap();
                let Some(from) = arr.iter().position(|a| a["id"].as_str() == Some(&id)) else {
                    continue;
                };
                let anchor = arr.remove(from);
                let to = before
                    .and_then(|b| arr.iter().position(|a| a["id"].as_str() == Some(&b)))
                    .unwrap_or(arr.len());
                arr.insert(to, anchor);
            }
            "setActive" => {
                let mut id = op.get("id").cloned().unwrap_or(Value::Null);
                if let Some(target) = id.as_str().and_then(|i| alias.get(i)) {
                    id = Value::String(target.clone());
                }
                doc["activeAnchorId"] = id;
            }
            "upsertServer" | "removeServer" => {
                let server = op
                    .get("server")
                    .filter(|s| s.get("host").and_then(|h| h.as_str()).is_some())
                    .cloned()
                    .ok_or(format!("{kind}: missing server host"))?;
                if !doc.get("servers").map(|s| s.is_array()).unwrap_or(false) {
                    doc["servers"] = json!([]);
                }
                let key = server_key(&server);
                let arr = doc["servers"].as_array_mut().unwrap();
                let slot = arr.iter().position(|s| server_key(s) == key);
                match (kind, slot) {
                    // Field by field: whatever else was saved about a server
                    // survives a re-save with only the connection, which is
                    // what opening a project on it sends.
                    ("upsertServer", Some(i)) => match (arr[i].as_object_mut(), server) {
                        (Some(saved), Value::Object(fields)) => saved.extend(fields),
                        (_, server) => arr[i] = server,
                    },
                    ("upsertServer", None) => arr.push(server),
                    (_, Some(i)) => {
                        arr.remove(i);
                    }
                    (_, None) => {}
                }
                // A restart must never land on a server that is gone: the
                // location it named goes back to this machine.
                if kind == "removeServer" && doc.get("location").and_then(Value::as_str) == Some(&key) {
                    doc["location"] = json!("local");
                }
                // Nor keep a name for it: connecting to it again starts over.
                if kind == "removeServer" {
                    if let Some(names) = doc.get_mut("serverNames").and_then(Value::as_object_mut) {
                        names.remove(&key);
                    }
                }
            }
            // A display name for a server, kept on this device only (the
            // server object itself is passed verbatim as a project's
            // `connection`, so a name can't ride in it). `server` is a
            // descriptor, keyed like the servers are, or "local" for this
            // machine (no server key is without its `@`). An empty name
            // clears it.
            "nameServer" => {
                let key = match op.get("server") {
                    Some(Value::String(s)) if s == "local" => s.clone(),
                    Some(s) if s.get("host").and_then(Value::as_str).is_some() => server_key(s),
                    _ => return Err("nameServer: server must be a descriptor or \"local\"".into()),
                };
                let name = op
                    .get("name")
                    .filter(|n| n.is_string() || n.is_null())
                    .ok_or("nameServer: name must be a string or null")?
                    .as_str()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !doc.get("serverNames").map(|s| s.is_object()).unwrap_or(false) {
                    doc["serverNames"] = json!({});
                }
                let names = doc["serverNames"].as_object_mut().unwrap();
                if name.is_empty() {
                    names.remove(&key);
                } else {
                    names.insert(key, json!(name));
                }
            }
            "trustForge" => {
                let forge = op
                    .get("forge")
                    .and_then(Value::as_str)
                    .ok_or("trustForge: forge must be a string")?
                    .to_string();
                if !doc.get("trustedForges").map(|s| s.is_array()).unwrap_or(false) {
                    doc["trustedForges"] = json!([]);
                }
                let arr = doc["trustedForges"].as_array_mut().unwrap();
                if !arr.iter().any(|f| f.as_str() == Some(&forge)) {
                    arr.push(json!(forge));
                }
            }
            "setLocation" => {
                let location = op
                    .get("location")
                    .filter(|l| l.is_string() || l.is_null())
                    .cloned()
                    .ok_or("setLocation: location must be a string or null")?;
                doc["location"] = location;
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
            let dropped = [drop_removed_peer_anchors(&mut doc), drop_removed_space_servers(&mut doc), drop_this_mac(&mut doc)];
            for line in dropped.into_iter().flatten() {
                eprintln!("{line}");
            }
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
        let mut guard = self.inner.lock_unpoisoned();
        let st = self.ensure_loaded(&mut guard)?;
        Ok(Self::response(st))
    }

    /// Apply a mutation batch, persist atomically, and return the new
    /// authoritative doc (+ bumped rev). Serialized with every other load /
    /// apply, so concurrent clients' batches interleave whole — neither is
    /// lost. Raw seam: paths are applied as given. Production traffic all
    /// flows through `apply_checked`; the durability tests drive this seam
    /// directly so they can use synthetic paths.
    #[cfg(test)]
    pub fn apply(&self, ops: &[Value]) -> Result<Value, String> {
        self.commit(ops, false, None)
    }

    /// Like `apply`, but every LOCAL anchor path in the batch is expanded /
    /// validated / normalized first (see `resolve_local_dir_path`), under the
    /// same lock and against the same doc the ops will apply to. This is the
    /// path the `anchors_apply` command takes, so every client — GUI webview
    /// and serve-web browsers alike — gets the same treatment and the
    /// path-identity collapse only ever sees canonical spellings.
    pub fn apply_checked(&self, ops: &[Value], home: Option<&Path>) -> Result<Value, String> {
        self.commit(ops, true, home)
    }

    fn commit(&self, ops: &[Value], check: bool, home: Option<&Path>) -> Result<Value, String> {
        let mut guard = self.inner.lock_unpoisoned();
        let st = self.ensure_loaded(&mut guard)?;
        let mut checked;
        let ops: &[Value] = if check {
            checked = ops.to_vec();
            // A bad path fails the whole batch here, before anything applies.
            normalize_local_ops(&st.doc, &mut checked, home)?;
            &checked
        } else {
            ops
        };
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

/// Lexical cleanup of an absolute path (`hut_core::fs::lexical_abs`).
///
/// Shared with main.rs, which needs it for paths that aren't directories:
/// `th ./src/main.rs` must anchor and title itself the same as the file the
/// tree would have opened, not carry a stray `.` component around forever.
pub(crate) use hut_core::fs::lexical_abs;

/// Expand / validate / normalize a LOCAL anchor path
/// (`hut_core::fs::resolve_dir`).
pub(crate) fn resolve_local_dir_path(raw: &str, home: Option<&Path>) -> Result<String, String> {
    hut_core::fs::resolve_dir(raw, home).map_err(|e| e.to_string())
}

/// The server user's home directory, for `~` expansion of local anchors.
fn local_home() -> Option<PathBuf> {
    #[cfg(windows)]
    let var = "USERPROFILE";
    #[cfg(not(windows))]
    let var = "HOME";
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// True if this anchor value is local (no connection, or an explicit null —
/// the same identity rule the upsert collapse uses).
fn is_local(anchor: &Value) -> bool {
    anchor.get("connection").map(|c| c.is_null()).unwrap_or(true)
}

/// Rewrite every LOCAL anchor path in an op batch through
/// `resolve_local_dir_path`. Upserts carry the anchor inline; a `patch` that
/// retargets `path` is resolved against the anchor it addresses (from the doc,
/// or an earlier upsert in this same batch) so only local anchors are touched
/// — remote (SSH) paths belong to another filesystem and pass through
/// verbatim. Any bad path fails the whole batch, which `apply` already
/// guarantees stores nothing.
fn normalize_local_ops(doc: &Value, ops: &mut [Value], home: Option<&Path>) -> Result<(), String> {
    // Locality of anchors upserted earlier in this batch (a later patch may
    // address them before the doc has ever seen the id).
    let mut batch_local: std::collections::HashMap<String, bool> = Default::default();
    for op in ops.iter_mut() {
        match op.get("op").and_then(|o| o.as_str()).unwrap_or("") {
            "upsert" => {
                let Some(anchor) = op.get_mut("anchor") else { continue };
                if let Some(id) = anchor.get("id").and_then(|i| i.as_str()) {
                    batch_local.insert(id.to_string(), is_local(anchor));
                }
                if !is_local(anchor) {
                    continue;
                }
                if let Some(path) = anchor.get("path").and_then(|p| p.as_str()) {
                    anchor["path"] = json!(resolve_local_dir_path(path, home)?);
                }
            }
            "patch" => {
                let Some(id) = op.get("id").and_then(|i| i.as_str()) else { continue };
                let target_local = batch_local.get(id).copied().or_else(|| {
                    doc.get("anchors")?
                        .as_array()?
                        .iter()
                        .find(|a| a["id"].as_str() == Some(id))
                        .map(is_local)
                });
                // Unknown id: the patch will be dropped by apply_ops anyway.
                if target_local != Some(true) {
                    continue;
                }
                let Some(patch) = op.get_mut("patch") else { continue };
                if let Some(path) = patch.get("path").and_then(|p| p.as_str()) {
                    patch["path"] = json!(resolve_local_dir_path(path, home)?);
                }
            }
            _ => {}
        }
    }
    Ok(())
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
    let home = local_home();
    let doc = store(&app)?.apply_checked(&ops, home.as_deref())?;
    crate::web::emit_all(&app, "anchors://changed", doc.clone());
    Ok(doc)
}

/// Expand/validate a typed local folder path without storing anything: the
/// serve-web "Add folder" prompt resolves what the user typed here first, so
/// a typo is rejected with a clear message before an anchor even exists —
/// the same contract sshModal gets from ssh_realpath. anchors_apply re-checks
/// on store regardless, so this is UX, not the safety boundary.
#[tauri::command(async)]
pub fn resolve_local_dir(path: String) -> Result<String, String> {
    resolve_local_dir_path(&path, local_home().as_deref())
}

// These tests pin the durability contract for anchors.json — the file holding
// every workspace and detached-agent binding, i.e. the only way back to
// agent processes that keep running when the app is gone.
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

    /// The power-loss shape: a save's rename landed but its bytes didn't, so
    /// anchors.json is empty. The previous save (anchors.json.bak, kept by
    /// persist_doc) must come back instead of an empty project list, still
    /// flagged so the frontend can say what happened, and the next save
    /// must write a good file again.
    #[test]
    fn an_empty_anchors_json_falls_back_to_the_previous_save() {
        let dir = tmp_dir("emptybak");
        let path = dir.join("anchors.json");
        let store = AnchorStore::new(path.clone());
        store.apply(&[json!({ "op": "upsert", "anchor": anchor("one") })]).unwrap();
        store.apply(&[json!({ "op": "upsert", "anchor": anchor("two") })]).unwrap();
        let bak: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("anchors.json.bak")).unwrap()).unwrap();
        assert_eq!(bak["anchors"].as_array().unwrap().len(), 1, "the .bak is the save before the last");
        drop(store);

        std::fs::write(&path, b"").unwrap();
        let reopened = AnchorStore::new(path.clone());
        let doc = reopened.load().unwrap();
        let ids: Vec<&str> = doc["anchors"].as_array().unwrap().iter().filter_map(|a| a["id"].as_str()).collect();
        assert_eq!(ids, ["one"], "restored from the .bak, not the empty default: {doc}");
        assert_eq!(doc["loadError"]["restored"], json!(true));
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("anchors.json.corrupt-")));

        reopened.apply(&[json!({ "op": "upsert", "anchor": anchor("three") })]).unwrap();
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk["anchors"].as_array().unwrap().len(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A corrupt main file with a corrupt .bak still lands on the flagged
    /// default; a bad backup is never adopted.
    #[test]
    fn a_corrupt_backup_is_not_adopted() {
        let dir = tmp_dir("badbak");
        let path = dir.join("anchors.json");
        std::fs::write(&path, b"{").unwrap();
        std::fs::write(dir.join("anchors.json.bak"), b"[1]").unwrap();
        let doc = load_doc(&path).unwrap();
        assert_eq!(doc["anchors"], json!([]));
        assert!(doc["loadError"].get("restored").is_none());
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

        // A non-empty directory squatting on anchors.json makes the rename
        // in persist_doc fail (the store already holds the doc in memory).
        let good = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("squat"), b"x").unwrap();
        assert!(store.apply(&[json!({ "op": "upsert", "anchor": anchor("lost") })]).is_err());
        std::fs::remove_dir_all(&path).unwrap();
        std::fs::write(&path, good).unwrap();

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

    // --- Local anchor path expansion / validation / normalization ---
    // A serve-web browser has no native folder picker; the user *types* a path
    // ("~" is the prefilled default). Stored verbatim, a literal '~' local
    // anchor breaks the shell cwd, the file tree, and git — permanently, since
    // the anchor persists. The op seam (anchors_apply) is where every client's
    // mutations converge, so the expansion/validation lives there: the backend
    // (the machine the folder actually lives on) is authoritative for '~'.

    /// `~` and `~/...` expand against the server user's home directory;
    /// already-absolute paths pass through untouched.
    #[test]
    fn resolve_local_dir_expands_tilde_to_the_home_dir() {
        let home = tmp_dir("home-expand");
        std::fs::create_dir_all(home.join("sub")).unwrap();
        assert_eq!(
            resolve_local_dir_path("~", Some(&home)).unwrap(),
            home.to_string_lossy(),
            "bare '~' must expand to the server user's home dir"
        );
        assert_eq!(
            resolve_local_dir_path("~/sub", Some(&home)).unwrap(),
            home.join("sub").to_string_lossy(),
            "'~/sub' must expand under the home dir"
        );
        assert_eq!(
            resolve_local_dir_path(&home.join("sub").to_string_lossy(), Some(&home)).unwrap(),
            home.join("sub").to_string_lossy(),
            "absolute paths pass through unchanged"
        );
        std::fs::remove_dir_all(&home).ok();
    }

    /// Anything that can't name an existing directory on this machine must be
    /// rejected BEFORE it is stored: relative paths, missing dirs, plain
    /// files, `~user` forms, empty input, and `~` when no home dir is known.
    #[test]
    fn resolve_local_dir_rejects_relative_missing_and_file_paths() {
        let home = tmp_dir("home-reject");
        std::fs::write(home.join("file.txt"), "x").unwrap();
        assert!(
            resolve_local_dir_path("repos/x", Some(&home)).is_err(),
            "relative paths must be rejected"
        );
        assert!(
            resolve_local_dir_path("~/nope", Some(&home)).is_err(),
            "a directory that does not exist must be rejected"
        );
        assert!(
            resolve_local_dir_path(&home.join("file.txt").to_string_lossy(), Some(&home)).is_err(),
            "a plain file is not an anchorable directory"
        );
        assert!(
            resolve_local_dir_path("~otheruser/x", Some(&home)).is_err(),
            "~user expansion is not supported and must not be stored verbatim"
        );
        assert!(resolve_local_dir_path("", Some(&home)).is_err());
        assert!(resolve_local_dir_path("   ", Some(&home)).is_err());
        assert!(
            resolve_local_dir_path("~", None).is_err(),
            "'~' with no known home dir must error, not be stored literally"
        );
        std::fs::remove_dir_all(&home).ok();
    }

    /// Normalization: trailing slashes and `.`/`..` components collapse, so
    /// path-identity dedupe (upsert collapse) sees one canonical spelling.
    #[test]
    fn resolve_local_dir_normalizes_slashes_and_dot_components() {
        let home = tmp_dir("home-norm");
        std::fs::create_dir_all(home.join("sub")).unwrap();
        let want = home.join("sub").to_string_lossy().to_string();
        assert_eq!(resolve_local_dir_path("~/sub/", Some(&home)).unwrap(), want);
        assert_eq!(resolve_local_dir_path("~/./sub//", Some(&home)).unwrap(), want);
        assert_eq!(
            resolve_local_dir_path("~/sub/../sub", Some(&home)).unwrap(),
            want,
            "lexical `..` must resolve so dedupe can't be dodged"
        );
        std::fs::remove_dir_all(&home).ok();
    }

    /// The op seam: an upsert of a local anchor with a typed `~` path must
    /// store the expanded absolute path — this is exactly the serve-web
    /// "Add folder" prompt flow.
    #[test]
    fn apply_checked_stores_the_expanded_local_path() {
        let dir = tmp_dir("checked-expand");
        let home = tmp_dir("checked-expand-home");
        std::fs::create_dir_all(home.join("repos")).unwrap();
        let store = AnchorStore::new(dir.join("anchors.json"));
        let doc = store
            .apply_checked(
                &[json!({ "op": "upsert",
                          "anchor": { "id": "w1", "path": "~/repos", "agentId": null } })],
                Some(&home),
            )
            .unwrap();
        assert_eq!(
            doc["anchors"][0]["path"],
            json!(home.join("repos").to_string_lossy()),
            "a typed '~/repos' local anchor must be stored expanded, not verbatim: {doc}"
        );
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&home).ok();
    }

    /// A local anchor pointing at nothing must be rejected whole — no anchor
    /// stored, store and file untouched — so a typo in the web prompt can't
    /// persist a permanently broken workspace.
    #[test]
    fn apply_checked_rejects_a_local_anchor_at_a_missing_dir() {
        let dir = tmp_dir("checked-reject");
        let home = tmp_dir("checked-reject-home");
        let store = AnchorStore::new(dir.join("anchors.json"));
        let err = store.apply_checked(
            &[json!({ "op": "upsert", "anchor": { "id": "w1", "path": "~/nope" } })],
            Some(&home),
        );
        assert!(
            err.is_err(),
            "an upsert of a local anchor at a nonexistent dir must fail: {err:?}"
        );
        assert_eq!(
            store.load().unwrap()["anchors"],
            json!([]),
            "the rejected anchor must not be stored"
        );
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&home).ok();
    }

    /// Remote (SSH) anchors are somebody else's filesystem: their paths must
    /// pass through untouched (ssh_realpath / healTildePaths own those).
    #[test]
    fn apply_checked_leaves_remote_anchor_paths_alone() {
        let dir = tmp_dir("checked-remote");
        let home = tmp_dir("checked-remote-home");
        let store = AnchorStore::new(dir.join("anchors.json"));
        let doc = store
            .apply_checked(
                &[json!({ "op": "upsert",
                          "anchor": { "id": "s1", "path": "~",
                                       "connection": { "host": "h", "user": "u" } } })],
                Some(&home),
            )
            .unwrap();
        assert_eq!(doc["anchors"][0]["path"], json!("~"), "remote '~' is not ours to expand");
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&home).ok();
    }

    /// Canonicalized spellings must land on the path-identity collapse: a
    /// second client adding "~/repos/" while "<home>/repos" is already
    /// anchored must alias onto the existing anchor, not mint a twin.
    #[test]
    fn normalized_paths_collapse_onto_the_existing_anchor() {
        let dir = tmp_dir("checked-collapse");
        let home = tmp_dir("checked-collapse-home");
        std::fs::create_dir_all(home.join("repos")).unwrap();
        let store = AnchorStore::new(dir.join("anchors.json"));
        let abs = home.join("repos").to_string_lossy().to_string();
        store
            .apply_checked(
                &[json!({ "op": "upsert", "anchor": { "id": "w1", "path": abs } })],
                Some(&home),
            )
            .unwrap();
        let doc = store
            .apply_checked(
                &[json!({ "op": "upsert", "anchor": { "id": "w2", "path": "~/repos/" } })],
                Some(&home),
            )
            .unwrap();
        assert_eq!(
            doc["anchors"].as_array().unwrap().len(),
            1,
            "'~/repos/' and its absolute spelling are the same place: {doc}"
        );
        assert_eq!(doc["aliases"], json!({ "w2": "w1" }));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&home).ok();
    }

    /// `patch` is the other op that can write a path (healTildePaths sends
    /// them): a patch that retargets a LOCAL anchor's path gets the same
    /// expansion + validation, so no entry point stores a literal '~'.
    #[test]
    fn apply_checked_normalizes_a_patched_local_path() {
        let dir = tmp_dir("checked-patch");
        let home = tmp_dir("checked-patch-home");
        std::fs::create_dir_all(home.join("a")).unwrap();
        std::fs::create_dir_all(home.join("b")).unwrap();
        let store = AnchorStore::new(dir.join("anchors.json"));
        store
            .apply_checked(
                &[json!({ "op": "upsert", "anchor": { "id": "w1", "path": "~/a" } })],
                Some(&home),
            )
            .unwrap();
        let doc = store
            .apply_checked(
                &[json!({ "op": "patch", "id": "w1", "patch": { "path": "~/b/" } })],
                Some(&home),
            )
            .unwrap();
        assert_eq!(
            doc["anchors"][0]["path"],
            json!(home.join("b").to_string_lossy()),
            "a patched local path must be expanded/normalized too: {doc}"
        );
        // And patching it to a missing dir is rejected whole.
        assert!(store
            .apply_checked(
                &[json!({ "op": "patch", "id": "w1", "patch": { "path": "~/gone" } })],
                Some(&home),
            )
            .is_err());
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&home).ok();
    }

    // --- migration: device pairing removed (owner decision 2026-09-26) ---
    //
    // A user who paired devices has anchors whose `connection` is
    // `{kind:"peer", id}`: workspaces opened on a device, and the device's own
    // workspaces mirrored here (`origin`). They load without error, and go.

    /// A document as a user who had paired devices left it: a local
    /// workspace, an SSH one (one of them still carrying the legacy
    /// `peerId` decoration, which is inert), a workspace on a device with a
    /// worktree child, a mirrored one, and the active one on the device.
    fn doc_with_peer_anchors() -> Value {
        json!({
            "anchors": [
                { "id": "local", "path": "/w/local", "agentId": "ag_1", "permMode": "default" },
                { "id": "ssh", "path": "/srv/app", "connection": { "host": "box", "user": "me", "port": 2222 } },
                { "id": "ssh-legacy", "path": "/srv/old", "connection": { "host": "studio.local" }, "peerId": "peer-ab" },
                { "id": "dev", "path": "/Users/me/proj", "connection": { "kind": "peer", "id": "peer-ab" } },
                { "id": "dev-wt", "path": "/Users/me/proj/.worktrees/x", "parentId": "dev",
                  "connection": { "kind": "peer", "id": "peer-ab" } },
                { "id": "mirror", "path": "/Users/me/other", "origin": "peer-ab",
                  "connection": { "kind": "peer", "id": "peer-ab" } },
                { "id": "local-wt", "path": "/w/local/.worktrees/y", "parentId": "local" },
            ],
            "activeAnchorId": "dev",
        })
    }

    fn ids(doc: &Value) -> Vec<&str> {
        doc["anchors"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_devices_anchors_are_dropped_and_local_and_ssh_ones_kept_exactly() {
        let before = doc_with_peer_anchors();
        let mut doc = before.clone();
        let line = drop_removed_peer_anchors(&mut doc).expect("something was dropped, so one line says so");
        assert_eq!(ids(&doc), ["local", "ssh", "ssh-legacy", "local-wt"]);
        for kept in ["local", "ssh", "ssh-legacy", "local-wt"] {
            let find = |d: &Value| d["anchors"].as_array().unwrap().iter().find(|a| a["id"] == kept).cloned();
            assert_eq!(find(&doc), find(&before), "{kept} was changed");
        }
        assert_eq!(doc["activeAnchorId"], Value::Null, "the active anchor was on the device");
        assert!(line.starts_with("[anchors]") && !line.contains('\n'), "one log line: {line:?}");
        assert!(line.contains('3'), "it says how many went: {line:?}");
    }

    #[test]
    fn a_document_with_no_device_anchors_is_left_alone_and_logs_nothing() {
        let mut doc = doc_with_peer_anchors();
        doc["anchors"] = json!(doc["anchors"].as_array().unwrap()[..3].to_vec());
        doc["activeAnchorId"] = json!("ssh");
        let before = doc.clone();
        assert_eq!(drop_removed_peer_anchors(&mut doc), None);
        assert_eq!(doc, before);
    }

    #[test]
    fn an_active_anchor_that_stays_stays_active() {
        let mut doc = doc_with_peer_anchors();
        doc["activeAnchorId"] = json!("ssh");
        drop_removed_peer_anchors(&mut doc);
        assert_eq!(doc["activeAnchorId"], "ssh");
    }

    #[test]
    fn a_peer_connection_without_an_id_is_dropped_too() {
        let mut doc = json!({
            "anchors": [{ "id": "odd", "path": "/p", "connection": { "kind": "peer" } }, anchor("keep")],
            "activeAnchorId": null,
        });
        assert!(drop_removed_peer_anchors(&mut doc).is_some());
        assert_eq!(ids(&doc), ["keep"]);
    }

    /// A worktree carries no `connection` of its own when it was made from
    /// its parent's, and the list is not in parent order: a grandchild
    /// listed before the device workspace it descends from still goes, and
    /// so does the active id that named it.
    #[test]
    fn a_connectionless_grandchild_listed_before_its_device_parent_is_dropped() {
        let mut doc = json!({
            "anchors": [
                { "id": "gc", "path": "/Users/me/proj/.worktrees/x/.worktrees/y", "parentId": "wt" },
                { "id": "wt", "path": "/Users/me/proj/.worktrees/x", "parentId": "dev" },
                anchor("keep"),
                { "id": "dev", "path": "/Users/me/proj", "connection": { "kind": "peer", "id": "peer-ab" } },
            ],
            "activeAnchorId": "gc",
        });
        let line = drop_removed_peer_anchors(&mut doc).expect("the device's workspace and its worktrees went");
        assert_eq!(ids(&doc), ["keep"]);
        assert_eq!(doc["activeAnchorId"], Value::Null, "the active anchor was a device worktree's worktree");
        assert!(line.contains('3'), "it counts all three: {line:?}");
    }

    /// The store owns the load, so the migration happens there: an existing
    /// anchors.json with a device's anchors loads without a `loadError`, and
    /// the next change persists the document without them.
    #[test]
    fn the_store_loads_an_old_document_without_its_device_anchors() {
        let dir = tmp_dir("nopeer");
        let path = dir.join("anchors.json");
        std::fs::write(&path, serde_json::to_string_pretty(&doc_with_peer_anchors()).unwrap()).unwrap();
        let store = AnchorStore::new(path.clone());

        let loaded = store.load().expect("an old document loads");
        assert!(loaded.get("loadError").is_none(), "{loaded}");
        assert_eq!(ids(&loaded), ["local", "ssh", "ssh-legacy", "local-wt"]);
        assert_eq!(loaded["activeAnchorId"], Value::Null);
        let aside: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().filter(|e| e.file_name() != "anchors.json").collect();
        assert!(aside.is_empty(), "nothing was set aside as corrupt: {aside:?}");

        store.apply(&[json!({ "op": "setActive", "id": "ssh" })]).unwrap();
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(ids(&on_disk), ["local", "ssh", "ssh-legacy", "local-wt"], "the next save drops them for good");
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

    /// Saved remote servers (the project switcher's server groups): a server
    /// is logged into once and stays listed whether or not a project on it
    /// is open. Identity is the connection-pool key — user, host and port
    /// with the defaults spelled out — so re-saving the same server replaces
    /// it in place instead of listing it twice, and removal is by the same
    /// key. Anchors are untouched by either op.
    #[test]
    fn servers_upsert_by_key_and_remove_by_key() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsert", "anchor": anchor("a1") }),
                json!({ "op": "upsertServer", "server": { "host": "box", "user": "dev" } }),
                json!({ "op": "upsertServer", "server": { "host": "ci", "port": 2222 } }),
                // Same key as the first (port absent ≡ 0): replaced in place.
                json!({ "op": "upsertServer",
                        "server": { "host": "box", "user": "dev", "port": null } }),
            ],
        )
        .unwrap();
        let hosts: Vec<_> =
            doc["servers"].as_array().unwrap().iter().map(|s| s["host"].clone()).collect();
        assert_eq!(hosts, vec![json!("box"), json!("ci")]);

        apply_ops(
            &mut doc,
            &[json!({ "op": "removeServer", "server": { "host": "box", "user": "dev" } })],
        )
        .unwrap();
        assert_eq!(doc["servers"], json!([{ "host": "ci", "port": 2222 }]));
        assert_eq!(doc["anchors"].as_array().unwrap().len(), 1, "anchors are not servers");

        // A server without a host is malformed, and the batch fails whole.
        assert!(apply_ops(&mut doc, &[json!({ "op": "upsertServer", "server": {} })]).is_err());
        assert!(apply_ops(&mut doc, &[json!({ "op": "removeServer" })]).is_err());
    }

    /// This device's names for its servers and itself (`serverNames`): keyed
    /// like the servers (two descriptors of one key share a name; two
    /// addresses of one machine don't), "local" for this machine, trimmed,
    /// cleared by an empty name, and dropped with the server. A doc from
    /// before names loads and takes one.
    #[test]
    fn servers_are_named_by_key_and_lose_the_name_when_removed() {
        let mut doc = json!({ "anchors": [], "activeAnchorId": null,
                              "servers": [{ "host": "box", "user": "dev" }, { "host": "ci", "port": 2222 }] });
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "nameServer", "server": { "host": "box", "user": "dev", "port": null }, "name": "  Build box " }),
                json!({ "op": "nameServer", "server": { "host": "ci", "port": 2222 }, "name": "CI" }),
                json!({ "op": "nameServer", "server": "local", "name": "Studio" }),
            ],
        )
        .unwrap();
        assert_eq!(doc["serverNames"], json!({ "dev@box:0": "Build box", "@ci:2222": "CI", "local": "Studio" }));

        apply_ops(&mut doc, &[json!({ "op": "nameServer", "server": { "host": "ci", "port": 2222 }, "name": " " })]).unwrap();
        apply_ops(&mut doc, &[json!({ "op": "nameServer", "server": "local", "name": null })]).unwrap();
        assert_eq!(doc["serverNames"], json!({ "dev@box:0": "Build box" }));

        apply_ops(&mut doc, &[json!({ "op": "removeServer", "server": { "host": "box", "user": "dev" } })]).unwrap();
        assert_eq!(doc["serverNames"], json!({}));

        assert!(apply_ops(&mut doc, &[json!({ "op": "nameServer", "server": "elsewhere", "name": "x" })]).is_err());
        assert!(apply_ops(&mut doc, &[json!({ "op": "nameServer", "server": "local", "name": 7 })]).is_err());
        assert!(apply_ops(&mut doc, &[json!({ "op": "nameServer", "name": "x" })]).is_err());
    }

    /// A saved server re-saved with only its connection (a project opened
    /// on it) keeps whatever else was saved about it, and a field sent again
    /// replaces the old value.
    #[test]
    fn a_server_keeps_its_fields_when_saved_again_by_its_connection() {
        let mut doc = json!({ "anchors": [], "activeAnchorId": null,
                              "servers": [{ "host": "box", "user": "dev" }] });
        let server = json!({ "host": "s.example", "user": "me", "port": 2201, "note": "one" });
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsertServer", "server": server }),
                json!({ "op": "upsertServer", "server": { "host": "s.example", "user": "me", "port": 2201 } }),
            ],
        )
        .unwrap();
        assert_eq!(doc["servers"], json!([{ "host": "box", "user": "dev" }, server]));
        apply_ops(
            &mut doc,
            &[json!({ "op": "upsertServer",
                      "server": { "host": "s.example", "user": "me", "port": 2201, "note": "two" } })],
        )
        .unwrap();
        assert_eq!(doc["servers"][1]["note"], json!("two"));
    }

    /// The This Mac an iPad app on a Mac saved goes as the doc loads, with its
    /// name and projects; everything else stays as it was.
    #[test]
    fn a_saved_this_mac_is_dropped_with_all_that_was_on_it() {
        let mac = json!({ "host": "this-mac.invalid", "user": null, "port": null });
        let (kept, on_mac) = (anchor("a"), json!({ "id": "m", "path": "/Users/me/p", "connection": mac }));
        let mut doc = json!({ "anchors": [kept, on_mac], "activeAnchorId": "m", "location": "@this-mac.invalid:0",
                              "servers": [mac, { "host": "box", "user": "dev" }],
                              "serverNames": { "@this-mac.invalid:0": "Studio", "dev@box:0": "Box" } });
        let line = drop_this_mac(&mut doc).expect("it went");
        assert!(line.contains("1 project"), "{line}");
        assert_eq!(doc, json!({ "anchors": [anchor("a")], "activeAnchorId": null, "location": "local",
                                "servers": [{ "host": "box", "user": "dev" }], "serverNames": { "dev@box:0": "Box" } }));
        assert_eq!(drop_this_mac(&mut doc), None);
        assert_eq!(drop_this_mac(&mut json!({})), None);
    }

    /// The servers Open in term.hut saved for a hosted space go as the doc
    /// loads, taking the location with them when it named one; everything
    /// else stays as it was.
    #[test]
    fn space_servers_are_dropped_and_their_location_goes_local() {
        let space = json!({ "host": "s.example", "user": "space", "port": 22001, "kind": "space",
                            "forge": "https://s.example/", "label": "homelab's space" });
        let anchor = json!({ "id": "a", "path": "/home/space/r",
                             "connection": { "host": "s.example", "user": "space", "port": 22001 } });
        let mut doc = json!({ "anchors": [anchor], "activeAnchorId": "a", "location": "space@s.example:22001",
                              "servers": [{ "host": "box", "user": "dev" }, space] });
        let line = drop_removed_space_servers(&mut doc).expect("one went");
        assert!(line.contains("dropped 1"), "{line}");
        assert_eq!(doc["servers"], json!([{ "host": "box", "user": "dev" }]));
        assert_eq!(doc["location"], json!("local"));
        assert_eq!(doc["anchors"], json!([anchor]));
        let before = doc.clone();
        assert_eq!(drop_removed_space_servers(&mut doc), None);
        assert_eq!(doc, before);
        // Another location is left be.
        let mut doc = json!({ "location": "dev@box:0", "servers": [space] });
        drop_removed_space_servers(&mut doc);
        assert_eq!(doc["location"], json!("dev@box:0"));
    }

    /// The forges the user said yes to ("Open repositories from Spaces at
    /// <host>?"), remembered with the servers: each once, in order, and only
    /// strings.
    #[test]
    fn trusted_forges_are_remembered_once() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "trustForge", "forge": "https://s.example/" }),
                json!({ "op": "trustForge", "forge": "http://localhost:3000/" }),
                json!({ "op": "trustForge", "forge": "https://s.example/" }),
            ],
        )
        .unwrap();
        assert_eq!(doc["trustedForges"], json!(["https://s.example/", "http://localhost:3000/"]));
        assert!(apply_ops(&mut doc, &[json!({ "op": "trustForge", "forge": 7 })]).is_err());
        assert!(apply_ops(&mut doc, &[json!({ "op": "trustForge" })]).is_err());
    }

    /// The selected location (ui/src/locations.js): "local" or a server's
    /// key, stored so standing in No project on a server survives a restart.
    /// setLocation stores it verbatim (null reads as local); forgetting the
    /// server it names puts it back on local, so a restart never lands on a
    /// server that is gone. Anything but a string or null is malformed.
    #[test]
    fn set_location_stores_the_key_and_forgetting_its_server_resets_it() {
        let mut doc = default_doc();
        apply_ops(
            &mut doc,
            &[
                json!({ "op": "upsertServer", "server": { "host": "box", "user": "dev", "port": 22 } }),
                json!({ "op": "upsertServer", "server": { "host": "ci", "port": 2222 } }),
                json!({ "op": "setActive", "id": null }),
                json!({ "op": "setLocation", "location": "dev@box:22" }),
            ],
        )
        .unwrap();
        assert_eq!(doc["location"], json!("dev@box:22"));
        assert_eq!(doc["activeAnchorId"], json!(null), "a location is not a project");

        // Forgetting another server leaves it be; forgetting its own resets it.
        apply_ops(&mut doc, &[json!({ "op": "removeServer", "server": { "host": "ci", "port": 2222 } })])
            .unwrap();
        assert_eq!(doc["location"], json!("dev@box:22"));
        apply_ops(
            &mut doc,
            &[json!({ "op": "removeServer", "server": { "host": "box", "user": "dev", "port": 22 } })],
        )
        .unwrap();
        assert_eq!(doc["location"], json!("local"));

        apply_ops(&mut doc, &[json!({ "op": "setLocation", "location": null })]).unwrap();
        assert_eq!(doc["location"], json!(null));

        // Malformed, and the batch fails whole.
        assert!(apply_ops(&mut doc, &[json!({ "op": "setLocation", "location": 7 })]).is_err());
        assert!(apply_ops(&mut doc, &[json!({ "op": "setLocation" })]).is_err());
    }

    /// move reorders the doc (the project menu's order): `id` lands just
    /// before `before`, or last when `before` is null or names nothing. A
    /// removed id is a no-op, and a minted id that collapsed follows its alias.
    #[test]
    fn move_reorders_before_a_neighbour_or_last() {
        let mut doc = default_doc();
        let ids = |doc: &Value| -> Vec<String> {
            doc["anchors"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_string()).collect()
        };
        let ups: Vec<Value> = ["a", "b", "c", "d"].iter().map(|i| json!({ "op": "upsert", "anchor": anchor(i) })).collect();
        apply_ops(&mut doc, &ups).unwrap();

        apply_ops(&mut doc, &[json!({ "op": "move", "id": "d", "before": "b" })]).unwrap();
        assert_eq!(ids(&doc), ["a", "d", "b", "c"]);
        apply_ops(&mut doc, &[json!({ "op": "move", "id": "a", "before": null })]).unwrap();
        assert_eq!(ids(&doc), ["d", "b", "c", "a"]);
        apply_ops(&mut doc, &[json!({ "op": "move", "id": "b", "before": "gone" })]).unwrap();
        assert_eq!(ids(&doc), ["d", "c", "a", "b"]);
        apply_ops(&mut doc, &[json!({ "op": "move", "id": "gone", "before": "d" })]).unwrap();
        apply_ops(&mut doc, &[json!({ "op": "move", "id": "c", "before": "c" })]).unwrap();
        assert_eq!(ids(&doc), ["d", "c", "a", "b"]);

        // A twin upsert collapses onto "a"; a move by the minted id follows.
        let twin = json!({ "id": "minted", "path": "/w/a", "agentId": null });
        apply_ops(&mut doc, &[json!({ "op": "upsert", "anchor": twin }), json!({ "op": "move", "id": "minted", "before": "d" })])
            .unwrap();
        assert_eq!(ids(&doc), ["a", "d", "c", "b"]);

        assert!(apply_ops(&mut doc, &[json!({ "op": "move" })]).is_err());
    }
}
