// `th web` — serve the same ui/ the WKWebView runs, to any browser, and
// bridge its invoke()/listen() traffic over one WebSocket per client.
//
// Shape (deliberately the VS Code serve-web pattern, minus the version
// launcher): one HTTP server for static assets, one WS carrying JSON frames
//   client → { id, type:"invoke", cmd, args }
//   server → { id, ok } | { id, err }
//   server → { type:"event", event, payload }        (broadcast to all clients)
// Auth is a bearer token delivered once as ?tkn=… then held in a cookie —
// checked on every request and on the WS upgrade. --no-token disables it.
//
// A paired peer daemon speaks the SAME frames on a second listener (see the
// peer RPC section below), authenticated by pinned mTLS instead of the token,
// and lands in the same `dispatch()` and the same claim bookkeeping — a peer is
// just another client id.

pub(crate) mod dispatch;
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

/// Server-side namespace for every id a WS client presents. All ownership
/// bookkeeping and the tree-watch registry only ever see the result, so no
/// browser-chosen id can collide with a server-reserved key (the GUI's
/// tree-watch slot in particular).
pub(crate) fn ws_client_id(raw: &str) -> String {
    format!("web:{raw}")
}

/// The same namespacing for a paired peer daemon. A peer IS just another
/// client: it claims terminals through the very same map, so the arbitration
/// that already stops two browsers driving one terminal stops a peer and a
/// browser doing it too. The separate prefix is what keeps a peer's
/// id from ever colliding with a browser-chosen one (peer ids come from the
/// pairing store, browser ids from `crypto.randomUUID` — different alphabets,
/// but "different in practice" is not an invariant).
pub(crate) fn peer_client_id(raw: &str) -> String {
    format!("peer:{raw}")
}

/// Unique stand-in for a client that hasn't sent its hello yet.
fn anon_client_id() -> String {
    static ANON_SEQ: AtomicU64 = AtomicU64::new(0);
    format!("anon-{}-{}", std::process::id(), ANON_SEQ.fetch_add(1, Ordering::Relaxed))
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
        if let Some(terms) = expire_client(&client) {
            // The client is truly gone: its tree watcher goes with it (a
            // reconnected client returned None above and keeps everything).
            if let Some(tw) = app.try_state::<crate::TreeWatch>() {
                crate::tree_release_client(&tw, &client);
            }
            // And so does what it had SSH hosts watch for it.
            if let Some(sessions) = app.try_state::<crate::remote::session::Sessions>() {
                sessions.release_client(&client);
            }
            // And what it had paired devices watch.
            if let Some(sessions) = crate::peer::transport::started_sessions() {
                sessions.release_client(&client);
            }
            for t in terms {
                crate::hangup_session(&app, &t);
            }
        }
    });
}

/// Grace expiry for one departed client: `None` when the client reconnected
/// during the grace window (it keeps everything). Otherwise returns the
/// terminals to hang up — only ever ids that client claimed, so a browser
/// leaving can never reap the GUI's (unclaimed) shells.
fn expire_client(client: &str) -> Option<Vec<String>> {
    with_clients(|c| {
        if c.live.contains(client) {
            return None;
        }
        Some(c.owned.remove(client).map(|s| s.into_iter().collect()).unwrap_or_default())
    })
}

