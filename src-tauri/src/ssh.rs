// SSH remote-workspace connection manager. A single pool of authenticated
// russh client handles, keyed by user@host:port, is shared by everything
// that reaches an SSH host, so connections are established lazily and
// reused. All russh usage is confined to this module; the rest of the app
// deals only in the small `SshConn` value and the helper methods below.
//
// What rides the pool: connect, auth, host keys and the agent (the connect
// modal's probe and fixes), the conch-server install and its doctor (exec,
// SFTP/SCP upload), the exec channel `conch-server proxy` runs on
// (remote::transport), and the workspace's terminals (holders over their own
// channels, kept off the server as Zed keeps them). A workspace's files,
// search, git, watches, language servers and agents are its conch-server's
// (remote::session); the SFTP/exec arms that served them are gone.
//
// russh is fully async and drives each session on a background task it spawns
// on the (tauri-owned) tokio runtime. The helpers here are sync, so each
// crosses the sync↔async boundary with a single `block_on` (see the wrapper
// below). Their *commands* are `#[tauri::command(async)]` so that blocking
// happens on a tokio worker rather than the main thread — a plain
// `#[tauri::command]` runs on the main thread, and blocking it freezes the
// window for the length of an ssh round trip.

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use russh::client::{self, AuthResult, ChannelOpenHandle, Handle, Session};
#[cfg(desktop)]
use russh::keys::agent::client::AgentClient;
use russh::keys::known_hosts::{
    check_known_hosts, check_known_hosts_path, learn_known_hosts, learn_known_hosts_path,
};
use russh::keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::{Channel, ChannelMsg, Disconnect, MethodKind};
use tokio::sync::watch;

// --- Host store --------------------------------------------------------------
//
// Where the client side of SSH keeps its files: known_hosts, the config the
// host field resolves aliases through, and the identity files tried by
// default. On desktop that is ~/.ssh, shared with OpenSSH on purpose (a host
// trusted in a terminal is trusted here, and `ssh-keygen -R` works on both).
// The iOS/Android app has no ~/.ssh to share: its store is `ssh/` in the app's
// own data dir (set once from setup, `HostStore::use_app_dir`), holding the
// device key the app generates and the hosts it has trusted. Trust on first
// use, the explicit Trust flow and the refusal of a changed key are the same
// code either way; only the paths differ (docs/mobile.md, "Host config and
// known hosts").

static APP_STORE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub(crate) enum HostStore {
    /// ~/.ssh, OpenSSH's own files.
    Home(PathBuf),
    /// The app's private store (mobile).
    App(PathBuf),
}

impl HostStore {
    /// Keep SSH's files in `<data_dir>/ssh` from now on (mobile setup).
    #[cfg_attr(desktop, allow(dead_code))]
    pub(crate) fn use_app_dir(data_dir: &std::path::Path) {
        let dir = data_dir.join("ssh");
        let _ = std::fs::create_dir_all(&dir);
        let _ = set_mode(&dir, 0o700);
        let _ = APP_STORE.set(dir);
    }

    pub(crate) fn current() -> HostStore {
        match APP_STORE.get() {
            Some(dir) => HostStore::App(dir.clone()),
            None => HostStore::Home(PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".ssh")),
        }
    }

    fn dir(&self) -> &std::path::Path {
        match self {
            HostStore::Home(dir) | HostStore::App(dir) => dir,
        }
    }

    fn config(&self) -> PathBuf {
        self.dir().join("config")
    }

    /// The identity `ssh_keygen` makes: ~/.ssh/id_ed25519 on desktop, the
    /// device key on a phone.
    pub(crate) fn default_identity(&self) -> PathBuf {
        self.dir().join("id_ed25519")
    }

    /// `host:port`'s recorded key: Ok(true) known and matching, Ok(false)
    /// unknown, Err changed (or unreadable). ~/.ssh goes through russh's own
    /// default lookup, exactly as before the store existed.
    fn check(&self, host: &str, port: u16, key: &PublicKey) -> Result<bool, russh::keys::Error> {
        match self {
            HostStore::Home(_) => check_known_hosts(host, port, key),
            HostStore::App(dir) => check_known_hosts_path(host, port, key, dir.join("known_hosts")),
        }
    }

    fn learn(&self, host: &str, port: u16, key: &PublicKey) -> Result<(), russh::keys::Error> {
        match self {
            HostStore::Home(_) => learn_known_hosts(host, port, key),
            HostStore::App(dir) => learn_known_hosts_path(host, port, key, dir.join("known_hosts")),
        }
    }

    /// Drop `host:port`'s known_hosts lines from the app store (desktop runs
    /// `ssh-keygen -R` on ~/.ssh/known_hosts instead). The app writes plain,
    /// unhashed names (russh's learn), so a name match is exact.
    #[cfg_attr(desktop, allow(dead_code))]
    fn forget(&self, host: &str, port: u16) -> Result<(), String> {
        let path = self.dir().join("known_hosts");
        let Ok(text) = std::fs::read_to_string(&path) else { return Ok(()) };
        let target = if port == 22 { host.to_string() } else { format!("[{host}]:{port}") };
        let kept: Vec<&str> = text
            .lines()
            .filter(|l| {
                let names = l.split_whitespace().next().unwrap_or("");
                !names.split(',').any(|n| n == target)
            })
            .collect();
        let mut out = kept.join("\n");
        if !out.is_empty() {
            out.push('\n');
        }
        std::fs::write(&path, out).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// The device key a mobile app makes for itself (`ssh_keygen`).
    #[cfg_attr(desktop, allow(dead_code))]
    fn device_key(&self) -> PathBuf {
        self.dir().join("id_ed25519")
    }
}

// Every helper below crosses sync↔async with one `block_on`. *Where* that
// blocking happens decides whether the app freezes: a plain `#[tauri::command]`
// runs on the main thread, so blocking it stalls the whole window — which is
// why the ssh-backed commands are `#[tauri::command(async)]` and land on a
// tokio worker instead. This wrapper makes `block_on` correct in both places:
// off-runtime (the original path) it drives the global runtime directly; on a
// worker it hands the thread over via `block_in_place` first, because
// `Runtime::block_on` panics when called from inside a runtime.
pub(crate) fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => tokio::task::block_in_place(move || h.block_on(fut)),
        Err(_) => tauri::async_runtime::block_on(fut),
    }
}

// The shared connection descriptor, carried by every workspace command.
// Absence (a `None` on the command) means "local"; presence names the SSH
// host, whose conch-server session runs the command (web::dispatch).
#[derive(serde::Deserialize, serde::Serialize, Clone, Hash, Eq, PartialEq, Debug)]
pub struct SshConn {
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
}

impl SshConn {
    // Pool key. Derived from the raw anchor fields (alias + optional overrides)
    // so repeated commands against the same anchor share one connection.
    pub(crate) fn key(&self) -> String {
        format!(
            "{}@{}:{}",
            self.user.clone().unwrap_or_default(),
            self.host,
            self.port.unwrap_or(0)
        )
    }
}

// A live remote terminal: the writable half of a russh PTY channel, or a
// holder pane (remote::term, over the workspace's session or such a
// channel). The readable half is consumed by a background task (see
// `pty_channel`) that mirrors the local PTY's `pty://output` /
// `pty://exit` events.
//
// The write half sits in a slot the reader can empty. A russh session runs
// until every sender on it is dropped or it is told to disconnect, and each
// channel's write half is one of those senders, so a write half parked in
// AppState kept a dead (or deliberately dropped) session alive for as long as
// the pane stayed up. When the connection is killed (`Kill`), the reader
// takes the half out of the slot on its way to reporting `lost`, and later
// keystrokes get an error instead of a session to ride.
pub struct RemotePty {
    io: RemoteIo,
}

enum RemoteIo {
    /// The channel's own PTY.
    Channel(ChannelIo),
    /// A holder pane, over the workspace's session or a channel of its own
    /// (remote::term).
    Pane(crate::remote::term::Registered),
}

type PtyWriter = Arc<Mutex<Option<Arc<russh::ChannelWriteHalf<client::Msg>>>>>;

// A remote shell that stops draining (Ctrl+S, a wedged foreground program)
// exhausts the SSH channel window, and `data_bytes` then parks until it
// reopens. Bound the send so a stuck tab drops keystrokes with an error
// instead of parking its worker thread forever.
const REMOTE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

impl RemotePty {
    // Route keystrokes to the remote shell. Blocks briefly on the channel send,
    // bounded by REMOTE_WRITE_TIMEOUT (see above).
    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        match &self.io {
            RemoteIo::Channel(io) => io.write(data),
            RemoteIo::Pane(p) => p.pane().write(data),
        }
    }

    // Propagate an xterm resize to the remote PTY, pixel size included (a
    // remote program needs it as much as a local one — see lib.rs pty_resize).
    pub fn resize(&self, size: crate::PtyGrid) -> Result<(), String> {
        match &self.io {
            RemoteIo::Channel(io) => io.resize(size),
            RemoteIo::Pane(p) => p.pane().resize(size),
        }
    }

    /// The tab's watch of what the pane's Claude Code mods report: a holder
    /// pane's (remote::mods).
    pub(crate) fn mods(&self) -> Option<Arc<crate::remote::mods::ModsWatch>> {
        match &self.io {
            RemoteIo::Channel(_) => None,
            RemoteIo::Pane(p) => Some(p.mods().clone()),
        }
    }
}

/// The write half of a PTY channel (`SshManager::pty_channel`), in the slot
/// its reader empties when the connection is killed.
pub(crate) struct ChannelIo(PtyWriter);

impl ChannelIo {
    // The write half, unless the connection under it was killed (or the
    // channel closed). Cloned out of the slot so the lock is never held
    // across the send.
    fn half(&self) -> Result<Arc<russh::ChannelWriteHalf<client::Msg>>, String> {
        self.0.lock_unpoisoned().clone().ok_or_else(|| "the connection to the host is gone".to_string())
    }

    pub(crate) fn write(&self, data: &[u8]) -> Result<(), String> {
        let half = self.half()?;
        let fut = half.data_bytes(data.to_vec());
        // The timer is made inside the runtime: a holder pane writes from
        // threads of its own (remote::term), outside it.
        match block_on(async move { tokio::time::timeout(REMOTE_WRITE_TIMEOUT, fut).await }) {
            Ok(r) => r.map_err(|e| e.to_string()),
            // data_bytes sends as the window opens, so part of this input
            // may have gone: say so (the page shows it) rather than let a
            // paste arrive cut short in silence.
            Err(_) => Err(format!(
                "the remote shell stopped accepting input (flow control); some of the last {} bytes typed or pasted may not have been sent",
                data.len()
            )),
        }
    }

    pub(crate) fn resize(&self, size: crate::PtyGrid) -> Result<(), String> {
        let half = self.half()?;
        let (w, h) = (size.px_width as u32, size.px_height as u32);
        block_on(half.window_change(size.cols as u32, size.rows as u32, w, h)).map_err(|e| e.to_string())
    }

    /// Close the channel, without waiting: the far end hangs its command
    /// up, and the reader ends.
    #[cfg_attr(not(desktop), allow(dead_code))]
    pub(crate) fn close(&self) {
        if let Some(half) = self.0.lock_unpoisoned().take() {
            tauri::async_runtime::spawn(async move {
                let _ = half.close().await;
            });
        }
    }
}

/// A pooled connection's kill switch, as the readers riding it see it.
///
/// Dropping a pool entry doesn't end a russh session: `Handle::drop` only
/// logs, and the session task runs until every sender on it is gone — and
/// every channel's write half holds one (the PTYs in AppState, the proxy's
/// writer, port forwards, a doctor run). So a ⌘⇧R or a stall eviction that
/// only removed the entry left the old session, and every terminal on it,
/// running: no `lost`, no reconnect card, until keepalives gave up (~25 s), or
/// never on a link that was slow but still answering them. Now every pooled
/// connection carries a kill signal next to its handle. The pool fires it
/// whenever it lets go of the connection (disconnect, eviction, found dead:
/// `Pooled`'s Drop) and sends an explicit SSH disconnect besides. Every
/// reader (PTY, the conch-server proxy channel, port forwards, exec) selects on
/// it, so each ends at once with `lost` and drops its write half.
///
/// The sender being dropped counts as fired too: a reader must never outlive
/// the pool's interest in its connection.
#[derive(Clone)]
pub struct Kill(watch::Receiver<bool>);

impl Kill {
    /// Resolves once the connection has been killed. Owned, so it can sit in
    /// a `select!` loop next to borrows of the channel.
    pub fn fired(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let mut rx = self.0.clone();
        async move {
            let _ = rx.wait_for(|killed| *killed).await;
        }
    }

    /// A signal that never fires, for code driven without a pool (tests).
    #[cfg(test)]
    pub(crate) fn never() -> Kill {
        static NEVER: std::sync::OnceLock<watch::Sender<bool>> = std::sync::OnceLock::new();
        Kill(NEVER.get_or_init(|| watch::channel(false).0).subscribe())
    }
}

/// How long a disconnect, or a close for a channel being given up on, may
/// take. On a link that went silent the answer never comes, and the kill
/// signal has already ended everything riding the connection anyway.
const CLOSE_WAIT: Duration = Duration::from_secs(2);

/// Run `fut` on whichever runtime is at hand, without waiting for it: a
/// Drop can't await, and a sync command must not block on a dead socket.
fn spawn_detached<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    match tokio::runtime::Handle::try_current() {
        Ok(rt) => {
            rt.spawn(fut);
        }
        Err(_) => {
            tauri::async_runtime::spawn(fut);
        }
    }
}

/// One pooled connection: its handle and the kill switch its readers watch.
/// Letting go of the entry (removed, replaced, or the pool itself dropped)
/// is what ends the connection: the kill fires, then an SSH disconnect goes
/// out in the background, bounded by CLOSE_WAIT. Disconnect makes russh's
/// session loop stop and shut the socket even while write halves elsewhere
/// still hold senders on it; on a silent link it may never be written, and
/// nothing waits for it.
struct Pooled {
    handle: Arc<Handle<Client>>,
    // Shared with the connection's watchdog, which fires it (`watch_link`).
    kill: Arc<watch::Sender<bool>>,
}

impl Pooled {
    fn new(handle: Handle<Client>) -> Self {
        Pooled { handle: Arc::new(handle), kill: Arc::new(watch::channel(false).0) }
    }

    fn link(&self) -> Link {
        Link { handle: self.handle.clone(), kill: Kill(self.kill.subscribe()) }
    }

    /// Dead already: the session task ended, or the kill fired (the
    /// watchdog gave up on it, see `watch_link`).
    fn is_dead(&self) -> bool {
        self.handle.is_closed() || *self.kill.borrow()
    }
}

impl Drop for Pooled {
    fn drop(&mut self) {
        self.kill.send_replace(true);
        let handle = self.handle.clone();
        spawn_detached(async move {
            let _ = tokio::time::timeout(CLOSE_WAIT, handle.disconnect(Disconnect::ByApplication, "", "en")).await;
        });
    }
}

