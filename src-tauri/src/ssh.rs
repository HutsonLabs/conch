// SSH remote-workspace connection manager. A single pool of authenticated
// russh client handles, keyed by user@host:port, is shared by everything
// that reaches an SSH host, so connections are established lazily and
// reused. All russh usage is confined to this module; the rest of the app
// deals only in the small `SshConn` value and the helper methods below.
//
// What rides the pool: connect, auth, host keys and the agent (the connect
// modal's probe and fixes), the hut-server install and its doctor (exec,
// SFTP/SCP upload), the exec channel `hut-server proxy` runs on
// (remote::transport), and the workspace's terminals (tmux over their own
// channels, kept off the server as Zed keeps them). A workspace's files,
// search, git, watches, language servers and agents are its hut-server's
// (remote::session); the SFTP/exec arms that served them are gone.
//
// russh is fully async and drives each session on a background task it spawns
// on the (tauri-owned) tokio runtime. The helpers here are sync, so each
// crosses the sync↔async boundary with a single `block_on` (see the wrapper
// below). Their *commands* are `#[tauri::command(async)]` so that blocking
// happens on a tokio worker rather than the main thread — a plain
// `#[tauri::command]` runs on the main thread, and blocking it freezes the
// window for the length of an ssh round trip.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use russh::client::{self, AuthResult, ChannelOpenHandle, Handle, Session};
#[cfg(desktop)]
use russh::keys::agent::client::AgentClient;
use russh::keys::known_hosts::{
    check_known_hosts, check_known_hosts_path, learn_known_hosts, learn_known_hosts_path,
};
use russh::keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::{Channel, ChannelMsg, MethodKind};

use crate::shells;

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

    /// The known_hosts file `check` and `learn` read and write.
    pub(crate) fn known_hosts(&self) -> PathBuf {
        self.dir().join("known_hosts")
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
// host, whose hut-server session runs the command (web::dispatch).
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

// A live remote terminal: the writable half of a russh PTY channel. The
// readable half is consumed by a background task (see `spawn_pty`) that mirrors
// the local PTY's `pty://output` / `pty://exit` events. Dropping this closes
// the channel, so an anchor switch tears the remote shell down just like the
// local one.
pub struct RemotePty {
    write: russh::ChannelWriteHalf<client::Msg>,
}

// A remote shell that stops draining (Ctrl+S, a wedged foreground program)
// exhausts the SSH channel window, and `data_bytes` then parks until it
// reopens. Bound the send so a stuck tab drops keystrokes with an error
// instead of parking its worker thread forever.
const REMOTE_WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

impl RemotePty {
    // Route keystrokes to the remote shell. Blocks briefly on the channel send,
    // bounded by REMOTE_WRITE_TIMEOUT (see above).
    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        let fut = self.write.data_bytes(data.to_vec());
        match block_on(tokio::time::timeout(REMOTE_WRITE_TIMEOUT, fut)) {
            Ok(r) => r.map_err(|e| e.to_string()),
            Err(_) => Err("remote shell is not accepting input (flow control)".into()),
        }
    }

    // Propagate an xterm resize to the remote PTY, pixel size included (a
    // remote tmux needs it as much as a local one — see main.rs pty_resize).
    pub fn resize(&self, size: crate::PtyGrid) -> Result<(), String> {
        let (w, h) = (size.px_width as u32, size.px_height as u32);
        block_on(self.write.window_change(size.cols as u32, size.rows as u32, w, h))
            .map_err(|e| e.to_string())
    }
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
                *self.issue.lock().unwrap() = Some(HostKeyIssue::Unknown { fingerprint });
                Ok(false)
            }
            Err(_) => {
                // Changed key, or a known_hosts line we can't parse.
                *self.issue.lock().unwrap() = Some(HostKeyIssue::Changed { fingerprint });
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
#[derive(Default)]
pub(crate) struct ExecFold {
    out: Vec<u8>,
    err: Vec<u8>,
    code: i32,
    eof: bool,
    status: bool,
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
            ChannelMsg::Close => return true,
            _ => {}
        }
        self.eof && self.status
    }

    pub(crate) fn finish(self) -> (String, String, i32) {
        (
            String::from_utf8_lossy(&self.out).into_owned(),
            String::from_utf8_lossy(&self.err).into_owned(),
            self.code,
        )
    }
}

