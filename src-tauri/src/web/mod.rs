// `hut web` — serve the same ui/ the WKWebView runs, to any browser, and
// bridge its invoke()/listen() traffic over one WebSocket per client.
//
// Shape (deliberately the VS Code serve-web pattern, minus the version
// launcher): one HTTP server for static assets, one WS carrying JSON frames
//   client → { id, type:"invoke", cmd, args }
//   server → { id, ok } | { id, err }
//   server → { type:"event", event, payload }        (broadcast to all clients)
// Auth is a bearer token delivered once as ?tkn=… then held in a cookie —
// checked on every request and on the WS upgrade. --no-token disables it.

mod dispatch;
pub mod replay;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::{header, HeaderMap, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use include_dir::{include_dir, Dir};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::broadcast;

use crate::cli::WebOpts;

static UI: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../ui");

const COOKIE: &str = "hut_tkn";

// --- per-client terminal ownership ------------------------------------------
//
// Every frontend (webview or browser) mints its own terminal ids, and a booting
// page reaps "orphans". With several clients on one backend that logic needs
// ownership: a browser's terminals belong to its clientId (random per page
// load), survive a WS blip (the page reconnects and re-claims with the same
// id), and are hung up GRACE seconds after the client is truly gone. The GUI
// webview's reap_orphans skips sessions a live (or in-grace) web client owns.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const GRACE_SECS: u64 = 60;

#[derive(Default)]
struct Clients {
    // clientId -> owned term_ids
    owned: HashMap<String, HashSet<String>>,
    live: HashSet<String>,
}

static CLIENTS: Mutex<Option<Clients>> = Mutex::new(None);

fn with_clients<R>(f: impl FnOnce(&mut Clients) -> R) -> R {
    let mut g = CLIENTS.lock().unwrap();
    f(g.get_or_insert_with(Clients::default))
}

/// Record that `client` owns terminal `term_id` (dispatch calls this before
/// spawning, so the shell's very first output is already stamped/buffered).
/// Returns whether the claim is new — a failed *fresh* spawn unwinds it, but
/// a failed respawn must not release the id a live shell still uses.
pub fn claim_term(client: &str, term_id: &str) -> bool {
    with_clients(|c| c.owned.entry(client.to_string()).or_default().insert(term_id.to_string()))
}

pub fn release_term(term_id: &str) {
    with_clients(|c| {
        for set in c.owned.values_mut() {
            set.remove(term_id);
        }
    });
    // The terminal is gone for good; free its replay ring with it.
    replay::drop_ring(term_id);
}

/// True if a live (or grace-period) web client owns this terminal — the GUI's
/// boot-time reap must leave it alone.
pub fn is_web_owned(term_id: &str) -> bool {
    with_clients(|c| c.owned.values().any(|set| set.contains(term_id)))
}

fn client_connected(client: &str) {
    with_clients(|c| {
        c.live.insert(client.to_string());
    });
}

fn client_disconnected(app: &AppHandle, client: String) {
    with_clients(|c| {
        c.live.remove(&client);
    });
    // Grace: a reload/reconnect re-claims the id; only a truly gone client's
    // shells are hung up.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(GRACE_SECS)).await;
        let terms = with_clients(|c| {
            if c.live.contains(&client) {
                return vec![];
            }
            c.owned.remove(&client).map(|s| s.into_iter().collect()).unwrap_or_default()
        });
        for t in terms {
            crate::hangup_session(&app, &t);
        }
    });
}

// Event fanout. GUI webview gets the normal Tauri emit; every WS client gets
// the same (event, payload) as a JSON frame. Sized generously: pty output at
// full tilt is ~8 KB chunks and a lagging browser just drops frames
// (broadcast semantics), which xterm tolerates far better than backpressure
// stalling the PTY reader thread.
static EVENTS: OnceLock<broadcast::Sender<Arc<(String, Value)>>> = OnceLock::new();

fn events() -> &'static broadcast::Sender<Arc<(String, Value)>> {
    EVENTS.get_or_init(|| broadcast::channel(4096).0)
}

