// Reaching a host's daemon over its tailnet listener (#66), with SSH behind
// it.
//
// conch-server's opt-in tailnet listener (#65, `conch-server tailnet on`) runs
// inside a daemon on the host's tailnet addresses and admits only the
// host's owner (WhoIs). A connection there carries what a proxy's stdio
// carries: the proxy's v4 opener (`opener`: the client's id, the attempt's
// generation, and whether it is a fresh session), then hut-proto frames.
// So `TailnetTransport` is a `Transport` like the SSH one, minus what only
// a proxy can do:
// - no install, no `--replace`: the listener lives inside the daemon, so
//   installing, upgrading and starting a daemon (and Restart server) stay
//   on SSH;
// - no log stream and no exit status: a refusal (another login, a tagged
//   node) just closes the connection, and the host's log says why.
//
// `Preferred` is what a workspace's session runs over when the host has a
// tailnet name: each attempt dials the tailnet first, with a short connect
// timeout, and takes SSH when that fails (nothing listening, not reachable)
// or for a replace. Every attempt chooses afresh, so a session whose tailnet
// link drops resumes over SSH, and one whose SSH link drops resumes over
// the tailnet if it is back: the same client id either way, so the daemon
// resumes the same session and its replay buffer (`FlushBufferedMessages`)
// delivers what was in flight once. A tailnet link that ends before a
// single byte arrived was refused by the host; the next attempts take SSH
// for `REFUSED_COOLDOWN`, so a refusing listener can't shadow a working SSH.
//
// No credential of any kind is involved: the tailnet login is the identity,
// checked by the host's tailscaled. All a client keeps is the host's tailnet
// name and port.

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::Payload;
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::{ConnectStatus, Envelope, Kind, Remedy, RemoteError, Stage};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;

use crate::transport::{Attempt, BoxFuture, Connection, StatusSink, Transport};

/// The port conch-server's listener binds unless its setting names another
/// (`conch_server::tailnet::DEFAULT_PORT`).
pub const DEFAULT_PORT: u16 = 7488;

/// How long a dial may take before the attempt goes over SSH instead. The
/// tailnet is a direct WireGuard path (or a DERP relay): a peer that is up
/// answers a SYN well inside this.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// After a tailnet link the host closed without sending a byte (refused),
/// how long attempts skip the tailnet and go straight to SSH.
pub const REFUSED_COOLDOWN: Duration = Duration::from_secs(60);

/// The opener's bytes: "hut" and format 4, a random token (ignored by the
/// listener, which picks its own), the generation and client id (both
/// little-endian `u64`) and the fresh flag. conch-server's `opener` module is
/// the other end; a test pins the two together.
pub const OPENER_LEN: usize = 4 + 16 + 8 + 8 + 1;
const MAGIC: [u8; 4] = *b"hut\x04";

/// Where a host's tailnet listener is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// Its tailnet address or MagicDNS name.
    pub name: String,
    pub port: u16,
}

impl Target {
    fn label(&self) -> String {
        if self.name.contains(':') {
            format!("[{}]:{}", self.name, self.port)
        } else {
            format!("{}:{}", self.name, self.port)
        }
    }
}

/// The opener a proxy writes for `attempt` (fresh unless it reconnects).
pub fn opener(attempt: Attempt) -> [u8; OPENER_LEN] {
    let mut out = [0u8; OPENER_LEN];
    out[..4].copy_from_slice(&MAGIC);
    out[4..20].copy_from_slice(&random_token());
    out[20..28].copy_from_slice(&attempt.generation.to_le_bytes());
    out[28..36].copy_from_slice(&attempt.client.to_le_bytes());
    out[36] = u8::from(!attempt.reconnect);
    out
}

/// 16 bytes that differ per call: `RandomState` is seeded from the OS once
/// per process and stepped for every instance. Only a tag, never a secret.
fn random_token() -> [u8; 16] {
    use std::hash::{BuildHasher, Hasher};
    let mut out = [0u8; 16];
    for half in out.chunks_mut(8) {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
        half.copy_from_slice(&h.finish().to_le_bytes());
    }
    out
}

/// Why a dial didn't give a connection, in words for the user.
fn dial_error(target: &Target, e: &std::io::Error) -> String {
    let at = target.label();
    match e.kind() {
        std::io::ErrorKind::ConnectionRefused => format!(
            "nothing is listening on {at}: the host's tailnet listener runs only while a conch-server daemon started over SSH is up there"
        ),
        std::io::ErrorKind::TimedOut => {
            format!("{at} did not answer within {} s: is Tailscale up on both devices?", CONNECT_TIMEOUT.as_secs())
        }
        _ => format!("{at}: {e}"),
    }
}

