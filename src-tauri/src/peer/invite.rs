// Pairing on the network, with no channel to borrow trust from.
//
// The v1 flow bootstrapped over SSH because "something has to carry two
// fingerprints between machines that do not yet trust each other". That framing
// hid the answer already sitting in `peer::sas_words`: six words derived from
// *both* device keys plus a session nonce, read off two screens by one person,
// ARE the authentication. They do not need a secure channel to ride on — they
// need a channel whose two endpoints are bound into the words.
//
// So pairing rides a plain TLS session with nothing pinned in either direction
// (`tls::pairing_client_config` / `pairing_server_config`), and every SAS input
// is taken from `presented_fingerprint` — the key each end proved possession of
// during *this* handshake — never from a field either side typed into JSON. An
// attacker who terminates the connection has to present their own key to at
// least one side, which moves that side's words. The users compare, disagree,
// and decline.
//
// Two rules keep an open pairing port from being an open door:
//
// * THE RESPONDER ARMS. There is no listener until a user asks for one, and it
//   goes away on close, on a completed pair, or after ARM_TTL. Nothing on the
//   network can make an un-armed machine display a pairing prompt, which is the
//   difference between "pairing is available" and "pairing is soliciting".
//
// * BOTH SIDES ANSWER. Each user approves on their own screen, over the same
//   nonce, and the pairing is written only if both said yes. A session is
//   consumed by the first answer of any kind — a wrong answer is spent, not
//   retried, for the same reason `commands.rs` consumes an offer.
//
// The wire, one JSON text frame per line, over `PAIR_WS_PATH`:
//
//   → {"type":"offer","proto":1,"build":…,"nonce":<hex>,"name":<hostname>}
//   ← {"type":"offered","proto":1,"build":…,"name":<hostname>}
//   ⇄ {"type":"answer","approved":<bool>}          (each side, when its user answers)
//
// `proto` is checked but `build` is not: a build mismatch is something the
// *link* negotiates later (caps.rs), and refusing to pair over it would make
// two machines unable to establish the trust they need in order to discover
// they disagree.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;

use crate::peer::caps::PROTO_VERSION;
use crate::peer::identity::DeviceIdentity;
use crate::peer::tls::PEER_SERVER_NAME;
use crate::peer::{normalize_fingerprint, sas_words, Pairing, PairingStore};

/// Where a device listens while it is armed. One past the RPC port, which is
/// one past `--sync-port`; the three are contiguous on purpose so a firewall
/// rule is a range a human can remember. The port dialed when the user gives
/// none; this daemon's own is [`pair_port`].
pub const PAIR_PORT: u16 = crate::web::PEER_PORT + 1;

/// The port this daemon's pairing listener binds: one past its RPC port
/// (`web::peer_port`).
fn pair_port() -> u16 {
    crate::web::peer_port() + 1
}

/// The pairing listener serves this path and nothing else.
pub const PAIR_WS_PATH: &str = "/peer/pair";

/// How long an armed device stays armed with nobody pairing. Long enough to
/// walk to the other machine, short enough that "I opened that yesterday" is
/// not a state the app can be in.
const ARM_TTL: Duration = Duration::from_secs(300);

/// How long a session waits for its own user, and then for the other one.
/// Generous on both counts: the whole task is a person comparing six words.
const ANSWER_TTL: Duration = Duration::from_secs(180);

/// Dial + TLS + WS + the first exchange. A device that is not armed refuses the
/// TCP connection outright, so this only bounds the reachable-but-silent case.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Fired at every client when a session opens on this machine because someone
/// else dialed it. The payload is `SessionView`.
const OFFER_EVENT: &str = "peer://offer";

/// Fired when the armed window opens or closes, so the pane can say which.
const ARMED_EVENT: &str = "peer://armed";

// --- what the UI sees --------------------------------------------------------

