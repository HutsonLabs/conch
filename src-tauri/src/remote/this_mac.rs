// This Mac: the machine the app itself runs on, when the app is the sandboxed
// touch build (the iPad app on an Apple silicon Mac, as TestFlight installs
// it). The sandbox can't run a shell with the person's own file access, so a
// conch-server outside it does, started by the person with `conch-server link
// <this app's key>`, and the app reaches it over the direct link: TLS 1.3 with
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
use hut_proto::identity::IdentityInfo;
use hut_proto::term as proto;
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};

use super::session::Sessions;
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
}

impl ThisMac {
    /// The record in `path` (none if it is missing or unreadable), saved back
    /// there on every change.
    pub fn load(path: PathBuf) -> Self {
        let info = std::fs::read_to_string(&path).ok().and_then(|t| identity(&t).ok());
        Self { path: Some(path), info: Mutex::new(info) }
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
            link.connect_attempt(attempt, status).await
        })
    }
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

/// What to run on the Mac: this app's public key, and where to leave the
/// answer (single-quoted for the shell).
fn command(public: &str, to: Option<&std::path::Path>) -> String {
    match to {
        Some(to) => format!("conch-server link {public} --to '{}'", to.display().to_string().replace('\'', "'\\''")),
        None => format!("conch-server link {public}"),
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
/// way, once its server answers. Answers `{available, linked, host, command}`; `command` (what to run
/// on the Mac, this app's public key in it) only where it is available.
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
    if let Some(pasted) = identity {
        let info = self::identity(&pasted)?;
        let key = tokio::task::spawn_blocking(crate::device_key::link_key).await.map_err(|e| e.to_string())??;
        answers(&link(&info, &key)?).await.map_err(|e| match e {
            DirectError::Unreachable => "Nothing answered. Is the command still running in Terminal?".to_string(),
            DirectError::NotAllowed => "That conch-server doesn't know this app. Copy the command again and run it.".to_string(),
            e => e.to_string(),
        })?;
        record.set(Some(info))?;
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
                let _ = std::fs::remove_file(file);
                tracing::info!("this mac: linked");
            }
        }
    }
    let command = command(&public.to_string(), handed.as_deref());
    if let Some(file) = &handed {
        let _ = std::fs::write(file.with_file_name(COMMAND), format!("{command}\n"));
    }
    Ok(json!({
        "available": true,
        "linked": record.get().is_some(),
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
    fn the_command_says_where_to_leave_the_answer() {
        assert_eq!(command("ed25519:AA", None), "conch-server link ed25519:AA");
        let to = std::path::Path::new("/Users/me/Application Support/it's/this-mac-link.json");
        assert_eq!(
            command("ed25519:AA", Some(to)),
            r"conch-server link ed25519:AA --to '/Users/me/Application Support/it'\''s/this-mac-link.json'"
        );
        let dir = tempfile::tempdir().unwrap();
        let record = ThisMac::load(dir.path().join("conf").join(FILE));
        assert_eq!(record.handed().unwrap(), dir.path().join("conf").join(HANDED));
        assert!(dir.path().join("conf").is_dir());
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
            .args(["link", &public.to_string(), "--port", &port.to_string()])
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
