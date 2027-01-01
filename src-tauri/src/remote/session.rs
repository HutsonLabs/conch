// One conch-server session per remote workspace (docs/plans/remote-server.md,
// D3.2, D4.1, Phase 6 and E7.1).
//
// Every SSH command whose `hut_proto::caps` route is a capability the server
// serves (`fs`, `search`, `git`, `watch`, `lsp`, `agents`) runs on the
// workspace's `RemoteClient` (`hut_proto::caps::carrier`); there is no other
// path to an SSH workspace's files. Terminals stay on their own SSH channel
// (plan §4, "Keep a way in"), except holder panes, which ride the session
// while it advertises `term` (remote::term, hooked in by `watch` and `tap`
// on each session's emit and event sink). The
// conn-less companions of a watch or an install (`fs_unwatch`,
// `unwatch_worktrees`, `lsp_install_cancel`, and an `fs_watch_files` that
// names no `conn`) carry nothing that names a host, so `Sessions::route`
// records where the command they follow went and sends them there. The
// window's tree watch replaces its last one without an unwatch, so when a
// client's tree moves off a host, `route` unwatches it there itself; and a
// web client that is gone for good has everything it had a host watch let
// go of there (`Sessions::release_client`, from the web server's grace
// expiry).
//
// The session for a conn is created lazily by its first command and
// connected exactly once, whatever the number of commands that raced to
// create it: the per-key gate pattern `SshManager` uses for its pool, so five
// commands fired at launch open one proxy, not five (each fresh proxy would
// kill the daemon the previous one started).
//
// Which server events cross is [`relay`]'s to say: an SSH host's, the
// namespaces conch-server serves it. The server's events reach the relay
// straight from the client's reader (`RemoteClient::set_event_sink`), never
// through the bounded channel the chip's state changes use, so a language
// server's diagnostics can't crowd those out.
//
// The app contract the UI builds against:
// - events `remote://state` {conn, state, status?, error?} on every change
//   of the workspace chip's state ('connecting' | 'connected' |
//   'reconnecting' | 'disconnected'), with the connect stage in progress as
//   `status` (a `ConnectStatus`) and the `RemoteError` when disconnected;
//   `remote://incident` {conn, error} once per incident;
//   `remote://restarted` {conn, rehydrated} when a fresh daemon replaced one
//   that died, counting what it was given back (below); and
//   `remote://timeout` {conn, cmd, afterMs, consecutive, wedged} when a
//   request went unanswered past its deadline on a link whose heartbeat is
//   fine (#4), `wedged` once [`WEDGED_TIMEOUTS`] came in a row without the
//   daemon answering anything: only Restart server clears that. `conn` is
//   the anchor's `{host, user?, port?}`;
// - what the server pushes under the namespaces it serves an SSH workspace
//   (`fs://changed`, `lsp://diagnostics`, `git://status`,
//   `worktree://changed`, …; [`SERVER_EVENT_NAMESPACES`]) is re-emitted
//   under its own name with its payload untouched, so the window can't tell
//   a remote watcher from a local one. The one exception is
//   `lsp://apply-edit`, the WorkspaceEdit a language server asks the window
//   to apply: it also names its host as `conn`, so an edit that arrives
//   after the user switched workspaces still lands on that host's files.
//   A host's `layout.changed` (#58, its per-project layout document) reaches
//   the window as `layout://changed`, its payload plus `conn`; the window's
//   `layout.*` requests ride the session like any served command (`Sessions::route`
//   sends them by their cap; no dispatch arm answers them).
//   Any other name a host sends is dropped: the app's own events
//   (`remote://*`, `file://open`, …) and terminal output are
//   never a host's to raise;
// - `remote://refresh` {conn} whenever events from that host were lost: a
//   resync after which the server said it had dropped some while the link
//   was down, a fresh daemon that replaced a dead one (what the dead one
//   held is gone, and nothing watched in between), or the session's own
//   event queue overflowing. The window re-reads what they would have said
//   (the tree, if it is on that host, and every status watch there; lost
//   diagnostics come back with the document's next edit);
// - what a routed command asks the daemon to hold open is recorded as an
//   intent (a tree watch or open-file set per web client, a status watch, a
//   worktree watch, a language server started on its own by `lsp_start` or
//   `lsp_restart`, and every open LSP document with the text the editor
//   last sent), and forgotten when undone (`lsp_close` for a document whose
//   tab closed) or when its web client is gone. Documents are bounded to
//   the most recently used ([`LSP_DOCUMENTS_HELD`]).
//   The registry changes as the command goes out, so it always holds what
//   was last asked, even of a daemon that died before answering. A fresh
//   daemon that replaced a dead one is given them all back; a plain
//   reconnect finds the daemon still holding them and replays nothing;
// - `remote_state {conn}` answers the current state object (state `idle`
//   for a workspace nothing has been asked of yet), and
//   `remote_remedy {conn, remedy, serverDir?}` runs a `Remedy` named as the
//   incident names it (`retry`, `show_server_log`, `copy_diagnostics`,
//   `copy_install_command`, `reinstall_server`,
//   `upload_instead_of_download`; the variant names work too), or the app's
//   own `restart_server`, and answers its JSON, after taking `serverDir` as
//   the server-directory setting. Retry and Restart server answer
//   `{action}`: what they started (`connecting`, `reconnecting`,
//   `restarting`). The rest are the window's: `set_server_directory` opens
//   the setting, and `open_terminal_on_host` opens a terminal;
// - `remote_settings {uploadBinaryOverSsh?, serverDir?}` is how the window
//   hands over its `remote.*` settings (they live in the frontend; ui/src
//   sends only `serverDir`, null when unset); a field left out keeps its
//   setting, and every workspace's next install uses them. The webview's
//   invoke handler and the web dispatch both read these three through
//   `Sessions::window_command`;
// - a wake from sleep or a network change (src/remote/wake.rs) retries every
//   disconnected workspace now and resets its backoff (plan §2, D5.2),
//   including one whose first connect failed (restored at login before the
//   network was up). One that arrives while a first connect is in flight is
//   kept, and retries it once it ends if it failed (#11);
// - the first connect runs on a task of its own; commands wait for it for
//   [`GATE_WAIT`] at most, then fail `Transient` "still connecting". Retry
//   never waits for it: it replaces it (#12);
// - a first connect that fails is one incident: later commands fail with
//   its error without connecting again, until Retry (or a wake or network
//   change) runs the first connect once more (so the chip reads
//   `connecting`, and a crash loop there trips the breaker). A `Transient`
//   failure is also retried by the client in the background, and whether
//   the workspace is up is always the client's state, never a flag here.
//   Once a session has been up, the client's own reconnect, background
//   retry and Retry take over;
// - a mutation the client hands back `Unverified` (its daemon died before
//   answering) is checked on the host before anything is reported: done,
//   "not done" (safe to retry), or "unverified" when the check can't tell
//   (saves, creates, renames and trashes by what is on disk, an agent
//   launch by its staged prompt and the agent dir).
//   A watch registration or unwatch is idempotent, so it is sent again
//   instead;
// - results and error strings are the ones the app's local arms return, so
//   the frontend can't tell a remote workspace from a local one;
// - `fs_read_text` answers `{text, hash}` when called with `withHash: true`
//   (the plain string otherwise), and `fs_write_text` with a stale
//   `baseHash` fails with `conflict:` followed by the JSON `{remoteHash}`;
// - `fs_copy_in`'s `src` is a path on THIS machine (a Finder drop): the
//   client reads it and sends its contents to the server. Small files ride
//   in the placing request itself; the rest are staged on the host first,
//   one bounded piece at a time, so a drop has no size limit and is never
//   held in memory whole.
//
// Test hooks, read from the environment when the app starts:
// - `HUT_REMOTE_MEM_SERVER` / `HUT_REMOTE_MEM_HOME`: every SSH conn's
//   session runs over `MemTransport` with that `conch-server` binary and
//   `$HOME` on this machine instead of over SSH (the `server_mem` mode);
// - `HUT_REMOTE_HEARTBEAT_MS`, `HUT_REMOTE_RECONNECT_TIMEOUT_MS` and
//   `HUT_REMOTE_BACKGROUND_RETRY_MS` shorten Zed's 5 s heartbeat, the 30 s
//   reconnect attempt, and the first 30 s background retry, so the chaos
//   suite can walk a link through disconnected and back in seconds.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use hut_core::sync::LockExt;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use base64::Engine as _;
use hut_client::{
    ClientConfig, ClientEvent, Intent, MemTransport, Outcome, RemoteClient, RequestError, Timing, Transport,
};
use hut_proto::caps::{carrier, Carrier, ConnKind};
use hut_proto::codec::MAX_FRAME_LEN;
use hut_proto::heartbeat::LinkState;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::{broadcast, watch};
use tokio::task::JoinHandle;

use super::install::InstallSettings;
use crate::ssh::SshConn;

/// The `conch-server` binary for `MemTransport` sessions.
pub const MEM_SERVER_ENV: &str = "HUT_REMOTE_MEM_SERVER";
/// The `$HOME` `MemTransport` sessions run in.
pub const MEM_HOME_ENV: &str = "HUT_REMOTE_MEM_HOME";
/// Ping interval and ping timeout, in ms (Zed: 5000 each).
pub const HEARTBEAT_ENV: &str = "HUT_REMOTE_HEARTBEAT_MS";
/// How long one reconnect attempt may take, in ms (Zed: 30000).
pub const RECONNECT_TIMEOUT_ENV: &str = "HUT_REMOTE_RECONNECT_TIMEOUT_MS";
/// The first background retry after the reconnect attempts ran out, in ms
/// (30000, doubling to 5 min).
pub const BACKGROUND_RETRY_ENV: &str = "HUT_REMOTE_BACKGROUND_RETRY_MS";

/// App-log lines about the host "Copy diagnostics" appends (#17).
const DIAGNOSTIC_LOG_LINES: usize = 200;

/// Server log lines kept per session for "Show server log". The daemon's
/// log file keeps everything; this is what the incident message can show.
const LOG_LINES: usize = 2000;

/// The largest file a drop sends inside its placing request; larger ones
/// are staged on the host first.
const DROP_INLINE_FILE_MAX: u64 = 1024 * 1024;

/// The most file contents one placing request carries in all: past this,
/// even small files are staged, so the request stays well inside a
/// `MAX_FRAME_LEN` frame after base64 grows it by a third.
const DROP_INLINE_MAX: u64 = 16 * 1024 * 1024;

/// One staged piece of a dropped file: small enough that a piece in flight
/// costs little memory and its frame fits easily, large enough that a
/// 100 ms link spends its time sending rather than waiting.
const DROP_PART_LEN: u64 = 8 * 1024 * 1024;

// Every request a drop sends fits a frame with room to spare: base64 grows
// the contents by a third, and the rest of the request needs room too.
// (Two asserts: clippy reads `a && b` over constants as `b` having no effect.)
const _: () = assert!(DROP_INLINE_MAX * 2 <= MAX_FRAME_LEN as u64);
const _: () = assert!(DROP_PART_LEN * 2 <= MAX_FRAME_LEN as u64);

/// Request timeouts in a row, with nothing answered in between, after which
/// the daemon is taken for wedged (`remote://timeout`'s `wedged`): its
/// heartbeat is fine, but its handlers are stuck, and only a fresh daemon
/// (Restart server) frees them (#4). The client's: its timeout errors name
/// `Remedy::RestartServer` from the same count.
pub use hut_client::WEDGED_TIMEOUTS;

/// How long a command waits for a first connect in flight before it fails
/// `Transient` "still connecting" (#12). Long enough for a first install
/// over a slow uplink, so the commands a window sends at launch wait for
/// the server rather than fail; short of the client's 10 min install
/// limit, so a connect wedged in an install or a probe can't hold every
/// command for that long. Retry never waits on it: it replaces the connect.
const GATE_WAIT: Duration = Duration::from_secs(120);

/// Take `m` even if a thread panicked holding it (#13). Every lock here
/// guards plain bookkeeping that a panic can't leave half-written in a way
/// worse than losing the session: a poisoned `sessions` or `events` used to
/// make every later `pump`, `state` and command panic in turn, and the
/// pumper task die with no word, so the chip froze until an app restart.
/// hut-client takes its own locks the same way.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock_unpoisoned()
}

/// Makes the transport a conn's session runs over.
pub type TransportFor = Arc<dyn Fn(&SshConn) -> Arc<dyn Transport> + Send + Sync>;

/// Emits an app event (`remote://state`, ...) to every window.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Produces the "Copy diagnostics" report for a conn (`th remote doctor`'s
/// text). Blocking: it runs every stage of a connection.
pub type Diagnose = Arc<dyn Fn(&SshConn) -> String + Send + Sync>;

/// The recovery timers, with the test hooks of the module comment applied.
pub(crate) fn timing_from_env() -> Timing {
    let ms = |key: &str| std::env::var(key).ok().and_then(|v| v.parse::<u64>().ok()).map(Duration::from_millis);
    let mut timing = Timing::default();
    if let Some(heartbeat) = ms(HEARTBEAT_ENV) {
        timing.heartbeat_interval = heartbeat;
        timing.heartbeat_timeout = heartbeat;
    }
    if let Some(reconnect) = ms(RECONNECT_TIMEOUT_ENV) {
        timing.reconnect_timeout = reconnect;
    }
    if let Some(retry) = ms(BACKGROUND_RETRY_ENV) {
        timing.background_retry = retry;
    }
    timing
}

/// The app's sessions: SSH conns over `SshTransport` (installing with the
/// settings the window sent with `remote_settings`), or over `MemTransport`
/// when `HUT_REMOTE_MEM_SERVER` is set. Events go to every window.
pub fn for_app(app: tauri::AppHandle) -> Sessions {
    let timing = timing_from_env();
    let settings = Arc::new(InstallSettings::default());
    let tailnet = Arc::new(super::tailnet::TailnetHosts::load({
        use tauri::Manager;
        app.path().app_config_dir().unwrap_or_default().join(super::tailnet::FILE)
    }));
    let this_mac = Arc::new(super::this_mac::ThisMac::load({
        use tauri::Manager;
        app.path().app_config_dir().unwrap_or_default().join(super::this_mac::FILE)
    }));
    let transport_for: TransportFor = match std::env::var_os(MEM_SERVER_ENV) {
        Some(bin) => {
            let home = std::env::var_os(MEM_HOME_ENV).or_else(|| std::env::var_os("HOME")).unwrap_or_default();
            let (bin, home) = (PathBuf::from(bin), PathBuf::from(home));
            Arc::new(move |conn: &SshConn| {
                Arc::new(MemTransport::new(bin.clone(), home.clone(), mem_identifier(conn, &home))) as Arc<dyn Transport>
            })
        }
        // SSH, or the host's tailnet listener first when this device has
        // a record for it (#66, `tailnet`): read at every attempt, so
        // turning it on or off applies from the next one.
        None => {
            let (app, settings, hosts) = (app.clone(), settings.clone(), tailnet.clone());
            let (this_mac, key) = (this_mac.clone(), super::this_mac::app_key());
            Arc::new(move |conn: &SshConn| {
                if super::this_mac::is(conn) {
                    let link = super::this_mac::ThisMacTransport { record: this_mac.clone(), key: key.clone() };
                    return Arc::new(link) as Arc<dyn Transport>;
                }
                let transport = super::transport::SshTransport::new(
                    app.clone(),
                    conn.clone(),
                    identifier(conn),
                    settings.clone(),
                )
                .with_reconnect_timeout(timing.reconnect_timeout);
                let ssh = Arc::new(transport) as Arc<dyn Transport>;
                let target = super::tailnet::target_for(hosts.clone(), conn.clone());
                Arc::new(hut_client::tailnet::Preferred::new(target, Some(ssh))) as Arc<dyn Transport>
            })
        }
    };
    let events = app.clone();
    let emit: Emit = Arc::new(move |name: &str, payload: Value| crate::web::emit_all(&events, name, payload));
    let mut sessions = Sessions::new(transport_for, emit)
        .with_timing(timing)
        .with_install_settings(settings)
        .with_tailnet_hosts(tailnet)
        .with_this_mac(this_mac);
    if std::env::var_os(MEM_SERVER_ENV).is_none() {
        // The doctor runs with the options the workspace's install would.
        let settings = sessions.install_settings().clone();
        let diagnose: Diagnose = Arc::new(move |conn: &SshConn| {
            use tauri::Manager;
            // The doctor's stages are SSH's.
            if super::this_mac::is(conn) {
                return "This Mac: reached over its own encrypted link, never SSH\n".into();
            }
            let ssh = app.state::<crate::ssh::SshManager>();
            doctor_text(&super::doctor::run(&ssh, conn, &settings.options(conn)))
        });
        sessions = sessions.with_diagnose(diagnose);
    }
    sessions
}

/// The doctor report as the text "Copy diagnostics" puts on the clipboard:
/// one line per check, the failure's error under it.
fn doctor_text(report: &super::doctor::Report) -> String {
    let mut out = String::new();
    for row in &report.checks {
        match &row.error {
            None => out.push_str(&format!("{:<10} pass\n", row.check.name())),
            Some(err) => {
                out.push_str(&format!("{:<10} fail  {}\n", row.check.name(), err.detail));
                out.push_str(&format!("{:>10}  {}\n", "", serde_json::to_string(err).unwrap_or_default()));
            }
        }
    }
    if let Some(holders) = report.holders_text() {
        out.push_str(&format!("{:<10} {holders}\n", "holders"));
    }
    if let Some(daemon) = report.daemon_text() {
        out.push_str(&format!("{:<10} {daemon}\n", "daemon"));
    }
    if let Some(tailnet) = report.tailnet_text() {
        out.push_str(&format!("{:<10} {tailnet}\n", "tailnet"));
    }
    out
}

/// Every remote workspace's session, keyed by its `SshConn`.
pub struct Sessions {
    transport_for: TransportFor,
    emit: Emit,
    timing: Timing,
    diagnose: Option<Diagnose>,
    settings: Arc<InstallSettings>,
    /// Each host's tailnet listener, for the hosts this device reaches
    /// over Tailscale too (#66).
    tailnet: Arc<super::tailnet::TailnetHosts>,
    this_mac: Arc<super::this_mac::ThisMac>,
    sessions: Mutex<HashMap<SshConn, Arc<Session>>>,
    /// How long a command waits on a first connect ([`GATE_WAIT`]).
    gate_wait: Duration,
    /// Shared with each session's event hook, which drops an install's
    /// record when the install ends.
    routes: Arc<Mutex<Companions>>,
    /// A window of the app has focus (`set_foreground`), for sessions made
    /// later as well as those running.
    foreground: AtomicBool,
}

/// Where the conn-less companions go: the host of what each one acts on,
/// recorded when that was routed. A local target is recorded by
/// its absence, so its companions stay in the app. A record goes with what
/// it follows: a client's with the client ([`Sessions::release_client`]),
/// an anchor's with its unwatch, an install's when it is cancelled or ends,
/// and a release once it has run.
#[derive(Default)]
struct Companions {
    /// Each web client's tree watch (`fs_watch`), for its `fs_unwatch` and
    /// a conn-less `fs_watch_files`. Kept past an unwatch: the open files of
    /// a tree on a host are still on that host.
    trees: HashMap<String, SshConn>,
    /// Each web client's open-file set (`fs_watch_files`), so a set that
    /// moves elsewhere is cleared on the host it left.
    files: HashMap<String, SshConn>,
    /// Each `watch_worktrees` anchor, for its `unwatch_worktrees`.
    anchors: HashMap<String, SshConn>,
    /// Each running `lsp_install_start` id, for its `lsp_install_cancel`.
    installs: HashMap<String, SshConn>,
    /// A client's watches being let go of on a host its tree or open files
    /// left, or on every host once the client is gone (`Sessions::release`),
    /// by client and host: a watch sent there again waits for it, so the
    /// late unwatch can't undo the new watch. Finished ones are pruned as
    /// new ones start.
    releasing: HashMap<(String, SshConn), JoinHandle<()>>,
}

/// Record `key`'s target: `conn` for a host, nothing for the app.
fn remember(map: &mut HashMap<String, SshConn>, key: Option<&str>, conn: &Option<SshConn>) {
    let Some(key) = key else { return };
    match conn {
        Some(conn) => map.insert(key.to_string(), conn.clone()),
        None => map.remove(key),
    };
}

/// The SSH workspace a command's `conn` names (`{host, user?, port?}`); a
/// local (null or absent) conn names none.
fn ssh_conn(args: &Value) -> Option<SshConn> {
    let conn = args.get("conn").filter(|c| c.get("host").is_some())?;
    serde_json::from_value(conn.clone()).ok()
}

/// The request that lets go of a client's tree watch (`fs_unwatch`) or its
/// open files (`fs_watch_files` with none).
fn unwatch(cmd: &'static str) -> (&'static str, Value) {
    let args = if cmd == "fs_watch_files" { json!({ "paths": [] }) } else { json!({}) };
    (cmd, args)
}

impl Sessions {
    pub fn new(transport_for: TransportFor, emit: Emit) -> Self {
        Self {
            transport_for,
            emit,
            timing: Timing::default(),
            diagnose: None,
            settings: Arc::default(),
            tailnet: Arc::default(),
            this_mac: Arc::default(),
            sessions: Mutex::default(),
            gate_wait: GATE_WAIT,
            routes: Arc::default(),
            foreground: AtomicBool::new(false),
        }
    }

    /// Let a command wait `wait` for a first connect in flight instead of
    /// [`GATE_WAIT`].
    #[cfg(test)]
    pub fn with_gate_wait(mut self, wait: Duration) -> Self {
        self.gate_wait = wait;
        self
    }

    /// Run sessions with `timing` instead of Zed's timers.
    pub fn with_timing(mut self, timing: Timing) -> Self {
        self.timing = timing;
        self
    }

    /// What `CopyDiagnostics` runs (without one, it reports the session's
    /// own state).
    pub fn with_diagnose(mut self, diagnose: Diagnose) -> Self {
        self.diagnose = Some(diagnose);
        self
    }

    /// Keep the install settings in `settings`, the store the transports
    /// read theirs from.
    pub fn with_install_settings(mut self, settings: Arc<InstallSettings>) -> Self {
        self.settings = settings;
        self
    }

    /// Keep the hosts' tailnet records in `hosts`, the store the
    /// transports read theirs from.
    pub fn with_tailnet_hosts(mut self, hosts: Arc<super::tailnet::TailnetHosts>) -> Self {
        self.tailnet = hosts;
        self
    }

    /// Keep This Mac's record in `this_mac`, the store its transport reads.
    pub fn with_this_mac(mut self, this_mac: Arc<super::this_mac::ThisMac>) -> Self {
        self.this_mac = this_mac;
        self
    }

    /// This Mac's record (`this_mac`).
    pub fn this_mac(&self) -> &Arc<super::this_mac::ThisMac> {
        &self.this_mac
    }

    /// The hosts' tailnet records (`remote_tailnet`).
    pub fn tailnet_hosts(&self) -> &Arc<super::tailnet::TailnetHosts> {
        &self.tailnet
    }

    /// The install settings: the window's, and what remedies asked for.
    pub fn install_settings(&self) -> &Arc<InstallSettings> {
        &self.settings
    }

    /// The Mac woke from sleep: every session retries now if disconnected,
    /// with its reconnect budget and background backoff reset, and a
    /// connected one has its link checked with a ping.
    pub fn on_wake(&self) {
        let sessions = self.all();
        tracing::info!(sessions = sessions.len(), "wake: retrying the remote workspaces that are down");
        for session in sessions {
            session.client.on_wake();
            session.after_wake("wake");
        }
    }

    /// Network reachability changed: the same as a wake.
    pub fn on_network_change(&self) {
        let sessions = self.all();
        tracing::info!(sessions = sessions.len(), "network change: retrying the remote workspaces that are down");
        for session in sessions {
            session.client.on_network_change();
            session.after_wake("network change");
        }
    }

    /// The app came to the front or went behind (window focus): every
    /// session's heartbeat gives up on a silent link after three misses in
    /// front, five behind (#14).
    pub fn set_foreground(&self, foreground: bool) {
        if self.foreground.swap(foreground, Ordering::Relaxed) == foreground {
            return;
        }
        tracing::debug!(foreground, "app focus");
        for session in self.all() {
            session.client.set_foreground(foreground);
        }
    }

    fn all(&self) -> Vec<Arc<Session>> {
        lock(&self.sessions).values().cloned().collect()
    }

    /// `conn`'s session, made (not connected) if it has none yet. Its
    /// client hands the server's events to the window (as `conn` relays
    /// them) and gives a fresh daemon the registrations it had.
    fn session(&self, conn: &SshConn) -> Arc<Session> {
        let mut sessions = lock(&self.sessions);
        sessions
            .entry(conn.clone())
            .or_insert_with(|| {
                let mut config = ClientConfig::new(identifier(conn));
                config.timing = self.timing;
                // The log lines come through `subscribe_logs` instead (the
                // pumper's), so a fresh daemon's backlog can't push a
                // `State` change out of the event queue (#16).
                config.server_log_events = false;
                let client = Arc::new(RemoteClient::new((self.transport_for)(conn), config));
                client.set_foreground(self.foreground.load(Ordering::Relaxed));
                client.set_rehydrator(Arc::new(rehydrate));
                let emit = self.install_hook(conn);
                // The host's holder panes follow the link, and get the
                // `term.*` it pushes (remote::term). A phone's panes on an
                // SSH host keep to their own channels; This Mac's have none.
                let carries = cfg!(desktop) || super::this_mac::is(conn);
                let emit = if carries { super::term::watch(conn, &client, emit) } else { emit };
                let emit = if super::this_mac::is(conn) { super::this_mac::watch(self.this_mac.clone(), &client, emit) } else { emit };
                let relay = relay(conn, emit.clone());
                let relay = if carries { super::term::tap(conn, relay) } else { relay };
                client.set_event_sink(relay.clone());
                Session::start(conn_json(conn), client, emit, relay, self.gate_wait)
            })
            .clone()
    }

    /// The app's emit for `conn`'s session, dropping an install's record
    /// once its `lsp://install` says it is done or failed: there is nothing
    /// left for a cancel to reach.
    fn install_hook(&self, conn: &SshConn) -> Emit {
        let (emit, routes, conn) = (self.emit.clone(), Arc::downgrade(&self.routes), conn.clone());
        Arc::new(move |name: &str, payload: Value| {
            let ended = name == "lsp://install" && matches!(payload["state"].as_str(), Some("done" | "failed"));
            if let (true, Some(routes), Some(id)) = (ended, routes.upgrade(), payload["id"].as_str()) {
                let mut routes = lock(&routes);
                if routes.installs.get(id) == Some(&conn) {
                    routes.installs.remove(id);
                }
            }
            emit(name, payload)
        })
    }

