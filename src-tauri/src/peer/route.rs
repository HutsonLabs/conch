// The client half of peer RPC: dial a paired daemon over pinned mTLS and ship
// whole invoke frames to it. The server half lives in web/mod.rs; both speak
// the *same* frame shape the browser bridge already uses
//   { id, type:"invoke", cmd, args } → { id, ok } | { id, err }
// which is the whole point of the keystone decision — the peer runs the frame
// through its own `dispatch()` with `conn: null`, so every command that exists
// gains peer support without a per-command signature change.
//
// Connections are pooled by peer id, in the shape ssh.rs pools russh handles:
// a `conns` map of live connections, a `gates` map of per-key async mutexes so
// a launch that fires five commands at one peer at once opens ONE socket
// instead of five (four of which would be orphaned in the pool), and a
// `pooled()` that evicts a dead entry rather than merely skipping it.
// Deliberately the same pattern — a second connection-reuse idiom in this
// codebase would be one more thing to get subtly wrong.
//
// Failure is a failure. An earlier design re-routed a dead or version-skewed
// peer over the SSH connection it was paired from, which quietly moved the
// user's files onto a different transport and a different trust model without
// saying so. A peer link is the feature; SSH is a separate feature. So a peer
// that cannot be dialed, or whose daemon speaks a protocol this one does not,
// records `Degradation::Unavailable` and returns a plain error naming the fix
// ("the device is offline", "update the older machine"). Nothing substitutes
// itself.
//
// The degradation record doubles as a negative cache: a peer that just failed
// to dial is not re-dialed until REDIAL_BACKOFF has passed, because the dials
// are serialized behind the per-peer gate — without the cache, five commands
// racing at a powered-off peer would each wait out a full DIAL_TIMEOUT, one
// after another, when the first failure already told us everything.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::peer::caps::{negotiate, Degradation, Negotiated, PeerHello};
use crate::peer::identity::load_or_create;
use crate::peer::store::PairingStore;
use crate::peer::tls::PEER_SERVER_NAME;

/// The path the peer server (web/mod.rs) mounts its WebSocket on.
pub const PEER_WS_PATH: &str = "/peer/ws";

/// Dial + TLS + capability handshake, all in. A peer that is powered off must
/// degrade us to SSH promptly, not park the caller's worker thread.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Ceiling on one forwarded command. Generous, because the frame we forwarded
/// may itself be a remote `git fetch` or a cold `content_search`; the point is
/// only that a peer that stops answering mid-command can't strand a thread.
const REPLY_TIMEOUT: Duration = Duration::from_secs(120);

/// How long a failed dial keeps the peer fail-fast. Long enough that a burst
/// of commands at a powered-off peer costs one DIAL_TIMEOUT, not one each;
/// short enough that a peer waking from sleep is picked back up within the
/// attention span of the user who just woke it.
const REDIAL_BACKOFF: Duration = Duration::from_secs(30);

// --- pool -------------------------------------------------------------------

/// In-flight calls, shared between the connection and its reader task: the
/// reader has to resolve waiters without holding the pooled `Conn` itself
/// (holding an Arc to it would keep a dead connection alive in the pool).
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

/// Fail every in-flight call. The reader task calls this on its way out so a
/// caller awaiting a reply on a dead socket degrades now rather than waiting
/// out REPLY_TIMEOUT.
fn fail_pending(pending: &Pending, why: &str) {
    let waiters: Vec<_> = pending.lock().unwrap().drain().map(|(_, tx)| tx).collect();
    for tx in waiters {
        let _ = tx.send(Err(why.to_string()));
    }
}

/// One live peer connection: a writer queue plus the in-flight replies. Frames
/// are correlated by a monotonic id, exactly like the browser bridge, so
/// several commands ride one socket concurrently.
struct Conn {
    tx: mpsc::UnboundedSender<String>,
    pending: Pending,
    next_id: AtomicU64,
    /// Set by the reader task when the socket ends. The writer queue is NOT a
    /// liveness signal on its own — an idle writer parks on recv() forever
    /// however dead the socket is — so this flag is the peer equivalent of
    /// russh's `Handle::is_closed()`, and `pooled()` evicts on it.
    closed: Arc<AtomicBool>,
    /// What this link agreed to at the handshake. Consulted per command
    /// (`missing_cap`) so a family the peer dropped is refused *here*, as a
    /// degradation the caller can fall back on — not on the peer, three frames
    /// into a session the SSH path can no longer transparently take over.
    negotiated: Negotiated,
}