/// Why `SshManager::open_exec` has no channel: the host couldn't be dialed,
/// or the connection is up and the channel (or its exec) was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecOpenError {
    Dial(String),
    Channel(String),
}

/// Open a session channel on `handle` and start `cmd` on it.
async fn exec_on(handle: &Handle<Client>, cmd: &str) -> Result<Channel<client::Msg>, ExecOpenError> {
    let channel = handle.channel_open_session().await.map_err(|e| ExecOpenError::Channel(e.to_string()))?;
    channel.exec(true, cmd).await.map_err(|e| ExecOpenError::Channel(e.to_string()))?;
    Ok(channel)
}

#[derive(Default)]
pub struct SshManager {
    // ConnKey (user@host:port) -> authenticated handle, reused across commands.
    pool: Mutex<HashMap<String, Arc<Handle<Client>>>>,
    // ConnKey -> connect gate. Launch fires several commands at one host at
    // once (terminal, file tree, git readout, agent list); without this each
    // would open its *own* TCP+auth handshake, and all but the last would be
    // orphaned in the pool. The gate makes the first caller connect and the
    // rest wait for that one handle.
    gates: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    // Local IdeServer port, baked into each connection's Handler so reverse
    // forwarded channels bridge to it. Set once at startup (0 = unset).
    ide_port: AtomicU16,
    // For emitting `ssh://state` when a connection is established or found
    // dead. Set once at startup; None only in tests.
    app: Mutex<Option<tauri::AppHandle>>,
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
        *self.app.lock().unwrap() = Some(app);
    }

    // Announce a connection's liveness on `ssh://state` so the titlebar can say
    // "disconnected" instead of leaving the user to infer it from three panes
    // that quietly stopped responding. Emitted on every established connection
    // and the moment a pooled one is found dead.
    fn emit_state(&self, key: &str, up: bool) {
        let app = self.app.lock().unwrap().clone();
        if let Some(app) = app {
            let _ = crate::web::emit_all(&app, "ssh://state", serde_json::json!({ "key": key, "up": up }));
        }
    }

    /// Drop the pooled connection for `conn`, if any. The next command that
    /// needs the host dials a fresh one. This is the escape hatch behind
    /// "Reconnect workspace": a half-open link that our keepalives haven't
    /// timed out yet is indistinguishable from a slow one, so the user gets to
    /// make the call rather than wait.
    ///
    /// Only the pool holds these handles long-term, so removing the entry drops
    /// the session — which closes every channel riding on it, ending the PTY
    /// and agent readers and firing their exit events. Deliberately does *not*
    /// send an SSH disconnect first: that would block on the very socket we
    /// suspect is dead.
    pub fn disconnect(&self, conn: &SshConn) {
        let key = conn.key();
        let dropped = self.pool.lock().unwrap().remove(&key);
        self.gates.lock().unwrap().remove(&key);
        if dropped.is_some() {
            self.emit_state(&key, false);
        }
    }

    // --- Public helper API (sync wrappers; one block_on each) ---

    // Open an interactive login shell on the remote in `cwd` and stream its
    // output as `pty://output/<term_id>` / `pty://exit/<term_id>` (same events,
    // gen-tagged payloads, and generation semantics as the local PTY). Returns the
    // writable half so the caller can route keystrokes/resizes.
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
    ) -> Result<RemotePty, String> {
        let out_event = format!("pty://output/{term_id}");
        let exit_event = format!("pty://exit/{term_id}");
        block_on(async {
            let handle = self.connection(conn).await?;
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|e| e.to_string())?;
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
            // A login shell started in `cwd`. We `exec` a shell rather than
            // `request_shell` so we can cd first; `exec` with a PTY attached is
            // still fully interactive. Single-quote the path (escaping embedded
            // quotes) so odd characters can't break out of the command.
            //
            // Persistent shell (Tier 3a, remote): with a session name, the
            // channel's PTY goes to a tmux client on the far host instead,
            // pinned to this pane's window in the project's session there. The
            // shape is identical from here — one process on one PTY whose
            // bytes we forward — so generations, gates and replay are
            // untouched, and a re-attach after a restart is just another
            // spawn_pty. `session` is None whenever the remote hasn't got tmux,
            // which is what puts the pane back on this plain login shell with
            // Tier 1 catching the fall.
            let cmd = match session {
                Some(name) => {
                    let project = project.ok_or("a persistent shell needs a project")?;
                    shells::remote_attach_cmd(name, project, cwd.as_deref())?
                }
                None => match cwd.as_deref().filter(|s| !s.is_empty()) {
                    Some(dir) => format!(
                        "cd '{}' 2>/dev/null; exec \"$SHELL\" -l",
                        dir.replace('\'', "'\\''")
                    ),
                    None => "exec \"$SHELL\" -l".to_string(),
                },
            };
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;

            let (mut read, write) = channel.split();
            // Reader task: forward raw remote bytes to the webview, then emit the
            // replaced/exited signal keyed by generation (frontend filters stale).
            // `lost` tells the two endings apart: the shell exited (EOF/close),
            // or the connection under it died — the UI offers a reconnect for
            // the second instead of a "[process exited]" banner.
            let key = conn.key();
            tauri::async_runtime::spawn(async move {
                let mut lost = false;
                loop {
                    match read.wait().await {
                        Some(ChannelMsg::Data { data }) => {
                            let _ = crate::web::emit_all(&app, 
                                &out_event,
                                serde_json::json!({ "gen": my_gen, "bytes": data.to_vec() }),
                            );
                        }
                        Some(ChannelMsg::ExtendedData { data, .. }) => {
                            let _ = crate::web::emit_all(&app, 
                                &out_event,
                                serde_json::json!({ "gen": my_gen, "bytes": data.to_vec() }),
                            );
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => break,
                        // No EOF, no close: the channel was dropped under us —
                        // the session ended (keepalives gave up, the pool let go
                        // of the handle). The shell may well still be running on
                        // the far side; it's the link that's gone.
                        None => {
                            lost = true;
                            break;
                        }
                        Some(_) => {}
                    }
                }
                if lost {
                    // Announce the dead link now rather than on the next command
                    // that trips over it: the titlebar badge and the terminal's
                    // reconnect card should agree from the same moment.
                    use tauri::Manager;
                    let _ = app.state::<SshManager>().pooled(&key);
                }
                let _ = crate::web::emit_all(&app, &exit_event, serde_json::json!({ "gen": my_gen, "lost": lost }));
            });

            Ok(RemotePty { write })
        })
    }

    // One-shot command. Returns (stdout, stderr, exit_code). Used by the fs and
    // git phases for their remote equivalents, and by the remote half of
    // persistent shells (shells.rs) to probe, list and reap tmux windows.
    pub fn exec(&self, conn: &SshConn, cmd: &str) -> Result<(String, String, i32), String> {
        block_on(self.exec_inner(conn, cmd))
    }

    async fn exec_inner(&self, conn: &SshConn, cmd: &str) -> Result<(String, String, i32), String> {
        let handle = self.connection(conn).await?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| e.to_string())?;
        channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
        let mut fold = ExecFold::default();
        while let Some(msg) = channel.wait().await {
            if fold.push(msg) {
                break;
            }
        }
        Ok(fold.finish())
    }

    // Long-lived stdio channel (LSP). Caller drives it
    // via `.wait()` / `.make_writer()` / `.into_stream()`.
    pub fn exec_stream(
        &self,
        conn: &SshConn,
        cmd: &str,
    ) -> Result<russh::Channel<client::Msg>, String> {
        block_on(async {
            let handle = self.connection(conn).await?;
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|e| e.to_string())?;
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
            Ok(channel)
        })
    }

    /// Open an exec channel running `cmd` on the pooled connection, without
    /// blocking: the hut-server proxy's carrier (`remote::transport`), whose
    /// connect is a future the client may drop at its deadline.
    ///
    /// With `stall`, a pooled connection that can't open the channel within
    /// it is taken for one whose link went silent (a laptop that slept, a
    /// cut): it is evicted (dropping the pool entry closes the TCP session and the
    /// server frees its channels), and the channel is
    /// opened on a fresh dial instead. The keepalives would only notice
    /// after ~45 s, far past a reconnect attempt's budget.
    pub async fn open_exec(
        &self,
        conn: &SshConn,
        cmd: &str,
        stall: Option<std::time::Duration>,
    ) -> Result<Channel<client::Msg>, ExecOpenError> {
        let handle = self.connection(conn).await.map_err(ExecOpenError::Dial)?;
        let Some(stall) = stall else {
            return exec_on(&handle, cmd).await;
        };
        if let Ok(opened) = tokio::time::timeout(stall, exec_on(&handle, cmd)).await {
            return opened;
        }
        self.evict(conn, &handle);
        let fresh = self.connection(conn).await.map_err(ExecOpenError::Dial)?;
        exec_on(&fresh, cmd).await
    }

    /// Drop `handle` from the pool if it is still the one pooled for `conn`
    /// (another caller may already have replaced it).
    fn evict(&self, conn: &SshConn, handle: &Arc<Handle<Client>>) {
        let key = conn.key();
        let evicted = {
            let mut pool = self.pool.lock().unwrap();
            match pool.get(&key) {
                Some(pooled) if Arc::ptr_eq(pooled, handle) => pool.remove(&key).is_some(),
                _ => false,
            }
        };
        if evicted {
            self.emit_state(&key, false);
        }
    }

    /// Open a `direct-tcpip` channel on the pooled connection: the host's
    /// sshd connects to `host:port` on its side and the channel carries the
    /// bytes, as `ssh -L` does — but on the session the workspace already
    /// has, not a new ssh process (ports.rs, the Ports panel's forwards).
    /// `origin` is the local peer, reported to the host as the originator.
    pub async fn direct_tcpip(
        &self,
        conn: &SshConn,
        host: &str,
        port: u16,
        origin: std::net::SocketAddr,
    ) -> Result<Channel<client::Msg>, String> {
        let handle = self.connection(conn).await?;
        handle
            .channel_open_direct_tcpip(host, port as u32, origin.ip().to_string(), origin.port() as u32)
            .await
            .map_err(|e| e.to_string())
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
            let handle = self.connection(conn).await.ok()?;
            handle.tcpip_forward("127.0.0.1", 0).await.ok()
        })
    }

    /// Upload one local file to the absolute path `remote` over SFTP, for the
    /// hut-server install. This waits for the server to accept the
    /// subsystem request, so a host without an sftp subsystem
    /// fails at once with a message naming sftp (the install then falls back
    /// to `upload_scp`) instead of stalling in the SFTP handshake.
    pub fn upload_sftp(&self, conn: &SshConn, local: &std::path::Path, remote: &str) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;
        let data = std::fs::read(local).map_err(|e| format!("sftp: reading {}: {e}", local.display()))?;
        block_on(async {
            let handle = self.connection(conn).await?;
            let mut channel = handle.channel_open_session().await.map_err(|e| format!("sftp: {e}"))?;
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
            let sftp = tokio::time::timeout(UPLOAD_REPLY_TIMEOUT, russh_sftp::client::SftpSession::new(channel.into_stream()))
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
            let handle = self.connection(conn).await?;
            let mut channel = handle.channel_open_session().await.map_err(|e| format!("scp: {e}"))?;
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
            let handle = self.connection(conn).await?;
            handle
                .tcpip_forward("", remote_port)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
    }

    // --- Internals ---

    // Get (or lazily establish) the pooled handle for a connection.
    async fn connection(&self, conn: &SshConn) -> Result<Arc<Handle<Client>>, String> {
        let key = conn.key();
        // Reuse a live handle if we have one; drop the lock before any await.
        if let Some(h) = self.pooled(&key) {
            return Ok(h);
        }
        // Only one connect per host at a time. Everyone else queues here and
        // then finds the finished handle in the pool on the re-check below.
        let gate = self.gate(&key);
        let _held = gate.lock().await;
        if let Some(h) = self.pooled(&key) {
            return Ok(h);
        }
        let handle = Arc::new(self.establish(conn).await?);
        self.pool.lock().unwrap().insert(key.clone(), handle.clone());
        self.emit_state(&key, true);
        Ok(handle)
    }

    // The per-host connect gate: whoever holds it is the only one dialing
    // that host.
    fn gate(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut gates = self.gates.lock().unwrap();
        gates.entry(key.to_string()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
    }

    // A pooled handle for this key, if it's still open. A closed one is evicted
    // here rather than merely skipped, so the next caller doesn't re-test the
    // same corpse — and so the drop that ends its session task happens once, at
    // the moment we notice, with the disconnect announced.
    fn pooled(&self, key: &str) -> Option<Arc<Handle<Client>>> {
        let (found, dead) = {
            let mut pool = self.pool.lock().unwrap();
            match pool.get(key) {
                None => (None, false),
                Some(h) if h.is_closed() => {
                    pool.remove(key);
                    (None, true)
                }
                Some(h) => (Some(h.clone()), false),
            }
        };
        if dead {
            self.emit_state(key, false);
        }
        found
    }

    // TCP-connect + authenticate a fresh handle. Flattens `dial`'s structured
    // diagnosis to a string for the ordinary command path, which only needs to
    // know that it failed; `probe` is the caller that keeps the detail.
    async fn establish(&self, conn: &SshConn) -> Result<Handle<Client>, String> {
        let r = resolve(conn);
        match self.dial(&r, HostKeyPolicy::Strict, || {}).await {
            Ok((handle, _)) => Ok(handle),
            Err(d) => Err(d.message(&r)),
        }
    }

    /// Connect to `conn` the way the hut-server install does: a strict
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
        let key = conn.key();
        if self.pooled(&key).is_some() {
            authenticating();
            return Ok(());
        }
        block_on(async {
            let gate = self.gate(&key);
            let _held = gate.lock().await;
            if self.pooled(&key).is_some() {
                authenticating();
                return Ok(());
            }
            let r = resolve(conn);
            let (handle, _) = self
                .dial(&r, HostKeyPolicy::Strict, authenticating)
                .await
                .map_err(|diagnosis| DialFailure { message: diagnosis.message(&r), diagnosis })?;
            self.pool.lock().unwrap().insert(key.clone(), Arc::new(handle));
            self.emit_state(&key, true);
            Ok(())
        })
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
        let mut handle = match client::connect(config, (r.hostname.as_str(), r.port), client).await
        {
            Ok(h) => h,
            Err(e) => {
                // A refused host key surfaces here as a generic protocol error;
                // the handler stashed the real reason on its way past.
                let issue = issue.lock().unwrap().clone();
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

    // Preflight for the connect modal: dial without touching the pool and
    // report the resolved parameters alongside the diagnosis, so the user can
    // see *how* we interpreted their input (which user, which key, whether
    // ~/.ssh/config had a say) before and after any fix.
    pub fn probe(&self, conn: &SshConn, trust_host_key: bool) -> ProbeResult {
        let r = resolve(conn);
        let policy = if trust_host_key {
            HostKeyPolicy::TrustNew
        } else {
            HostKeyPolicy::Strict
        };
        let diagnosis = block_on(async {
            match self.dial(&r, policy, || {}).await {
                Ok((handle, method)) => {
                    // A successful probe seeds the pool, so the anchor the modal
                    // is about to create opens instantly.
                    self.pool
                        .lock()
                        .unwrap()
                        .insert(conn.key(), Arc::new(handle));
                    Diagnosis::Ok { method }
                }
                Err(d) => d,
            }
        });
        ProbeResult {
            user: r.user.clone(),
            hostname: r.hostname.clone(),
            port: r.port,
            identities: r.identities.iter().map(tildify).collect(),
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
                    .map_err(|e| match issue.lock().unwrap().clone() {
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
#[derive(serde::Serialize)]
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
fn tildify(path: &PathBuf) -> String {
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
// hut-server install's host scripts). Re-exported rather than making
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
// host's hut-server answers it (the `fs` capability's realpath): the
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
    format!("term.hut@{os}")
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
        assert_eq!(f.finish(), ("out".into(), String::new(), 1));
    }

    #[test]
    fn exit_status_before_eof_ends_at_eof() {
        let mut f = ExecFold::default();
        assert!(!f.push(ChannelMsg::ExitStatus { exit_status: 3 }));
        assert!(f.push(ChannelMsg::Eof));
        assert_eq!(f.finish().2, 3);
    }

    #[test]
    fn close_without_a_status_reads_as_zero_and_stderr_is_kept_apart() {
        let mut f = ExecFold::default();
        f.push(ChannelMsg::ExtendedData { data: bytes::Bytes::from_static(b"warn"), ext: 1 });
        assert!(f.push(ChannelMsg::Close));
        assert_eq!(f.finish(), (String::new(), "warn".into(), 0));
    }
}