// cfg(test) seams for the reap-ownership tests in main.rs (the involved fns
// are otherwise private to this module).
#[cfg(test)]
pub(crate) fn expire_client_for_test(client: &str) -> Vec<String> {
    let mut v = expire_client(client).unwrap_or_default();
    v.sort();
    v
}
#[cfg(test)]
pub(crate) fn mark_connected_for_test(client: &str) {
    client_connected(client);
}
#[cfg(test)]
pub(crate) fn mark_disconnected_for_test(client: &str) {
    with_clients(|c| {
        c.live.remove(client);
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

/// Every event emitted from now on, as the WS fanout sees it: how a paired
/// client's server link hears what this device says about itself
/// (`peer::serve`).
pub(crate) fn subscribe_events() -> broadcast::Receiver<Arc<(String, Value)>> {
    events().subscribe()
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

// --- serve generations -------------------------------------------------------
//
// Established WebSockets are upgraded connections axum runs in detached tasks:
// closing the listener does NOT sever them, and the EVENTS bus is
// process-global, so a client surviving a stop would keep a live invoke bridge
// and would see every event of a later serve. Each `web::start` therefore
// opens a numbered generation; stopping (or restarting) invalidates it and
// every client_loop watches for that and exits.

use std::sync::atomic::AtomicU64;

static GEN_NEXT: AtomicU64 = AtomicU64::new(1);
static GEN_TX: OnceLock<tokio::sync::watch::Sender<u64>> = OnceLock::new();

pub(crate) fn serve_gen_watch() -> &'static tokio::sync::watch::Sender<u64> {
    GEN_TX.get_or_init(|| tokio::sync::watch::channel(0).0)
}

/// Open a new serve generation (implicitly ending any previous one — clients
/// of an older serve are severed even if stop was never called explicitly).
pub(crate) fn begin_serve_gen() -> u64 {
    let gen = GEN_NEXT.fetch_add(1, Ordering::Relaxed);
    let _ = serve_gen_watch().send_replace(gen);
    gen
}

/// End the current generation: no gen is live until the next begin.
pub(crate) fn end_serve_gen() {
    let _ = serve_gen_watch().send_replace(0);
}

pub(crate) fn serve_gen_is_live(gen: u64) -> bool {
    gen != 0 && *serve_gen_watch().borrow() == gen
}

/// Resolves once `my_gen` is no longer the live generation.
pub(crate) async fn wait_serve_gen_end(
    my_gen: u64,
    rx: &mut tokio::sync::watch::Receiver<u64>,
) {
    loop {
        if *rx.borrow() != my_gen {
            return;
        }
        if rx.changed().await.is_err() {
            return; // sender gone: nothing will ever be live again
        }
    }
}

/// Managed once `th web` has served at least once in this process. The
/// mutable inner Option is the live listener: Some while serving, None after
/// a graceful stop — Tauri state can never be un-managed, and the same
/// process may stop and later re-absorb `th web`.
pub struct WebState {
    inner: Mutex<Option<Serving>>,
    pub clients: AtomicUsize,
}

struct Serving {
    port: u16,
    name: String,
    no_token: bool,
    tls: bool,
    socket_path: Option<String>,
    /// Per-serve control secret (see Ctx::control).
    control: String,
    /// The options this serve was started with — state.json is always
    /// recomposed from here, never read-modify-written from disk.
    opts: WebOpts,
    shutdown: Shutdown,
}

enum Shutdown {
    Tcp(axum_server::Handle),
    Unix(tokio::sync::oneshot::Sender<()>),
}

fn set_serving(app: &AppHandle, s: Serving) {
    if let Some(st) = app.try_state::<WebState>() {
        *st.inner.lock().unwrap() = Some(s);
        st.clients.store(0, Ordering::Relaxed);
    } else {
        app.manage(WebState { inner: Mutex::new(Some(s)), clients: AtomicUsize::new(0) });
    }
}

/// Whether this process currently has a live web listener.
pub fn is_serving(app: &AppHandle) -> bool {
    app.try_state::<WebState>().is_some_and(|s| s.inner.lock().unwrap().is_some())
}

/// Tear down only the web surface: end the serve generation (severing every
/// established WebSocket bridge, which listener shutdown alone cannot reach),
/// close the listener (existing connections get a short drain), hang up
/// browser-owned terminals, clear client bookkeeping, delete state.json. GUI
/// windows and their local terminals are untouched. Returns whether anything
/// was serving.
pub fn stop_serving(app: &AppHandle) -> bool {
    let Some(st) = app.try_state::<WebState>() else { return false };
    let Some(s) = st.inner.lock().unwrap().take() else { return false };
    end_serve_gen();
    // The peer listener is deliberately NOT torn down here. It belongs to the
    // process, not to the browser surface: a device stays paired, reachable and
    // discoverable whether or not anyone is serving HTTP, and `th web stop` on
    // a GUI host must not silently un-pair the machine from its fleet. Peer
    // bridges run on gen 0 for the same reason, so ending the serve generation
    // above leaves them alone (see `ensure_peer_listener`).
    match s.shutdown {
        Shutdown::Tcp(h) => h.graceful_shutdown(Some(std::time::Duration::from_secs(1))),
        Shutdown::Unix(tx) => {
            let _ = tx.send(());
        }
    }
    if let Some(sock) = &s.socket_path {
        let _ = std::fs::remove_file(sock);
    }
    // Browser sessions end with the server — release them now instead of
    // waiting out the disconnect grace period.
    let terms: Vec<String> = with_clients(|c| {
        c.live.clear();
        let all = c.owned.values().flatten().cloned().collect();
        c.owned.clear();
        all
    });
    for t in &terms {
        crate::hangup_session(app, t);
    }
    // Browser tree watchers end with the server; the GUI webview's survives.
    if let Some(tw) = app.try_state::<crate::TreeWatch>() {
        crate::tree_release_web_clients(&tw);
    }
    if let Some(sessions) = app.try_state::<crate::remote::session::Sessions>() {
        sessions.release_clients_except(crate::GUI_CLIENT);
    }
    if let Some(sessions) = crate::peer::transport::started_sessions() {
        sessions.release_clients_except(crate::GUI_CLIENT);
    }
    st.clients.store(0, Ordering::Relaxed);
    if let Ok(p) = crate::cli::state_path() {
        let _ = std::fs::remove_file(p);
    }
    true
}

/// Rewrite state.json from in-process truth. The inner lock is held across
/// compose+write, so concurrent callers (window created/destroyed, client
/// (dis)connects) serialize instead of read-modify-writing the file and
/// losing each other's updates — a lost `gui:true` is exactly the sev-4
/// SIGTERM-the-GUI bug again. The `gui` flag is always the live window count,
/// so it also clears itself when the last window closes.
pub fn refresh_state_file(app: &AppHandle) {
    let Some(st) = app.try_state::<WebState>() else { return };
    let guard = st.inner.lock().unwrap();
    let Some(s) = guard.as_ref() else { return };
    let json = json!({
        "pid": std::process::id(),
        "port": s.port,
        "host": s.opts.host,
        "name": s.name,
        "noToken": s.no_token,
        "tls": s.tls,
        "basePath": s.opts.base_path,
        "syncPort": s.opts.sync_port,
        "sync": s.opts.sync_enabled(),
        "workspace": s.opts.workspace,
        "clients": st.clients.load(Ordering::Relaxed),
        // Everything `th web stop` needs to act safely: does this process
        // also host GUI windows, which binary is it (pid-reuse check), how to
        // reach the graceful control endpoint.
        "gui": !app.webview_windows().is_empty(),
        "exe": std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
        "controlToken": s.control,
        "socketPath": s.socket_path,
    });
    if let Ok(p) = crate::cli::state_path() {
        // Carries the control secret: owner-only from the instant it exists.
        let _ = crate::cli::write_private(&p, json.to_string().as_bytes());
    }
}

#[derive(Clone)]
struct Ctx {
    app: AppHandle,
    token: Option<String>,
    base_path: String,
    /// Per-serve secret for the loopback control endpoint (`/__hut/stop`).
    /// Distinct from the browser token: a browser cookie must not be able to
    /// stop the server, and a custom --token must not break `th web stop`.
    control: String,
    /// This serve's generation; client loops die with it.
    gen: u64,
}

/// Status for the GUI indicator (Settings) and any curious client.
#[tauri::command]
pub fn serve_status(app: AppHandle) -> Value {
    let Some(st) = app.try_state::<WebState>() else {
        return json!({ "serving": false });
    };
    let guard = st.inner.lock().unwrap();
    let Some(s) = guard.as_ref() else {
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
        "port": s.port,
        "name": s.name,
        "noToken": s.no_token,
        "tls": s.tls,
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

    // Fresh secret per serve: `th web stop` reads it from state.json (0600)
    // and presents it on the control endpoint below.
    let control = crate::cli::random_hex()?;

    // Everything fallible happens BEFORE any serving state is published
    // (generation, WebState, state.json): a failed TLS config or bind must
    // leave is_serving() false, or a later `th web` could never re-absorb.
    let tls_cfg = match (&opts.tls_cert, &opts.tls_key) {
        (Some(c), Some(k)) => Some(load_tls_config(c, k)?),
        _ => None,
    };

    // Unix socket transport (reverse-proxy setups).
    let unix_listener = match opts.socket_path.clone() {
        Some(sock) => {
            let _ = std::fs::remove_file(&sock);
            let std_listener = std::os::unix::net::UnixListener::bind(&sock)
                .map_err(|e| format!("cannot bind {sock}: {e}"))?;
            std_listener
                .set_nonblocking(true)
                .map_err(|e| format!("cannot bind {sock}: {e}"))?;
            let l = crate::ssh::block_on(async { tokio::net::UnixListener::from_std(std_listener) })
                .map_err(|e| format!("cannot bind {sock}: {e}"))?;
            Some((l, sock))
        }
        None => None,
    };

    // TCP: requested port, else random open port.
    let tcp_listener = if unix_listener.is_none() {
        let l = std::net::TcpListener::bind((opts.host.as_str(), opts.port))
            .or_else(|_| std::net::TcpListener::bind((opts.host.as_str(), 0)))
            .map_err(|e| format!("cannot bind {}: {e}", opts.host))?;
        l.set_nonblocking(true).map_err(|e| e.to_string())?;
        let port = l.local_addr().map_err(|e| e.to_string())?.port();
        if port != opts.port {
            eprintln!("th web: port {} taken, using {port}", opts.port);
        }
        Some((l, port))
    } else {
        None
    };

    // Transport is live — now the serve becomes official.
    let gen = begin_serve_gen();
    let ctx = Ctx {
        app: app.clone(),
        token: token.clone(),
        base_path: normalize_base(&opts.base_path),
        control: control.clone(),
        gen,
    };

    let inner = Router::new()
        .route("/ws", get(ws_handler))
        .route("/userfont/{*path}", get(userfont))
        .route("/webfonts.json", get(webfonts_manifest))
        .route("/webfont/{name}", get(webfont))
        .route("/__hut/stop", axum::routing::post(control_stop))
        .fallback(static_handler)
        .with_state(ctx.clone());
    let router = if ctx.base_path.is_empty() {
        inner
    } else {
        Router::new().nest(&ctx.base_path, inner)
    };

    // Paired peers get their own listener (see the peer RPC section), which the
    // GUI may already have brought up — it is a process-lifetime surface, not a
    // per-serve one, so this only binds it if nobody has yet. It comes up even
    // on an unpaired install: the pin set is resolved per accepted connection,
    // so the first pairing made while we serve is honored without a restart,
    // and until one exists every handshake is refused (an empty pin set accepts
    // nothing).
    // Pairing off: no peer port. `th web` still serves HTTP exactly as before
    // — the two have always been separate lifetimes (see the note at the plain
    // launch path in main.rs), and this keeps them separate in both directions.
    if crate::peer::gate::enabled() {
        ensure_peer_listener(&app);
    }

    if let Some((listener, sock)) = unix_listener {
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        set_serving(
            &app,
            Serving {
                port: 0,
                name: opts.instance_name(),
                no_token: token.is_none(),
                tls: false,
                socket_path: Some(sock),
                control,
                opts: opts.clone(),
                shutdown: Shutdown::Unix(stop_tx),
            },
        );
        refresh_state_file(&app);
        tauri::async_runtime::spawn(async move {
            let served = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = stop_rx.await;
            });
            if let Err(e) = served.await {
                eprintln!("th web: server error: {e}");
            }
        });
        return Ok(());
    }

    let (listener, port) = tcp_listener.expect("no unix socket implies a tcp listener");
    let handle = axum_server::Handle::new();
    set_serving(
        &app,
        Serving {
            port,
            name: opts.instance_name(),
            no_token: token.is_none(),
            tls,
            socket_path: None,
            control,
            opts: opts.clone(),
            shutdown: Shutdown::Tcp(handle.clone()),
        },
    );
    refresh_state_file(&app);
    announce(&opts, port, token.as_deref(), tls);

    tauri::async_runtime::spawn(async move {
        let result = if let Some(cfg) = tls_cfg {
            axum_server::from_tcp_rustls(listener, cfg)
                .handle(handle)
                .serve(router.into_make_service())
                .await
        } else {
            axum_server::from_tcp(listener)
                .handle(handle)
                .serve(router.into_make_service())
                .await
        };
        if let Err(e) = result {
            eprintln!("th web: server error: {e}");
        }
    });
    Ok(())
}

/// Parse the --tls-cert/--tls-key PEMs up front, so a bad pair fails start()
/// cleanly instead of a spawned task bailing after serving state is published
/// (which would leave a phantom is_serving forever).
fn load_tls_config(
    cert: &str,
    key: &str,
) -> Result<axum_server::tls_rustls::RustlsConfig, String> {
    crate::ssh::block_on(axum_server::tls_rustls::RustlsConfig::from_pem_file(
        cert.to_string(),
        key.to_string(),
    ))
    .map_err(|e| format!("TLS config: {e}"))
}

// --- peer RPC ---------------------------------------------------------------
//
// The server half of peer/route.rs: a paired daemon's WebSocket, carrying the
// same `{id,type:"invoke",cmd,args}` frames a browser sends, into the same
// `dispatch()`. That sameness is the point — a peer inherits every command,
// every claim rule and the whole event fanout with no per-command work.
//
// Two things differ from the browser surface, both deliberate:
//
// * AUTH IS THE CERT, NOT THE TOKEN. `x-hut-token`/the cookie stay exactly as
//   they are for browsers; a peer presents a client cert pinned in the pairings
//   store, and rustls refuses the connection outright if it isn't one. Nothing
//   in `authorized()` changes, and a peer can't get in by learning a token.
//
// * ITS OWN LISTENER, TERMINATED BY HAND. Not axum: this surface has exactly
//   one route and one thing it must never get wrong — *which* paired peer is
//   on the wire — and the answer only exists inside the TLS session. Accepting
//   with `tokio-rustls` and upgrading with `tokio-tungstenite` (route.rs's
//   idiom, mirrored) puts the peer's certificate two lines from the pairing
//   lookup that consumes it, instead of behind an acceptor wrapper that smuggles
//   it through request extensions — where "extension missing" would be a
//   fail-open branch nobody exercises. A separate socket is required anyway,
//   since peer TLS demands a client cert and forcing that onto the browser
//   listener would put every plain-HTTP user behind a cert their browser
//   rejects. It also keeps `/peer/ws` off the token-authenticated router, so a
//   browser holding a valid token can never dress up as a peer.

/// Peer RPC port: one past `--sync-port`'s 6768. Advertised in the mDNS TXT
/// record (`peerport`), so a peer discovers it rather than assuming it. This
/// is the port every device listens on, and so the one assumed for a peer
/// that says nothing else; this daemon's own is [`peer_port`].
pub(crate) const PEER_PORT: u16 = 6769;

/// The port this daemon's peer RPC listener binds: [`PEER_PORT`], unless
/// `HUT_PEER_PORT` names another. The pairing port is always the one above
/// it. The override exists for the two-daemon peer harness
/// (src-tauri/tests/support/peer.rs): two daemons on one machine can't share
/// a port. It is advertised like the default, so a peer finds it either way.
pub(crate) fn peer_port() -> u16 {
    static PORT: OnceLock<u16> = OnceLock::new();
    *PORT.get_or_init(|| {
        std::env::var("HUT_PEER_PORT")
            .ok()
            .and_then(|p| p.trim().parse::<u16>().ok())
            .filter(|p| *p != 0 && *p < u16::MAX)
            .unwrap_or(PEER_PORT)
    })
}

/// A peer that connects and then says nothing must not hold a task (and a
/// pairing slot's worth of attention) forever. Covers TLS + WS upgrade + hello.
const PEER_HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

type PeerTlsStream = tokio_rustls::server::TlsStream<tokio::net::TcpStream>;

/// Bring up the peer listener, or explain once why there isn't one.
///
/// Deliberately no TLS config here: the pin set is read from the pairings
/// store per accepted connection (`peer_acceptor`), so pairings made — or
/// revoked — while we serve take effect on the very next handshake. Binding
/// unconditionally is safe for the same reason: with no pairings yet the
/// per-connection acceptor refuses everyone, and a bound-but-refusing port is
/// exactly what lets a pairing completed mid-serve start working without a
/// restart.
///
/// Idempotent, and independent of any serve: the first caller binds, everyone
/// after is a no-op. That is the point. The peer surface used to come up only
/// inside `web::start`, so an install that had never run `th web` — a plain
/// double-click of the .app, which is how most machines run — advertised
/// nothing, browsed for nobody, and left port 6769 unbound. It could neither
/// see another device nor be seen by one, and the symptom read as "pairing is
/// broken" when in fact no pairing surface had ever been switched on. Presence
/// belongs to the process, so it is started from both launch paths and torn
/// down by neither.
pub(crate) fn ensure_peer_listener(app: &AppHandle) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    // Fixed port, unlike the browser listener's fall-back-to-random: a peer
    // that can't find us is a peer we can't be reached on at all, and silently
    // moving would make that look like a pairing problem.
    let port = peer_port();
    let listener = match std::net::TcpListener::bind(("0.0.0.0", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("hut: peer port {port} unavailable: {e}");
            return;
        }
    };
    if let Err(e) = listener.set_nonblocking(true) {
        eprintln!("hut: peer listener: {e}");
        return;
    }

    // A peer bridge is not part of any serve, so this Ctx carries none of a
    // serve's identity: no token (a peer authenticates with its pinned
    // certificate, never a bearer string), no base path, and gen 0 — the "no
    // live generation" value, which is exactly right for a bridge that outlives
    // `th web stop` and predates `th web start`. `control` is unread on this
    // path (only the HTTP `/__hut/stop` route consults it) but is minted rather
    // than left empty, so it can never compare equal to an absent query param.
    let ctx = Ctx {
        app: app.clone(),
        token: None,
        base_path: String::new(),
        control: crate::cli::random_hex().unwrap_or_default(),
        gen: 0,
    };
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("hut: peer listener: {e}");
                return;
            }
        };
        loop {
            let Ok((tcp, _addr)) = listener.accept().await else { break };
            let ctx = ctx.clone();
            tokio::spawn(async move { serve_peer(ctx, tcp).await });
        }
    });
}

