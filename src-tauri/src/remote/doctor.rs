// `th remote doctor` (docs/plans/remote-server.md, §5 and T3.5): run every
// stage of a connection to an SSH host in order and report each one with its
// `RemoteError`. The UI's "Copy diagnostics" produces the same report, and
// the tests use it as an oracle: for any host, doctor's error must be the one
// the install path itself returns.
//
// So doctor doesn't re-implement connect, probe and install: it runs
// `install::install` and attributes a failure to the check its `Stage`
// belongs to. Only the stages after install are its own: it starts
// `conch-server proxy` over an exec channel (spawn), exchanges `Hello`
// (handshake), sends one `Ping`, and makes one read request, the way the
// client's session will. Once install passes it also lists the host's live
// shell holders per version (the versions prune keeps), and the workspace's
// daemon (`conch-server status`): one per host account × version, shared by
// every app of this version (#54), so it says which clients it serves.
// Last, the host's tailnet listener (#66): its setting (`conch-server tailnet
// status`) and, when it is on, whether its address is reachable from here
// and admits us (a `Hello` answered over it). It is a line of the report,
// not a check: SSH works without it, and a listener only runs while a
// daemon started over SSH is up, which the line says when nothing listens.

use std::time::Duration;

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{Payload, Ping, Request};
use hut_proto::heartbeat::{HEARTBEAT_TIMEOUT, INITIAL_CONNECT_TIMEOUT};
use hut_proto::install::{LiveHolders, LIVE_HOLDERS_SCRIPT};
use hut_proto::hello::{negotiate, Hello, PROTO_VERSION};
use hut_proto::proxy_exit::remote_error_for_exit;
use hut_proto::{ConnectStatus, Envelope, Kind, Remedy, RemoteError, Stage};
use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use serde::{Deserialize, Serialize};

use super::install::{self, InstallOptions};
use crate::ssh::{quote_arg as q, Closing, SshConn, SshManager};

/// The daemon identifier doctor's proxy uses: its own, so a check never
/// replaces a workspace's daemon, and each run replaces the last one's.
const IDENTIFIER: &str = "doctor";

/// The stages doctor checks, in the order it runs them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Check {
    Connect,
    Auth,
    Probe,
    Install,
    Spawn,
    Handshake,
    Ping,
    /// One read request answered by the server.
    Read,
}

impl Check {
    /// Every check, in order.
    pub const ALL: [Check; 8] = [
        Check::Connect,
        Check::Auth,
        Check::Probe,
        Check::Install,
        Check::Spawn,
        Check::Handshake,
        Check::Ping,
        Check::Read,
    ];

    /// The name the report prints (the serialized form).
    pub fn name(self) -> &'static str {
        match self {
            Check::Connect => "connect",
            Check::Auth => "auth",
            Check::Probe => "probe",
            Check::Install => "install",
            Check::Spawn => "spawn",
            Check::Handshake => "handshake",
            Check::Ping => "ping",
            Check::Read => "read",
        }
    }

    /// The check a failed install belongs to.
    fn for_install_stage(stage: Stage) -> Check {
        match stage {
            Stage::Connect | Stage::HostKey => Check::Connect,
            Stage::Auth => Check::Auth,
            Stage::Probe => Check::Probe,
            _ => Check::Install,
        }
    }
}

/// One stage's outcome.
#[derive(Debug, Clone, Serialize)]
pub struct CheckResult {
    pub check: Check,
    pub ok: bool,
    /// Why it failed; `None` when it passed.
    pub error: Option<RemoteError>,
}

/// The whole run. Stages after the first failure are not run and not listed.
#[derive(Debug, Clone, Serialize)]
pub struct Report {
    pub ok: bool,
    pub checks: Vec<CheckResult>,
    /// The first failure's error, the same one the connect path reports.
    pub error: Option<RemoteError>,
    /// The host's live holders per version (what prune keeps), once install
    /// passed; `Err` says why they couldn't be listed.
    pub holders: Option<Result<LiveHolders, String>>,
    /// The workspace's daemon (`conch-server status`), once install passed;
    /// `Err` says why it couldn't be asked.
    pub daemon: Option<Result<DaemonStatus, String>>,
    /// The host's tailnet listener, once install passed; `Err` says why it
    /// couldn't be asked. Not serialized whole: `tailnet_json`.
    #[serde(serialize_with = "tailnet_json")]
    pub tailnet: Option<Result<super::tailnet::DoctorTailnet, String>>,
}

fn tailnet_json<S: serde::Serializer>(t: &Option<Result<super::tailnet::DoctorTailnet, String>>, s: S) -> Result<S::Ok, S::Error> {
    use serde::Serialize as _;
    match t {
        None => s.serialize_none(),
        Some(Ok(t)) => t.json().serialize(s),
        Some(Err(why)) => serde_json::json!({ "error": why }).serialize(s),
    }
}