impl Conn {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || self.tx.is_closed()
    }
}

#[derive(Default)]
struct Pool {
    /// peer id -> live connection, reused across commands.
    conns: Mutex<HashMap<String, Arc<Conn>>>,
    /// peer id -> dial gate (see the header: one socket per peer, not one per
    /// racing command).
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// peer id -> why this peer is currently unusable, and when a re-dial may
    /// be tried again. The record outlives `retry_at` — the status surfaces
    /// keep showing "degraded" until a connection actually succeeds — but the
    /// fail-fast check honours only the deadline, so an entry past it permits
    /// exactly one prober through the gate rather than none forever.
    degraded: Mutex<HashMap<String, Down>>,
}

/// One degraded peer: the reason (for the UI and the fallback error text) and
/// the moment the negative cache stops short-circuiting dials.
struct Down {
    degradation: Degradation,
    retry_at: Instant,
}

fn pool() -> &'static Pool {
    static POOL: OnceLock<Pool> = OnceLock::new();
    POOL.get_or_init(Pool::default)
}

/// A pooled connection for this peer, if it's still open. A dead one is evicted
/// here rather than skipped, so the next caller doesn't re-test the same corpse
/// (ssh.rs `pooled()`, same reasoning).
fn pooled(peer_id: &str) -> Option<Arc<Conn>> {
    let mut conns = pool().conns.lock().unwrap();
    match conns.get(peer_id) {
        None => None,
        Some(c) if c.is_closed() => {
            conns.remove(peer_id);
            None
        }
        Some(c) => Some(c.clone()),
    }
}

/// Drop whatever connection is pooled for this peer, unconditionally. This is
/// the *revocation* eviction — `peer_unpair` calls it so removing a pairing
/// also cuts the outbound socket, not just the trust entry — and revocation
/// has no replacement to protect: any conn under this key must go.
pub(crate) fn evict(peer_id: &str) {
    pool().conns.lock().unwrap().remove(peer_id);
}

/// Evict, but only the connection whose death is being reported. Eviction by
/// key alone would race a redial: the dead conn's reader task can run its exit
/// path *after* a `forward()` has already evicted the corpse and pooled a
/// fresh connection, and removing by key at that point throws away the live
/// replacement. The `closed` flag is per-connection, so pointer identity on it
/// is identity of the connection itself.
fn evict_exact(peer_id: &str, closed: &Arc<AtomicBool>) {
    let mut conns = pool().conns.lock().unwrap();
    if conns.get(peer_id).is_some_and(|c| Arc::ptr_eq(&c.closed, closed)) {
        conns.remove(peer_id);
    }
}

/// Record that this peer is unusable, and hand back the reason as the error
/// the caller reports. The "say it once" rule lives in `caps::log_once`, keyed
/// by (peer, reason), so a peer that is down for a hundred commands prints one
/// line — and a *different* failure on the same peer still speaks.
fn degrade(peer_id: &str, why: String) -> String {
    let d = Degradation::Unavailable { reason: why.clone() };
    crate::peer::caps::log_once(peer_id, &d);
    pool().degraded.lock().unwrap().insert(
        peer_id.to_string(),
        Down { degradation: d, retry_at: Instant::now() + REDIAL_BACKOFF },
    );
    why
}

/// The negative-cache read: the recorded reason, while the retry deadline
/// holds. Deliberately does NOT refresh the deadline — if every fail-fast hit
/// pushed `retry_at` out again, a peer under steady traffic would never be
/// re-dialed and could never recover.
fn recently_degraded(peer_id: &str) -> Option<String> {
    pool()
        .degraded
        .lock()
        .unwrap()
        .get(peer_id)
        .filter(|d| Instant::now() < d.retry_at)
        .and_then(|d| d.degradation.reason().map(str::to_string))
}

