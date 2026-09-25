// term.hut.workspace — one portable JSON file carrying configuration and
// folder setup, plus two-way subnet sync between term.hut instances.
//
// The document is `{"version":1,"name":…,"rev":<u64>,"origin":…}` plus any
// number of opaque top-level sections (folders, layout, ssh, prefs, sync, …).
// We deliberately know nothing about the sections: sync and persistence treat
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
// Discovery is mDNS (`_termhut._tcp.local.`). The TXT record carries `name`,
// the workspace name `ws`, the doc `rev`, our device `fp` (SPKI fingerprint)
// and `peerport` — the fingerprint is there so a discovered instance can be
// matched against the pairings store *before* any connection is attempted,
// which is what lets the transport below be chosen rather than negotiated.
//
// Both sides speak one frame over `--sync-port`:
//   {"type":"doc","rev":N,"origin":"…","doc":{…}}
// Either side sends its doc on connect and whenever the doc changes. Applying
// a frame that doesn't change the local doc broadcasts nothing — that's what
// keeps two live peers from ping-ponging the same doc forever.
//
// Transport and auth, two tiers on the one port:
//
// * PAIRED (the model to prefer). The instance's advertised `fp` matches a
//   pairing, so we dial mutual TLS with both certs pinned, and the sync frames
//   ride inside it. Authentication IS the pinned key exchange — no bearer token
//   is presented or expected, because a token that both machines must be told
//   is exactly the thing pairing replaces. Inbound, the accept loop tells the
//   two tiers apart by peeking one byte (0x16 = a TLS handshake record; a plain
//   WebSocket upgrade begins with an HTTP method letter), so the port keeps
//   speaking both without a second listener or a flag day.
//
// * UNPAIRED (legacy, unchanged, still works). A plain WebSocket, authenticated
//   by header `x-hut-token` equal to our `crate::cli::load_or_mint_token()`
//   value — unless we were started `--no-token`, in which case anything is
//   accepted. Two machines of the same user normally have *different* tokens,
//   so `workspace_subscribe` takes an optional token to present to the target;
//   when omitted we send our own, which is the shared-token setup (copy
//   `~/.term.hut/web/token` between machines) the serve-web docs describe. That
//   copy step is what pairing exists to abolish, but nothing here breaks for an
//   install that hasn't paired: the frames, the port and the LWW rule are
//   identical on both tiers. The one thing this tier is *not* is a fallback
//   for a paired name — `choose_tier` refuses the token dial when the store
//   knows the name but no advertisement proves the key, because a TXT record
//   is unauthenticated and "the paired peer, minus its key" is what a squatter
//   on the name looks like.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

const SERVICE_TYPE: &str = "_termhut._tcp.local.";
const FILE_NAME: &str = "term.hut.workspace";

/// Keeps this daemon off mDNS when set to `0`: nothing is advertised or
/// browsed, so a paired device is reached only at the address it was paired
/// at. A test hook: the two-daemon peer harness runs both daemons on one
/// machine, where each would otherwise discover the other at its LAN
/// address, and a dial prefers mDNS's answer over the recorded address,
/// going around any relay a test put there.
const MDNS_ENV: &str = "HUT_PEER_MDNS";

// --- state ------------------------------------------------------------------

/// Resolved-at-init configuration; None until `init` runs (plain GUI launch),
/// which is what makes every command safely refuse instead of guessing paths.
struct Cfg {
    /// Where the doc lives on disk; None when syncing purely in memory.
    path: Option<PathBuf>,
    /// Our origin name for rev stamping and mDNS.
    instance: String,
    /// Expected `x-hut-token`; None means `--no-token` (accept anything).
    token: Option<String>,
    /// Our device SPKI fingerprint, advertised in TXT so peers can match us
    /// against their pairings store before dialing. None on an install with no
    /// device identity yet — that instance simply advertises no `fp` and is
    /// only reachable on the legacy token tier.
    fingerprint: Option<String>,
}

/// A peer discovered via mDNS, keyed in the map by mDNS fullname.
#[derive(Clone)]
struct Peer {
    name: String,
    ip: String,
    port: u16,
    ws: String,
    /// The device fingerprint it advertises; empty for an instance too old (or
    /// too unconfigured) to have one. Empty never matches a pairing, which is
    /// precisely the "fall back to the token tier" signal.
    fingerprint: String,
    /// Where its peer RPC listener is (web::PEER_PORT unless it says otherwise).
    peer_port: u16,
    last_seen: u64,
}

impl Peer {
    /// Do two readings of the same instance say the same thing?
    ///
    /// `last_seen` is deliberately excluded: it is stamped from the clock on
    /// every resolve, so including it would make every re-announce a
    /// "change" — which is exactly the bug this exists to prevent. What
    /// clients render is name, address, port, workspace and key; when those
    /// match, there is nothing to tell anyone about.
    fn same_facts(&self, other: &Peer) -> bool {
        self.name == other.name
            && self.ip == other.ip
            && self.port == other.port
            && self.ws == other.ws
            && self.fingerprint == other.fingerprint
            && self.peer_port == other.peer_port
    }

    fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "ip": self.ip,
            "port": self.port,
            "ws": self.ws,
            "fingerprint": self.fingerprint,
            "peerPort": self.peer_port,
            "lastSeen": self.last_seen,
        })
    }
}

/// Where to reach a paired device's *RPC* listener (peer/route.rs dials this),
/// resolved from what mDNS has actually seen rather than from anything stored:
/// a laptop changes address between announcements, and the pairing is an
/// identity, not a location.
pub fn peer_addr_for_fingerprint(app: &AppHandle, fingerprint: &str) -> Option<(String, u16)> {
    let state = app.state::<WorkspaceState>();
    let peers = state.peers.lock().unwrap();
    peers
        .values()
        .find(|p| !p.fingerprint.is_empty() && p.fingerprint == fingerprint)
        .map(|p| (p.ip.clone(), p.peer_port))
}

/// Everything mDNS has seen, as JSON. The device pane's source for "what else
/// is on this network", and deliberately the same rows `workspace_peers`
/// serves — one discovery map, two readers, no chance of them disagreeing
/// about what is out there.
pub fn discovered(app: &AppHandle) -> Vec<Value> {
    let state = app.state::<WorkspaceState>();
    let peers = state.peers.lock().unwrap();
    peers.values().map(Peer::to_json).collect()
}