/// How long a failed dial answers for the callers that queued behind it.
///
/// Launch sends about five callers at a host at once (the PTY spawn, the
/// holders probe, the install's connect, a ports scan, git). With the host
/// blackholed, the first dials for CONNECT_TIMEOUT and fails; each of the
/// others then took the gate, found the pool empty and dialed another
/// CONNECT_TIMEOUT of its own, so the last one waited ~50 s — long enough for
/// the host probe to give up on the host and the reconnect card to sit in
/// "trying" far past its schedule. A caller that waited on an attempt which
/// failed while it waited, moments ago, gets that attempt's answer instead.
const SHARED_FAILURE: Duration = Duration::from_secs(3);

/// One host's connect gate: whoever holds `lock` is the only one dialing it,
/// and `failed` is the last dial through it that failed (see SHARED_FAILURE).
#[derive(Default)]
struct Gate {
    lock: tokio::sync::Mutex<()>,
    failed: Mutex<Option<(Instant, DialFailure)>>,
}

impl Gate {
    /// The failure a caller that queued at `queued` waited on, if that dial
    /// failed after it queued and recently.
    fn shared_failure(&self, queued: Instant) -> Option<DialFailure> {
        let failed = self.failed.lock_unpoisoned();
        let (at, why) = failed.as_ref()?;
        (*at >= queued && at.elapsed() < SHARED_FAILURE).then(|| why.clone())
    }

    fn record(&self, outcome: Option<&DialFailure>) {
        *self.failed.lock_unpoisoned() = outcome.map(|f| (Instant::now(), f.clone()));
    }
}

/// A pooled connection as a caller gets it: the handle to open channels on,
/// and the kill signal those channels' readers select on.
#[derive(Clone)]
struct Link {
    handle: Arc<Handle<Client>>,
    kill: Kill,
}

// Dead-peer detection for pooled connections. russh's default config sends no
// keepalives at all, and a TCP connection that stops being delivered — a laptop
// that slept, a wifi change, a NAT table that evicted us — is not closed, it is
// silent. Without these, `Handle::is_closed()` stays false forever, the pool
// keeps handing out the corpse, every reader parks in `wait()` with no exit
// event, and the whole workspace wedges with nothing on screen to say why.
// A fifth unanswered 5s probe (~25s of silence, Zed's remote heartbeat budget) is
// the point at which we call it dead: the session task ends, `is_closed()`
// flips, the pool self-heals on the next call, and the terminals' exit events
// fire with `lost` so each one can put up its reconnect card. Until then a
// dead link looks exactly like a frozen terminal, so this is kept short; the
// probes only go out on a quiet link, so they cost nothing while it's busy.
const KEEPALIVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);
const KEEPALIVE_MAX: usize = 4;

// The watchdog outside russh (`SshManager::watch_link`), for the case the
// keepalives above can't see: a session loop stuck flushing a write. Pinged
// every PING_INTERVAL; a ping unanswered for PING_TIMEOUT kills the
// connection. Generous next to the keepalives, since a link that is merely
// saturated answers late but answers.
const PING_INTERVAL: Duration = Duration::from_secs(10);
const PING_TIMEOUT: Duration = Duration::from_secs(20);

// The OS's half of dead-peer detection, set on the socket every connection
// rides (`dial_tcp`). Keepalive probes start after TCP_KEEPIDLE of silence
// and go every TCP_KEEPINTVL, TCP_KEEPCNT of them unanswered closing the
// socket (~25 s, the same budget as the SSH keepalives). On Linux,
// TCP_USER_TIMEOUT also bounds how long sent data may sit unacknowledged —
// the blocked-write case keepalive probes never cover, which otherwise lasts
// the retransmit timeout (~15 min). macOS has no equivalent: the watchdog
// covers it there.
const TCP_KEEPIDLE: Duration = Duration::from_secs(10);
const TCP_KEEPINTVL: Duration = Duration::from_secs(5);
const TCP_KEEPCNT: u32 = 3;
#[cfg(any(target_os = "linux", target_os = "android"))]
const TCP_USER_TIMEOUT: Duration = Duration::from_secs(30);

/// Connect a TCP socket to `host:port` the way every SSH connection here is
/// carried: TCP keepalive on (see TCP_KEEPIDLE), TCP_USER_TIMEOUT on Linux,
/// and Nagle off when the config asks, as russh's own `connect` would. russh
/// sets nothing else, and a half-open link then looked alive to the kernel
/// for as long as nothing needed acknowledging.
async fn dial_tcp(host: &str, port: u16, nodelay: bool) -> std::io::Result<tokio::net::TcpStream> {
    let stream = tokio::net::TcpStream::connect((host, port)).await?;
    if nodelay {
        stream.set_nodelay(true)?;
    }
    let sock = socket2::SockRef::from(&stream);
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(TCP_KEEPIDLE)
        .with_interval(TCP_KEEPINTVL)
        .with_retries(TCP_KEEPCNT);
    sock.set_tcp_keepalive(&keepalive)?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    sock.set_tcp_user_timeout(Some(TCP_USER_TIMEOUT))?;
    Ok(stream)
}

// Cap on one whole fresh dial: TCP connect + handshake + every auth attempt
// (`dial` wraps its entire body in this, so nothing runs unbounded). russh
// has no connect timeout of its own — an unreachable/blackholed host blocks
// for the OS TCP timeout (~75s on macOS), a host that accepts the socket but
// never speaks SSH blocks forever, and so does a server (or local ssh-agent)
// that handshakes and then never answers an auth request.
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

// Config for a pooled, long-lived connection. `inactivity_timeout` stays unset:
// an idle workspace must not be disconnected, and the keepalives above already
// distinguish "idle" from "gone" (any reply resets the miss counter).
fn pooled_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        keepalive_interval: Some(KEEPALIVE_INTERVAL),
        keepalive_max: KEEPALIVE_MAX,
        ..client::Config::default()
    })
}

// How a connection attempt treats a host key that isn't already trusted in
// ~/.ssh/known_hosts. Everything except the connect modal's explicit "Trust"
// click runs `Strict`: an untrusted key aborts the connection and is reported,
// rather than being silently learned.
#[derive(Clone, Copy, PartialEq)]
enum HostKeyPolicy {
    Strict,
    TrustNew,
}

// Why `check_server_key` refused, stashed so `dial` can turn russh's generic
// connect error back into a specific diagnosis (the handler can't return one
// itself — the trait only lets it answer yes/no).
#[derive(Clone)]
enum HostKeyIssue {
    Unknown { fingerprint: String },
    Changed { fingerprint: String },
}

// Our client-side handler. Host-key verification, plus accepting reverse
// (server→client) forwarded channels so remote `claude` can reach our local
// IDE websocket (Phase 3). `ide_port` is the local IdeServer port to bridge
// forwarded channels to; 0 means "no IDE server", so we just drop them.
struct Client {
    host: String,
    port: u16,
    ide_port: u16,
    policy: HostKeyPolicy,
    issue: Arc<Mutex<Option<HostKeyIssue>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    // A `tcpip_forward` we requested produced an inbound connection on the
    // remote: the server opens this channel to carry it. Accept it and pump
    // bytes bidirectionally to a fresh local TCP connection to the IDE server,
    // so remote `claude` (which dialed CLAUDE_CODE_SSE_PORT on its own host)
    // ends up talking to our in-process IdeServer. This is the piece Phase 1
    // deferred; without it the forward request alone does nothing.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<client::Msg>,
        _connected_address: &str,
        _connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let port = self.ide_port;
        reply.accept().await;
        if port == 0 {
            // No local IDE server to bridge to — accepting then dropping the
            // channel cleanly closes it.
            return Ok(());
        }
        tokio::spawn(async move {
            let Ok(mut tcp) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
                return; // IDE server gone; let the forwarded channel close.
            };
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
        });
        Ok(())
    }

    // Host-key verification against ~/.ssh/known_hosts. Trust-on-first-use is
    // deliberate rather than automatic: an unknown key aborts the connection and
    // is reported with its fingerprint, and only the connect modal's explicit
    // "Trust" click re-dials under `TrustNew` to record it. A *changed* key is
    // never accepted under any policy — that's the man-in-the-middle signal, and
    // clearing it takes the separate, deliberate `ssh_forget_host_key` step.
    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool, Self::Error> {
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let store = HostStore::current();
        match store.check(&self.host, self.port, key) {
            Ok(true) => Ok(true), // known and matching
            Ok(false) => {
                if self.policy == HostKeyPolicy::TrustNew {
                    let _ = store.learn(&self.host, self.port, key);
                    return Ok(true);
                }
                *self.issue.lock_unpoisoned() = Some(HostKeyIssue::Unknown { fingerprint });
                Ok(false)
            }
            Err(_) => {
                // Changed key, or a known_hosts line we can't parse.
                *self.issue.lock_unpoisoned() = Some(HostKeyIssue::Changed { fingerprint });
                Ok(false)
            }
        }
    }
}

/// How long an upload waits for the host to answer a protocol step (the
/// sftp subsystem request and handshake, each SCP acknowledgement). The data
/// itself is not bounded: a slow link may take longer to carry it.
const UPLOAD_REPLY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The acknowledgements an `scp -t` sink sends: one byte per step, `0` for
/// OK, or `1`/`2` followed by an error line. Bytes that arrived ahead of the
/// step being read are kept for the next one.
#[derive(Default)]
struct ScpReplies {
    buf: Vec<u8>,
}

impl ScpReplies {
    async fn next(&mut self, channel: &mut Channel<client::Msg>) -> Result<(), String> {
        loop {
            match self.buf.first() {
                Some(0) => {
                    self.buf.remove(0);
                    return Ok(());
                }
                Some(_) => {
                    if let Some(end) = self.buf.iter().position(|b| *b == b'\n') {
                        let line = String::from_utf8_lossy(&self.buf[1..end]).trim().to_string();
                        return Err(format!("scp: {line}"));
                    }
                }
                None => {}
            }
            match tokio::time::timeout(UPLOAD_REPLY_TIMEOUT, channel.wait()).await {
                Ok(Some(ChannelMsg::Data { data })) => self.buf.extend_from_slice(&data),
                Ok(Some(ChannelMsg::Eof | ChannelMsg::Close)) | Ok(None) => {
                    return Err("scp: the host closed the channel".to_string())
                }
                Ok(Some(_)) => {}
                Err(_) => return Err("scp: no answer from the host".to_string()),
            }
        }
    }
}

/// The one-shot exec's view of a channel: bytes on both streams and the exit
/// status, folded message by message. `push` says when the command is over.
///
/// The order sshd sends is data, EOF, exit-status, close — the status comes
/// *after* EOF. The loop used to stop at EOF, so every remote command read
/// as exit 0 and a `command -v` probe for a binary that wasn't there said it
/// was. Now EOF only closes the streams; the fold ends at Close, or as soon
/// as both EOF and the status have arrived (a server that never sends Close
/// promptly still gets its answer). A Close with no status is 0: nothing to
/// say otherwise.
///
/// The channel just ending — `wait()` returning None, no Close and no status
/// — is not an answer at all: the connection died mid-command. That used to
/// finish as the partial output with exit 0, so a dropped `tmux list-windows`
/// read as "no windows", a cut-off install probe as "no usable $HOME" and a
/// truncated verify as a hash mismatch. `finish` calls it an error now.
#[derive(Default)]
pub(crate) struct ExecFold {
    out: Vec<u8>,
    err: Vec<u8>,
    code: i32,
    eof: bool,
    status: bool,
    closed: bool,
}

impl ExecFold {
    /// Fold one message; true when the command is finished.
    pub(crate) fn push(&mut self, msg: ChannelMsg) -> bool {
        match msg {
            ChannelMsg::Data { data } => self.out.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, ext: 1 } => self.err.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => {
                self.code = exit_status as i32;
                self.status = true;
            }
            ChannelMsg::Eof => self.eof = true,
            ChannelMsg::Close => {
                self.closed = true;
                return true;
            }
            _ => {}
        }
        self.eof && self.status
    }

    /// (stdout, stderr, exit code), or the connection lost before the
    /// command said how it ended (no Close, no exit status).
    pub(crate) fn finish(self) -> Result<(String, String, i32), String> {
        if !self.closed && !self.status {
            return Err("connection lost".to_string());
        }
        Ok((
            String::from_utf8_lossy(&self.out).into_owned(),
            String::from_utf8_lossy(&self.err).into_owned(),
            self.code,
        ))
    }
}

/// A channel that is closed when this goes out of scope, whichever way it
/// goes: an `?`, a deadline that drops the future holding it, a kill.
///
/// Dropping a russh `Channel` sends no close, so every early return used to
/// leave the channel open on the server until the whole connection went —
/// and sshd's MaxSessions (10 by default) counts them. A few leaked channels
/// plus a workspace's terminals and the host refused the next one, so the
/// proxy could never be reopened. The close is sent in the background and
/// bounded (CLOSE_WAIT): on a dead link it has nowhere to go.
pub(crate) struct Closing(Option<Channel<client::Msg>>);

impl Closing {
    pub(crate) fn new(channel: Channel<client::Msg>) -> Self {
        Closing(Some(channel))
    }

    /// The channel itself, for a caller that takes over closing it.
    pub(crate) fn keep(mut self) -> Channel<client::Msg> {
        self.0.take().expect("a Closing always holds its channel until kept or dropped")
    }
}

impl std::ops::Deref for Closing {
    type Target = Channel<client::Msg>;
    fn deref(&self) -> &Self::Target {
        self.0.as_ref().expect("a Closing always holds its channel until kept or dropped")
    }
}

impl std::ops::DerefMut for Closing {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().expect("a Closing always holds its channel until kept or dropped")
    }
}

impl Drop for Closing {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            spawn_detached(async move {
                let _ = tokio::time::timeout(CLOSE_WAIT, channel.close()).await;
            });
        }
    }
}

/// The deadline on a one-shot `exec` unless the caller names its own
/// (`exec_within`). Without one, a command that hangs on a healthy link — a
/// wedged tmux server stuck on a client, a hung filesystem under
/// `$HOME/.term-hut`, a binary's `version` that never returns — parked its
/// caller forever while keepalives kept passing, and with it whatever
/// awaited it (a workspace's `hostReady`, so no terminal ever opened).
pub(crate) const EXEC_DEADLINE: Duration = Duration::from_secs(30);

/// Why `SshManager::open_exec` has no channel: the host couldn't be dialed,
/// the connection is up and the channel (or its exec) failed, or the host
/// refused to open a channel at all, even on a fresh connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecOpenError {
    Dial(String),
    Channel(String),
    /// sshd answered the channel open with a failure (administratively
    /// prohibited, resource shortage) on a connection dialed just for this
    /// attempt, so it isn't a stale session: almost always sshd's
    /// `MaxSessions` (10 by default), which every terminal on the host
    /// counts against. Retrying won't help; raising it on the host will.
    Refused(String),
}

/// The text of a refused channel open, naming the likely cause and the fix.
fn refused_message(why: &str) -> String {
    format!(
        "the host refused a new SSH channel ({why}) even on a fresh connection. \
         Its sshd is probably at MaxSessions (10 by default; each terminal on the \
         host takes one): close some terminals, or raise MaxSessions in the host's \
         sshd_config and reload sshd."
    )
}