/// One open pairing session, from the perspective of the machine showing it.
/// Both roles produce the same shape — the words are symmetric, so there is
/// nothing for a "who started it" field to change.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub session_id: String,
    pub sas: Vec<String>,
    /// What the other machine calls itself. Display only, never trusted — it
    /// arrives in a JSON field, unlike the fingerprint.
    pub remote_name: String,
    /// The key the far end proved it holds during this handshake.
    pub remote_fingerprint: String,
    /// True when this machine dialed. The UI words the prompt differently for
    /// an unsolicited offer, which is the one case where the user did not just
    /// press a button.
    pub initiated: bool,
}

/// The end of a session, whichever way it went.
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub paired: bool,
    /// The store id of the new pairing, when there is one.
    pub id: Option<String>,
    /// Why not, when `paired` is false and the reason is not simply "declined".
    pub reason: Option<String>,
}

// --- the session table -------------------------------------------------------

struct Session {
    view: SessionView,
    /// Delivers this machine's answer to the task holding the socket.
    answer: oneshot::Sender<bool>,
    /// Resolves once that task has exchanged answers and written (or not
    /// written) the pairing.
    outcome: oneshot::Receiver<Outcome>,
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static S: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn take_session(id: &str) -> Option<Session> {
    sessions().lock().ok()?.remove(id)
}

// --- arming ------------------------------------------------------------------

struct Armed {
    stop: oneshot::Sender<()>,
    until: std::time::Instant,
}

fn armed() -> &'static Mutex<Option<Armed>> {
    static A: OnceLock<Mutex<Option<Armed>>> = OnceLock::new();
    A.get_or_init(|| Mutex::new(None))
}

/// Whether this machine is currently accepting pairing connections, and for how
/// much longer. `0` seconds means "not armed" — the pane renders one state from
/// one number rather than two fields that can disagree.
pub fn armed_secs() -> u64 {
    let guard = match armed().lock() {
        Ok(g) => g,
        Err(_) => return 0,
    };
    match guard.as_ref() {
        Some(a) => a.until.saturating_duration_since(std::time::Instant::now()).as_secs(),
        None => 0,
    }
}

/// Open the pairing window: bind the listener and start accepting. Re-arming
/// while armed just extends the window — a user pressing the button twice means
/// "I still want this", not "tear down the socket someone may be mid-handshake
/// on".
pub fn arm(app: &AppHandle) -> Result<u64, String> {
    // Fail before binding anything if this install has no device identity: an
    // armed listener that cannot present a certificate is a port that refuses
    // every connection while telling the user it is waiting.
    let identity = crate::peer::identity::load_or_create()?;

    let mut guard = armed().lock().map_err(|_| "pairing arm lock poisoned")?;
    if let Some(a) = guard.as_mut() {
        a.until = std::time::Instant::now() + ARM_TTL;
        announce_armed(app);
        return Ok(ARM_TTL.as_secs());
    }

    let port = pair_port();
    let listener = std::net::TcpListener::bind(("0.0.0.0", port))
        .map_err(|e| format!("pairing port {port} unavailable: {e}"))?;
    listener.set_nonblocking(true).map_err(|e| format!("pairing listener: {e}"))?;

    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    let app_for_loop = app.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("th peer: pairing listener: {e}");
                return;
            }
        };
        loop {
            // Recomputed every pass rather than pinned once, so re-arming
            // actually extends the socket's life instead of only the number
            // the pane is counting down. Zero means the window has lapsed.
            let left = armed_secs();
            if left == 0 {
                break;
            }
            // The window closes on its own even if no client ever calls
            // disarm — a GUI that was force-quit must not leave the port armed.
            let deadline = tokio::time::sleep(Duration::from_secs(left.min(30)));
            tokio::pin!(deadline);
            let accepted = tokio::select! {
                a = listener.accept() => a,
                _ = &mut stop_rx => break,
                _ = &mut deadline => continue,
            };
            let Ok((tcp, addr)) = accepted else { break };
            let app = app_for_loop.clone();
            let id = identity.clone();
            tokio::spawn(async move {
                if let Err(e) = accept_one(app, tcp, addr, id).await {
                    eprintln!("th peer: pairing refused: {e}");
                }
            });
        }
        // Whoever ended the loop, the armed state must follow the socket. This
        // is the only place that clears it on expiry.
        if let Ok(mut g) = armed().lock() {
            *g = None;
        }
        announce_armed(&app_for_loop);
    });

    *guard = Some(Armed { stop: stop_tx, until: std::time::Instant::now() + ARM_TTL });
    drop(guard);
    announce_armed(app);
    Ok(ARM_TTL.as_secs())
}

