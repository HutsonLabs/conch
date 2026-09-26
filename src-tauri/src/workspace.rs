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
// There is no discovery: a subscriber dials an address it was given
// (`workspace_subscribe`), and both sides speak one frame over `--sync-port`:
//   {"type":"doc","rev":N,"origin":"…","doc":{…}}
// Either side sends its doc on connect and whenever the doc changes. Applying
// a frame that doesn't change the local doc broadcasts nothing — that's what
// keeps two live instances from ping-ponging the same doc forever.
//
// Auth: a plain WebSocket, authenticated by header `x-hut-token` equal to our
// `crate::cli::load_or_mint_token()` value — unless we were started
// `--no-token`, in which case anything is accepted. Two machines of the same
// user normally have *different* tokens, so `workspace_subscribe` takes an
// optional token to present to the target; when omitted we send our own,
// which is the shared-token setup (copy `~/.term.hut/web/token` between
// machines) the serve-web docs describe.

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

const FILE_NAME: &str = "term.hut.workspace";

// --- state ------------------------------------------------------------------

/// Resolved-at-init configuration; None until `init` runs (plain GUI launch),
/// which is what makes every command safely refuse instead of guessing paths.
struct Cfg {
    /// Where the doc lives on disk; None when syncing purely in memory.
    path: Option<PathBuf>,
    /// Our origin name for rev stamping.
    instance: String,
    /// Expected `x-hut-token`; None means `--no-token` (accept anything).
    token: Option<String>,
}

pub struct WorkspaceState {
    /// The live document (None until a workspace is loaded or synced in).
    pub inner: Mutex<Option<Value>>,
    cfg: Mutex<Option<Cfg>>,
    /// Highest rev observed anywhere (including docs we rejected), so a local
    /// bump always lands above everything we've seen.
    seen_rev: AtomicU64,
    /// Active subscriptions by address; flipping the flag stops the task.
    subs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Fanout of serialized doc frames to every live sync connection.
    tx: broadcast::Sender<Arc<String>>,
    /// Keeps the file watcher alive (dropping it stops watching).
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
            cfg: Mutex::new(None),
            seen_rev: AtomicU64::new(0),
            subs: Mutex::new(HashMap::new()),
            tx: broadcast::channel(64).0,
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

/// The frame we send subscribers for the current doc, if there is one.
fn current_frame(state: &WorkspaceState) -> Option<String> {
    let guard = state.inner.lock().unwrap();
    let doc = guard.as_ref()?;
    Some(
        json!({ "type": "doc", "rev": doc_rev(doc), "origin": doc_origin(doc), "doc": doc })
            .to_string(),
    )
}

/// Everything a doc change entails, from one place so no path forgets a step:
/// persist, tell the frontend, tell every live sync connection.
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

/// Merge a patch into the workspace (bumps rev, persists, broadcasts it).
#[tauri::command(async)]
pub fn workspace_update(
    app: AppHandle,
    _state: State<'_, WorkspaceState>,
    patch: Value,
) -> Result<Value, String> {
    let Value::Object(patch) = patch else { return Err("patch must be a JSON object".into()) };
    local_mutate(&app, patch, false)
}

/// Subscribe to another instance's workspace at `address` (`host` or
/// `host:port`, the port defaulting to `--sync-port`'s 6768): two-way live
/// sync, reconnecting with backoff for as long as the subscription stands.
/// `token` is what we present to the target; None sends our own (see the auth
/// note at the top of this file).
#[tauri::command(async)]
pub fn workspace_subscribe(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    address: String,
    token: Option<String>,
) -> Result<(), String> {
    let (host, port) = split_address(&address)?;
    let send_token = match token {
        Some(t) => t,
        None => state
            .cfg
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|c| c.token.clone())
            .ok_or("no local token to present; pass the other instance's token")?,
    };

    // Re-subscribing to the same address replaces the old task.
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(old) = state.subs.lock().unwrap().insert(address.clone(), stop.clone()) {
        old.store(true, Ordering::SeqCst);
    }

    tauri::async_runtime::spawn(async move {
        let mut backoff = Duration::from_secs(1);
        while !stop.load(Ordering::SeqCst) {
            match dial(&host, port, &send_token).await {
                Ok(ws) => {
                    backoff = Duration::from_secs(1);
                    run_conn(app.clone(), ws).await;
                }
                Err(e) => eprintln!("workspace: connect to {address} failed: {e}"),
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

/// `host` or `host:port` (an IPv6 host in brackets) into its parts, the port
/// defaulting to the sync port every instance listens on unless told not to.
fn split_address(address: &str) -> Result<(String, u16), String> {
    const DEFAULT_SYNC_PORT: u16 = 6768;
    let address = address.trim();
    let (host, port) = match address.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') || host.ends_with(']') => {
            (host, port.parse().map_err(|_| format!("bad port in \"{address}\""))?)
        }
        _ => (address, DEFAULT_SYNC_PORT),
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return Err("no address to subscribe to".into());
    }
    Ok((host.to_string(), port))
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
    });

    if let Some(p) = path {
        start_watcher(&app, &state, p);
    }
    if sync {
        start_server(app.clone(), opts.sync_port, token);
    }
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

// --- sync transport ---------------------------------------------------------

/// The WebSocket sync server: dedicated thread + current_thread runtime +
/// accept loop, same shape as the IDE server (ide.rs). Every accepted
/// connection gets our doc, then lives in run_conn for the exchange.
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

/// Dial another instance's sync port, presenting `token` as `x-hut-token`.
async fn dial(
    host: &str,
    port: u16,
    token: &str,
) -> Result<
    WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    String,
> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let host = if host.contains(':') { format!("[{host}]") } else { host.to_string() };
    let mut req =
        format!("ws://{host}:{port}/").into_client_request().map_err(|e| e.to_string())?;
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
/// nothing, which is what stops two instances echoing one doc back and forth.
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
/// are authoritative — they're stamped onto the carried doc before LWW so the
/// other side can't smuggle a mismatched pair.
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