    /// `conn`'s session, created and connected by the first caller; every
    /// concurrent caller waits for that one, for [`GATE_WAIT`] at most. A
    /// failed first connect leaves the session `disconnected` with its
    /// incident until a `Retry`, a wake or a network change (or, for a
    /// `Transient` failure, the client's own background retry).
    pub async fn client(&self, conn: &SshConn) -> Result<Arc<RemoteClient>, RemoteError> {
        let session = self.session(conn);
        session.ensure_connected().await?;
        Ok(session.client.clone())
    }

    /// Run a routed command on `conn`'s session, with the app's result and
    /// error shapes (see the module comment).
    pub async fn call(&self, conn: &SshConn, cmd: &str, args: Value) -> Result<Value, String> {
        let (mut args, reply, drop) = prepare(cmd, args).await?;
        let client = self.client(conn).await.map_err(|e| unavailable(&e))?;
        if let Some(drop) = drop {
            send_drop(&client, drop, &mut args).await?;
        }
        // What the command holds open or lets go of is in the registry
        // before it goes out, so a daemon that dies with it unanswered is
        // replaced by one given exactly what was last asked, and a release
        // that forgets it meanwhile is never undone by its late answer.
        let undo = hold(cmd, &args).map(|held| held.apply(&client));
        let mut outcome = client.request(cmd, args).await;
        // A registration is idempotent, so one the daemon may not have seen
        // is asked again instead of checked.
        if undo.is_some() {
            if let Ok(Outcome::Unverified { cmd, args }) = outcome {
                outcome = client.request(&cmd, args).await;
            }
        }
        match outcome {
            Ok(Outcome::Done(v)) => Ok(reply.shape(v)),
            Ok(Outcome::Unverified { cmd, args }) => verify(&client, &cmd, &args).await,
            Err(RequestError::Remote { message }) => {
                if let Some(undo) = undo {
                    undo.run(&client);
                }
                Err(message)
            }
            Err(RequestError::Disconnected { error, .. }) => Err(unavailable(&error)),
            // Not a link that is down: the daemon has the request and may
            // still finish it, so it is neither undone (a registration's
            // intent stays, for a fresh daemon) nor verified (a mutation
            // checked now could still land after the check).
            Err(RequestError::TimedOut { error }) => Err(timed_out(&error)),
        }
    }

    /// [`Sessions::call`] on behalf of web client `client` (the GUI's
    /// `crate::gui_client_id` of its window, or a browser tab's id): what the server keeps
    /// per subscriber is kept under `client` ([`session_args`]).
    ///
    /// The record a companion was routed by goes once the companion runs:
    /// an anchor's with its `unwatch_worktrees`, an install's with its
    /// `lsp_install_cancel` (both routings of a webview invoke are done by
    /// then).
    pub async fn call_as(&self, client: &str, conn: &SshConn, cmd: &str, args: Value) -> Result<Value, String> {
        let key = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string);
        let releasing = {
            let mut routes = lock(&self.routes);
            let (records, id) = match cmd {
                "unwatch_worktrees" => (Some(&mut routes.anchors), key("anchorId")),
                "lsp_install_cancel" => (Some(&mut routes.installs), key("id")),
                _ => (None, None),
            };
            if let (Some(records), Some(id)) = (records, id) {
                if records.get(&id) == Some(conn) {
                    records.remove(&id);
                }
            }
            match cmd {
                "fs_watch" | "fs_watch_files" => routes.releasing.remove(&(client.to_string(), conn.clone())),
                _ => None,
            }
        };
        if let Some(release) = releasing {
            let _ = release.await;
        }
        self.call(conn, cmd, session_args(client, cmd, args)).await
    }

    /// The SSH workspace whose session runs `cmd` for web client `client`,
    /// or `None` when no session does (a local `conn`, an SSH terminal, a
    /// command no capability serves). A command with a `conn` goes where its `conn`
    /// says when [`routes_through_server`], and so
    /// does an `fs_watch_files` that names its paths' `conn` (the editor
    /// sends its local tabs with `conn: null`). The conn-less companions of
    /// a watch or an install go to the host that watch or install lives on,
    /// as recorded when it was routed: `fs_unwatch` and a conn-less
    /// `fs_watch_files` follow `client`'s tree watch (`fs_watch`),
    /// `unwatch_worktrees` its `anchorId`'s `watch_worktrees`, and
    /// `lsp_install_cancel` its `id`'s `lsp_install_start`.
    ///
    /// A client's tree watch or open-file set that goes anywhere but the
    /// host it was on is let go of there ([`Sessions::release`]).
    pub fn route(&self, client: &str, cmd: &str, args: &Value) -> Option<SshConn> {
        // Reading a record never consumes it, and routing the same command
        // again releases nothing: the webview's invokes are routed twice
        // (`take_remote_invoke`, then `dispatch`).
        let key = |k: &str| args.get(k).and_then(Value::as_str);
        let mut routes = lock(&self.routes);
        match cmd {
            "fs_unwatch" => return routes.trees.get(client).cloned(),
            "unwatch_worktrees" => return key("anchorId").and_then(|k| routes.anchors.get(k).cloned()),
            "lsp_install_cancel" => return key("id").and_then(|k| routes.installs.get(k).cloned()),
            "fs_watch_files" => {
                let conn = match args.get("conn") {
                    Some(_) => ssh_conn(args),
                    None => routes.trees.get(client).cloned(),
                };
                let left = routes.files.get(client).filter(|&was| Some(was) != conn.as_ref()).cloned();
                remember(&mut routes.files, Some(client), &conn);
                if let Some(left) = left {
                    self.release(&mut routes, client, &left, vec![unwatch("fs_watch_files")]);
                }
                return conn;
            }
            _ => {}
        }
        if !routes_through_server(cmd) {
            return None;
        }
        let conn = ssh_conn(args);
        match cmd {
            "fs_watch" => {
                let left = routes.trees.get(client).filter(|&was| Some(was) != conn.as_ref()).cloned();
                remember(&mut routes.trees, Some(client), &conn);
                if let Some(left) = left {
                    // Open files that followed the tree there go with it.
                    let mut requests = vec![unwatch("fs_unwatch")];
                    if routes.files.get(client) == Some(&left) {
                        routes.files.remove(client);
                        requests.push(unwatch("fs_watch_files"));
                    }
                    self.release(&mut routes, client, &left, requests);
                }
            }
            "watch_worktrees" => remember(&mut routes.anchors, key("anchorId"), &conn),
            "lsp_install_start" => remember(&mut routes.installs, key("id"), &conn),
            _ => {}
        }
        conn
    }

    /// Web client `client` is gone for good (its grace ran out, or the web
    /// surface closed): let go of everything it had a host hold for it, its
    /// tree, its open files and its status watches, on every host
    /// ([`Sessions::release`]), and drop its records, so its companions
    /// route nowhere. What it had the app itself watch is
    /// `crate::tree_release_client`'s.
    pub fn release_client(&self, client: &str) {
        let mut routes = lock(&self.routes);
        let tree = routes.trees.remove(client);
        let files = routes.files.remove(client);
        let sessions: Vec<(SshConn, Arc<Session>)> =
            lock(&self.sessions).iter().map(|(c, s)| (c.clone(), s.clone())).collect();
        for (conn, session) in sessions {
            // The intents name what the host holds for the client; the
            // records catch a watch still on its way there.
            let held: Vec<Intent> =
                session.client.intents().into_iter().filter(|i| i.payload["clientId"] == client).collect();
            let holds = |kind: &str| held.iter().any(|i| i.kind == kind);
            let mut requests = Vec::new();
            if tree.as_ref() == Some(&conn) || holds("fs_watch") {
                requests.push(unwatch("fs_unwatch"));
            }
            if files.as_ref() == Some(&conn) || holds("fs_watch_files") {
                requests.push(unwatch("fs_watch_files"));
            }
            for status in held.iter().filter(|i| i.kind == "git_status_watch") {
                requests.push(("git_status_unwatch", json!({ "root": status.payload["root"] })));
            }
            if !requests.is_empty() {
                self.release(&mut routes, client, &conn, requests);
            }
        }
    }

    /// [`Sessions::release_client`] for every client `keep` refuses (all but
    /// the GUI windows'): the web surface closed, and its browser tabs with it.
    pub fn release_clients_except(&self, keep: impl Fn(&str) -> bool) {
        let mut clients: Vec<String> = {
            let routes = lock(&self.routes);
            routes.trees.keys().chain(routes.files.keys()).cloned().collect()
        };
        for session in self.all() {
            let intents = session.client.intents();
            clients.extend(intents.iter().filter_map(|i| i.payload["clientId"].as_str().map(str::to_string)));
        }
        clients.sort();
        clients.dedup();
        for client in clients.iter().filter(|c| !keep(c)) {
            self.release_client(client);
        }
    }

    /// Let go of `client`'s watches on host `left`, which its tree or open
    /// files just moved off, or which it had them on when it went:
    /// `requests` are the unwatches (`fs_unwatch`, `fs_watch_files` with no
    /// paths, `git_status_unwatch`), without the `clientId` this adds. Their
    /// intents are forgotten now, so a fresh daemon there is never given
    /// them back, and the requests go out in the background, in order,
    /// after any earlier release there. A host with no session never had
    /// them.
    fn release(&self, routes: &mut Companions, client: &str, left: &SshConn, requests: Vec<(&'static str, Value)>) {
        let Some(session) = lock(&self.sessions).get(left).cloned() else { return };
        let requests: Vec<(&'static str, Value)> =
            requests.into_iter().map(|(cmd, args)| (cmd, session_args(client, cmd, args))).collect();
        for (cmd, args) in &requests {
            if let Some(Hold::Forget(key)) = hold(cmd, args) {
                session.client.forget_intent(&key);
            }
        }
        routes.releasing.retain(|_, release| !release.is_finished());
        let key = (client.to_string(), left.clone());
        let earlier = routes.releasing.remove(&key);
        let client = session.client.clone();
        let task = session.runtime.spawn(async move {
            if let Some(earlier) = earlier {
                let _ = earlier.await;
            }
            for (cmd, args) in requests {
                let _ = client.request(cmd, args).await;
            }
        });
        routes.releasing.insert(key, task);
    }

    /// The `remote_state` object for `conn`.
    pub fn state(&self, conn: &SshConn) -> Value {
        let session = lock(&self.sessions).get(conn).cloned();
        match session {
            Some(session) => {
                session.pump();
                lock(&session.view).payload(&session.conn_json)
            }
            // Nothing has been asked of the host yet.
            None => json!({ "conn": conn_json(conn), "state": "idle" }),
        }
    }

    /// Run the remedy named `remedy` (a `hut_proto::Remedy` in its wire form,
    /// `retry`, or by its variant name, `Retry`) for `conn`: `Retry` starts
    /// a new round of attempts (replacing a first connect in flight,
    /// dropping a `Connected` link), `RestartServer` (`restart_server`)
    /// replaces the daemon with a fresh one (or, while another client holds
    /// a session in it, only our session: #54), `ReinstallServer` and
    /// `UploadInsteadOfDownload` do too after discarding the verified binary
    /// (the latter installing by upload from then on), `ShowServerLog`
    /// answers the daemon's log lines, `CopyDiagnostics` the doctor report,
    /// `CopyInstallCommand` the install command of the failed install.
    pub async fn remedy(&self, conn: &SshConn, remedy: &str) -> Result<Value, String> {
        tracing::info!(host = %conn.host, remedy, "remedy");
        let Some(parsed) = parse_remedy(remedy) else { return Err(format!("unknown remedy: {remedy}")) };
        match parsed {
            Remedy::RestartServer => {
                let action = self.session(conn).restart();
                Ok(json!({ "action": action }))
            }
            Remedy::Retry => {
                let action = self.session(conn).retry("retry");
                Ok(json!({ "action": action }))
            }
            // What comes before the Retry an install remedy implies.
            Remedy::ReinstallServer | Remedy::UploadInsteadOfDownload => {
                if parsed == Remedy::ReinstallServer {
                    self.settings.reinstall(conn);
                } else {
                    self.settings.force_upload(conn);
                }
                let action = self.session(conn).retry(&format!("{parsed:?}"));
                Ok(json!({ "action": action }))
            }
            Remedy::ShowServerLog => {
                let session = self.session(conn);
                session.pump();
                session.drain_logs();
                let log = lock(&session.log);
                Ok(json!(log.iter().map(String::as_str).collect::<Vec<_>>().join("\n")))
            }
            // The doctor's report, then the session as it stands (what
            // the link is doing, what is outstanding) and the app log's
            // lines about the host: what the client was waiting on (#17).
            Remedy::CopyDiagnostics => {
                let mut text = match &self.diagnose {
                    Some(diagnose) => {
                        let (diagnose, conn) = (diagnose.clone(), conn.clone());
                        tokio::task::spawn_blocking(move || diagnose(&conn)).await.map_err(|e| e.to_string())?
                    }
                    None => String::new(),
                };
                text.push_str(&self.diagnostics(conn));
                Ok(json!(text))
            }
            // The install command the failed install composed (install.rs
            // puts it in the error's detail); the window copies it.
            Remedy::CopyInstallCommand => {
                let session = self.session(conn);
                session.pump();
                let view = lock(&session.view);
                match &view.error {
                    Some(err) if err.remedy == Remedy::CopyInstallCommand && !err.detail.is_empty() => Ok(json!(err.detail)),
                    _ => Err(format!("no install command: {} has no failed install to copy one from", conn.host)),
                }
            }
            // Remedies the frontend carries out itself: it asks the user for
            // the dir (then sends `remote_settings` and runs `Retry`), and it
            // owns the terminals.
            Remedy::SetServerDirectory | Remedy::OpenTerminalOnHost => {
                Err(format!("{remedy} is carried out by the window, not the app"))
            }
        }
    }
}

impl Sessions {
    /// The session part of "Copy diagnostics": its link state and what it
    /// has outstanding, then the last [`DIAGNOSTIC_LOG_LINES`] app-log lines
    /// about `conn` (by host, and by the workspace id hut-client logs).
    fn diagnostics(&self, conn: &SshConn) -> String {
        let mut out = String::from("\n--- conch-server session ---\n");
        out.push_str(&format!("chip      {}\n", self.state(conn)));
        if let Some(session) = lock(&self.sessions).get(conn).cloned() {
            let client = &session.client;
            let first = lock(&session.first);
            out.push_str(&format!("link      {:?}\n", client.state()));
            if let Some(error) = client.error() {
                out.push_str(&format!("error     {}\n", serde_json::to_string(&error).unwrap_or_default()));
            }
            out.push_str(&format!("connected {}\n", client.negotiated().is_some()));
            out.push_str(&format!(
                "first     tried={} attempts={} in_flight={}\n",
                first.tried,
                first.started,
                first.running.is_some()
            ));
            out.push_str(&format!("unacked   {}\n", client.unacked()));
            // What it is waiting on, and for how long (#17): a count alone
            // can't tell one hung `git_status` from a queue behind it.
            let outstanding = client.outstanding();
            out.push_str(&format!("pending   {}\n", outstanding.len()));
            for r in &outstanding {
                let wire = r.wire_id.map_or_else(|| "queued".to_string(), |id| format!("#{id}"));
                out.push_str(&format!("          {:>8.1}s  {:<8} {}\n", r.age.as_secs_f64(), wire, r.cmd));
            }
            out.push_str(&format!("timeouts  {} in a row\n", client.request_timeouts()));
            out.push_str(&format!("intents   {}\n", client.intents().len()));
        }
        let fields = [format!("host={}", conn.host), format!("workspace={}", identifier(conn))];
        let lines = crate::applog::tail_matching(&fields, DIAGNOSTIC_LOG_LINES);
        out.push_str(&format!("\n--- app log, last {} lines about {} ---\n", lines.len(), conn.host));
        for line in lines {
            out.push_str(&line);
            out.push('\n');
        }
        out
    }

    /// The window's own commands, `remote_state`, `remote_settings` and
    /// `remote_remedy`, from their JSON args: the one reading of them both
    /// the webview's invoke handler and the web dispatch use, so the two
    /// can't drift apart. `None` for any other command.
    pub async fn window_command(&self, cmd: &str, args: &Value) -> Option<Result<Value, String>> {
        fn arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
            serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null)).map_err(|e| format!("bad arg {key}: {e}"))
        }
        Some(match cmd {
            "remote_state" => arg(args, "conn").map(|conn: SshConn| self.state(&conn)),
            // A field left out keeps its setting; a null or empty `serverDir`
            // unsets it. `remoteDirect` is `remote.direct`.
            "remote_settings" => (|| {
                let upload: Option<bool> = arg(args, "uploadBinaryOverSsh")?;
                let direct: Option<bool> = arg(args, "remoteDirect")?;
                let dir: Option<Option<String>> = match args.get("serverDir") {
                    Some(v) => Some(arg::<Option<String>>(&json!({ "d": v }), "d").map_err(|_| format!("bad arg serverDir: {v}"))?),
                    None => None,
                };
                self.settings.update(|opts| {
                    if let Some(upload) = upload {
                        opts.upload_binary_over_ssh = upload;
                    }
                    if let Some(dir) = dir {
                        opts.server_dir = dir.filter(|d| !d.trim().is_empty());
                    }
                    if let Some(direct) = direct {
                        opts.remote_direct = direct;
                    }
                });
                Ok(Value::Null)
            })(),
            // `serverDir`, when sent, is the setting as the window has it
            // now: a Retry right after "Set server directory…" must install
            // there even if it outran the `remote_settings` update.
            "remote_remedy" => match (arg::<SshConn>(args, "conn"), arg::<String>(args, "remedy"), arg::<Option<String>>(args, "serverDir")) {
                (Ok(conn), Ok(remedy), Ok(dir)) => {
                    if let Some(dir) = dir.filter(|d| !d.trim().is_empty()) {
                        self.settings.update(|opts| opts.server_dir = Some(dir));
                    }
                    self.remedy(&conn, &remedy).await
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => Err(e),
            },
            _ => return None,
        })
    }
}

/// A remedy as the window names it: the `Remedy` wire form the incident
/// carries (`retry`, `copy_install_command`, ...), or its variant name
/// (`Retry`, ...).
fn parse_remedy(name: &str) -> Option<Remedy> {
    if let Ok(r) = serde_json::from_value(json!(name)) {
        return Some(r);
    }
    let snake: String = name
        .chars()
        .enumerate()
        .flat_map(|(i, c)| {
            let sep = (i > 0 && c.is_ascii_uppercase()).then_some('_');
            sep.into_iter().chain(std::iter::once(c.to_ascii_lowercase()))
        })
        .collect();
    serde_json::from_value(json!(snake)).ok().filter(|r| format!("{r:?}") == name)
}

/// The JSON args of a webview invoke.
fn invoke_args(request: &tauri::ipc::Request<'_>) -> Value {
    match request.body() {
        tauri::ipc::InvokeBody::Json(v) => v.clone(),
        _ => Value::Null,
    }
}

/// `remote_state {conn}`: the workspace chip's state object.
#[tauri::command]
pub async fn remote_state(sessions: tauri::State<'_, Sessions>, request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    sessions.window_command("remote_state", &invoke_args(&request)).await.expect("a window command")
}

/// `remote_settings {uploadBinaryOverSsh?, serverDir?}`: the window's
/// `remote.*` settings.
#[tauri::command]
pub async fn remote_settings(sessions: tauri::State<'_, Sessions>, request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    sessions.window_command("remote_settings", &invoke_args(&request)).await.expect("a window command")
}

/// `remote_remedy {conn, remedy, serverDir?}`: run a remedy button's action.
#[tauri::command]
pub async fn remote_remedy(sessions: tauri::State<'_, Sessions>, request: tauri::ipc::Request<'_>) -> Result<Value, String> {
    sessions.window_command("remote_remedy", &invoke_args(&request)).await.expect("a window command")
}

/// One workspace's `RemoteClient` and what the app shows of it.
struct Session {
    conn_json: Value,
    /// The conn's `host`, for the app log's lines about this session.
    host: String,
    client: Arc<RemoteClient>,
    /// Where the first connect stands. Never held across one: a connect
    /// runs on a task of its own, so a Retry can replace one that is stuck
    /// instead of queueing behind it (#12).
    first: Mutex<First>,
    /// Bumped each time a first connect ends: what a command waiting for
    /// one waits on.
    settled: watch::Sender<u64>,
    /// How long a command waits for a first connect ([`GATE_WAIT`]).
    gate_wait: Duration,
    /// The client's events, handled in order by `pump`.
    events: Mutex<broadcast::Receiver<ClientEvent>>,
    /// Held while `pump` handles events: one pump at a time, so they are
    /// handled in the order they came. Separate from `events`, which is
    /// held only to take the next one, never across the `emit` a handler
    /// makes (#13): a panicking or re-entrant window callback can't poison
    /// or deadlock the queue itself.
    handling: Mutex<()>,
    view: Mutex<View>,
    /// The daemon's log lines as they come (`RemoteClient::subscribe_logs`),
    /// moved into `log` by `drain_logs`.
    logs: Mutex<broadcast::Receiver<String>>,
    log: Mutex<VecDeque<String>>,
    emit: Emit,
    /// Re-emits what the server pushed, as the session's key relays it
    /// ([`relay`]); also the client's event sink.
    relay: Emit,
    /// Pumps the events as they come, for the changes nobody asks about
    /// (a reconnect in the background).
    pumper: Mutex<Option<JoinHandle<()>>>,
    /// The runtime the session was made on, for work started from outside
    /// one (the wake and network-change observers' threads).
    runtime: tokio::runtime::Handle,
}

/// Where a session's first connect stands. Whether one ever succeeded is
/// the client's to say (`RemoteClient::negotiated`), never a flag here: the
/// client retries a `Transient` failure in the background and can reach
/// `Connected` on its own, which a flag set by our own connect would miss
/// (#11).
#[derive(Default)]
struct First {
    /// A first connect has been started.
    tried: bool,
    /// How many have been started: names each one, so the end of one that
    /// was replaced is ignored.
    started: u64,
    /// The one in flight, by number, and its task.
    running: Option<(u64, tokio::task::AbortHandle)>,
    /// A wake or a network change came while one was in flight: if it
    /// fails, it is retried once it ends, instead of the event being
    /// dropped (#11).
    again: bool,
}

/// When `Session::start_first_connect` starts one.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Start {
    /// Only if none was ever started (the first command).
    Untried,
    /// Only if none is in flight (a wake, a network change).
    Idle,
    /// Always, replacing the one in flight (Retry).
    Replace,
}

/// The chip's state as last emitted on `remote://state`.
struct View {
    state: &'static str,
    status: Option<ConnectStatus>,
    error: Option<RemoteError>,
}

impl View {
    fn payload(&self, conn: &Value) -> Value {
        let mut v = json!({ "conn": conn, "state": self.state });
        if let Some(status) = self.status {
            v["status"] = json!(status);
        }
        if let Some(error) = &self.error {
            v["error"] = json!(error);
        }
        v
    }
}

impl Session {
    fn start(conn_json: Value, client: Arc<RemoteClient>, emit: Emit, relay: Emit, gate_wait: Duration) -> Arc<Self> {
        let session = Arc::new(Self {
            host: conn_json["host"].as_str().unwrap_or_default().to_string(),
            conn_json,
            events: Mutex::new(client.subscribe()),
            logs: Mutex::new(client.subscribe_logs()),
            handling: Mutex::default(),
            client,
            first: Mutex::default(),
            settled: watch::channel(0).0,
            gate_wait,
            view: Mutex::new(View { state: "idle", status: None, error: None }),
            log: Mutex::default(),
            emit,
            relay,
            pumper: Mutex::default(),
            runtime: tokio::runtime::Handle::current(),
        });
        let mut wake = session.client.subscribe();
        let mut logged = session.client.subscribe_logs();
        let weak: Weak<Self> = Arc::downgrade(&session);
        let pumper = tokio::spawn(async move {
            loop {
                tokio::select! {
                    event = wake.recv() => match event {
                        Ok(_) | Err(RecvError::Lagged(_)) => match weak.upgrade() {
                            Some(session) => session.pump(),
                            None => return,
                        },
                        Err(RecvError::Closed) => return,
                    },
                    // The daemon's log, kept for "Show server log" as it
                    // comes (this receiver only says when: `drain_logs`
                    // reads the session's own, which "Show server log"
                    // drains too, so it never misses a line still queued).
                    line = logged.recv() => match line {
                        Ok(_) | Err(RecvError::Lagged(_)) => match weak.upgrade() {
                            Some(session) => session.drain_logs(),
                            None => return,
                        },
                        Err(RecvError::Closed) => return,
                    }
                }
            }
        });
        *lock(&session.pumper) = Some(pumper);
        session
    }

    /// Connect if no connect has run yet, and wait for one in flight (for
    /// `gate_wait` at most: then fail `Transient` "still connecting"). After
    /// a failed first connect, fail with its error until a Retry, instead
    /// of trying again for every command. Once the client has a link, or
    /// is recovering one, the request is the client's to queue or fail.
    async fn ensure_connected(self: &Arc<Self>) -> Result<(), RemoteError> {
        self.start_first_connect(Start::Untried, "first command");
        let mut settled = self.settled.subscribe();
        let deadline = tokio::time::Instant::now() + self.gate_wait;
        while lock(&self.first).running.is_some() {
            // A connect that ends after the check above bumps `settled`
            // after `subscribe` saw it, so `changed` can't miss it.
            if tokio::time::timeout_at(deadline, settled.changed()).await.is_err() {
                tracing::warn!(host = %self.host, after_s = self.gate_wait.as_secs(), "a command gave up waiting for the first connect");
                let mut err = RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
                    .with_detail(format!("still connecting after {} s", self.gate_wait.as_secs()));
                err.status = lock(&self.view).status;
                return Err(err);
            }
        }
        match self.client.state() {
            LinkState::Disconnected => {
                self.pump();
                Err(self.client.error().unwrap_or_else(|| {
                    RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_detail("not connected")
                }))
            }
            LinkState::Connected | LinkState::Reconnecting { .. } | LinkState::Connecting => Ok(()),
        }
    }