/// Advertising handle, kept so a doc change can refresh the TXT `rev`.
struct Mdns {
    daemon: mdns_sd::ServiceDaemon,
    instance: String,
    host: String,
    port: u16,
    /// Our own advertisement's fullname, so a rescan can skip it the same way
    /// the permanent browse thread does.
    fullname: String,
}

pub struct WorkspaceState {
    /// The live document (None until a workspace is loaded or synced in).
    pub inner: Mutex<Option<Value>>,
    cfg: Mutex<Option<Cfg>>,
    /// Highest rev observed anywhere (including docs we rejected), so a local
    /// bump always lands above everything we've seen.
    seen_rev: AtomicU64,
    peers: Mutex<HashMap<String, Peer>>,
    /// Active subscriptions by peer name; flipping the flag stops the task.
    subs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Fanout of serialized doc frames to every live sync connection.
    tx: broadcast::Sender<Arc<String>>,
    /// Keeps the file watcher alive (dropping it stops watching).
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    mdns: Mutex<Option<Mdns>>,
}

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
            cfg: Mutex::new(None),
            seen_rev: AtomicU64::new(0),
            peers: Mutex::new(HashMap::new()),
            subs: Mutex::new(HashMap::new()),
            tx: broadcast::channel(64).0,
            watcher: Mutex::new(None),
            mdns: Mutex::new(None),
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

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Write the doc pretty-printed via tmp+rename, so another instance watching
/// the same file (shared storage) can never read a half-written doc.
fn persist(path: &Path, doc: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// The frame we send peers for the current doc, if there is one.
fn current_frame(state: &WorkspaceState) -> Option<String> {
    let guard = state.inner.lock().unwrap();
    let doc = guard.as_ref()?;
    Some(
        json!({ "type": "doc", "rev": doc_rev(doc), "origin": doc_origin(doc), "doc": doc })
            .to_string(),
    )
}

/// Everything a doc change entails, from one place so no path forgets a step:
/// persist, tell the frontend, tell the peers, refresh the advertised rev.
/// `write_file` is false when the change *came from* the file — rewriting the
/// same bytes would only churn other watchers.
fn after_change(app: &AppHandle, doc: Value, write_file: bool) {
    let state = app.state::<WorkspaceState>();
    if write_file {
        let path = state.cfg.lock().unwrap().as_ref().and_then(|c| c.path.clone());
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
    let frame =
        json!({ "type": "doc", "rev": doc_rev(&doc), "origin": doc_origin(&doc), "doc": doc })
            .to_string();
    let _ = state.tx.send(Arc::new(frame));
    refresh_mdns(&state, &doc);
}

/// Apply an incoming doc under the LWW rule. Returns true when the local doc
/// actually changed (the caller then persists/broadcasts via after_change).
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
/// past everything seen, stamp our origin, persist and broadcast.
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

/// Merge a patch into the workspace (bumps rev, persists, broadcasts to peers).
#[tauri::command(async)]
pub fn workspace_update(
    app: AppHandle,
    _state: State<'_, WorkspaceState>,
    patch: Value,
) -> Result<Value, String> {
    let Value::Object(patch) = patch else { return Err("patch must be a JSON object".into()) };
    local_mutate(&app, patch, false)
}

/// Discovered peers advertising workspaces on the subnet.
#[tauri::command(async)]
pub fn workspace_peers(state: State<'_, WorkspaceState>) -> Vec<Value> {
    let mut peers: Vec<Value> =
        state.peers.lock().unwrap().values().map(Peer::to_json).collect();
    peers.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    peers
}

/// Subscribe to a peer's workspace by advertised name (two-way live sync,
/// reconnecting with backoff for as long as the subscription stands). `token`
/// is what we present to the target; None sends our own (see the auth note at
/// the top of this file).
#[tauri::command(async)]
pub fn workspace_subscribe(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    name: String,
    token: Option<String>,
) -> Result<(), String> {
    // The peer must be discovered before it can be subscribed to — the name is
    // the only address the caller has.
    if !state.peers.lock().unwrap().values().any(|p| p.name == name) {
        return Err(format!("no discovered peer named \"{name}\""));
    }
    let send_token = match token {
        Some(t) => t,
        None => state
            .cfg
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|c| c.token.clone())
            .ok_or("no local token to present; pass the peer's token")?,
    };

    // Re-subscribing to the same name replaces the old task.
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(old) = state.subs.lock().unwrap().insert(name.clone(), stop.clone()) {
        old.store(true, Ordering::SeqCst);
    }

    tauri::async_runtime::spawn(async move {
        let mut backoff = Duration::from_secs(1);
        while !stop.load(Ordering::SeqCst) {
            // Re-resolve on every attempt: the peer may have moved addresses
            // between announcements. EVERY record advertising the name is
            // collected, not whichever the map yields first — several can
            // carry it at once (a moved laptop's stale record, or an attacker
            // squatting on the name), and the tier choice below has to see
            // them all to prefer the one that can prove a pairing.
            let candidates: Vec<(String, u16, String)> = {
                let st = app.state::<WorkspaceState>();
                let peers = st.peers.lock().unwrap();
                peers
                    .values()
                    .filter(|p| p.name == name)
                    .map(|p| (p.ip.clone(), p.port, p.fingerprint.clone()))
                    .collect()
            };
            // Tier choice, made before a packet is sent, and re-made from the
            // live store on every attempt so a pairing added or revoked
            // mid-subscription takes effect on the next dial.
            let tier = choose_tier(
                candidates,
                &|fp| crate::peer::store::by_fingerprint(fp).is_some(),
                pairing_named(&name),
            );
            let outcome = match tier {
                None => Ok(()),
                Some(Tier::Paired { ip, port, fingerprint }) => {
                    match connect_peer_tls(&ip, port, &fingerprint).await {
                        Ok(ws) => {
                            backoff = Duration::from_secs(1);
                            run_conn(app.clone(), ws).await;
                            Ok(())
                        }
                        Err(e) => Err(e),
                    }
                }
                Some(Tier::Legacy { ip, port }) => {
                    match connect_peer(&ip, port, &send_token).await {
                        Ok(ws) => {
                            backoff = Duration::from_secs(1);
                            run_conn(app.clone(), ws).await;
                            Ok(())
                        }
                        Err(e) => Err(e),
                    }
                }
                Some(Tier::Refused(reason)) => Err(reason),
            };
            if let Err(e) = outcome {
                eprintln!("workspace: connect to {name} failed: {e}");
            }
            if stop.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    });
    Ok(())
}

/// What one subscription attempt is allowed to do on the wire.
enum Tier {
    /// Pinned mTLS to this address; the record advertised a paired key.
    Paired { ip: String, port: u16, fingerprint: String },
    /// The legacy token dial — permitted only for a name no pairing is known
    /// for, because it presents our bearer token to whoever answers.
    Legacy { ip: String, port: u16 },
    /// A pairing is known for this name but no current advertisement proves
    /// it. Refusing is the point: TXT records are unauthenticated, so "the
    /// paired peer, minus its fingerprint" is exactly what an attacker
    /// squatting on the name looks like, and downgrading would hand it the
    /// token that pairing exists to retire. The real peer re-announcing its
    /// key ends the refusal by itself.
    Refused(String),
}

/// The tier decision, pure so the downgrade refusal is testable: `candidates`
/// is every discovered record advertising the target name, `is_paired` wraps
/// the pairings store, `name_is_paired` says whether the store knows a peer by
/// this name at all (see `pairing_named`).
fn choose_tier(
    candidates: Vec<(String, u16, String)>,
    is_paired: &dyn Fn(&str) -> bool,
    name_is_paired: bool,
) -> Option<Tier> {
    // A record that can prove a pairing wins outright, whatever else is
    // advertised alongside it — this is also what makes the pick among
    // same-named records deterministic instead of map-order.
    if let Some((ip, port, fp)) =
        candidates.iter().find(|(_, _, fp)| !fp.is_empty() && is_paired(fp))
    {
        return Some(Tier::Paired { ip: ip.clone(), port: *port, fingerprint: fp.clone() });
    }
    if candidates.is_empty() {
        return None;
    }
    if name_is_paired {
        return Some(Tier::Refused(format!(
            "this is a paired workstation but {} advertises no paired key — refusing to fall \
             back to the token dial (unpair it to allow that)",
            candidates.first().map(|(ip, _, _)| ip.as_str()).unwrap_or_default()
        )));
    }
    let (ip, port, _) = candidates.into_iter().next().expect("checked non-empty");
    Some(Tier::Legacy { ip, port })
}

/// Whether the pairings store knows a peer by this advertised name. Best
/// effort by nature: `display_name` is set from the remote's `hostname -s` at
/// pairing time and the mDNS instance name defaults to the same, so in the
/// common case they agree — but the name is a label, renameable and never
/// authenticated, so a miss here only means the downgrade refusal cannot
/// trigger, never that anything is granted. An unreadable store reads as "no
/// pairings", the same direction store.rs's own shorthands take.
fn pairing_named(name: &str) -> bool {
    crate::peer::PairingStore::load()
        .and_then(|s| s.list())
        .map(|list| list.iter().any(|p| p.display_name == name))
        .unwrap_or(false)
}

// --- init -------------------------------------------------------------------

/// Called at startup when `th web --workspace/--sync` (or the GUI) enables it.
/// Safe with sync disabled: it just loads the file (if one was named) so
/// `workspace_load` has something to say.
pub fn init(app: AppHandle, opts: &crate::cli::WebOpts) {
    let state = app.state::<WorkspaceState>();
    if state.cfg.lock().unwrap().is_some() {
        return; // a second `th web` forwarded through single-instance
    }
    let sync = opts.sync_enabled();
    if !sync && opts.workspace.is_none() {
        return;
    }

    // --workspace may name a directory; syncing without a file gets the
    // default location so the doc survives restarts.
    let path: Option<PathBuf> = match &opts.workspace {
        Some(p) => {
            let p = PathBuf::from(p);
            Some(if p.is_dir() { p.join(FILE_NAME) } else { p })
        }
        None => std::env::var("HOME")
            .ok()
            .map(|h| PathBuf::from(h).join(".term.hut").join(FILE_NAME)),
    };

    let instance = opts.instance_name();
    let token = if opts.no_token { None } else { crate::cli::load_or_mint_token().ok() };

    // Load the file, or mint a minimal doc. An explicit --workspace that
    // doesn't exist yet is created on the spot; the implicit default path is
    // only written once something actually changes.
    let mut loaded: Option<Value> = None;
    if let Some(p) = &path {
        match std::fs::read_to_string(p) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(v) if v.is_object() => loaded = Some(v),
                _ => eprintln!("workspace: {} is not a JSON object — ignored", p.display()),
            },
            Err(_) => {
                let doc = minimal_doc(&instance);
                if opts.workspace.is_some() {
                    if let Some(dir) = p.parent() {
                        let _ = std::fs::create_dir_all(dir);
                    }
                    if let Err(e) = persist(p, &doc) {
                        eprintln!("workspace: cannot create {}: {e}", p.display());
                    }
                }
                loaded = Some(doc);
            }
        }
    }
    if let Some(doc) = &loaded {
        state.seen_rev.fetch_max(doc_rev(doc), Ordering::SeqCst);
    }
    *state.inner.lock().unwrap() = loaded;
    *state.cfg.lock().unwrap() = Some(Cfg {
        path: path.clone(),
        instance: instance.clone(),
        token: token.clone(),
        // Resolved once, at init: the device identity is long-lived, and an
        // install that has none simply advertises no `fp` and stays on the
        // legacy token tier.
        fingerprint: crate::peer::route::local_fingerprint().ok(),
    });

    if let Some(p) = path {
        start_watcher(&app, &state, p);
    }
    if sync {
        start_server(app.clone(), opts.sync_port, token);
        start_mdns(&app, &state, opts.sync_port, &instance);
    }
}