/// The mTLS acceptor for one inbound peer, built per accepted connection
/// rather than once at bind (workspace.rs::peer_acceptor, same reasoning): a
/// pairing completed a minute ago must be honored, and one revoked a minute
/// ago refused, without restarting the serve. `Err` is the ordinary "no
/// identity or no pairings yet" state of an unpaired install, not a fault —
/// the connection is refused, the listener stays up.
fn peer_acceptor() -> Result<tokio_rustls::TlsAcceptor, String> {
    Ok(tokio_rustls::TlsAcceptor::from(crate::peer::route::server_tls()?))
}

/// TLS → identity → WebSocket, in that order, for one inbound peer.
///
/// The ordering is the security property: nothing this peer *says* is read
/// until the handshake has told us who it is. `presented_fingerprint` reads the
/// cert the peer proved possession of, and that value — never the hello's
/// self-declaration — is what resolves the pairing.
async fn serve_peer(ctx: Ctx, tcp: tokio::net::TcpStream) {
    let _ = tcp.set_nodelay(true);
    let acceptor = match peer_acceptor() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("th web: peer refused: {e}");
            return;
        }
    };
    let setup = tokio::time::timeout(PEER_HANDSHAKE_TIMEOUT, async {
        let tls = acceptor.accept(tcp).await.map_err(|e| format!("peer TLS refused: {e}"))?;
        // get_ref().1 is the ServerConnection; it derefs to the CommonState
        // holding the verified peer chain.
        let fingerprint = crate::peer::tls::presented_fingerprint(tls.get_ref().1)?;
        let ws = tokio_tungstenite::accept_hdr_async(tls, peer_path_check)
            .await
            .map_err(|e| format!("peer websocket refused: {e}"))?;
        Ok::<_, String>((ws, fingerprint))
    })
    .await;
    match setup {
        Ok(Ok((ws, fingerprint))) => peer_loop(ctx, ws, fingerprint).await,
        Ok(Err(e)) => eprintln!("th web: peer refused: {e}"),
        Err(_) => eprintln!("th web: peer refused: handshake timed out"),
    }
}

