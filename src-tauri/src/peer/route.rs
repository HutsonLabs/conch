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
// Failure is *degradation*, not an error. The peer speaks our dispatch
// protocol, so a version-skewed daemon pair breaks in ways SSH never would; a
// handshake mismatch or a dead transport records `Degradation::SshFallback` and
// returns an error string carrying DEGRADED_PREFIX, which is the caller's cue
// to use the SSH path for this anchor instead of showing the user a failure.
// That is what makes upgrading two machines non-atomic.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::peer::caps::{negotiate, Degradation, Negotiated, PeerHello};
use crate::peer::identity::load_or_create;
use crate::peer::store::PairingStore;
use crate::peer::tls::PEER_SERVER_NAME;

/// Marker on the error string a degraded peer call returns. The peer path is
/// optional by construction — callers that can fall back to SSH match on this
/// prefix instead of surfacing "connection refused" to the user.
pub const DEGRADED_PREFIX: &str = "peer-degraded: ";

/// The path the peer server (web/mod.rs) mounts its WebSocket on.
pub const PEER_WS_PATH: &str = "/peer/ws";

/// Dial + TLS + capability handshake, all in. A peer that is powered off must
/// degrade us to SSH promptly, not park the caller's worker thread.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Ceiling on one forwarded command. Generous, because the frame we forwarded
/// may itself be a remote `git fetch` or a cold `content_search`; the point is
/// only that a peer that stops answering mid-command can't strand a thread.
const REPLY_TIMEOUT: Duration = Duration::from_secs(120);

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
    /// peer id -> why this peer is currently unusable. Presence is also the
    /// "already logged" flag: the plan calls for logging a degradation once,
    /// not once per command for as long as the peer stays down.
    degraded: Mutex<HashMap<String, Degradation>>,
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

fn evict(peer_id: &str) {
    pool().conns.lock().unwrap().remove(peer_id);
}

/// Record that this peer has fallen back to SSH, and shape the error string
/// callers detect it by. The "say it once" rule lives in `caps::log_once`,
/// keyed by (peer, reason), so a peer that is down for a hundred commands
/// prints one line — and a *different* failure on the same peer still speaks.
fn degrade(peer_id: &str, why: String) -> String {
    let d = Degradation::SshFallback { reason: why.clone() };
    crate::peer::caps::log_once(peer_id, &d);
    pool().degraded.lock().unwrap().insert(peer_id.to_string(), d);
    format!("{DEGRADED_PREFIX}{why}")
}

/// Whether this peer is currently degraded, for the status surfaces. Cleared
/// the moment a connection is established again.
pub fn degradation(peer_id: &str) -> Option<Degradation> {
    pool().degraded.lock().unwrap().get(peer_id).cloned()
}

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
    let conn = match connection(app, peer_id).await {
        Ok(c) => c,
        Err(why) => return Err(degrade(peer_id, why)),
    };

    let id = conn.next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    // Register BEFORE sending: the reply can land on the reader task the
    // instant the frame leaves, and an unregistered id is a dropped reply.
    conn.pending.lock().unwrap().insert(id, tx);
    let frame = json!({ "id": id, "type": "invoke", "cmd": cmd, "args": args }).to_string();
    if conn.tx.send(frame).is_err() {
        conn.pending.lock().unwrap().remove(&id);
        evict(peer_id);
        return Err(degrade(peer_id, format!("connection to {peer_id} closed")));
    }

    match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
        Ok(Ok(reply)) => reply,
        // The reader task went away with the socket: degrade, don't wait.
        Ok(Err(_)) => {
            evict(peer_id);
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

/// Get (or lazily establish) the pooled connection for a peer.
async fn connection(app: &AppHandle, peer_id: &str) -> Result<Arc<Conn>, String> {
    if let Some(c) = pooled(peer_id) {
        return Ok(c);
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
    let conn = Arc::new(establish(app, peer_id).await?);
    pool().conns.lock().unwrap().insert(peer_id.to_string(), conn.clone());
    // A live connection retires the degradation: the peer caught up.
    pool().degraded.lock().unwrap().remove(peer_id);
    Ok(conn)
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
    let (ip, port) = crate::workspace::peer_addr_for_fingerprint(app, &fingerprint)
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
    // version-skewed daemon must degrade us to SSH here, not halfway through
    // someone's `git_commit`.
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
    let (their_fp, _negotiated) = check_hello(&greeting)?;
    if crate::peer::normalize_fingerprint(&their_fp) != crate::peer::normalize_fingerprint(&presented) {
        return Err(format!("peer {peer_id} greeted as a different device"));
    }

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
    let conn = Conn { tx, pending: pending.clone(), next_id: AtomicU64::new(1), closed: closed.clone() };

    let app = app.clone();
    let peer = peer_id.to_string();
    tokio::spawn(async move {
        while let Some(Ok(msg)) = read.next().await {
            let Message::Text(text) = msg else { continue };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            // An event frame is the peer's side of emit_all: re-emit it here so
            // a remote shell's output reaches this machine's clients through
            // the same bus a local one uses.
            if v.get("type").and_then(|t| t.as_str()) == Some("event") {
                if let Some(event) = v.get("event").and_then(|e| e.as_str()) {
                    let payload = v.get("payload").cloned().unwrap_or(Value::Null);
                    crate::web::emit_all(&app, event, payload);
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
        // Socket gone: mark dead and evict first (so a racing forward() dials
        // fresh rather than queueing onto a corpse), then release everyone
        // still waiting.
        closed.store(true, Ordering::SeqCst);
        evict(&peer);
        fail_pending(&pending, "peer connection closed");
    });

    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The degradation record is the "log once" gate the plan asks for: a peer
    /// that is down for a hundred commands must not print a hundred lines, and
    /// a peer that comes back must clear.
    #[test]
    fn a_degraded_peer_is_recorded_once_and_clears_on_reconnect() {
        let peer = "peer-degrade-test";
        assert!(degradation(peer).is_none(), "an unknown peer is not degraded");
        let first = degrade(peer, "transport failure".into());
        assert!(first.starts_with(DEGRADED_PREFIX), "callers detect fallback by this prefix");
        assert!(degradation(peer).is_some());
        degrade(peer, "transport failure".into());
        pool().degraded.lock().unwrap().remove(peer);
        assert!(degradation(peer).is_none(), "a reconnect retires the degradation");
    }

    /// A hello that isn't one must be refused before any command rides the
    /// socket — the version-skew guard is worthless if a garbage greeting
    /// counts as agreement.
    #[test]
    fn a_malformed_greeting_is_refused() {
        assert!(check_hello(&json!({ "type": "invoke" })).is_err());
        assert!(check_hello(&json!({ "type": "hello" })).is_err(), "no fingerprint");
    }

    /// In-flight calls must not hang when the socket dies: the reader's exit
    /// path releases every waiter, which is what turns a dead peer into a
    /// prompt SSH fallback instead of a two-minute stall.
    #[test]
    fn a_dying_connection_releases_its_waiters() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = oneshot::channel();
        pending.lock().unwrap().insert(1, tx);
        fail_pending(&pending, "peer connection closed");
        assert_eq!(rx.blocking_recv(), Ok(Err("peer connection closed".to_string())));
        assert!(pending.lock().unwrap().is_empty());
    }
}