/// Advertise this device on the subnet and listen for others, whether or not
/// workspace sync is on.
///
/// mDNS is the *only* thing that resolves a pairing to an address:
/// `peer_addr_for_fingerprint` looks a pinned fingerprint up in the discovery
/// map this fills, and `peer_list` reports a device with no entry as offline.
/// Until now the map was filled only by `init`'s sync arm — and `sync_enabled`
/// is false unless `--sync`/`--workspace` is passed, which the way the app
/// actually runs (a plain `th web` under launchd) never is. So `init` returned
/// at its first line, nothing was ever advertised or browsed, and two devices
/// that had just paired successfully each showed the other as permanently
/// offline. Pairing was fine; there was simply nobody looking.
///
/// Presence is not sync. No doc is loaded, no file is watched, and no sync
/// server is bound — this only publishes who this device is (`fp`) and where
/// its peer RPC listener is (`peerport`), which is all the peer layer reads.
/// The advertised *service* port is still the sync port, because that is what
/// the record means; in presence-only mode nothing is listening on it, so a
/// legacy token-tier subscriber that dials it fails, exactly as it would have
/// against an install with sync switched off.
///
/// Idempotent, and a no-op when `init`'s sync arm already registered — one
/// mDNS daemon per process, whichever path got there first.
pub fn start_device_presence(app: &AppHandle, opts: &crate::cli::WebOpts) {
    let state = app.state::<WorkspaceState>();
    if state.mdns.lock().unwrap().is_some() {
        return; // sync already advertises us
    }
    let instance = opts.instance_name();
    {
        // `init` fills this in when it runs; in presence-only mode it bailed
        // before doing so, and `start_mdns` reads the fingerprint from here.
        // Nothing else is populated: a path would start a watcher, and a token
        // belongs to a sync server that isn't running.
        let mut cfg = state.cfg.lock().unwrap();
        if cfg.is_none() {
            *cfg = Some(Cfg {
                path: None,
                instance: instance.clone(),
                token: None,
                fingerprint: crate::peer::route::local_fingerprint().ok(),
            });
        }
    }
    start_mdns(app, &state, opts.sync_port, &instance);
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

// --- mDNS -------------------------------------------------------------------

/// mDNS instance labels can't carry dots (they'd read as name boundaries).
fn mdns_label(s: &str) -> String {
    let out: String =
        s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' }).collect();
    if out.is_empty() { "term-hut".into() } else { out }
}

/// The mDNS instance label to register under.
///
/// It has to be unique per *device*, and the workspace name alone is not:
/// pairing exists so two machines can share one workspace, and when they do,
/// both registered `<ws>._termhut._tcp.local.` — the same fullname. A browser
/// keys its discovery map by fullname, so the second machine to answer
/// overwrote the first, one machine's TXT `name` could be read beside the
/// other's address, and either one expiring removed the row for both. The
/// fingerprint suffix makes the collision impossible; the display name still
/// travels in TXT `name`, so nothing that reads a record ever sees this.
fn device_label(ws_name: &str, fingerprint: Option<&str>, instance: &str) -> String {
    let tag: String = fingerprint
        .map(|f| f.chars().filter(char::is_ascii_alphanumeric).take(8).collect())
        .filter(|t: &String| !t.is_empty())
        // No device identity yet: the instance name is the hostname, which is
        // the best per-device thing left.
        .unwrap_or_else(|| mdns_label(instance));
    format!("{}-{}", mdns_label(ws_name), tag)
}

/// The device fingerprint to advertise, or None while pairing is off.
///
/// One reader for both the initial registration and every re-announce, so the
/// two cannot disagree about whether this machine is offering itself for
/// pairing.
fn advertised_fingerprint(state: &WorkspaceState) -> Option<String> {
    if !crate::peer::gate::enabled() {
        return None;
    }
    state.cfg.lock().unwrap().as_ref().and_then(|c| c.fingerprint.clone())
}

/// The TXT record, from one place so the initial registration and every
/// re-announce carry the same key set. `fp`/`peerport` are what make a
/// discovered instance *pairable*: a browser of the peer list can match `fp`
/// against the pairings store and dial the RPC port, all before a single packet
/// of the peer protocol is sent. Omitting `fp` (no device identity yet) is a
/// legal, legacy-tier advertisement, not a broken one.
fn mdns_props(
    instance: &str,
    ws_name: &str,
    rev: u64,
    fingerprint: Option<&str>,
) -> Vec<(String, String)> {
    let mut props = vec![
        ("name".to_string(), instance.to_string()),
        ("ws".to_string(), ws_name.to_string()),
        ("rev".to_string(), rev.to_string()),
        ("peerport".to_string(), crate::web::peer_port().to_string()),
    ];
    if let Some(fp) = fingerprint {
        props.push(("fp".to_string(), fp.to_string()));
    }
    props
}

/// This machine's own IPv4 interface addresses, used only to break a tie
/// between the several a multi-homed device advertises.
fn local_v4s() -> Vec<std::net::Ipv4Addr> {
    if_addrs::get_if_addrs()
        .into_iter()
        .flatten()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.ip() {
            std::net::IpAddr::V4(v) => Some(v),
            _ => None,
        })
        .collect()
}

