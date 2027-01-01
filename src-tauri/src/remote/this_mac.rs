// This Mac: the machine the app itself runs on, when the app is the sandboxed
// touch build (the iPad app on an Apple silicon Mac, as TestFlight installs
// it). The sandbox can't run a shell with the person's own file access, so a
// conch-server outside it does, installed by a command the person runs once
// (`command`: this release's server, checked against the manifest, then its
// `link <this app's key>`, which leaves it running as a LaunchAgent), and the
// app reaches it over the direct link: TLS 1.3 with
// X25519MLKEM768 only, on loopback (hut_client::direct, conch-server's
// `direct` and `link`).
//
// To the rest of the app it is one more server, so its files, git, search,
// agents and panes go through its session as any server's do. Its `SshConn`
// names the reserved host [`HOST`], which can't resolve (RFC 6761), and three
// things differ for it:
//
// - its session's transport is [`ThisMacTransport`] alone: there is no SSH to
//   fall back on, and `SshManager` refuses to dial it;
// - its panes are listed, started, read and stopped over the session's `term`
//   cap (`attach`, `list`, `kill`, `capture`), where remote::holders runs
//   scripts over SSH for any other host;
// - a pane whose session drops waits for it ([`Parked`]) instead of moving to
//   an SSH channel, and goes on from the byte it had got to.
//
// Its version. The server speaks to any app of its protocol version, so one
// older than the app still connects, and is asked once to replace itself with
// the app's release (`server.update`, hut_proto::update). One that can't, or
// whose protocol this app doesn't speak, is `outdated`: the setup sheet says so
// and shows the command, which installs this release's.
//
// What is kept (`this-mac.json` in the app's config dir) is where the server
// is and the certificate it must present, which the person pasted from the
// command's output. Neither is secret. The app's key stays in the Keychain
// (device_key.rs).

use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use hut_client::direct::{DeviceKey, DirectError, DirectTransport, ServerPin};
use hut_client::transport::BoxFuture;
use hut_client::{Attempt, Connection, Outcome, RemoteClient, RequestError, StatusSink, Transport};
use hut_proto::caps::Cap;
use hut_proto::hello::{Hello, Negotiated, PROTO_VERSION};
use hut_proto::identity::IdentityInfo;
use hut_proto::install::{asset_url, binary_name, compare_versions, Target, SERVER_DIR};
use hut_proto::manifest::{self, Manifest};
use hut_proto::term as proto;
use hut_proto::update;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};

use super::session::{Emit, Sessions};
use super::term::{Channel, ChannelOut, Channels};
use crate::panes::{HeldPane, RemoteAttach, RemotePane};
use crate::shells::{check_project, check_session};
use crate::ssh::{SshConn, SshManager};
use crate::PtyGrid;

/// The reserved host This Mac's `SshConn` names (ui/src/thisMac.js has it
/// too). `.invalid` never resolves, so nothing can dial it by mistake.
pub const HOST: &str = "this-mac.invalid";

/// The record file, in the app's config dir.
pub const FILE: &str = "this-mac.json";

/// Where `conch-server link --to` leaves its identity, beside the record.
const HANDED: &str = "this-mac-link.json";

/// The command to run, as the sheet shows it, kept beside it for a script or a
/// helper app outside the sandbox. It holds this app's public key, no secret.
const COMMAND: &str = "this-mac-command";

/// How long linking waits for the server just started to answer.
const LINK_WAIT: Duration = Duration::from_secs(4);

/// Whether `conn` is This Mac.
pub fn is(conn: &SshConn) -> bool {
    conn.host.eq_ignore_ascii_case(HOST)
}

/// What an SSH command for This Mac is answered with.
pub const NOT_SSH: &str = "This Mac isn't reached over SSH";

fn not_linked() -> RemoteError {
    RemoteError::new(Stage::Connect, Kind::Fixable, Remedy::Retry)
        .with_detail("This Mac isn't set up yet: add it from Servers")
}

// --- The record ----------------------------------------------------------------

/// Where This Mac's server is, as this device knows it.
#[derive(Default)]
pub struct ThisMac {
    path: Option<PathBuf>,
    info: Mutex<Option<IdentityInfo>>,
    version: Mutex<Version>,
}

/// What this run of the app knows of the server's version.
#[derive(Default)]
struct Version {
    /// The build of a server that has to be installed again by hand.
    outdated: Option<String>,
    /// The sheet was asked for because of it.
    announced: bool,
    /// The older build asked to update itself, and whether what came of it
    /// has been said. Each is asked once a run.
    asked: Option<(String, bool)>,
}

impl ThisMac {
    /// The record in `path` (none if it is missing or unreadable), saved back
    /// there on every change.
    pub fn load(path: PathBuf) -> Self {
        let info = std::fs::read_to_string(&path).ok().and_then(|t| identity(&t).ok());
        Self { path: Some(path), info: Mutex::new(info), version: Mutex::default() }
    }

    pub fn get(&self) -> Option<IdentityInfo> {
        self.lock().clone()
    }