/// `conch-server status --json`: the workspace daemon for this host account
/// and version, and the clients it holds a session for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub identifier: String,
    pub running: bool,
    #[serde(default)]
    pub pid: Option<u32>,
    /// Client ids, 16 hex digits each.
    #[serde(default)]
    pub clients: Vec<String>,
}

impl Report {
    /// The `holders` line of the text report: `26.11.3 ×2, 26.11.4 ×1`,
    /// `none`, or why they couldn't be listed; `None` before install passed.
    pub fn holders_text(&self) -> Option<String> {
        Some(match self.holders.as_ref()? {
            Err(why) => format!("unknown ({why})"),
            Ok(live) => {
                let mut parts: Vec<String> = live.by_version.iter().map(|(v, n)| format!("{v} ×{n}")).collect();
                if live.unknown > 0 {
                    parts.push(format!("unknown version ×{}", live.unknown));
                }
                if parts.is_empty() {
                    "none".to_string()
                } else {
                    parts.join(", ")
                }
            }
        })
    }

    /// The `daemon` line of the text report: `running, pid 4242, 2
    /// clients (…)`, `not running`, or why it couldn't be asked; `None`
    /// before install passed.
    pub fn daemon_text(&self) -> Option<String> {
        Some(match self.daemon.as_ref()? {
            Err(why) => format!("unknown ({why})"),
            Ok(st) if !st.running => format!("{}: not running", st.identifier),
            Ok(st) => {
                let pid = st.pid.map(|p| format!(", pid {p}")).unwrap_or_default();
                let n = st.clients.len();
                let clients = if n == 1 { "1 client".to_string() } else { format!("{n} clients") };
                let ids = if n == 0 { String::new() } else { format!(" ({})", st.clients.join(", ")) };
                format!("{}: running{pid}, {clients}{ids}", st.identifier)
            }
        })
    }

    /// The `tailnet` line of the text report; `None` before install passed.
    pub fn tailnet_text(&self) -> Option<String> {
        Some(match self.tailnet.as_ref()? {
            Ok(t) => t.text(),
            Err(why) => format!("unknown ({why})"),
        })
    }

    fn new() -> Self {
        Report { ok: true, checks: Vec::new(), error: None, holders: None, daemon: None, tailnet: None }
    }

    fn pass(&mut self, check: Check) {
        self.checks.push(CheckResult { check, ok: true, error: None });
    }

    /// Record `check` failing; the report is finished.
    fn fail(mut self, check: Check, error: RemoteError) -> Self {
        self.checks.push(CheckResult { check, ok: false, error: Some(error.clone()) });
        self.ok = false;
        self.error = Some(error);
        self
    }
}

/// Run every stage against `conn` with the user's remote settings.
pub fn run(ssh: &SshManager, conn: &SshConn, opts: &InstallOptions) -> Report {
    let mut report = Report::new();
    let installed = match install::install(ssh, conn, opts, &mut |_| {}) {
        Ok(installed) => installed,
        Err(err) => {
            let failed = Check::for_install_stage(err.stage);
            for check in Check::ALL.iter().take_while(|c| **c != failed) {
                report.pass(*check);
            }
            return report.fail(failed, err);
        }
    };
    for check in [Check::Connect, Check::Auth, Check::Probe, Check::Install] {
        report.pass(check);
    }
    report.holders = Some(match ssh.exec(conn, &install::sh(LIVE_HOLDERS_SCRIPT)) {
        Ok((out, _, 0)) => Ok(LiveHolders::parse(&out)),
        Ok((_, stderr, code)) => Err(format!("exit {code}: {}", stderr.trim())),
        Err(why) => Err(why),
    });
    let status = format!("{} status --identifier {} --json", q(&installed.binary), q(&super::session::identifier(conn)));
    report.daemon = Some(match ssh.exec(conn, &status) {
        Ok((out, _, 0)) => serde_json::from_str(out.trim()).map_err(|e| format!("{e}: {}", out.trim())),
        Ok((_, stderr, code)) => Err(format!("exit {code}: {}", stderr.trim())),
        Err(why) => Err(why),
    });
    let command = format!("{} proxy --identifier {IDENTIFIER}", q(&installed.binary));
    let mut report = match ssh.exec_stream(conn, &command) {
        Ok(channel) => crate::ssh::block_on(session_checks(channel, report)),
        Err(why) => {
            let err = RemoteError::new(Stage::Spawn, Kind::Transient, Remedy::Retry)
                .with_status(ConnectStatus::StartingProxy)
                .with_detail(format!("opening the proxy channel: {why}"));
            report.fail(Check::Spawn, err)
        }
    };
    report.tailnet = Some(super::tailnet::doctor_check(ssh, conn, &installed.binary));
    report
}