/// The one emit the whole backend uses (every former `app.emit` call site).
/// Keeps webview delivery byte-identical and adds WS fanout.
pub fn emit_all<S: serde::Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let _ = app.emit(event, payload.clone());
    let tx = events();
    // Web-owned pty output must be serialized even with zero WS receivers:
    // that is exactly the disconnected-client case the replay ring exists for.
    let buffered_output = event
        .strip_prefix("pty://output/")
        .is_some_and(is_web_owned);
    if tx.receiver_count() > 0 || buffered_output {
        if let Ok(v) = serde_json::to_value(payload) {
            fanout_ws(event, v);
        }
    }
}

/// WS-side fanout seam: record web-owned pty output into the replay ring
/// (stamping the frame with its byte-offset `seq`), then broadcast to every
/// connected client. The GUI webview path never comes through here.
fn fanout_ws(event: &str, mut payload: Value) {
    if let Some(term) = event.strip_prefix("pty://output/") {
        if is_web_owned(term) {
            let gen = payload.get("gen").and_then(|g| g.as_u64());
            let bytes: Option<Vec<u8>> = payload.get("bytes").and_then(|b| {
                b.as_array().map(|a| {
                    a.iter().filter_map(|n| n.as_u64().map(|n| n as u8)).collect()
                })
            });
            if let (Some(gen), Some(bytes)) = (gen, bytes) {
                // A stale-generation chunk (replaced shell still draining) is
                // refused by the ring and rides unstamped; the client's gen
                // filter drops it without consuming sequence space.
                if let Some(seq) = replay::record(term, gen, &bytes) {
                    payload["seq"] = json!(seq);
                }
            }
        }
    }
    let tx = events();
    if tx.receiver_count() > 0 {
        let _ = tx.send(Arc::new((event.to_string(), payload)));
    }
}

/// Managed once `hut web` is serving; the GUI's status readout and the
/// `serve_status` command read from here.
pub struct WebState {
    pub port: u16,
    pub name: String,
    pub no_token: bool,
    pub tls: bool,
    pub clients: AtomicUsize,
}

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    token: Option<String>,
    base_path: String,
}

/// Status for the GUI indicator (Settings) and any curious client.
#[tauri::command]
pub fn serve_status(app: AppHandle) -> Value {
    let Some(st) = app.try_state::<WebState>() else {
        return json!({ "serving": false });
    };
    let ips: Vec<String> = if_addrs::get_if_addrs()
        .map(|v| {
            v.into_iter()
                .filter(|i| !i.is_loopback() && i.addr.ip().is_ipv4())
                .map(|i| i.addr.ip().to_string())
                .collect()
        })
        .unwrap_or_default();
    json!({
        "serving": true,
        "port": st.port,
        "name": st.name,
        "noToken": st.no_token,
        "tls": st.tls,
        "clients": st.clients.load(Ordering::Relaxed),
        "ips": ips,
    })
}