/// Which of a device's advertised addresses to show and dial.
///
/// `enable_addr_auto` makes every instance advertise *every* interface it has
/// — a VPN address, a Docker bridge, the real LAN one — and mdns-sd hands them
/// back as a set, so taking the first was taking an arbitrary one that changed
/// between polls. That is what made a row read as one machine's name beside an
/// address that reached something else (or nothing).
///
/// Two rules, in order: prefer an address on a subnet this machine is actually
/// on, then take the lowest. The second rule is what makes the pick *stable* —
/// the same device reads the same way on every refresh — which matters more
/// than which address wins when neither is local. Loopback, link-local and
/// unspecified addresses are never candidates: they are advertisements of a
/// path that cannot leave the other machine.
fn pick_addr(advertised: &[std::net::Ipv4Addr], local: &[std::net::Ipv4Addr]) -> Option<std::net::Ipv4Addr> {
    let mut addrs: Vec<std::net::Ipv4Addr> = advertised
        .iter()
        .copied()
        .filter(|a| !a.is_loopback() && !a.is_link_local() && !a.is_unspecified())
        .collect();
    addrs.sort();
    addrs.dedup();
    addrs
        .iter()
        .find(|a| local.iter().any(|l| l.octets()[..3] == a.octets()[..3]))
        .or_else(|| addrs.first())
        .copied()
}

/// Read one resolved service back into a Peer — the inverse of `mdns_props`,
/// and the only place TXT keys are interpreted. A record without an address is
/// not yet usable (mdns-sd resolves those separately), which is the one None.
fn peer_from_info(info: &mdns_sd::ServiceInfo) -> Option<Peer> {
    let advertised: Vec<std::net::Ipv4Addr> =
        info.get_addresses_v4().into_iter().filter_map(|a| a.to_string().parse().ok()).collect();
    let ip = pick_addr(&advertised, &local_v4s())?.to_string();
    let name = info.get_property_val_str("name").map(String::from).unwrap_or_else(|| {
        info.get_fullname().trim_end_matches(&format!(".{SERVICE_TYPE}")).to_string()
    });
    Some(Peer {
        name,
        ip,
        port: info.get_port(),
        ws: info.get_property_val_str("ws").unwrap_or("").to_string(),
        fingerprint: info.get_property_val_str("fp").unwrap_or("").to_string(),
        // An instance from before peer RPC advertises no port; assume the
        // default rather than dropping it — it is still a perfectly good sync
        // peer on the legacy tier, and a wrong guess only costs one refused
        // dial that degrades to SSH.
        peer_port: info
            .get_property_val_str("peerport")
            .and_then(|p| p.parse().ok())
            .unwrap_or(crate::web::PEER_PORT),
        last_seen: now_secs(),
    })
}