/// Close the pairing window. Idempotent: closing one that already expired is
/// the ordinary case, since the pane calls this when it unmounts.
pub fn disarm(app: &AppHandle) {
    let taken = armed().lock().ok().and_then(|mut g| g.take());
    if let Some(a) = taken {
        let _ = a.stop.send(());
    }
    announce_armed(app);
}

fn announce_armed(app: &AppHandle) {
    crate::web::emit_all(app, ARMED_EVENT, json!({ "seconds": armed_secs() }));
}

// --- the responder -----------------------------------------------------------

async fn accept_one(
    app: AppHandle,
    tcp: tokio::net::TcpStream,
    addr: std::net::SocketAddr,
    identity: Arc<DeviceIdentity>,
) -> Result<(), String> {
    let _ = tcp.set_nodelay(true);
    let cfg = crate::peer::tls::pairing_server_config(&identity)?;
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));

    let (ws, presented) = tokio::time::timeout(DIAL_TIMEOUT, async {
        let tls = acceptor.accept(tcp).await.map_err(|e| format!("pairing TLS refused: {e}"))?;
        // Client auth is mandatory on this config, so a completed handshake
        // always has a leaf to fingerprint. That value is the only thing about
        // the caller this module ever believes.
        let fingerprint = crate::peer::tls::presented_fingerprint(tls.get_ref().1)?;
        let ws = tokio_tungstenite::accept_hdr_async(tls, pair_path_check)
            .await
            .map_err(|e| format!("pairing websocket refused: {e}"))?;
        Ok::<_, String>((ws, fingerprint))
    })
    .await
    .map_err(|_| "pairing handshake timed out".to_string())??;

    let (mut write, mut read) = ws.split();
    let offer = read_frame(&mut read, DIAL_TIMEOUT).await?;
    if offer["type"].as_str() != Some("offer") {
        return Err("first pairing frame was not an offer".into());
    }
    check_proto(&offer)?;
    let nonce = offer["nonce"].as_str().unwrap_or_default().trim().to_string();
    if nonce.is_empty() {
        return Err("pairing offer carries no nonce".into());
    }
    let remote_name = display_name(&offer, &addr.ip().to_string());

    write
        .send(Message::text(
            json!({
                "type": "offered",
                "proto": PROTO_VERSION,
                "build": env!("CARGO_PKG_VERSION"),
                "name": local_name(),
            })
            .to_string(),
        ))
        .await
        .map_err(|e| format!("pairing reply not sent: {e}"))?;

    let view = open_session(
        &identity,
        &presented,
        &nonce,
        remote_name,
        false,
    )?;
    crate::web::emit_all(&app, OFFER_EVENT, view.clone());
    run_session(app, view, write, read, addr.ip().to_string()).await;
    Ok(())
}

fn pair_path_check(
    req: &tokio_tungstenite::tungstenite::handshake::server::Request,
    res: tokio_tungstenite::tungstenite::handshake::server::Response,
) -> Result<
    tokio_tungstenite::tungstenite::handshake::server::Response,
    tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
> {
    if req.uri().path() != PAIR_WS_PATH {
        let mut err = tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
        *err.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::NOT_FOUND;
        return Err(err);
    }
    Ok(res)
}

// --- the initiator -----------------------------------------------------------

/// Dial a device and open a session. Returns as soon as the words exist, so the
/// caller can put them on screen; the socket lives on in a spawned task until
/// `answer` resolves it.
pub fn start(app: &AppHandle, host: &str, port: Option<u16>) -> Result<SessionView, String> {
    crate::ssh::block_on(start_async(app.clone(), host.to_string(), port.unwrap_or(PAIR_PORT)))
}

