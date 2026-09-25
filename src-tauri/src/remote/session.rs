// One hut-server session per remote workspace (docs/plans/remote-server.md,
// D3.2, D4.1 and E7.1).
//
// Every SSH command whose `hut_proto::caps` route is `fs`, `search` or `git`
// runs on the workspace's `RemoteClient` instead of the legacy SFTP/exec
// arms in ssh.rs. The session for a conn is created lazily by its first
// command and connected exactly once, whatever the number of commands that
// raced to create it: the per-key gate pattern `SshManager` uses for its
// pool, so five commands fired at launch open one proxy, not five (each
// fresh proxy would kill the daemon the previous one started).
//
// Paired devices' workspaces get the same sessions, keyed by their
// `{kind: "peer", id}` conn instead of an `SshConn` (`SessionKey`), over
// `peer::transport::PeerTransport`. Each session also hands the server's
// pushed events (`fs://changed`, `lsp://diagnostics`, `pty://output/<id>`,
// ...) to every window, as its key relays them, and keeps what a command
// registered with the server (a tree watch, the open files, a repo's status
// watch) in the client's registry, so a daemon that replaced a dead one is
// given them again.
//
// The app contract the UI builds against:
// - events `remote://state` {conn, state, status?, error?} on every change
//   of the workspace chip's state ('connecting' | 'connected' |
//   'reconnecting' | 'disconnected'), with the connect stage in progress as
//   `status` (a `ConnectStatus`) and the `RemoteError` when disconnected;
//   `remote://incident` {conn, error} once per incident; and
//   `remote://restarted` {conn, rehydrated} when a fresh daemon replaced one
//   that died. `conn` is the anchor's `{host, user?, port?}`;
// - `remote_state {conn}` answers the current state object (state `idle`
//   for a workspace nothing has been asked of yet), and
//   `remote_remedy {conn, remedy, serverDir?}` runs a `Remedy` named as the
//   incident names it (`retry`, `show_server_log`, `copy_diagnostics`,
//   `copy_install_command`, `reinstall_server`,
//   `upload_instead_of_download`; the variant names work too) and answers
//   its JSON, after taking `serverDir` as the server-directory setting. The
//   rest are the window's: `set_server_directory` opens the setting, and
//   `open_terminal_on_host` opens a terminal;
// - `remote_settings {uploadBinaryOverSsh?, serverDir?}` is how the window
//   hands over its `remote.*` settings (they live in the frontend; ui/src
//   sends only `serverDir`, null when unset); a field left out keeps its
//   setting, and every workspace's next install uses them. The webview's
//   invoke handler and the web dispatch both read these three through
//   `Sessions::window_command`;
// - a wake from sleep or a network change (src/remote/wake.rs) retries every
//   disconnected workspace now and resets its backoff (plan §2, D5.2),
//   including one whose first connect failed (restored at login before the
//   network was up);
// - a first connect that fails is one incident: later commands fail with
//   its error without connecting again, until Retry (or a wake or network
//   change) runs the first connect once more (so the chip reads
//   `connecting`, and a crash loop there trips the breaker). Once a session
//   has been up, the client's own reconnect, background retry and Retry
//   take over;
// - a mutation the client hands back `Unverified` (its daemon died before
//   answering) is checked on the host before anything is reported: done,
//   "not done" (safe to retry), or "unverified" when the check can't tell;
// - results and error strings are the ones the legacy arms return, so the
//   frontend can't tell the carrier apart, except where hut-server is right
//   and legacy was not (saves truncate and land before the reply, gitignore
//   flags, search skips ignored files);
// - `fs_read_text` answers `{text, hash}` when called with `withHash: true`
//   (the plain string otherwise), and `fs_write_text` with a stale
//   `baseHash` fails with `conflict:` followed by the JSON `{remoteHash}`;
// - `fs_copy_in`'s `src` is a path on THIS machine (a Finder drop): the
//   client reads it and sends its contents to the server. Small files ride
//   in the placing request itself; the rest are staged on the host first,
//   one bounded piece at a time, so a drop has no size limit (the legacy
//   SFTP upload had none) and is never held in memory whole.
//
// Test hooks, read from the environment when the app starts:
// - `HUT_REMOTE_LEGACY=1` keeps the legacy SSH arms (the conformance
//   suite's `legacy_ssh` mode) until Phase 8 deletes them;
// - `HUT_REMOTE_MEM_SERVER` / `HUT_REMOTE_MEM_HOME`: every SSH conn's
//   session runs over `MemTransport` with that `hut-server` binary and
//   `$HOME` on this machine instead of over SSH (the `server_mem` mode);
// - `HUT_REMOTE_HEARTBEAT_MS`, `HUT_REMOTE_RECONNECT_TIMEOUT_MS` and
//   `HUT_REMOTE_BACKGROUND_RETRY_MS` shorten Zed's 5 s heartbeat, the 30 s
//   reconnect attempt, and the first 30 s background retry, so the chaos
//   suite can walk a link through disconnected and back in seconds.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use base64::Engine as _;
use hut_client::{ClientConfig, ClientEvent, Intent, MemTransport, Outcome, RemoteClient, RequestError, Timing, Transport};
use hut_proto::caps::{command_cap, Cap, Route};
use hut_proto::codec::MAX_FRAME_LEN;
use hut_proto::heartbeat::LinkState;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};
use tokio::sync::{broadcast, OwnedMutexGuard};
use tokio::task::JoinHandle;