/// Open a TCP connection to `target` within `timeout`.
async fn dial(target: &Target, timeout: Duration) -> Result<TcpStream, String> {
    let addr = (target.name.as_str(), target.port);
    match tokio::time::timeout(timeout, TcpStream::connect(addr)).await {
        Ok(Ok(tcp)) => {
            let _ = tcp.set_nodelay(true);
            Ok(tcp)
        }
        Ok(Err(e)) => Err(dial_error(target, &e)),
        Err(_) => Err(dial_error(target, &std::io::Error::from(std::io::ErrorKind::TimedOut))),
    }
}

fn connect_error(detail: String) -> RemoteError {
    RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
        .with_status(ConnectStatus::Connecting)
        .with_detail(format!("over Tailscale: {detail}"))
}

/// A connection to the listener: TCP, the opener, then frames. `silent` is
/// told when the connection ends without having delivered a byte.
async fn open(
    target: &Target,
    attempt: Attempt,
    timeout: Duration,
    silent: Option<Arc<Mutex<State>>>,
) -> Result<Connection, String> {
    let mut tcp = dial(target, timeout).await?;
    tcp.write_all(&opener(attempt)).await.map_err(|e| format!("{}: sending the opener: {e}", target.label()))?;
    Ok(Connection {
        stream: Box::new(Watched { tcp, seen: false, silent }),
        log: None,
        // No proxy, so no exit status: a link that ends is a lost link.
        exit: Box::pin(async { None }),
    })
}

/// Connects to one host's tailnet listener only.
pub struct TailnetTransport {
    pub target: Target,
    pub connect_timeout: Duration,
}

impl TailnetTransport {
    pub fn new(target: Target) -> Self {
        Self { target, connect_timeout: CONNECT_TIMEOUT }
    }
}

impl Transport for TailnetTransport {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            if attempt.replace {
                return Err(RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost)
                    .with_detail("restarting the server needs SSH: the tailnet listener runs inside the daemon"));
            }
            status.set(ConnectStatus::Connecting);
            let conn = open(&self.target, attempt, self.connect_timeout, None).await.map_err(connect_error)?;
            status.set(ConnectStatus::StartingProxy);
            Ok(conn)
        })
    }
}

/// Which carrier a `Preferred` attempt took.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Tailnet,
    Ssh,
}

/// The host's tailnet target, read at each attempt (`None`: off).
pub type TargetFor = Arc<dyn Fn() -> Option<Target> + Send + Sync>;

#[derive(Default)]
struct State {
    via: Option<Via>,
    /// Until when attempts skip the tailnet (a refused link).
    cooling: Option<Instant>,
}

/// The tailnet when the host has a target and it answers, else SSH (see the
/// module comment).
pub struct Preferred {
    tailnet: TargetFor,
    ssh: Option<Arc<dyn Transport>>,
    connect_timeout: Duration,
    state: Arc<Mutex<State>>,
}

impl Preferred {
    /// `ssh` is `None` where there is no SSH to fall back on.
    pub fn new(tailnet: TargetFor, ssh: Option<Arc<dyn Transport>>) -> Self {
        Self { tailnet, ssh, connect_timeout: CONNECT_TIMEOUT, state: Arc::default() }
    }

    /// The carrier the last attempt that got a connection took.
    pub fn via(&self) -> Option<Via> {
        lock(&self.state).via
    }

    fn set_via(&self, via: Via) {
        lock(&self.state).via = Some(via);
    }
}

impl Transport for Preferred {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            let mut why_not = None;
            if let Some(target) = (self.tailnet)() {
                let cooling = lock(&self.state).cooling.is_some_and(|until| Instant::now() < until);
                if attempt.replace && self.ssh.is_some() {
                    // Restart server: only a proxy can replace the daemon.
                } else if cooling && self.ssh.is_some() {
                    why_not = Some("the host closed the last tailnet connection unanswered (see its log)".to_string());
                } else {
                    status.set(ConnectStatus::Connecting);
                    match open(&target, attempt, self.connect_timeout, Some(self.state.clone())).await {
                        Ok(conn) => {
                            tracing::info!(target = %target.label(), "connected over the tailnet");
                            self.set_via(Via::Tailnet);
                            status.set(ConnectStatus::StartingProxy);
                            return Ok(conn);
                        }
                        Err(why) => {
                            tracing::info!(target = %target.label(), why = %why, "the tailnet didn't answer; trying SSH");
                            why_not = Some(why);
                        }
                    }
                }
            }
            let Some(ssh) = &self.ssh else {
                return Err(connect_error(why_not.unwrap_or_else(|| "no tailnet name for this host".into())));
            };
            match ssh.connect_attempt(attempt, status).await {
                Ok(conn) => {
                    self.set_via(Via::Ssh);
                    Ok(conn)
                }
                Err(mut err) => {
                    if let Some(why) = why_not {
                        err.detail = format!("{}; over Tailscale: {why}", err.detail);
                    }
                    Err(err)
                }
            }
        })
    }
}