fn start_mdns(app: &AppHandle, state: &WorkspaceState, port: u16, instance: &str) {
    if std::env::var(MDNS_ENV).as_deref() == Ok("0") {
        return;
    }
    let daemon = match mdns_sd::ServiceDaemon::new() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("workspace: mdns unavailable: {e}");
            return;
        }
    };

    // Advertise under the workspace name when the doc carries one, else the
    // instance name — the advertised name is what workspace_subscribe takes.
    let ws_name = state
        .inner
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|d| d.get("name").and_then(|n| n.as_str()).map(String::from))
        .unwrap_or_else(|| instance.to_string());
    let rev = state.inner.lock().unwrap().as_ref().map(doc_rev).unwrap_or(0);
    // `fp` is the pairing half of this record, and pairing is an experiment
    // that ships off. Workspace sync legitimately advertises over the same
    // service type, so the advertisement stays — but without the fingerprint,
    // which is the only thing that makes an instance *pairable*: a browser
    // with no `fp` to match drops us from its discovered list by the same rule
    // that drops an instance too old to have a device identity. Sync is
    // unaffected; it keys on `name`/`ws`, never on `fp`.
    let fingerprint = advertised_fingerprint(state);
    let label = device_label(&ws_name, fingerprint.as_deref(), instance);
    let host = format!("{}.local.", mdns_label(instance));
    let props = mdns_props(instance, &ws_name, rev, fingerprint.as_deref());
    let info = match mdns_sd::ServiceInfo::new(SERVICE_TYPE, &label, &host, "", port, &props[..]) {
        Ok(i) => i.enable_addr_auto(),
        Err(e) => {
            eprintln!("workspace: mdns service info: {e}");
            return;
        }
    };
    let fullname = info.get_fullname().to_string();
    if let Err(e) = daemon.register(info) {
        eprintln!("workspace: mdns register failed: {e}");
    }

    let receiver = match daemon.browse(SERVICE_TYPE) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("workspace: mdns browse failed: {e}");
            return;
        }
    };
    *state.mdns.lock().unwrap() =
        Some(Mdns { daemon, instance: label, host, port, fullname: fullname.clone() });

    // Browse forever on a plain thread — the receiver blocks, and mdns-sd
    // hands events for the life of the daemon.
    let app = app.clone();
    std::thread::spawn(move || {
        while let Ok(event) = receiver.recv() {
            absorb(&app, event, &fullname);
        }
    });
}

/// Fold one browse event into the discovery map. Shared by the permanent
/// browse thread and `rescan`, so a manual refresh can never learn a record
/// differently from the way the app learned it in the background.
fn absorb(app: &AppHandle, event: mdns_sd::ServiceEvent, ours: &str) {
    match event {
        mdns_sd::ServiceEvent::ServiceResolved(info) => {
            if info.get_fullname() == ours {
                return; // ourselves
            }
            let Some(peer) = peer_from_info(&info) else { return };
            let st = app.state::<WorkspaceState>();
            // mDNS re-announces are constant and mostly say nothing new. Emit
            // only when the reading actually differs: `workspace://peers` now
            // has a subscriber that answers every event with an IPC round trip
            // and a pairing-store read (the titlebar's pairing pill), so a
            // "changed" event for unchanged data is not free the way it was
            // when nothing listened. The removal branch below has always been
            // guarded this way; this is the same discipline on the arrival
            // side, and the one `watch_liveness` already applies to the paired
            // table.
            let changed = {
                let mut peers = st.peers.lock().unwrap();
                let fullname = info.get_fullname().to_string();
                let changed = peers.get(&fullname).is_none_or(|prev| !prev.same_facts(&peer));
                peers.insert(fullname, peer);
                changed
            };
            if changed {
                emit_peers(app);
            }
        }
        mdns_sd::ServiceEvent::ServiceRemoved(_, fullname) => {
            let st = app.state::<WorkspaceState>();
            if st.peers.lock().unwrap().remove(&fullname).is_some() {
                emit_peers(app);
            }
        }
        _ => {}
    }
}

/// How long a manual rescan keeps listening for answers to its query.
const RESCAN_WINDOW: Duration = Duration::from_secs(6);

/// Throw the discovery map away and ask the network again.
///
/// The background browse is a subscription, not a query: it hears arrivals and
/// expiries, but an entry that went wrong — a record cached from before a
/// machine changed address, a device that left without announcing it — sits
/// there until mDNS decides to expire it, which can be minutes. A refresh
/// button is the honest answer to "this list is wrong", and it has to actually
/// re-ask rather than repaint the same map.
///
/// A fresh `browse` puts a query on the wire immediately; its receiver is
/// drained for a few seconds by the same `absorb` the permanent thread uses,
/// then dropped. The map is cleared first so anything that does *not* answer
/// is gone rather than merely re-confirmed.
pub fn rescan(app: &AppHandle) {
    {
        let state = app.state::<WorkspaceState>();
        state.peers.lock().unwrap().clear();
    }
    emit_peers(app);
    let (rx, ours) = {
        let state = app.state::<WorkspaceState>();
        let guard = state.mdns.lock().unwrap();
        let Some(m) = guard.as_ref() else { return };
        match m.daemon.browse(SERVICE_TYPE) {
            Ok(rx) => (rx, m.fullname.clone()),
            Err(e) => {
                eprintln!("workspace: mdns rescan failed: {e}");
                return;
            }
        }
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + RESCAN_WINDOW;
        loop {
            let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else {
                break;
            };
            match rx.recv_timeout(left) {
                Ok(event) => absorb(&app, event, &ours),
                Err(_) => break,
            }
        }
    });
}