/// Whether this peer is currently degraded, for the status surfaces. Cleared
/// the moment a connection is established again.
pub fn degradation(peer_id: &str) -> Option<Degradation> {
    pool().degraded.lock().unwrap().get(peer_id).map(|d| d.degradation.clone())
}

/// The per-command cap gate: `Some(refusal)` when this link's negotiation lost
/// the cap the command's family needs. Deliberately NOT recorded in the
/// degraded map — the link is healthy for every other family, and a map entry
/// would fail-fast (and flag in the UI) commands the peer serves perfectly
/// well. The refusal names the machine to update, because that is the only
/// thing the user can do about it.
fn missing_cap(peer_id: &str, negotiated: &Negotiated, cmd: &str) -> Option<String> {
    let cap = crate::peer::caps::required_cap(cmd)?;
    if negotiated.has(cap) {
        return None;
    }
    let reason = format!(
        "the paired device is on {} and cannot run {cmd} — update it to match this machine",
        negotiated.peer_build
    );
    crate::peer::caps::log_once(peer_id, &Degradation::Unavailable { reason: reason.clone() });
    Some(reason)
}

/// What a peer's event bus is allowed to say on ours.
///
/// The first version of this re-emitted every event verbatim, which is right
/// for a remote shell's output and wrong for everything else — an event bus is
/// a machine describing *itself*, and most of those sentences are false when
/// repeated by someone else. The sharpest case: a peer's `anchors://changed`
/// carries that machine's whole workspace document, and the frontend's adopter
/// keys on rev+epoch, so a peer's doc would be adopted as OUR workspace list.
/// A live peer connection could silently replace the user's workspaces.
///
/// So: an allowlist, because a denylist means every event added later leaks by
/// default. Three families cross verbatim, all keyed by an id or path that the
/// *asking* side minted, so a foreign one is ignored rather than misread:
///
///   pty://    terminal output and exit, for shells we spawned over there
///   lsp://    diagnostics and edits for files we opened over there
///   fs://     watch notifications for a tree we are showing
///   git://    status for a workspace we are showing
///
/// One event crosses re-labelled: the peer's workspace document, as
/// `peer://anchors` tagged with which device it describes. That is the sync
/// feed, and tagging is what keeps it from being mistaken for our own.
/// Everything else — pairing state, update checks, that machine's SSH pool,
/// its agent announcements — stops here.
fn relay_event(app: &AppHandle, peer_id: &str, event: &str, payload: Value) {
    match relay_target(event) {
        Some(name) if name == event => crate::web::emit_all(app, event, payload),
        Some(name) => {
            crate::web::emit_all(app, name, json!({ "peerId": peer_id, "doc": payload }))
        }
        None => {}
    }
}

/// The decision alone, so it can be asserted without an event bus. `Some(name)`
/// is the local event to raise — the same name means verbatim, a different one
/// means re-labelled and tagged with the device it describes.
fn relay_target(event: &str) -> Option<&str> {
    const VERBATIM: [&str; 4] = ["pty://", "lsp://", "fs://", "git://"];
    if VERBATIM.iter().any(|p| event.starts_with(p)) {
        return Some(event);
    }
    (event == "anchors://changed").then_some(PEER_ANCHORS_EVENT)
}

/// A paired device's workspace document, tagged with whose it is. The frontend
/// mirrors the local workspaces it names as workspaces *on that device*.
pub const PEER_ANCHORS_EVENT: &str = "peer://anchors";

// --- identity + handshake ---------------------------------------------------
//
// Every assumption about the identity/caps modules is funnelled through the
// three helpers below, so a signature that lands differently is a one-line fix
// here instead of a sweep through the transport code.

/// Our device fingerprint — the identity a peer pins us by.
pub(crate) fn local_fingerprint() -> Result<String, String> {
    Ok(load_or_create()?.fingerprint().to_string())
}

/// The mTLS config for dialing one specific peer: our device cert, and exactly
/// one pinned fingerprint — this peer's. Pinning the whole store here would
/// mean any paired machine could answer for any other.
fn client_tls(fingerprint: &str) -> Result<Arc<tokio_rustls::rustls::ClientConfig>, String> {
    let id = load_or_create()?;
    Ok(Arc::new(crate::peer::tls::client_config(&id, &[fingerprint.to_string()])?))
}