    /// Start a first connect on a task of its own, `when` says so; `why`
    /// is for the log. Replacing one in flight aborts it where it stands:
    /// the transport's connect it was waiting on runs out on its own task
    /// (hut-client's `open`), and an install it started finishes before
    /// another can start on the host (`transport::serialized_install`).
    fn start_first_connect(self: &Arc<Self>, when: Start, why: &str) -> bool {
        let mut first = lock(&self.first);
        let go = match when {
            Start::Untried => !first.tried,
            Start::Idle => first.running.is_none(),
            Start::Replace => true,
        };
        if !go {
            return false;
        }
        if let Some((n, task)) = first.running.take() {
            tracing::info!(host = %self.host, replaced = n, why, "replacing the first connect in flight");
            task.abort();
        }
        first.tried = true;
        first.started += 1;
        first.again = false;
        let n = first.started;
        tracing::info!(host = %self.host, attempt = n, why, "first connect");
        let session = self.clone();
        let task = self.runtime.spawn(async move {
            // Shown before the connect, never after: a connect that fails
            // at once must not have its `disconnected` painted over.
            session.pump();
            session.show("connecting", None, None);
            let result = session.client.connect().await;
            session.first_connect_ended(n, result.map(|_| ()));
        });
        first.running = Some((n, task.abort_handle()));
        true
    }

    /// First connect `n` ended (unless it was replaced since): wake the
    /// commands waiting on it, and retry it once now if a wake or a network
    /// change came while it ran and it failed.
    fn first_connect_ended(self: &Arc<Self>, n: u64, result: Result<(), RemoteError>) {
        let again = {
            let mut first = lock(&self.first);
            if first.running.as_ref().map(|(running, _)| *running) != Some(n) {
                return;
            }
            first.running = None;
            std::mem::take(&mut first.again)
        };
        self.pump();
        match &result {
            Ok(()) => tracing::info!(host = %self.host, attempt = n, "first connect succeeded"),
            Err(e) => tracing::warn!(
                host = %self.host, attempt = n, stage = ?e.stage, kind = ?e.kind, detail = %e.detail,
                "first connect failed"
            ),
        }
        if again && result.is_err() {
            tracing::info!(host = %self.host, "running the retry a wake or network change asked for during the connect");
            // The client's own retry, for a `Transient` failure (its
            // `on_wake` was a no-op while the connect ran); ours otherwise.
            self.client.on_network_change();
            self.after_wake("deferred wake or network change");
        }
        // After the retry started: a command waiting on this connect then
        // waits on ours (or finds the client's retry under way) instead of
        // failing with the error it just replaced.
        self.settled.send_modify(|ended| *ended += 1);
    }

    /// Retry: a first connect again if none ever succeeded or one is in
    /// flight (so the chip reads `connecting`, and a crash loop there trips
    /// the breaker), replacing the one in flight rather than waiting for it
    /// (#12); else a new round of the client's reconnect attempts, which on
    /// a `Connected` link drops it and resumes on a new one (#4). Returns
    /// at once, with what it started: `connecting` or `reconnecting`.
    fn retry(self: &Arc<Self>, why: &str) -> &'static str {
        let running = lock(&self.first).running.is_some();
        if running || self.client.negotiated().is_none() {
            self.start_first_connect(Start::Replace, why);
            return "connecting";
        }
        tracing::info!(host = %self.host, why, state = ?self.client.state(), "retry: a new round of reconnect attempts");
        self.client.retry();
        "reconnecting"
    }

    /// Restart server: what an app restart does, without one (#4). The
    /// daemon is killed and replaced by a fresh one: the reads it never
    /// answered are resent, the mutations come back `Unverified` (and are
    /// checked on the host), and the registry is replayed. Before any
    /// connect succeeded (or with one in flight) that is just a first
    /// connect again, which starts a fresh daemon anyway.
    fn restart(self: &Arc<Self>) -> &'static str {
        let running = lock(&self.first).running.is_some();
        if running || self.client.negotiated().is_none() {
            self.start_first_connect(Start::Replace, "restart server");
            return "connecting";
        }
        tracing::warn!(host = %self.host, timeouts = self.client.request_timeouts(), "restart server: replacing the daemon");
        self.client.restart();
        "restarting"
    }

    /// A wake or a network change, after the client heard of it: a first
    /// connect that failed runs once more. One in flight is retried once it
    /// ends if it fails (never dropped because it was busy, #11); a client
    /// that has been up, or whose first connect failed `Transient`, retries
    /// by itself (its `on_wake`). Nothing before any first connect.
    fn after_wake(self: &Arc<Self>, why: &str) {
        {
            let mut first = lock(&self.first);
            if !first.tried {
                return;
            }
            if first.running.is_some() {
                tracing::info!(host = %self.host, why, "a first connect is in flight: retrying once it ends, if it fails");
                first.again = true;
                return;
            }
        }
        let (state, error) = (self.client.state(), self.client.error());
        if self.client.negotiated().is_some() || state != LinkState::Disconnected {
            tracing::info!(host = %self.host, why, state = ?state, "left to the client's own recovery");
            return;
        }
        if error.as_ref().is_some_and(|e| e.kind == Kind::Transient) {
            tracing::info!(host = %self.host, why, "the client retries its failed first connect now");
            return;
        }
        self.start_first_connect(Start::Idle, why);
    }

    /// Handle every client event so far, in order: the chip's state, the
    /// incident and restart notes, and what the server pushed. Events the
    /// queue overflowed with before they were read are lost like events the
    /// daemon dropped, so the window is asked to re-read, and the chip is
    /// set from the client's state now, since a lost `State` would leave it
    /// showing the wrong one until the next change (#16).
    fn pump(&self) {
        let _turn = lock(&self.handling);
        loop {
            // The queue's lock ends with this statement: the handler runs
            // (and emits) without it.
            let next = lock(&self.events).try_recv();
            match next {
                Ok(event) => self.on_event(event),
                Err(TryRecvError::Lagged(n)) => {
                    tracing::warn!(host = %self.host, lost = n, "the session's event queue overflowed: re-reading the link state");
                    self.refresh();
                    self.resync();
                }
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
            }
        }
    }

    /// Show what the client says now: after lost events, the only account
    /// of the link that can't be stale. The connect stage shown stays if
    /// the state does (the client keeps no stage of its own to re-read).
    fn resync(&self) {
        let (state, error) = match self.client.state() {
            LinkState::Connecting => ("connecting", None),
            LinkState::Connected => ("connected", None),
            LinkState::Reconnecting { .. } => ("reconnecting", None),
            LinkState::Disconnected => ("disconnected", self.client.error()),
        };
        let status = {
            let view = lock(&self.view);
            if view.state == state { view.status } else { None }
        };
        self.show(state, status, error);
    }

    /// Keep the daemon's log lines received so far. A burst too long for
    /// the channel loses lines (marked where they were), never a state
    /// change: those ride the other queue.
    fn drain_logs(&self) {
        loop {
            let next = lock(&self.logs).try_recv();
            match next {
                Ok(line) => self.keep_log(line),
                Err(TryRecvError::Lagged(n)) => self.keep_log(format!("[Conch: {n} server log lines were dropped here]")),
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
            }
        }
    }

    /// One of the daemon's log lines, for "Show server log": the newest
    /// `LOG_LINES` are kept.
    fn keep_log(&self, line: String) {
        let mut log = lock(&self.log);
        if log.len() == LOG_LINES {
            log.pop_front();
        }
        log.push_back(line);
    }

    /// `remote://refresh {conn}`: events from this host were lost.
    fn refresh(&self) {
        (self.emit)("remote://refresh", json!({ "conn": self.conn_json }));
    }

    fn on_event(&self, event: ClientEvent) {
        match event {
            ClientEvent::Status(status) => {
                let state = lock(&self.view).state;
                if matches!(state, "connecting" | "reconnecting") {
                    self.show(state, Some(status), None);
                }
            }
            ClientEvent::State(state) => match state {
                LinkState::Connecting => self.show("connecting", None, None),
                LinkState::Connected => self.show("connected", None, None),
                LinkState::Reconnecting { .. } => self.show("reconnecting", None, None),
                LinkState::Disconnected => self.show("disconnected", None, self.client.error()),
            },
            ClientEvent::Incident(error) => {
                tracing::warn!(
                    host = %self.host, stage = ?error.stage, kind = ?error.kind, remedy = ?error.remedy, detail = %error.detail,
                    "incident"
                );
                (self.emit)("remote://incident", json!({ "conn": self.conn_json, "error": error }));
            }
            // Rehydration re-arms the watches, but the dead daemon's
            // buffered events, and whatever changed while nothing watched,
            // are gone.
            ClientEvent::ServerRestarted { rehydrated } => {
                tracing::warn!(host = %self.host, rehydrated, "a fresh daemon replaced the one that was gone");
                (self.emit)("remote://restarted", json!({ "conn": self.conn_json, "rehydrated": rehydrated }));
                self.refresh();
            }
            // Only from a client that still sends its log as events; the
            // app's read it through `subscribe_logs`.
            ClientEvent::ServerLog(line) => self.keep_log(line),
            ClientEvent::RequestTimedOut { cmd, after, consecutive } => {
                let wedged = consecutive >= WEDGED_TIMEOUTS;
                tracing::warn!(host = %self.host, cmd = %cmd, after_s = after.as_secs(), consecutive, wedged, "request timed out");
                let payload = json!({
                    "conn": self.conn_json,
                    "cmd": cmd,
                    "afterMs": after.as_millis() as u64,
                    "consecutive": consecutive,
                    "wedged": wedged,
                });
                (self.emit)("remote://timeout", payload);
            }
            ClientEvent::Reconnected => tracing::info!(host = %self.host, "reconnected: the daemon was resumed"),
            ClientEvent::RehydrationFailed { key, message } => {
                tracing::warn!(host = %self.host, key = %key, message = %message, "an intent didn't come back after a restart")
            }
            // Only from a client with no event sink: the app's all have
            // one, straight to `relay`.
            ClientEvent::ServerEvent { name, payload } => (self.relay)(&name, payload),
            ClientEvent::EventsLost { .. } => self.refresh(),
        }
    }

    /// Show the chip as `state`, emitting `remote://state` if that changes
    /// what it shows.
    fn show(&self, state: &'static str, status: Option<ConnectStatus>, error: Option<RemoteError>) {
        let payload = {
            let mut view = lock(&self.view);
            if view.state == state && view.status == status && view.error == error {
                return;
            }
            // The state changes, with why: the status walk of a connect is
            // the client's to log (it logs each attempt), not here again.
            if view.state != state || view.error != error {
                match &error {
                    Some(e) => tracing::info!(
                        host = %self.host, from = view.state, state, stage = ?e.stage, kind = ?e.kind, detail = %e.detail,
                        "workspace state"
                    ),
                    None => tracing::info!(host = %self.host, from = view.state, state, "workspace state"),
                }
            }
            *view = View { state, status, error };
            view.payload(&self.conn_json)
        };
        (self.emit)("remote://state", payload);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(pumper) = lock(&self.pumper).take() {
            pumper.abort();
        }
    }
}

/// What `conn`'s session does with an event its server pushed: re-emit it
/// through `emit` verbatim when it is under [`SERVER_EVENT_NAMESPACES`], or
/// drop it. A relayed `lsp://apply-edit` also names its host as `conn`, so
/// the editor applies it on that host's files whatever workspace is in
/// front.
fn relay(conn: &SshConn, emit: Emit) -> Emit {
    let conn = conn.clone();
    Arc::new(move |name: &str, mut payload: Value| {
        // The host's layout (#58): the window applies it to that host's
        // project, whatever workspace is in front, so it names its host.
        if name == hut_proto::layout::CHANGED {
            if let Some(changed) = payload.as_object_mut() {
                changed.insert("conn".into(), conn_json(&conn));
            }
            return emit(LAYOUT_CHANGED, payload);
        }
        if !server_event(name) {
            tracing::warn!(host = %conn.host, event = name, "dropped an event that is not a namespace the server pushes");
            return;
        }
        if name == "lsp://apply-edit" {
            if let Some(edit) = payload.as_object_mut() {
                edit.insert("conn".into(), conn_json(&conn));
            }
        }
        if name == "lsp://status" {
            if let Some(Value::String(key)) = payload.get_mut("key") {
                *key = hosted_server_key(key, &conn);
            }
        }
        emit(name, payload)
    })
}

/// A host's language-server key (`cmd@root`, hut-core's `Lsp::key`) as the
/// app names that server: the connection between them
/// (`cmd@user@host:port:root`, lsp.rs `server_key` and the chip's
/// launchKey). Relayed verbatim, the chip — waiting on the hosted key —
/// never heard the server come up and sat on "starting…". The root is the
/// host's absolute path, so the split is at the `@/` that opens it.
fn hosted_server_key(key: &str, conn: &SshConn) -> String {
    match key.find("@/").or_else(|| key.find('@')) {
        Some(at) => format!("{}@{}:{}", &key[..at], conn.key(), &key[at + 1..]),
        None => key.to_string(),
    }
}

/// The event namespaces conch-server pushes for an SSH workspace: its
/// watchers (`fs://changed`, `fs://file-changed`), git status and worktree
/// watches, and language servers (`lsp://diagnostics`, `lsp://status`,
/// `lsp://install`, …). Not `pty://`: an SSH terminal is its own channel,
/// never the server's.
/// What the window hears a host's `layout.changed` as: its payload and the
/// host's `conn` (ui/src/hostLayoutSync.js).
const LAYOUT_CHANGED: &str = "layout://changed";

const SERVER_EVENT_NAMESPACES: [&str; 4] = ["fs://", "git://", "lsp://", "worktree://"];

/// Whether an event a host's server pushed is one to re-emit: named under
/// one of [`SERVER_EVENT_NAMESPACES`].
fn server_event(name: &str) -> bool {
    SERVER_EVENT_NAMESPACES.iter().any(|ns| name.starts_with(ns))
}

/// The text a command gets while the workspace's server is unavailable:
/// the incident's, the same for every command it failed.
fn unavailable(error: &RemoteError) -> String {
    let stage = serde_json::to_value(error.stage).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    if error.detail.is_empty() {
        format!("conch-server unavailable: the {stage} step failed")
    } else {
        format!("conch-server unavailable: the {stage} step failed: {}", error.detail)
    }
}

/// The text a command gets when the daemon didn't answer it in time: the
/// client's detail ("the server didn't answer <cmd> in N s"), and that it
/// may still finish there.
fn timed_out(error: &RemoteError) -> String {
    format!("conch-server timed out: {}; it may still finish on the host", error.detail)
}

/// How a command's server result becomes the app's.
enum Reply {
    /// Unchanged.
    AsIs,
    /// `fs_read_text` asked `withHash`: `{text, hash}`.
    WithHash,
    /// `fs_write_text`: null, as the local arm returns.
    Null,
}

impl Reply {
    fn shape(self, v: Value) -> Value {
        match self {
            Reply::AsIs => v,
            Reply::WithHash => {
                let hash = v.as_str().map(|text| hut_core::fs::content_hash(text.as_bytes()));
                json!({ "text": v, "hash": hash })
            }
            Reply::Null => Value::Null,
        }
    }
}

/// The request args for the server (`conn` only routes, and `withHash` is
/// answered here), how to shape its reply, and for `fs_copy_in` the dropped
/// file or folder, walked here, on the machine it was dropped from.
async fn prepare(cmd: &str, mut args: Value) -> Result<(Value, Reply, Option<Dropped>), String> {
    let Some(obj) = args.as_object_mut() else { return Ok((args, Reply::AsIs, None)) };
    obj.remove("conn");
    let mut drop = None;
    let reply = match cmd {
        "fs_read_text" => match obj.remove("withHash") {
            Some(Value::Bool(true)) => Reply::WithHash,
            _ => Reply::AsIs,
        },
        "fs_write_text" => Reply::Null,
        "fs_copy_in" => {
            let src = obj.remove("src").and_then(|v| v.as_str().map(str::to_string)).ok_or("bad arg src: missing")?;
            drop = Some(
                tokio::task::spawn_blocking(move || walk_drop(Path::new(&src)))
                    .await
                    .map_err(|e| e.to_string())??,
            );
            Reply::AsIs
        }
        _ => Reply::AsIs,
    };
    Ok((args, reply, drop))
}

/// A dropped file or folder on this machine, walked but not yet read.
struct Dropped {
    /// The dropped item's own name.
    name: String,
    /// The item itself first, then everything under it, parents before
    /// children.
    items: Vec<DropItem>,
}

enum DropItem {
    Dir { rel: String },
    File { rel: String, path: PathBuf, len: u64 },
}

/// Walk the dropped file or folder at `src`, symlinks followed (as a Finder
/// copy does).
fn walk_drop(src: &Path) -> Result<Dropped, String> {
    let name = src.file_name().and_then(|n| n.to_str()).ok_or("invalid source name")?.to_string();
    let mut items = Vec::new();
    add_drop_item(src, String::new(), &mut items)?;
    Ok(Dropped { name, items })
}

fn add_drop_item(path: &Path, rel: String, items: &mut Vec<DropItem>) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        let mut children: Vec<_> = std::fs::read_dir(path)
            .map_err(|e| e.to_string())?
            .map(|e| e.map(|e| e.file_name()).map_err(|e| e.to_string()))
            .collect::<Result<_, _>>()?;
        children.sort();
        items.push(DropItem::Dir { rel: rel.clone() });
        for child in children {
            let child_name = child.to_str().ok_or_else(|| format!("{}: not a UTF-8 name", path.join(&child).display()))?;
            let child_rel = if rel.is_empty() { child_name.to_string() } else { format!("{rel}/{child_name}") };
            add_drop_item(&path.join(&child), child_rel, items)?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(format!("{}: not a regular file", path.display()));
    }
    items.push(DropItem::File { rel, path: path.to_path_buf(), len: meta.len() });
    Ok(())
}

/// Send `drop`'s contents and put its `name`, `entries` and (when anything
/// was staged) `upload` into the placing request's `args`. Small files are
/// entries with their bytes (`$bin`); every other file is staged on the
/// host piece by piece and listed by its index (`staged`), which the server
/// resolves inside the upload's own staging area.
async fn send_drop(client: &RemoteClient, drop: Dropped, args: &mut Value) -> Result<(), String> {
    let upload = upload_id();
    let mut entries = Vec::with_capacity(drop.items.len());
    let (mut inline, mut staged) = (0u64, 0u64);
    for item in drop.items {
        match item {
            DropItem::Dir { rel } => entries.push(json!({ "path": rel, "dir": true })),
            DropItem::File { rel, path, len } if len <= DROP_INLINE_FILE_MAX && inline + len <= DROP_INLINE_MAX => {
                inline += len;
                let bytes = tokio::task::spawn_blocking(move || std::fs::read(path))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                entries.push(json!({ "path": rel, "$bin": base64::engine::general_purpose::STANDARD.encode(bytes) }));
            }
            DropItem::File { rel, path, .. } => {
                stage_file(client, &upload, staged, path).await?;
                entries.push(json!({ "path": rel, "staged": staged }));
                staged += 1;
            }
        }
    }
    args["name"] = json!(drop.name);
    args["entries"] = Value::Array(entries);
    if staged > 0 {
        args["upload"] = json!(upload);
    }
    Ok(())
}

/// Stage the file at `path` on the host as file `file` of `upload`, one
/// `DROP_PART_LEN` piece at a time, each at its offset (a piece resent
/// after a reconnect lands in the same place). Read to its end, so a file
/// still growing is sent as it is when read; an empty one is one empty
/// piece, which creates it.
async fn stage_file(client: &RemoteClient, upload: &str, file: u64, path: PathBuf) -> Result<(), String> {
    use std::io::Read as _;
    let mut src = std::fs::File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut offset = 0u64;
    loop {
        let (back, piece) = tokio::task::spawn_blocking(move || {
            let mut piece = Vec::new();
            let read = (&mut src).take(DROP_PART_LEN).read_to_end(&mut piece);
            (src, read.map(|_| piece))
        })
        .await
        .map_err(|e| e.to_string())?;
        src = back;
        let piece = piece.map_err(|e| format!("{}: {e}", path.display()))?;
        let len = piece.len() as u64;
        let part = json!({ "part": {
            "upload": upload,
            "file": file,
            "offset": offset,
            "$bin": base64::engine::general_purpose::STANDARD.encode(piece),
        } });
        match client.request("fs_copy_in", part).await {
            Ok(Outcome::Done(_)) => {}
            Ok(Outcome::Unverified { .. }) => {
                return Err("not done: the server restarted during the drop; nothing was placed, so it can be retried".into())
            }
            Err(RequestError::Remote { message }) => return Err(message),
            Err(RequestError::Disconnected { error, .. } | RequestError::TimedOut { error }) => return Err(unavailable(&error)),
        }
        offset += len;
        if len < DROP_PART_LEN {
            return Ok(());
        }
    }
}

/// A fresh id for a drop's staging area on the host: unique across this
/// app's runs and drops, and a plain token (letters, digits, `-`) the
/// server accepts as a directory name.
fn upload_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{:x}-{:x}-{:x}", std::process::id(), nanos, NEXT.fetch_add(1, Ordering::Relaxed))
}

/// A mutation that was in flight when its daemon died: check on the host
/// whether it took effect, and answer as the command would have, or say it
/// did not happen. Never resent: the user decides. Anything the check can't
/// pin down is "unverified", never "done".
async fn verify(client: &RemoteClient, cmd: &str, args: &Value) -> Result<Value, String> {
    let not_done = || format!("not done: the server restarted before {cmd} ran; nothing changed, so it can be retried");
    let unknown = || format!("unverified: the server restarted while {cmd} was running; check the result before retrying");
    let path = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_string);
    let flag = |key: &str| args.get(key).and_then(Value::as_bool).unwrap_or(false);
    match cmd {
        "fs_write_text" => {
            let (Some(p), Some(contents)) = (path("path"), args.get("contents").and_then(Value::as_str)) else {
                return Err(unknown());
            };
            // A save rewrites the file in place (truncate, then write), so
            // a partly run one leaves anything from empty to half written.
            // Only the base it was checked against proves it never ran.
            let base = args.get("baseHash").and_then(Value::as_str);
            match client.request("fs_read_text", json!({ "path": p })).await {
                Ok(Outcome::Done(Value::String(now))) if now == contents => Ok(Value::Null),
                Ok(Outcome::Done(Value::String(now))) if base == Some(hut_core::fs::content_hash(now.as_bytes()).as_str()) => {
                    Err(not_done())
                }
                _ => Err(unknown()),
            }
        }
        "fs_rename" => {
            let (Some(from), Some(to)) = (path("from"), path("to")) else { return Err(unknown()) };
            match lookup(client, &from).await {
                // An overwrite discards the target before the move, and a
                // cross-device move places the copy before removing the
                // source: the source still there proves nothing happened
                // only for a plain rename whose target is still free.
                Found::Present(_) if flag("overwrite") => Err(unknown()),
                Found::Present(_) => match lookup(client, &to).await {
                    Found::Absent => Err(not_done()),
                    Found::Present(_) | Found::Unknown => Err(unknown()),
                },
                // A keep-both rename onto a taken name went to a suffixed
                // sibling, which a check can't tell from one that was there.
                Found::Absent if flag("keepBoth") => Err(unknown()),
                Found::Absent => match lookup(client, &to).await {
                    Found::Present(_) => Ok(json!({ "path": to })),
                    Found::Absent | Found::Unknown => Err(unknown()),
                },
                Found::Unknown => Err(unknown()),
            }
        }
        "fs_create" => {
            let Some(p) = path("path") else { return Err(unknown()) };
            let is_dir = flag("isDir");
            match lookup(client, &p).await {
                Found::Absent => Err(not_done()),
                // Only what the create makes counts: an empty file, or an
                // empty directory. Anything else was there already (and the
                // create would have failed with `exists:`) or changed since.
                Found::Present(entry) if entry["symlink"] == false && entry["isDir"] == is_dir => {
                    let empty = if is_dir {
                        matches!(
                            client.request("fs_list", json!({ "path": p, "includeIgnored": true })).await,
                            Ok(Outcome::Done(listing)) if listing["total"] == 0
                        )
                    } else {
                        entry["size"] == 0
                    };
                    if empty {
                        Ok(Value::Null)
                    } else {
                        Err(unknown())
                    }
                }
                Found::Present(_) | Found::Unknown => Err(unknown()),
            }
        }
        "fs_trash" => match path("path") {
            Some(p) => match lookup(client, &p).await {
                Found::Absent => Ok(Value::Null),
                // A tree is removed entry by entry, so a directory still
                // there may have lost some of its children; anything else
                // goes in one unlink.
                Found::Present(entry) if entry["isDir"] == true && entry["symlink"] == false => Err(unknown()),
                Found::Present(_) => Err(not_done()),
                Found::Unknown => Err(unknown()),
            },
            None => Err(unknown()),
        },
        // The launch stages its prompt, then runs the printed `th agent
        // run` line, whose agent records its label and start time in its
        // dir. The prompt not there (or another launch's in its place)
        // means nothing ran; staged, it proves the launch got that far and
        // no further, unless an agent of the launch's label started since.
        "new_agent_launch" => {
            let (Some(prompt_path), Some(prompt)) = (path("promptPath"), args.get("prompt").and_then(Value::as_str)) else {
                return Err(unknown());
            };
            match client.request("fs_read_text", json!({ "path": prompt_path })).await {
                Ok(Outcome::Done(Value::String(staged))) if staged == prompt => {}
                Ok(Outcome::Done(Value::String(_))) => return Err(not_done()),
                Err(RequestError::Remote { message }) if message.contains("os error 2") => return Err(not_done()),
                _ => return Err(unknown()),
            }
            if flag("writeOnly") {
                return Ok(json!({ "agentId": null, "pid": null, "report": [format!("prompt written to {prompt_path}")] }));
            }
            let Found::Present(staged) = lookup(client, &prompt_path).await else { return Err(unknown()) };
            let (Some(written), Some(command)) = (staged["mtime"].as_u64(), path("command")) else {
                return Err(unknown());
            };
            let agents = match client.request("agents_list", json!({})).await {
                Ok(Outcome::Done(Value::Array(agents))) => agents,
                _ => return Err(unknown()),
            };
            match launched_agent(&agents, &launch_label(&command), written) {
                Some(agent) => Ok(json!({
                    "agentId": agent["id"],
                    "pid": agent["pid"],
                    "report": [format!("{} started (found on the host after the server restarted)", agent["id"].as_str().unwrap_or_default())],
                })),
                None => Err(unknown()),
            }
        }
        _ => Err(unknown()),
    }
}