/// A remote PTY's reader: hand every byte of output to `emit` until the
/// shell ends (EOF/close: false) or the connection does (true, `lost`).
///
/// No EOF and no close — `wait()` ending — means the channel was dropped
/// under us: the session ended (keepalives gave up). The kill signal is the
/// other way a connection ends: the pool let go of it (⌘⇧R, an eviction), and
/// the session may still be up. Either way the shell may well still be
/// running on the far side; it's the link that's gone. On that path the
/// pane's write half is taken out of `write`, so the old session has one
/// sender fewer keeping it alive.
async fn pump_pty(
    mut read: russh::ChannelReadHalf,
    kill: Kill,
    write: PtyWriter,
    mut emit: impl FnMut(&[u8]),
) -> bool {
    let killed = kill.fired();
    tokio::pin!(killed);
    let lost = loop {
        tokio::select! {
            msg = read.wait() => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => emit(&data),
                Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => break false,
                None => break true,
                Some(_) => {}
            },
            () = &mut killed => break true,
        }
    };
    if lost {
        write.lock_unpoisoned().take();
    }
    lost
}

/// Open a session channel on `handle` and start `cmd` on it. A refused open
/// is `Refused` (the caller decides whether a fresh connection makes it
/// final); anything else is `Channel`.
///
/// The channel is closed if `exec` fails, or if this future is dropped half
/// way — the conch-server client drops a connect attempt at its deadline, and
/// a channel opened just before that used to stay open on the host for the
/// life of the connection.
async fn exec_on(handle: &Handle<Client>, cmd: &str) -> Result<Channel<client::Msg>, ExecOpenError> {
    let channel = handle.channel_open_session().await.map_err(|e| match e {
        russh::Error::ChannelOpenFailure(why) => ExecOpenError::Refused(format!("{why:?}")),
        e => ExecOpenError::Channel(e.to_string()),
    })?;
    let channel = Closing::new(channel);
    channel.exec(true, cmd).await.map_err(|e| ExecOpenError::Channel(e.to_string()))?;
    Ok(channel.keep())
}

#[derive(Default)]
pub struct SshManager {
    // ConnKey (user@host:port) -> authenticated handle and its kill switch,
    // reused across commands.
    pool: Mutex<HashMap<String, Pooled>>,
    // ConnKey -> connect gate. Launch fires several commands at one host at
    // once (terminal, file tree, git readout, agent list); without this each
    // would open its *own* TCP+auth handshake, and all but the last would be
    // orphaned in the pool. The gate makes the first caller connect and the
    // rest wait for that one handle. Entries are never removed: a gate
    // dropped while a dial held it let the next caller make a fresh one and
    // dial in parallel, and the loser's session was orphaned (kept alive by
    // its channels).
    gates: Mutex<HashMap<String, Arc<Gate>>>,
    // Local IdeServer port, baked into each connection's Handler so reverse
    // forwarded channels bridge to it. Set once at startup (0 = unset).
    ide_port: AtomicU16,
    // For emitting `ssh://state` when a connection is established or found
    // dead. Set once at startup; None only in tests.
    app: Mutex<Option<tauri::AppHandle>>,
    // The watchdog's (interval, timeout), shortened by tests.
    #[cfg(test)]
    ping_timing: Mutex<Option<(Duration, Duration)>>,
}

// Resolved connection parameters after merging the anchor's SshConn with any
// matching ~/.ssh/config Host block.
struct Resolved {
    hostname: String,
    user: String,
    port: u16,
    identities: Vec<PathBuf>,
    // Whether a ~/.ssh/config Host block matched, so the modal can say where
    // the values it's showing actually came from.
    from_config: bool,
}

impl SshManager {
    // Record the local IDE websocket port so future connections' handlers can
    // bridge reverse-forwarded channels to it (Phase 3 remote claude). Called
    // once at startup after the IdeServer binds.
    pub fn set_ide_port(&self, port: u16) {
        self.ide_port.store(port, Ordering::SeqCst);
    }

    // Remember the app handle so connection transitions can be announced.
    pub fn set_app(&self, app: tauri::AppHandle) {
        *self.app.lock_unpoisoned() = Some(app);
    }

    /// The app handle, once set: for a caller that needs the app's other
    /// state on a connection's behalf (remote::holders' install settings).
    pub fn app_handle(&self) -> Option<tauri::AppHandle> {
        self.app.lock_unpoisoned().clone()
    }

    // Announce a connection's liveness on `ssh://state` so the titlebar can say
    // "disconnected" instead of leaving the user to infer it from three panes
    // that quietly stopped responding. Emitted on every established connection
    // and the moment a pooled one is found dead.
    fn emit_state(&self, key: &str, up: bool) {
        let app = self.app.lock_unpoisoned().clone();
        if let Some(app) = app {
            crate::web::emit_all(&app, "ssh://state", serde_json::json!({ "key": key, "up": up }));
        }
    }

    /// Drop the pooled connection for `conn`, if any. The next command that
    /// needs the host dials a fresh one. This is the escape hatch behind
    /// "Reconnect workspace": a half-open link that our keepalives haven't
    /// timed out yet is indistinguishable from a slow one, so the user gets to
    /// make the call rather than wait.
    ///
    /// Removing the entry is not enough on its own: the russh session lives
    /// on while any channel's write half does (see `Kill`). Dropping the
    /// entry fires its kill signal, which ends every reader on the connection
    /// with `lost` (PTYs, the proxy channel, forwards, execs) and drops their
    /// write halves, and sends an SSH disconnect in the background, so the
    /// TCP connection really closes. Nothing here waits on the socket we
    /// suspect is dead: the disconnect is spawned, and bounded.
    ///
    /// The host's connect gate stays: a dial in progress holds it, and a
    /// fresh gate would let the next caller dial alongside that one.
    pub fn disconnect(&self, conn: &SshConn) {
        let key = conn.key();
        let dropped = self.pool.lock_unpoisoned().remove(&key);
        if dropped.is_some() {
            tracing::info!(host = %conn.host, key = %key, "ssh: dropped the pooled connection (reconnect)");
            drop(dropped);
            self.emit_state(&key, false);
        }
    }

    // --- Public helper API (sync wrappers; one block_on each) ---

    // Open an interactive login shell on the remote in `cwd` and stream its
    // output as `pty://output/<term_id>` / `pty://exit/<term_id>` (same events,
    // gen-tagged payloads, and generation semantics as the local PTY). Returns the
    // writable half so the caller can route keystrokes/resizes.
    // The arguments are the local spawn's, one for one (lib.rs's one caller).
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_pty(
        &self,
        app: tauri::AppHandle,
        conn: &SshConn,
        cwd: Option<String>,
        size: crate::PtyGrid,
        my_gen: u64,
        term_id: &str,
        session: Option<&str>,
        project: Option<&str>,
        watch: crate::Watch,
    ) -> Result<RemotePty, String> {
        let out_event = format!("pty://output/{term_id}");
        let exit_event = format!("pty://exit/{term_id}");
        // A login shell started in `cwd`. We `exec` a shell rather than
        // `request_shell` so we can cd first; `exec` with a PTY attached is
        // still fully interactive. Single-quote the path (escaping embedded
        // quotes) so odd characters can't break out of the command.
        //
        // Persistent shell (Tier 3a, remote): with a session name, the
        // channel's PTY goes to the pane backend's client on the far host
        // instead: `conch-server attach` to the pane's holder
        // (remote::holders), which remote::term shows over the
        // workspace's session instead while it has `term`. The shape is
        // identical from here — one
        // process on one PTY whose bytes we forward — so generations, gates
        // and replay are untouched, and a re-attach after a restart is just
        // another spawn_pty. `session` is None whenever the remote has no
        // persistence (no conch-server for holders), which is what
        // puts the pane back on this plain login shell with Tier 1 catching
        // the fall.
        //
        // Which command attaches is the pane backend's (panes.rs), asked
        // before the channel opens: the holders' own `ssh exec`s (install,
        // start the holder) run first, on the same pooled connection.
        let attach = match session {
            Some(name) => {
                let project = project.ok_or(if watch == crate::Watch::Own {
                    "a persistent shell needs a project"
                } else {
                    "a watched shell needs a project"
                })?;
                crate::panes::backend().remote_attach(
                    self,
                    conn,
                    &crate::panes::RemotePane { session: name, project, cwd: cwd.as_deref(), watch, size },
                )?
            }
            None => crate::panes::RemoteAttach::plain(match cwd.as_deref().filter(|s| !s.is_empty()) {
                Some(dir) => format!("cd '{}' 2>/dev/null; exec \"$SHELL\" -l", dir.replace('\'', "'\\''")),
                None => "exec \"$SHELL\" -l".to_string(),
            }),
        };
        // A holder pane goes by remote::term: over the workspace's session
        // when it advertises `term`, over a channel of its own (this same
        // attach, resumed where the tab is) when it doesn't (#48).
        if let Some(held) = &attach.holder {
            let shown = crate::remote::term::open_remote(app, conn, held, size, my_gen, term_id)?;
            return Ok(RemotePty { io: RemoteIo::Pane(shown) });
        }
        // Reader: forward raw remote bytes to the webview, then emit the
        // replaced/exited signal keyed by generation (frontend filters stale).
        // `lost` tells the two endings apart: the shell exited (EOF/close),
        // or the connection under it died — the UI offers a reconnect for
        // the second instead of a "[process exited]" banner.
        let key = conn.key();
        let out_app = app.clone();
        let io = self.pty_channel(
            conn,
            attach.cmd,
            size,
            move |bytes| crate::web::emit_all(&out_app, &out_event, hut_core::pane_io::output_payload(my_gen, bytes)),
            move |lost| {
                if lost {
                    // Announce the dead link now rather than on the next command
                    // that trips over it: the titlebar badge and the terminal's
                    // reconnect card should agree from the same moment.
                    use tauri::Manager;
                    let _ = app.state::<SshManager>().pooled(&key);
                }
                crate::web::emit_all(&app, &exit_event, serde_json::json!({ "gen": my_gen, "lost": lost }));
            },
        )?;
        Ok(RemotePty { io: RemoteIo::Channel(io) })
    }

    /// A channel on `key`'s connection saw it die: drop it from the pool
    /// now, so the titlebar badge agrees with the terminal's reconnect card.
    #[cfg_attr(not(desktop), allow(dead_code))]
    pub(crate) fn connection_lost(&self, key: &str) {
        let _ = self.pooled(key);
    }

    /// Open a PTY channel at `size` on `conn`'s pooled connection, exec
    /// `cmd` on it, and hand its output to `data` as it comes, then how it
    /// ended to `end` (`lost`: the connection died, rather than the command
    /// ending). Returns the write half.
    pub(crate) fn pty_channel(
        &self,
        conn: &SshConn,
        cmd: String,
        size: crate::PtyGrid,
        mut data: impl FnMut(&[u8]) + Send + 'static,
        end: impl FnOnce(bool) + Send + 'static,
    ) -> Result<ChannelIo, String> {
        block_on(async {
            let link = self.connection(conn).await?;
            // Closed if the PTY request, the attach command or the exec fails.
            let channel = Closing::new(link.handle.channel_open_session().await.map_err(|e| e.to_string())?);
            channel
                .request_pty(
                    true,
                    "xterm-256color",
                    size.cols as u32,
                    size.rows as u32,
                    size.px_width as u32,
                    size.px_height as u32,
                    &[],
                )
                .await
                .map_err(|e| e.to_string())?;
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;

            let (read, write) = channel.keep().split();
            let write: PtyWriter = Arc::new(Mutex::new(Some(Arc::new(write))));
            let slot = write.clone();
            tauri::async_runtime::spawn(async move {
                let lost = pump_pty(read, link.kill, slot, |bytes| data(bytes)).await;
                end(lost);
            });
            Ok(ChannelIo(write))
        })
    }

    // One-shot command. Returns (stdout, stderr, exit_code). Used by the fs and
    // git phases for their remote equivalents, and by the remote half of
    // persistent shells (remote::holders) to list and stop a host's panes.
    // Bounded by EXEC_DEADLINE; a lost connection is an error, never a
    // partial answer with exit 0 (ExecFold).
    pub fn exec(&self, conn: &SshConn, cmd: &str) -> Result<(String, String, i32), String> {
        self.exec_within(conn, cmd, EXEC_DEADLINE)
    }

    /// `exec` with its own deadline: shorter for the questions a workspace
    /// waits on (a host's pane listing), longer for a host-side
    /// download. On expiry the channel is closed and the call fails "timed
    /// out". The dial, if one is needed first, isn't counted: it has its own
    /// CONNECT_TIMEOUT.
    pub fn exec_within(&self, conn: &SshConn, cmd: &str, deadline: Duration) -> Result<(String, String, i32), String> {
        block_on(self.exec_inner(conn, cmd, deadline))
    }

    /// Like [`exec`](Self::exec), but feeds `stdin` to the command and then
    /// closes its stdin. Used for the one call that needs a secret on stdin
    /// (sudo's password), so the secret never appears in the command line.
    pub fn exec_with_stdin(&self, conn: &SshConn, cmd: &str, stdin: &[u8], deadline: Duration) -> Result<(String, String, i32), String> {
        block_on(self.exec_inner_with(conn, cmd, Some(stdin), deadline))
    }

    async fn exec_inner(&self, conn: &SshConn, cmd: &str, deadline: Duration) -> Result<(String, String, i32), String> {
        self.exec_inner_with(conn, cmd, None, deadline).await
    }

    async fn exec_inner_with(&self, conn: &SshConn, cmd: &str, stdin: Option<&[u8]>, deadline: Duration) -> Result<(String, String, i32), String> {
        let link = self.connection(conn).await?;
        let run = async {
            let mut channel = Closing::new(link.handle.channel_open_session().await.map_err(|e| e.to_string())?);
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
            if let Some(stdin) = stdin {
                channel.data(stdin).await.map_err(|e| e.to_string())?;
                channel.eof().await.map_err(|e| e.to_string())?;
            }
            // The kill signal ends the wait as a lost connection: a ⌘⇧R mustn't
            // leave a command parked on the session it just dropped.
            let killed = link.kill.fired();
            tokio::pin!(killed);
            let mut fold = ExecFold::default();
            loop {
                tokio::select! {
                    msg = channel.wait() => match msg {
                        Some(msg) => if fold.push(msg) { break },
                        None => break,
                    },
                    () = &mut killed => return Err("connection lost".to_string()),
                }
            }
            fold.finish()
        };
        // On expiry `run` is dropped, and its Closing with it: the channel is
        // closed rather than left running on the host.
        match tokio::time::timeout(deadline, run).await {
            Ok(done) => done,
            Err(_) => Err(format!("timed out after {}s", deadline.as_secs())),
        }
    }

    // Long-lived stdio channel (doctor's proxy session). Caller drives it
    // via `.wait()` / `.make_writer()` / `.into_stream()`, and bounds every
    // wait itself.
    pub fn exec_stream(
        &self,
        conn: &SshConn,
        cmd: &str,
    ) -> Result<russh::Channel<client::Msg>, String> {
        block_on(async {
            let link = self.connection(conn).await?;
            let channel = Closing::new(link.handle.channel_open_session().await.map_err(|e| e.to_string())?);
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
            Ok(channel.keep())
        })
    }