use super::install::{InstallOptions, InstallSettings};
use crate::ssh::SshConn;

/// Keep the legacy SSH arms when set to `1`.
pub const LEGACY_ENV: &str = "HUT_REMOTE_LEGACY";
/// The `hut-server` binary for `MemTransport` sessions.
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
const _: () = assert!(DROP_INLINE_MAX * 2 <= MAX_FRAME_LEN as u64 && DROP_PART_LEN * 2 <= MAX_FRAME_LEN as u64);

/// Makes the transport a conn's session runs over.
pub type TransportFor<K = SshConn> = Arc<dyn Fn(&K) -> Arc<dyn Transport> + Send + Sync>;

/// Emits an app event (`remote://state`, ...) to every window.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Produces the "Copy diagnostics" report for a conn (`th remote doctor`'s
/// text). Blocking: it runs every stage of a connection.
pub type Diagnose<K = SshConn> = Arc<dyn Fn(&K) -> String + Send + Sync>;

/// What sessions are kept per: an SSH workspace's anchor (`SshConn`), or a
/// paired device (`peer::transport::PeerConn`). Everything a session shows
/// the window or needs from the conn goes through here, so the same
/// session manager serves both transports.
pub trait SessionKey: Clone + Eq + std::hash::Hash + Send + Sync + serde::de::DeserializeOwned + 'static {
    /// The `conn` of the `remote://*` events and of `remote_state`.
    fn conn_json(&self) -> Value;
    /// The client's name for the workspace, which incidents are grouped by.
    fn workspace(&self) -> String;
    /// The machine the workspace is on, as a message names it.
    fn host_label(&self) -> String;
    /// What the server's pushed event `name` becomes on this machine's
    /// event bus, if anything.
    fn relay_event(&self, name: &str, payload: Value) -> Option<(String, Value)>;
    /// The part of an install remedy (`ReinstallServer`,
    /// `UploadInsteadOfDownload`) that comes before the Retry it implies.
    fn install_remedy(&self, settings: &InstallSettings, remedy: Remedy);
}

impl SessionKey for SshConn {
    fn conn_json(&self) -> Value {
        conn_json(self)
    }

    fn workspace(&self) -> String {
        identifier(self)
    }

    fn host_label(&self) -> String {
        self.host.clone()
    }

    /// The host's events are this workspace's, verbatim.
    fn relay_event(&self, name: &str, payload: Value) -> Option<(String, Value)> {
        Some((name.to_string(), payload))
    }

    fn install_remedy(&self, settings: &InstallSettings, remedy: Remedy) {
        match remedy {
            Remedy::ReinstallServer => settings.reinstall(self),
            Remedy::UploadInsteadOfDownload => settings.force_upload(self),
            _ => {}
        }
    }
}