/// This listener serves one path and nothing else. Cheap, but it keeps a
/// misrouted client from being handed a live invoke bridge by accident.
fn peer_path_check(
    req: &tokio_tungstenite::tungstenite::handshake::server::Request,
    res: tokio_tungstenite::tungstenite::handshake::server::Response,
) -> Result<
    tokio_tungstenite::tungstenite::handshake::server::Response,
    tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
> {
    if req.uri().path() != crate::peer::route::PEER_WS_PATH {
        let mut err = tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
        *err.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::NOT_FOUND;
        return Err(err);
    }
    Ok(res)
}

/// The peer's identity, bound to the certificate it just proved it holds.
///
/// mTLS says "this caller holds *a* cert we pinned"; with more than one pairing
/// that is not an identity. The hello's `fingerprint` is the peer's own claim
/// about itself, so paired A could present A's cert and type B's fingerprint to
/// inherit B's client id — and with it B's terminals. So the claim
/// is only ever compared against `tls_fingerprint`; a mismatch is an
/// impersonation attempt, not a protocol hiccup, and is logged as one.
fn bind_peer_identity(tls_fingerprint: &str, greeting: &Value) -> Result<String, String> {
    let (claimed, _negotiated) = crate::peer::route::check_hello(greeting)?;
    let claimed = crate::peer::normalize_fingerprint(&claimed);
    if claimed != crate::peer::normalize_fingerprint(tls_fingerprint) {
        return Err(format!(
            "SECURITY: peer authenticated as {tls_fingerprint} claimed to be {claimed}; refusing"
        ));
    }
    Ok(tls_fingerprint.to_string())
}