    /// Keep `info` (`None`: forget it).
    pub fn set(&self, info: Option<IdentityInfo>) -> Result<(), String> {
        let mut kept = self.lock();
        if let Some(path) = &self.path {
            match &info {
                Some(info) => {
                    path.parent().map_or(Ok(()), std::fs::create_dir_all).map_err(|e| e.to_string())?;
                    let tmp = path.with_extension("json.tmp");
                    std::fs::write(&tmp, info.to_json()).map_err(|e| e.to_string())?;
                    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
                }
                None => match std::fs::remove_file(path) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
                    _ => {}
                },
            }
        }
        *kept = info;
        Ok(())
    }

    /// The file the command hands the identity over in, its folder made.
    fn handed(&self) -> Option<PathBuf> {
        let path = self.path.as_ref()?.with_file_name(HANDED);
        std::fs::create_dir_all(path.parent()?).ok()?;
        Some(path)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<IdentityInfo>> {
        self.info.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn version(&self) -> std::sync::MutexGuard<'_, Version> {
        self.version.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Whether its server has to be installed again with the command.
    fn outdated(&self) -> bool {
        self.version().outdated.is_some()
    }

    /// The command was run: whatever was known of the server before is gone.
    fn renewed(&self) {
        *self.version() = Version::default();
    }

    /// Whether the window should open the sheet for it now: once a run.
    fn announce(&self) -> bool {
        let mut v = self.version();
        v.outdated.is_some() && !std::mem::replace(&mut v.announced, true)
    }
}

/// What `conch-server link` printed, as pasted: the line of JSON, with
/// whatever else of the terminal came along. Only a server on this machine
/// will do, and only one whose certificate can be pinned.
pub fn identity(pasted: &str) -> Result<IdentityInfo, String> {
    const WHAT: &str = "Paste the line conch-server printed: it starts with { and ends with }.";
    // A terminal wraps the line; JSON strings hold no raw line breaks.
    let text: String = pasted.chars().filter(|c| !matches!(c, '\n' | '\r')).collect();
    let (from, to) = (text.find('{').ok_or(WHAT)?, text.rfind('}').ok_or(WHAT)?);
    let mut info = IdentityInfo::from_json(text.get(from..=to).ok_or(WHAT)?).map_err(|_| WHAT)?;
    info.addresses.retain(|a| a.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()));
    if info.addresses.is_empty() {
        return Err("That's another machine's conch-server. Run the command on this Mac.".into());
    }
    match info.cert_der() {
        Some(Ok(der)) if !der.is_empty() => Ok(info),
        _ => Err("That conch-server is too old for This Mac. Update it and run the command again.".into()),
    }
}

fn link(info: &IdentityInfo, key: &DeviceKey) -> Result<DirectTransport, String> {
    let der = info.cert_der().and_then(Result::ok).ok_or("the saved identity has no certificate")?;
    let addresses = info.addresses.iter().filter_map(|a| a.parse().ok()).collect();
    Ok(DirectTransport::new(addresses, info.port, ServerPin::from_cert_der(der)).with_device_key(key))
}

// --- The transport -------------------------------------------------------------

/// Where the app's key comes from: the Keychain, or a test's own.
pub type KeyFrom = Arc<dyn Fn() -> Result<DeviceKey, String> + Send + Sync>;

/// The app's own key, read from its store once a run.
pub fn app_key() -> KeyFrom {
    let kept: OnceLock<DeviceKey> = OnceLock::new();
    Arc::new(move || {
        if let Some(key) = kept.get() {
            return Ok(key.clone());
        }
        let key = crate::device_key::link_key()?;
        Ok(kept.get_or_init(|| key).clone())
    })
}

/// The direct link to This Mac, its record read at every attempt.
pub struct ThisMacTransport {
    pub record: Arc<ThisMac>,
    pub key: KeyFrom,
}

impl Transport for ThisMacTransport {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            let info = self.record.get().ok_or_else(not_linked)?;
            let key = self.key.clone();
            // The Keychain may wait on the person.
            let key = tokio::task::spawn_blocking(move || key()).await.map_err(|e| e.to_string()).and_then(|k| k);
            let link = key.and_then(|key| link(&info, &key)).map_err(|why| not_linked().with_detail(why))?;
            if attempt.replace {
                // Refused there, and said why.
                return link.connect_attempt(attempt, status).await;
            }
            status.set(ConnectStatus::Connecting);
            let (stream, hello) = link.connect_hello().await.map_err(DirectError::remote)?;
            self.record.speaks(&hello)?;
            link.open(stream, attempt, status).await
        })
    }
}

// --- Its version -----------------------------------------------------------------

/// Told to the window: `{state: "setup"}`, the server has to be installed
/// again (the sheet), or `{state: "failed", error}`, it couldn't update itself.
pub const UPDATE_EVENT: &str = "this-mac://update";

impl ThisMac {
    /// Whether this app can hold a session with the server that said `hello`.
    /// Its protocol version has to be ours (`hello::negotiate`); another
    /// can't even be asked to update, so an older one is outdated.
    fn speaks(&self, hello: &Hello) -> Result<(), RemoteError> {
        if hello.proto == PROTO_VERSION {
            return Ok(());
        }
        let why = if hello.proto < PROTO_VERSION {
            self.version().outdated = Some(hello.build.clone());
            "is too old for this Conch. Set This Mac up again with the command in its setup"
        } else {
            "is newer than this Conch. Update Conch"
        };
        Err(RemoteError::new(Stage::Handshake, Kind::Fixable, Remedy::Retry)
            .with_detail(format!("conch-server {} on this Mac {why}.", hello.build)))
    }
}

/// What to do about the server just connected to.
#[derive(Debug, PartialEq)]
enum Next {
    /// It is this app's version, or newer, or not a release: leave it.
    Keep,
    /// Ask it to update itself.
    Ask(update::Request),
    /// It is older and can't.
    SetUp,
}

fn next(server: &Negotiated, release: Option<&Manifest>) -> Next {
    // An app that is no release has nothing to offer in its place.
    let Some(request) = release.and_then(update::Request::for_mac) else { return Next::Keep };
    match compare_versions(&server.server_build, &request.version) {
        Some(std::cmp::Ordering::Less) if server.caps.iter().any(|c| c == Cap::Update.name()) => Next::Ask(request),
        Some(std::cmp::Ordering::Less) => Next::SetUp,
        _ => Next::Keep,
    }
}