/// Whether the legacy SSH arms serve SSH workspaces (`HUT_REMOTE_LEGACY=1`,
/// the conformance suite's `legacy_ssh` mode and the perf baseline).
pub fn legacy() -> bool {
    std::env::var(LEGACY_ENV).as_deref() == Ok("1")
}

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
    let transport_for: TransportFor = match std::env::var_os(MEM_SERVER_ENV) {
        Some(bin) => {
            let home = std::env::var_os(MEM_HOME_ENV).or_else(|| std::env::var_os("HOME")).unwrap_or_default();
            let (bin, home) = (PathBuf::from(bin), PathBuf::from(home));
            Arc::new(move |conn: &SshConn| {
                Arc::new(MemTransport::new(bin.clone(), home.clone(), identifier(conn))) as Arc<dyn Transport>
            })
        }
        None => {
            let (app, settings) = (app.clone(), settings.clone());
            Arc::new(move |conn: &SshConn| {
                let transport = super::transport::SshTransport::new(
                    app.clone(),
                    conn.clone(),
                    identifier(conn),
                    settings.clone(),
                )
                .with_reconnect_timeout(timing.reconnect_timeout);
                Arc::new(transport) as Arc<dyn Transport>
            })
        }
    };
    let events = app.clone();
    let emit: Emit = Arc::new(move |name: &str, payload: Value| crate::web::emit_all(&events, name, payload));
    let mut sessions = Sessions::new(transport_for, emit).with_timing(timing).with_install_settings(settings);
    if std::env::var_os(MEM_SERVER_ENV).is_none() {
        // The doctor runs with the options the workspace's install would.
        let settings = sessions.install_settings().clone();
        let diagnose: Diagnose = Arc::new(move |conn: &SshConn| {
            use tauri::Manager;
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
    out
}

/// Every remote workspace's session: the SSH workspaces' (keyed by their
/// `SshConn`), or the paired devices' (`peer::transport::sessions`).
pub struct Sessions<K: SessionKey = SshConn> {
    transport_for: TransportFor<K>,
    emit: Emit,
    timing: Timing,
    diagnose: Option<Diagnose<K>>,
    settings: Arc<InstallSettings>,
    sessions: Mutex<HashMap<K, Arc<Session>>>,
}

impl<K: SessionKey> Sessions<K> {
    pub fn new(transport_for: TransportFor<K>, emit: Emit) -> Self {
        Self {
            transport_for,
            emit,
            timing: Timing::default(),
            diagnose: None,
            settings: Arc::default(),
            sessions: Mutex::default(),
        }
    }

    /// Run sessions with `timing` instead of Zed's timers.
    pub fn with_timing(mut self, timing: Timing) -> Self {
        self.timing = timing;
        self
    }

    /// What `CopyDiagnostics` runs (without one, it reports the session's
    /// own state).
    pub fn with_diagnose(mut self, diagnose: Diagnose<K>) -> Self {
        self.diagnose = Some(diagnose);
        self
    }

    /// Keep the install settings in `settings`, the store the transports
    /// read theirs from.
    pub fn with_install_settings(mut self, settings: Arc<InstallSettings>) -> Self {
        self.settings = settings;
        self
    }

    /// The install settings: the window's, and what remedies asked for.
    pub fn install_settings(&self) -> &Arc<InstallSettings> {
        &self.settings
    }

    /// The window's `remote.*` settings, for every workspace's next install.
    pub fn set_install_options(&self, opts: InstallOptions) {
        self.settings.set(opts);
    }

    /// The Mac woke from sleep: every session retries now if disconnected,
    /// with its reconnect budget and background backoff reset.
    pub fn on_wake(&self) {
        for session in self.all() {
            session.client.on_wake();
            session.retry_failed_first_connect();
        }
    }

    /// Network reachability changed: the same as a wake.
    pub fn on_network_change(&self) {
        for session in self.all() {
            session.client.on_network_change();
            session.retry_failed_first_connect();
        }
    }

    fn all(&self) -> Vec<Arc<Session>> {
        self.sessions.lock().unwrap().values().cloned().collect()
    }

    /// `conn`'s session, made (not connected) if it has none yet. Its
    /// client hands the server's events to the window (as `conn` relays
    /// them) and gives a fresh daemon the registrations it had.
    fn session(&self, conn: &K) -> Arc<Session> {
        let mut sessions = self.sessions.lock().unwrap();
        sessions
            .entry(conn.clone())
            .or_insert_with(|| {
                let mut config = ClientConfig::new(conn.workspace());
                config.timing = self.timing;
                let client = Arc::new(RemoteClient::new((self.transport_for)(conn), config));
                let (key, emit) = (conn.clone(), self.emit.clone());
                client.set_event_sink(Arc::new(move |name: &str, payload: Value| {
                    if let Some((name, payload)) = key.relay_event(name, payload) {
                        emit(&name, payload);
                    }
                }));
                client.set_rehydrator(Arc::new(|intent: &Intent| (intent.kind.clone(), intent.payload.clone())));
                Session::start(conn.conn_json(), client, self.emit.clone())
            })
            .clone()
    }

    /// `conn`'s session, created and connected by the first caller; every
    /// concurrent caller waits for that one. A failed first connect leaves
    /// the session `disconnected` with its incident until a `Retry`.
    pub async fn client(&self, conn: &K) -> Result<Arc<RemoteClient>, RemoteError> {
        let session = self.session(conn);
        session.ensure_connected().await?;
        Ok(session.client.clone())
    }

    /// Run a routed command on `conn`'s session, with the app's result and
    /// error shapes (see the module comment).
    pub async fn call(&self, conn: &K, cmd: &str, args: Value) -> Result<Value, String> {
        let (mut args, reply, drop) = prepare(cmd, args).await?;
        let client = self.client(conn).await.map_err(|e| unavailable(&e))?;
        if let Some(drop) = drop {
            send_drop(&client, drop, &mut args).await?;
        }
        let registration = registration(cmd, &args);
        let outcome = client.request(cmd, args).await;
        match outcome {
            Ok(Outcome::Done(v)) => {
                if let Some(registration) = registration {
                    registration.apply(&client);
                }
                Ok(reply.shape(v))
            }
            Ok(Outcome::Unverified { cmd, args }) => verify(&client, &cmd, &args).await,
            Err(RequestError::Remote { message }) => Err(message),
            Err(RequestError::Disconnected { error, .. }) => Err(unavailable(&error)),
        }
    }

    /// [`Sessions::call`] on behalf of web client `client` (the GUI's
    /// `crate::GUI_CLIENT`, or a browser tab's id): what the server keeps
    /// per subscriber is kept under `client` ([`session_args`]).
    pub async fn call_as(&self, client: &str, conn: &K, cmd: &str, args: Value) -> Result<Value, String> {
        self.call(conn, cmd, session_args(client, cmd, args)).await
    }

    /// The `remote_state` object for `conn`.
    pub fn state(&self, conn: &K) -> Value {
        let session = self.sessions.lock().unwrap().get(conn).cloned();
        match session {
            Some(session) => {
                session.pump();
                session.view.lock().unwrap().payload(&session.conn_json)
            }
            // Nothing has been asked of the host yet.
            None => json!({ "conn": conn.conn_json(), "state": "idle" }),
        }
    }

    /// Run the remedy named `remedy` (a `hut_proto::Remedy` in its wire form,
    /// `retry`, or by its variant name, `Retry`) for `conn`: `Retry` starts a
    /// new round of attempts, `ReinstallServer` and `UploadInsteadOfDownload`
    /// do too after discarding the verified binary (the latter installing by
    /// upload from then on), `ShowServerLog` answers the daemon's log lines,
    /// `CopyDiagnostics` the doctor report, `CopyInstallCommand` the install
    /// command of the failed install.
    pub async fn remedy(&self, conn: &K, remedy: &str) -> Result<Value, String> {
        let Some(parsed) = parse_remedy(remedy) else { return Err(format!("unknown remedy: {remedy}")) };
        match parsed {
            Remedy::Retry => {
                self.session(conn).retry().await;
                Ok(Value::Null)
            }
            Remedy::ReinstallServer | Remedy::UploadInsteadOfDownload => {
                conn.install_remedy(&self.settings, parsed);
                self.session(conn).retry().await;
                Ok(Value::Null)
            }
            Remedy::ShowServerLog => {
                let session = self.session(conn);
                session.pump();
                let log = session.log.lock().unwrap();
                Ok(json!(log.iter().map(String::as_str).collect::<Vec<_>>().join("\n")))
            }
            Remedy::CopyDiagnostics => {
                let text = match &self.diagnose {
                    Some(diagnose) => {
                        let (diagnose, conn) = (diagnose.clone(), conn.clone());
                        tokio::task::spawn_blocking(move || diagnose(&conn)).await.map_err(|e| e.to_string())?
                    }
                    None => format!("hut-server session: {}\n", self.state(conn)),
                };
                Ok(json!(text))
            }
            // The install command the failed install composed (install.rs
            // puts it in the error's detail); the window copies it.
            Remedy::CopyInstallCommand => {
                let session = self.session(conn);
                session.pump();
                let view = session.view.lock().unwrap();
                match &view.error {
                    Some(err) if err.remedy == Remedy::CopyInstallCommand && !err.detail.is_empty() => Ok(json!(err.detail)),
                    _ => Err(format!("no install command: {} has no failed install to copy one from", conn.host_label())),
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

impl<K: SessionKey> Sessions<K> {
    /// The window's own commands, `remote_state`, `remote_settings` and
    /// `remote_remedy`, from their JSON args: the one reading of them both
    /// the webview's invoke handler and the web dispatch use, so the two
    /// can't drift apart. `None` for any other command.
    pub async fn window_command(&self, cmd: &str, args: &Value) -> Option<Result<Value, String>> {
        fn arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
            serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null)).map_err(|e| format!("bad arg {key}: {e}"))
        }
        Some(match cmd {
            "remote_state" => arg(args, "conn").map(|conn: K| self.state(&conn)),
            // A field left out keeps its setting (the UI only ever sends
            // `serverDir`); a null or empty `serverDir` unsets it.
            "remote_settings" => (|| {
                let upload: Option<bool> = arg(args, "uploadBinaryOverSsh")?;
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
                });
                Ok(Value::Null)
            })(),
            // `serverDir`, when sent, is the setting as the window has it
            // now: a Retry right after "Set server directory…" must install
            // there even if it outran the `remote_settings` update.
            "remote_remedy" => match (arg::<K>(args, "conn"), arg::<String>(args, "remedy"), arg::<Option<String>>(args, "serverDir")) {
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
    client: Arc<RemoteClient>,
    /// Held by whoever runs a first connect (the first command, or a Retry
    /// of a first connect that failed); every other command waits on it.
    gate: Arc<tokio::sync::Mutex<Gate>>,
    /// The client's events, handled in order by `pump`.
    events: Mutex<broadcast::Receiver<ClientEvent>>,
    view: Mutex<View>,
    log: Mutex<VecDeque<String>>,
    emit: Emit,
    /// Pumps the events as they come, for the changes nobody asks about
    /// (a reconnect in the background).
    pumper: Mutex<Option<JoinHandle<()>>>,
    /// The runtime the session was made on, for work started from outside
    /// one (the wake and network-change observers' threads).
    runtime: tokio::runtime::Handle,
}

/// Where a session's first connect stands.
#[derive(Default)]
struct Gate {
    /// A first connect has run.
    tried: bool,
    /// A connect succeeded once; from then on the client recovers by itself.
    connected: bool,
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
    fn start(conn_json: Value, client: Arc<RemoteClient>, emit: Emit) -> Arc<Self> {
        let session = Arc::new(Self {
            conn_json,
            events: Mutex::new(client.subscribe()),
            client,
            gate: Arc::default(),
            view: Mutex::new(View { state: "idle", status: None, error: None }),
            log: Mutex::default(),
            emit,
            pumper: Mutex::default(),
            runtime: tokio::runtime::Handle::current(),
        });
        let mut wake = session.client.subscribe();
        let weak: Weak<Self> = Arc::downgrade(&session);
        let pumper = tokio::spawn(async move {
            loop {
                match wake.recv().await {
                    Ok(_) | Err(RecvError::Lagged(_)) => match weak.upgrade() {
                        Some(session) => session.pump(),
                        None => return,
                    },
                    Err(RecvError::Closed) => return,
                }
            }
        });
        *session.pumper.lock().unwrap() = Some(pumper);
        session
    }

    /// Connect if no connect has run yet. After a failed first connect,
    /// fail with its error until a Retry, instead of trying again for every
    /// command.
    async fn ensure_connected(&self) -> Result<(), RemoteError> {
        let mut gate = self.gate.lock().await;
        if !gate.tried {
            return self.first_connect(&mut gate).await;
        }
        if gate.connected {
            return Ok(());
        }
        self.pump();
        Err(self.client.error().unwrap_or_else(|| {
            RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_detail("not connected")
        }))
    }

    /// Run a first connect, holding the gate.
    async fn first_connect(&self, gate: &mut Gate) -> Result<(), RemoteError> {
        gate.tried = true;
        self.pump();
        self.show("connecting", None, None);
        let result = self.client.connect().await;
        self.pump();
        gate.connected = result.is_ok();
        result.map(|_| ())
    }

    /// Retry: a first connect again if none ever succeeded (so the chip
    /// reads `connecting`, and a crash loop there trips the breaker), else a
    /// new round of the client's reconnect attempts. Returns once it is
    /// under way.
    async fn retry(self: &Arc<Self>) {
        let mut gate: OwnedMutexGuard<Gate> = self.gate.clone().lock_owned().await;
        if gate.connected {
            self.client.retry();
            return;
        }
        let session = self.clone();
        tokio::spawn(async move {
            let _ = session.first_connect(&mut gate).await;
        });
    }

    /// A wake or a network change: run a first connect that failed once
    /// more (the client's own `on_wake` covers a session that has been up).
    /// Nothing while a connect or a command holds the gate, or when no first
    /// connect has run yet.
    fn retry_failed_first_connect(self: &Arc<Self>) {
        let Ok(mut gate) = self.gate.clone().try_lock_owned() else { return };
        if !gate.tried || gate.connected {
            return;
        }
        let session = self.clone();
        self.runtime.spawn(async move {
            let _ = session.first_connect(&mut gate).await;
        });
    }

    /// Handle every client event so far, in order: the chip's state, the
    /// incident and restart notes, and the server log.
    fn pump(&self) {
        let mut events = self.events.lock().unwrap();
        loop {
            match events.try_recv() {
                Ok(event) => self.on_event(event),
                Err(TryRecvError::Lagged(_)) => continue,
                Err(TryRecvError::Empty | TryRecvError::Closed) => return,
            }
        }
    }

    fn on_event(&self, event: ClientEvent) {
        match event {
            ClientEvent::Status(status) => {
                let state = self.view.lock().unwrap().state;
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
                (self.emit)("remote://incident", json!({ "conn": self.conn_json, "error": error }));
            }
            ClientEvent::ServerRestarted { rehydrated } => {
                (self.emit)("remote://restarted", json!({ "conn": self.conn_json, "rehydrated": rehydrated }));
            }
            ClientEvent::ServerLog(line) => {
                let mut log = self.log.lock().unwrap();
                if log.len() == LOG_LINES {
                    log.pop_front();
                }
                log.push_back(line);
            }
            ClientEvent::Reconnected | ClientEvent::RehydrationFailed { .. } => {}
        }
    }

    /// Show the chip as `state`, emitting `remote://state` if that changes
    /// what it shows.
    fn show(&self, state: &'static str, status: Option<ConnectStatus>, error: Option<RemoteError>) {
        let payload = {
            let mut view = self.view.lock().unwrap();
            if view.state == state && view.status == status && view.error == error {
                return;
            }
            *view = View { state, status, error };
            view.payload(&self.conn_json)
        };
        (self.emit)("remote://state", payload);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(pumper) = self.pumper.lock().unwrap().take() {
            pumper.abort();
        }
    }
}

/// The text a command gets while the workspace's server is unavailable:
/// the incident's, the same for every command it failed.
fn unavailable(error: &RemoteError) -> String {
    let stage = serde_json::to_value(error.stage).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    if error.detail.is_empty() {
        format!("hut-server unavailable: the {stage} step failed")
    } else {
        format!("hut-server unavailable: the {stage} step failed: {}", error.detail)
    }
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
            Err(RequestError::Disconnected { error, .. }) => return Err(unavailable(&error)),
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
        _ => Err(unknown()),
    }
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

/// The registrations hut-server keeps per subscriber (a tree watch, the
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

/// A registration a command makes or ends on the server, kept in the
/// client's registry once the server has answered: a fresh daemon after a
/// restart is given every recorded one again (plan §3, "Rehydration"), and
/// one that ended is not.
enum Registration {
    Record(Intent),
    Forget(String),
}

impl Registration {
    fn apply(self, client: &RemoteClient) {
        match self {
            Registration::Record(intent) => client.record_intent(intent),
            Registration::Forget(key) => client.forget_intent(&key),
        }
    }
}

/// What `cmd` with `args` registers or ends: a subscriber's tree watch, its
/// open files, a repo's status watch, a repo's worktree watch, a language
/// server. Keyed like the server keys them (by `clientId`, the root for a
/// status watch, the anchor for a worktree watch, the root and launch
/// command for a language server), and replayed as the same request; a
/// restarted server is replayed as started. Open documents need nothing:
/// every document request carries its text, which the server syncs.
fn registration(cmd: &str, args: &Value) -> Option<Registration> {
    let field = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    let client = field("clientId");
    let record = |key: String| Some(Registration::Record(Intent { key, kind: cmd.to_string(), payload: args.clone() }));
    match cmd {
        "lsp_start" | "lsp_restart" => Some(Registration::Record(Intent {
            key: format!("lsp_start/{}/{}", field("root"), args.get("cmd").unwrap_or(&Value::Null)),
            kind: "lsp_start".to_string(),
            payload: args.clone(),
        })),
        "watch_worktrees" => record(format!("watch_worktrees/{}", field("anchorId"))),
        "unwatch_worktrees" => Some(Registration::Forget(format!("watch_worktrees/{}", field("anchorId")))),
        "fs_watch" => record(format!("fs_watch/{client}")),
        "fs_unwatch" => Some(Registration::Forget(format!("fs_watch/{client}"))),
        "fs_watch_files" => record(format!("fs_watch_files/{client}")),
        "git_status_watch" => record(format!("git_status_watch/{client}/{}", field("root"))),
        "git_status_unwatch" => Some(Registration::Forget(format!("git_status_watch/{client}/{}", field("root")))),
        _ => None,
    }
}

/// Whether `cmd` runs through hut-server for an SSH workspace: its
/// `COMMAND_CAPS` route is the `fs`, `search` or `git` capability.
pub fn routes_through_server(cmd: &str) -> bool {
    command_cap(cmd).is_some_and(|c| matches!(c.route, Route::Cap(Cap::Fs | Cap::Search | Cap::Git)))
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
/// Mac, which a peer is), and a socket path over 100 bytes moves them to the
/// shared `/tmp/hut-<uid>` instead; 7 keeps them in the home dir for homes
/// up to 30 bytes long. 36^7 names are plenty for one user's hosts.
const IDENTIFIER_LEN: usize = 7;

/// The `--identifier` of `conn`'s workspace daemon: stable for the anchor,
/// distinct between anchors, and short and plain enough for a socket path
/// (Zed's `workspace-<id>`, shortened as [`IDENTIFIER_LEN`] explains).
pub fn identifier(conn: &SshConn) -> String {
    // FNV-1a 64 of the pool key: stable across runs and builds, unlike
    // `DefaultHasher`, so a restarted app finds the daemon it left running.
    let mut hash = conn.key().bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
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
mod tests {
    //! The session manager over `MemTransport`: the real `hut-server proxy`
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

    /// The `hut-server` binary, built once per test process with the same
    /// cargo, profile and target dir as this test (Cargo only gives
    /// `CARGO_BIN_EXE_*` to the package that owns a binary).
    fn server_bin() -> PathBuf {
        static BIN: OnceLock<PathBuf> = OnceLock::new();
        BIN.get_or_init(|| {
            let exe = std::env::current_exe().expect("current_exe");
            let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>").to_path_buf();
            let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
            let mut cmd = std::process::Command::new(cargo);
            cmd.args(["build", "--quiet", "-p", "hut-server", "--bin", "hut-server"])
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .env("CARGO_TARGET_DIR", profile_dir.parent().expect("target dir"));
            if profile_dir.file_name().is_some_and(|n| n == "release") {
                cmd.arg("--release");
            }
            assert!(cmd.status().expect("run cargo build -p hut-server").success(), "building hut-server failed");
            profile_dir.join("hut-server")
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
            Self(std::fs::canonicalize(&dir).unwrap())
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            // The test daemons idle out on their own (HUT_SERVER_IDLE_MS).
            let _ = std::fs::remove_dir_all(&self.0);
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

    /// Sessions whose every conn runs `bin` in `home`, the transports they
    /// made (by conn host), and the events they emitted.
    struct Harness {
        sessions: Arc<Sessions>,
        transports: Arc<Mutex<Vec<(String, Arc<Counting>)>>>,
        events: Arc<Mutex<Vec<(String, Value)>>>,
    }

    impl Harness {
        fn new(home: &Home) -> Self {
            Self::with_bin(home, server_bin())
        }

        fn with_bin(home: &Home, bin: PathBuf) -> Self {
            let transports: Arc<Mutex<Vec<(String, Arc<Counting>)>>> = Arc::default();
            let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
            let home = home.path().to_path_buf();
            let made = transports.clone();
            let transport_for: TransportFor = Arc::new(move |conn: &SshConn| {
                let t = Arc::new(Counting {
                    inner: MemTransport::new(bin.clone(), home.clone(), identifier(conn))
                        .with_env("HUT_SERVER_IDLE_MS", "20000"),
                    fresh: AtomicUsize::new(0),
                    reconnects: AtomicUsize::new(0),
                });
                made.lock().unwrap().push((conn.host.clone(), t.clone()));
                t as Arc<dyn Transport>
            });
            let sink = events.clone();
            let emit: Emit = Arc::new(move |name: &str, payload: Value| {
                sink.lock().unwrap().push((name.to_string(), payload));
            });
            Self { sessions: Arc::new(Sessions::new(transport_for, emit)), transports, events }
        }

        /// Proxies started for `host`, fresh ones, over every transport made
        /// for it.
        fn fresh_connects(&self, host: &str) -> usize {
            let t = self.transports.lock().unwrap();
            t.iter().filter(|(h, _)| h == host).map(|(_, c)| c.fresh.load(Ordering::SeqCst)).sum()
        }

        fn events(&self, name: &str) -> Vec<Value> {
            self.events.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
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

    #[test]
    fn exactly_the_fs_search_and_git_commands_route_through_the_server() {
        for c in command_caps() {
            let want = matches!(c.route, Route::Cap(Cap::Fs | Cap::Search | Cap::Git));
            assert_eq!(routes_through_server(c.name), want, "{}", c.name);
        }
        // Commands that take no conn never reach a session.
        assert!(!routes_through_server("cli_status"));
        assert!(!routes_through_server("no_such_command"));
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
        let h = Harness::with_bin(&home, home.path().join("no-such-hut-server"));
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

    /// A transport whose live links the test can cut, and whose host it can
    /// make refuse new connections: a laptop whose Wi-Fi went away.
    struct Switch {
        inner: MemTransport,
        refusing: std::sync::atomic::AtomicBool,
        cut: tokio::sync::watch::Sender<u64>,
    }

    impl Switch {
        fn new(home: &Home, conn: &SshConn) -> Arc<Self> {
            Arc::new(Self {
                inner: MemTransport::new(server_bin(), home.path().to_path_buf(), identifier(conn))
                    .with_env("HUT_SERVER_IDLE_MS", "20000"),
                refusing: std::sync::atomic::AtomicBool::new(false),
                cut: tokio::sync::watch::channel(0).0,
            })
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
                let (near, mut far) = tokio::io::duplex(256 * 1024);
                let mut cut = self.cut.subscribe();
                let mut stream = link.stream;
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut stream, &mut far) => {}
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
        let opts = InstallOptions { upload_binary_over_ssh: true, server_dir: Some("/opt/hut".into()) };
        h.sessions.set_install_options(opts.clone());
        assert_eq!(h.sessions.install_settings().options(&conn("a")), opts);
        assert_eq!(h.sessions.install_settings().options(&conn("b")), opts);
        h.sessions.set_install_options(InstallOptions::default());
        assert_eq!(h.sessions.install_settings().options(&conn("a")), InstallOptions::default());
    }

    /// "Upload instead" forces the upload route for that workspace only,
    /// discards the binary its transport verified, and tries again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn upload_instead_of_download_reinstalls_by_upload_and_retries() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-hut-server"));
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
        h.sessions.set_install_options(InstallOptions { upload_binary_over_ssh: false, server_dir: Some("/opt/hut".into()) });
        let opts = settings.options(&conn("dead"));
        assert!(opts.upload_binary_over_ssh && opts.server_dir.as_deref() == Some("/opt/hut"), "{opts:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reinstall_server_discards_the_binary_and_retries() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-hut-server"));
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
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: Some("/opt/hut".into()) });
        run(json!({ "serverDir": null })).await.expect("unset");
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: None });
        run(json!({})).await.expect("nothing at all");
        assert_eq!(settings(&h), InstallOptions { upload_binary_over_ssh: true, server_dir: None });
    }

    /// ui/src/remoteIncident.js `runRemedy` sends `remote_remedy {conn,
    /// remedy, serverDir?}` with the remedy as the incident names it (the
    /// `Remedy` wire form, snake_case), and the server directory when set so
    /// a Retry right after "Set server directory…" installs there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn remote_remedy_takes_the_uis_remedy_names_and_server_dir() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-hut-server"));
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
        err.detail = "curl -fL https://example/hut-server.gz -o x".into();
        session.show("disconnected", None, Some(err));
        let args = json!({ "conn": { "host": "box" }, "remedy": "copy_install_command" });
        let out = h.sessions.window_command("remote_remedy", &args).await.expect("a window command");
        assert_eq!(out, Ok(json!("curl -fL https://example/hut-server.gz -o x")));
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

    /// hut-server keys its watch registrations by `clientId`: every one the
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

    /// Through the session to a real hut-server: a watch registered for a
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

    /// Kill -9 every hut-server daemon running in `home` (their pid files).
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
        assert_eq!(keys, vec!["fs_watch/gui".to_string()], "the watch is kept for its client");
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
        assert_eq!(keys, vec!["fs_watch/tab-1".to_string()], "only the other client's watch is left");

        kill_daemons(&home);
        assert!(
            eventually(|| !h.events("remote://restarted").is_empty()).await,
            "the daemon was never replaced"
        );
        assert_eq!(h.events("remote://restarted")[0]["rehydrated"], 1, "{:?}", h.events("remote://restarted"));
    }

    /// The stub language server (docker/sshd-test/stub-lsp.py) under
    /// python3, logging each message it receives to `log` as
    /// "<pid> <method>".
    fn stub_lsp(log: &Path) -> Vec<String> {
        let stub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/stub-lsp.py");
        vec![
            "env".to_string(),
            format!("HUT_STUB_LSP_LOG={}", log.display()),
            "python3".to_string(),
            stub.to_string_lossy().into_owned(),
        ]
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
        assert!(keys[0].starts_with("lsp_start/"), "{keys:?}");
        assert_eq!(keys[1], "watch_worktrees/a1", "{keys:?}");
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

    /// The text of a `pty://output/*` payload.
    fn pty_text(payload: &Value) -> String {
        match &payload["bytes"] {
            Value::Array(b) => String::from_utf8_lossy(&b.iter().filter_map(Value::as_u64).map(|x| x as u8).collect::<Vec<u8>>())
                .into_owned(),
            Value::String(s) => s.clone(),
            _ => String::new(),
        }
    }

    /// The server's pushed events reach the window once each across a
    /// resync: a shell's output written while the link was cut arrives
    /// after the resume, and nothing it replays is shown twice.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pushed_events_reach_the_window_once_across_a_resync() {
        let home = Home::new();
        let c = conn("box");
        let switch = Switch::new(&home, &c);
        let t = switch.clone();
        let transport_for: TransportFor = Arc::new(move |_: &SshConn| t.clone() as Arc<dyn Transport>);
        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let sink = events.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| sink.lock().unwrap().push((name.to_string(), payload)));
        let sessions = Sessions::new(transport_for, emit);
        let output = || -> String {
            events.lock().unwrap().iter().filter(|(n, _)| n == "pty://output/t1").map(|(_, p)| pty_text(p)).collect()
        };
        let path = home.path().to_string_lossy().into_owned();
        sessions
            .call(&c, "pty_spawn", json!({ "termId": "t1", "cwd": path, "cols": 80, "rows": 24 }))
            .await
            .expect("pty_spawn");
        // Output before the cut, and output the shell writes while the link
        // is down (the typed line shows `$((6*7))`, never the sum).
        let line = "echo ONE-$((6*7)); sleep 1; echo TWO-$((6*7))\n";
        sessions.call(&c, "pty_write", json!({ "termId": "t1", "data": line })).await.expect("pty_write");
        assert!(eventually(|| output().contains("ONE-42")).await, "no output: {:?}", output());
        switch.cut_links();
        assert!(eventually(|| output().contains("TWO-42")).await, "the output written while cut never arrived: {:?}", output());
        tokio::time::sleep(Duration::from_millis(500)).await;
        let text = output();
        assert_eq!(text.matches("ONE-42").count(), 1, "{text:?}");
        assert_eq!(text.matches("TWO-42").count(), 1, "{text:?}");
        assert!(sessions.state(&c)["state"] == "connected", "{}", sessions.state(&c));
        let _ = sessions.call(&c, "pty_kill", json!({ "termId": "t1" })).await;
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
}