/// Spawn, handshake, ping and read, over the proxy's exec channel.
async fn session_checks(channel: Channel<Msg>, mut report: Report) -> Report {
    let mut session = Session { channel: Closing::new(channel), decoder: FrameDecoder::new(), next_id: 1, max_received: 0 };

    // Spawn: the proxy answers at all. A proxy that exits first says why in
    // its exit status (`hut_proto::proxy_exit`).
    let ours = Hello { proto: PROTO_VERSION, build: env!("CARGO_PKG_VERSION").to_string(), caps: Vec::new(), ..Default::default() };
    let reply = match session.request(Payload::Hello(ours.clone()), INITIAL_CONNECT_TIMEOUT).await {
        Ok(reply) => reply,
        Err(end) => {
            let err = end.error(Stage::Spawn, "the proxy never answered").with_status(ConnectStatus::StartingProxy);
            return report.fail(Check::Spawn, err);
        }
    };
    report.pass(Check::Spawn);

    // Handshake: the reply is a `Hello` with our protocol version.
    let handshake = match reply.payload {
        Some(Payload::Hello(theirs)) => negotiate(&ours, &theirs).map(|_| ()).map_err(|m| {
            format!("protocol mismatch: client {}, server {} (an old daemon is running)", m.ours, m.theirs)
        }),
        other => Err(format!("the server answered Hello with {other:?}")),
    };
    if let Err(detail) = handshake {
        let err = RemoteError::new(Stage::Handshake, Kind::Bug, Remedy::CopyDiagnostics)
            .with_status(ConnectStatus::Handshaking)
            .with_detail(detail);
        return report.fail(Check::Handshake, err);
    }
    report.pass(Check::Handshake);

    // Ping: acknowledged within the heartbeat timeout.
    match session.request(Payload::Ping(Ping {}), HEARTBEAT_TIMEOUT).await {
        Ok(Envelope { payload: Some(Payload::Ack(_)), .. }) => report.pass(Check::Ping),
        Ok(other) => {
            let err = RemoteError::new(Stage::Session, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("the server answered Ping with {:?}", other.payload));
            return report.fail(Check::Ping, err);
        }
        Err(end) => return report.fail(Check::Ping, end.error(Stage::Session, "no answer to Ping")),
    }

    // Read: list the host's root directory.
    let read = Request { cmd: "fs_list".to_string(), args: br#"{"path":"/"}"#.to_vec() };
    let result = match session.request(Payload::Request(read), HEARTBEAT_TIMEOUT).await {
        Ok(Envelope { payload: Some(Payload::Response(_)), .. }) => Ok(()),
        Ok(Envelope { payload: Some(Payload::Error(e)), .. }) => Err(format!("fs_list /: {}", e.message)),
        Ok(other) => Err(format!("fs_list / was answered with {:?}", other.payload)),
        Err(end) => Err(end.error(Stage::Command, "no answer to fs_list").detail),
    };
    session.close().await;
    match result {
        Ok(()) => report.pass(Check::Read),
        Err(detail) => {
            let err = RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics).with_detail(detail);
            return report.fail(Check::Read, err);
        }
    }
    report
}

/// The client end of one proxy connection: framed envelopes over the exec
/// channel's stdin/stdout. The proxy's stderr carries the server log, which
/// doctor doesn't need.
///
/// The channel is closed however the run ends: every failed check returns
/// early, and those returns used to skip `close()` and leave the channel open
/// on the host (counting against its MaxSessions) for as long as the pooled
/// connection lived.
struct Session {
    channel: Closing,
    decoder: FrameDecoder,
    next_id: u32,
    max_received: u32,
}

/// Why a request got no reply.
enum Ended {
    /// The proxy exited (with its status, if it sent one).
    Exited(Option<u32>),
    TimedOut(Duration),
    Broken(String),
}

impl Ended {
    /// The error for a request at `stage` that got no reply.
    fn error(self, stage: Stage, what: &str) -> RemoteError {
        match self {
            // The proxy's exit status says what went wrong on the host.
            Ended::Exited(code) => remote_error_for_exit(code.map(|c| c as i32)),
            Ended::TimedOut(after) => RemoteError::new(stage, Kind::Transient, Remedy::ShowServerLog)
                .with_detail(format!("{what} within {} s", after.as_secs())),
            Ended::Broken(why) => {
                RemoteError::new(stage, Kind::Bug, Remedy::CopyDiagnostics).with_detail(format!("{what}: {why}"))
            }
        }
    }
}