/// The mTLS config for *accepting* peers, shared by the peer RPC listener
/// (web/mod.rs) and the workspace sync port (workspace.rs) so there is one
/// definition of "who may connect": every fingerprint in the pairings store.
/// `Err` when we have no identity or no pairings yet — that is an unpaired
/// install's ordinary state, and both callers read it as "no peer surface",
/// not as a fault.
pub(crate) fn server_tls() -> Result<Arc<tokio_rustls::rustls::ServerConfig>, String> {
    let pinned = PairingStore::load()?.fingerprints()?;
    if pinned.is_empty() {
        return Err("no paired devices".into());
    }
    let id = load_or_create()?;
    Ok(Arc::new(crate::peer::tls::server_config(&id, &pinned)?))
}

/// The hello both halves of the connection open with: who we are, plus the
/// `{proto, build, caps[]}` the capability negotiation runs on.
pub(crate) fn local_hello() -> Result<Value, String> {
    Ok(json!({
        "type": "hello",
        "fingerprint": local_fingerprint()?,
        "hello": PeerHello::local(),
    }))
}

/// Validate the other side's hello: who it claims to be, and whether we can
/// speak to it at all. An unusable handshake comes back as a plain reason
/// string — the dialing side turns that into a degradation, the accepting side
/// into a refused connection — and `caps::log_once` has already said it once.
pub(crate) fn check_hello(frame: &Value) -> Result<(String, Negotiated), String> {
    if frame.get("type").and_then(|t| t.as_str()) != Some("hello") {
        return Err("peer did not open with a hello frame".into());
    }
    let fingerprint = frame
        .get("fingerprint")
        .and_then(|f| f.as_str())
        .ok_or("peer hello carries no fingerprint")?
        .to_string();
    let theirs: PeerHello =
        serde_json::from_value(frame.get("hello").cloned().unwrap_or(Value::Null))
            .map_err(|e| format!("peer hello is unreadable: {e}"))?;
    let negotiated = negotiate(&PeerHello::local(), &theirs);
    // `from_negotiation` is what decides this, not the Ok/Err alone: a
    // successful negotiation that lost `dispatch/1` cannot carry a single
    // command, and calling that a working link would only move the failure to
    // the first fs_list.
    let degradation = Degradation::from_negotiation(&negotiated);
    if let Some(reason) = degradation.reason() {
        let reason = reason.to_string();
        crate::peer::caps::log_once(&fingerprint, &degradation);
        return Err(reason);
    }
    negotiated.map_err(|m| m.reason()).map(|n| (fingerprint, n))
}

// --- forwarding -------------------------------------------------------------

/// Ship one invoke frame to a paired peer and await its reply. Sync, like every
/// other command-path helper in this codebase, with a single `block_on` at the
/// boundary — dispatch already runs it on a blocking worker.
///
/// `args` goes over the wire verbatim except for `conn`, which the caller has
/// already nulled: the peer executes locally, on the machine that owns the
/// files. That is the entire remote-execution semantics.
pub fn forward(app: &AppHandle, peer_id: &str, cmd: &str, args: Value) -> Result<Value, String> {
    crate::ssh::block_on(forward_async(app, peer_id, cmd, args))
}

async fn forward_async(
    app: &AppHandle,
    peer_id: &str,
    cmd: &str,
    args: Value,
) -> Result<Value, String> {
    let conn = connection(app, peer_id).await?;
    // Gate on the negotiated caps before the frame leaves: a family the peer
    // dropped is refused here, with the version to fix, instead of failing
    // halfway through someone's command with whatever the remote said.
    if let Some(refusal) = missing_cap(peer_id, &conn.negotiated, cmd) {
        return Err(refusal);
    }

    let id = conn.next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    // Register BEFORE sending: the reply can land on the reader task the
    // instant the frame leaves, and an unregistered id is a dropped reply.
    conn.pending.lock().unwrap().insert(id, tx);
    let frame = json!({ "id": id, "type": "invoke", "cmd": cmd, "args": args }).to_string();
    if conn.tx.send(frame).is_err() {
        conn.pending.lock().unwrap().remove(&id);
        evict_exact(peer_id, &conn.closed);
        return Err(degrade(peer_id, format!("connection to {peer_id} closed")));
    }

    match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
        // Includes the dead-socket case: the reader's exit path resolves every
        // waiter with the degradation reason (see `reader_exited`), so it
        // arrives here as an ordinary reply.
        Ok(Ok(reply)) => reply,
        // The waiter was dropped without an answer — the reader panicked
        // between removing the entry and sending. Belt-and-braces: degrade.
        Ok(Err(_)) => {
            evict_exact(peer_id, &conn.closed);
            Err(degrade(peer_id, format!("connection to {peer_id} dropped mid-command")))
        }
        // A stalled peer is NOT a degradation: the link is fine, this one
        // command overran. Dropping the waiter is enough — a late reply finds
        // no pending entry and is discarded.
        Err(_) => {
            conn.pending.lock().unwrap().remove(&id);
            Err(format!("peer {peer_id}: {cmd} timed out"))
        }
    }
}