/// A forwarded frame arrives with `conn: null` — the peer nulls it before
/// sending, because the machine that owns the files runs the command locally.
/// Enforce it here as well, for ANY non-null shape, because each shape a conn
/// could take is its own defect: a peer-shaped one would have us forward the
/// frame onward, and A→B→A is a loop neither side can see; an SSH-shaped one
/// would run the command over *our* russh pool — a peer must never borrow this
/// machine's SSH keys to reach a third one. A missing or already-null conn is
/// left untouched, so the honest case pays one probe and no write.
fn force_local_conn(args: &mut Value) {
    if let Some(obj) = args.as_object_mut() {
        if obj.get("conn").is_some_and(|c| !c.is_null()) {
            obj.insert("conn".into(), Value::Null);
        }
    }
}

/// One paired peer's bridge. Deliberately `client_loop`'s shape — hello, one
/// writer task, an event pump, invoke frames dispatched concurrently — with the
/// capability handshake in front of it and the peer's pairing id standing in
/// for a browser's clientId.
///
/// `tls_fingerprint` comes from the handshake and nowhere else; see
/// `bind_peer_identity`.
async fn peer_loop(
    ctx: Ctx,
    socket: tokio_tungstenite::WebSocketStream<PeerTlsStream>,
    tls_fingerprint: String,
) {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WsMessage;
    let app = ctx.app.clone();
    let (mut sink, mut stream) = socket.split();

    // Handshake first: `{proto, build, caps[]}` both ways before a single
    // command is honored, so a version-skewed pair degrades to SSH on the
    // dialer's side instead of failing mid-command on ours.
    let greeting = match tokio::time::timeout(PEER_HANDSHAKE_TIMEOUT, stream.next()).await {
        Ok(Some(Ok(WsMessage::Text(t)))) => t,
        _ => return,
    };
    let Ok(greeting) = serde_json::from_str::<Value>(&greeting) else { return };
    let Ok(hello) = crate::peer::route::local_hello() else { return };
    let fingerprint = match bind_peer_identity(&tls_fingerprint, &greeting) {
        Ok(fp) => fp,
        Err(e) => {
            eprintln!("th web: peer refused: {e}");
            // Our hello still goes out, so a dialer on another protocol can
            // name the machine to update instead of seeing a dropped link.
            // It says nothing the certificate didn't.
            let _ = sink.send(WsMessage::text(hello.to_string())).await;
            return;
        }
    };
    // The handshake proved this caller holds *this* cert; the store lookup is
    // what turns that into the stable pairing id everything downstream (claims,
    // logs, the UI) names it by.
    let Some(pairing) = crate::peer::store::by_fingerprint(&fingerprint) else {
        eprintln!("th web: peer {fingerprint} is not in the pairings store");
        return;
    };
    crate::peer::store::touch(&fingerprint); // identity proven: stamp last_seen
    if sink.send(WsMessage::text(hello.to_string())).await.is_err() {
        return;
    }
    // A client asking for its workspace's hut-server says so first
    // (`peer::transport`); the link is then that server's, not a
    // `dispatch/1` bridge.
    let Some(Ok(first)) = stream.next().await else { return };
    if let Some(request) = crate::peer::serve::server_request(&first) {
        return crate::peer::serve::serve(sink, stream, fingerprint, request).await;
    }

    let client_id = peer_client_id(&pairing.id);
    bump_clients(&app, 1);
    client_connected(&client_id);

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(WsMessage::text(text)).await.is_err() {
                break;
            }
        }
    });
    // Peers get the event fanout too: that is how a terminal this peer spawned
    // here streams back to it (its route.rs re-emits our events on its own bus).
    let pump = tokio::spawn(pump_events(events().subscribe(), tx.clone()));

    // No serve generation governs this bridge — `ensure_peer_listener` is its
    // only source, and that listener belongs to the process. It ends when the
    // socket does, which for a pinned peer is the only honest end condition:
    // stopping the browser surface is not a statement about a paired device.
    let mut first = Some(first);
    loop {
        let msg = match first.take() {
            Some(msg) => msg,
            None => match stream.next().await {
                Some(Ok(msg)) => msg,
                _ => break,
            },
        };
        let WsMessage::Text(text) = msg else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        match v.get("type").and_then(|t| t.as_str()) {
            Some("invoke") => {
                let id = v.get("id").cloned().unwrap_or(Value::Null);
                let cmd = v.get("cmd").and_then(|c| c.as_str()).unwrap_or("").to_string();
                let mut args = v.get("args").cloned().unwrap_or_else(|| json!({}));
                force_local_conn(&mut args);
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
    // Same grace as a browser: a peer that reconnects (a flapping LAN, a
    // `brew upgrade` on its side) re-claims its terminals with the same id
    // instead of having them hung up under it.
    client_disconnected(&app, client_id);
}

/// POST /__hut/stop?ctl=… — the graceful "stop web" `th web stop` delivers
/// instead of a blind SIGTERM. A windowless process exists for the server
/// alone, so it exits; a GUI host sheds only its web surface and keeps every
/// window and local terminal alive.
async fn control_stop(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    uri: Uri,
) -> Response {
    if !query_param(&uri, "ctl").is_some_and(|c| ct_eq(&c, &ctx.control)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let app = ctx.app.clone();
    let my_gen = ctx.gen;
    let windowless = app.webview_windows().is_empty();
    tauri::async_runtime::spawn(async move {
        // Let the 200 flush before the transport goes away.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        // The stop is bound to the serve that authorized it: if that serve
        // already ended (a racing stop) or was replaced by a re-absorbed new
        // serve, this deferred teardown must not fire against the newcomer.
        if !serve_gen_is_live(my_gen) {
            return;
        }
        if windowless {
            app.exit(0); // RunEvent::Exit removes state.json
        } else {
            stop_serving(&app);
        }
    });
    (
        StatusCode::OK,
        json!({ "stopped": true, "mode": if windowless { "process" } else { "listener" } })
            .to_string(),
    )
        .into_response()
}

fn announce(opts: &WebOpts, port: u16, token: Option<&str>, tls: bool) {
    let scheme = if tls { "https" } else { "http" };
    eprintln!("th web: serving on {}:{port}", opts.host);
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

/// Decrement a client counter without ever wrapping below zero (a client that
/// outlived a stop_serving reset would otherwise drive it to usize::MAX).
fn dec_clamped(c: &AtomicUsize) -> usize {
    c.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| Some(v.saturating_sub(1)))
        .map(|prev| prev.saturating_sub(1))
        .unwrap_or(0)
}

/// Refresh the clients count (cheap, called per (dis)connect).
fn bump_clients(app: &AppHandle, delta: isize) {
    let Some(st) = app.try_state::<WebState>() else { return };
    if delta > 0 {
        st.clients.fetch_add(1, Ordering::Relaxed);
    } else {
        dec_clamped(&st.clients);
    }
    refresh_state_file(app);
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

/// Compare secrets without an early exit: fold every byte's XOR so the time
/// taken doesn't leak how much of a guess matched.
fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Constant shape: token in ?tkn= or in our cookie. None token == open server.
fn authorized(ctx: &Ctx, uri: &Uri, headers: &HeaderMap) -> bool {
    let Some(expected) = &ctx.token else { return true };
    query_param(uri, "tkn").is_some_and(|t| ct_eq(&t, expected))
        || cookie_token(headers).is_some_and(|t| ct_eq(&t, expected))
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
        // Chrome rejects a manifest served as anything else, so the install
        // prompt and the home-screen icons hang off this one arm.
        "webmanifest" => "application/manifest+json",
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

// --- image-bundled web fonts ------------------------------------------------
//
// The UI is `include_dir!`-embedded, so anything under ui/ is compiled into
// every binary on every platform. The container's UI face and emoji font have
// no business in a macOS dmg, so they ship in the *image* instead
// (docker/fonts, installed to the directory below) and are served from disk.
//
// This is separate from the userfont index on purpose: these are .woff2, which
// the sfnt parser in fonts.rs cannot read (the tables are brotli-compressed),
// and web fonts on a server don't need discovering — the manifest beside them
// says what they are.

/// Where the image puts its web fonts. Overridable so a non-Docker deployment
/// can point at its own directory.
fn webfonts_dir() -> std::path::PathBuf {
    std::env::var_os("HUT_WEBFONTS_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/usr/local/share/term.hut/webfonts"))
}

/// `fonts.json` from that directory, verbatim, or `[]` when there is none —
/// an install without bundled fonts is the normal case, not an error.
async fn webfonts_manifest(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !authorized(&ctx, &uri, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let body = std::fs::read(webfonts_dir().join("fonts.json")).unwrap_or_else(|_| b"[]".to_vec());
    Response::builder()
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// One font file out of that directory. The name is a single path segment with
/// no separators and no dots-dot, so the join can't escape — the manifest is
/// the only thing that should ever be naming these.
async fn webfont(
    axum::extract::State(ctx): axum::extract::State<Ctx>,
    axum::extract::Path(name): axum::extract::Path<String>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !authorized(&ctx, &uri, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if name.is_empty() || name.contains(['/', '\\']) || name.contains("..") {
        return StatusCode::NOT_FOUND.into_response();
    }
    match std::fs::read(webfonts_dir().join(&name)) {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, font_mime(&name))
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Content type for a font file. Wrong here isn't fatal — the @font-face
/// `format()` hint is what browsers actually dispatch on — but a woff2 served
/// as `font/ttf` trips strict CORS-ish font sniffing in some proxies, and it
/// costs one match to be right.
fn font_mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "otf" | "otc" => "font/otf",
        _ => "font/ttf",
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
            .header(header::CONTENT_TYPE, font_mime(&abs))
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
    // WS reconnects, fresh on reload); until it arrives, a unique id stands in
    // (a shared stand-in would entangle two un-greeted clients' ownership).
    let mut client_id = ws_client_id(&anon_client_id());
    let mut greeted = false;

    // Severance: an upgraded WS outlives listener shutdown (axum runs it in a
    // detached task), so the loop also watches the serve generation and exits
    // the moment this serve is stopped or replaced — no lingering invoke
    // bridge, no eavesdropping on a later serve's event fanout.
    let my_gen = ctx.gen;
    let mut gen_rx = serve_gen_watch().subscribe();

    while serve_gen_is_live(my_gen) {
        let msg = tokio::select! {
            m = stream.next() => m,
            _ = wait_serve_gen_end(my_gen, &mut gen_rx) => break,
        };
        let Some(Ok(msg)) = msg else { break };
        let Message::Text(text) = msg else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        match v.get("type").and_then(|t| t.as_str()) {
            Some("hello") => {
                if let Some(c) = v.get("client").and_then(|c| c.as_str()) {
                    client_id = ws_client_id(c);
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

    /// A peer is just another client id: its claims live in the same map, in a
    /// namespace of its own, so the arbitration that already stops two browsers
    /// driving one terminal covers a peer and a browser too — and a browser's
    /// departure hangs up only ITS shells, never the ones a peer is driving.
    #[test]
    fn a_peer_claims_terminals_as_a_client_of_its_own() {
        let (browser, peer) = (ws_client_id("page-1"), peer_client_id("dev-7f3a"));
        assert_ne!(browser, peer, "a peer id can never collide with a browser's");
        claim_term(&browser, "t-browser-owned");
        claim_term(&peer, "t-peer-owned");
        assert!(
            is_web_owned("t-peer-owned"),
            "a peer's terminal is reap-protected exactly like a browser's"
        );

        let hung = expire_client_for_test(&browser);
        assert_eq!(hung, vec!["t-browser-owned".to_string()], "only the browser's own shells");
        assert!(
            is_web_owned("t-peer-owned"),
            "another client's departure must not touch the peer's terminal"
        );
        release_term("t-peer-owned");
        release_term("t-browser-owned");
    }

    fn greeting(claimed_fingerprint: &str) -> Value {
        json!({
            "type": "hello",
            "fingerprint": claimed_fingerprint,
            "hello": crate::peer::caps::PeerHello::local(),
        })
    }

    /// The impersonation the pairing store cannot see: paired peer A completes
    /// mTLS with A's own pinned cert, then types B's fingerprint into its
    /// hello. Trusting the hello would hand A the client id B's terminals are
    /// claimed under.
    #[test]
    fn a_peer_cannot_claim_a_fingerprint_its_certificate_does_not_carry() {
        let (cert_a, cert_b) = ("a".repeat(64), "b".repeat(64));
        let err = bind_peer_identity(&cert_a, &greeting(&cert_b))
            .expect_err("a claim the handshake did not prove must be refused");
        assert!(err.starts_with("SECURITY:"), "impersonation is logged as an attack: {err}");
        assert!(err.contains(&cert_a) && err.contains(&cert_b), "both names, for the log");
    }

    /// The honest case still works, and the identity that comes out is the
    /// TLS one — the hello only ever agrees with it.
    #[test]
    fn a_peer_whose_claim_matches_its_certificate_is_accepted() {
        let fp = "c".repeat(64);
        assert_eq!(bind_peer_identity(&fp, &greeting(&fp)).expect("matching claim"), fp);
        // Pinning tolerates 3A:F1:… input, so the binding must compare the
        // same way the verifier does or a cosmetic difference reads as attack.
        let pretty = fp.as_bytes().chunks(2).map(|c| String::from_utf8_lossy(c).to_uppercase()).collect::<Vec<_>>().join(":");
        assert_eq!(bind_peer_identity(&fp, &greeting(&pretty)).expect("same fingerprint"), fp);
    }

    /// The handshake happened, but the frame is not a hello: refuse before the
    /// store lookup, not after.
    #[test]
    fn a_bound_identity_still_requires_a_usable_hello() {
        let fp = "d".repeat(64);
        assert!(bind_peer_identity(&fp, &json!({ "type": "invoke" })).is_err());
    }

    /// A frame off the peer socket executes locally, whatever conn it claims.
    /// The peer-shaped case is the forwarding loop; the SSH-shaped case is the
    /// one that matters most — a peer must never reach a third machine on this
    /// machine's SSH keys — and it is exactly the shape `Option<SshConn>`
    /// WOULD deserialize, so nothing downstream catches it if this doesn't.
    #[test]
    fn a_peers_invoke_conn_is_forced_local_whatever_its_shape() {
        for conn in [
            json!({ "kind": "peer", "id": "p1" }),
            json!({ "host": "third-box", "user": "hutson", "port": 22 }),
        ] {
            let mut args = json!({ "conn": conn, "path": "/repo" });
            force_local_conn(&mut args);
            assert_eq!(args["conn"], Value::Null, "every non-null conn is nulled");
            assert_eq!(args["path"], json!("/repo"), "the rest of the frame rides verbatim");
        }

        // The honest cases are left exactly as they arrived: null stays null,
        // and a missing key is not conjured into an explicit one.
        let mut nulled = json!({ "conn": Value::Null, "path": "/repo" });
        force_local_conn(&mut nulled);
        assert_eq!(nulled, json!({ "conn": Value::Null, "path": "/repo" }));
        let mut absent = json!({ "path": "/repo" });
        force_local_conn(&mut absent);
        assert_eq!(absent, json!({ "path": "/repo" }));
    }

    /// The pairing-lifecycle property of the peer listener: the pin set is
    /// resolved from the store per accepted connection, so a pairing added
    /// after the listener came up is honored by the next handshake. The store
    /// path is injected (`server_tls` hardwires `~/.term.hut`), so this drives
    /// the same construction `peer_acceptor` performs — `server_config` over
    /// `store.fingerprints()` — at the same moment it performs it: accept
    /// time, not bind time. The bind-time config is kept and re-tried to prove
    /// it is the rebuild that admits the peer, not anything about the store
    /// object itself.
    /// A temp dir no other test can ever share: process id for cross-run
    /// uniqueness, a sequence number for uniqueness *within* the run. Tag-only
    /// naming is how tests in different modules collide — two helpers pick the
    /// same tag, and whichever finishes first `remove_dir_all`s the identity
    /// the other is still writing.
    fn unique_tmpdir(tag: &str) -> std::path::PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "termhut-web-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        dir
    }

    #[test]
    fn a_pairing_added_after_the_listener_came_up_is_honored_per_accept() {
        use crate::peer::{identity, tls, Pairing, PairingStore};

        let dir = unique_tmpdir("peer-accept");
        std::fs::create_dir_all(dir.join("srv")).expect("tmpdir");
        std::fs::create_dir_all(dir.join("cli")).expect("tmpdir");
        let server = identity::load_or_create_at(&dir.join("srv")).expect("server identity");
        let client = identity::load_or_create_at(&dir.join("cli")).expect("client identity");
        let store = PairingStore::load_from(dir.join("pairings.json")).expect("store");

        // "Listener start": no pairings yet. The listener still binds; the
        // config of this moment pins nothing and must refuse everyone.
        let at_bind = Arc::new(
            tls::server_config(&server, &store.fingerprints().expect("fps")).expect("config"),
        );

        // The pairing lands while we serve.
        store
            .add(Pairing::new("laptop", client.fingerprint(), None))
            .expect("pair mid-serve");

        // "Accept": the config is rebuilt from the store for this connection.
        let per_accept = Arc::new(
            tls::server_config(&server, &store.fingerprints().expect("fps")).expect("config"),
        );

        let dial = |cfg: Arc<tokio_rustls::rustls::ServerConfig>| {
            let c_cfg = Arc::new(
                tls::client_config(&client, &[server.fingerprint().to_string()])
                    .expect("client config"),
            );
            tauri::async_runtime::block_on(async move {
                let (a, b) = tokio::io::duplex(64 * 1024);
                let accept = tokio_rustls::TlsAcceptor::from(cfg).accept(a);
                let connect = async {
                    let name = rustls_pki_types::ServerName::try_from(tls::PEER_SERVER_NAME)
                        .expect("name");
                    tokio_rustls::TlsConnector::from(c_cfg).connect(name, b).await
                };
                let (accepted, _connected) = tokio::join!(accept, connect);
                accepted.map(|tls| {
                    tls::presented_fingerprint(tls.get_ref().1).expect("client identity")
                })
            })
        };

        let seen = dial(per_accept).expect("a pairing made mid-serve admits its peer");
        assert_eq!(seen, client.fingerprint(), "and it is that peer the handshake proves");
        assert!(
            dial(at_bind).is_err(),
            "the bind-time pin set refuses the same peer — per-accept rebuild is the fix"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A failed *fresh* spawn unwinds its claim; a failed respawn must not
    /// release an id a live shell still uses (dispatch gates on this bool).
    #[test]
    fn claim_term_reports_whether_the_claim_is_new() {
        assert!(claim_term("c-claim", "t-claim-x"), "first claim is new");
        assert!(!claim_term("c-claim", "t-claim-x"), "re-claim of the same id is not");
        release_term("t-claim-x");
    }

    /// Blocker A: an established WS survives listener shutdown (upgraded
    /// connections run in detached tasks), so stop must invalidate the serve
    /// generation and client loops must notice and exit.
    #[test]
    fn stopping_a_serve_generation_severs_stale_clients() {
        let gen = begin_serve_gen();
        assert!(serve_gen_is_live(gen), "a freshly begun generation is live");
        end_serve_gen();
        assert!(
            !serve_gen_is_live(gen),
            "after stop, frames/clients from the previous generation are dead"
        );

        // A client loop waiting on that generation is released promptly
        // instead of holding its bridge open forever.
        let mut rx = serve_gen_watch().subscribe();
        tauri::async_runtime::block_on(async move {
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                wait_serve_gen_end(gen, &mut rx),
            )
            .await
            .expect("client loop must be released when its generation ends");
        });

        // A later re-serve is a NEW generation: the old one stays dead.
        let gen2 = begin_serve_gen();
        assert!(serve_gen_is_live(gen2));
        assert!(!serve_gen_is_live(gen), "re-absorb must not resurrect old clients");
        end_serve_gen();
    }

    /// Minor D: a disconnect racing a stop_serving reset must clamp at zero,
    /// not wrap the counter to usize::MAX.
    #[test]
    fn client_disconnect_never_underflows_the_client_count() {
        let c = AtomicUsize::new(2);
        assert_eq!(dec_clamped(&c), 1);
        assert_eq!(dec_clamped(&c), 0);
        assert_eq!(dec_clamped(&c), 0, "decrement below zero reports zero");
        assert_eq!(c.load(Ordering::Relaxed), 0, "counter itself must not wrap");
    }

    /// A bad --tls-cert/--tls-key pair must fail start() up front, before any
    /// serving state is published — a spawned task bailing later would leave
    /// is_serving() true forever and block re-absorb (the H defect class).
    #[test]
    fn unparseable_tls_pems_fail_before_any_state_is_published() {
        let dir = std::env::temp_dir();
        let cert = dir.join(format!("hut-bad-cert-{}", std::process::id()));
        let key = dir.join(format!("hut-bad-key-{}", std::process::id()));
        std::fs::write(&cert, "not a pem").unwrap();
        std::fs::write(&key, "also not a pem").unwrap();
        let r = load_tls_config(&cert.display().to_string(), &key.display().to_string());
        let _ = std::fs::remove_file(&cert);
        let _ = std::fs::remove_file(&key);
        assert!(r.is_err(), "garbage PEMs must be rejected synchronously in start()");
    }

    /// Minor G: secret comparison must be correct for the equality cases the
    /// auth paths rely on (timing behavior is by construction: full fold).
    #[test]
    fn secret_compare_matches_only_exact_secrets() {
        assert!(ct_eq("deadbeef", "deadbeef"));
        assert!(!ct_eq("deadbeef", "deadbeee"));
        assert!(!ct_eq("deadbeef", "deadbee"), "prefix must not pass");
        assert!(!ct_eq("", "deadbeef"));
        assert!(ct_eq("", ""));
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