async fn start_async(app: AppHandle, host: String, port: u16) -> Result<SessionView, String> {
    let identity = crate::peer::identity::load_or_create()?;
    let cfg = crate::peer::tls::pairing_client_config(&identity)?;
    let nonce = crate::peer::new_session_nonce()?;

    let (ws, presented) = tokio::time::timeout(DIAL_TIMEOUT, async {
        let tcp = tokio::net::TcpStream::connect((host.as_str(), port))
            .await
            // The overwhelmingly common cause, said plainly: the far end has
            // not opened its pairing window. "Connection refused" would send
            // the user to look at firewalls.
            .map_err(|e| format!("{host} is not accepting pairing right now ({e})"))?;
        let _ = tcp.set_nodelay(true);
        let name = rustls_pki_types::ServerName::try_from(PEER_SERVER_NAME)
            .map_err(|e| format!("bad peer server name: {e}"))?;
        let tls = tokio_rustls::TlsConnector::from(Arc::new(cfg))
            .connect(name, tcp)
            .await
            .map_err(|e| format!("pairing TLS refused: {e}"))?;
        let presented = crate::peer::tls::presented_fingerprint(tls.get_ref().1)?;
        let (ws, _) =
            tokio_tungstenite::client_async(format!("ws://{PEER_SERVER_NAME}{PAIR_WS_PATH}"), tls)
                .await
                .map_err(|e| format!("pairing websocket refused: {e}"))?;
        Ok::<_, String>((ws, presented))
    })
    .await
    .map_err(|_| format!("{host} did not answer within {DIAL_TIMEOUT:?}"))??;

    let (mut write, mut read) = ws.split();
    write
        .send(Message::text(
            json!({
                "type": "offer",
                "proto": PROTO_VERSION,
                "build": env!("CARGO_PKG_VERSION"),
                "nonce": nonce,
                "name": local_name(),
            })
            .to_string(),
        ))
        .await
        .map_err(|e| format!("pairing offer not sent: {e}"))?;

    let offered = read_frame(&mut read, DIAL_TIMEOUT).await?;
    if offered["type"].as_str() != Some("offered") {
        return Err("the other machine did not accept the offer".into());
    }
    check_proto(&offered)?;
    let remote_name = display_name(&offered, &host);

    let view = open_session(&identity, &presented, &nonce, remote_name, true)?;
    let spawn_view = view.clone();
    tauri::async_runtime::spawn(async move {
        run_session(app, spawn_view, write, read, recorded_address(&host, port)).await;
    });
    Ok(view)
}

/// The address the initiator records for the device it paired with: the host
/// it dialed, plus the RPC port when pairing ran on a port other than the
/// default. The RPC port is always the one below the pairing port, so a
/// device reached on a non-default port stays reachable after pairing. An
/// IPv6 host is bracketed exactly once, whether or not it was typed with
/// brackets, and a zone (`%en0`) stays inside them.
fn recorded_address(host: &str, pair_port: u16) -> String {
    if pair_port == PAIR_PORT {
        return host.to_string();
    }
    let host = host.trim_matches(['[', ']']);
    let rpc = pair_port.saturating_sub(1);
    if host.contains(':') {
        format!("[{host}]:{rpc}")
    } else {
        format!("{host}:{rpc}")
    }
}

// --- the shared middle -------------------------------------------------------