/// Withdraw this machine from the network: unregister the advertisement, shut
/// the mDNS daemon down, and forget everything we had discovered.
///
/// The counterpart to `start_device_presence`, and what makes the pairing
/// experiment's OFF position honest — a switch that left us advertising, still
/// browsing, and still holding a peers map would be a switch that only hid a
/// pane. Discovery is a subscription; dropping the daemon is what ends it.
///
/// Safe to call when nothing is running: presence-only mode may never have
/// started a daemon, and a user can toggle the experiment off twice.
pub fn stop_device_presence(app: &AppHandle) {
    let state = app.state::<WorkspaceState>();
    if let Some(m) = state.mdns.lock().unwrap().take() {
        let _ = m.daemon.unregister(&m.fullname);
        let _ = m.daemon.shutdown();
    }
    // The map is a cache of what mDNS last saw. With the browse gone it can
    // only go stale, and a stale entry is what makes a pane claim a device is
    // out there when nothing is listening for it.
    state.peers.lock().unwrap().clear();
    emit_peers(app);
}

/// Re-announce with the doc's current rev in TXT, so browsers see how fresh a
/// peer's copy is before connecting. Best effort — the live sync exchanges
/// real revs regardless.
fn refresh_mdns(state: &WorkspaceState, doc: &Value) {
    let guard = state.mdns.lock().unwrap();
    let Some(m) = guard.as_ref() else { return };
    let cfg = state.cfg.lock().unwrap();
    let instance = cfg.as_ref().map(|c| c.instance.clone()).unwrap_or_default();
    drop(cfg);
    // Same rule on every re-announce, or a doc change would quietly put the
    // fingerprint back after the experiment was switched off.
    let fingerprint = advertised_fingerprint(state);
    let ws_name =
        doc.get("name").and_then(|n| n.as_str()).unwrap_or(&instance).to_string();
    let props = mdns_props(&instance, &ws_name, doc_rev(doc), fingerprint.as_deref());
    if let Ok(info) =
        mdns_sd::ServiceInfo::new(SERVICE_TYPE, &m.instance, &m.host, "", m.port, &props[..])
    {
        let _ = m.daemon.register(info.enable_addr_auto());
    }
}

fn emit_peers(app: &AppHandle) {
    let peers: Vec<Value> = {
        let st = app.state::<WorkspaceState>();
        let guard = st.peers.lock().unwrap();
        guard.values().map(Peer::to_json).collect()
    };
    crate::web::emit_all(app, "workspace://peers", json!(peers));
}

// --- sync transport ---------------------------------------------------------

/// The WebSocket sync server: dedicated thread + current_thread runtime +
/// accept loop, same shape as the IDE server (ide.rs). Every accepted peer
/// gets our doc, then lives in run_conn for the exchange.
fn start_server(app: AppHandle, port: u16, token: Option<String>) {
    let listener = match std::net::TcpListener::bind(("0.0.0.0", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("workspace: sync port {port} unavailable: {e}");
            return;
        }
    };
    if listener.set_nonblocking(true).is_err() {
        return;
    }
    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(rt) => rt,
            Err(e) => {
                eprintln!("workspace: sync runtime: {e}");
                return;
            }
        };
        rt.block_on(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            loop {
                let Ok((stream, _)) = listener.accept().await else { break };
                let app = app.clone();
                let expected = token.clone();
                tokio::spawn(async move {
                    // Which tier is this? One peeked byte decides: 0x16 is a
                    // TLS handshake record, and the legacy tier's first bytes
                    // are an HTTP request line ("GET …"), so the two can share
                    // the port with no flag day and no second listener. A peek
                    // (not a read) leaves the byte in place for whichever
                    // handshake actually runs.
                    let mut first = [0u8; 1];
                    if matches!(stream.peek(&mut first).await, Ok(1)) && first[0] == 0x16 {
                        // Paired tier: the pinned mTLS handshake IS the
                        // authentication — rustls refuses any client cert not
                        // in the pairings store, so there is no token to check
                        // and deliberately none accepted.
                        let Some(acceptor) = peer_acceptor() else { return };
                        let Ok(tls) = acceptor.accept(stream).await else { return };
                        let Ok(ws) = tokio_tungstenite::accept_async(tls).await else { return };
                        run_conn(app, ws).await;
                        return;
                    }
                    let check_auth = |req: &Request, resp: Response| {
                        // --no-token (expected None) accepts anything, same as
                        // serve-web's HTTP side.
                        let ok = match &expected {
                            None => true,
                            Some(t) => {
                                req.headers()
                                    .get("x-hut-token")
                                    .and_then(|v| v.to_str().ok())
                                    == Some(t.as_str())
                            }
                        };
                        if ok {
                            Ok(resp)
                        } else {
                            Err(ErrorResponse::new(Some("unauthorized".into())))
                        }
                    };
                    let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, check_auth).await
                    else {
                        return;
                    };
                    run_conn(app, ws).await;
                });
            }
        });
    });
}

/// A TLS acceptor for the paired tier, built per connection rather than once at
/// startup: a pairing completed a minute ago must be honored without restarting
/// the sync server. None when this install has no identity or no pairings yet —
/// then the paired tier does not exist and a stray TLS dial is simply dropped.
fn peer_acceptor() -> Option<tokio_rustls::TlsAcceptor> {
    crate::peer::route::server_tls().ok().map(tokio_rustls::TlsAcceptor::from)
}

/// Dial a *paired* peer's sync port over mutual TLS, both certs pinned. No
/// token rides this connection: possession of the pinned key is the whole
/// claim, which is the point of pairing.
async fn connect_peer_tls(
    ip: &str,
    port: u16,
    fingerprint: &str,
) -> Result<WebSocketStream<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>, String> {
    let id = crate::peer::identity::load_or_create()?;
    let cfg = Arc::new(crate::peer::tls::client_config(&id, &[fingerprint.to_string()])?);
    let tcp = tokio::net::TcpStream::connect((ip, port)).await.map_err(|e| e.to_string())?;
    // The pinned verifier authenticates the key, not the name; rustls still
    // wants a syntactically valid one (peer/route.rs presents the same).
    let name = rustls_pki_types::ServerName::try_from(crate::peer::tls::PEER_SERVER_NAME)
        .map_err(|e| e.to_string())?;
    let tls = tokio_rustls::TlsConnector::from(cfg)
        .connect(name, tcp)
        .await
        .map_err(|e| format!("peer TLS refused: {e}"))?;
    let (ws, _) = tokio_tungstenite::client_async(format!("ws://{ip}:{port}/"), tls)
        .await
        .map_err(|e| e.to_string())?;
    Ok(ws)
}