/// The `--label` of a `th agent run` line (empty when it has none, as the
/// agent's meta records it), read as a shell would: the line is bare words
/// and double-quoted strings with backslash escapes, the only shapes
/// `hut_core::agents` runs.
fn launch_label(command: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    let (mut word, mut quoted) = (None::<String>, false);
    let mut chars = command.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' if quoted => word.get_or_insert_with(String::new).extend(chars.next()),
            '"' => {
                quoted = !quoted;
                word.get_or_insert_with(String::new);
            }
            c if c.is_whitespace() && !quoted => words.extend(word.take()),
            c => word.get_or_insert_with(String::new).push(c),
        }
    }
    words.extend(word);
    words.windows(2).find(|w| w[0] == "--label").map(|w| w[1].clone()).unwrap_or_default()
}

/// The agent a launch labelled `label` started, among the host's
/// `agents_list`: one with that label whose start (unix seconds) is no
/// earlier than the launch's prompt was written, the earliest if several.
fn launched_agent<'a>(agents: &'a [Value], label: &str, written: u64) -> Option<&'a Value> {
    agents
        .iter()
        .filter(|a| a["meta"]["label"] == label)
        .filter_map(|a| a["meta"]["started_at"].as_u64().filter(|&t| t >= written).map(|t| (t, a)))
        .min_by_key(|&(t, _)| t)
        .map(|(_, a)| a)
}

/// What `lookup` found at a path.
enum Found {
    /// The entry itself (a dangling symlink included): its `fs_list` row.
    Present(Value),
    Absent,
    /// The check couldn't tell.
    Unknown,
}

/// Whether `path` exists on the host, without following a final symlink:
/// its row in a listing of its parent (a listing reads each entry with
/// lstat). A name the listings exclude, a parent past the listing cap, or a
/// failed listing can't be told apart from a missing entry, so they are
/// `Unknown`.
async fn lookup(client: &RemoteClient, path: &str) -> Found {
    let p = Path::new(path);
    let (Some(parent), Some(name)) = (p.parent(), p.file_name().and_then(|n| n.to_str())) else {
        return Found::Unknown;
    };
    if hut_core::fs::excluded(name) {
        return Found::Unknown;
    }
    let parent = parent.to_string_lossy();
    let listing = match client.request("fs_list", json!({ "path": parent, "includeIgnored": true })).await {
        Ok(Outcome::Done(listing)) => listing,
        // No parent, so no entry.
        Err(RequestError::Remote { message }) if message.contains("os error 2") => return Found::Absent,
        _ => return Found::Unknown,
    };
    let entries = listing["entries"].as_array().map(Vec::as_slice).unwrap_or_default();
    match entries.iter().find(|e| e["name"] == name) {
        Some(entry) => Found::Present(entry.clone()),
        None if listing["capped"] == false && listing["entries"].is_array() => Found::Absent,
        None => Found::Unknown,
    }
}

/// The registrations conch-server keeps per subscriber (a tree watch, the
/// open files, a repo's status watch): the laptop multiplexes the GUI and
/// every browser tab over one connection per host, so each of these carries
/// the requesting client's `clientId`, and one tab's unwatch or open-file
/// set never touches another's.
pub const CLIENT_KEYED: [&str; 5] = ["fs_watch", "fs_unwatch", "fs_watch_files", "git_status_watch", "git_status_unwatch"];

/// `args` as `cmd` goes to the session on behalf of web client `client`:
/// a [`CLIENT_KEYED`] command carries `clientId`.
pub fn session_args(client: &str, cmd: &str, mut args: Value) -> Value {
    if CLIENT_KEYED.contains(&cmd) {
        if let Value::Object(m) = &mut args {
            m.insert("clientId".into(), json!(client));
        }
    }
    args
}

/// Whether `cmd` runs through conch-server for an SSH workspace
/// (`hut_proto::caps::carrier`): a command its `COMMAND_CAPS` row routes to
/// a capability, or a companion that goes with one. Not `pty`: an SSH
/// terminal is its own SSH channel, so it works while the server is down.
pub fn routes_through_server(cmd: &str) -> bool {
    carrier(cmd, ConnKind::Ssh) == Carrier::Session
}

/// The `lsp` commands about one document: each syncs the editor's live
/// buffer into the language server before it asks, which opens the document
/// there.
const LSP_DOCUMENT_COMMANDS: [&str; 10] = [
    "lsp_hover",
    "lsp_definition",
    "lsp_completion",
    "lsp_references",
    "lsp_signature_help",
    "lsp_prepare_rename",
    "lsp_rename",
    "lsp_formatting",
    "lsp_code_action",
    "lsp_document_symbols",
];

/// The intent kind of an open LSP document; the other kinds are the command
/// that re-establishes them.
const LSP_DOCUMENT: &str = "lsp_document";

/// How many open LSP documents are held for a fresh daemon: the most
/// recently used. The editor closes a document with its tab
/// (`lsp_close`), but a tab closed while its window was gone, or a window
/// that never says, would otherwise hold every document it touched, text
/// and all, for the life of the app. A document past the bound comes back
/// with its next request, as after any restart.
const LSP_DOCUMENTS_HELD: usize = 64;

/// What a routed command changes about what the daemon holds open for us:
/// applied as it goes out, and taken back if the server refuses it.
enum Hold {
    Record(Intent),
    Forget(String),
}

impl Hold {
    /// Change the registry as the command asks, answering how to put it
    /// back if the command fails. A document is recorded as the most
    /// recently used, and the least recently used past
    /// [`LSP_DOCUMENTS_HELD`] are forgotten.
    fn apply(self, client: &RemoteClient) -> Undo {
        match self {
            Hold::Record(intent) if intent.kind == LSP_DOCUMENT => {
                let key = intent.key.clone();
                let previous = client.forget_intent(&key);
                client.record_intent(intent.clone());
                let held = client.intent_keys(LSP_DOCUMENT);
                for oldest in &held[..held.len().saturating_sub(LSP_DOCUMENTS_HELD)] {
                    client.forget_intent(oldest);
                }
                Undo { key, applied: Some(intent), previous }
            }
            Hold::Record(intent) => {
                let key = intent.key.clone();
                let previous = client.record_intent(intent.clone());
                Undo { key, applied: Some(intent), previous }
            }
            Hold::Forget(key) => {
                let previous = client.forget_intent(&key);
                Undo { key, applied: None, previous }
            }
        }
    }
}

/// How to take back a [`Hold`] whose command the server refused.
struct Undo {
    key: String,
    /// What the hold left under `key`.
    applied: Option<Intent>,
    /// What was there before it.
    previous: Option<Intent>,
}

impl Undo {
    /// Put back what was under the key, unless something changed it since
    /// (a release forgot it, or a later command recorded its own).
    fn run(self, client: &RemoteClient) {
        if client.intent(&self.key) != self.applied {
            return;
        }
        match self.previous {
            Some(previous) => {
                client.record_intent(previous);
            }
            None => {
                client.forget_intent(&self.key);
            }
        }
    }
}

/// What `cmd` with the server's `args` (clientId included) holds open or
/// lets go of, or `None` for a command that does neither.
fn hold(cmd: &str, args: &Value) -> Option<Hold> {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default();
    let record = |key: String| Some(Hold::Record(Intent { key, kind: cmd.to_string(), payload: args.clone() }));
    match cmd {
        "fs_watch" => record(format!("fs_watch:{}", s("clientId"))),
        "fs_unwatch" => Some(Hold::Forget(format!("fs_watch:{}", s("clientId")))),
        "fs_watch_files" => {
            let key = format!("fs_watch_files:{}", s("clientId"));
            match args.get("paths").and_then(Value::as_array) {
                Some(paths) if !paths.is_empty() => record(key),
                _ => Some(Hold::Forget(key)),
            }
        }
        "git_status_watch" => record(format!("git_status:{}:{}", s("clientId"), s("root"))),
        "git_status_unwatch" => Some(Hold::Forget(format!("git_status:{}:{}", s("clientId"), s("root")))),
        "watch_worktrees" => record(format!("worktrees:{}", s("anchorId"))),
        "unwatch_worktrees" => Some(Hold::Forget(format!("worktrees:{}", s("anchorId")))),
        // A language server started without a document (the status chip's
        // start, a restart) is started again, as a start.
        "lsp_start" | "lsp_restart" => Some(Hold::Record(Intent {
            key: format!("lsp_start:{}", json!([args.get("cmd"), args.get("root")])),
            kind: "lsp_start".to_string(),
            payload: args.clone(),
        })),
        "lsp_close" => Some(Hold::Forget(document_key(args))),
        _ if LSP_DOCUMENT_COMMANDS.contains(&cmd) => {
            // One per document of one language server, holding the text the
            // editor sent last.
            let doc = json!({
                "root": args.get("root"), "cmd": args.get("cmd"), "path": args.get("path"),
                "langId": args.get("langId"), "text": args.get("text"),
            });
            Some(Hold::Record(Intent { key: document_key(args), kind: LSP_DOCUMENT.to_string(), payload: doc }))
        }
        _ => None,
    }
}

/// The intent key of the document `args` name: its path, under the
/// language server its `cmd` and `root` pick.
fn document_key(args: &Value) -> String {
    let at = |k: &str| args.get(k).cloned().unwrap_or(Value::Null);
    format!("{LSP_DOCUMENT}:{}", json!([at("cmd"), at("root"), at("path")]))
}

/// The request that gives a fresh daemon an intent back: a watch is its own
/// command again; a document is synced with a request that only reads
/// (`lsp_document_symbols`), which starts its language server and opens it
/// with its latest text, so the server's diagnostics come without the
/// editor asking.
fn rehydrate(intent: &Intent) -> (String, Value) {
    match intent.kind.as_str() {
        LSP_DOCUMENT => ("lsp_document_symbols".to_string(), intent.payload.clone()),
        cmd => (cmd.to_string(), intent.payload.clone()),
    }
}

/// The `conn` of the `remote://*` events: `{host, user?, port?}`, the
/// optional fields only when the anchor sets them.
pub fn conn_json(conn: &SshConn) -> Value {
    let mut v = json!({ "host": conn.host });
    if let Some(user) = &conn.user {
        v["user"] = json!(user);
    }
    if let Some(port) = conn.port {
        v["port"] = json!(port);
    }
    v
}

/// Characters in an identifier. The daemon's sockets live under the data
/// dir (`~/Library/Application Support/term-hut/server_state/<id>/` on a
/// Mac), and a socket path over 100 bytes moves them to the
/// shared `/tmp/hut-<uid>` instead; 7 keeps them in the home dir for homes
/// up to 30 bytes long. 36^7 names are plenty for one user's hosts.
const IDENTIFIER_LEN: usize = 7;

/// The `--identifier` of `conn`'s workspace daemon: one per host account ×
/// app version (#54), short and plain enough for a socket path (Zed's
/// per-workspace `workspace-<id>`, shortened as [`IDENTIFIER_LEN`]
/// explains). Every app of this version opening the anchor, a Mac and an
/// iPad alike, names the same daemon, and a fresh connect attaches to it
/// while it holds another client's session rather than killing it
/// (`conch-server proxy`). Another version is another daemon, as the server
/// installed for it is another binary. A dev build is a version of its own,
/// so it never shares a release build's daemon.
pub fn identifier(conn: &SshConn) -> String {
    identifier_for(&server_build(), conn)
}

/// [`identifier`] for the server build `build` ([`server_build`]).
fn identifier_for(build: &str, conn: &SshConn) -> String {
    short_name(&format!("{build}\0{}", conn.key()))
}

/// The server build this app runs, as the daemon identifier hashes it:
/// `hut-server-{channel}-{version}`, with `-dev` for a debug build. It keeps
/// the binary's pre-rename name (`legacy_binary_name`) on purpose: the
/// identifier is a live daemon's address on the host, and an app of the
/// version it was computed for must keep finding it, whichever name
/// (`conch-server-…` or `hut-server-…`) the binary it runs from has.
fn server_build() -> String {
    let manifest = hut_proto::manifest::embedded();
    let name = hut_proto::install::legacy_binary_name(manifest.channel, &manifest.version);
    if cfg!(debug_assertions) {
        format!("{name}-dev")
    } else {
        name
    }
}

/// The identifier of `conn`'s daemon when every session runs the local
/// `conch-server` in `home` (`HUT_REMOTE_MEM_HOME`): the anchor's, told apart
/// by the home too. Apps on one machine with homes of their own are
/// separate hosts, but a home too long for the sockets sends their state
/// dirs to the one shared `/tmp/hut-<uid>`, where the same identifier
/// would be the same daemon, and each fresh connect would kill the other's.
fn mem_identifier(conn: &SshConn, home: &Path) -> String {
    short_name(&format!("{}\0{}", conn.key(), home.display()))
}