/// The release whose server goes with this app: none for a debug build, whose
/// server is the one built beside it.
fn release() -> Option<&'static Manifest> {
    let m = manifest::embedded();
    (!cfg!(debug_assertions) && m.version == env!("CARGO_PKG_VERSION")).then_some(m)
}

/// This Mac's session's emit (remote::session), watched: a server older than
/// the app is asked to update itself once the session is up.
pub(crate) fn watch(record: Arc<ThisMac>, client: &Arc<RemoteClient>, emit: Emit) -> Emit {
    watch_for(release(), record, client, emit)
}

fn watch_for(release: Option<&'static Manifest>, record: Arc<ThisMac>, client: &Arc<RemoteClient>, emit: Emit) -> Emit {
    let client = Arc::downgrade(client);
    // The state can be told from any thread.
    let runtime = tokio::runtime::Handle::current();
    Arc::new(move |name: &str, payload: Value| {
        let state = (name == "remote://state").then(|| payload["state"].as_str().unwrap_or_default().to_string());
        emit(name, payload);
        match state.as_deref() {
            Some("connected") => {
                let Some(client) = client.upgrade() else { return };
                let (record, emit) = (record.clone(), emit.clone());
                runtime.spawn(async move {
                    let Some(server) = client.negotiated() else { return };
                    let ask = |args| async {
                        match client.request(update::UPDATE, args).await {
                            // It restarts now; the next connect says which version came back.
                            Ok(_) | Err(RequestError::Disconnected { .. }) => Ok(()),
                            Err(RequestError::Remote { message }) => Err(message),
                            Err(RequestError::TimedOut { error }) => Err(error.detail),
                        }
                    };
                    keep_current(release, &record, &server, &emit, ask).await
                });
            }
            Some("disconnected") if record.announce() => emit(UPDATE_EVENT, json!({ "state": "setup" })),
            _ => {}
        }
    })
}

/// Connected to `server`: have it replaced if it is older than `release`, by
/// itself (`ask` sends the request) or with the sheet.
async fn keep_current<F>(release: Option<&Manifest>, record: &ThisMac, server: &Negotiated, emit: &Emit, ask: impl FnOnce(Value) -> F)
where
    F: std::future::Future<Output = Result<(), String>>,
{
    let failed = |error: String| {
        tracing::warn!(server = %server.server_build, "this mac: conch-server wasn't updated: {error}");
        emit(UPDATE_EVENT, json!({ "state": "failed", "error": error }));
    };
    let request = match next(server, release) {
        Next::Keep => {
            record.version().outdated = None;
            return;
        }
        Next::SetUp => {
            record.version().outdated = Some(server.server_build.clone());
            if record.announce() {
                emit(UPDATE_EVENT, json!({ "state": "setup" }));
            }
            return;
        }
        Next::Ask(request) => request,
    };
    {
        let mut v = record.version();
        match &mut v.asked {
            // Asked before, and here it is again as it was.
            Some((build, said)) if *build == server.server_build => {
                if !std::mem::replace(said, true) {
                    drop(v);
                    failed(format!("conch-server is still version {}", server.server_build));
                }
                return;
            }
            asked => *asked = Some((server.server_build.clone(), false)),
        }
    }
    tracing::info!(server = %server.server_build, to = %request.version, "this mac: asking conch-server to update itself");
    let Ok(args) = serde_json::to_value(&request) else { return };
    let Err(error) = ask(args).await else { return };
    if let Some((_, said)) = &mut record.version().asked {
        *said = true;
    }
    failed(error);
}

// --- Its panes, over the session -------------------------------------------------

/// Runs a `term.*` request on This Mac's session.
type Ask<'a> = &'a dyn Fn(&str, Value) -> Result<Value, String>;