/// Dial an unpaired peer's sync port, presenting `token` as `x-hut-token`.
async fn connect_peer(
    ip: &str,
    port: u16,
    token: &str,
) -> Result<
    WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    String,
> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut req =
        format!("ws://{ip}:{port}/").into_client_request().map_err(|e| e.to_string())?;
    req.headers_mut().insert(
        "x-hut-token",
        token.parse().map_err(|_| "token is not a valid header value".to_string())?,
    );
    let (ws, _) = tokio_tungstenite::connect_async(req).await.map_err(|e| e.to_string())?;
    Ok(ws)
}

/// One live sync connection, either side of the dial: greet with our doc,
/// then relay — inbound frames apply LWW, local changes (via the broadcast
/// channel) flow out. Applying a frame that changes nothing broadcasts
/// nothing, which is what stops two peers echoing one doc back and forth.
async fn run_conn<S>(app: AppHandle, ws: WebSocketStream<S>)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut write, mut read) = ws.split();
    let mut rx = {
        let state = app.state::<WorkspaceState>();
        if let Some(frame) = current_frame(&state) {
            if write.send(Message::text(frame)).await.is_err() {
                return;
            }
        }
        state.tx.subscribe()
    };
    loop {
        tokio::select! {
            msg = read.next() => match msg {
                Some(Ok(Message::Text(text))) => handle_frame(&app, &text),
                Some(Ok(Message::Ping(p))) => {
                    if write.send(Message::Pong(p)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            out = rx.recv() => match out {
                Ok(frame) => {
                    if write.send(Message::text(frame.as_str())).await.is_err() {
                        break;
                    }
                }
                // Fell behind the fanout: the frames we missed are all
                // superseded by the current doc, so send that instead.
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let frame = current_frame(&app.state::<WorkspaceState>());
                    if let Some(frame) = frame {
                        if write.send(Message::text(frame)).await.is_err() {
                            break;
                        }
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
        }
    }
}

/// Parse and apply one `{"type":"doc",…}` frame. The envelope's rev/origin
/// are authoritative — they're stamped onto the carried doc before LWW so a
/// peer can't smuggle a mismatched pair.
fn handle_frame(app: &AppHandle, text: &str) {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return };
    if v.get("type").and_then(|t| t.as_str()) != Some("doc") {
        return;
    }
    let Some(mut doc) = v.get("doc").filter(|d| d.is_object()).cloned() else { return };
    doc["rev"] = v.get("rev").cloned().unwrap_or_else(|| json!(0));
    doc["origin"] = v.get("origin").cloned().unwrap_or_else(|| json!(""));
    apply_incoming(app, &doc, true);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a service record the way `start_mdns` does, then read it back the
    /// way the browse loop does. The fingerprint is the load-bearing key: a
    /// discovered instance is matched against the pairings store on TXT alone,
    /// before any connection is attempted, so a key that doesn't survive the
    /// round trip silently demotes every paired peer to the legacy tier.
    #[test]
    fn the_txt_record_round_trips_the_device_fingerprint() {
        let props = mdns_props("studio", "team-workspace", 42, Some("ab:cd:ef"));
        let info = mdns_sd::ServiceInfo::new(
            SERVICE_TYPE,
            "studio",
            "studio.local.",
            "192.168.1.20",
            6768,
            &props[..],
        )
        .expect("service info");

        let peer = peer_from_info(&info).expect("a record with an address resolves");
        assert_eq!(peer.fingerprint, "ab:cd:ef", "the pairing match key survives mDNS");
        assert_eq!(peer.peer_port, crate::web::PEER_PORT, "and the RPC port is advertised");
        assert_eq!(peer.name, "studio");
        assert_eq!(peer.ws, "team-workspace");
        assert_eq!(peer.port, 6768, "the sync port is still the service port");
        assert_eq!(peer.ip, "192.168.1.20");
        assert_eq!(info.get_property_val_str("rev"), Some("42"), "rev is untouched");

        // And the JSON the frontend sees carries both new fields.
        let j = peer.to_json();
        assert_eq!(j["fingerprint"], json!("ab:cd:ef"));
        assert_eq!(j["peerPort"], json!(crate::web::PEER_PORT));
    }

    /// An instance with no device identity — or one from before peer pairing —
    /// advertises no `fp`. It must still resolve to a usable sync peer on the
    /// legacy tier, with an empty fingerprint that can never match a pairing.
    #[test]
    fn an_unpaired_instance_still_advertises_a_usable_peer() {
        let props = mdns_props("old-box", "ws", 1, None);
        assert!(
            !props.iter().any(|(k, _)| k == "fp"),
            "no identity means no fingerprint claim, not an empty one"
        );
        let info = mdns_sd::ServiceInfo::new(
            SERVICE_TYPE,
            "old-box",
            "old-box.local.",
            "192.168.1.21",
            6768,
            &props[..],
        )
        .expect("service info");
        let peer = peer_from_info(&info).expect("still a peer");
        assert_eq!(peer.fingerprint, "", "which never matches a pairing → token tier");
        assert_eq!(peer.name, "old-box");
    }

    // --- the tier decision ---
    //
    // The scenario these pin: mDNS TXT records are unauthenticated, so
    // whoever answers a legacy dial receives our bearer token. The tier
    // choice is therefore the last line between a LAN attacker squatting on a
    // paired name and that token.

    fn rec(ip: &str, fp: &str) -> (String, u16, String) {
        (ip.to_string(), 6768, fp.to_string())
    }

    #[test]
    fn a_record_proving_a_pairing_wins_over_a_squatter_on_the_same_name() {
        let paired_fp = "aa".repeat(32);
        let is_paired = |fp: &str| fp == paired_fp;
        // Attacker first in iteration order, to show the pick is by proof,
        // not position.
        let got = choose_tier(
            vec![rec("192.168.1.66", ""), rec("192.168.1.20", &paired_fp)],
            &is_paired,
            true,
        );
        match got {
            Some(Tier::Paired { ip, fingerprint, .. }) => {
                assert_eq!(ip, "192.168.1.20", "the proving record's address, not the squatter's");
                assert_eq!(fingerprint, paired_fp);
            }
            _ => panic!("a paired advertisement must select the mTLS tier"),
        }
    }

    #[test]
    fn a_paired_name_without_a_proving_record_is_refused_not_downgraded() {
        // The attack: the victim's name, no `fp` TXT (or a wrong one), our
        // pairing store knowing the name. The token must not go out.
        let is_paired = |_: &str| false;
        for squat in [
            vec![rec("192.168.1.66", "")],
            vec![rec("192.168.1.66", &"ff".repeat(32))], // attacker's own key
        ] {
            match choose_tier(squat, &is_paired, true) {
                Some(Tier::Refused(reason)) => {
                    assert!(reason.contains("refusing"), "named as a refusal: {reason}")
                }
                _ => panic!("a paired name must never fall back to the token dial"),
            }
        }
    }

    #[test]
    fn an_unpaired_name_keeps_the_legacy_tier_it_always_had() {
        // Nothing paired anywhere: the shared-token setup the serve-web docs
        // describe still works, byte for byte.
        let is_paired = |_: &str| false;
        match choose_tier(vec![rec("192.168.1.21", "")], &is_paired, false) {
            Some(Tier::Legacy { ip, port }) => assert_eq!((ip.as_str(), port), ("192.168.1.21", 6768)),
            _ => panic!("no pairing anywhere means the legacy dial, unchanged"),
        }
        // An advertised-but-unpaired key changes nothing either.
        match choose_tier(vec![rec("192.168.1.22", &"cd".repeat(32))], &is_paired, false) {
            Some(Tier::Legacy { .. }) => {}
            _ => panic!("an unknown key is the token tier, exactly as before"),
        }
        assert!(
            choose_tier(vec![], &is_paired, true).is_none(),
            "no record at all is a quiet retry, not a refusal"
        );
    }

    fn v4(s: &str) -> std::net::Ipv4Addr {
        s.parse().unwrap()
    }

    #[test]
    fn a_multi_homed_device_reads_the_same_way_every_time() {
        // The order mdns-sd hands addresses back in is a set's order, i.e. no
        // order at all. Two shuffles of one device's advertisement must not
        // produce two different rows.
        let local = vec![v4("192.168.1.7")];
        let a = [v4("10.211.55.2"), v4("192.168.1.31"), v4("172.17.0.1")];
        let b = [v4("172.17.0.1"), v4("10.211.55.2"), v4("192.168.1.31")];
        assert_eq!(pick_addr(&a, &local), pick_addr(&b, &local));
    }

    #[test]
    fn the_address_on_our_own_subnet_wins() {
        let local = vec![v4("192.168.1.7")];
        let advertised = [v4("10.211.55.2"), v4("192.168.1.31")];
        assert_eq!(pick_addr(&advertised, &local), Some(v4("192.168.1.31")));
    }

    #[test]
    fn unreachable_addresses_are_never_offered() {
        let local = vec![v4("192.168.1.7")];
        // Link-local and loopback are advertisements of a path that cannot
        // leave the other machine.
        assert_eq!(
            pick_addr(&[v4("169.254.3.9"), v4("127.0.0.1"), v4("10.0.0.4")], &local),
            Some(v4("10.0.0.4"))
        );
        assert_eq!(pick_addr(&[v4("169.254.3.9"), v4("127.0.0.1")], &local), None);
        assert_eq!(pick_addr(&[], &local), None);
    }

    #[test]
    fn two_machines_sharing_a_workspace_name_advertise_different_labels() {
        // The bug this exists to prevent: one fullname for two devices, a
        // discovery map keyed by fullname, and a row showing one machine's
        // name beside the other's address.
        let a = device_label("hut", Some("AA:BB:CC:DD:EE:FF:00:11"), "mini");
        let b = device_label("hut", Some("11:22:33:44:55:66:77:88"), "studio");
        assert_ne!(a, b);
        assert!(a.starts_with("hut-"), "the workspace name still leads: {a}");
    }

    #[test]
    fn a_device_with_no_identity_still_gets_its_own_label() {
        let a = device_label("hut", None, "mini");
        let b = device_label("hut", None, "studio");
        assert_ne!(a, b);
    }

    #[test]
    fn labels_never_carry_a_dot() {
        // A dot would read as a name boundary in the fullname.
        let l = device_label("my.workspace", None, "my.mac");
        assert!(!l.contains('.'), "{l}");
    }

    fn peer_at(name: &str, ip: &str) -> Peer {
        Peer {
            name: name.into(),
            ip: ip.into(),
            port: 6767,
            ws: "hut".into(),
            fingerprint: "AA:BB".into(),
            peer_port: 6768,
            last_seen: 1,
        }
    }

    #[test]
    fn a_re_announcement_saying_nothing_new_is_not_a_change() {
        // The bug: `last_seen` is stamped from the clock on every resolve, so
        // comparing whole Peers made every mDNS re-announce look like news —
        // and the titlebar's pairing pill answers news with an IPC round trip
        // and a pairing-store read.
        let mut again = peer_at("studio", "192.168.1.31");
        again.last_seen = 999;
        assert!(peer_at("studio", "192.168.1.31").same_facts(&again));
    }

    #[test]
    fn a_device_that_moved_or_was_renamed_is_a_change() {
        let base = peer_at("studio", "192.168.1.31");
        assert!(!base.same_facts(&peer_at("studio", "192.168.1.44")));
        assert!(!base.same_facts(&peer_at("mini", "192.168.1.31")));
        let mut rekeyed = peer_at("studio", "192.168.1.31");
        rekeyed.fingerprint = "CC:DD".into();
        assert!(!base.same_facts(&rekeyed), "a new key on the same address is news");
    }

    #[test]
    fn an_advertisement_without_a_fingerprint_is_not_pairable() {
        // peer_discovered drops any record whose fp is empty ("an instance too
        // old to have a device identity ... cannot be paired with"). That is
        // the same rule that hides us while the pairing experiment is off, so
        // it has to hold for an absent fingerprint too.
        let props = mdns_props("mini", "hut", 3, None);
        assert!(!props.iter().any(|(k, _)| k == "fp"), "no fp key at all: {props:?}");
        // Everything sync reads is still there.
        for key in ["name", "ws", "rev"] {
            assert!(props.iter().any(|(k, _)| k == key), "sync still needs {key}");
        }
    }

    #[test]
    fn a_fingerprint_is_advertised_when_pairing_is_on() {
        let props = mdns_props("mini", "hut", 3, Some("AA:BB"));
        assert_eq!(
            props.iter().find(|(k, _)| k == "fp").map(|(_, v)| v.as_str()),
            Some("AA:BB")
        );
    }
}