/// Get (or lazily establish) the pooled connection for a peer. Every `Err` is
/// a recorded degradation: shaping it here keeps the recording — which must
/// happen under the gate, or the queued dialers race past the fresh record and
/// each pay their own DIAL_TIMEOUT — next to the failure that caused it.
async fn connection(app: &AppHandle, peer_id: &str) -> Result<Arc<Conn>, String> {
    if let Some(c) = pooled(peer_id) {
        return Ok(c);
    }
    // Fail fast on a peer that just failed: the dials below are serialized, so
    // without this a burst of commands at a down peer stalls cumulatively.
    if let Some(reason) = recently_degraded(peer_id) {
        return Err(reason);
    }
    // Only one dial per peer at a time; everyone else queues here and finds the
    // finished connection on the re-check below.
    let gate = {
        let mut gates = pool().gates.lock().unwrap();
        gates
            .entry(peer_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _held = gate.lock().await;
    if let Some(c) = pooled(peer_id) {
        return Ok(c);
    }
    // Re-check after the wait: if the dial we queued behind just failed, its
    // record is already in the map and this is the fail-fast path, not a
    // second dial.
    if let Some(reason) = recently_degraded(peer_id) {
        return Err(reason);
    }
    match establish(app, peer_id).await {
        Ok(conn) => {
            let conn = Arc::new(conn);
            pool().conns.lock().unwrap().insert(peer_id.to_string(), conn.clone());
            // A live connection retires the degradation: the peer caught up.
            pool().degraded.lock().unwrap().remove(peer_id);
            Ok(conn)
        }
        Err(why) => Err(degrade(peer_id, why)),
    }
}

/// TCP → pinned mTLS → WebSocket → capability handshake → reader/writer tasks.
/// The dial runs under DIAL_TIMEOUT so an unreachable peer degrades us promptly
/// instead of holding a command hostage to a TCP retry schedule.
async fn establish(app: &AppHandle, peer_id: &str) -> Result<Conn, String> {
    // The pairing is what makes this peer addressable at all: it carries the
    // fingerprint, and the fingerprint is what the mDNS TXT record advertises,
    // so a discovered peer is matched to a pairing before we ever connect.
    let pairing =
        crate::peer::store::get(peer_id).ok_or_else(|| format!("{peer_id} is not a paired peer"))?;
    let fingerprint = pairing.fingerprint.clone();
    // mDNS first, as the authority on where a device is right now; then the
    // address it was paired at, which is all there is for a device on a
    // tailnet or a VPN, where multicast never arrives.
    let (ip, port) = crate::workspace::peer_addr_for_fingerprint(app, &fingerprint)
        .or_else(|| pairing.address.as_deref().and_then(crate::peer::store::rpc_endpoint))
        .ok_or_else(|| format!("paired peer {peer_id} is not on the subnet"))?;

    let tls_cfg = client_tls(&fingerprint)?;
    let (ws, presented) = tokio::time::timeout(DIAL_TIMEOUT, async {
        let tcp = tokio::net::TcpStream::connect((ip.as_str(), port))
            .await
            .map_err(|e| format!("cannot reach {ip}:{port}: {e}"))?;
        // Nagle off: dispatch traffic is small request/response frames, and
        // coalescing them behind a delayed ACK is exactly the latency a
        // local-feeling remote file tree cannot afford.
        let _ = tcp.set_nodelay(true);
        // The verifier never reads this name (it pins the key), but rustls
        // requires one — and a constant beats the address, which DHCP moves.
        let name = rustls_pki_types::ServerName::try_from(PEER_SERVER_NAME)
            .map_err(|e| format!("bad peer server name: {e}"))?;
        let tls = tokio_rustls::TlsConnector::from(tls_cfg)
            .connect(name, tcp)
            .await
            .map_err(|e| format!("peer TLS refused: {e}"))?;
        // Who answered, per the handshake. `client_tls` pinned exactly this
        // peer's fingerprint, so the connection could not have completed as
        // anyone else — but reading it back is what lets the hello below be
        // *checked* rather than believed, and keeps the identity rule the same
        // sentence on both ends of the link.
        let presented = crate::peer::tls::presented_fingerprint(tls.get_ref().1)?;
        let (ws, _) = tokio_tungstenite::client_async(
            format!("ws://{PEER_SERVER_NAME}{PEER_WS_PATH}"),
            tls,
        )
        .await
        .map_err(|e| format!("peer websocket refused: {e}"))?;
        Ok::<_, String>((ws, presented))
    })
    .await
    .map_err(|_| format!("peer {peer_id} did not answer within {DIAL_TIMEOUT:?}"))??;

    let (mut write, mut read) = ws.split();
    // Capability handshake before a single command rides this socket: a
    // version-skewed daemon must be caught here, not halfway through someone's
    // `git_commit`.
    write
        .send(Message::text(local_hello()?.to_string()))
        .await
        .map_err(|e| format!("peer hello not sent: {e}"))?;
    let greeting = match tokio::time::timeout(DIAL_TIMEOUT, read.next()).await {
        Ok(Some(Ok(Message::Text(t)))) => serde_json::from_str::<Value>(&t)
            .map_err(|e| format!("peer hello is not JSON: {e}"))?,
        Ok(Some(Ok(_))) => return Err("peer greeted with a non-text frame".into()),
        Ok(Some(Err(e))) => return Err(format!("peer hello failed: {e}")),
        Ok(None) => return Err("peer closed before greeting".into()),
        Err(_) => return Err("peer never greeted".into()),
    };
    // Both comparisons are against the *handshake's* fingerprint, never the
    // hello's: the cert is the identity, the greeting is a claim about it. The
    // first catches a pairing store that has drifted from the cert we just
    // authenticated; the second catches a peer that answers to a name it did
    // not prove.
    if crate::peer::normalize_fingerprint(&presented) != crate::peer::normalize_fingerprint(&fingerprint) {
        return Err(format!("peer {peer_id} authenticated as {presented}, not its pairing"));
    }
    let (their_fp, negotiated) = check_hello(&greeting)?;
    if crate::peer::normalize_fingerprint(&their_fp) != crate::peer::normalize_fingerprint(&presented) {
        return Err(format!("peer {peer_id} greeted as a different device"));
    }
    // The link is proven both ways; stamp `last_seen` so the paired-devices
    // table tells the truth. After the identity checks, not before — a failed
    // handshake is not a sighting.
    crate::peer::store::touch(&fingerprint);

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    // One writer task, fed by every concurrent forward() on this connection —
    // the browser bridge's shape, for the same reason: a split sink has one
    // owner.
    tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if write.send(Message::text(text)).await.is_err() {
                break;
            }
        }
    });

    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let closed = Arc::new(AtomicBool::new(false));
    let conn = Conn {
        tx,
        pending: pending.clone(),
        next_id: AtomicU64::new(1),
        closed: closed.clone(),
        negotiated,
    };

    let app = app.clone();
    let peer = peer_id.to_string();
    tokio::spawn(async move {
        while let Some(Ok(msg)) = read.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            // An event frame is the peer's side of emit_all. What crosses is
            // filtered, not forwarded wholesale — see `relay_event`.
            if v.get("type").and_then(|t| t.as_str()) == Some("event") {
                if let Some(event) = v.get("event").and_then(|e| e.as_str()) {
                    let payload = v.get("payload").cloned().unwrap_or(Value::Null);
                    relay_event(&app, &peer, event, payload);
                }
                continue;
            }
            let Some(id) = v.get("id").and_then(|i| i.as_u64()) else { continue };
            // A reply whose waiter timed out finds no entry and is discarded.
            let waiter = pending.lock().unwrap().remove(&id);
            if let Some(waiter) = waiter {
                let reply = match v.get("err") {
                    Some(e) => Err(e.as_str().unwrap_or("peer command failed").to_string()),
                    None => Ok(v.get("ok").cloned().unwrap_or(Value::Null)),
                };
                let _ = waiter.send(reply);
            }
        }
        reader_exited(&peer, &pending, &closed);
    });

    Ok(conn)
}