/// `run` with requests on This Mac's session, connecting it first. Blocking.
fn over_session<T>(ssh: &SshManager, conn: &SshConn, run: impl FnOnce(Ask<'_>) -> Result<T, String>) -> Result<T, String> {
    use tauri::Manager;
    let app = ssh.app_handle().ok_or("This Mac isn't available here")?;
    let sessions = app.state::<Sessions>();
    let client = crate::ssh::block_on(sessions.client(conn)).map_err(|e| e.detail)?;
    run(&|cmd, args| request(&client, cmd, args))
}

fn request(client: &RemoteClient, cmd: &str, args: Value) -> Result<Value, String> {
    match crate::ssh::block_on(client.request(cmd, args)) {
        Ok(Outcome::Done(v)) => Ok(v),
        Ok(Outcome::Unverified { .. }) => Err("This Mac's conch-server restarted before it answered".into()),
        Err(RequestError::Remote { message }) => Err(message),
        Err(RequestError::Disconnected { error, .. } | RequestError::TimedOut { error }) => Err(error.detail),
    }
}

fn panes(ask: Ask<'_>) -> Result<Vec<proto::Listed>, String> {
    let list: proto::List = serde_json::from_value(ask(proto::LIST, json!({}))?).map_err(|e| format!("an unreadable pane list: {e}"))?;
    Ok(list.panes)
}

fn attach_with(ask: Ask<'_>, pane: &RemotePane<'_>, integration: bool) -> Result<RemoteAttach, String> {
    if pane.watch != crate::Watch::Own {
        return Err("another Conch's shell can't be watched on This Mac".into());
    }
    check_session(pane.session)?;
    check_project(pane.project)?;
    if !panes(ask)?.iter().any(|p| p.holder.pane == pane.session) {
        let spawn = proto::Spawn {
            pane: pane.session.into(),
            cwd: pane.cwd.unwrap_or_default().into(),
            env: Default::default(),
            argv: vec![],
            cols: pane.size.cols,
            rows: pane.size.rows,
            shell_integration: integration,
            project: Some(pane.project.into()),
        };
        ask(proto::SPAWN, serde_json::to_value(spawn).map_err(|e| e.to_string())?)?;
    }
    // No command: remote::term shows it over the session, or parks it.
    Ok(RemoteAttach { cmd: String::new(), holder: Some(HeldPane { bin: String::new(), pane: pane.session.into() }) })
}

fn list_with(ask: Ask<'_>) -> Result<String, String> {
    Ok(panes(ask)?.iter().map(|p| crate::panes::list_line(&p.holder, p.project.as_deref()) + "\n").collect())
}

fn kill_with(ask: Ask<'_>, sessions: &[String]) -> Result<(), String> {
    // Every one is tried: the first failure is said once they have been.
    let mut failed = None;
    for pane in sessions.iter().filter(|n| check_session(n).is_ok()) {
        if let Err(e) = ask(proto::KILL, json!({ "pane": pane })) {
            failed.get_or_insert(e);
        }
    }
    failed.map_or(Ok(()), Err)
}

/// Make sure `pane` runs (remote::holders::remote_attach for This Mac).
pub(crate) fn attach(ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String> {
    over_session(ssh, conn, |ask| attach_with(ask, pane, crate::shells::integration_on()))
}

/// Its panes, as listing lines (remote::holders::list_remote).
pub(crate) fn list(ssh: &SshManager, conn: &SshConn) -> Result<String, String> {
    over_session(ssh, conn, list_with)
}

/// Stop panes (remote::holders::kill_remote).
pub(crate) fn kill(ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String> {
    over_session(ssh, conn, |ask| kill_with(ask, sessions))
}

/// Whether it can hold panes: whenever its session can be had.
pub(crate) fn probe(ssh: &SshManager, conn: &SshConn) -> Result<(), String> {
    over_session(ssh, conn, |_| Ok(()))
}

// --- A pane whose session is down --------------------------------------------------

/// Stands in for the SSH channel a host's pane moves to when its session
/// drops: it carries nothing, so the pane stays as it is until the session is
/// back and then resumes from the seq it was at. Typing meanwhile is refused
/// rather than kept: keys sent into a terminal that shows nothing must not
/// run later.
pub(crate) struct Parked;

const PARKED: &str = "This Mac's conch-server isn't answering";

impl Channels for Parked {
    fn open(&self, from_seq: Option<u64>, _: PtyGrid, _: Arc<ChannelOut>) -> Result<Arc<dyn Channel>, String> {
        // Nothing shown yet: there is nothing to resume, so say it.
        from_seq.ok_or(PARKED)?;
        Ok(Arc::new(Parked))
    }
}

impl Channel for Parked {
    fn write(&self, _: &[u8]) -> Result<(), String> {
        Err(PARKED.into())
    }

    fn resize(&self, _: PtyGrid) -> Result<(), String> {
        Ok(())
    }

    fn close(&self) {}
}

// --- The command -----------------------------------------------------------------

/// Whether this app needs a server to work on the machine it runs on: the iOS
/// build on a Mac (or in the Simulator, which shares the Mac's loopback). The
/// desktop app runs its own shells.
#[cfg(target_os = "ios")]
pub(crate) fn available() -> bool {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    if cfg!(target_abi = "sim") {
        return true;
    }
    // NSProcessInfo is thread-safe, and the property is a plain BOOL (iOS 14).
    unsafe {
        let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
        !info.is_null() && msg_send![info, isiOSAppOnMac]
    }
}

#[cfg(not(target_os = "ios"))]
pub(crate) fn available() -> bool {
    false
}

/// Single-quoted for a shell.
fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Installs the server and runs its `link` with this script's own arguments.
/// Run by `/bin/sh -c`, whatever shell it was pasted into, so neither that
/// shell's syntax, its aliases nor an `exit` there matter. Nothing runs, or is
/// left under the server's name, before its SHA-256 is the manifest's. It may
/// hold no single quote.
const INSTALL: &str = r#"PATH=/usr/bin:/bin:/usr/sbin:/sbin; d="$HOME/@DIR@"; b="$d/@BINARY@"; t="$b-download"; \
has() { [ "$(shasum -a 256 <"$1" 2>/dev/null | cut -c1-64)" = "$2" ]; }; \
die() { rm -f "$t" "$t.gz"; echo "Conch: $1" >&2; exit 1; }; \
[ "$(uname -sm)" = "Darwin arm64" ] || die "This Mac needs Apple silicon."; \
if ! [ -f "$b" ] || ! has "$b" @BINARY_SHA@; then \
echo "Downloading conch-server @VERSION@..."; \
mkdir -p "$d" && curl -fL "@URL@" -o "$t.gz" || die "The download failed."; \
has "$t.gz" @GZ_SHA@ || die "The download is not the release this app knows, so it was not run."; \
gunzip -f "$t.gz" && has "$t" @BINARY_SHA@ || die "The download is damaged, so it was not run."; \
chmod 755 "$t" && mv -f "$t" "$b" || die "Could not install $b."; fi; \
exec "$b" link "$@""#;

/// [`INSTALL`] for `release`'s Mac asset at `url`, on one line.
fn install_script(release: &Manifest, url: &str) -> Option<String> {
    let asset = release.asset(Target::Aarch64Darwin)?;
    let script = INSTALL
        .replace(" \\\n", " ")
        .replace("@DIR@", SERVER_DIR)
        .replace("@BINARY@", &binary_name(release.channel, &release.version))
        .replace("@VERSION@", &release.version)
        .replace("@URL@", url)
        .replace("@GZ_SHA@", &asset.sha256)
        .replace("@BINARY_SHA@", &asset.binary_sha256);
    Some(script)
}

/// What to run on the Mac: install `release`'s server if it isn't there, and
/// let this app's public key in, with where to leave the answer. A build that
/// is no release has no server to download: then it is the one on the `PATH`.
fn command(release: Option<&Manifest>, public: &str, to: Option<&std::path::Path>) -> String {
    let mut args = quoted(public);
    if let Some(to) = to {
        args += &format!(" --to {}", quoted(&to.display().to_string()));
    }
    let script = release.and_then(|r| {
        let asset = r.asset(Target::Aarch64Darwin)?;
        install_script(r, &asset_url(&r.version, &asset.name))
    });
    match script {
        // The word after the script is its `$0`.
        Some(script) => format!("/bin/sh -c {} conch {args}", quoted(&script)),
        None => format!("conch-server link {args}"),
    }
}

/// Dial until the server answers or `LINK_WAIT` is over: one just started
/// takes a moment to listen. A refusal is final.
async fn answers(link: &DirectTransport) -> Result<(), DirectError> {
    let deadline = tokio::time::Instant::now() + LINK_WAIT;
    loop {
        match DirectTransport::connect(link).await {
            Ok(_) => return Ok(()),
            Err(DirectError::Unreachable) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

/// `this_mac {identity?, forget?}`: with `identity` (what `conch-server link`
/// printed), check that the server answers and keep it; with `forget`, drop
/// it. With neither, an identity the command handed over is taken up the same
/// way, once its server answers, and that answer says `taken`. Answers
/// `{available, linked, outdated, taken, host, command}`; `command` (what to
/// run on the Mac, this app's public key in it) only where it is available.
/// `outdated`: linked, but to a server the command has to replace.
#[tauri::command]
pub async fn this_mac(
    sessions: tauri::State<'_, Sessions>,
    identity: Option<String>,
    forget: Option<bool>,
) -> Result<Value, String> {
    let record = sessions.this_mac().clone();
    if !available() {
        return Ok(json!({ "available": false, "linked": false, "host": HOST, "command": null }));
    }
    let public = tokio::task::spawn_blocking(crate::device_key::device_key_public)
        .await
        .map_err(|e| e.to_string())?
        .inspect_err(|e| tracing::warn!("this mac: {e}"))?;
    let handed = record.handed();
    let mut taken = false;
    if let Some(pasted) = identity {
        let info = self::identity(&pasted)?;
        let key = tokio::task::spawn_blocking(crate::device_key::link_key).await.map_err(|e| e.to_string())??;
        answers(&link(&info, &key)?).await.map_err(|e| match e {
            DirectError::Unreachable => "Nothing answered. Run the command again in Terminal, and see what it says.".to_string(),
            DirectError::NotAllowed => "That conch-server doesn't know this app. Copy the command again and run it.".to_string(),
            e => e.to_string(),
        })?;
        record.set(Some(info))?;
        record.renewed();
        tracing::info!("this mac: linked");
    } else if forget == Some(true) {
        record.set(None)?;
        tracing::info!("this mac: forgotten");
    } else if let Some(file) = &handed {
        if let Some(info) = std::fs::read_to_string(file).ok().and_then(|t| self::identity(&t).ok()) {
            let key = tokio::task::spawn_blocking(crate::device_key::link_key).await.map_err(|e| e.to_string())??;
            // Not answering yet: the file stays for the next time this is asked.
            if DirectTransport::connect(&link(&info, &key)?).await.is_ok() {
                record.set(Some(info))?;
                record.renewed();
                taken = true;
                let _ = std::fs::remove_file(file);
                tracing::info!("this mac: linked");
            }
        }
    }
    let command = command(release(), &public.to_string(), handed.as_deref());
    if let Some(file) = &handed {
        let _ = std::fs::write(file.with_file_name(COMMAND), format!("{command}\n"));
    }
    Ok(json!({
        "available": true,
        "linked": record.get().is_some(),
        "outdated": record.outdated(),
        "taken": taken,
        "host": HOST,
        "command": command,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use hut_proto::keys::{Algorithm, PublicKey};
    use std::cell::RefCell;

    fn info(addresses: &[&str], cert: Option<&str>) -> IdentityInfo {
        IdentityInfo {
            key: PublicKey::new(Algorithm::Ed25519, vec![3; 32]).unwrap(),
            addresses: addresses.iter().map(|a| a.to_string()).collect(),
            port: 7488,
            cert: cert.map(|c| base64::engine::general_purpose::STANDARD.encode(c)),
        }
    }

    fn conn() -> SshConn {
        SshConn { host: HOST.into(), user: None, port: None }
    }

    #[test]
    fn only_the_reserved_host_is_this_mac() {
        assert!(is(&conn()));
        assert!(!is(&SshConn { host: "localhost".into(), user: None, port: None }));
        assert!(!is(&SshConn { host: "this-mac".into(), user: None, port: None }));
    }

    #[test]
    fn a_pasted_identity_is_read_out_of_the_terminal_around_it() {
        let want = info(&["127.0.0.1", "::1"], Some("cert"));
        let line = want.to_json();
        let (a, b) = line.split_at(60);
        let pasted = format!("me@mac ~ % conch-server link x\n{a}\r\n{b}\nPaste the line above");
        assert_eq!(identity(&pasted).unwrap(), want);
        // Only the loopback addresses are ever dialled.
        assert_eq!(identity(&info(&["192.0.2.1", "127.0.0.1"], Some("c")).to_json()).unwrap().addresses, ["127.0.0.1"]);
    }

    #[test]
    fn a_debug_builds_command_runs_the_server_on_the_path() {
        assert_eq!(release(), None);
        assert_eq!(command(None, "ed25519:AA", None), "conch-server link 'ed25519:AA'");
        let to = std::path::Path::new("/Users/me/Application Support/it's/this-mac-link.json");
        assert_eq!(
            command(None, "ed25519:AA", Some(to)),
            r"conch-server link 'ed25519:AA' --to '/Users/me/Application Support/it'\''s/this-mac-link.json'"
        );
        let dir = tempfile::tempdir().unwrap();
        let record = ThisMac::load(dir.path().join("conf").join(FILE));
        assert_eq!(record.handed().unwrap(), dir.path().join("conf").join(HANDED));
        assert!(dir.path().join("conf").is_dir());
    }

    #[test]
    fn a_releases_command_is_one_line_that_pins_both_hashes() {
        let m = manifest::embedded();
        let asset = m.asset(Target::Aarch64Darwin).unwrap();
        let line = command(Some(m), "ed25519:AA", None);
        assert!(!line.contains('\n'), "{line}");
        assert_eq!(line.matches('@').count(), 1, "only the script's own $@: {line}");
        for part in [&asset_url(&m.version, &asset.name), &asset.sha256, &asset.binary_sha256] {
            assert!(line.contains(part.as_str()), "{part}: {line}");
        }
        assert!(line.ends_with(r#"exec "$b" link "$@"' conch 'ed25519:AA'"#), "{line}");
        // The script is quoted as it is: no quote in it to close that.
        assert!(!INSTALL.contains('\''));
    }

    /// The command as pasted into each shell, with a release made here: a
    /// "server" that says what it was run with.
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    fn the_command_installs_only_the_release_it_knows_in_any_shell() {
        use sha2::Digest;
        let sha = |b: &[u8]| sha2::Sha256::digest(b).iter().map(|b| format!("{b:02x}")).collect::<String>();
        let dir = tempfile::tempdir().unwrap();
        let server = dir.path().join("server");
        std::fs::write(&server, "#!/bin/sh\nprintf '<%s>' \"$@\"\n").unwrap();
        let gz = std::process::Command::new("gzip").args(["-n", "-c"]).arg(&server).output().unwrap().stdout;
        let asset = dir.path().join("asset.gz");
        std::fs::write(&asset, &gz).unwrap();
        let mut m = manifest::embedded().clone();
        let mac = m.assets.iter_mut().find(|a| a.target == Target::Aarch64Darwin).unwrap();
        (mac.sha256, mac.binary_sha256) = (sha(&gz), sha(&std::fs::read(&server).unwrap()));
        let url = format!("file://{}", asset.display());
        let line = |m: &Manifest| format!("/bin/sh -c {} conch 'ed25519:AA' --to {}", quoted(&install_script(m, &url).unwrap()), quoted("/a b/it's"));

        for shell in ["/bin/sh", "/bin/bash", "/bin/zsh"] {
            let home = tempfile::tempdir().unwrap();
            // Typed at the prompt: aliases on, and the shell there afterwards.
            let paste = |line: &str| {
                let out = std::process::Command::new(shell)
                    .arg("-c")
                    .arg(format!("alias curl=false mv=false\n{line}\necho \"[$?]\""))
                    .env("HOME", home.path())
                    .output()
                    .unwrap();
                (String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
            };
            let bin = home.path().join(SERVER_DIR).join(binary_name(m.channel, &m.version));

            let mut other = m.clone();
            other.assets.iter_mut().for_each(|a| a.sha256 = "0".repeat(64));
            let (out, err) = paste(&line(&other));
            assert!(out.ends_with("[1]\n") && !out.contains("<link>"), "{shell}: {out}");
            assert!(err.contains("not the release this app knows"), "{shell}: {err}");
            let mut other = m.clone();
            other.assets.iter_mut().for_each(|a| a.binary_sha256 = "0".repeat(64));
            let (out, err) = paste(&line(&other));
            assert!(out.ends_with("[1]\n") && err.contains("damaged"), "{shell}: {out}{err}");
            assert_eq!(std::fs::read_dir(bin.parent().unwrap()).unwrap().count(), 0, "{shell}: nothing is left");

            let ran = "<link><ed25519:AA><--to></a b/it's>[0]\n";
            let (out, err) = paste(&line(&m));
            assert!(out.contains("Downloading") && out.ends_with(ran), "{shell}: {out}{err}");
            // There already: not downloaded again, unless it was tampered with.
            assert_eq!(paste(&line(&m)).0, ran, "{shell}");
            std::fs::write(&bin, "#!/bin/sh\necho bad\n").unwrap();
            let (out, _) = paste(&line(&m));
            assert!(out.contains("Downloading") && out.ends_with(ran), "{shell}: {out}");
        }
    }

    fn server_at(build: &str, caps: &[&str]) -> Negotiated {
        Negotiated { caps: caps.iter().map(|c| c.to_string()).collect(), server_build: build.into() }
    }

    fn told() -> (Emit, Arc<Mutex<Vec<Value>>>) {
        let log: Arc<Mutex<Vec<Value>>> = Arc::default();
        let to = log.clone();
        (Arc::new(move |name: &str, payload: Value| {
            if name == UPDATE_EVENT {
                to.lock().unwrap().push(payload);
            }
        }), log)
    }

    #[test]
    fn only_a_server_older_than_the_app_is_replaced() {
        let m = Some(manifest::embedded());
        let version = &manifest::embedded().version;
        assert_eq!(next(&server_at(version, &["update"]), m), Next::Keep);
        assert_eq!(next(&server_at("999999.1.1", &["update"]), m), Next::Keep);
        assert_eq!(next(&server_at("0.1.0-dev", &["update"]), m), Next::Keep);
        assert_eq!(next(&server_at("1.1.1", &["update"]), None), Next::Keep);
        assert_eq!(next(&server_at("1.1.1", &["fs"]), m), Next::SetUp);
        assert!(matches!(next(&server_at("1.1.1", &["update"]), m), Next::Ask(r) if r.version == *version));
    }

    #[tokio::test]
    async fn an_older_server_is_asked_to_update_once_and_what_fails_is_said_once() {
        let m = Some(manifest::embedded());
        let old = server_at("1.1.1", &["update"]);
        let asked = RefCell::new(0);
        let (emit, log) = told();

        // It refuses: said, and not asked again however often it reconnects.
        let record = ThisMac::default();
        for _ in 0..3 {
            let ask = |_| async { *asked.borrow_mut() += 1; Err("no network".to_string()) };
            keep_current(m, &record, &old, &emit, ask).await;
        }
        assert_eq!(*asked.borrow(), 1);
        assert_eq!(*log.lock().unwrap(), [json!({ "state": "failed", "error": "no network" })]);
        assert!(!record.outdated());

        // It said yes but comes back as it was: said, once.
        log.lock().unwrap().clear();
        let record = ThisMac::default();
        for _ in 0..3 {
            let ask = |_| async { *asked.borrow_mut() += 1; Ok(()) };
            keep_current(m, &record, &old, &emit, ask).await;
        }
        assert_eq!(*asked.borrow(), 2);
        assert_eq!(log.lock().unwrap().len(), 1);
        assert!(log.lock().unwrap()[0]["error"].as_str().unwrap().contains("still version 1.1.1"));
    }

    #[tokio::test]
    async fn one_that_cannot_update_itself_asks_for_the_setup_sheet_once() {
        let m = Some(manifest::embedded());
        let (emit, log) = told();
        let record = ThisMac::default();
        for _ in 0..2 {
            keep_current(m, &record, &server_at("1.1.1", &["fs"]), &emit, |_| async { panic!("asked") }).await;
        }
        assert!(record.outdated());
        assert_eq!(*log.lock().unwrap(), [json!({ "state": "setup" })]);
        keep_current(m, &record, &server_at(&manifest::embedded().version, &["update"]), &emit, |_| async { panic!("asked") }).await;
        assert!(!record.outdated());
    }

    #[test]
    fn a_server_of_another_protocol_version_is_told_apart_by_age() {
        let hello = |proto| Hello { proto, build: "1.1.1".into(), ..Default::default() };
        let record = ThisMac::default();
        assert!(record.speaks(&hello(PROTO_VERSION)).is_ok());
        let newer = record.speaks(&hello(PROTO_VERSION + 1)).unwrap_err();
        assert!(newer.detail.contains("Update Conch") && !record.outdated() && !record.announce());
        let older = record.speaks(&hello(PROTO_VERSION - 1)).unwrap_err();
        assert!(older.detail.contains("too old") && record.outdated());
        assert!(record.announce() && !record.announce());
        record.renewed();
        assert!(!record.outdated());
    }

    #[test]
    fn an_identity_that_cannot_be_this_macs_is_refused() {
        assert!(identity("hello").unwrap_err().contains("Paste the line"));
        assert!(identity("}{").unwrap_err().contains("Paste the line"));
        assert!(identity(&info(&["192.0.2.1"], Some("c")).to_json()).unwrap_err().contains("another machine"));
        assert!(identity(&info(&["127.0.0.1"], None).to_json()).unwrap_err().contains("too old"));
    }

    #[test]
    fn the_record_is_kept_across_a_restart_until_forgotten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("conf").join(FILE);
        let record = ThisMac::load(path.clone());
        assert_eq!(record.get(), None);
        let kept = info(&["127.0.0.1"], Some("cert"));
        record.set(Some(kept.clone())).unwrap();
        assert_eq!(ThisMac::load(path.clone()).get(), Some(kept));
        record.set(None).unwrap();
        record.set(None).unwrap();
        assert_eq!(ThisMac::load(path).get(), None);
    }

    /// A server that holds `panes` and logs what it was asked.
    fn server<'a>(panes: &'a [&'a str], log: &'a RefCell<Vec<(String, Value)>>) -> impl Fn(&str, Value) -> Result<Value, String> + 'a {
        move |cmd, args| {
            log.borrow_mut().push((cmd.to_string(), args));
            let panes: Vec<Value> = panes
                .iter()
                .map(|p| {
                    json!({ "project": "conch", "holder": {
                        "pane": p, "pid": 7, "shell_pid": 8, "version": "1", "cwd": "/w", "cmd": [], "started": 1,
                    } })
                })
                .collect();
            Ok(if cmd == proto::LIST { json!({ "panes": panes }) } else { json!({}) })
        }
    }

    fn pane<'a>(session: &'a str, watch: crate::Watch) -> RemotePane<'a> {
        RemotePane { session, project: "conch", cwd: Some("/w"), watch, size: PtyGrid::new(100, 30, None, None) }
    }

    #[test]
    fn a_pane_is_started_over_the_session_only_when_it_is_not_running() {
        let log = RefCell::default();
        let got = attach_with(&server(&["hut_a"], &log), &pane("hut_a", crate::Watch::Own), true).unwrap();
        assert_eq!(got.holder.unwrap().pane, "hut_a");
        assert_eq!(log.borrow().iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>(), [proto::LIST]);

        log.borrow_mut().clear();
        attach_with(&server(&["hut_a"], &log), &pane("hut_b", crate::Watch::Own), true).unwrap();
        let (cmd, args) = log.borrow().last().unwrap().clone();
        assert_eq!(cmd, proto::SPAWN);
        let spawn: proto::Spawn = serde_json::from_value(args).unwrap();
        assert_eq!((spawn.pane.as_str(), spawn.project.as_deref(), spawn.cwd.as_str()), ("hut_b", Some("conch"), "/w"));
        assert_eq!((spawn.cols, spawn.rows, spawn.shell_integration), (100, 30, true));

        assert!(attach_with(&server(&[], &log), &pane("../x", crate::Watch::Own), true).is_err());
    }

    #[test]
    fn panes_are_listed_and_stopped_over_the_session() {
        let log = RefCell::default();
        assert_eq!(list_with(&server(&["hut_a"], &log)).unwrap(), "@h7\thut_a\tconch\t0\t\t/w\n");
        log.borrow_mut().clear();
        kill_with(&server(&[], &log), &["hut_a".into(), "other".into(), "hut_b".into()]).unwrap();
        let killed: Vec<Value> = log.borrow().iter().map(|(_, a)| a["pane"].clone()).collect();
        assert_eq!(killed, ["hut_a", "hut_b"]);
        let tried = RefCell::new(0);
        let failing = |_: &str, _: Value| -> Result<Value, String> {
            *tried.borrow_mut() += 1;
            Err(format!("no {}", tried.borrow()))
        };
        assert_eq!(kill_with(&failing, &["hut_a".into(), "hut_b".into()]).unwrap_err(), "no 1");
        assert_eq!(*tried.borrow(), 2);
    }

    #[tokio::test]
    async fn an_attempt_without_a_record_says_to_set_it_up_and_never_asks_for_the_key() {
        let key: KeyFrom = Arc::new(|| panic!("the key was read"));
        let t = ThisMacTransport { record: Arc::default(), key };
        let Err(e) = t.connect(false, StatusSink::discard()).await else { panic!("connected to nothing") };
        assert_eq!(e.kind, Kind::Fixable);
        assert!(e.detail.contains("isn't set up"), "{}", e.detail);
    }

    /// Kills the linked server and its panes' holders, then its home.
    struct Linked {
        child: std::process::Child,
        home: tempfile::TempDir,
    }

    impl Drop for Linked {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let bin = crate::remote::session::tests::server_bin();
            let out = std::process::Command::new(bin).args(["holders", "--json"]).env("HOME", self.home.path()).output();
            let held: Vec<hut_proto::holders::HolderRecord> =
                out.ok().and_then(|o| serde_json::from_slice(&o.stdout).ok()).unwrap_or_default();
            for h in held {
                unsafe {
                    libc::kill(-(h.shell_pid as i32), libc::SIGKILL);
                    libc::kill(h.pid as i32, libc::SIGKILL);
                }
            }
        }
    }

    /// The whole of it but the Keychain and the window: `conch-server link`
    /// run for this app's key, what it printed pasted in, and an ordinary
    /// session on it that runs a workspace command and holds a shell.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_session_on_this_mac_runs_commands_and_holds_shells_without_ssh() {
        use std::io::BufRead;
        let home = tempfile::Builder::new().prefix("tm").tempdir_in("/tmp").unwrap();
        let key = DeviceKey::from_seed([9; 32]);
        let public = PublicKey::new(Algorithm::Ed25519, key.public_key().to_vec()).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut child = std::process::Command::new(crate::remote::session::tests::server_bin())
            .args(["link", &public.to_string(), "--foreground", "--port", &port.to_string()])
            .env("HOME", home.path())
            .env("SHELL", "/bin/sh")
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env_remove("XDG_DATA_HOME")
            .env_remove("XDG_RUNTIME_DIR")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut printed = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut printed).unwrap();
        let linked = Linked { child, home };
        let info = identity(&printed).unwrap();
        answers(&link(&info, &key).unwrap()).await.unwrap();
        let stranger = link(&info, &DeviceKey::from_seed([1; 32])).unwrap();
        assert_eq!(answers(&stranger).await, Err(DirectError::NotAllowed));

        let record = Arc::new(ThisMac::default());
        record.set(Some(info)).unwrap();
        let transport = Arc::new(ThisMacTransport { record, key: Arc::new(move || Ok(key.clone())) });
        let sessions = Sessions::new(Arc::new(move |_: &SshConn| transport.clone() as Arc<dyn Transport>), Arc::new(|_: &str, _: Value| {}));
        std::fs::write(linked.home.path().join("hello.txt"), "hi").unwrap();
        let args = json!({ "conn": conn(), "path": linked.home.path().join("hello.txt") });
        let read = sessions.call(&conn(), "fs_read_text", args).await.unwrap();
        assert!(read.to_string().contains("hi"), "{read}");

        let client = sessions.client(&conn()).await.unwrap();
        let ask = |cmd: &str, args: Value| request(&client, cmd, args);
        attach_with(&ask, &pane("hut_a", crate::Watch::Own), false).unwrap();
        let listed = list_with(&ask).unwrap();
        assert!(listed.contains("\thut_a\tconch\t"), "{listed}");
        kill_with(&ask, &["hut_a".into()]).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !list_with(&ask).unwrap().is_empty() {
            assert!(std::time::Instant::now() < deadline, "the pane was not stopped");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    #[test]
    fn ssh_never_dials_this_mac() {
        let ssh = SshManager::default();
        assert_eq!(ssh.exec(&conn(), "true").unwrap_err(), NOT_SSH);
        assert_eq!(ssh.install_pubkey(&conn(), "x", "ssh-ed25519 AAAA").unwrap_err(), NOT_SSH);
        let probed = serde_json::to_string(&ssh.probe(&conn(), false)).unwrap();
        assert!(probed.contains(NOT_SSH), "{probed}");
    }
}