/// The TCP stream, noting whether anything ever came back: a link the host
/// closed silently was refused, and sends the next attempts over SSH.
struct Watched {
    tcp: TcpStream,
    seen: bool,
    silent: Option<Arc<Mutex<State>>>,
}

impl Drop for Watched {
    fn drop(&mut self) {
        if let (false, Some(state)) = (self.seen, &self.silent) {
            lock(state).cooling = Some(Instant::now() + REFUSED_COOLDOWN);
        }
    }
}

impl AsyncRead for Watched {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.tcp).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.seen = true;
        }
        polled
    }
}

impl AsyncWrite for Watched {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

// ---------------------------------------------------------------------------
// The probe
// ---------------------------------------------------------------------------

/// What `probe` found: whether the listener took the TCP connection, and
/// whether it then answered our `Hello` (admitted by WhoIs, relayed into a
/// daemon): `Ok` with the daemon's build. `admitted` is `None` when it
/// wasn't reachable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    pub reachable: Result<(), String>,
    pub admitted: Option<Result<String, String>>,
}

/// The client id probes attach as. Fixed, so a probe's session replaces the
/// last probe's in the daemon instead of piling up beside it.
const PROBE_CLIENT: u64 = u64::from_le_bytes(*b"probe\0th");

/// What a probe says when the host closed the connection unanswered.
const REFUSED: &str = "the host closed the connection without answering: it refused this device (its conch-server \
                       log says why: another Tailscale login, or a tagged node)";

/// Whether `e` is the peer closing the connection.
fn closed(e: &std::io::Error) -> bool {
    use std::io::ErrorKind::*;
    matches!(e.kind(), ConnectionReset | ConnectionAborted | BrokenPipe | UnexpectedEof)
}

/// Dial `target`, send a fresh opener and a `Hello`, and wait up to
/// `timeout` for the answer.
pub async fn probe(target: &Target, timeout: Duration) -> Probe {
    // Above any earlier probe's generation, as the daemon requires per
    // client id.
    let generation = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let attempt = Attempt { reconnect: false, replace: false, generation, client: PROBE_CLIENT };
    let mut conn = match open(target, attempt, timeout.min(CONNECT_TIMEOUT), None).await {
        Ok(conn) => conn,
        Err(why) => return Probe { reachable: Err(why), admitted: None },
    };
    let hello = Hello { proto: PROTO_VERSION, build: env!("CARGO_PKG_VERSION").to_string(), caps: Vec::new(), session: String::new() };
    let admitted = tokio::time::timeout(timeout, async {
        let env = Envelope { id: 1, payload: Some(Payload::Hello(hello)), ..Default::default() };
        let frame = encode_frame(&env).map_err(|e| format!("{e:?}"))?;
        conn.stream.write_all(&frame).await.map_err(|e| if closed(&e) { REFUSED.to_string() } else { format!("sending Hello: {e}") })?;
        let mut decoder = FrameDecoder::new();
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            while let Some(env) = decoder.next_frame().map_err(|e| format!("{e:?}"))? {
                if let (Some(1), Some(Payload::Hello(theirs))) = (env.responding_to, &env.payload) {
                    return Ok(theirs.build.clone());
                }
            }
            match conn.stream.read(&mut buf).await {
                Ok(0) => return Err(REFUSED.to_string()),
                Ok(n) => decoder.push(&buf[..n]),
                Err(e) if closed(&e) => return Err(REFUSED.to_string()),
                Err(e) => return Err(format!("reading the answer: {e}")),
            }
        }
    })
    .await
    .unwrap_or_else(|_| Err(format!("no answer to Hello within {} s", timeout.as_secs())));
    let _ = conn.stream.shutdown().await;
    Probe { reachable: Ok(()), admitted: Some(admitted) }
}