/// Derive the words, register the session, hand back what to draw.
///
/// `remote_fp` is the handshake's answer, never a claim; `local` is our own
/// identity. Pairing with ourselves is refused here rather than downstream —
/// it is always a misconfiguration (an address that loops back), and the SAS it
/// would produce is a function of one key, which is to say meaningless.
fn open_session(
    local: &DeviceIdentity,
    remote_fp: &str,
    nonce: &str,
    remote_name: String,
    initiated: bool,
) -> Result<SessionView, String> {
    let local_fp = local.fingerprint().to_string();
    if normalize_fingerprint(remote_fp) == normalize_fingerprint(&local_fp) {
        return Err("that address is this machine — nothing to pair with".into());
    }
    let (answer_tx, answer_rx) = oneshot::channel::<bool>();
    let (outcome_tx, outcome_rx) = oneshot::channel::<Outcome>();
    let view = SessionView {
        session_id: crate::cli::random_hex()?,
        sas: sas_words(&local_fp, remote_fp, nonce),
        remote_name,
        remote_fingerprint: normalize_fingerprint(remote_fp),
        initiated,
    };
    sessions()
        .lock()
        .map_err(|_| "pairing session table poisoned")?
        .insert(view.session_id.clone(), Session { view: view.clone(), answer: answer_tx, outcome: outcome_rx });
    // The other ends of the same two channels, left for the socket task to
    // pick up by session id. They cannot travel in `Session` — the command
    // thread owns that — and threading them through two call sites with
    // different shapes (accept vs dial) is what this small handoff avoids.
    halves()
        .lock()
        .map_err(|_| "pairing session table poisoned")?
        .insert(view.session_id.clone(), (answer_rx, outcome_tx));
    Ok(view)
}

type Halves = (oneshot::Receiver<bool>, oneshot::Sender<Outcome>);

fn halves() -> &'static Mutex<HashMap<String, Halves>> {
    static H: OnceLock<Mutex<HashMap<String, Halves>>> = OnceLock::new();
    H.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Hold the socket until both users have answered, then write the pairing (or
/// not) and resolve the waiting command.
async fn run_session<S>(
    app: AppHandle,
    view: SessionView,
    mut write: futures_util::stream::SplitSink<tokio_tungstenite::WebSocketStream<S>, Message>,
    mut read: futures_util::stream::SplitStream<tokio_tungstenite::WebSocketStream<S>>,
    address: String,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let Some((answer_rx, outcome_tx)) = take_halves(&view.session_id) else { return };

    // Our user first. A timeout here is a decline: silence must never become
    // consent, and the far end is told so rather than left waiting out its own
    // clock.
    let ours = match tokio::time::timeout(ANSWER_TTL, answer_rx).await {
        Ok(Ok(a)) => a,
        _ => false,
    };
    let sent = write
        .send(Message::text(json!({ "type": "answer", "approved": ours }).to_string()))
        .await
        .is_ok();

    let theirs = if !ours || !sent {
        false
    } else {
        match read_frame(&mut read, ANSWER_TTL).await {
            Ok(v) if v["type"].as_str() == Some("answer") => {
                v["approved"].as_bool().unwrap_or(false)
            }
            _ => false,
        }
    };

    let outcome: Outcome = if ours && theirs {
        commit(&view, &address)
    } else if !ours {
        Outcome { paired: false, id: None, reason: None }
    } else {
        Outcome {
            paired: false,
            id: None,
            reason: Some(format!("{} declined the pairing", view.remote_name)),
        }
    };
    let paired = outcome.paired;
    // Whether or not anyone is still waiting on the command: the device list
    // has to refresh, and the session is over either way.
    let _ = outcome_tx.send(outcome);
    let _ = write.close().await;
    if let Some(sess) = take_session(&view.session_id) {
        drop(sess);
    }
    crate::peer::commands::announce_change(&app);
    // One pairing per armed window — but only a *successful* one closes it. A
    // decline, or a stray connection that hangs up, must leave the window open:
    // otherwise anything that can reach the port can close a user's pairing
    // window from across the network, over and over.
    if paired {
        disarm(&app);
    }
}

fn take_halves(id: &str) -> Option<Halves> {
    halves().lock().ok()?.remove(id)
}

/// Write the pairing. Both machines run this independently over the same words,
/// which is what makes the trust mutual rather than delegated.
fn commit(view: &SessionView, address: &str) -> Outcome {
    let pairing = Pairing::new(&view.remote_name, &view.remote_fingerprint, Some(address.to_string()));
    let id = pairing.id.clone();
    match PairingStore::load().and_then(|s| s.add(pairing)) {
        Ok(()) => Outcome { paired: true, id: Some(id), reason: None },
        Err(e) => Outcome { paired: false, id: None, reason: Some(e) },
    }
}

/// Deliver this machine's answer and wait for the session to settle.
pub fn answer(session_id: &str, approved: bool) -> Result<Outcome, String> {
    let Some(session) = take_session(session_id) else {
        // A decline for a session that is already gone is success: every exit
        // path from the dialog sends one, and any of them can land after an
        // expiry.
        if !approved {
            return Ok(Outcome { paired: false, id: None, reason: None });
        }
        return Err("that pairing session is no longer open — start again".into());
    };
    let Session { answer, outcome, .. } = session;
    if answer.send(approved).is_err() {
        return Err("the pairing connection closed before the answer landed".into());
    }
    crate::ssh::block_on(async move {
        match tokio::time::timeout(ANSWER_TTL + Duration::from_secs(5), outcome).await {
            Ok(Ok(o)) => Ok(o),
            Ok(Err(_)) => Err("the pairing connection dropped".to_string()),
            Err(_) => Err("the other machine never answered".to_string()),
        }
    })
}

/// Every session currently open on this machine — what a client that connected
/// mid-flow has to render, since it missed the event that announced it.
pub fn open_sessions() -> Vec<SessionView> {
    sessions().lock().map(|m| m.values().map(|s| s.view.clone()).collect()).unwrap_or_default()
}

// --- small shared pieces -----------------------------------------------------

async fn read_frame<S>(
    read: &mut futures_util::stream::SplitStream<tokio_tungstenite::WebSocketStream<S>>,
    within: Duration,
) -> Result<Value, String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    match tokio::time::timeout(within, read.next()).await {
        Ok(Some(Ok(Message::Text(t)))) => {
            serde_json::from_str::<Value>(&t).map_err(|e| format!("pairing frame is not JSON: {e}"))
        }
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) => Err("the other machine hung up".into()),
        Ok(Some(Ok(_))) => Err("pairing frame was not text".into()),
        Ok(Some(Err(e))) => Err(format!("pairing frame failed: {e}")),
        Err(_) => Err("the other machine went quiet".into()),
    }
}