    /// Open an exec channel running `cmd` on the pooled connection, without
    /// blocking: the conch-server proxy's carrier (`remote::transport`), whose
    /// connect is a future the client may drop at its deadline.
    ///
    /// With `stall`, a pooled connection that can't open the channel within
    /// it is taken for one whose link went silent (a laptop that slept, a
    /// cut). The keepalives would only notice after ~25 s, far past a
    /// reconnect attempt's budget.
    ///
    /// A pooled connection that fails to open the channel outright is no
    /// better: a refused open is most often sshd's MaxSessions, reached by a
    /// session that has collected terminals and leaked channels, and reusing
    /// it failed the same way on every attempt (a "Retry" forever). So on a
    /// stall or any failure, the connection is evicted once per call (its
    /// kill fires and a disconnect goes out, so every channel on it ends and
    /// the server frees them — the terminals on it go `lost` and re-attach
    /// on the new one) and the channel is opened on a fresh dial. If that
    /// one refuses too, it's the host's limit, not a stale session:
    /// `Refused`, with a message naming MaxSessions.
    ///
    /// The channel comes back with its connection's kill signal: the proxy's
    /// reader and writer select on it (`remote::transport::wire`).
    pub async fn open_exec(
        &self,
        conn: &SshConn,
        cmd: &str,
        stall: Option<Duration>,
    ) -> Result<(Channel<client::Msg>, Kill), ExecOpenError> {
        let link = self.connection(conn).await.map_err(ExecOpenError::Dial)?;
        let opened = match stall {
            None => exec_on(&link.handle, cmd).await.ok(),
            Some(stall) => tokio::time::timeout(stall, exec_on(&link.handle, cmd)).await.ok().and_then(Result::ok),
        };
        if let Some(channel) = opened {
            return Ok((channel, link.kill));
        }
        self.evict(conn, &link);
        let fresh = self.connection(conn).await.map_err(ExecOpenError::Dial)?;
        match exec_on(&fresh.handle, cmd).await {
            Ok(channel) => Ok((channel, fresh.kill)),
            Err(ExecOpenError::Refused(why)) => Err(ExecOpenError::Refused(refused_message(&why))),
            Err(e) => Err(e),
        }
    }

    /// Let go of `link`'s connection if it is still the one pooled for
    /// `conn` (another caller may already have replaced it). Dropping the
    /// entry kills it: see `Pooled`.
    fn evict(&self, conn: &SshConn, link: &Link) {
        let key = conn.key();
        let evicted = {
            let mut pool = self.pool.lock_unpoisoned();
            match pool.get(&key) {
                Some(pooled) if Arc::ptr_eq(&pooled.handle, &link.handle) => pool.remove(&key),
                _ => None,
            }
        };
        if evicted.is_some() {
            tracing::warn!(host = %conn.host, key = %key, "ssh: evicted a pooled connection that stalled");
            drop(evicted);
            self.emit_state(&key, false);
        }
    }

    /// Open a `direct-tcpip` channel on the pooled connection: the host's
    /// sshd connects to `host:port` on its side and the channel carries the
    /// bytes, as `ssh -L` does — but on the session the workspace already
    /// has, not a new ssh process (ports.rs, the Ports panel's forwards).
    /// `origin` is the local peer, reported to the host as the originator.
    /// With the connection's kill signal, which the forward's pump selects
    /// on so a dropped connection ends the socket it carries.
    pub async fn direct_tcpip(
        &self,
        conn: &SshConn,
        host: &str,
        port: u16,
        origin: std::net::SocketAddr,
    ) -> Result<(Channel<client::Msg>, Kill), String> {
        let link = self.connection(conn).await?;
        let channel = link
            .handle
            .channel_open_direct_tcpip(host, port as u32, origin.ip().to_string(), origin.port() as u32)
            .await
            .map_err(|e| e.to_string())?;
        Ok((channel, link.kill))
    }

    // Ask the remote to forward a port back to us, which our handler bridges to
    // the local IdeServer, so a remote `claude` gets mcp__ide__* tools. Returns
    // the remote port to export as CLAUDE_CODE_SSE_PORT. Best-effort: None means
    // spawn without IDE integration rather than fail.
    #[allow(dead_code)] // the remote-spawn path that exports the port is being rebuilt
    pub fn ide_forward(&self, conn: &SshConn) -> Option<u32> {
        if self.ide_port.load(Ordering::SeqCst) == 0 {
            return None;
        }
        block_on(async {
            let handle = self.connection(conn).await.ok()?.handle;
            handle.tcpip_forward("127.0.0.1", 0).await.ok()
        })
    }

    /// Upload one local file to the absolute path `remote` over SFTP, for the
    /// conch-server install. This waits for the server to accept the
    /// subsystem request, so a host without an sftp subsystem
    /// fails at once with a message naming sftp (the install then falls back
    /// to `upload_scp`) instead of stalling in the SFTP handshake.
    pub fn upload_sftp(&self, conn: &SshConn, local: &std::path::Path, remote: &str) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;
        let data = std::fs::read(local).map_err(|e| format!("sftp: reading {}: {e}", local.display()))?;
        block_on(async {
            let handle = self.connection(conn).await?.handle;
            let mut channel = Closing::new(handle.channel_open_session().await.map_err(|e| format!("sftp: {e}"))?);
            channel.request_subsystem(true, "sftp").await.map_err(|e| format!("sftp: {e}"))?;
            loop {
                match tokio::time::timeout(UPLOAD_REPLY_TIMEOUT, channel.wait()).await {
                    Ok(Some(ChannelMsg::Success)) => break,
                    Ok(Some(ChannelMsg::Failure)) => return Err("sftp: the host refused the sftp subsystem".to_string()),
                    Ok(Some(ChannelMsg::Eof | ChannelMsg::Close)) | Ok(None) => {
                        return Err("sftp: the host closed the channel".to_string())
                    }
                    Ok(Some(_)) => {}
                    Err(_) => return Err("sftp: no answer to the subsystem request".to_string()),
                }
            }
            let sftp = tokio::time::timeout(UPLOAD_REPLY_TIMEOUT, russh_sftp::client::SftpSession::new(channel.keep().into_stream()))
                .await
                .map_err(|_| "sftp: no answer to the SFTP handshake".to_string())?
                .map_err(|e| format!("sftp: {e}"))?;
            let mut file = sftp.create(remote).await.map_err(|e| format!("sftp: {e}"))?;
            file.write_all(&data).await.map_err(|e| format!("sftp: {e}"))?;
            file.shutdown().await.map_err(|e| format!("sftp: {e}"))?;
            Ok(())
        })
    }

    /// Upload one local file to the absolute path `remote` with the classic
    /// SCP protocol (`scp -t` over an exec channel), the fallback when a host
    /// has no sftp subsystem, as Zed's upload falls back.
    pub fn upload_scp(&self, conn: &SshConn, local: &std::path::Path, remote: &str) -> Result<(), String> {
        let data = std::fs::read(local).map_err(|e| format!("scp: reading {}: {e}", local.display()))?;
        let (_, name) = split_posix(remote);
        block_on(async {
            let handle = self.connection(conn).await?.handle;
            let mut channel = Closing::new(handle.channel_open_session().await.map_err(|e| format!("scp: {e}"))?);
            channel.exec(true, format!("scp -t {}", shell_quote(remote))).await.map_err(|e| format!("scp: {e}"))?;
            let mut replies = ScpReplies::default();
            replies.next(&mut channel).await?;
            let header = format!("C0644 {} {name}\n", data.len());
            channel.data(header.as_bytes()).await.map_err(|e| format!("scp: {e}"))?;
            replies.next(&mut channel).await?;
            channel.data(&data[..]).await.map_err(|e| format!("scp: {e}"))?;
            channel.data(&[0u8][..]).await.map_err(|e| format!("scp: {e}"))?;
            replies.next(&mut channel).await?;
            let _ = channel.eof().await;
            Ok(())
        })
    }

    // Ask the server to forward `remote_port` back to us (Phase 3 IDE socket).
    // Phase 1 only establishes the forward request; wiring accepted channels to
    // a local port belongs to the phase that needs it (it requires handling
    // `server_channel_open_forwarded_tcpip` in the Handler).
    #[allow(dead_code)] // wired in a later phase
    pub fn remote_forward(
        &self,
        conn: &SshConn,
        remote_port: u32,
        _local_port: u16,
    ) -> Result<(), String> {
        block_on(async {
            let handle = self.connection(conn).await?.handle;
            handle
                .tcpip_forward("", remote_port)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
    }

    // --- Internals ---

    // Get (or lazily establish) the pooled connection for `conn`. Flattens a
    // failed dial's diagnosis to its message for the ordinary command path,
    // which only needs to know that it failed.
    async fn connection(&self, conn: &SshConn) -> Result<Link, String> {
        self.link(conn, || {}).await.map_err(|f| f.message)
    }

    // The pooled connection for `conn`, dialed (strict host keys) if there
    // is none. `authenticating` runs once the transport is up and auth is
    // about to start, or at once when a live connection is reused.
    async fn link(&self, conn: &SshConn, authenticating: impl FnOnce()) -> Result<Link, DialFailure> {
        let key = conn.key();
        if crate::remote::this_mac::is(conn) {
            return Err(DialFailure { message: crate::remote::this_mac::NOT_SSH.into(), diagnosis: Diagnosis::not_ssh() });
        }
        // Reuse a live handle if we have one; drop the lock before any await.
        if let Some(link) = self.pooled(&key) {
            authenticating();
            return Ok(link);
        }
        // Only one connect per host at a time. Everyone else queues here and
        // then finds the finished handle in the pool on the re-check below —
        // or, when the dial they waited on failed, that failure.
        let gate = self.gate(&key);
        let queued = Instant::now();
        let _held = gate.lock.lock().await;
        if let Some(link) = self.pooled(&key) {
            authenticating();
            return Ok(link);
        }
        if let Some(failed) = gate.shared_failure(queued) {
            return Err(failed);
        }
        let r = resolve(conn);
        let dialing = Instant::now();
        match self.dial(&r, HostKeyPolicy::Strict, authenticating).await {
            Ok((handle, _)) => {
                tracing::info!(host = %conn.host, key = %key, ms = dialing.elapsed().as_millis() as u64, "ssh: dialed a pooled connection");
                gate.record(None);
                Ok(self.insert(&key, handle))
            }
            Err(diagnosis) => {
                let failed = DialFailure { message: diagnosis.message(&r), diagnosis };
                tracing::warn!(host = %conn.host, key = %key, error = %failed.message, "ssh: dial failed");
                gate.record(Some(&failed));
                Err(failed)
            }
        }
    }

    // Pool a freshly dialed handle and announce it. Called with the host's
    // gate held, so nothing live is replaced (a dead entry it replaces is
    // killed on the way out, see `Pooled`).
    fn insert(&self, key: &str, handle: Handle<Client>) -> Link {
        let pooled = Pooled::new(handle);
        let link = pooled.link();
        self.watch_link(key, &pooled);
        let replaced = self.pool.lock_unpoisoned().insert(key.to_string(), pooled);
        drop(replaced);
        self.emit_state(key, true);
        link
    }

    // The pooled connection's watchdog: a ping every PING_INTERVAL, and a
    // kill when one goes unanswered for PING_TIMEOUT.
    //
    // russh's own keepalive can starve. Its session loop flushes the socket
    // outside its `select!`, so while a write is blocked — a half-open link
    // with a full send buffer behind a big paste, a save, a port forward —
    // neither the keepalive timer nor the reader runs, `is_closed()` stays
    // false, and the write can sit for the OS retransmit timeout (~15 min on
    // Linux; TCP_USER_TIMEOUT in `dial_tcp` caps that there, and nothing
    // does on macOS). A ping is a message to that same loop, so a loop stuck
    // in a flush never answers it: this notices from outside. Firing the
    // kill ends every reader with `lost` (the reconnect cards come up), and
    // the next caller finds the entry dead (`Pooled::is_dead`), evicts it
    // and dials afresh. The PTY readers' own `pooled()` call does that at
    // once in the app, which also announces the drop.
    //
    // It holds the handle weakly (the pool owns the connection, not this),
    // and ends with the kill, however that fires.
    fn watch_link(&self, key: &str, pooled: &Pooled) {
        let (interval, timeout) = self.ping_timing();
        let handle = Arc::downgrade(&pooled.handle);
        let kill = pooled.kill.clone();
        let killed = Kill(kill.subscribe()).fired();
        let app = self.app.lock_unpoisoned().clone();
        let key = key.to_string();
        spawn_detached(async move {
            tokio::pin!(killed);
            loop {
                tokio::select! {
                    () = &mut killed => return,
                    () = tokio::time::sleep(interval) => {}
                }
                let Some(h) = handle.upgrade() else { return };
                if h.is_closed() {
                    return; // the session ended on its own; `pooled()` notices
                }
                let answered = tokio::select! {
                    r = tokio::time::timeout(timeout, h.send_ping()) => matches!(r, Ok(Ok(()))),
                    () = &mut killed => return,
                };
                drop(h);
                if !answered {
                    kill.send_replace(true);
                    if let Some(app) = app {
                        use tauri::Manager;
                        let _ = app.state::<SshManager>().pooled(&key);
                    }
                    return;
                }
            }
        });
    }

    fn ping_timing(&self) -> (Duration, Duration) {
        #[cfg(test)]
        if let Some(timing) = *self.ping_timing.lock_unpoisoned() {
            return timing;
        }
        (PING_INTERVAL, PING_TIMEOUT)
    }

    // The per-host connect gate: whoever holds it is the only one dialing
    // that host.
    fn gate(&self, key: &str) -> Arc<Gate> {
        let mut gates = self.gates.lock_unpoisoned();
        gates.entry(key.to_string()).or_default().clone()
    }

    // A pooled connection for this key, if it's still open. A dead one is
    // evicted here rather than merely skipped, so the next caller doesn't
    // re-test the same corpse — and so the drop that kills it (its readers
    // end, a disconnect goes out) happens once, at the moment we notice, with
    // the disconnect announced.
    fn pooled(&self, key: &str) -> Option<Link> {
        let (found, dead) = {
            let mut pool = self.pool.lock_unpoisoned();
            match pool.get(key) {
                None => (None, None),
                Some(p) if p.is_dead() => (None, pool.remove(key)),
                Some(p) => (Some(p.link()), None),
            }
        };
        if dead.is_some() {
            drop(dead);
            self.emit_state(key, false);
        }
        found
    }

    /// Connect to `conn` the way the conch-server install does: a strict
    /// host-key check, `authenticating` called once the transport is up and
    /// authentication starts (the connect dialog's "Connecting" →
    /// "Authenticating"), and the structured diagnosis on failure, so the
    /// caller can tell a host-key refusal from an auth one. A live pooled
    /// connection is reused (and `authenticating` still called, so the
    /// statuses read the same); a new one joins the pool, where every later
    /// exec and SFTP call finds it.
    ///
    /// It queues on the same per-host gate as every other connect, so it
    /// never dials a second session alongside one already being made.
    pub fn connect_reporting(&self, conn: &SshConn, authenticating: impl FnOnce()) -> Result<(), DialFailure> {
        block_on(self.link(conn, authenticating)).map(|_| ())
    }

    // One connection attempt, reporting *why* it failed rather than just that
    // it did. This is the single place the connect modal's decision tree comes
    // from: every arm below is a state the UI renders with one named cause and
    // one fix button. On success, also reports which credential worked.
    //
    // The whole attempt — connect, handshake, and auth — runs under one
    // CONNECT_TIMEOUT, so no stalled host, server, or ssh-agent can park the
    // caller past it.
    //
    // `authenticating` runs once the transport is up and the host key has
    // been accepted, just before the first credential is offered.
    async fn dial(
        &self,
        r: &Resolved,
        policy: HostKeyPolicy,
        authenticating: impl FnOnce(),
    ) -> Result<(Handle<Client>, String), Diagnosis> {
        match tokio::time::timeout(CONNECT_TIMEOUT, self.dial_inner(r, policy, authenticating)).await {
            Ok(res) => res,
            Err(_) => Err(Diagnosis::Tcp {
                detail: format!(
                    "no response after {}s (connect or authentication stalled)",
                    CONNECT_TIMEOUT.as_secs()
                ),
            }),
        }
    }

    async fn dial_inner(
        &self,
        r: &Resolved,
        policy: HostKeyPolicy,
        authenticating: impl FnOnce(),
    ) -> Result<(Handle<Client>, String), Diagnosis> {
        let config = pooled_config();
        let issue = Arc::new(Mutex::new(None));
        let client = Client {
            host: r.hostname.clone(),
            port: r.port,
            ide_port: self.ide_port.load(Ordering::SeqCst),
            policy,
            issue: issue.clone(),
        };
        let socket = match dial_tcp(&r.hostname, r.port, config.nodelay).await {
            Ok(socket) => socket,
            Err(e) => return Err(Diagnosis::Tcp { detail: e.to_string() }),
        };
        let mut handle = match client::connect_stream(config, socket, client).await {
            Ok(h) => h,
            Err(e) => {
                // A refused host key surfaces here as a generic protocol error;
                // the handler stashed the real reason on its way past.
                let issue = issue.lock_unpoisoned().clone();
                return Err(match issue {
                    Some(HostKeyIssue::Unknown { fingerprint }) => {
                        Diagnosis::HostKeyUnknown { fingerprint }
                    }
                    Some(HostKeyIssue::Changed { fingerprint }) => {
                        Diagnosis::HostKeyChanged { fingerprint }
                    }
                    None => Diagnosis::Tcp { detail: e.to_string() },
                });
            }
        };

        authenticating();

        // Auth order: ssh-agent first — it holds already-unlocked keys, which is
        // what makes a passphrase-protected key work without us ever seeing the
        // passphrase — then each candidate identity file.
        // `offers_password` accumulates whether the server would accept a
        // password, which decides if the modal can offer the one-time
        // password field for installing our public key.
        let mut offers_password = false;
        // No ssh-agent on a phone: the device key below is the identity.
        #[cfg(desktop)]
        if try_agent(&mut handle, &r.user, &mut offers_password).await {
            return Ok((handle, "ssh-agent".into()));
        }

        // Remember the first locked key but keep going — a later identity may
        // authenticate on its own, and only a total failure is worth reporting.
        let mut encrypted: Option<String> = None;
        let mut rejected: Vec<String> = Vec::new();
        for id in &r.identities {
            let shown = tildify(id);
            match try_key(&mut handle, &r.user, id, &mut offers_password).await {
                AuthOutcome::Ok => return Ok((handle, shown)),
                AuthOutcome::Rejected => rejected.push(shown),
                AuthOutcome::Unavailable => {}
                AuthOutcome::Encrypted => {
                    if encrypted.is_none() {
                        encrypted = Some(shown);
                    }
                }
            }
        }

        // Precedence is deliberate: a locked key is the likeliest cause and has
        // the cheapest fix, so it outranks a server rejection.
        if let Some(path) = encrypted {
            return Err(Diagnosis::KeyEncrypted { path });
        }
        if rejected.is_empty() {
            return Err(Diagnosis::NoIdentities);
        }
        Err(Diagnosis::AuthRejected { tried: rejected, offers_password })
    }

    // Preflight for the connect modal: always a fresh dial, reporting the
    // resolved parameters alongside the diagnosis, so the user can see *how*
    // we interpreted their input (which user, which key, whether
    // ~/.ssh/config had a say) before and after any fix.
    //
    // It dials under the host's gate like every other connect. A successful
    // probe seeds an empty pool, so the anchor the modal is about to create
    // opens instantly; it never replaces a live pooled connection, which
    // would split the host's channels across two sessions (and leave the old
    // one running on the channels that still hold it). Then the probe's own
    // connection is simply disconnected.
    pub fn probe(&self, conn: &SshConn, trust_host_key: bool) -> ProbeResult {
        let r = resolve(conn);
        let policy = if trust_host_key {
            HostKeyPolicy::TrustNew
        } else {
            HostKeyPolicy::Strict
        };
        let diagnosis = block_on(async {
            if crate::remote::this_mac::is(conn) {
                return Diagnosis::not_ssh();
            }
            let key = conn.key();
            // The probe always dials: it is the modal's re-check after a fix,
            // so a shared failure (SHARED_FAILURE) would only be stale here.
            let gate = self.gate(&key);
            let _held = gate.lock.lock().await;
            match self.dial(&r, policy, || {}).await {
                Ok((handle, method)) => {
                    gate.record(None);
                    if self.pooled(&key).is_none() {
                        self.insert(&key, handle);
                    } else {
                        let bye = handle.disconnect(Disconnect::ByApplication, "", "en");
                        let _ = tokio::time::timeout(CLOSE_WAIT, bye).await;
                    }
                    Diagnosis::Ok { method }
                }
                Err(d) => d,
            }
        });
        ProbeResult {
            user: r.user.clone(),
            hostname: r.hostname.clone(),
            port: r.port,
            identities: r.identities.iter().map(|p| tildify(p)).collect(),
            from_config: r.from_config,
            diagnosis,
        }
    }

    // Install `pubkey` into the remote's ~/.ssh/authorized_keys using a
    // password supplied for this one call — the `ssh-copy-id` step, and the
    // only place a password exists anywhere in this app. It is never persisted,
    // never logged, and never reused: it lives in this frame and dies with it.
    // Idempotent, so re-running after a partial failure is safe.
    pub fn install_pubkey(&self, conn: &SshConn, password: &str, pubkey: &str) -> Result<(), String> {
        if crate::remote::this_mac::is(conn) {
            return Err(crate::remote::this_mac::NOT_SSH.into());
        }
        let r = resolve(conn);
        let pubkey = pubkey.trim().to_string();
        if pubkey.is_empty() {
            return Err("public key is empty".into());
        }
        block_on(async {
            // One CONNECT_TIMEOUT over the whole install (connect + auth + the
            // remote exec), so a server or agent that stalls after the socket
            // opens can't park the modal indefinitely.
            tokio::time::timeout(CONNECT_TIMEOUT, async {
                let config = Arc::new(client::Config::default());
                let issue = Arc::new(Mutex::new(None));
                let client = Client {
                    host: r.hostname.clone(),
                    port: r.port,
                    ide_port: 0, // no IDE bridging on this throwaway connection
                    policy: HostKeyPolicy::Strict,
                    issue: issue.clone(),
                };
                let connect = client::connect(config, (r.hostname.as_str(), r.port), client);
                let mut handle = connect
                    .await
                    .map_err(|e| match issue.lock_unpoisoned().clone() {
                        Some(_) => "host key is not trusted".to_string(),
                        None => format!("connect to {}:{} failed: {e}", r.hostname, r.port),
                    })?;

                match handle.authenticate_password(&r.user, password).await {
                    Ok(AuthResult::Success) => {}
                    Ok(AuthResult::Failure { remaining_methods, .. }) => {
                        return Err(if remaining_methods.contains(&MethodKind::Password) {
                            format!("password rejected for {}@{}", r.user, r.hostname)
                        } else {
                            "this host does not accept password authentication".to_string()
                        });
                    }
                    Err(e) => return Err(e.to_string()),
                }

                // umask 077 so a freshly created ~/.ssh and authorized_keys get the
                // permissions sshd insists on; the grep makes a re-run a no-op.
                let quoted = shell_quote(&pubkey);
                let cmd = format!(
                    "umask 077 && mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && \
                     (grep -qxF {quoted} ~/.ssh/authorized_keys || printf '%s\\n' {quoted} >> ~/.ssh/authorized_keys)"
                );
                let mut channel = handle.channel_open_session().await.map_err(|e| e.to_string())?;
                channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
                let (mut err, mut code) = (Vec::new(), 0i32);
                while let Some(msg) = channel.wait().await {
                    match msg {
                        ChannelMsg::ExtendedData { data, ext: 1 } => err.extend_from_slice(&data),
                        ChannelMsg::ExitStatus { exit_status } => code = exit_status as i32,
                        ChannelMsg::Eof | ChannelMsg::Close => break,
                        _ => {}
                    }
                }
                if code == 0 {
                    Ok(())
                } else {
                    let err = String::from_utf8_lossy(&err).trim().to_string();
                    Err(if err.is_empty() {
                        format!("installing the key failed (exit {code})")
                    } else {
                        err
                    })
                }
            })
            .await
            .map_err(|_| {
                format!(
                    "no response from {}:{} after {}s (connect or authentication stalled)",
                    r.hostname,
                    r.port,
                    CONNECT_TIMEOUT.as_secs()
                )
            })?
        })
    }
}

// --- Preflight diagnosis ---------------------------------------------------

// The outcome of one connection attempt, in exactly the shape the connect modal
// turns into a single named cause plus a single fix button. Each failure the
// auth path can produce gets its own variant, so the UI never has to guess a
// cause by pattern-matching an error string.
#[derive(serde::Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Diagnosis {
    Ok { method: String },
    Tcp { detail: String },
    HostKeyUnknown { fingerprint: String },
    HostKeyChanged { fingerprint: String },
    NoIdentities,
    KeyEncrypted { path: String },
    // `rename_all` above renames variants, not their fields, so this one is
    // spelled out — the modal reads it as `offersPassword`.
    AuthRejected {
        tried: Vec<String>,
        #[serde(rename = "offersPassword")]
        offers_password: bool,
    },
}