impl Session {
    /// Send `payload` and wait up to `timeout` for the envelope answering it.
    async fn request(&mut self, payload: Payload, timeout: Duration) -> Result<Envelope, Ended> {
        let id = self.next_id;
        self.next_id += 1;
        let env = Envelope { id, responding_to: None, ack_id: Some(self.max_received), payload: Some(payload) };
        let frame = encode_frame(&env).map_err(|e| Ended::Broken(format!("{e:?}")))?;
        self.channel.data(&frame[..]).await.map_err(|e| Ended::Broken(e.to_string()))?;
        match tokio::time::timeout(timeout, self.reply_to(id)).await {
            Ok(reply) => reply,
            Err(_) => Err(Ended::TimedOut(timeout)),
        }
    }

    async fn reply_to(&mut self, id: u32) -> Result<Envelope, Ended> {
        let mut exit = None;
        loop {
            while let Some(env) = self.decoder.next_frame().map_err(|e| Ended::Broken(format!("{e:?}")))? {
                self.max_received = self.max_received.max(env.id);
                if env.responding_to == Some(id) {
                    return Ok(env);
                }
            }
            match self.channel.wait().await {
                Some(ChannelMsg::Data { data }) => self.decoder.push(&data),
                Some(ChannelMsg::ExitStatus { exit_status }) => exit = Some(exit_status),
                Some(ChannelMsg::Close) | None => return Err(Ended::Exited(exit)),
                Some(_) => {}
            }
        }
    }

    /// End the connection; the proxy exits on EOF and the daemon idles out.
    async fn close(self) {
        let channel = self.channel.keep();
        let _ = channel.eof().await;
        let _ = channel.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::test_server::{eventually, TestServer};

    #[test]
    fn holders_text_counts_live_holders_per_version() {
        let mut report = Report::new();
        assert_eq!(report.holders_text(), None);
        report.holders = Some(Ok(LiveHolders::default()));
        assert_eq!(report.holders_text().as_deref(), Some("none"));
        let mut live = LiveHolders::from_versions(["26.11.3", "26.11.4", "26.11.3"]);
        live.unknown = 1;
        report.holders = Some(Ok(live));
        assert_eq!(report.holders_text().as_deref(), Some("26.11.3 ×2, 26.11.4 ×1, unknown version ×1"));
        report.holders = Some(Err("exit 1: nope".into()));
        assert_eq!(report.holders_text().as_deref(), Some("unknown (exit 1: nope)"));
    }

    #[test]
    fn daemon_text_names_the_shared_daemon_and_its_clients() {
        let mut report = Report::new();
        assert_eq!(report.daemon_text(), None);
        let st = |json: &str| serde_json::from_str::<DaemonStatus>(json).unwrap();
        report.daemon = Some(Ok(st(r#"{"identifier":"fnkz6il","running":false,"pid":null,"clients":[]}"#)));
        assert_eq!(report.daemon_text().as_deref(), Some("fnkz6il: not running"));
        report.daemon =
            Some(Ok(st(r#"{"identifier":"fnkz6il","running":true,"pid":42,"clients":["00000000000000aa","00000000000000bb"]}"#)));
        assert_eq!(
            report.daemon_text().as_deref(),
            Some("fnkz6il: running, pid 42, 2 clients (00000000000000aa, 00000000000000bb)")
        );
        report.daemon = Some(Ok(st(r#"{"identifier":"x","running":true,"pid":7,"clients":["00000000000000aa"]}"#)));
        assert_eq!(report.daemon_text().as_deref(), Some("x: running, pid 7, 1 client (00000000000000aa)"));
        report.daemon = Some(Err("exit 2: unknown subcommand".into()));
        assert_eq!(report.daemon_text().as_deref(), Some("unknown (exit 2: unknown subcommand)"));
    }

    /// A check that fails returns early; the proxy channel must be closed on
    /// the host all the same, not left counting against MaxSessions (#15).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_check_closes_the_proxy_channel() {
        let server = TestServer::start(10).await;
        let conn = server.conn();
        let ssh = std::sync::Arc::new(SshManager::default());
        let (s, c) = (ssh.clone(), conn.clone());
        let command = format!("{} proxy --identifier {IDENTIFIER}", q("/opt/conch-server"));
        let channel = tokio::task::spawn_blocking(move || s.exec_stream(&c, &command)).await.unwrap().unwrap();
        assert_eq!(server.stats.channels(), 1);

        let report = session_checks(channel, Report::new()).await;
        assert!(!report.ok);
        assert_eq!(report.checks.last().map(|c| c.check), Some(Check::Spawn));
        assert!(
            eventually(Duration::from_secs(2), || server.stats.channels() == 0).await,
            "the failed doctor run left its channel open"
        );
    }
}