/// The reader task's exit path — the one place a connection's death becomes
/// visible. Mark dead and evict first (so a racing forward() dials fresh
/// rather than queueing onto a corpse), record the degradation, then release
/// everyone still waiting with the SAME degradation-shaped error a failed dial
/// produces: an in-flight command on a dying socket must reach dispatch's SSH
/// fallback exactly like a command that never got a socket at all.
fn reader_exited(peer: &str, pending: &Pending, closed: &Arc<AtomicBool>) {
    closed.store(true, Ordering::SeqCst);
    evict_exact(peer, closed);
    let why = degrade(peer, format!("connection to {peer} closed"));
    fail_pending(pending, &why);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `Conn` for pool-shape tests: real channels, no socket. The returned
    /// receiver must stay alive for the duration — a dropped receiver makes
    /// `tx.is_closed()` true, which `pooled()` reads as a dead connection.
    fn test_conn(caps: &[&str]) -> (Arc<Conn>, mpsc::UnboundedReceiver<String>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let conn = Conn {
            tx,
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            closed: Arc::new(AtomicBool::new(false)),
            negotiated: Negotiated {
                proto: 1,
                caps: caps.iter().map(|c| c.to_string()).collect(),
                peer_build: "26.9.0-test".into(),
            },
        };
        (Arc::new(conn), rx)
    }

    /// The degradation record is the "log once" gate the plan asks for: a peer
    /// that is down for a hundred commands must not print a hundred lines, and
    /// a peer that comes back must clear.
    #[test]
    fn a_degraded_peer_is_recorded_once_and_clears_on_reconnect() {
        let peer = "peer-degrade-test";
        assert!(degradation(peer).is_none(), "an unknown peer is not degraded");
        let first = degrade(peer, "transport failure".into());
        assert_eq!(first, "transport failure", "the caller reports the reason verbatim");
        assert!(degradation(peer).is_some());
        degrade(peer, "transport failure".into());
        pool().degraded.lock().unwrap().remove(peer);
        assert!(degradation(peer).is_none(), "a reconnect retires the degradation");
    }

    /// The negative cache: a peer that just failed is fail-fast — no dial —
    /// until the retry deadline, and past it exactly the *dial* is permitted
    /// again while the status record stays until a connection succeeds. The
    /// two lifetimes are different on purpose: retrying is cheap to re-earn,
    /// "degraded" in the UI is only retired by an actual reconnect.
    #[test]
    fn a_fresh_failure_fails_fast_and_an_expired_one_permits_a_redial() {
        let peer = "peer-failfast-test";
        degrade(peer, "cannot reach 10.0.0.9:6769".into());
        let reason = recently_degraded(peer).expect("a fresh failure short-circuits the dial");
        assert!(reason.contains("cannot reach"), "the cached reason is the original one");
        // Reading the cache must not refresh the deadline, or steady traffic
        // would pin the peer down forever; pin that by expiring the entry
        // manually and observing the read-side flip.
        pool().degraded.lock().unwrap().get_mut(peer).expect("recorded").retry_at = Instant::now();
        assert!(recently_degraded(peer).is_none(), "past the deadline, one prober may dial");
        assert!(degradation(peer).is_some(), "but the status record stays until a reconnect");
        pool().degraded.lock().unwrap().remove(peer);
    }

    /// The redial race: a dead conn's reader task may report the death *after*
    /// a forward() has already evicted the corpse and pooled a replacement.
    /// Eviction must be by connection identity, not by key, or the exit path
    /// throws away the live replacement and the next command re-dials for
    /// nothing.
    #[test]
    fn a_late_death_report_cannot_evict_the_replacement_connection() {
        let peer = "peer-evict-race-test";
        let (old, _old_rx) = test_conn(&[]);
        let (new, _new_rx) = test_conn(&[]);
        pool().conns.lock().unwrap().insert(peer.to_string(), new.clone());

        evict_exact(peer, &old.closed); // the old conn's reader, arriving late
        assert!(
            pool().conns.lock().unwrap().contains_key(peer),
            "the old conn's death must not evict its replacement"
        );

        evict_exact(peer, &new.closed); // the new conn reporting its own death
        assert!(
            !pool().conns.lock().unwrap().contains_key(peer),
            "a conn reporting its own death is evicted"
        );
    }

    /// A hello that isn't one must be refused before any command rides the
    /// socket — the version-skew guard is worthless if a garbage greeting
    /// counts as agreement.
    #[test]
    fn a_malformed_greeting_is_refused() {
        assert!(check_hello(&json!({ "type": "invoke" })).is_err());
        assert!(check_hello(&json!({ "type": "hello" })).is_err(), "no fingerprint");
    }

    /// In-flight calls on a dying socket must resolve as errors rather than
    /// hang: the reader's exit path is what turns "the peer vanished
    /// mid-fs_list" into an answer for every waiter, and records the peer down
    /// so the next command fails fast instead of dialing a corpse.
    #[test]
    fn a_dying_connection_fails_its_waiters_and_records_the_peer_down() {
        let peer = "peer-reader-exit-test";
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(1, tx);

        reader_exited(peer, &pending, &closed);

        let err = rx.blocking_recv().expect("waiter resolved").expect_err("with an error");
        assert!(!err.is_empty(), "the waiter is told why: {err}");
        assert!(pending.lock().unwrap().is_empty());
        assert!(closed.load(Ordering::SeqCst), "the conn is marked dead for `pooled()`");
        assert!(degradation(peer).is_some(), "and the peer is recorded down for fail-fast");
        pool().degraded.lock().unwrap().remove(peer);
    }

    /// The event filter is a security boundary, not a tidiness one: a peer's
    /// `anchors://changed` carries its whole workspace document, and the
    /// frontend's adopter would take it for ours.
    #[test]
    fn a_peers_workspace_document_never_arrives_as_our_own() {
        assert_eq!(relay_target("anchors://changed"), Some(PEER_ANCHORS_EVENT));
        // Device-local state, all of it false when said by another machine.
        for blocked in [
            "peer://changed",
            "peer://offer",
            "peer://armed",
            "update://available",
            "announce://event",
            "ssh://state",
            "workspace://changed",
            "worktree://changed",
            "file://open",
        ] {
            assert_eq!(relay_target(blocked), None, "{blocked} must not cross");
        }
        // And the ones that must, or a remote shell would never print.
        for allowed in [
            "pty://output/t1",
            "pty://exit/t1",
            "lsp://diagnostics",
            "fs://changed",
            "git://status",
        ] {
            assert_eq!(relay_target(allowed), Some(allowed), "{allowed} must cross");
        }
    }

    /// The per-command cap gate: a family the peer dropped is refused up
    /// front WITHOUT branding the whole link degraded — the peer still serves
    /// every family it negotiated.
    #[test]
    fn a_command_whose_cap_the_peer_lost_is_refused_without_degrading_the_link() {
        use crate::peer::caps::{CAP_DISPATCH, CAP_FS};
        let peer = "peer-capgate-test";
        let (conn, _rx) = test_conn(&[CAP_DISPATCH, CAP_FS]);

        let refusal = missing_cap(peer, &conn.negotiated, "lsp_definition")
            .expect("a family outside the negotiation is refused");
        assert!(
            refusal.contains("update it"),
            "the refusal names the only thing the user can do: {refusal}"
        );

        assert!(missing_cap(peer, &conn.negotiated, "fs_list").is_none(), "a negotiated cap passes");
        assert!(
            missing_cap(peer, &conn.negotiated, "git_status").is_none(),
            "an ungated family needs only dispatch/1"
        );
        assert!(
            degradation(peer).is_none(),
            "a cap refusal is per-family; it must not fail-fast the whole peer"
        );
    }

}