impl Diagnosis {
    /// This Mac's (remote::this_mac): nothing was dialed.
    fn not_ssh() -> Diagnosis {
        Diagnosis::Tcp { detail: crate::remote::this_mac::NOT_SSH.into() }
    }

    // Flatten to the one-line message the non-modal command path reports.
    fn message(&self, r: &Resolved) -> String {
        let who = format!("{}@{}", r.user, r.hostname);
        match self {
            Diagnosis::Ok { .. } => String::new(),
            Diagnosis::Tcp { detail } => {
                format!("ssh connect to {}:{} failed: {detail}", r.hostname, r.port)
            }
            Diagnosis::HostKeyUnknown { .. } => {
                format!("host key for {} is not trusted yet", r.hostname)
            }
            Diagnosis::HostKeyChanged { .. } => {
                format!("host key for {} has CHANGED — refusing to connect", r.hostname)
            }
            Diagnosis::NoIdentities => format!("no usable ssh key for {who}"),
            Diagnosis::KeyEncrypted { path } => {
                format!("ssh key {path} is locked — add it to ssh-agent first")
            }
            Diagnosis::AuthRejected { .. } => format!("ssh key was rejected by {who}"),
        }
    }
}

/// A failed `connect_reporting`: the diagnosis to branch on, and the
/// one-line message the command path would have reported.
#[derive(Clone)]
pub struct DialFailure {
    pub diagnosis: Diagnosis,
    pub message: String,
}

// The resolved connection parameters plus the diagnosis, so the modal can show
// how the input was interpreted next to what went wrong.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    user: String,
    hostname: String,
    port: u16,
    identities: Vec<String>,
    from_config: bool,
    diagnosis: Diagnosis,
}

// What one identity-file attempt produced. `Unavailable` means we never got to
// ask the server (missing or unreadable file); `Encrypted` is a key we can't
// read without a passphrase — the case that used to fail silently.
enum AuthOutcome {
    Ok,
    Unavailable,
    Rejected,
    Encrypted,
}

// Note a server "no" so we learn whether password auth is on the table, which
// decides whether the modal can offer to install our key over a password.
fn note_failure(result: &AuthResult, offers_password: &mut bool) {
    if let AuthResult::Failure { remaining_methods, .. } = result {
        if remaining_methods.contains(&MethodKind::Password) {
            *offers_password = true;
        }
    }
}

// Authenticate with every identity the running ssh-agent holds. Unlike the
// key-file path there's no diagnosis to make here — a missing agent, an empty
// one, and a rejected agent key all mean the same thing to the caller (fall
// through to the identity files), and none is independently actionable.
#[cfg(desktop)]
async fn try_agent(handle: &mut Handle<Client>, user: &str, offers_password: &mut bool) -> bool {
    let Ok(mut agent) = AgentClient::connect_env().await else {
        return false;
    };
    let Ok(idents) = agent.request_identities().await else {
        return false;
    };
    for id in idents {
        let pk = id.public_key().into_owned();
        match handle
            .authenticate_publickey_with(user, pk, None, &mut agent)
            .await
        {
            Ok(AuthResult::Success) => return true,
            Ok(r) => note_failure(&r, offers_password),
            Err(_) => {}
        }
    }
    false
}

// Authenticate with a private key file. A passphrase-protected key reports
// `Encrypted` rather than failing silently: we deliberately don't prompt for
// the passphrase here, because routing it through ssh-agent (see the
// `ssh_agent_add` command) unlocks it once for every future connection instead.
async fn try_key(
    handle: &mut Handle<Client>,
    user: &str,
    path: &PathBuf,
    offers_password: &mut bool,
) -> AuthOutcome {
    let key = match load_secret_key(path, None) {
        Ok(k) => k,
        Err(russh::keys::Error::KeyIsEncrypted) => return AuthOutcome::Encrypted,
        Err(_) => return AuthOutcome::Unavailable, // missing, or unreadable
    };
    // For RSA, pick the strongest hash the server advertised (SHA-2), else the
    // key defaults to legacy SHA-1 which many servers now reject.
    let hash: Option<HashAlg> = if key.algorithm().is_rsa() {
        handle.best_supported_rsa_hash().await.ok().flatten().flatten()
    } else {
        None
    };
    let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
    match handle.authenticate_publickey(user, key).await {
        Ok(AuthResult::Success) => AuthOutcome::Ok,
        Ok(r) => {
            note_failure(&r, offers_password);
            AuthOutcome::Rejected
        }
        Err(_) => AuthOutcome::Unavailable,
    }
}

// Display form for a key path — the modal shows "~/.ssh/id_ed25519", not the
// absolute path, matching how the rest of the UI renders home-rooted paths.
fn tildify(path: &std::path::Path) -> String {
    let p = path.display().to_string();
    let home = std::env::var("HOME").unwrap_or_default();
    match (home.is_empty(), p.strip_prefix(&home)) {
        (false, Some(rest)) => format!("~{rest}"),
        _ => p,
    }
}

/// The name the connection actually dials: ~/.ssh/config's HostName for an
/// alias, else the anchor's host as typed.
pub(crate) fn dial_hostname(conn: &SshConn) -> String {
    resolve(conn).hostname
}