pub fn start(app: AppHandle, opts: WebOpts) -> Result<(), String> {
    let token = if opts.no_token {
        None
    } else if let Some(t) = &opts.token {
        Some(t.clone())
    } else if let Some(f) = &opts.token_file {
        Some(
            std::fs::read_to_string(f)
                .map_err(|e| format!("--token-file: {e}"))?
                .trim()
                .to_string(),
        )
    } else {
        Some(crate::cli::load_or_mint_token()?)
    };

    let tls = match (&opts.tls_cert, &opts.tls_key) {
        (Some(_), Some(_)) => true,
        (None, None) => false,
        _ => return Err("--tls-cert and --tls-key must be given together".into()),
    };

    let ctx = Ctx {
        app: app.clone(),
        token: token.clone(),
        base_path: normalize_base(&opts.base_path),
    };

    let inner = Router::new()
        .route("/ws", get(ws_handler))
        .route("/userfont/{*path}", get(userfont))
        .fallback(static_handler)
        .with_state(ctx.clone());
    let router = if ctx.base_path.is_empty() {
        inner
    } else {
        Router::new().nest(&ctx.base_path, inner)
    };

    // Unix socket transport (reverse-proxy setups).
    if let Some(sock) = opts.socket_path.clone() {
        let _ = std::fs::remove_file(&sock);
        let name = opts.instance_name();
        app.manage(WebState { port: 0, name, no_token: token.is_none(), tls: false, clients: AtomicUsize::new(0) });
        write_state_file(&app, &opts, 0, token.is_none(), false);
        tauri::async_runtime::spawn(async move {
            match tokio::net::UnixListener::bind(&sock) {
                Ok(l) => {
                    if let Err(e) = axum::serve(l, router).await {
                        eprintln!("hut web: server error: {e}");
                    }
                }
                Err(e) => eprintln!("hut web: cannot bind {sock}: {e}"),
            }
        });
        return Ok(());
    }

    // TCP: requested port, else random open port.
    let listener = std::net::TcpListener::bind((opts.host.as_str(), opts.port))
        .or_else(|_| std::net::TcpListener::bind((opts.host.as_str(), 0)))
        .map_err(|e| format!("cannot bind {}: {e}", opts.host))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    if port != opts.port {
        eprintln!("hut web: port {} taken, using {port}", opts.port);
    }

    app.manage(WebState {
        port,
        name: opts.instance_name(),
        no_token: token.is_none(),
        tls,
        clients: AtomicUsize::new(0),
    });
    write_state_file(&app, &opts, port, token.is_none(), tls);
    announce(&opts, port, token.as_deref(), tls);

    let (cert, key) = (opts.tls_cert.clone(), opts.tls_key.clone());
    tauri::async_runtime::spawn(async move {
        let result = if tls {
            let cfg = match axum_server::tls_rustls::RustlsConfig::from_pem_file(
                cert.unwrap(),
                key.unwrap(),
            )
            .await
            {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("hut web: TLS config: {e}");
                    return;
                }
            };
            axum_server::from_tcp_rustls(listener, cfg)
                .serve(router.into_make_service())
                .await
        } else {
            axum_server::from_tcp(listener).serve(router.into_make_service()).await
        };
        if let Err(e) = result {
            eprintln!("hut web: server error: {e}");
        }
    });
    Ok(())
}

fn announce(opts: &WebOpts, port: u16, token: Option<&str>, tls: bool) {
    let scheme = if tls { "https" } else { "http" };
    eprintln!("hut web: serving on {}:{port}", opts.host);
    if let Ok(ifs) = if_addrs::get_if_addrs() {
        for i in ifs.into_iter().filter(|i| !i.is_loopback() && i.addr.ip().is_ipv4()) {
            match token {
                Some(t) => eprintln!("  {scheme}://{}:{port}/?tkn={t}", i.addr.ip()),
                None => eprintln!("  {scheme}://{}:{port}/", i.addr.ip()),
            }
        }
    }
}

fn normalize_base(base: &str) -> String {
    let b = base.trim_matches('/');
    if b.is_empty() {
        String::new()
    } else {
        format!("/{b}")
    }
}

pub fn write_state_file(app: &AppHandle, opts: &WebOpts, port: u16, no_token: bool, tls: bool) {
    let clients = app
        .try_state::<WebState>()
        .map(|s| s.clients.load(Ordering::Relaxed))
        .unwrap_or(0);
    let st = json!({
        "pid": std::process::id(),
        "port": port,
        "host": opts.host,
        "name": opts.instance_name(),
        "noToken": no_token,
        "tls": tls,
        "basePath": opts.base_path,
        "syncPort": opts.sync_port,
        "sync": opts.sync_enabled(),
        "workspace": opts.workspace,
        "clients": clients,
    });
    if let Ok(p) = crate::cli::state_path() {
        let _ = std::fs::write(p, st.to_string());
    }
}

/// Refresh just the clients count in state.json (cheap, called per (dis)connect).
fn bump_clients(app: &AppHandle, delta: isize) {
    let Some(st) = app.try_state::<WebState>() else { return };
    let n = if delta > 0 {
        st.clients.fetch_add(1, Ordering::Relaxed) + 1
    } else {
        st.clients.fetch_sub(1, Ordering::Relaxed).saturating_sub(1)
    };
    if let Ok(p) = crate::cli::state_path() {
        if let Ok(text) = std::fs::read_to_string(&p) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&text) {
                v["clients"] = json!(n);
                let _ = std::fs::write(p, v.to_string());
            }
        }
    }
}

// --- auth -------------------------------------------------------------------