/// A `proto` disagreement is refused *here*, before any words are shown. Two
/// machines that cannot speak the same pairing protocol have no business
/// deriving a SAS, because the derivation itself is part of the protocol.
fn check_proto(frame: &Value) -> Result<(), String> {
    match frame["proto"].as_u64() {
        Some(p) if p == PROTO_VERSION as u64 => Ok(()),
        Some(p) => Err(format!(
            "the other machine speaks pairing protocol {p}, this one speaks {PROTO_VERSION} — update the older one"
        )),
        None => Err("pairing frame carries no protocol version".into()),
    }
}

fn display_name(frame: &Value, fallback: &str) -> String {
    frame["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(64).collect::<String>())
        .unwrap_or_else(|| fallback.to_string())
}

fn local_name() -> String {
    crate::peer::commands::hostname()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_paired_address_carries_the_rpc_port_only_when_it_is_not_the_default() {
        assert_eq!(recorded_address("10.0.0.7", PAIR_PORT), "10.0.0.7");
        assert_eq!(recorded_address("127.0.0.1", 24002), "127.0.0.1:24001");
        assert_eq!(recorded_address("fe80::1", 24002), "[fe80::1]:24001");
        // What is recorded is what the dialing side reads back.
        assert_eq!(
            crate::peer::store::rpc_endpoint(&recorded_address("fe80::1", 24002)),
            Some(("fe80::1".to_string(), 24001))
        );
        // A host typed already bracketed is bracketed once, not twice.
        assert_eq!(recorded_address("[fe80::1]", 24002), "[fe80::1]:24001");
        // A zone-scoped link-local address keeps its zone inside the brackets.
        assert_eq!(recorded_address("fe80::1%en0", 24002), "[fe80::1%en0]:24001");
        assert_eq!(
            crate::peer::store::rpc_endpoint(&recorded_address("fe80::1%en0", 24002)),
            Some(("fe80::1%en0".to_string(), 24001))
        );
    }

    #[test]
    fn proto_must_match_before_any_words_are_derived() {
        assert!(check_proto(&json!({ "proto": PROTO_VERSION })).is_ok());
        assert!(check_proto(&json!({ "proto": PROTO_VERSION + 1 })).is_err());
        assert!(check_proto(&json!({})).is_err());
    }

    #[test]
    fn a_name_is_display_only_and_bounded() {
        assert_eq!(display_name(&json!({ "name": "studio" }), "1.2.3.4"), "studio");
        assert_eq!(display_name(&json!({ "name": "  " }), "1.2.3.4"), "1.2.3.4");
        assert_eq!(display_name(&json!({}), "1.2.3.4"), "1.2.3.4");
        let long = display_name(&json!({ "name": "x".repeat(500) }), "f");
        assert_eq!(long.len(), 64, "a hostile name cannot be unbounded");
    }

    #[test]
    fn answering_an_unknown_session_declines_quietly_and_approves_loudly() {
        // The dialog sends a decline on every exit path, including ones that
        // race an expiry; an approval for a session we no longer hold is a
        // real error the user has to see.
        assert!(answer("no-such-session", false).is_ok());
        assert!(answer("no-such-session", true).is_err());
    }

    #[test]
    fn an_unarmed_machine_reports_no_window() {
        assert_eq!(armed_secs(), 0);
    }

    fn identity_in(tag: &str) -> crate::peer::identity::DeviceIdentity {
        let dir = std::env::temp_dir().join(format!("termhut-invite-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        let id = crate::peer::identity::load_or_create_at(&dir).expect("identity");
        let _ = std::fs::remove_dir_all(&dir);
        id
    }

    #[test]
    fn a_machine_cannot_pair_with_itself() {
        // Always a misconfiguration — an address that loops back — and the SAS
        // it would produce is a function of one key plus a nonce, which is to
        // say it authenticates nothing. Refusing here keeps that from ever
        // reaching a screen that asks a human to trust it.
        let me = identity_in("self");
        let fp = me.fingerprint().to_string();
        let err = open_session(&me, &fp, "n", "me".into(), true).expect_err("must refuse");
        assert!(err.contains("this machine"), "{err}");
    }

    #[test]
    fn both_ends_of_one_handshake_derive_the_same_words() {
        // The property the whole scheme rests on, at the layer that actually
        // builds the screen: the initiator and the responder each call
        // open_session with *their own* identity and the other's observed
        // fingerprint, and must land on identical words.
        let (a, b) = (identity_in("end-a"), identity_in("end-b"));
        let nonce = "5ede1a0c";
        let seen_by_a = open_session(&a, b.fingerprint(), nonce, "b".into(), true).expect("a");
        let seen_by_b = open_session(&b, a.fingerprint(), nonce, "a".into(), false).expect("b");
        assert_eq!(seen_by_a.sas, seen_by_b.sas);
        assert_eq!(seen_by_a.sas.len(), crate::peer::SAS_WORD_COUNT);
        // Each side names the other, never itself.
        assert_eq!(seen_by_a.remote_fingerprint, normalize_fingerprint(b.fingerprint()));
        assert_eq!(seen_by_b.remote_fingerprint, normalize_fingerprint(a.fingerprint()));
        for v in [&seen_by_a, &seen_by_b] {
            assert!(take_session(&v.session_id).is_some(), "the session is answerable");
            assert!(take_session(&v.session_id).is_none(), "and answerable exactly once");
            halves().lock().expect("halves").remove(&v.session_id);
        }
    }

    #[test]
    fn a_substituted_key_moves_the_words() {
        // The MITM case at this layer: an attacker who terminates the
        // connection presents their own certificate to one side, so that side
        // derives different words and the comparison fails.
        let (a, b, attacker) = (identity_in("mitm-a"), identity_in("mitm-b"), identity_in("mitm-x"));
        let honest = open_session(&a, b.fingerprint(), "n", "b".into(), true).expect("honest");
        let tampered = open_session(&a, attacker.fingerprint(), "n", "b".into(), true).expect("mitm");
        assert_ne!(honest.sas, tampered.sas);
        for v in [&honest, &tampered] {
            take_session(&v.session_id);
            halves().lock().expect("halves").remove(&v.session_id);
        }
    }
}