// Merge the anchor's SshConn with any matching ~/.ssh/config Host block and
// fill in defaults (current user, port 22, default key paths).
fn resolve(conn: &SshConn) -> Resolved {
    let cfg = parse_ssh_config(&conn.host);
    let store = HostStore::current();
    let hostname = cfg.hostname.clone().unwrap_or_else(|| conn.host.clone());
    let user = conn
        .user
        .clone()
        .or(cfg.user.clone())
        .or_else(|| std::env::var("USER").ok())
        .unwrap_or_else(|| "root".into());
    let port = conn.port.or(cfg.port).unwrap_or(22);

    // IdentityFile from config first, else the usual default keys.
    let mut identities: Vec<PathBuf> = cfg.identities.clone();
    if identities.is_empty() {
        for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = store.dir().join(name);
            if p.exists() {
                identities.push(p);
            }
        }
    }
    let from_config =
        cfg.hostname.is_some() || cfg.user.is_some() || cfg.port.is_some() || !cfg.identities.is_empty();
    Resolved { hostname, user, port, identities, from_config }
}

#[derive(Default)]
struct HostConfig {
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identities: Vec<PathBuf>,
}

// Minimal ~/.ssh/config parser: walk Host blocks, honor the first one whose
// pattern list matches `alias` (supporting a leading/trailing `*` glob), and
// collect HostName/User/Port/IdentityFile. Deliberately small — full OpenSSH
// config semantics (Match, includes, per-key precedence) are out of scope here.
fn parse_ssh_config(alias: &str) -> HostConfig {
    let mut out = HostConfig::default();
    let home = std::env::var("HOME").unwrap_or_default();
    let path = HostStore::current().config();
    let Ok(text) = std::fs::read_to_string(&path) else {
        return out;
    };
    let mut in_match = false;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, val) = match line.split_once(char::is_whitespace) {
            Some((k, v)) => (k.to_ascii_lowercase(), v.trim()),
            None => continue,
        };
        if key == "host" {
            in_match = val.split_whitespace().any(|pat| host_matches(pat, alias));
            continue;
        }
        if !in_match {
            continue;
        }
        match key.as_str() {
            "hostname" => out.hostname = Some(val.to_string()),
            "user" => out.user = Some(val.to_string()),
            "port" => out.port = val.parse().ok(),
            "identityfile" => out.identities.push(PathBuf::from(expand_tilde(val, &home))),
            _ => {}
        }
    }
    out
}

// Simple glob match for a single Host pattern: exact, or `*` wildcards.
fn host_matches(pattern: &str, alias: &str) -> bool {
    if pattern == "*" || pattern == alias {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix('*') {
        return alias.ends_with(suffix);
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return alias.starts_with(prefix);
    }
    false
}

// Split a POSIX remote path into (parent dir, basename): the file name an
// SCP upload names.
fn split_posix(path: &str) -> (&str, &str) {
    match path.trim_end_matches('/').rsplit_once('/') {
        Some(("", name)) => ("/", name),
        Some((dir, name)) => (dir, name),
        None => ("", path),
    }
}

// Single-quote a string for a POSIX shell so arbitrary paths/queries can't break
// out of the command (closes the quote, escapes the literal ', reopens).
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// The same quoting for modules that build their own remote commands (the
// conch-server install's host scripts). Re-exported rather than making
// `shell_quote` public so every call site still reads as ssh's rule.
pub(crate) fn quote_arg(s: &str) -> String {
    shell_quote(s)
}

// --- Connect-modal commands ------------------------------------------------
//
// The modal drives a fixed loop: probe → one named cause → one fix → re-probe.
// Each command below is one of those fixes. They're deliberately thin wrappers
// over the same tools `ssh` itself uses, so their effects are inspectable
// outside the app (~/.ssh/known_hosts, ssh-agent, ~/.ssh/authorized_keys).

// Preflight one connection without creating an anchor. `trustHostKey` is the
// modal's "Trust" click: it re-runs the same probe with permission to record an
// *unknown* host key. It cannot whitewash a *changed* one.
#[tauri::command(async)]
pub fn ssh_probe(
    ssh_mgr: tauri::State<'_, SshManager>,
    conn: SshConn,
    trust_host_key: bool,
) -> ProbeResult {
    ssh_mgr.probe(&conn, trust_host_key)
}

// Drop the pooled connection for one workspace, so the next command dials
// fresh. What "Reconnect workspace" calls before it restarts the panes.
// Not `(async)`: it takes two uncontended locks and never touches the socket,
// so it can't stall the main thread — and it must stay callable while an async
// command is parked on the dead connection it's meant to clear.
#[tauri::command]
pub fn ssh_disconnect(ssh_mgr: tauri::State<'_, SshManager>, conn: SshConn) {
    ssh_mgr.disconnect(&conn);
}

// Resolve the remote workspace path the user typed (`~`, `~/src/foo`, or a
// relative path) into an absolute one, before it's stored on the anchor. The
// host's conch-server answers it (the `fs` capability's realpath): the
// webview's invoke handler and dispatch send it to the workspace's session,
// so this body runs only for a call that bypassed them.
#[tauri::command(async)]
pub fn ssh_realpath(conn: SshConn, path: String) -> Result<String, String> {
    let _ = path;
    Err(crate::remote::unrouted(&conn))
}

// Load a passphrase-protected key into ssh-agent, persisting it to the macOS
// Keychain so this is a once-ever step rather than once-per-boot. The
// passphrase reaches `ssh-add` through a short-lived askpass helper in a 0700
// temp dir and is never written to disk in any form.
#[tauri::command(async)]
#[cfg(desktop)]
pub fn ssh_agent_add(path: String, passphrase: String) -> Result<(), String> {
    let path = expand_tilde(&path, &std::env::var("HOME").unwrap_or_default());

    // Check the passphrase ourselves first: ssh-add would otherwise re-prompt
    // (three times, via the helper) and report a far vaguer failure.
    match load_secret_key(&path, Some(&passphrase)) {
        Ok(_) => {}
        Err(russh::keys::Error::KeyIsEncrypted) => return Err("wrong passphrase".into()),
        Err(e) => return Err(e.to_string()),
    }

    // SSH_ASKPASS_REQUIRE=force makes ssh-add use the helper even though we have
    // no tty (OpenSSH 8.4+; macOS ships far newer). The helper just echoes the
    // passphrase from its inherited environment.
    let dir = std::env::temp_dir().join(format!("termhut-askpass-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    set_mode(&dir, 0o700)?;
    let helper = dir.join("askpass");
    std::fs::write(&helper, "#!/bin/sh\nprintf '%s' \"$TERMHUT_PASSPHRASE\"\n")
        .map_err(|e| e.to_string())?;
    set_mode(&helper, 0o700)?;

    // Apple's ssh-add also stores the passphrase in the login Keychain;
    // upstream OpenSSH (Linux) rejects that flag outright, and lives wherever
    // PATH says.
    #[cfg(target_os = "macos")]
    let mut ssh_add = {
        let mut c = std::process::Command::new("/usr/bin/ssh-add");
        c.arg("--apple-use-keychain");
        c
    };
    #[cfg(not(target_os = "macos"))]
    let mut ssh_add = std::process::Command::new("ssh-add");
    let out = ssh_add
        .arg(&path)
        .env("SSH_ASKPASS", &helper)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("TERMHUT_PASSPHRASE", &passphrase)
        .env("DISPLAY", ":0") // some builds still gate askpass on this being set
        .output();
    let _ = std::fs::remove_dir_all(&dir);

    let out = out.map_err(|e| format!("running ssh-add failed: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() { "ssh-add failed".into() } else { err })
}

// Create the ed25519 key we'll offer to install, for the case where the machine
// has no usable key at all. Generated without a passphrase: it's mode 0600 in
// ~/.ssh, and a passphrase we'd have to pass on ssh-keygen's argv would be
// visible to `ps`. A user who wants one can generate it themselves and use the
// unlock path above instead.
#[tauri::command(async)]
#[cfg(desktop)]
pub fn ssh_keygen() -> Result<String, String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME".to_string())?;
    let dir = PathBuf::from(&home).join(".ssh");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    set_mode(&dir, 0o700)?;
    let key = dir.join("id_ed25519");
    if key.exists() {
        return Err("~/.ssh/id_ed25519 already exists".into());
    }
    let comment = format!(
        "{}@{}",
        std::env::var("USER").unwrap_or_else(|_| "user".into()),
        hostname()
    );
    let out = std::process::Command::new("/usr/bin/ssh-keygen")
        .args(["-t", "ed25519", "-N", "", "-C", &comment, "-f"])
        .arg(&key)
        .output()
        .map_err(|e| format!("running ssh-keygen failed: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { "ssh-keygen failed".into() } else { err });
    }
    Ok(tildify(&key))
}

// Read the public half of an identity, for installing on the remote or for the
// user to copy and paste by hand. Falls back to deriving it from the private
// key when no .pub sits alongside.
#[tauri::command(async)]
#[cfg(desktop)]
pub fn ssh_pubkey(path: String) -> Result<String, String> {
    let path = expand_tilde(&path, &std::env::var("HOME").unwrap_or_default());
    if let Ok(text) = std::fs::read_to_string(format!("{path}.pub")) {
        return Ok(text.trim().to_string());
    }
    let out = std::process::Command::new("/usr/bin/ssh-keygen")
        .args(["-y", "-f", &path])
        .output()
        .map_err(|e| format!("running ssh-keygen failed: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err("could not read the public key (is the key locked?)".into())
    }
}

// The one-time-password step: authenticate with a password purely to append our
// public key to the remote's authorized_keys, after which the connection is
// key-only forever. The password is a parameter of this one call and is not
// stored anywhere, by us or by Tauri.
#[tauri::command(async)]
pub fn ssh_install_key(
    ssh_mgr: tauri::State<'_, SshManager>,
    conn: SshConn,
    password: String,
    pubkey: String,
) -> Result<(), String> {
    ssh_mgr.install_pubkey(&conn, &password, &pubkey)
}

// Drop a host's known_hosts entry. Only reachable from the changed-host-key
// state, behind an explicit confirmation — this is the step that discards the
// evidence of a possible man-in-the-middle, so it is never automatic.
#[tauri::command(async)]
#[cfg(desktop)]
pub fn ssh_forget_host_key(hostname: String, port: u16) -> Result<(), String> {
    let target = if port == 22 {
        hostname
    } else {
        format!("[{hostname}]:{port}")
    };
    let out = std::process::Command::new("/usr/bin/ssh-keygen")
        .args(["-R", &target])
        .output()
        .map_err(|e| format!("running ssh-keygen failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

// Host aliases from ~/.ssh/config, for the host field's autocomplete. Literal
// names only — a pattern like `*.internal` isn't a host you can connect to.
#[tauri::command(async)]
pub fn ssh_config_hosts() -> Vec<String> {
    let path = HostStore::current().config();
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, val)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        if !key.eq_ignore_ascii_case("host") {
            continue;
        }
        for pat in val.split_whitespace() {
            if !pat.contains(['*', '?', '!']) && !out.iter().any(|h| h == pat) {
                out.push(pat.to_string());
            }
        }
    }
    out
}

// --- The same commands on a phone ---------------------------------------------
//
// Same names and payloads as above, so the connect flow in ui/ is unchanged.
// There is no ssh-keygen, ssh-add or ssh-agent to run, and no ~/.ssh: the
// device key and known_hosts live in the app's HostStore. (A Secure Enclave
// key behind the same calls is Phase 1, docs/mobile.md.)

#[cfg(mobile)]
#[tauri::command(async)]
pub fn ssh_agent_add(path: String, passphrase: String) -> Result<(), String> {
    let _ = (path, passphrase);
    Err("There's no ssh-agent on this device. Use the device key (ssh_keygen), installed with the server's password once.".into())
}

/// The device key: an ed25519 key made in-process on first call and kept in
/// the app's HostStore (0600, no passphrase: the app sandbox is its lock).
/// Idempotent on a phone, unlike the desktop's: there is exactly one device
/// key, so a second call returns the same path rather than an error. The
/// path comes back `~`-relative like the desktop's, and is what
/// `ssh_pubkey` takes.
#[cfg(mobile)]
#[tauri::command(async)]
pub fn ssh_keygen() -> Result<String, String> {
    use russh::keys::ssh_key::{private::Ed25519Keypair, private::KeypairData, LineEnding, PrivateKey};
    use std::io::Read;
    // One keygen at a time: two concurrent first calls must not each mint a
    // key and leave one's private half beside the other's public half.
    static KEYGEN: Mutex<()> = Mutex::new(());
    let _guard = KEYGEN.lock().unwrap_or_else(|e| e.into_inner());
    let store = HostStore::current();
    let key_path = store.device_key();
    if !key_path.exists() {
        std::fs::create_dir_all(store.dir()).map_err(|e| e.to_string())?;
        let mut seed = [0u8; 32];
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut seed))
            .map_err(|e| format!("no randomness for a key: {e}"))?;
        let keypair = Ed25519Keypair::from_seed(&seed);
        seed.iter_mut().for_each(|b| *b = 0);
        let key = PrivateKey::new(KeypairData::Ed25519(keypair), device_comment()).map_err(|e| e.to_string())?;
        let private = key.to_openssh(LineEnding::LF).map_err(|e| e.to_string())?;
        // 0600 from its first byte, renamed into place whole: a torn write
        // never leaves a key file without its mode, or half a key.
        let tmp = key_path.with_extension("tmp");
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|e| e.to_string())?;
            f.write_all(private.as_bytes()).map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp, &key_path).map_err(|e| e.to_string())?;
    }
    // The .pub always comes from the private key on disk, so it can't name a
    // different key (and a crash between the two writes heals on the next call).
    let public = load_secret_key(&key_path, None)
        .map_err(|e| format!("device key unreadable: {e}"))?
        .public_key()
        .to_openssh()
        .map_err(|e| e.to_string())?;
    let pub_path = key_path.with_extension("pub");
    let line = format!("{public}\n");
    if std::fs::read_to_string(&pub_path).ok().as_deref() != Some(line.as_str()) {
        std::fs::write(&pub_path, line).map_err(|e| e.to_string())?;
    }
    Ok(tildify(&key_path))
}

/// What the device key says it is in a server's authorized_keys.
#[cfg(mobile)]
fn device_comment() -> String {
    let os = if cfg!(target_os = "ios") { "iphone" } else { "android" };
    format!("conch@{os}")
}

/// The OpenSSH public line of `path` (an empty path means the device key),
/// from its `.pub` or derived from the private half.
#[cfg(mobile)]
#[tauri::command(async)]
pub fn ssh_pubkey(path: String) -> Result<String, String> {
    let path = if path.trim().is_empty() {
        HostStore::current().device_key().display().to_string()
    } else {
        expand_tilde(&path, &std::env::var("HOME").unwrap_or_default())
    };
    if let Ok(text) = std::fs::read_to_string(format!("{path}.pub")) {
        return Ok(text.trim().to_string());
    }
    match load_secret_key(&path, None) {
        Ok(key) => key.public_key().to_openssh().map_err(|e| e.to_string()),
        Err(russh::keys::Error::KeyIsEncrypted) => Err("could not read the public key (is the key locked?)".into()),
        Err(e) => Err(format!("no key at {path}: {e}")),
    }
}

#[cfg(mobile)]
#[tauri::command(async)]
pub fn ssh_forget_host_key(hostname: String, port: u16) -> Result<(), String> {
    HostStore::current().forget(&hostname, port)
}

fn set_mode(path: &std::path::Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())
}

#[cfg(desktop)]
pub(crate) fn hostname() -> String {
    std::process::Command::new("/bin/hostname")
        .arg("-s")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "termhut".into())
}

fn expand_tilde(path: &str, home: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        format!("{home}/{rest}")
    } else if path == "~" {
        home.to_string()
    } else {
        path.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The probe's JSON keys are a cross-language contract: sshModal.js
    // dispatches on `diagnosis.kind` to pick which fix to offer, and reads the
    // camelCase fields directly. A rename here silently drops the modal into
    // its "unexpected result" branch, so pin the wire shape.
    #[test]
    fn diagnosis_wire_shape() {
        let probe = ProbeResult {
            user: "hutson".into(),
            hostname: "box".into(),
            port: 22,
            identities: vec!["~/.ssh/id_ed25519".into()],
            from_config: true,
            diagnosis: Diagnosis::AuthRejected {
                tried: vec!["~/.ssh/id_ed25519".into()],
                offers_password: true,
            },
        };
        let v = serde_json::to_value(&probe).unwrap();
        assert_eq!(v["fromConfig"], true);
        assert_eq!(v["diagnosis"]["kind"], "authRejected");
        assert_eq!(v["diagnosis"]["offersPassword"], true);
        assert_eq!(v["diagnosis"]["tried"][0], "~/.ssh/id_ed25519");

        // Every variant sshModal.js implements a `state_*` method for.
        let kind = |d: Diagnosis| serde_json::to_value(&d).unwrap()["kind"].as_str().unwrap().to_string();
        assert_eq!(kind(Diagnosis::Ok { method: "ssh-agent".into() }), "ok");
        assert_eq!(kind(Diagnosis::Tcp { detail: String::new() }), "tcp");
        assert_eq!(kind(Diagnosis::NoIdentities), "noIdentities");
        assert_eq!(kind(Diagnosis::KeyEncrypted { path: String::new() }), "keyEncrypted");
        assert_eq!(kind(Diagnosis::HostKeyUnknown { fingerprint: String::new() }), "hostKeyUnknown");
        assert_eq!(kind(Diagnosis::HostKeyChanged { fingerprint: String::new() }), "hostKeyChanged");
    }

    // A locked key must be reported as `KeyEncrypted`, not swallowed as a
    // generic failure — that misreport is the original silent-failure bug.
    #[test]
    fn locked_key_is_distinguishable() {
        let dir = std::env::temp_dir().join("termhut-ssh-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("locked_ed25519");
        let out = std::process::Command::new("/usr/bin/ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "test-passphrase", "-C", "", "-f"])
            .arg(&path)
            .output()
            .unwrap();
        assert!(out.status.success(), "ssh-keygen: {}", String::from_utf8_lossy(&out.stderr));

        assert!(matches!(
            load_secret_key(&path, None),
            Err(russh::keys::Error::KeyIsEncrypted)
        ));
        assert!(load_secret_key(&path, Some("test-passphrase")).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod connect_timeout_tests {
    use super::*;
    use std::time::Duration;

    // A listener that accepts TCP but never sends the SSH version banner is
    // the worst-case dial: `client::connect` completes the socket connect and
    // then waits on a read with no timeout of its own. The dial must give up
    // within CONNECT_TIMEOUT and come back with a Tcp diagnosis — before the
    // timeout existed, this parked the caller (and whatever lock it held)
    // indefinitely. Loopback-only; no external network involved.
    #[test]
    fn a_silent_host_fails_within_the_connect_timeout() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mgr = SshManager::default();
            let conn = SshConn {
                host: "127.0.0.1".into(),
                user: Some("nobody".into()),
                port: Some(port),
            };
            let _ = tx.send(mgr.probe(&conn, false));
        });
        let probe = rx
            .recv_timeout(CONNECT_TIMEOUT + Duration::from_secs(5))
            .expect("dial to a silent host hung instead of timing out");
        assert!(matches!(probe.diagnosis, Diagnosis::Tcp { .. }));
        drop(listener);
    }

    // install_pubkey opens its own throwaway connection; the whole operation
    // (connect + password auth + the remote exec) sits under one
    // CONNECT_TIMEOUT, so a host that stalls at any phase fails fast instead
    // of parking the key-install modal.
    #[test]
    fn install_pubkey_fails_within_the_timeout_on_a_silent_host() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mgr = SshManager::default();
            let conn = SshConn {
                host: "127.0.0.1".into(),
                user: Some("nobody".into()),
                port: Some(port),
            };
            let _ = tx.send(mgr.install_pubkey(&conn, "hunter2", "ssh-ed25519 AAAA test"));
        });
        let result = rx
            .recv_timeout(CONNECT_TIMEOUT + Duration::from_secs(5))
            .expect("install_pubkey hung on a silent host instead of timing out");
        assert!(result.is_err());
    }
}