/// [`IDENTIFIER_LEN`] base-36 digits of the FNV-1a 64 hash of `key`: stable
/// across runs and builds, unlike `DefaultHasher`, so a restarted app finds
/// the daemon it left running.
fn short_name(key: &str) -> String {
    let mut hash = key.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    (0..IDENTIFIER_LEN)
        .map(|_| {
            let d = DIGITS[(hash % 36) as usize] as char;
            hash /= 36;
            d
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    //! The session manager over `MemTransport`: the real `conch-server proxy`
    //! and daemon, run on this machine in a temp `$HOME`, so the tests need
    //! no SSH host. The SSH carrier itself is covered by
    //! tests/remote_route.rs against the sshd fixture.

    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    use hut_client::transport::BoxFuture;
    use hut_client::{Connection, MemTransport, StatusSink};
    use crate::remote::install::InstallOptions;
    use hut_proto::caps::{command_caps, Cap, Route};
    use serde_json::json;
    use sha2::{Digest, Sha256};

    /// The `conch-server` binary, built once per test process with the same
    /// cargo, profile and target dir as this test (Cargo only gives
    /// `CARGO_BIN_EXE_*` to the package that owns a binary).
    pub(crate) fn server_bin() -> PathBuf {
        static BIN: OnceLock<PathBuf> = OnceLock::new();
        BIN.get_or_init(|| {
            let exe = std::env::current_exe().expect("current_exe");
            let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>").to_path_buf();
            let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
            let mut cmd = std::process::Command::new(cargo);
            cmd.args(["build", "--quiet", "-p", "conch-server", "--bin", "conch-server"])
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .env("CARGO_TARGET_DIR", profile_dir.parent().expect("target dir"));
            if profile_dir.file_name().is_some_and(|n| n == "release") {
                cmd.arg("--release");
            }
            assert!(cmd.status().expect("run cargo build -p conch-server").success(), "building conch-server failed");
            profile_dir.join("conch-server")
        })
        .clone()
    }

    /// A fresh `/tmp/hut-sess-<pid>-<n>`, canonical (macOS's /tmp is a
    /// link), removed with the daemons it holds when dropped.
    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            static N: AtomicUsize = AtomicUsize::new(0);
            let dir = PathBuf::from(format!(
                "/tmp/hut-sess-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let home = Self(std::fs::canonicalize(&dir).unwrap());
            // Stub CLIs beside the home, not in it (cases list the home).
            let bin = home.bin();
            let _ = std::fs::remove_dir_all(&bin);
            std::fs::create_dir_all(&bin).unwrap();
            let stub_th = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/stub-th.sh");
            for (name, body) in [
                ("th", std::fs::read_to_string(stub_th).expect("docker/sshd-test/stub-th.sh")),
                ("claude", "#!/bin/sh\nwhile IFS= read -r l; do printf '%s\\n' \"$l\"; done\n".to_string()),
            ] {
                use std::os::unix::fs::PermissionsExt;
                std::fs::write(bin.join(name), body).unwrap();
                std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            home
        }

        fn path(&self) -> &Path {
            &self.0
        }

        /// Where the stub `th` and `claude` are.
        fn bin(&self) -> PathBuf {
            let mut name = self.0.file_name().unwrap().to_os_string();
            name.push("-bin");
            self.0.with_file_name(name)
        }

        /// `transport` with nothing of the developer's reachable from the
        /// daemons it starts: a `PATH` of the stub `th` and `claude` and the
        /// system directories (an agent launch never reaches the real CLIs).
        fn isolate(&self, transport: MemTransport) -> MemTransport {
            transport.with_env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", self.bin().display()))
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            // The test daemons idle out on their own (HUT_SERVER_IDLE_MS).
            let _ = std::fs::remove_dir_all(&self.0);
            let _ = std::fs::remove_dir_all(self.bin());
        }
    }

    /// A transport that counts the proxies it starts.
    struct Counting {
        inner: MemTransport,
        fresh: AtomicUsize,
        reconnects: AtomicUsize,
    }

    impl Transport for Counting {
        fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
            let counter = if reconnect { &self.reconnects } else { &self.fresh };
            counter.fetch_add(1, Ordering::SeqCst);
            self.inner.connect(reconnect, status)
        }
    }

    /// Emitted events, by name, in order.
    type Recorded = Arc<Mutex<Vec<(String, Value)>>>;
    /// The transports a harness made, by conn host.
    type Made = Arc<Mutex<Vec<(String, Arc<Counting>)>>>;

    /// Sessions whose every conn runs `bin` in `home`, the transports they
    /// made (by conn host), and the events they emitted.
    struct Harness {
        sessions: Arc<Sessions>,
        transports: Made,
        events: Recorded,
    }

    impl Harness {
        fn new(home: &Home) -> Self {
            Self::with_bin(home, server_bin())
        }

        fn with_bin(home: &Home, bin: PathBuf) -> Self {
            let transports: Made = Arc::default();
            let events: Recorded = Arc::default();
            let isolated = home.isolate(MemTransport::new(bin.clone(), home.path().to_path_buf(), String::new()));
            let made = transports.clone();
            let transport_for: TransportFor = Arc::new(move |conn: &SshConn| {
                let t = Arc::new(Counting {
                    inner: MemTransport { identifier: identifier(conn), ..isolated.clone() }
                        .with_env("CONCH_SERVER_IDLE_MS", "20000"),
                    fresh: AtomicUsize::new(0),
                    reconnects: AtomicUsize::new(0),
                });
                made.lock_unpoisoned().push((conn.host.clone(), t.clone()));
                t as Arc<dyn Transport>
            });
            let sink = events.clone();
            let emit: Emit = Arc::new(move |name: &str, payload: Value| {
                sink.lock_unpoisoned().push((name.to_string(), payload));
            });
            Self { sessions: Arc::new(Sessions::new(transport_for, emit)), transports, events }
        }

        /// Proxies started for `host`, fresh ones, over every transport made
        /// for it.
        fn fresh_connects(&self, host: &str) -> usize {
            let t = self.transports.lock_unpoisoned();
            t.iter().filter(|(h, _)| h == host).map(|(_, c)| c.fresh.load(Ordering::SeqCst)).sum()
        }

        fn events(&self, name: &str) -> Vec<Value> {
            self.events.lock_unpoisoned().iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
        }
    }

    fn conn(host: &str) -> SshConn {
        SshConn { host: host.to_string(), user: None, port: None }
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Wait up to 10 s for `cond`.
    async fn eventually(mut cond: impl FnMut() -> bool) -> bool {
        for _ in 0..200 {
            if cond() {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        cond()
    }

    // ---- routing -----------------------------------------------------------

    /// Phase 6: every served capability routes through the server, `watch`,
    /// `lsp` and `agents` included, and git's pushers with the rest of
    /// `git`. SSH terminals stay on their own SSH channel (plan §4 "Keep a
    /// way in"), and local-only commands stay local.
    #[test]
    fn every_served_capability_but_the_terminal_routes_through_the_server() {
        for c in command_caps() {
            let want = matches!(c.route, Route::Cap(Cap::Fs | Cap::Search | Cap::Git | Cap::Watch | Cap::Lsp | Cap::Agents));
            assert_eq!(routes_through_server(c.name), want, "{}", c.name);
        }
        for cmd in ["fs_watch", "lsp_hover", "lsp_start", "new_agent_launch", "agents_list", "git_status_watch", "git_status_unwatch", "git_status_poke", "watch_worktrees"] {
            assert!(routes_through_server(cmd), "{cmd}");
        }
        assert!(!routes_through_server("pty_spawn"), "SSH terminals keep their own channel");
        // Commands that take no conn never reach a session.
        assert!(!routes_through_server("cli_status"));
        assert!(!routes_through_server("no_such_command"));
    }

    /// T8.1: an SSH workspace's session serves exactly the conn commands
    /// the cut-over's routing sends it (`hut_proto::caps::carrier`), so
    /// dispatch and the session manager can't disagree about a command.
    #[test]
    fn an_ssh_session_serves_what_the_cut_over_routes_to_it() {
        use hut_proto::caps::{carrier, Carrier, ConnKind};
        for c in command_caps() {
            let want = carrier(c.name, ConnKind::Ssh) == Carrier::Session;
            assert_eq!(routes_through_server(c.name), want, "{}", c.name);
        }
    }

    #[test]
    fn the_event_conn_is_the_anchor_with_only_the_fields_it_sets() {
        assert_eq!(conn_json(&conn("box")), json!({ "host": "box" }));
        let full = SshConn { host: "box".into(), user: Some("me".into()), port: Some(2222) };
        assert_eq!(conn_json(&full), json!({ "host": "box", "user": "me", "port": 2222 }));
    }

    #[test]
    fn identifiers_are_stable_distinct_and_socket_safe() {
        let a = conn("box");
        let b = SshConn { host: "box".into(), user: Some("me".into()), port: None };
        let c = SshConn { host: "box".into(), user: None, port: Some(2222) };
        assert_eq!(identifier(&a), identifier(&conn("box")), "stable for the anchor");
        let ids = [identifier(&a), identifier(&b), identifier(&c), identifier(&conn("other"))];
        for (i, x) in ids.iter().enumerate() {
            assert!(
                !x.is_empty() && x.len() <= 32 && x.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'),
                "{x:?} must be short and plain enough for a socket path"
            );
            for y in &ids[i + 1..] {
                assert_ne!(x, y, "anchors must not share a daemon");
            }
        }
    }

    /// #54: the daemon is per host account × version. Two apps of one
    /// version (a Mac and an iPad) opening the same anchor name one daemon;
    /// another version, or a dev build, names another.
    #[test]
    fn identifiers_are_per_account_and_version() {
        let a = conn("box");
        let v1 = "hut-server-stable-26.11.5";
        assert_eq!(identifier_for(v1, &a), identifier_for(v1, &conn("box")), "two apps of one version share");
        assert_ne!(identifier_for(v1, &a), identifier_for("hut-server-stable-26.11.6", &a), "versions don't");
        assert_ne!(identifier_for(v1, &a), identifier_for("hut-server-stable-26.11.5-dev", &a), "nor a dev build");
        let me = SshConn { host: "box".into(), user: Some("me".into()), port: None };
        assert_ne!(identifier_for(v1, &a), identifier_for(v1, &me), "another account doesn't");
        assert_eq!(identifier(&a), identifier_for(&server_build(), &a), "this app's own version");
        // The rename to conch-server moved no daemon: the identifier hashes
        // the build as it was always named.
        let m = hut_proto::manifest::embedded();
        assert!(server_build().starts_with(&format!("hut-server-{}-{}", m.channel.as_str(), m.version)), "{}", server_build());
        assert!(server_build().contains(&hut_proto::manifest::embedded().version));
    }

    // ---- one session per conn (T3.2) -----------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn five_concurrent_first_commands_open_one_session() {
        let home = Home::new();
        std::fs::create_dir_all(home.path().join("d/sub")).unwrap();
        let h = Harness::new(&home);
        let dir = home.path().join("d").to_string_lossy().into_owned();

        let calls: Vec<_> = (0..5)
            .map(|_| {
                let sessions = h.sessions.clone();
                let dir = dir.clone();
                tokio::spawn(async move { sessions.call(&conn("box"), "fs_list", json!({ "path": dir })).await })
            })
            .collect();
        for call in calls {
            let listing = call.await.unwrap().expect("fs_list over the session");
            assert_eq!(listing["entries"][0]["name"], "sub", "{listing}");
        }
        assert_eq!(h.fresh_connects("box"), 1, "five first commands, one proxy");

        // Later commands, and `client`, reuse the same session.
        let a = h.sessions.client(&conn("box")).await.unwrap();
        let b = h.sessions.client(&conn("box")).await.unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": dir })).await.unwrap();
        assert_eq!(h.fresh_connects("box"), 1);

        // The chip went connecting → connected once, naming the anchor.
        let states = h.events("remote://state");
        assert_eq!(states.first().map(|s| s["state"].clone()), Some(json!("connecting")), "{states:?}");
        assert_eq!(states.iter().filter(|s| s["state"] == "connected").count(), 1, "{states:?}");
        assert!(states.iter().all(|s| s["conn"] == json!({ "host": "box" })), "{states:?}");
        assert!(
            states.iter().any(|s| s["status"] == "starting_proxy"),
            "the connect stages ride on remote://state: {states:?}"
        );
        assert!(h.events("remote://incident").is_empty());
        assert_eq!(h.sessions.state(&conn("box"))["state"], "connected");
        assert_eq!(h.sessions.state(&conn("box"))["conn"], json!({ "host": "box" }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn each_anchor_gets_its_own_session() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        let other_user = SshConn { host: "box".into(), user: Some("me".into()), port: None };
        for c in [conn("box"), conn("other"), other_user.clone(), conn("box")] {
            h.sessions.call(&c, "fs_list", json!({ "path": path })).await.unwrap();
        }
        let a = h.sessions.client(&conn("box")).await.unwrap();
        let b = h.sessions.client(&other_user).await.unwrap();
        assert!(!Arc::ptr_eq(&a, &b), "a different user is a different workspace");
        assert_eq!(h.fresh_connects("box"), 2, "box twice (two users), each once");
        assert_eq!(h.fresh_connects("other"), 1);
    }

    /// A first connect that fails fails every command waiting on it with the
    /// same error, as ONE incident, and is not retried by later commands
    /// (each would be another failed connect and another message) until the
    /// user presses Retry.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_first_connect_is_one_incident_until_retry() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-conch-server"));
        let path = home.path().to_string_lossy().into_owned();

        let calls: Vec<_> = (0..5)
            .map(|_| {
                let sessions = h.sessions.clone();
                let path = path.clone();
                tokio::spawn(async move { sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await })
            })
            .collect();
        let mut errors = Vec::new();
        for call in calls {
            errors.push(call.await.unwrap().expect_err("the server can't start"));
        }
        assert!(errors.iter().all(|e| !e.is_empty() && e == &errors[0]), "one failure, one message: {errors:?}");
        assert_eq!(h.fresh_connects("dead"), 1);

        let incidents = h.events("remote://incident");
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        assert_eq!(incidents[0]["conn"], json!({ "host": "dead" }));
        assert_eq!(incidents[0]["error"]["stage"], "spawn", "{incidents:?}");
        let state = h.sessions.state(&conn("dead"));
        assert_eq!(state["state"], "disconnected", "{state}");
        assert_eq!(state["error"], incidents[0]["error"], "{state}");
        let last = h.events("remote://state").last().cloned().unwrap();
        assert_eq!(last["state"], "disconnected");
        assert_eq!(last["error"]["stage"], "spawn");

        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("still down");
        assert_eq!(h.fresh_connects("dead"), 1, "a later command doesn't start another failing connect");

        h.sessions.remedy(&conn("dead"), "Retry").await.expect("Retry is a remedy");
        assert!(eventually(|| h.fresh_connects("dead") == 2).await, "Retry makes a new attempt");
        assert!(eventually(|| h.sessions.state(&conn("dead"))["state"] == "disconnected").await);
        assert_eq!(h.events("remote://incident").len(), 1, "the same incident, not a second message");
    }

    /// #4: Retry on a `Connected` link is not a no-op: the heartbeat can
    /// be fine while every request hangs. The link is dropped and resumed
    /// on a new proxy (`--reconnect`), the same daemon kept.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn retry_on_a_connected_workspace_resumes_it_on_a_new_link() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.expect("connected");
        let reconnects = || -> usize {
            let t = h.transports.lock_unpoisoned();
            t.iter().map(|(_, c)| c.reconnects.load(Ordering::SeqCst)).sum()
        };
        assert_eq!(reconnects(), 0);

        let out = h.sessions.remedy(&conn("box"), "retry").await.expect("retry");
        assert_eq!(out, json!({ "action": "reconnecting" }));
        assert!(eventually(|| reconnects() == 1).await, "a new proxy, resuming the daemon");
        assert!(eventually(|| h.sessions.state(&conn("box"))["state"] == "connected").await);
        assert!(
            h.events("remote://state").iter().any(|s| s["state"] == "reconnecting"),
            "the chip walked through reconnecting: {:?}",
            h.events("remote://state")
        );
        assert_eq!(h.fresh_connects("box"), 1, "the same daemon");
        assert!(h.events("remote://restarted").is_empty());
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.expect("served after the retry");
    }

    /// #4: Restart server kills the daemon and starts a fresh one, as an
    /// app restart would, without one: a fresh proxy, the "server
    /// restarted" note, and the workspace served again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn restart_server_replaces_the_daemon() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.expect("connected");

        let args = json!({ "conn": { "host": "box" }, "remedy": "restart_server" });
        let out = h.sessions.window_command("remote_remedy", &args).await.expect("a window command").expect("restart");
        assert_eq!(out, json!({ "action": "restarting" }));
        assert!(eventually(|| h.fresh_connects("box") == 2).await, "a fresh daemon");
        assert!(eventually(|| !h.events("remote://restarted").is_empty()).await, "the restart note");
        assert!(eventually(|| h.sessions.state(&conn("box"))["state"] == "connected").await);
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.expect("served by the fresh daemon");
    }

    /// Restart server before anything connected is a first connect again
    /// (which starts a fresh daemon anyway).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn restart_server_before_a_connect_is_a_first_connect() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-conch-server"));
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("down");
        let out = h.sessions.remedy(&conn("dead"), "RestartServer").await.expect("restart");
        assert_eq!(out, json!({ "action": "connecting" }));
        assert!(eventually(|| h.fresh_connects("dead") == 2).await);
    }

    /// #4: a request timeout reaches the window as `remote://timeout`, and
    /// the third in a row says the daemon is wedged (Restart server's cue);
    /// a timed-out command fails with its own text, not "unavailable".
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn request_timeouts_reach_the_window_and_the_third_says_wedged() {
        let (sessions, events) = recording_sessions();
        let (session, tx) = fed_session(&sessions, &conn("box"), 8);
        for consecutive in 1..=3 {
            tx.send(ClientEvent::RequestTimedOut { cmd: "fs_list".into(), after: Duration::from_secs(30), consecutive }).unwrap();
        }
        session.pump();
        let timeouts: Vec<Value> =
            events.lock_unpoisoned().iter().filter(|(n, _)| n == "remote://timeout").map(|(_, p)| p.clone()).collect();
        assert_eq!(timeouts.len(), 3, "{timeouts:?}");
        assert_eq!(
            timeouts[0],
            json!({ "conn": { "host": "box" }, "cmd": "fs_list", "afterMs": 30000, "consecutive": 1, "wedged": false })
        );
        assert_eq!(timeouts[1]["wedged"], false);
        assert_eq!(timeouts[2]["wedged"], true);

        let err = RemoteError::new(Stage::Session, Kind::Transient, Remedy::Retry).with_detail("the server didn't answer fs_list in 30 s");
        let text = timed_out(&err);
        assert!(text.contains("didn't answer fs_list in 30 s") && !text.contains("unavailable"), "{text}");
    }

    /// #17: "Copy diagnostics" carries the session as it stands (the
    /// link, the first connect, what is outstanding) and a section for the
    /// app log's lines about the host, after the doctor's report.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn copy_diagnostics_reports_the_session_and_the_app_log() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        let text = h.sessions.remedy(&conn("box"), "copy_diagnostics").await.expect("copy_diagnostics");
        let text = text.as_str().expect("text");
        for want in ["--- conch-server session ---", "link      Connected", "connected true", "pending   0", "timeouts  0 in a row", "--- app log, last "] {
            assert!(text.contains(want), "{want:?} in {text}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unknown_remedy_is_an_error() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        assert!(h.sessions.remedy(&conn("box"), "MakeItWork").await.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn show_server_log_answers_the_daemons_log() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        let mut log = Value::Null;
        let mut seen = false;
        for _ in 0..100 {
            log = h.sessions.remedy(&conn("box"), "ShowServerLog").await.expect("ShowServerLog");
            seen = log.as_str().is_some_and(|l| l.contains("client hello"));
            if seen {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(seen, "the log the daemon streamed: {log}");
    }

    // ---- the app's result shapes ----------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_text_answers_the_hash_only_when_asked() {
        let home = Home::new();
        let h = Harness::new(&home);
        let file = home.path().join("doc.txt");
        std::fs::write(&file, "héllo\n").unwrap();
        let path = file.to_string_lossy().into_owned();

        let plain = h.sessions.call(&conn("box"), "fs_read_text", json!({ "path": path })).await.unwrap();
        assert_eq!(plain, json!("héllo\n"));
        let hashed =
            h.sessions.call(&conn("box"), "fs_read_text", json!({ "path": path, "withHash": true })).await.unwrap();
        assert_eq!(hashed, json!({ "text": "héllo\n", "hash": sha256_hex("héllo\n".as_bytes()) }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stale_base_hash_is_a_conflict_with_the_remote_hash() {
        let home = Home::new();
        let h = Harness::new(&home);
        let file = home.path().join("doc.txt");
        std::fs::write(&file, "loaded\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let loaded = sha256_hex(b"loaded\n");
        std::fs::write(&file, "theirs\n").unwrap();

        let e = h
            .sessions
            .call(&conn("box"), "fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": loaded }))
            .await
            .expect_err("a stale base hash must not overwrite");
        let body = e.strip_prefix("conflict:").unwrap_or_else(|| panic!("a conflict: error, got {e:?}"));
        let body: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| panic!("JSON after conflict:, got {e:?}"));
        assert_eq!(body["remoteHash"], sha256_hex(b"theirs\n"), "{e}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "theirs\n");

        // The current hash saves, with the app's null reply.
        let fresh = sha256_hex(b"theirs\n");
        let saved = h
            .sessions
            .call(&conn("box"), "fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": fresh }))
            .await
            .unwrap();
        assert_eq!(saved, Value::Null);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine\n");
    }

    /// A Finder drop names a path on this machine: the client reads it and
    /// streams its contents; the destination is on the server.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn copy_in_sends_the_local_file_or_folder() {
        let server_home = Home::new();
        let local = Home::new();
        let h = Harness::new(&server_home);
        let dest = server_home.path().join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let dest_s = dest.to_string_lossy().into_owned();

        std::fs::write(local.path().join("drop.txt"), "dropped\n").unwrap();
        std::fs::create_dir_all(local.path().join("folder/inner")).unwrap();
        std::fs::write(local.path().join("folder/inner/b.bin"), [0u8, 1, 2, 255]).unwrap();
        std::fs::write(local.path().join("folder/a.txt"), "alpha\n").unwrap();

        let file = local.path().join("drop.txt").to_string_lossy().into_owned();
        let got = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": file, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/drop.txt") }));
        assert_eq!(std::fs::read_to_string(dest.join("drop.txt")).unwrap(), "dropped\n");

        let folder = local.path().join("folder").to_string_lossy().into_owned();
        let got = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": folder, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/folder") }));
        assert_eq!(std::fs::read_to_string(dest.join("folder/a.txt")).unwrap(), "alpha\n");
        assert_eq!(std::fs::read(dest.join("folder/inner/b.bin")).unwrap(), [0, 1, 2, 255]);

        // The same drop again: `exists:`, as for a rename.
        let e = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": file, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap_err();
        assert_eq!(e, r#"exists: "drop.txt" already exists"#);

        // A source missing on this machine fails here, before the server.
        let gone = local.path().join("gone.txt").to_string_lossy().into_owned();
        let e = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": gone, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap_err();
        assert!(!e.is_empty());
        assert!(!dest.join("gone.txt").exists());
    }

    /// The staging area of the drops the server at `home` is receiving.
    fn staged_drops(home: &Home) -> Vec<PathBuf> {
        let data = if cfg!(target_os = "macos") {
            home.path().join("Library/Application Support/term-hut")
        } else {
            home.path().join(".local/share/term-hut")
        };
        match std::fs::read_dir(data.join("drops")) {
            Ok(dir) => dir.map(|e| e.unwrap().path()).collect(),
            Err(_) => Vec::new(),
        }
    }

    /// Bytes that differ from offset to offset, so a piece written at the
    /// wrong place shows.
    fn patterned(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i % 251) as u8 ^ (i >> 16) as u8).collect()
    }

    /// A drop is not limited to one frame: the legacy SFTP upload had no
    /// size limit, so neither may the server path. A file larger than a
    /// whole frame, alone or in a folder of small ones, lands byte for byte,
    /// and nothing stays staged on the host.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_drop_larger_than_one_frame_lands_whole() {
        let server_home = Home::new();
        let local = Home::new();
        let h = Harness::new(&server_home);
        let dest = server_home.path().join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let dest_s = dest.to_string_lossy().into_owned();
        let big = patterned(MAX_FRAME_LEN + 5 * 1024 * 1024 + 7);

        std::fs::write(local.path().join("big.bin"), &big).unwrap();
        let file = local.path().join("big.bin").to_string_lossy().into_owned();
        let got = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": file, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/big.bin") }));
        assert_eq!(sha256_hex(&std::fs::read(dest.join("big.bin")).unwrap()), sha256_hex(&big));
        assert!(staged_drops(&server_home).is_empty(), "{:?}", staged_drops(&server_home));

        let folder = local.path().join("folder");
        std::fs::create_dir_all(folder.join("inner")).unwrap();
        std::fs::write(folder.join("inner/big.bin"), &big).unwrap();
        std::fs::write(folder.join("empty.txt"), "").unwrap();
        for i in 0..40 {
            std::fs::write(folder.join(format!("small-{i}.bin")), patterned(1024 * 1024 + i)).unwrap();
        }
        let got = h
            .sessions
            .call(
                &conn("box"),
                "fs_copy_in",
                json!({ "src": folder.to_string_lossy(), "destDir": dest_s, "overwrite": false, "keepBoth": false }),
            )
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/folder") }));
        assert_eq!(sha256_hex(&std::fs::read(dest.join("folder/inner/big.bin")).unwrap()), sha256_hex(&big));
        assert_eq!(std::fs::read(dest.join("folder/empty.txt")).unwrap(), b"");
        for i in 0..40 {
            assert_eq!(std::fs::read(dest.join(format!("folder/small-{i}.bin"))).unwrap(), patterned(1024 * 1024 + i), "small-{i}");
        }
        assert!(staged_drops(&server_home).is_empty(), "{:?}", staged_drops(&server_home));
    }

    /// A large drop the destination refuses (`exists:`) is refused as a
    /// small one is, with the original untouched and nothing left staged.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_large_drop_leaves_nothing_staged() {
        let server_home = Home::new();
        let local = Home::new();
        let h = Harness::new(&server_home);
        let dest = server_home.path().join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(dest.join("big.bin"), "theirs\n").unwrap();
        std::fs::write(local.path().join("big.bin"), patterned(MAX_FRAME_LEN + 1)).unwrap();
        let e = h
            .sessions
            .call(
                &conn("box"),
                "fs_copy_in",
                json!({
                    "src": local.path().join("big.bin").to_string_lossy(),
                    "destDir": dest.to_string_lossy(),
                    "overwrite": false,
                    "keepBoth": false,
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(e, r#"exists: "big.bin" already exists"#);
        assert_eq!(std::fs::read_to_string(dest.join("big.bin")).unwrap(), "theirs\n");
        assert!(staged_drops(&server_home).is_empty(), "{:?}", staged_drops(&server_home));
    }

    // ---- wake and network changes (D5.2) ----------------------------------------

    /// A transport whose live links the test can cut, whose host it can
    /// make refuse new connections (a laptop whose Wi-Fi went away), and
    /// whose links it can mute: what the app sends while muted never
    /// reaches the host, so a request stays unacknowledged.
    struct Switch {
        inner: MemTransport,
        refusing: std::sync::atomic::AtomicBool,
        cut: tokio::sync::watch::Sender<u64>,
        muted: Arc<std::sync::atomic::AtomicBool>,
    }

    impl Switch {
        fn new(home: &Home, conn: &SshConn) -> Arc<Self> {
            Arc::new(Self {
                inner: home
                    .isolate(MemTransport::new(server_bin(), home.path().to_path_buf(), identifier(conn)))
                    .with_env("CONCH_SERVER_IDLE_MS", "20000"),
                refusing: std::sync::atomic::AtomicBool::new(false),
                cut: tokio::sync::watch::channel(0).0,
                muted: Arc::default(),
            })
        }

        /// Drop (or, with `false`, pass again) what the app sends on every
        /// link. Muted bytes are gone for good, so a link that was muted
        /// mid-frame must be cut before it is trusted again.
        fn mute(&self, muted: bool) {
            self.muted.store(muted, Ordering::SeqCst);
        }

        fn refuse(&self, refusing: bool) {
            self.refusing.store(refusing, Ordering::SeqCst);
        }

        /// Drop every link made so far.
        fn cut_links(&self) {
            self.cut.send_modify(|n| *n += 1);
        }
    }

    impl Transport for Switch {
        fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
            Box::pin(async move {
                if self.refusing.load(Ordering::SeqCst) {
                    return Err(RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_detail("refused"));
                }
                let link = self.inner.connect(reconnect, status).await?;
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let (near, far) = tokio::io::duplex(256 * 1024);
                let mut cut = self.cut.subscribe();
                let muted = self.muted.clone();
                let (mut from_app, mut to_app) = tokio::io::split(far);
                let (mut from_host, mut to_host) = tokio::io::split(link.stream);
                tokio::spawn(async move {
                    let up = async {
                        let mut buf = vec![0u8; 64 * 1024];
                        loop {
                            let n = match from_app.read(&mut buf).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => n,
                            };
                            if !muted.load(Ordering::SeqCst) && to_host.write_all(&buf[..n]).await.is_err() {
                                return;
                            }
                        }
                    };
                    tokio::select! {
                        _ = up => {}
                        _ = tokio::io::copy(&mut from_host, &mut to_app) => {}
                        _ = cut.changed() => {}
                    }
                });
                Ok(Connection { stream: Box::new(near), log: link.log, exit: link.exit })
            })
        }
    }

    /// A connected session for `c` over a `Switch`, whose background retry
    /// (60 s) is far longer than any test waits: only a wake or a network
    /// change can bring it back quickly.
    async fn switched(home: &Home, c: &SshConn) -> (Arc<Sessions>, Arc<Switch>) {
        let switch = Switch::new(home, c);
        let t = switch.clone();
        let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
        let emit: Emit = Arc::new(|_: &str, _: Value| {});
        let timing = Timing {
            heartbeat_interval: Duration::from_millis(500),
            heartbeat_timeout: Duration::from_millis(500),
            reconnect_timeout: Duration::from_secs(2),
            background_retry: Duration::from_secs(60),
        };
        let sessions = Arc::new(Sessions::new(transport_for, emit).with_timing(timing));
        let path = home.path().to_string_lossy().into_owned();
        sessions.call(c, "fs_list", json!({ "path": path })).await.expect("connected");
        (sessions, switch)
    }

    /// Cut `c`'s link with the host refusing, until the session gives up
    /// and waits for its background retry; then let the host accept again.
    async fn disconnect(sessions: &Sessions, switch: &Switch, c: &SshConn) {
        switch.refuse(true);
        switch.cut_links();
        assert!(
            eventually(|| sessions.state(c)["state"] == "disconnected").await,
            "the session gave up: {}",
            sessions.state(c)
        );
        switch.refuse(false);
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(sessions.state(c)["state"], "disconnected", "nothing retries before the 60 s background round");
    }

    /// Plan §2 and T5.2: waking the Mac retries every disconnected
    /// workspace now, instead of after the background backoff.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wake_reconnects_a_disconnected_session_now() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch) = switched(&home, &c).await;
        disconnect(&sessions, &switch, &c).await;

        let woke = std::time::Instant::now();
        sessions.on_wake();
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
        assert!(woke.elapsed() < Duration::from_secs(10), "reconnected {:?} after the wake", woke.elapsed());
        let path = home.path().to_string_lossy().into_owned();
        sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served after the wake");
    }

    /// The same for a network reachability change (a new Wi-Fi network).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_network_change_reconnects_a_disconnected_session_now() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch) = switched(&home, &c).await;
        disconnect(&sessions, &switch, &c).await;

        sessions.on_network_change();
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
    }

    /// A workspace whose FIRST connect failed (restored at login before the
    /// Wi-Fi joined) is retried by a wake or a network change too, not left
    /// in its incident until the user presses Retry (plan §2).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_wake_or_network_change_retries_a_failed_first_connect() {
        for network in [false, true] {
            let home = Home::new();
            let c = conn("box");
            let switch = Switch::new(&home, &c);
            let t = switch.clone();
            let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
            let emit: Emit = Arc::new(|_: &str, _: Value| {});
            let sessions = Sessions::new(transport_for, emit);
            let path = home.path().to_string_lossy().into_owned();

            switch.refuse(true);
            sessions.call(&c, "fs_list", json!({ "path": path })).await.expect_err("the host refuses");
            assert_eq!(sessions.state(&c)["state"], "disconnected");
            switch.refuse(false);
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert_eq!(sessions.state(&c)["state"], "disconnected", "a failed first connect waits for a reason to retry");

            if network {
                sessions.on_network_change();
            } else {
                sessions.on_wake();
            }
            assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
            sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served after the retry");
        }
    }

    /// A transport whose next connect can be held (an install or a probe
    /// that stalls) until released, then failed `Transient` (the network it
    /// started on is gone) or let through; it counts every connect.
    struct Gated {
        inner: MemTransport,
        connects: AtomicUsize,
        hold_next: std::sync::atomic::AtomicBool,
        fail_held: std::sync::atomic::AtomicBool,
        release: tokio::sync::watch::Sender<bool>,
    }

    impl Gated {
        fn new(home: &Home, conn: &SshConn) -> Arc<Self> {
            Arc::new(Self {
                inner: home
                    .isolate(MemTransport::new(server_bin(), home.path().to_path_buf(), identifier(conn)))
                    .with_env("CONCH_SERVER_IDLE_MS", "20000"),
                connects: AtomicUsize::new(0),
                hold_next: std::sync::atomic::AtomicBool::new(false),
                fail_held: std::sync::atomic::AtomicBool::new(false),
                release: tokio::sync::watch::channel(false).0,
            })
        }

        fn connects(&self) -> usize {
            self.connects.load(Ordering::SeqCst)
        }

        fn sessions(self: &Arc<Self>) -> Sessions {
            let t = self.clone();
            let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
            Sessions::new(transport_for, Arc::new(|_: &str, _: Value| {}))
        }
    }

    impl Transport for Gated {
        fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
            Box::pin(async move {
                self.connects.fetch_add(1, Ordering::SeqCst);
                if self.hold_next.swap(false, Ordering::SeqCst) {
                    status.set(ConnectStatus::Installing);
                    let mut released = self.release.subscribe();
                    let _ = released.wait_for(|r| *r).await;
                    if self.fail_held.load(Ordering::SeqCst) {
                        return Err(RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_detail("the network went away"));
                    }
                }
                self.inner.connect(reconnect, status).await
            })
        }
    }

    /// #12: a Retry while the first connect is stuck in its install does
    /// not queue behind it (up to the client's 10 min install limit): it
    /// returns at once, and a new attempt starts and connects.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn retry_replaces_a_first_connect_stalled_in_install() {
        let home = Home::new();
        let c = conn("box");
        let gated = Gated::new(&home, &c);
        let sessions = Arc::new(gated.sessions());
        gated.hold_next.store(true, Ordering::SeqCst);
        let path = home.path().to_string_lossy().into_owned();
        let (s, p) = (sessions.clone(), path.clone());
        let first = tokio::spawn(async move { s.call(&conn("box"), "fs_list", json!({ "path": p })).await });
        assert!(eventually(|| gated.connects() == 1).await, "the first connect is stuck in its install");

        let asked = std::time::Instant::now();
        let args = json!({ "conn": { "host": "box" }, "remedy": "retry" });
        let out = tokio::time::timeout(Duration::from_secs(1), sessions.window_command("remote_remedy", &args))
            .await
            .expect("Retry returns at once")
            .expect("a window command")
            .expect("retry");
        assert!(asked.elapsed() < Duration::from_secs(1), "{:?}", asked.elapsed());
        assert_eq!(out, json!({ "action": "connecting" }));
        assert!(eventually(|| gated.connects() == 2).await, "a new attempt started");
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
        // The command that was waiting rides the new attempt.
        first.await.unwrap().expect("served by the attempt that replaced the stuck one");
        sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served");
    }

    /// #12: an ordinary command waits for a first connect in flight only so
    /// long, then fails `Transient` "still connecting"; the connect goes on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_command_waits_for_a_stuck_first_connect_only_so_long() {
        let home = Home::new();
        let c = conn("box");
        let gated = Gated::new(&home, &c);
        let sessions = Arc::new(gated.sessions().with_gate_wait(Duration::from_millis(300)));
        gated.hold_next.store(true, Ordering::SeqCst);
        let path = home.path().to_string_lossy().into_owned();
        let asked = std::time::Instant::now();
        let err = sessions.call(&c, "fs_list", json!({ "path": path })).await.expect_err("still connecting");
        assert!(asked.elapsed() < Duration::from_secs(3), "{:?}", asked.elapsed());
        assert!(err.contains("still connecting"), "{err}");
        assert_eq!(sessions.state(&c)["state"], "connecting", "the connect goes on");

        gated.release.send_replace(true);
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
        sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served once it connects");
        assert_eq!(gated.connects(), 1, "the waiting command never started another connect");
    }

    /// #11: a network change that arrives while a first connect is in
    /// flight is not dropped: the connect fails on the network it started
    /// on, and the session retries once it ends, well before the 30 s
    /// background retry would have.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_network_change_during_a_first_connect_retries_once_it_ends() {
        for wake in [false, true] {
            let home = Home::new();
            let c = conn("box");
            let gated = Gated::new(&home, &c);
            let sessions = Arc::new(gated.sessions());
            gated.hold_next.store(true, Ordering::SeqCst);
            gated.fail_held.store(true, Ordering::SeqCst);
            let path = home.path().to_string_lossy().into_owned();
            let (s, p) = (sessions.clone(), path.clone());
            let first = tokio::spawn(async move { s.call(&conn("box"), "fs_list", json!({ "path": p })).await });
            assert!(eventually(|| gated.connects() == 1).await);

            if wake {
                sessions.on_wake();
            } else {
                sessions.on_network_change();
            }
            let ended = std::time::Instant::now();
            gated.release.send_replace(true);
            // The command that waited on it may ride the retry (queued
            // while the client reconnects) or fail with the connect's
            // error, depending on which it sees first.
            let _ = first.await.unwrap();
            assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
            assert!(ended.elapsed() < Duration::from_secs(10), "retried {:?} after the release", ended.elapsed());
            assert_eq!(gated.connects(), 2);
            sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served after the retry");
        }
    }

    /// #11: a first connect that failed `Transient` is retried by the
    /// client on its own, and a session it brings up serves commands: the
    /// session follows the client's state, not a flag of its own.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_first_connect_the_client_retries_by_itself_serves_commands() {
        let home = Home::new();
        let c = conn("box");
        let gated = Gated::new(&home, &c);
        let t = gated.clone();
        let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
        let timing = Timing { background_retry: Duration::from_millis(500), ..Timing::default() };
        let sessions = Sessions::new(transport_for, Arc::new(|_: &str, _: Value| {})).with_timing(timing);
        gated.hold_next.store(true, Ordering::SeqCst);
        gated.fail_held.store(true, Ordering::SeqCst);
        gated.release.send_replace(true);
        let path = home.path().to_string_lossy().into_owned();
        sessions.call(&c, "fs_list", json!({ "path": path })).await.expect_err("the first connect fails");
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
        sessions.call(&c, "fs_list", json!({ "path": path })).await.expect("served after the client's own retry");
    }

    /// A wake with no sessions, or none disconnected, is harmless.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_wake_leaves_connected_sessions_alone() {
        let home = Home::new();
        let h = Harness::new(&home);
        h.sessions.on_wake();
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        h.sessions.on_wake();
        h.sessions.on_network_change();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(h.sessions.state(&conn("box"))["state"], "connected");
        assert_eq!(h.fresh_connects("box"), 1, "no new proxy for a link that is up");
    }

    // ---- the window's remote settings and install remedies ----------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_remote_settings_reach_every_workspaces_install() {
        let home = Home::new();
        let h = Harness::new(&home);
        assert_eq!(h.sessions.install_settings().options(&conn("a")), InstallOptions::default());
        let opts = InstallOptions { upload_binary_over_ssh: true, server_dir: Some("/opt/hut".into()), ..Default::default() };
        let settings = |upload: bool, dir: Option<&str>| json!({ "uploadBinaryOverSsh": upload, "serverDir": dir });
        h.sessions.window_command("remote_settings", &settings(true, Some("/opt/hut"))).await.expect("a window command").expect("set");
        assert_eq!(h.sessions.install_settings().options(&conn("a")), opts);
        assert_eq!(h.sessions.install_settings().options(&conn("b")), opts);
        h.sessions.window_command("remote_settings", &settings(false, None)).await.expect("a window command").expect("set");
        assert_eq!(h.sessions.install_settings().options(&conn("a")), InstallOptions::default());
    }

    /// "Upload instead" forces the upload route for that workspace only,
    /// discards the binary its transport verified, and tries again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn upload_instead_of_download_reinstalls_by_upload_and_retries() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-conch-server"));
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("down");
        assert_eq!(h.fresh_connects("dead"), 1);

        h.sessions.remedy(&conn("dead"), "UploadInsteadOfDownload").await.expect("a remedy the app runs");
        let settings = h.sessions.install_settings();
        assert!(settings.options(&conn("dead")).upload_binary_over_ssh, "forced for the workspace");
        assert!(!settings.options(&conn("other")).upload_binary_over_ssh, "and only for it");
        assert!(settings.take_reinstall(&conn("dead")), "the verified binary is discarded");
        assert!(!settings.take_reinstall(&conn("dead")), "once");
        assert!(eventually(|| h.fresh_connects("dead") == 2).await, "and a new attempt runs");

        // A later setting change keeps the workspace's forced upload.
        let later = json!({ "uploadBinaryOverSsh": false, "serverDir": "/opt/hut" });
        h.sessions.window_command("remote_settings", &later).await.expect("a window command").expect("set");
        let opts = settings.options(&conn("dead"));
        assert!(opts.upload_binary_over_ssh && opts.server_dir.as_deref() == Some("/opt/hut"), "{opts:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reinstall_server_discards_the_binary_and_retries() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-conch-server"));
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("down");

        h.sessions.remedy(&conn("dead"), "ReinstallServer").await.expect("a remedy the app runs");
        let settings = h.sessions.install_settings();
        assert!(settings.take_reinstall(&conn("dead")));
        assert!(!settings.take_reinstall(&conn("other")));
        assert!(!settings.options(&conn("dead")).upload_binary_over_ssh, "no upload unless asked");
        assert!(eventually(|| h.fresh_connects("dead") == 2).await, "and a new attempt runs");
    }

    // ---- the window's commands, as ui/src sends them -----------------------------

    /// ui/src/remoteIncident.js `syncServerDir` sends `remote_settings
    /// {serverDir}` at startup and on every change (null when unset), never
    /// `uploadBinaryOverSsh`: a missing field leaves that setting as it was,
    /// and a null `serverDir` unsets it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_settings_takes_the_uis_server_dir_alone() {
        let home = Home::new();
        let h = Harness::new(&home);
        let settings = |h: &Harness| h.sessions.install_settings().options(&conn("a"));
        let run = |args: Value| {
            let sessions = h.sessions.clone();
            async move { sessions.window_command("remote_settings", &args).await.expect("a window command") }
        };
        run(json!({ "uploadBinaryOverSsh": true })).await.expect("upload alone");
        run(json!({ "serverDir": "/opt/hut" })).await.expect("the UI's shape");
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: Some("/opt/hut".into()), ..Default::default() });
        run(json!({ "serverDir": null })).await.expect("unset");
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: None, ..Default::default() });
        run(json!({ "remoteDirect": true })).await.expect("remote.direct");
        assert!(settings(&h).remote_direct, "remoteDirect reaches the install settings");
        run(json!({ "serverDir": null })).await.expect("unset");
        assert!(settings(&h).remote_direct, "a field left out keeps remote.direct");
        run(json!({})).await.expect("nothing at all");
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: None, remote_direct: true });
    }

    /// ui/src/remoteIncident.js `runRemedy` sends `remote_remedy {conn,
    /// remedy, serverDir?}` with the remedy as the incident names it (the
    /// `Remedy` wire form, snake_case), and the server directory when set so
    /// a Retry right after "Set server directory…" installs there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn remote_remedy_takes_the_uis_remedy_names_and_server_dir() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-conch-server"));
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("down");
        let remedy = |remedy: &str, extra: Value| {
            let sessions = h.sessions.clone();
            let mut args = json!({ "conn": { "host": "dead" }, "remedy": remedy });
            if let Value::Object(m) = extra {
                args.as_object_mut().unwrap().extend(m);
            }
            async move { sessions.window_command("remote_remedy", &args).await.expect("a window command") }
        };

        remedy("retry", json!({ "serverDir": "/opt/hut" })).await.expect("retry");
        assert_eq!(h.sessions.install_settings().options(&conn("dead")).server_dir.as_deref(), Some("/opt/hut"));
        assert!(eventually(|| h.fresh_connects("dead") == 2).await, "the retry runs");
        assert!(remedy("show_server_log", json!({})).await.expect("show_server_log").is_string());
        assert!(remedy("copy_diagnostics", json!({})).await.expect("copy_diagnostics").is_string());
        remedy("reinstall_server", json!({})).await.expect("reinstall_server");
        remedy("upload_instead_of_download", json!({})).await.expect("upload_instead_of_download");
        assert!(h.sessions.install_settings().options(&conn("dead")).upload_binary_over_ssh);
        // The variant names the route suite uses keep working.
        remedy("Retry", json!({})).await.expect("Retry");
        assert!(remedy("make_it_work", json!({})).await.is_err(), "not a remedy");
    }

    /// "Copy install command" copies what the backend composed: the
    /// incident's install command.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn copy_install_command_answers_the_incidents_command() {
        let home = Home::new();
        let h = Harness::new(&home);
        let session = h.sessions.session(&conn("box"));
        let mut err = RemoteError::new(Stage::Install, Kind::Fixable, Remedy::CopyInstallCommand);
        err.detail = "curl -fL https://example/conch-server.gz -o x".into();
        session.show("disconnected", None, Some(err));
        let args = json!({ "conn": { "host": "box" }, "remedy": "copy_install_command" });
        let out = h.sessions.window_command("remote_remedy", &args).await.expect("a window command");
        assert_eq!(out, Ok(json!("curl -fL https://example/conch-server.gz -o x")));
    }

    /// `remote_state {conn}` answers the chip's object, and a workspace's
    /// first command shows `connecting` at once (the UI gives it 3 s).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn remote_state_and_the_first_connecting() {
        let home = Home::new();
        let h = Harness::new(&home);
        let args = json!({ "conn": { "host": "box" } });
        let idle = h.sessions.window_command("remote_state", &args).await.expect("a window command").unwrap();
        assert_eq!(idle["state"], "idle");
        let start = std::time::Instant::now();
        let sessions = h.sessions.clone();
        let path = home.path().to_string_lossy().into_owned();
        let call = tokio::spawn(async move { sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await });
        assert!(eventually(|| !h.events("remote://state").is_empty()).await);
        assert!(start.elapsed() < Duration::from_secs(3), "{:?}", start.elapsed());
        assert_eq!(h.events("remote://state")[0]["state"], "connecting");
        call.await.unwrap().expect("served");
        let now = h.sessions.window_command("remote_state", &args).await.expect("a window command").unwrap();
        assert_eq!(now["state"], "connected");
    }

    /// conch-server keys its watch registrations by `clientId`: every one the
    /// app sends carries the requesting client's id, whatever the request
    /// said (a tab can't act as another), and nothing else gains one.
    #[test]
    fn watch_registrations_carry_the_requesting_clients_id() {
        for cmd in ["fs_watch", "fs_unwatch", "fs_watch_files", "git_status_watch", "git_status_unwatch"] {
            let args = json!({ "path": "/r", "conn": { "host": "box" } });
            assert_eq!(
                session_args("tab-7", cmd, args),
                json!({ "path": "/r", "conn": { "host": "box" }, "clientId": "tab-7" }),
                "{cmd}"
            );
            let spoofed = json!({ "path": "/r", "clientId": "tab-1" });
            assert_eq!(session_args("tab-7", cmd, spoofed)["clientId"], "tab-7", "{cmd}");
        }
        for cmd in ["fs_list", "fs_read_text", "git_status", "search_content"] {
            let args = json!({ "path": "/r" });
            assert_eq!(session_args("tab-7", cmd, args.clone()), args, "{cmd}");
        }
    }

    /// Through the session to a real conch-server: a watch registered for a
    /// client is served (the server takes the `clientId`).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_watch_is_registered_for_its_client() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        let c = conn("box");
        for client in ["gui", "tab-1"] {
            h.sessions.call_as(client, &c, "fs_watch", json!({ "path": path })).await.expect("fs_watch");
            h.sessions.call_as(client, &c, "fs_watch_files", json!({ "paths": [] })).await.expect("fs_watch_files");
            h.sessions.call_as(client, &c, "fs_unwatch", json!({ "path": path })).await.expect("fs_unwatch");
        }
    }

    /// Kill -9 every conch-server daemon running in `home` (their pid files).
    fn kill_daemons(home: &Home) {
        let mut stack = vec![home.path().to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.file_name().is_some_and(|n| n == "server.pid") {
                    let pid = std::fs::read_to_string(&path).unwrap_or_default();
                    let _ = std::process::Command::new("kill").args(["-9", pid.trim()]).status();
                }
            }
        }
    }

    /// How many `fs://changed` events have named `dir` (`{root, dirs}`).
    fn changes_in(h: &Harness, dir: &str) -> usize {
        h.events("fs://changed").iter().filter(|p| p.to_string().contains(dir)).count()
    }

    /// Write a new file in `dir` every half second until a new
    /// `fs://changed` names it (a watch registered a moment ago may miss the
    /// first), for up to 10 s.
    async fn a_change_is_reported(h: &Harness, dir: &Path, tag: &str) -> bool {
        let named = dir.to_string_lossy().into_owned();
        let before = changes_in(h, &named);
        for n in 0..20 {
            std::fs::write(dir.join(format!("{tag}-{n}.txt")), "x").unwrap();
            for _ in 0..10 {
                if changes_in(h, &named) > before {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        false
    }

    /// A watch outlives the daemon that served it: a daemon that replaced a
    /// dead one is given the watch again (the session keeps it in the
    /// client's registry), and changes are reported as before.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_daemon_that_replaced_a_dead_one_is_given_the_watches_back() {
        let home = Home::new();
        let dir = home.path().join("watched");
        std::fs::create_dir_all(&dir).unwrap();
        let h = Harness::new(&home);
        let c = conn("box");
        let path = dir.to_string_lossy().into_owned();
        h.sessions.call_as("gui", &c, "fs_watch", json!({ "path": path })).await.expect("fs_watch");
        let client = h.sessions.client(&c).await.unwrap();
        let keys: Vec<String> = client.intents().into_iter().map(|i| i.key).collect();
        assert_eq!(keys, vec!["fs_watch:gui".to_string()], "the watch is kept for its client");
        assert!(a_change_is_reported(&h, &dir, "before").await, "the first daemon never reported a change");

        kill_daemons(&home);
        assert!(
            eventually(|| h.events("remote://restarted").iter().any(|p| p["rehydrated"] == 1)).await,
            "{:?}",
            h.events("remote://restarted")
        );
        assert!(a_change_is_reported(&h, &dir, "after").await, "the fresh daemon doesn't watch the tree");
    }

    /// An unwatch forgets the watch: a daemon that replaced a dead one is not
    /// given it back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_unwatched_tree_is_not_given_back() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call_as("gui", &c, "fs_watch", json!({ "path": path })).await.expect("fs_watch");
        h.sessions.call_as("tab-1", &c, "fs_watch", json!({ "path": path })).await.expect("fs_watch");
        h.sessions.call_as("gui", &c, "fs_unwatch", json!({ "path": path })).await.expect("fs_unwatch");
        let client = h.sessions.client(&c).await.unwrap();
        let keys: Vec<String> = client.intents().into_iter().map(|i| i.key).collect();
        assert_eq!(keys, vec!["fs_watch:tab-1".to_string()], "only the other client's watch is left");

        kill_daemons(&home);
        assert!(
            eventually(|| !h.events("remote://restarted").is_empty()).await,
            "the daemon was never replaced"
        );
        assert_eq!(h.events("remote://restarted")[0]["rehydrated"], 1, "{:?}", h.events("remote://restarted"));
    }

    /// The pids that sent the stub's `initialize` so far.
    fn initialized(log: &Path) -> Vec<String> {
        std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.strip_suffix(" initialize").map(str::to_string))
            .collect()
    }

    /// A language server and a worktree watch outlive the daemon that ran
    /// them, as tree watches do (plan §3 "Rehydration", T5.6): a daemon that
    /// replaced a dead one starts the server again and watches the repo's
    /// worktrees again, with no new `lsp_start` or `watch_worktrees` from
    /// the window. An `unwatch_worktrees` forgets its watch.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_daemon_that_replaced_a_dead_one_is_given_its_language_servers_and_worktree_watches_back() {
        let home = Home::new();
        let repo = home.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let git = std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap();
        assert!(git.success(), "git init");
        let log = home.path().join("stub-lsp.log");
        let h = Harness::new(&home);
        let c = conn("box");
        let root = repo.to_string_lossy().into_owned();
        let cmd = stub_lsp(&log);
        let started = h.sessions.call(&c, "lsp_start", json!({ "root": root, "cmd": cmd })).await.expect("lsp_start");
        assert_eq!(started["state"], "ready", "{started}");
        for anchor in ["a1", "a2"] {
            h.sessions
                .call(&c, "watch_worktrees", json!({ "anchorId": anchor, "repoPath": root }))
                .await
                .expect("watch_worktrees");
        }
        h.sessions.call(&c, "unwatch_worktrees", json!({ "anchorId": "a2" })).await.expect("unwatch_worktrees");
        let client = h.sessions.client(&c).await.unwrap();
        let mut keys: Vec<String> = client.intents().into_iter().map(|i| i.key).collect();
        keys.sort();
        assert_eq!(keys.len(), 2, "the language server and one worktree watch are kept: {keys:?}");
        assert!(keys[0].starts_with("lsp_start:"), "{keys:?}");
        assert_eq!(keys[1], "worktrees:a1", "{keys:?}");
        assert_eq!(initialized(&log).len(), 1, "{:?}", initialized(&log));

        kill_daemons(&home);
        assert!(
            eventually(|| !h.events("remote://restarted").is_empty()).await,
            "the daemon was never replaced"
        );
        assert_eq!(h.events("remote://restarted")[0]["rehydrated"], 2, "{:?}", h.events("remote://restarted"));
        assert!(eventually(|| initialized(&log).len() == 2).await, "the fresh daemon never started the server: {:?}", initialized(&log));
        let pids = initialized(&log);
        assert_ne!(pids[0], pids[1], "a second server, for the fresh daemon");
        let status = h.sessions.call(&c, "lsp_status", json!({ "root": root, "cmd": cmd })).await.expect("lsp_status");
        assert_eq!(status["state"], "ready", "the fresh daemon runs the server: {status}");
    }

    // ---- verifying a mutation the daemon died on (T5.4) ---------------------------

    /// `verify` against a live session, as the chaos suite's dead daemon
    /// leaves it: the command's effect (or its absence) is already on disk.
    async fn verified(home: &Home, cmd: &str, args: Value) -> Result<Value, String> {
        let h = Harness::new(home);
        let client = h.sessions.client(&conn("box")).await.unwrap();
        verify(&client, cmd, &args).await
    }

    fn at(home: &Home, name: &str) -> String {
        home.path().join(name).to_string_lossy().into_owned()
    }

    fn assert_prefix(got: &Result<Value, String>, prefix: &str) {
        match got {
            Err(e) if e.starts_with(prefix) => {}
            other => panic!("expected an error starting {prefix:?}, got {other:?}"),
        }
    }

    /// A dangling symlink is still there: a trash of it did not happen.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_trash_sees_a_dangling_link_that_is_still_there() {
        let home = Home::new();
        std::os::unix::fs::symlink(home.path().join("nowhere"), home.path().join("link")).unwrap();
        assert_prefix(&verified(&home, "fs_trash", json!({ "path": at(&home, "link") })).await, "not done:");
        // Gone is done.
        assert_eq!(verified(&home, "fs_trash", json!({ "path": at(&home, "gone") })).await, Ok(Value::Null));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_rename_sees_a_dangling_link_that_is_still_there() {
        let home = Home::new();
        std::os::unix::fs::symlink(home.path().join("nowhere"), home.path().join("link")).unwrap();
        let args = json!({ "from": at(&home, "link"), "to": at(&home, "moved"), "overwrite": false, "keepBoth": false });
        assert_prefix(&verified(&home, "fs_rename", args).await, "not done:");
    }

    /// A plain rename that happened answers its destination.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_rename_that_happened_answers_the_destination() {
        let home = Home::new();
        std::fs::write(home.path().join("b.txt"), "moved\n").unwrap();
        let args = json!({ "from": at(&home, "a.txt"), "to": at(&home, "b.txt"), "overwrite": false, "keepBoth": false });
        assert_eq!(verified(&home, "fs_rename", args).await, Ok(json!({ "path": at(&home, "b.txt") })));
        // Neither end there: something else happened.
        let args = json!({ "from": at(&home, "x.txt"), "to": at(&home, "y.txt"), "overwrite": false, "keepBoth": false });
        assert_prefix(&verified(&home, "fs_rename", args).await, "unverified:");
    }

    /// A keep-both rename onto a taken name landed on a suffixed sibling the
    /// check can't name: never answer `to`, the file that was already there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_keep_both_rename_never_names_the_file_already_there() {
        let home = Home::new();
        std::fs::write(home.path().join("b.txt"), "already here\n").unwrap();
        std::fs::write(home.path().join("b 2.txt"), "moved\n").unwrap();
        let args = json!({ "from": at(&home, "a.txt"), "to": at(&home, "b.txt"), "overwrite": false, "keepBoth": true });
        assert_prefix(&verified(&home, "fs_rename", args).await, "unverified:");
    }

    /// A create is done only if what's there is what it makes: an empty file
    /// or an empty directory. Anything else was there before (the create
    /// would have failed with `exists:`) or changed since.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_create_checks_what_is_there() {
        let home = Home::new();
        std::fs::write(home.path().join("empty.txt"), "").unwrap();
        std::fs::write(home.path().join("full.txt"), "someone's work\n").unwrap();
        std::fs::create_dir_all(home.path().join("dir")).unwrap();
        std::fs::create_dir_all(home.path().join("busy/inner")).unwrap();

        let create = |name: &str, is_dir: bool| json!({ "path": at(&home, name), "isDir": is_dir });
        assert_eq!(verified(&home, "fs_create", create("empty.txt", false)).await, Ok(Value::Null));
        assert_eq!(verified(&home, "fs_create", create("dir", true)).await, Ok(Value::Null));
        assert_prefix(&verified(&home, "fs_create", create("missing.txt", false)).await, "not done:");
        assert_prefix(&verified(&home, "fs_create", create("full.txt", false)).await, "unverified:");
        assert_prefix(&verified(&home, "fs_create", create("busy", true)).await, "unverified:");
        assert_prefix(&verified(&home, "fs_create", create("dir", false)).await, "unverified:");
        assert_prefix(&verified(&home, "fs_create", create("empty.txt", true)).await, "unverified:");
    }

    /// A save rewrites the file in place (truncate, then write), so a daemon
    /// killed partway can leave it empty or half written. Without a base
    /// hash nothing tells that apart from a save that never ran: only the
    /// saved contents themselves are an answer.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_save_without_a_base_hash_never_claims_nothing_changed() {
        let home = Home::new();
        std::fs::write(home.path().join("saved.txt"), "new\n").unwrap();
        std::fs::write(home.path().join("truncated.txt"), "").unwrap();
        std::fs::write(home.path().join("partial.txt"), "ne").unwrap();
        std::fs::write(home.path().join("old.txt"), "old\n").unwrap();

        let save = |name: &str| json!({ "path": at(&home, name), "contents": "new\n" });
        assert_eq!(verified(&home, "fs_write_text", save("saved.txt")).await, Ok(Value::Null));
        assert_prefix(&verified(&home, "fs_write_text", save("truncated.txt")).await, "unverified:");
        assert_prefix(&verified(&home, "fs_write_text", save("partial.txt")).await, "unverified:");
        assert_prefix(&verified(&home, "fs_write_text", save("old.txt")).await, "unverified:");
    }

    /// With a base hash the check can tell: the file still hashing to the
    /// base was never touched, and anything else (a truncated or partial
    /// file) is unverified.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_save_with_a_base_hash_says_not_done_only_for_the_base() {
        let home = Home::new();
        std::fs::write(home.path().join("untouched.txt"), "old\n").unwrap();
        std::fs::write(home.path().join("truncated.txt"), "").unwrap();
        std::fs::write(home.path().join("partial.txt"), "ne").unwrap();
        std::fs::write(home.path().join("saved.txt"), "new\n").unwrap();

        let base = hut_core::fs::content_hash(b"old\n");
        let save = |name: &str| json!({ "path": at(&home, name), "contents": "new\n", "baseHash": base });
        assert_prefix(&verified(&home, "fs_write_text", save("untouched.txt")).await, "not done:");
        assert_eq!(verified(&home, "fs_write_text", save("saved.txt")).await, Ok(Value::Null));
        assert_prefix(&verified(&home, "fs_write_text", save("truncated.txt")).await, "unverified:");
        assert_prefix(&verified(&home, "fs_write_text", save("partial.txt")).await, "unverified:");
    }

    /// An overwrite rename discards its target before moving the source, so
    /// a source still there with its target gone may have lost the target:
    /// unverified. So is a source still there beside a taken `to` (a
    /// cross-device move places the copy, then removes the source).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_rename_that_may_have_discarded_its_target_is_unverified() {
        let home = Home::new();
        std::fs::write(home.path().join("a.txt"), "source\n").unwrap();
        std::fs::write(home.path().join("c.txt"), "copied\n").unwrap();
        std::fs::write(home.path().join("d.txt"), "placed\n").unwrap();

        let rename = |from: &str, to: &str, overwrite: bool| {
            json!({ "from": at(&home, from), "to": at(&home, to), "overwrite": overwrite, "keepBoth": false })
        };
        // The target was already discarded.
        assert_prefix(&verified(&home, "fs_rename", rename("a.txt", "b.txt", true)).await, "unverified:");
        // Both ends there, with or without overwrite.
        assert_prefix(&verified(&home, "fs_rename", rename("c.txt", "d.txt", true)).await, "unverified:");
        assert_prefix(&verified(&home, "fs_rename", rename("c.txt", "d.txt", false)).await, "unverified:");
        // A plain rename whose source is there and target free never ran.
        assert_prefix(&verified(&home, "fs_rename", rename("a.txt", "b.txt", false)).await, "not done:");
    }

    /// A trash removes a directory tree entry by entry, so a directory still
    /// there may be missing some of its children: unverified. A file still
    /// there (one unlink, all or nothing) was not trashed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_a_trash_of_a_directory_still_there_is_unverified() {
        let home = Home::new();
        std::fs::create_dir_all(home.path().join("half/left")).unwrap();
        std::fs::write(home.path().join("half/left/kept.txt"), "kept\n").unwrap();
        std::fs::write(home.path().join("file.txt"), "kept\n").unwrap();

        assert_prefix(&verified(&home, "fs_trash", json!({ "path": at(&home, "half") })).await, "unverified:");
        assert_prefix(&verified(&home, "fs_trash", json!({ "path": at(&home, "file.txt") })).await, "not done:");
    }

    /// A `new_agent_launch`'s args, as ui/src/newAgent.js sends them: the
    /// printed `th agent run` line with its `label`, the prompt, and where
    /// the prompt is staged (`~/.term-hut/prompts/<slug>.md`).
    fn agent_launch(slug: &str, label: &str, write_only: bool) -> Value {
        json!({
            "command": format!(
                "conch agent run --cwd ~ --label \"{label}\" --permission-mode default --prompt-file ~/.term-hut/prompts/{slug}.md"
            ),
            "prompt": "fix the build\n",
            "promptPath": format!("~/.term-hut/prompts/{slug}.md"),
            "writeOnly": write_only,
        })
    }

    /// An agent's dir on the host, as `th agent run` leaves it: its
    /// `meta.jsonl` names its label and start time (unix seconds), and a
    /// fresh `out.ndjson` keeps the listing from pruning it.
    fn agent_dir(home: &Home, id: &str, label: &str, started_at: u64) {
        let dir = home.path().join(".term-hut/agents").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let meta = json!({ "agent_id": id, "cwd": "~", "label": label, "started_at": started_at });
        std::fs::write(dir.join("meta.jsonl"), format!("{meta}\n")).unwrap();
        std::fs::write(dir.join("out.ndjson"), "").unwrap();
    }

    /// A launch writes its prompt file, then runs `th agent run`, which makes
    /// the agent's dir. One the daemon died on is checked there, never run
    /// again: no prompt file, or another prompt in it, means nothing ran;
    /// a write-only launch whose prompt is there is done; an agent with the
    /// launch's label that started since the prompt was written is the
    /// launch's; and a prompt with no such agent is unverified (the CLI may
    /// still be starting it, or have failed), as is an agent with the label
    /// that started before the prompt was written (an earlier run's).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verifying_an_agent_launch_checks_the_prompt_and_the_agent_dir() {
        let home = Home::new();
        let prompts = home.path().join(".term-hut/prompts");
        std::fs::create_dir_all(&prompts).unwrap();

        assert_prefix(&verified(&home, "new_agent_launch", agent_launch("never", "never run", false)).await, "not done:");
        std::fs::write(prompts.join("other.md"), "an earlier prompt\n").unwrap();
        assert_prefix(&verified(&home, "new_agent_launch", agent_launch("other", "other", false)).await, "not done:");

        std::fs::write(prompts.join("staged.md"), "fix the build\n").unwrap();
        assert_eq!(
            verified(&home, "new_agent_launch", agent_launch("staged", "staged", true)).await,
            Ok(json!({ "agentId": null, "pid": null, "report": ["prompt written to ~/.term-hut/prompts/staged.md"] }))
        );
        assert_prefix(&verified(&home, "new_agent_launch", agent_launch("staged", "nightly", false)).await, "unverified:");

        let written = std::fs::metadata(prompts.join("staged.md")).unwrap().modified().unwrap();
        let written = written.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
        agent_dir(&home, "a-earlier", "nightly", written - 600);
        assert_prefix(&verified(&home, "new_agent_launch", agent_launch("staged", "nightly", false)).await, "unverified:");

        agent_dir(&home, "a-launched", "nightly", written);
        let done = verified(&home, "new_agent_launch", agent_launch("staged", "nightly", false)).await.expect("done");
        assert_eq!(done["agentId"], "a-launched", "{done}");
    }

    /// The label a launch is verified by reads the same off a `conch agent
    /// run` line and a pre-27.1 `th agent run` one.
    #[test]
    fn a_launch_label_reads_the_same_under_either_cli_name() {
        let line = agent_launch("s", "a \\\"b\\\" c", false)["command"].as_str().unwrap().to_string();
        assert!(line.starts_with("conch agent run "), "{line}");
        assert_eq!(launch_label(&line), "a \"b\" c");
        assert_eq!(launch_label(&line.replacen("conch ", "th ", 1)), "a \"b\" c");
    }

    /// T5.4 through the session: a launch whose daemon dies before running
    /// it (`panic@new_agent_launch`) is checked on the fresh daemon and
    /// answered "not done": never relaunched (no prompt staged, no agent),
    /// and never reported done.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_agent_launch_the_daemon_died_on_is_verified_never_relaunched() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, _switch, events) =
            switched_recording(&home, &c, &[("CONCH_SERVER_FAULT", "panic@new_agent_launch")]).await;
        let got = tokio::time::timeout(
            Duration::from_secs(30),
            sessions.call(&c, "new_agent_launch", agent_launch("crashed", "crashed", false)),
        )
        .await
        .expect("the launch is answered");
        assert_prefix(&got, "not done:");
        assert!(!home.path().join(".term-hut/prompts/crashed.md").exists(), "the launch ran again");
        assert!(!home.path().join(".term-hut/agents").exists(), "an agent was started");
        assert!(!named(&events, "remote://restarted").is_empty(), "a fresh daemon: {:?}", events.lock_unpoisoned());
    }

    // ---- routing the conn-less companions (Phase 6) -------------------------------

    fn box_conn() -> Value {
        json!({ "host": "box" })
    }

    fn no_sessions() -> Sessions {
        let transport_for: TransportFor = Arc::new(|conn: &SshConn| {
            Arc::new(MemTransport::new(PathBuf::from("/nonexistent/conch-server"), PathBuf::from("/nonexistent"), identifier(conn)))
                as Arc<dyn Transport>
        });
        Sessions::new(transport_for, Arc::new(|_: &str, _: Value| {}))
    }

    /// A command with a `conn` runs on that conn's session exactly when the
    /// cap table sends its capability to the server: never a terminal, a
    /// local-only command or a local workspace.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_routed_command_runs_where_its_conn_says() {
        let sessions = no_sessions();
        for c in command_caps() {
            let args = json!({ "conn": box_conn(), "path": "/r", "root": "/r" });
            let want = routes_through_server(c.name).then(|| conn("box"));
            assert_eq!(sessions.route("gui", c.name, &args), want, "{}", c.name);
        }
        let full = json!({ "conn": { "host": "box", "user": "me", "port": 2222 }, "path": "/r" });
        assert_eq!(
            sessions.route("gui", "fs_list", &full),
            Some(SshConn { host: "box".into(), user: Some("me".into()), port: Some(2222) })
        );
        for local in [json!({ "path": "/r" }), json!({ "path": "/r", "conn": null })] {
            assert_eq!(sessions.route("gui", "fs_list", &local), None, "{local}");
            assert_eq!(sessions.route("gui", "lsp_hover", &local), None, "{local}");
        }
        assert_eq!(sessions.route("gui", "pty_spawn", &json!({ "termId": "t1", "conn": box_conn() })), None);
        for companion in ["pty_write", "pty_resize", "pty_kill"] {
            assert_eq!(sessions.route("gui", companion, &json!({ "termId": "t1" })), None, "{companion}");
        }
    }

    /// `fs_unwatch` and `fs_watch_files` carry no conn: they go to the host
    /// the same client's tree watch lives on, and stay in the app for a
    /// client whose watch is local (or who has none). One client's record
    /// never moves another's.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_clients_unwatch_and_open_files_follow_its_tree_watch() {
        let sessions = no_sessions();
        let files = json!({ "paths": ["/r/a.rs"] });
        assert_eq!(sessions.route("tab-1", "fs_unwatch", &json!({})), None, "no watch yet: the app's");
        assert_eq!(sessions.route("tab-1", "fs_watch_files", &files), None);

        assert_eq!(sessions.route("tab-1", "fs_watch", &json!({ "path": "/r", "conn": box_conn() })), Some(conn("box")));
        assert_eq!(sessions.route("tab-1", "fs_unwatch", &json!({})), Some(conn("box")));
        assert_eq!(sessions.route("tab-1", "fs_watch_files", &files), Some(conn("box")));
        assert_eq!(sessions.route("tab-2", "fs_unwatch", &json!({})), None, "another client's watch is its own");
        assert_eq!(sessions.route("gui", "fs_watch_files", &files), None);

        // The client's tree moves to another host, then to a local folder.
        assert_eq!(sessions.route("tab-1", "fs_watch", &json!({ "path": "/s", "conn": { "host": "other" } })), Some(conn("other")));
        assert_eq!(sessions.route("tab-1", "fs_unwatch", &json!({})), Some(conn("other")));
        assert_eq!(sessions.route("tab-1", "fs_watch", &json!({ "path": "/l", "conn": null })), None);
        assert_eq!(sessions.route("tab-1", "fs_unwatch", &json!({})), None);
        assert_eq!(sessions.route("tab-1", "fs_watch_files", &files), None);
    }

    /// The open-file set names the conn its paths are on (the editor sends
    /// its local tabs with `conn: null`): it goes where that conn says, not
    /// to the host the client's tree is on, so a tree on a host never takes
    /// this machine's open files there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_open_file_set_that_names_its_conn_goes_there() {
        let sessions = no_sessions();
        assert_eq!(sessions.route("tab-1", "fs_watch", &json!({ "path": "/r", "conn": box_conn() })), Some(conn("box")));
        let local = json!({ "paths": ["/Users/me/notes.md"], "conn": null });
        assert_eq!(sessions.route("tab-1", "fs_watch_files", &local), None, "local paths stay in the app");
        let other = json!({ "paths": ["/srv/a.rs"], "conn": { "host": "other" } });
        assert_eq!(sessions.route("tab-1", "fs_watch_files", &other), Some(conn("other")));
    }

    /// Sessions that never connect (no server binary), emitting into the
    /// returned log: for driving a session's event pump by hand.
    fn recording_sessions() -> (Sessions, Recorded) {
        let transport_for: TransportFor = Arc::new(|conn: &SshConn| {
            Arc::new(MemTransport::new(PathBuf::from("/nonexistent/conch-server"), PathBuf::from("/nonexistent"), identifier(conn)))
                as Arc<dyn Transport>
        });
        let events: Recorded = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock_unpoisoned().push((name.to_string(), payload)));
        (Sessions::new(transport_for, emit), events)
    }

    /// `conn`'s session with its event pump fed from a channel of
    /// `capacity` the test sends on, instead of from its client.
    fn fed_session(sessions: &Sessions, c: &SshConn, capacity: usize) -> (Arc<Session>, broadcast::Sender<ClientEvent>) {
        let session = sessions.session(c);
        let (tx, rx) = broadcast::channel(capacity);
        *session.events.lock_unpoisoned() = rx;
        (session, tx)
    }

    /// A server event is re-emitted only under the namespaces conch-server
    /// pushes for an SSH workspace (`fs://`, `git://`, `lsp://`,
    /// `worktree://`). Anything else a host sends, whether the app's own
    /// events (`remote://state` for some other host, `file://open`,
    /// `update://available`, `anchors://changed`,
    /// `menu://settings`, `ide://tool_call`) or terminal output (SSH
    /// terminals never go through the server), is dropped: a hostile host
    /// can't drive the app's windows.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_the_hosts_own_event_namespaces_are_re_emitted() {
        let (sessions, events) = recording_sessions();
        let (session, tx) = fed_session(&sessions, &conn("box"), 64);
        let allowed = ["fs://changed", "fs://file-changed", "git://status", "lsp://diagnostics", "lsp://status", "worktree://changed"];
        let refused = [
            "remote://state",
            "remote://refresh",
            "remote://incident",
            "file://open",
            "update://available",
            "anchors://changed",
            "menu://settings",
            "ide://tool_call",
            "pty://output/t1",
            "pty://exit/t1",
            "fs:changed",
            "",
        ];
        for name in refused.iter().chain(allowed.iter()) {
            tx.send(ClientEvent::ServerEvent { name: name.to_string(), payload: json!({ "conn": { "host": "elsewhere" } }) }).unwrap();
        }
        session.pump();
        let emitted: Vec<String> = events.lock_unpoisoned().iter().map(|(n, _)| n.clone()).collect();
        assert_eq!(emitted, allowed, "only the host's own namespaces");
    }

    /// Events the session's pump fell too far behind to read are gone like
    /// events the daemon dropped: the window is asked to re-read, once per
    /// gap, and what could still be read is re-emitted in order.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_pump_that_fell_behind_asks_the_window_to_refresh() {
        let (sessions, events) = recording_sessions();
        let (session, tx) = fed_session(&sessions, &conn("box"), 2);
        for i in 0..5 {
            tx.send(ClientEvent::ServerEvent { name: "fs://changed".into(), payload: json!({ "root": "/r", "dirs": [format!("/r/{i}")] }) }).unwrap();
        }
        session.pump();
        // (The chip is set from the client's state too: the gap may have
        // held a `State`. That one is the next test's.)
        let emitted: Vec<(String, Value)> =
            events.lock_unpoisoned().iter().filter(|(n, _)| n != "remote://state").cloned().collect();
        let names: Vec<&str> = emitted.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["remote://refresh", "fs://changed", "fs://changed"], "{emitted:?}");
        assert_eq!(emitted[0].1, json!({ "conn": { "host": "box" } }));
        assert_eq!(emitted[2].1["dirs"], json!(["/r/4"]), "the newest kept, in order");
    }

    /// A panic while a session's lock is held (here in the window's emit,
    /// called from the pump, and on a thread holding the view) poisons
    /// nothing for good (#13): the next pump, `remote_state` and the events
    /// after it all still work, instead of panicking in turn until restart.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_panic_under_a_sessions_lock_does_not_wedge_it() {
        let transport_for: TransportFor = Arc::new(|conn: &SshConn| {
            Arc::new(MemTransport::new(PathBuf::from("/nonexistent/conch-server"), PathBuf::from("/nonexistent"), identifier(conn)))
                as Arc<dyn Transport>
        });
        let events: Recorded = Arc::default();
        let (sink, panicked) = (events.clone(), Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let once = panicked.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| {
            if name == "remote://refresh" && !once.swap(true, Ordering::SeqCst) {
                panic!("a window callback that panics");
            }
            sink.lock_unpoisoned().push((name.to_string(), payload));
        });
        let sessions = Sessions::new(transport_for, emit);
        let (session, tx) = fed_session(&sessions, &conn("box"), 8);

        tx.send(ClientEvent::EventsLost { count: 1 }).unwrap();
        let pumped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| session.pump()));
        assert!(pumped.is_err() && panicked.load(Ordering::SeqCst), "the emit panicked inside the pump");
        let held = session.clone();
        let _ = std::thread::spawn(move || {
            let _view = held.view.lock_unpoisoned();
            panic!("a panic holding the view");
        })
        .join();
        assert!(session.view.is_poisoned());

        assert_eq!(sessions.state(&conn("box"))["state"], "idle", "remote_state still answers");
        tx.send(ClientEvent::EventsLost { count: 1 }).unwrap();
        tx.send(ClientEvent::State(LinkState::Connecting)).unwrap();
        session.pump();
        let names: Vec<String> = events.lock_unpoisoned().iter().map(|(n, _)| n.clone()).collect();
        assert_eq!(names, ["remote://refresh", "remote://state"], "the pump goes on");
        assert_eq!(sessions.state(&conn("box"))["state"], "connecting");
    }

    /// A burst of daemon log lines can't cost the chip a state change
    /// (#16): a `State(Connected)` lost in a flood of 5000 `ServerLog`
    /// events still ends with `remote://state` saying `connected`, re-read
    /// from the client once the pump finds it fell behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_state_change_lost_in_a_log_burst_is_re_read_from_the_client() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.expect("connected");
        let (session, tx) = fed_session(&h.sessions, &conn("box"), 4096);
        // What the window believes after an outage the link has since
        // recovered from.
        session.show("disconnected", None, None);
        for i in 0..100 {
            tx.send(ClientEvent::ServerLog(format!("before {i}"))).unwrap();
        }
        tx.send(ClientEvent::State(LinkState::Connected)).unwrap();
        for i in 0..4900 {
            tx.send(ClientEvent::ServerLog(format!("after {i}"))).unwrap();
        }
        session.pump();
        let last = h.events("remote://state").last().cloned().expect("a state");
        assert_eq!(last["state"], "connected", "{last}");
        assert_eq!(h.sessions.state(&conn("box"))["state"], "connected");
    }

    /// A fresh daemon that replaced a dead one knows nothing of what the
    /// dead one had buffered, nor of what changed while nothing watched:
    /// the window is asked to re-read, as after lost events, besides the
    /// "server restarted" note.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_restarted_daemon_asks_the_window_to_refresh() {
        let (sessions, events) = recording_sessions();
        let (session, tx) = fed_session(&sessions, &conn("box"), 8);
        tx.send(ClientEvent::ServerRestarted { rehydrated: 2 }).unwrap();
        session.pump();
        let emitted = events.lock_unpoisoned().clone();
        assert!(
            emitted.contains(&("remote://restarted".to_string(), json!({ "conn": { "host": "box" }, "rehydrated": 2 }))),
            "{emitted:?}"
        );
        assert!(emitted.contains(&("remote://refresh".to_string(), json!({ "conn": { "host": "box" } }))), "{emitted:?}");
    }

    /// `unwatch_worktrees` follows its `anchorId`'s `watch_worktrees`, and
    /// `lsp_install_cancel` its `id`'s `lsp_install_start`, whichever client
    /// sends them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn worktree_unwatches_and_install_cancels_follow_what_they_stop() {
        let sessions = no_sessions();
        let watch = json!({ "anchorId": "a1", "repoPath": "/r", "conn": box_conn() });
        assert_eq!(sessions.route("gui", "watch_worktrees", &watch), Some(conn("box")));
        assert_eq!(sessions.route("tab-1", "unwatch_worktrees", &json!({ "anchorId": "a1" })), Some(conn("box")));
        assert_eq!(sessions.route("gui", "unwatch_worktrees", &json!({ "anchorId": "a2" })), None, "a local anchor's");

        let install = json!({ "id": "i1", "server": "rust-analyzer", "command": "true", "conn": box_conn() });
        assert_eq!(sessions.route("gui", "lsp_install_start", &install), Some(conn("box")));
        assert_eq!(sessions.route("gui", "lsp_install_cancel", &json!({ "id": "i1" })), Some(conn("box")));
        assert_eq!(sessions.route("gui", "lsp_install_cancel", &json!({ "id": "i9" })), None, "a local install's");
    }

    /// The companion records don't outlive what they are for: an
    /// `unwatch_worktrees` that ran drops its anchor's record, an install
    /// cancelled or finished (`lsp://install` done or failed) drops its id's,
    /// and a release that finished leaves nothing behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn companion_records_go_with_what_they_follow() {
        let (sessions, _events) = recording_sessions();
        let c = conn("box");
        let watch = json!({ "anchorId": "a1", "repoPath": "/r", "conn": box_conn() });
        assert_eq!(sessions.route("gui", "watch_worktrees", &watch), Some(c.clone()));
        let unwatch = json!({ "anchorId": "a1" });
        assert_eq!(sessions.route("gui", "unwatch_worktrees", &unwatch), Some(c.clone()));
        let _ = sessions.call_as("gui", &c, "unwatch_worktrees", unwatch.clone()).await;
        assert_eq!(sessions.route("gui", "unwatch_worktrees", &unwatch), None, "the anchor's record went with its unwatch");

        for (id, how) in [("i1", "cancel"), ("i2", "done"), ("i3", "failed")] {
            let install = json!({ "id": id, "server": "rust-analyzer", "command": "true", "conn": box_conn() });
            assert_eq!(sessions.route("gui", "lsp_install_start", &install), Some(c.clone()));
            let cancel = json!({ "id": id });
            if how == "cancel" {
                let _ = sessions.call_as("gui", &c, "lsp_install_cancel", cancel.clone()).await;
            } else {
                let (session, tx) = fed_session(&sessions, &c, 16);
                let payload = json!({ "id": id, "server": "rust-analyzer", "state": how, "code": null, "detail": null });
                tx.send(ClientEvent::ServerEvent { name: "lsp://install".into(), payload }).unwrap();
                session.pump();
            }
            assert_eq!(sessions.route("gui", "lsp_install_cancel", &cancel), None, "{id}: the install's record went when it {how}");
        }

        // Clients whose trees left the host leave no finished releases
        // behind (the host is unreachable, so each release ends at once).
        assert!(sessions.client(&c).await.is_err(), "no server binary");
        for i in 0..6 {
            let tab = format!("tab-{i}");
            sessions.route(&tab, "fs_watch", &json!({ "path": "/r", "conn": box_conn() }));
            sessions.route(&tab, "fs_watch", &json!({ "path": "/l", "conn": null }));
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let kept = sessions.routes.lock_unpoisoned().releasing.len();
        assert!(kept <= 1, "{kept} releases kept: only the latest may still be listed");
    }

    // ---- the server's events, re-emitted (Phase 6) --------------------------------

    /// The stub language server (docker/sshd-test/stub-lsp.py), logging
    /// every message it gets to `log` as "<pid> <method>".
    fn stub_lsp(log: &Path) -> Vec<String> {
        let stub = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("docker/sshd-test/stub-lsp.py");
        vec![
            "env".into(),
            format!("HUT_STUB_LSP_LOG={}", log.display()),
            "python3".into(),
            stub.to_string_lossy().into_owned(),
        ]
    }

    /// How many `method` messages the stub logged.
    fn stub_count(log: &Path, method: &str) -> usize {
        let text = std::fs::read_to_string(log).unwrap_or_default();
        text.lines().filter(|l| l.split_whitespace().nth(1) == Some(method)).count()
    }

    /// An `lsp_hover` on `path` with `text` (the editor sends the live
    /// buffer with every request).
    fn hover(root: &Path, path: &Path, text: &str, cmd: &[String]) -> Value {
        json!({
            "root": root.to_string_lossy(), "path": path.to_string_lossy(), "langId": "rust",
            "cmd": cmd, "line": 0, "character": 0, "text": text,
        })
    }

    /// The stub's diagnostic for a "TODO" at `line`:`ch`.
    fn todo_at(line: u64, ch: u64) -> Value {
        json!({
            "range": { "start": { "line": line, "character": ch }, "end": { "line": line, "character": ch + 4 } },
            "severity": 2, "source": "hut-stub-lsp", "message": format!("TODO at {line}:{ch}"),
        })
    }

    /// A git repo at `dir` with one commit.
    fn git_repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let git = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@t")
                .status()
                .unwrap()
                .success();
            assert!(ok, "git {args:?}");
        };
        git(&["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("README"), "hi\n").unwrap();
        git(&["add", "README"]);
        git(&["commit", "-q", "-m", "one"]);
    }

    /// Whether `h` emitted an `fs://changed` for `root` naming `dir`.
    fn saw_change(events: &[Value], root: &Path, dir: &Path) -> bool {
        events.iter().any(|p| {
            p["root"] == root.to_string_lossy().as_ref()
                && p["dirs"].as_array().is_some_and(|d| d.iter().any(|x| x == dir.to_string_lossy().as_ref()))
        })
    }

    /// A directory made (and written into) under a watch: FSEvents reports
    /// the new directory, inotify reports it against its parent — the file
    /// inside lands before a watch on the new directory can exist.
    fn saw_new_dir(events: &[Value], root: &Path, dir: &Path) -> bool {
        saw_change(events, root, dir) || saw_change(events, root, dir.parent().unwrap())
    }

    /// An edit a host's language server asks the window to apply
    /// (`lsp://apply-edit`, its WorkspaceEdit) also names the host it came
    /// from as `conn`, so the window applies it to that host's files even
    /// when another workspace is in front. Every other event keeps its
    /// payload untouched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_apply_edit_names_the_host_it_came_from() {
        let home = Home::new();
        let h = Harness::new(&home);
        let session = h.sessions.session(&conn("box"));
        let edit = json!({ "changes": { "file:///r/a.rs": [] } });
        let diagnostics = json!({ "path": "/r/a.rs", "diagnostics": [] });
        session.on_event(ClientEvent::ServerEvent { name: "lsp://apply-edit".into(), payload: edit.clone() });
        session.on_event(ClientEvent::ServerEvent { name: "lsp://diagnostics".into(), payload: diagnostics.clone() });
        let mut want = edit;
        want["conn"] = json!({ "host": "box" });
        assert_eq!(h.events("lsp://apply-edit"), [want]);
        assert_eq!(h.events("lsp://diagnostics"), [diagnostics]);
    }

    /// An SSH session relays its server events only under the namespaces
    /// the server serves it (its terminals are SSH channels, never the
    /// server's), and names its host on an `lsp://apply-edit`, through the
    /// client's event sink as through the pump.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_ssh_session_relays_only_its_own_events() {
        let events: Recorded = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock_unpoisoned().push((name.to_string(), payload)));
        let names = |events: &Recorded| -> Vec<String> {
            events.lock_unpoisoned().drain(..).map(|(n, _)| n).collect()
        };
        let sent = ["pty://output/t1", "fs://changed", "worktree://changed", "anchors://changed", "remote://state", "lsp://diagnostics"];

        let ssh = relay(&conn("box"), emit.clone());
        for name in sent {
            ssh(name, json!({}));
        }
        assert_eq!(names(&events), ["fs://changed", "worktree://changed", "lsp://diagnostics"]);

        ssh("lsp://apply-edit", json!({ "changes": {} }));
        let edits = events.lock_unpoisoned().clone();
        assert_eq!(edits[0].1["conn"], json!({ "host": "box" }));
    }

    /// The host's `layout.changed` (#58) reaches the window as
    /// `layout://changed`, its payload untouched but for the host it came
    /// from, so the window applies it to that host's project whatever
    /// workspace is in front.
    #[test]
    fn a_hosts_layout_change_reaches_the_window_naming_its_host() {
        let events: Recorded = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock_unpoisoned().push((name.to_string(), payload)));
        let ssh = relay(&conn("box"), emit);
        let changed = json!({ "project": "/srv/p", "rev": 3, "ops": [{ "rev": 3, "op": "close", "leaf": "hut_ab12_sh_x1y2z3", "panel": "p1" }] });
        ssh("layout.changed", changed.clone());
        let mut want = changed;
        want["conn"] = json!({ "host": "box" });
        assert_eq!(*events.lock_unpoisoned(), [("layout://changed".to_string(), want)]);
    }

    /// The window's `layout.*` requests ride the session to a real
    /// conch-server's layout (no dispatch arm answers them, `Sessions::route`
    /// sends them by their cap), and the change is pushed back as
    /// `layout://changed` naming the host; a `layout.get` after it answers
    /// the ops since the rev the window had.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_windows_layout_requests_reach_the_hosts_layout_and_come_back_as_events() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        // The test home's holders dir doesn't fit a socket path, so the
        // daemon's layouts go to the shared fallback (`/tmp/hut-<uid>`): a
        // project of this home's own, its file removed after.
        let project = home.path().join("proj").to_string_lossy().into_owned();
        let _gone = LayoutFileGone(project.clone());
        let args = json!({ "conn": { "host": "box" }, "project": project });
        assert_eq!(h.sessions.route("gui", "layout.get", &args), Some(c.clone()));
        let got = h.sessions.call_as("gui", &c, "layout.get", args.clone()).await.expect("layout.get");
        assert_eq!(got["rev"], 0);
        assert_eq!(got["doc"]["v"], 2);
        assert_eq!(got["doc"]["root"], Value::Null, "nothing open");

        let mut open = args.clone();
        open["leaf"] = json!({ "pane": "hut_ab12_sh_x1y2z3" });
        open["panel"] = json!("panel_a1");
        let reply = h.sessions.call_as("gui", &c, "layout.open", open).await.expect("layout.open");
        assert_eq!(reply["rev"], 1);
        assert_eq!(reply["ops"][0]["op"], "open");
        assert_eq!(reply["ops"][0]["panel"], "panel_a1");
        assert_eq!(reply["ops"][0]["index"], 0);
        assert!(eventually(|| !h.events("layout://changed").is_empty()).await, "no layout://changed");
        let pushed = h.events("layout://changed").remove(0);
        assert_eq!(pushed["conn"], json!({ "host": "box" }));
        assert_eq!(pushed["project"], json!(project));
        assert_eq!(pushed["ops"], reply["ops"]);

        let mut since = args;
        since["since_rev"] = json!(0);
        let got = h.sessions.call_as("gui", &c, "layout.get", since).await.expect("layout.get since");
        assert_eq!(got["rev"], 1);
        assert_eq!(got["ops"], reply["ops"]);
    }

    /// Removes a project's layout file from the daemon's fallback layouts
    /// dir when dropped.
    struct LayoutFileGone(String);

    impl Drop for LayoutFileGone {
        fn drop(&mut self) {
            let file = hut_core::layout::Store::new("").file(&self.0);
            let dir = PathBuf::from(format!("/tmp/hut-{}/.layouts", unsafe { libc::getuid() }));
            for f in [file.clone(), file.with_extension("lock")] {
                if let Some(name) = f.file_name() {
                    let _ = std::fs::remove_file(dir.join(name));
                }
            }
        }
    }

    /// A host's `lsp://status` reaches the app under the key the app gave
    /// that server — its connection between command and root — so the
    /// status chip sees it come up.
    #[test]
    fn a_relayed_lsp_status_names_its_host_in_the_key() {
        let events: Recorded = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock_unpoisoned().push((name.to_string(), payload)));
        let c = SshConn { host: "box".into(), user: Some("me".into()), port: Some(2299) };
        let ssh = relay(&c, emit);
        ssh("lsp://status", json!({ "key": "bun x yaml-language-server --stdio@/home/me/proj", "state": "ready" }));
        let got = events.lock_unpoisoned()[0].1.clone();
        assert_eq!(got, json!({ "key": "bun x yaml-language-server --stdio@me@box:2299:/home/me/proj", "state": "ready" }));
        let c = conn("box");
        let cmd = vec!["rust-analyzer".to_string()];
        assert_eq!(hosted_server_key(&hut_core::lsp::Lsp::key(&cmd, "/srv/x"), &c), crate::lsp::server_key(&cmd, "/srv/x", Some(&c)));
    }

    /// T6.1 through the session: a watch registered on the server turns a
    /// file created under it into the app's own `fs://changed` event, name
    /// and payload exactly as hut-core emitted them, within a second.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_watched_change_on_the_host_is_the_apps_fs_event() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let root = home.path().join("tree");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        h.sessions.call_as("gui", &c, "fs_watch", json!({ "path": root.to_string_lossy() })).await.expect("fs_watch");
        tokio::time::sleep(Duration::from_millis(300)).await;

        let touched = std::time::Instant::now();
        std::fs::write(root.join("sub/new.txt"), "x").unwrap();
        assert!(
            eventually(|| saw_change(&h.events("fs://changed"), &root, &root.join("sub"))).await,
            "no fs://changed: {:?}",
            h.events.lock_unpoisoned()
        );
        assert!(touched.elapsed() < Duration::from_secs(1), "{:?} after the touch", touched.elapsed());
        let event = h.events("fs://changed").into_iter().find(|p| saw_change(std::slice::from_ref(p), &root, &root.join("sub"))).unwrap();
        let keys: Vec<&String> = event.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["dirs", "root"], "hut-core's payload, nothing added: {event}");
    }

    /// A client's tree that moves off a host lets go of it there: the
    /// window's tree watch replaces its last one without an unwatch, so the
    /// app unwatches the old host itself (and clears the open files it sent
    /// there). The old host stops pushing that tree's changes, and holds no
    /// intent a fresh daemon would be given back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_tree_that_moves_off_a_host_is_unwatched_there() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let root = home.path().join("tree");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let file = root.join("sub/open.txt");
        std::fs::write(&file, "x").unwrap();
        for (target, cmd, args) in [
            (Some(c.clone()), "fs_watch", json!({ "path": root.to_string_lossy(), "conn": box_conn() })),
            (Some(c.clone()), "fs_watch_files", json!({ "paths": [file.to_string_lossy()] })),
        ] {
            assert_eq!(h.sessions.route("gui", cmd, &args), target, "{cmd}");
            h.sessions.call_as("gui", &c, cmd, args).await.expect(cmd);
        }
        let client = h.sessions.client(&c).await.expect("connected");
        assert_eq!(client.intents().len(), 2, "{:?}", client.intents());
        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::write(root.join("sub/before.txt"), "x").unwrap();
        assert!(eventually(|| saw_change(&h.events("fs://changed"), &root, &root.join("sub"))).await, "the watch is live");

        // The window's tree goes to a local folder.
        assert_eq!(h.sessions.route("gui", "fs_watch", &json!({ "path": "/l", "conn": null })), None);
        assert!(eventually(|| client.intents().is_empty()).await, "intents left on the old host: {:?}", client.intents());
        tokio::time::sleep(Duration::from_millis(500)).await;
        h.events.lock_unpoisoned().clear();
        std::fs::write(root.join("sub/after.txt"), "x").unwrap();
        std::fs::write(&file, "changed").unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(h.events("fs://changed").is_empty(), "the old host still watches: {:?}", h.events("fs://changed"));
        assert!(h.events("fs://file-changed").is_empty(), "the old host still watches the open files");
    }

    /// A web client that is gone for good (its grace ran out) lets go of
    /// everything it had the host watch: its tree, its open files and its
    /// status watches are unwatched there, their intents are forgotten (a
    /// fresh daemon is never given them back), and its conn-less companions
    /// no longer route anywhere. Another client's watch on the same host is
    /// untouched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_client_that_is_gone_lets_go_of_its_watches_on_the_host() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let root = home.path().join("tree");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let file = root.join("sub/open.txt");
        std::fs::write(&file, "x").unwrap();
        let repo = home.path().join("repo");
        git_repo(&repo);
        let repo_s = repo.to_string_lossy().into_owned();
        let other = home.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        for (client, cmd, args) in [
            ("tab-1", "fs_watch", json!({ "path": root.to_string_lossy(), "conn": box_conn() })),
            ("tab-1", "fs_watch_files", json!({ "paths": [file.to_string_lossy()] })),
            ("tab-1", "git_status_watch", json!({ "root": repo_s, "conn": box_conn() })),
            ("gui", "fs_watch", json!({ "path": other.to_string_lossy(), "conn": box_conn() })),
        ] {
            assert_eq!(h.sessions.route(client, cmd, &args), Some(c.clone()), "{client} {cmd}");
            h.sessions.call_as(client, &c, cmd, args).await.expect(cmd);
        }
        let client = h.sessions.client(&c).await.expect("connected");
        assert_eq!(client.intents().len(), 4, "{:?}", client.intents());
        tokio::time::sleep(Duration::from_millis(300)).await;

        h.sessions.release_client("tab-1");
        let keys = || client.intents().into_iter().map(|i| i.key).collect::<Vec<_>>();
        assert!(eventually(|| keys() == ["fs_watch:gui"]).await, "intents left: {:?}", keys());
        assert_eq!(h.sessions.route("tab-1", "fs_unwatch", &json!({})), None, "the gone client routes nowhere");
        assert_eq!(h.sessions.route("gui", "fs_unwatch", &json!({})), Some(c.clone()), "the GUI's watch stays");

        tokio::time::sleep(Duration::from_millis(500)).await;
        h.events.lock_unpoisoned().clear();
        std::fs::write(root.join("sub/after.txt"), "x").unwrap();
        std::fs::write(&file, "changed").unwrap();
        std::fs::write(repo.join("README"), "changed\n").unwrap();
        h.sessions.call_as("gui", &c, "git_status_poke", json!({ "root": repo_s })).await.expect("git_status_poke");
        std::fs::write(other.join("still.txt"), "x").unwrap();
        assert!(eventually(|| saw_change(&h.events("fs://changed"), &other, &other)).await, "the GUI's watch still fires");
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert!(!saw_change(&h.events("fs://changed"), &root, &root.join("sub")), "the host still watches the gone tree");
        assert!(h.events("fs://file-changed").is_empty(), "the host still watches the gone client's open files");
        assert!(
            !h.events("git://status").iter().any(|p| p["root"] == repo_s.as_str()),
            "the host still polls the gone client's repo"
        );
    }

    /// Diagnostics the server's language server publishes, and the git
    /// status service's snapshot, reach the app under their own names with
    /// hut-core's payloads.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn lsp_and_git_events_on_the_host_are_the_apps_events() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let repo = home.path().join("repo");
        git_repo(&repo);
        let log = home.path().join("stub.log");
        let path = repo.join("src/main.rs");

        let text = "fn main() {\n    // TODO: one\n}\n";
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &path, text, &stub_lsp(&log))).await.expect("lsp_hover");
        let want = json!({ "path": path.to_string_lossy(), "diagnostics": [todo_at(1, 7)] });
        assert!(
            eventually(|| h.events("lsp://diagnostics").contains(&want)).await,
            "no lsp://diagnostics {want}: {:?}",
            h.events.lock_unpoisoned()
        );

        h.sessions.call_as("gui", &c, "git_status_watch", json!({ "root": repo.to_string_lossy() })).await.expect("git_status_watch");
        std::fs::write(repo.join("README"), "changed\n").unwrap();
        h.sessions.call_as("gui", &c, "git_status_poke", json!({ "root": repo.to_string_lossy() })).await.expect("git_status_poke");
        assert!(
            eventually(|| h.events("git://status").iter().any(|p| p["root"] == repo.to_string_lossy().as_ref() && p.get("snapshot").is_some())).await,
            "no git://status for the repo: {:?}",
            h.events.lock_unpoisoned()
        );
    }

    // ---- intents and rehydration (T5.6, Phase 6) ------------------------------------

    /// What a routed command asks the daemon to hold open is recorded as an
    /// intent, so a fresh daemon can be given it back: a tree watch, a
    /// status watch, and every open LSP document with the text the editor
    /// last sent (one intent per document, however often it is edited).
    /// Undoing it forgets the intent; a read, or a command that failed,
    /// records nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_session_records_what_a_fresh_daemon_must_be_given_back() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let repo = home.path().join("repo");
        git_repo(&repo);
        let cmd = stub_lsp(&home.path().join("stub.log"));
        let path = repo.join("src/lib.rs");
        let repo_s = repo.to_string_lossy().into_owned();

        h.sessions.call_as("gui", &c, "fs_list", json!({ "path": repo_s })).await.expect("fs_list");
        let client = h.sessions.client(&c).await.expect("connected");
        assert!(client.intents().is_empty(), "a read holds nothing open: {:?}", client.intents());

        h.sessions.call_as("gui", &c, "fs_watch", json!({ "path": repo_s })).await.expect("fs_watch");
        h.sessions.call_as("gui", &c, "git_status_watch", json!({ "root": repo_s })).await.expect("git_status_watch");
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &path, "fn first_version() {}\n", &cmd)).await.expect("hover v1");
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &path, "fn second_version() {}\n", &cmd)).await.expect("hover v2");
        let intents = client.intents();
        assert_eq!(intents.len(), 3, "{intents:?}");
        let shown = format!("{intents:?}");
        assert!(shown.contains("second_version") && !shown.contains("first_version"), "the latest text only: {shown}");

        let missing = home.path().join("missing").to_string_lossy().into_owned();
        h.sessions.call_as("tab-1", &c, "fs_watch", json!({ "path": missing })).await.expect_err("no such dir");
        assert_eq!(client.intents().len(), 3, "a failed watch holds nothing: {:?}", client.intents());

        h.sessions.call_as("gui", &c, "fs_unwatch", json!({})).await.expect("fs_unwatch");
        h.sessions.call_as("gui", &c, "git_status_unwatch", json!({ "root": repo_s })).await.expect("git_status_unwatch");
        let left = client.intents();
        assert_eq!(left.len(), 1, "only the document is still open: {left:?}");
        assert!(format!("{left:?}").contains("second_version"), "{left:?}");
    }

    /// The `conch-server run` daemon's pid for this home's only daemon.
    fn daemon_pid(home: &Home) -> Option<i32> {
        let mut stack = vec![home.path().to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if entry.file_name() == "server.pid" {
                    return std::fs::read_to_string(&path).ok()?.trim().parse().ok();
                }
            }
        }
        None
    }

    fn kill_daemon(home: &Home) -> i32 {
        let pid = daemon_pid(home).expect("a daemon's pid file");
        let ok = std::process::Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap().success();
        assert!(ok, "kill -9 {pid}");
        pid
    }

    /// T5.6/T6.x: a daemon killed with `-9` is replaced by a fresh one, which
    /// is given back every recorded intent: the watch fires again, the status
    /// watch reports again, and the language server is started anew with the
    /// document's latest text, so its diagnostics come back without the
    /// editor asking. `remote://restarted` counts the intents given back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_restarted_daemon_is_given_back_the_watches_and_documents() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let repo = home.path().join("repo");
        git_repo(&repo);
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let log = home.path().join("stub.log");
        let cmd = stub_lsp(&log);
        let path = repo.join("src/main.rs");
        let repo_s = repo.to_string_lossy().into_owned();

        h.sessions.call_as("gui", &c, "fs_watch", json!({ "path": repo_s })).await.expect("fs_watch");
        h.sessions.call_as("gui", &c, "git_status_watch", json!({ "root": repo_s })).await.expect("git_status_watch");
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &path, "// TODO one\n", &cmd)).await.expect("hover v1");
        let latest = "// TODO one\n// TODO two\n";
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &path, latest, &cmd)).await.expect("hover v2");
        assert!(eventually(|| stub_count(&log, "initialize") == 1).await);
        let before = daemon_pid(&home);
        h.events.lock_unpoisoned().clear();

        kill_daemon(&home);
        let want = json!({ "conn": { "host": "box" }, "rehydrated": 3 });
        assert!(
            eventually(|| h.events("remote://restarted").contains(&want)).await,
            "{want}: {:?}",
            h.events("remote://restarted")
        );
        assert_ne!(daemon_pid(&home), before, "a fresh daemon");

        // The document is open in the fresh daemon's language server, with
        // the latest text: its diagnostics arrive unasked.
        let diags = json!({ "path": path.to_string_lossy(), "diagnostics": [todo_at(0, 3), todo_at(1, 3)] });
        assert!(
            eventually(|| h.events("lsp://diagnostics").contains(&diags)).await,
            "no rehydrated diagnostics {diags}: {:?}",
            h.events("lsp://diagnostics")
        );
        assert_eq!(stub_count(&log, "initialize"), 2, "a fresh language server for the fresh daemon");
        assert!(
            eventually(|| h.events("git://status").iter().any(|p| p["root"] == repo_s.as_str())).await,
            "the status watch reports again"
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::create_dir_all(repo.join("after")).unwrap();
        std::fs::write(repo.join("after/x.txt"), "x").unwrap();
        assert!(eventually(|| saw_new_dir(&h.events("fs://changed"), &repo, &repo.join("after"))).await, "the watch fires again");
        assert_eq!(h.events("remote://restarted").len(), 1, "one note");
    }

    /// A document the editor closed is closed on the host (`lsp_close`: the
    /// language server gets `didClose`) and forgotten, so a fresh daemon
    /// that replaced a dead one is given back only the documents still
    /// open. Closing a document that was never opened is a no-op.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_closed_document_is_not_given_back_to_a_restarted_daemon() {
        let home = Home::new();
        let h = Harness::new(&home);
        let c = conn("box");
        let repo = home.path().join("repo");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let log = home.path().join("stub.log");
        let cmd = stub_lsp(&log);
        let (closed, open) = (repo.join("src/closed.rs"), repo.join("src/open.rs"));
        let close = |path: &Path| json!({ "root": repo.to_string_lossy(), "cmd": cmd, "path": path.to_string_lossy() });

        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &closed, "// TODO closed\n", &cmd)).await.expect("hover");
        h.sessions.call_as("gui", &c, "lsp_hover", hover(&repo, &open, "// TODO open\n", &cmd)).await.expect("hover");
        h.sessions.call_as("gui", &c, "lsp_close", close(&closed)).await.expect("lsp_close");
        assert!(eventually(|| stub_count(&log, "textDocument/didClose") == 1).await, "no didClose");
        h.sessions.call_as("gui", &c, "lsp_close", close(&repo.join("src/never.rs"))).await.expect("a no-op");
        let client = h.sessions.client(&c).await.expect("connected");
        let docs: Vec<Value> =
            client.intents().into_iter().filter(|i| i.kind == LSP_DOCUMENT).map(|i| i.payload["path"].clone()).collect();
        assert_eq!(docs, [json!(open.to_string_lossy())], "only the open document is held");
        h.events.lock_unpoisoned().clear();

        kill_daemon(&home);
        let want = json!({ "conn": { "host": "box" }, "rehydrated": 1 });
        assert!(
            eventually(|| h.events("remote://restarted").contains(&want)).await,
            "{want}: {:?}",
            h.events("remote://restarted")
        );
        let reopened = json!({ "path": open.to_string_lossy(), "diagnostics": [todo_at(0, 3)] });
        assert!(eventually(|| h.events("lsp://diagnostics").contains(&reopened)).await, "the open document is back");
        tokio::time::sleep(Duration::from_millis(500)).await;
        let stale = h.events("lsp://diagnostics").into_iter().filter(|p| p["path"] == closed.to_string_lossy().as_ref());
        assert_eq!(stale.count(), 0, "the closed document was opened again");
    }

    /// The documents held for a fresh daemon are bounded: the 64 most
    /// recently used, each with the text last sent, however many the editor
    /// has touched since the app started. Using one again makes it the most
    /// recent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_documents_held_are_the_most_recently_used() {
        let home = Home::new();
        let h = Harness::new(&home);
        let client = h.sessions.session(&conn("box")).client.clone();
        let doc = |n: usize, text: &str| {
            json!({
                "root": "/r", "cmd": ["stub"], "path": format!("/r/{n}.rs"), "langId": "rust",
                "line": 0, "character": 0, "text": text,
            })
        };
        for n in 0..100 {
            hold("lsp_hover", &doc(n, "v1")).expect("a document").apply(&client);
        }
        hold("lsp_completion", &doc(36, "v2")).expect("a document").apply(&client);
        hold("lsp_hover", &doc(100, "v1")).expect("a document").apply(&client);

        let held: Vec<(String, Value)> = client
            .intents()
            .into_iter()
            .filter(|i| i.kind == LSP_DOCUMENT)
            .map(|i| (i.payload["path"].as_str().unwrap().to_string(), i.payload["text"].clone()))
            .collect();
        let mut paths: Vec<&str> = held.iter().map(|(p, _)| p.as_str()).collect();
        paths.sort();
        let mut want: Vec<String> = (38..=100).chain([36]).map(|n| format!("/r/{n}.rs")).collect();
        want.sort();
        assert_eq!(paths, want, "the 64 most recently used");
        assert!(held.iter().any(|(p, t)| p == "/r/36.rs" && t == "v2"), "with the text last sent");
    }

    /// Sessions over `switch`, emitting into the returned log, with a short
    /// heartbeat and background retry.
    async fn switched_recording(
        home: &Home,
        c: &SshConn,
        env: &[(&str, &str)],
    ) -> (Arc<Sessions>, Arc<Switch>, Recorded) {
        let mut switch = Switch::new(home, c);
        {
            let s = Arc::get_mut(&mut switch).unwrap();
            for &(k, v) in env {
                s.inner = s.inner.clone().with_env(k, v);
            }
        }
        let t = switch.clone();
        let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
        let events: Recorded = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock_unpoisoned().push((name.to_string(), payload)));
        let timing = Timing {
            heartbeat_interval: Duration::from_millis(500),
            heartbeat_timeout: Duration::from_millis(500),
            reconnect_timeout: Duration::from_secs(2),
            background_retry: Duration::from_millis(500),
        };
        let sessions = Arc::new(Sessions::new(transport_for, emit).with_timing(timing));
        (sessions, switch, events)
    }

    fn named(events: &Mutex<Vec<(String, Value)>>, name: &str) -> Vec<Value> {
        events.lock_unpoisoned().iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
    }

    /// T6.2 through the session: a dropped link resumes the same daemon, and
    /// a resumed daemon is given nothing again: the language server is still
    /// the first one (`initialize` once, the document opened once), hover
    /// answers within a second, the watch still fires, and there is no
    /// "server restarted" note.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_plain_reconnect_replays_nothing_and_keeps_the_language_server() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch, events) = switched_recording(&home, &c, &[]).await;
        let root = home.path().join("tree");
        std::fs::create_dir_all(&root).unwrap();
        let log = home.path().join("stub.log");
        let cmd = stub_lsp(&log);
        let path = root.join("a.rs");
        let text = "fn needle() {}\n";

        sessions.call_as("gui", &c, "fs_watch", json!({ "path": root.to_string_lossy() })).await.expect("fs_watch");
        sessions.call_as("gui", &c, "lsp_hover", hover(&root, &path, text, &cmd)).await.expect("hover");
        let opened = stub_count(&log, "textDocument/didOpen");
        assert_eq!(stub_count(&log, "initialize"), 1);
        let pid = daemon_pid(&home);

        switch.cut_links();
        assert!(eventually(|| named(&events, "remote://state").iter().any(|s| s["state"] == "reconnecting")).await);
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await, "{}", sessions.state(&c));
        assert_eq!(daemon_pid(&home), pid, "the same daemon");

        let asked = std::time::Instant::now();
        let mut args = hover(&root, &path, text, &cmd);
        args["character"] = json!(4);
        let h = sessions.call_as("gui", &c, "lsp_hover", args).await.expect("hover after the reconnect");
        assert!(asked.elapsed() < Duration::from_secs(1), "hover took {:?}", asked.elapsed());
        assert_eq!(h["contents"]["value"], "`needle`", "{h}");
        assert_eq!(stub_count(&log, "initialize"), 1, "the language server stayed warm");
        assert_eq!(stub_count(&log, "textDocument/didOpen"), opened, "nothing was opened again");
        assert!(named(&events, "remote://restarted").is_empty(), "{:?}", events.lock_unpoisoned());

        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::create_dir_all(root.join("later")).unwrap();
        std::fs::write(root.join("later/x"), "x").unwrap();
        assert!(eventually(|| saw_new_dir(&named(&events, "fs://changed"), &root, &root.join("later"))).await, "the watch survived");
    }

    /// A watch and an unwatch that were still unacknowledged when their
    /// daemon died are not lost: they are registrations the app can make
    /// again, not mutations the user must check. Both calls succeed, the
    /// fresh daemon is given the watch that was asked for (it fires there)
    /// and not the status watch that was dropped (its poller never runs
    /// there), and the registry holds exactly what was last asked.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_watch_and_an_unwatch_in_flight_when_the_daemon_dies_still_land() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch, events) = switched_recording(&home, &c, &[]).await;
        let repo = home.path().join("repo");
        git_repo(&repo);
        let repo_s = repo.to_string_lossy().into_owned();
        sessions.call_as("gui", &c, "git_status_watch", json!({ "root": repo_s })).await.expect("git_status_watch");
        let client = sessions.client(&c).await.expect("connected");
        let before = daemon_pid(&home);

        switch.mute(true);
        let watch = {
            let (sessions, c, repo_s) = (sessions.clone(), c.clone(), repo_s.clone());
            tokio::spawn(async move { sessions.call_as("gui", &c, "fs_watch", json!({ "path": repo_s })).await })
        };
        let unwatch = {
            let (sessions, c, repo_s) = (sessions.clone(), c.clone(), repo_s.clone());
            tokio::spawn(async move { sessions.call_as("gui", &c, "git_status_unwatch", json!({ "root": repo_s })).await })
        };
        assert!(eventually(|| client.unacked() >= 2).await, "both requests sent: {} unacked", client.unacked());
        kill_daemon(&home);
        switch.cut_links();
        switch.mute(false);

        let watched = tokio::time::timeout(Duration::from_secs(20), watch).await.expect("fs_watch answered").unwrap();
        assert!(watched.is_ok(), "fs_watch: {watched:?}");
        let unwatched = tokio::time::timeout(Duration::from_secs(20), unwatch).await.expect("git_status_unwatch answered").unwrap();
        assert!(unwatched.is_ok(), "git_status_unwatch: {unwatched:?}");
        assert!(eventually(|| !named(&events, "remote://restarted").is_empty()).await, "{:?}", events.lock_unpoisoned());
        assert_ne!(daemon_pid(&home), before, "a fresh daemon");
        let keys: Vec<String> = client.intents().into_iter().map(|i| i.key).collect();
        assert_eq!(keys, ["fs_watch:gui"], "the registry is what was last asked");

        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::create_dir_all(repo.join("after")).unwrap();
        std::fs::write(repo.join("after/x.txt"), "x").unwrap();
        assert!(
            eventually(|| saw_new_dir(&named(&events, "fs://changed"), &repo, &repo.join("after"))).await,
            "the watch asked for during the crash is live on the fresh daemon"
        );
        events.lock_unpoisoned().clear();
        std::fs::write(repo.join("README"), "changed\n").unwrap();
        sessions.call_as("gui", &c, "git_status_poke", json!({ "root": repo_s })).await.expect("git_status_poke");
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let statuses = named(&events, "git://status");
        assert!(
            !statuses.iter().any(|p| p["root"] == repo_s.as_str()),
            "the status watch dropped during the crash came back: {statuses:?}"
        );
    }

    /// Events the daemon had to drop while the link was down (its detached
    /// budget, `HUT_SERVER_EVENT_BUDGET` here) can't be replayed, so the app
    /// tells the window to re-read what they would have said:
    /// `remote://refresh {conn}`, once per resync that lost any.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn lost_events_ask_the_window_to_refresh() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch, events) = switched_recording(&home, &c, &[("CONCH_SERVER_EVENT_BUDGET", "1")]).await;
        let root = home.path().join("tree");
        std::fs::create_dir_all(&root).unwrap();
        sessions.call_as("gui", &c, "fs_watch", json!({ "path": root.to_string_lossy() })).await.expect("fs_watch");
        tokio::time::sleep(Duration::from_millis(300)).await;

        switch.refuse(true);
        switch.cut_links();
        tokio::time::sleep(Duration::from_millis(300)).await;
        for i in 0..20 {
            std::fs::create_dir_all(root.join(format!("d{i}"))).unwrap();
            std::fs::write(root.join(format!("d{i}/f")), "x").unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        switch.refuse(false);

        let want = json!({ "conn": { "host": "box" } });
        assert!(
            eventually(|| named(&events, "remote://refresh").contains(&want)).await,
            "no remote://refresh: {:?}",
            events.lock_unpoisoned()
        );
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(named(&events, "remote://refresh"), vec![want], "once");
    }

    /// A reconnect that lost nothing asks for no refresh.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_reconnect_that_lost_nothing_asks_for_no_refresh() {
        let home = Home::new();
        let c = conn("box");
        let (sessions, switch, events) = switched_recording(&home, &c, &[]).await;
        let root = home.path().join("tree");
        std::fs::create_dir_all(&root).unwrap();
        sessions.call_as("gui", &c, "fs_watch", json!({ "path": root.to_string_lossy() })).await.expect("fs_watch");
        switch.cut_links();
        assert!(eventually(|| named(&events, "remote://state").iter().any(|s| s["state"] == "reconnecting")).await);
        assert!(eventually(|| sessions.state(&c)["state"] == "connected").await);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(named(&events, "remote://refresh").is_empty(), "{:?}", events.lock_unpoisoned());
    }
}