fn query_param(uri: &Uri, key: &str) -> Option<String> {
    uri.query()?.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| v.to_string())
    })
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    raw.split(';').find_map(|c| {
        let (k, v) = c.trim().split_once('=')?;
        (k == COOKIE).then(|| v.to_string())
    })
}

/// Constant shape: token in ?tkn= or in our cookie. None token == open server.
fn authorized(ctx: &Ctx, uri: &Uri, headers: &HeaderMap) -> bool {
    let Some(expected) = &ctx.token else { return true };
    query_param(uri, "tkn").as_deref() == Some(expected.as_str())
        || cookie_token(headers).as_deref() == Some(expected.as_str())
}

// --- routes -----------------------------------------------------------------

async fn static_handler(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    req: Request<Body>,
) -> Response {
    let uri = req.uri().clone();
    if !authorized(&ctx, &uri, req.headers()) {
        return (StatusCode::FORBIDDEN, "term.hut: connection token required (append ?tkn=…)")
            .into_response();
    }

    // First load arrives as /?tkn=…: pin the token in a cookie and redirect to
    // a clean URL so the secret doesn't live in the location bar / history.
    if let (Some(t), true) = (query_param(&uri, "tkn"), ctx.token.is_some()) {
        let location = if ctx.base_path.is_empty() { "/" } else { ctx.base_path.as_str() };
        return Response::builder()
            .status(StatusCode::TEMPORARY_REDIRECT)
            .header(header::LOCATION, location)
            .header(
                header::SET_COOKIE,
                format!("{COOKIE}={t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800"),
            )
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    match UI.get_file(path) {
        Some(f) => {
            let mime = mime_for(path);
            let cache = if path == "index.html" { "no-cache" } else { "public, max-age=3600" };
            Response::builder()
                .header(header::CONTENT_TYPE, mime)
                .header(header::CACHE_CONTROL, cache)
                .body(Body::from(f.contents()))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" | "otf" => "font/ttf",
        "map" => "application/json",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// Browser equivalent of the userfont:// scheme: only files the font index
/// found are ever served (same is_indexed gate as the webview scheme).
async fn userfont(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    axum::extract::Path(path): axum::extract::Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !authorized(&ctx, &uri, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let abs = format!("/{}", path.trim_start_matches('/'));
    if !crate::fonts::is_indexed(&abs) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match std::fs::read(&abs) {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "font/ttf")
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

// --- websocket bridge -------------------------------------------------------

async fn ws_handler(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !authorized(&ctx, &uri, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| client_loop(ctx, socket))
}

async fn client_loop(ctx: Ctx, socket: WebSocket) {
    use futures_util::{SinkExt, StreamExt};
    let app = ctx.app.clone();
    bump_clients(&app, 1);

    let (mut sink, mut stream) = socket.split();
    // One writer task; invoke tasks and the event pump both feed it.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    // Event pump: every backend event goes to every client (same broadcast
    // semantics the webview gets). A saturated client drops frames rather than
    // stalling the source.
    let events_rx = events().subscribe();
    let pump = tokio::spawn(pump_events(events_rx, tx.clone()));

    // (pump body lives in pump_events, below, so it can be tested without a
    // live socket.)

    // The first frame is a hello carrying the page's clientId (stable across
    // WS reconnects, fresh on reload); until it arrives, a random id stands in.
    let mut client_id = format!("anon-{}", std::process::id());
    let mut greeted = false;

    while let Some(Ok(msg)) = stream.next().await {
        let Message::Text(text) = msg else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        match v.get("type").and_then(|t| t.as_str()) {
            Some("hello") => {
                if let Some(c) = v.get("client").and_then(|c| c.as_str()) {
                    client_id = c.to_string();
                }
                client_connected(&client_id);
                greeted = true;
            }
            Some("invoke") => {
                if !greeted {
                    client_connected(&client_id);
                    greeted = true;
                }
                let id = v.get("id").cloned().unwrap_or(Value::Null);
                let cmd = v.get("cmd").and_then(|c| c.as_str()).unwrap_or("").to_string();
                let args = v.get("args").cloned().unwrap_or_else(|| json!({}));
                let app = app.clone();
                let tx = tx.clone();
                let client = client_id.clone();
                tokio::spawn(async move {
                    let reply = match dispatch::dispatch(&app, &client, &cmd, args).await {
                        Ok(ok) => json!({ "id": id, "ok": ok }),
                        Err(err) => json!({ "id": id, "err": err }),
                    };
                    let _ = tx.send(reply.to_string());
                });
            }
            Some("ping") => {
                let _ = tx.send(json!({ "type": "pong" }).to_string());
            }
            _ => {}
        }
    }

    pump.abort();
    drop(tx);
    let _ = writer.await;
    bump_clients(&app, -1);
    if greeted {
        client_disconnected(&app, client_id);
    }
}

/// Forward broadcast events to one client's writer queue.
async fn pump_events(
    mut events_rx: broadcast::Receiver<Arc<(String, Value)>>,
    tx: tokio::sync::mpsc::UnboundedSender<String>,
) {
    loop {
        match events_rx.recv().await {
            Ok(ev) => {
                let frame = json!({ "type": "event", "event": ev.0, "payload": ev.1 }).to_string();
                if tx.send(frame).is_err() {
                    break;
                }
            }
            // Fell behind the broadcast ring: frames were skipped, so don't
            // pretend nothing happened — tell the client to resync (it replays
            // each terminal from its last-seen seq via pty_replay).
            Err(broadcast::error::RecvError::Lagged(_)) => {
                if tx.send(json!({ "type": "resync" }).to_string()).is_err() {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sev-4 repro at the seam below the socket: a client is connected
    /// (subscribed), its WS drops (receiver gone), output keeps flowing, and
    /// on reconnect the bytes emitted during the gap must be recoverable from
    /// the client's last-seen sequence.
    #[test]
    fn output_during_ws_disconnect_is_recoverable_by_replay() {
        let term = "tint-disconnect-gap";
        claim_term("test-client-gap", term);
        let ev = format!("pty://output/{term}");

        // Connected: the live frame carries a byte-offset seq.
        let mut rx = events().subscribe();
        fanout_ws(&ev, json!({ "gen": 1, "bytes": b"before".to_vec() }));
        let got = loop {
            match rx.try_recv() {
                Ok(v) if v.0 == ev => break v,
                Ok(_) => continue, // another test's frame on the shared bus
                Err(e) => panic!("connected client never saw its output frame: {e}"),
            }
        };
        assert_eq!(got.1["seq"], json!(0), "live output frames carry a sequence number");

        // WS gone; the shell keeps talking.
        drop(rx);
        fanout_ws(&ev, json!({ "gen": 1, "bytes": b"MARKER".to_vec() }));

        // Reconnect: the client had 6 bytes ("before") and asks for the rest.
        let _rx2 = events().subscribe();
        let r = replay::replay(term, 6).expect("web-owned terminal output is buffered");
        assert!(!r.truncated, "a short gap is fully recoverable");
        assert_eq!(r.bytes, b"MARKER", "bytes emitted during the disconnect are replayed");
        assert_eq!(r.next_seq, 12);

        release_term(term);
    }

    /// A failed *fresh* spawn unwinds its claim; a failed respawn must not
    /// release an id a live shell still uses (dispatch gates on this bool).
    #[test]
    fn claim_term_reports_whether_the_claim_is_new() {
        assert!(claim_term("c-claim", "t-claim-x"), "first claim is new");
        assert!(!claim_term("c-claim", "t-claim-x"), "re-claim of the same id is not");
        release_term("t-claim-x");
    }

    /// A lagged in-process receiver must tell its client to resync instead of
    /// silently skipping an arbitrary number of frames.
    #[test]
    fn lagged_event_pump_requests_client_resync() {
        let (btx, brx) = broadcast::channel::<Arc<(String, Value)>>(2);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        // Overflow the 2-slot channel before the pump ever polls it.
        for i in 0..5 {
            btx.send(Arc::new((format!("e{i}"), Value::Null))).unwrap();
        }
        drop(btx); // pump drains what's left, then sees Closed and exits
        tauri::async_runtime::block_on(pump_events(brx, tx));
        let mut frames = vec![];
        while let Ok(f) = rx.try_recv() {
            frames.push(f);
        }
        assert!(
            frames.iter().any(|f| f.contains("\"resync\"")),
            "a lagged pump must send a resync frame, got only: {frames:?}"
        );
    }
}