#[cfg(test)]
mod block_on_tests {
    use super::block_on;

    // The ssh-backed commands are `#[tauri::command(async)]`, so their bodies
    // run on a tokio worker. `block_on` has to survive being called from there
    // — a bare `Runtime::block_on` panics with "Cannot start a runtime from
    // within a runtime". If this test ever fails, every remote command is
    // broken, not merely slow.
    #[test]
    fn works_inside_the_runtime() {
        let joined = tauri::async_runtime::block_on(async {
            tauri::async_runtime::spawn(async { block_on(async { 42 }) }).await
        });
        assert_eq!(joined.unwrap(), 42);
    }

    // The original path: a plain `#[tauri::command]` on the main thread.
    #[test]
    fn works_outside_the_runtime() {
        assert_eq!(block_on(async { 7 }), 7);
    }
}

#[cfg(test)]
mod remote_trash_guard_tests {
    use super::*;

    #[test]
    fn split_posix_splits_off_the_last_component() {
        assert_eq!(split_posix("/home/user/f.txt"), ("/home/user", "f.txt"));
        assert_eq!(split_posix("/top"), ("/", "top"));
        assert_eq!(split_posix("/home/user/dir/"), ("/home/user", "dir"));
        assert_eq!(split_posix("name"), ("", "name"));
    }
}

#[cfg(test)]
mod exec_fold_tests {
    use super::ExecFold;
    use russh::ChannelMsg;

    fn data(s: &str) -> ChannelMsg {
        ChannelMsg::Data { data: bytes::Bytes::copy_from_slice(s.as_bytes()) }
    }

    #[test]
    fn exit_status_after_eof_is_the_exit_status() {
        // sshd's usual order: data, EOF, exit-status, close. Stopping at EOF
        // reported every failing remote command as exit 0.
        let mut f = ExecFold::default();
        assert!(!f.push(data("out")));
        assert!(!f.push(ChannelMsg::Eof));
        // Both halves in: done, without waiting for Close.
        assert!(f.push(ChannelMsg::ExitStatus { exit_status: 1 }));
        assert_eq!(f.finish(), Ok(("out".into(), String::new(), 1)));
    }

    #[test]
    fn exit_status_before_eof_ends_at_eof() {
        let mut f = ExecFold::default();
        assert!(!f.push(ChannelMsg::ExitStatus { exit_status: 3 }));
        assert!(f.push(ChannelMsg::Eof));
        assert_eq!(f.finish().unwrap().2, 3);
    }

    #[test]
    fn close_without_a_status_reads_as_zero_and_stderr_is_kept_apart() {
        let mut f = ExecFold::default();
        f.push(ChannelMsg::ExtendedData { data: bytes::Bytes::from_static(b"warn"), ext: 1 });
        assert!(f.push(ChannelMsg::Close));
        assert_eq!(f.finish(), Ok((String::new(), "warn".into(), 0)));
    }

    #[test]
    fn a_channel_that_just_ends_is_a_lost_connection_not_exit_zero() {
        // Output, maybe EOF, then `wait()` returns None: no status, no close.
        let mut f = ExecFold::default();
        assert!(!f.push(data("partial")));
        assert!(!f.push(ChannelMsg::Eof));
        assert_eq!(f.finish(), Err("connection lost".to_string()));
        // A status without the close is still an answer.
        let mut f = ExecFold::default();
        assert!(!f.push(ChannelMsg::ExitStatus { exit_status: 2 }));
        assert_eq!(f.finish().unwrap().2, 2);
    }
}

/// An in-process SSH server (russh's own) for the pool's recovery tests:
/// loopback only, no sshd or docker needed, and it counts what a real sshd
/// would show with `ss`/`lsof` — live TCP connections, dials, open channels.
///
/// Its exec "commands" are scripted behaviours, not a shell:
///   `echo <text>`  prints text, then exit-status 0, EOF, close
///   `exit <n>`     exit-status n, EOF, close
///   `sleep`        accepted, never answered (a wedged tmux, a hung FS)
///   `die`          the server drops the TCP connection mid-command
///   `… proxy --identifier doctor`
///                  garbage instead of frames, channel left open
///   anything else  accepted and left running (a shell on a PTY)
///
/// The client side runs from a private HostStore (`use_app_dir`, once per
/// test process): its own key, a known_hosts line per server, and no
/// ssh-agent, so the tests never touch ~/.ssh or prompt an agent.
#[cfg(test)]
pub(crate) mod test_server {
    use super::*;
    use russh::server::{self, Auth};
    use russh::{ChannelId, ChannelOpenFailure};
    use std::collections::HashSet;
    use std::sync::atomic::AtomicUsize;

    struct Fixture {
        host_key: russh::keys::PrivateKey,
        known_hosts: PathBuf,
        learn: Mutex<()>,
    }

    fn fixture() -> &'static Fixture {
        static FIXTURE: std::sync::OnceLock<Fixture> = std::sync::OnceLock::new();
        FIXTURE.get_or_init(|| {
            let root = std::env::temp_dir().join(format!("termhut-ssh-pool-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            HostStore::use_app_dir(&root);
            let ssh_dir = root.join("ssh");
            // No agent: its keys would work just as well, but a desktop
            // agent may prompt (1Password, a confirm-each-use key).
            std::env::remove_var("SSH_AUTH_SOCK");
            let keygen = |path: &std::path::Path| {
                let out = std::process::Command::new("ssh-keygen")
                    .args(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f"])
                    .arg(path)
                    .output()
                    .expect("ssh-keygen");
                assert!(out.status.success(), "ssh-keygen: {}", String::from_utf8_lossy(&out.stderr));
            };
            keygen(&ssh_dir.join("id_ed25519"));
            keygen(&root.join("host_ed25519"));
            let host_key = load_secret_key(root.join("host_ed25519"), None).unwrap();
            Fixture { host_key, known_hosts: ssh_dir.join("known_hosts"), learn: Mutex::new(()) }
        })
    }

    /// What the server has seen, live.
    #[derive(Clone, Default)]
    pub(crate) struct Stats {
        conns: Arc<AtomicUsize>,
        dials: Arc<AtomicUsize>,
        channels: Arc<AtomicUsize>,
        refused: Arc<AtomicUsize>,
    }

    impl Stats {
        /// TCP connections open right now.
        pub(crate) fn conns(&self) -> usize {
            self.conns.load(Ordering::SeqCst)
        }
        /// TCP connections ever accepted.
        pub(crate) fn dials(&self) -> usize {
            self.dials.load(Ordering::SeqCst)
        }
        /// Session channels open right now, across connections.
        pub(crate) fn channels(&self) -> usize {
            self.channels.load(Ordering::SeqCst)
        }
        /// Channel opens refused for MaxSessions.
        pub(crate) fn refused(&self) -> usize {
            self.refused.load(Ordering::SeqCst)
        }
    }

    pub(crate) struct TestServer {
        pub(crate) port: u16,
        pub(crate) stats: Stats,
    }

    impl TestServer {
        /// Start one, allowing `max_sessions` open session channels per
        /// connection (sshd's MaxSessions).
        pub(crate) async fn start(max_sessions: usize) -> TestServer {
            let fx = fixture();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            {
                let _one = fx.learn.lock_unpoisoned();
                let key = fx.host_key.public_key();
                learn_known_hosts_path("127.0.0.1", port, key, &fx.known_hosts).unwrap();
            }
            let config = Arc::new(server::Config {
                keys: vec![fx.host_key.clone()],
                auth_rejection_time: Duration::ZERO,
                inactivity_timeout: None,
                ..Default::default()
            });
            let stats = Stats::default();
            let s = stats.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((sock, _)) = listener.accept().await else { return };
                    s.dials.fetch_add(1, Ordering::SeqCst);
                    let handler = Conn::new(s.clone(), max_sessions);
                    let config = config.clone();
                    tokio::spawn(async move {
                        if let Ok(session) = server::run_stream(config, sock, handler).await {
                            let _ = session.await;
                        }
                    });
                }
            });
            TestServer { port, stats }
        }

        pub(crate) fn conn(&self) -> SshConn {
            SshConn { host: "127.0.0.1".into(), user: Some("tester".into()), port: Some(self.port) }
        }

        /// A connection through a TCP relay that can be frozen: while the
        /// flag is set, bytes are held in both directions with every socket
        /// left open — a half-open link, as a sleeping laptop or a dropped
        /// NAT entry makes, that neither side can tell from a slow one.
        pub(crate) async fn via_relay(&self) -> (SshConn, Arc<std::sync::atomic::AtomicBool>) {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let fx = fixture();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            {
                let _one = fx.learn.lock_unpoisoned();
                learn_known_hosts_path("127.0.0.1", port, fx.host_key.public_key(), &fx.known_hosts).unwrap();
            }
            let frozen = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (target, f) = (self.port, frozen.clone());
            tokio::spawn(async move {
                while let Ok((front, _)) = listener.accept().await {
                    let Ok(back) = tokio::net::TcpStream::connect(("127.0.0.1", target)).await else { return };
                    let (fr, fw) = front.into_split();
                    let (br, bw) = back.into_split();
                    for (mut from, mut to, f) in [
                        (Box::new(fr) as Box<dyn tokio::io::AsyncRead + Send + Unpin>, Box::new(bw) as Box<dyn tokio::io::AsyncWrite + Send + Unpin>, f.clone()),
                        (Box::new(br), Box::new(fw), f.clone()),
                    ] {
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 16 * 1024];
                            loop {
                                let Ok(n) = from.read(&mut buf).await else { return };
                                if n == 0 {
                                    return;
                                }
                                while f.load(Ordering::SeqCst) {
                                    tokio::time::sleep(Duration::from_millis(20)).await;
                                }
                                if to.write_all(&buf[..n]).await.is_err() {
                                    return;
                                }
                            }
                        });
                    }
                }
            });
            let conn = SshConn { host: "127.0.0.1".into(), user: Some("tester".into()), port: Some(port) };
            (conn, frozen)
        }
    }

    /// Poll `cond` for up to `within`.
    pub(crate) async fn eventually(within: Duration, cond: impl Fn() -> bool) -> bool {
        let end = tokio::time::Instant::now() + within;
        while tokio::time::Instant::now() < end {
            if cond() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        cond()
    }

    /// One server-side connection. Dropped when the session ends, which is
    /// when the TCP connection is gone: that's the count `conns` keeps.
    struct Conn {
        stats: Stats,
        max_sessions: usize,
        open: HashSet<ChannelId>,
        // Kept so the server side of each channel stays put until closed.
        held: HashMap<ChannelId, russh::Channel<server::Msg>>,
    }

    impl Conn {
        fn new(stats: Stats, max_sessions: usize) -> Conn {
            stats.conns.fetch_add(1, Ordering::SeqCst);
            Conn { stats, max_sessions, open: HashSet::new(), held: HashMap::new() }
        }
    }

    impl Drop for Conn {
        fn drop(&mut self) {
            self.stats.conns.fetch_sub(1, Ordering::SeqCst);
            self.stats.channels.fetch_sub(self.open.len(), Ordering::SeqCst);
        }
    }

    impl server::Handler for Conn {
        type Error = russh::Error;

        async fn auth_publickey(&mut self, _user: &str, _key: &PublicKey) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: russh::Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if self.open.len() >= self.max_sessions {
                self.stats.refused.fetch_add(1, Ordering::SeqCst);
                reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await;
                return Ok(());
            }
            self.open.insert(channel.id());
            self.stats.channels.fetch_add(1, Ordering::SeqCst);
            self.held.insert(channel.id(), channel);
            reply.accept().await;
            Ok(())
        }

        async fn channel_close(&mut self, channel: ChannelId, _session: &mut server::Session) -> Result<(), Self::Error> {
            self.held.remove(&channel);
            if self.open.remove(&channel) {
                self.stats.channels.fetch_sub(1, Ordering::SeqCst);
            }
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _cols: u32,
            _rows: u32,
            _px_w: u32,
            _px_h: u32,
            _modes: &[(russh::Pty, u32)],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            let cmd = String::from_utf8_lossy(data).into_owned();
            let finish = |session: &mut server::Session, code: u32| -> Result<(), russh::Error> {
                session.exit_status_request(channel, code)?;
                session.eof(channel)?;
                session.close(channel)
            };
            if let Some(text) = cmd.strip_prefix("echo ") {
                session.data(channel, bytes::Bytes::from(text.to_string()))?;
                return finish(session, 0);
            }
            if let Some(code) = cmd.strip_prefix("exit ") {
                return finish(session, code.trim().parse().unwrap_or(1));
            }
            if cmd == "die" {
                return Err(russh::Error::Disconnect);
            }
            if cmd.ends_with(" proxy --identifier doctor") {
                // Not a conch-server: bytes no frame decoder accepts (a length
                // prefix past MAX_FRAME_LEN), and the channel left open.
                session.data(channel, bytes::Bytes::from_static(&[0xff; 8]))?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod pool_tests {
    use super::test_server::{eventually, TestServer};
    use super::*;

    /// ⌘⇧R on a host with a terminal and a command in flight (#7): both
    /// readers end within a second, the terminal's as `lost` with its write
    /// half dropped, and the server sees the TCP connection close — the old
    /// session isn't left running on the channels that still referenced it.
    #[tokio::test(flavor = "multi_thread")]
    async fn disconnect_ends_every_reader_and_closes_the_connection() {
        let server = TestServer::start(10).await;
        let conn = server.conn();
        let mgr = Arc::new(SshManager::default());

        // A PTY channel, opened the way spawn_pty opens it.
        let link = mgr.connection(&conn).await.unwrap();
        let channel = link.handle.channel_open_session().await.unwrap();
        channel.request_pty(true, "xterm-256color", 80, 24, 0, 0, &[]).await.unwrap();
        channel.exec(true, "exec \"$SHELL\" -l").await.unwrap();
        let (read, write) = channel.split();
        let slot: PtyWriter = Arc::new(Mutex::new(Some(Arc::new(write))));
        let pty = tokio::spawn(pump_pty(read, link.kill.clone(), slot.clone(), |_| {}));
        drop(link);

        // And a command that never answers.
        let (m, c) = (mgr.clone(), conn.clone());
        let exec = tokio::spawn(async move { m.exec_inner(&c, "sleep", EXEC_DEADLINE).await });
        assert!(eventually(Duration::from_secs(5), || server.stats.channels() == 2).await);
        assert_eq!(server.stats.conns(), 1);

        mgr.disconnect(&conn);

        let lost = tokio::time::timeout(Duration::from_secs(1), pty).await.expect("the PTY reader outlived the disconnect");
        assert!(lost.unwrap(), "a dropped connection is a lost link, not an exited shell");
        assert!(slot.lock_unpoisoned().is_none(), "the pane's write half was kept");
        let out = tokio::time::timeout(Duration::from_secs(1), exec).await.expect("the exec outlived the disconnect");
        assert!(out.unwrap().is_err());
        assert!(
            eventually(Duration::from_secs(2), || server.stats.conns() == 0).await,
            "the server still has the old TCP connection"
        );

        // The next command dials a fresh connection.
        let (m, c) = (mgr.clone(), conn.clone());
        let out = tokio::spawn(async move { m.exec_inner(&c, "echo again", EXEC_DEADLINE).await }).await.unwrap();
        assert_eq!(out.unwrap().0, "again");
        assert_eq!(server.stats.dials(), 2);
    }

    /// A holder pane's channel (remote::term) is written from the pane's
    /// own threads, outside the runtime: the switch to the channel hands it
    /// the input queued meanwhile from one. The write mustn't need a
    /// runtime there; it panicked, and every key typed after the daemon
    /// died was lost with it (#48, remote-it run 420).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_pty_channel_takes_input_from_a_thread_outside_the_runtime() {
        let server = TestServer::start(10).await;
        let mgr = Arc::new(SshManager::default());
        let size = crate::PtyGrid { cols: 80, rows: 24, px_width: 0, px_height: 0 };
        let io = mgr.pty_channel(&server.conn(), "attach".into(), size, |_| {}, |_| {}).unwrap();
        let wrote = std::thread::spawn(move || io.write(b"echo typed\n")).join();
        assert!(matches!(wrote, Ok(Ok(()))), "{wrote:?}");
    }

    /// The connect modal's probe dials under the host's gate and never
    /// replaces a live pooled connection: channels stay on one session, and
    /// the probe's own connection is closed.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_probe_never_replaces_a_live_pooled_connection() {
        let server = TestServer::start(10).await;
        let conn = server.conn();
        let mgr = Arc::new(SshManager::default());
        let first = mgr.connection(&conn).await.unwrap();

        let (m, c) = (mgr.clone(), conn.clone());
        let probe = tokio::task::spawn_blocking(move || m.probe(&c, false)).await.unwrap();
        assert!(matches!(probe.diagnosis, Diagnosis::Ok { .. }), "{:?}", serde_json::to_value(&probe).unwrap());
        assert_eq!(server.stats.dials(), 2);

        let now = mgr.pooled(&conn.key()).expect("the pooled connection went away");
        assert!(Arc::ptr_eq(&now.handle, &first.handle), "the probe replaced the live connection");
        assert!(
            eventually(Duration::from_secs(2), || server.stats.conns() == 1).await,
            "the probe's own connection was left open"
        );
    }

    /// Five callers arriving at once at a host that never answers (#18):
    /// one dial, and all five have their answer within CONNECT_TIMEOUT —
    /// not five dials one after another (~50 s).
    #[tokio::test(flavor = "multi_thread")]
    async fn callers_queued_behind_a_failed_dial_share_its_failure() {
        // Accepts TCP, never speaks SSH: the dial stalls to CONNECT_TIMEOUT.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = silent.local_addr().unwrap().port();
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let a = accepted.clone();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = silent.accept().await {
                a.fetch_add(1, Ordering::SeqCst);
                held.push(sock);
            }
        });
        let conn = SshConn { host: "127.0.0.1".into(), user: Some("nobody".into()), port: Some(port) };
        let mgr = Arc::new(SshManager::default());
        let started = Instant::now();
        let callers: Vec<_> = (0..5)
            .map(|_| {
                let (m, c) = (mgr.clone(), conn.clone());
                tokio::spawn(async move { m.connection(&c).await.map(|_| ()) })
            })
            .collect();
        for caller in callers {
            let out = caller.await.unwrap();
            assert!(out.is_err());
        }
        let took = started.elapsed();
        assert!(took < CONNECT_TIMEOUT + Duration::from_secs(3), "five queued callers took {took:?}");
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "the queued callers dialed again");

        // Once the failure is old news, the next caller dials afresh.
        assert!(mgr.gate(&conn.key()).shared_failure(started).is_some());
        assert!(mgr.gate(&conn.key()).shared_failure(Instant::now()).is_none());
    }

    /// A command that never finishes on a healthy link (#9) fails at its
    /// deadline, and its channel is closed on the host rather than left
    /// counting against MaxSessions.
    #[tokio::test(flavor = "multi_thread")]
    async fn exec_gives_up_at_its_deadline_and_closes_the_channel() {
        let server = TestServer::start(10).await;
        let (mgr, conn) = (Arc::new(SshManager::default()), server.conn());
        let started = Instant::now();
        let (m, c) = (mgr.clone(), conn.clone());
        let out = tokio::spawn(async move { m.exec_inner(&c, "sleep", Duration::from_secs(1)).await }).await.unwrap();
        assert_eq!(out, Err("timed out after 1s".to_string()));
        assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
        assert!(
            eventually(Duration::from_secs(2), || server.stats.channels() == 0).await,
            "the timed-out channel is still open on the host"
        );
        // The connection itself is fine, and still pooled.
        let (m, c) = (mgr.clone(), conn.clone());
        let out = tokio::spawn(async move { m.exec_inner(&c, "exit 3", EXEC_DEADLINE).await }).await.unwrap();
        assert_eq!(out.unwrap().2, 3);
        assert_eq!(server.stats.dials(), 1);
    }

    /// The transport dying mid-command is an error, never `Ok(.., 0)` (#9).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_connection_lost_mid_exec_is_an_error() {
        let server = TestServer::start(10).await;
        let (mgr, conn) = (Arc::new(SshManager::default()), server.conn());
        let (m, c) = (mgr.clone(), conn.clone());
        let out = tokio::spawn(async move { m.exec_inner(&c, "die", EXEC_DEADLINE).await }).await.unwrap();
        assert!(out.is_err(), "{out:?}");
    }

    /// Open a shell channel on the pooled connection, as a terminal does, and
    /// pump it: the reader's `lost` comes back through the handle.
    async fn terminal(mgr: &SshManager, conn: &SshConn) -> tokio::task::JoinHandle<bool> {
        let link = mgr.connection(conn).await.unwrap();
        let channel = link.handle.channel_open_session().await.unwrap();
        channel.exec(true, "exec \"$SHELL\" -l").await.unwrap();
        let (read, write) = channel.split();
        let slot: PtyWriter = Arc::new(Mutex::new(Some(Arc::new(write))));
        tokio::spawn(pump_pty(read, link.kill, slot, |_| {}))
    }

    /// MaxSessions=2, two terminals up, and the proxy needs a channel (#15):
    /// the open is refused on the pooled connection, which is evicted (its
    /// terminals go `lost`, to re-attach), and the proxy gets its channel on
    /// a fresh TCP connection instead of failing "Retry" forever.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_refused_channel_evicts_and_redials_once() {
        let server = TestServer::start(2).await;
        let (mgr, conn) = (Arc::new(SshManager::default()), server.conn());
        let a = terminal(&mgr, &conn).await;
        let b = terminal(&mgr, &conn).await;
        assert_eq!(server.stats.channels(), 2);

        let (m, c) = (mgr.clone(), conn.clone());
        let opened = tokio::spawn(async move { m.open_exec(&c, "conch-server proxy", Some(Duration::from_secs(5))).await })
            .await
            .unwrap();
        let (channel, _kill) = opened.expect("the proxy channel on a fresh connection");
        assert_eq!(server.stats.refused(), 1);
        assert_eq!(server.stats.dials(), 2, "no fresh connection was dialed");
        for t in [a, b] {
            let lost = tokio::time::timeout(Duration::from_secs(1), t).await.expect("a terminal outlived the eviction");
            assert!(lost.unwrap());
        }
        assert!(eventually(Duration::from_secs(2), || server.stats.conns() == 1).await, "the evicted connection stayed open");
        drop(channel);
    }

    /// Refused again on the fresh connection: the host's limit, reported as
    /// such (a Fixable error naming MaxSessions in transport.rs), not retried.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_channel_refused_on_a_fresh_connection_names_max_sessions() {
        let server = TestServer::start(0).await;
        let (mgr, conn) = (Arc::new(SshManager::default()), server.conn());
        let (m, c) = (mgr.clone(), conn.clone());
        let opened = tokio::spawn(async move { m.open_exec(&c, "conch-server proxy", None).await }).await.unwrap();
        match opened {
            Err(ExecOpenError::Refused(why)) => assert!(why.contains("MaxSessions"), "{why}"),
            Err(other) => panic!("expected Refused, got {other:?}"),
            Ok(_) => panic!("expected Refused, got a channel"),
        }
        assert_eq!(server.stats.dials(), 2);
    }

    /// A link that goes half-open under a live connection (#14): the
    /// watchdog's ping goes unanswered, the connection is killed, the
    /// terminal on it ends `lost` and the next caller dials afresh — well
    /// before russh's keepalives (~25 s) would have noticed.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_watchdog_kills_a_connection_whose_pings_go_unanswered() {
        let server = TestServer::start(10).await;
        let (conn, frozen) = server.via_relay().await;
        let mgr = Arc::new(SshManager::default());
        *mgr.ping_timing.lock_unpoisoned() = Some((Duration::from_millis(200), Duration::from_millis(600)));

        let t = terminal(&mgr, &conn).await;
        // Healthy: pings are answered, and the connection stays.
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert!(!t.is_finished(), "the watchdog killed a healthy connection");
        assert!(mgr.pooled(&conn.key()).is_some());

        frozen.store(true, Ordering::SeqCst);
        let lost = tokio::time::timeout(Duration::from_secs(3), t).await.expect("the terminal never noticed the dead link");
        assert!(lost.unwrap());
        assert!(mgr.pooled(&conn.key()).is_none(), "the dead connection is still pooled");
    }

    /// The socket every connection rides has TCP keepalive on (#14).
    #[tokio::test(flavor = "multi_thread")]
    async fn the_dialed_socket_has_tcp_keepalive() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let stream = dial_tcp("127.0.0.1", port, false).await.unwrap();
        let sock = socket2::SockRef::from(&stream);
        assert!(sock.keepalive().unwrap());
        assert_eq!(sock.tcp_keepalive_time().unwrap(), TCP_KEEPIDLE);
        assert_eq!(sock.tcp_keepalive_interval().unwrap(), TCP_KEEPINTVL);
        assert_eq!(sock.tcp_keepalive_retries().unwrap(), TCP_KEEPCNT);
        #[cfg(any(target_os = "linux", target_os = "android"))]
        assert_eq!(sock.tcp_user_timeout().unwrap(), Some(TCP_USER_TIMEOUT));
    }

    /// Without a pooled connection, a probe seeds the pool.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_probe_seeds_an_empty_pool() {
        let server = TestServer::start(10).await;
        let conn = server.conn();
        let mgr = Arc::new(SshManager::default());
        let (m, c) = (mgr.clone(), conn.clone());
        let probe = tokio::task::spawn_blocking(move || m.probe(&c, false)).await.unwrap();
        assert!(matches!(probe.diagnosis, Diagnosis::Ok { .. }));
        assert!(mgr.pooled(&conn.key()).is_some());
        let (m, c) = (mgr.clone(), conn.clone());
        let out = tokio::spawn(async move { m.exec_inner(&c, "echo hi", EXEC_DEADLINE).await }).await.unwrap();
        assert_eq!(out.unwrap().0, "hi");
        assert_eq!(server.stats.dials(), 1);
    }
}
