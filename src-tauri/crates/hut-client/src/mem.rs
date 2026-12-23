// `MemTransport`: the test transport (docs/plans/remote-server.md, test
// layer 2: "client ↔ daemon over MemTransport and a real Unix socket pair in
// a tempdir").
//
// It runs the real `conch-server proxy` binary as a child process with `HOME`
// pointed at a temp dir, so the daemon, its pid file, and its three Unix
// sockets all live in that isolated home. The daemon can't be hosted
// in-process: `conch_server::daemon::run` installs a process-wide panic hook
// that exits the process (a panic is how the failure matrix crashes it),
// initializes the process-global `ServerLog`, and serves blocking sockets on
// its own threads until it idles out. A child process is also the only way
// the proxy's exit codes, `kill -9`, and `HUT_SERVER_FAULT` behave exactly as
// they will on a real host. The only thing SSH adds on top is the carrier.

use std::path::PathBuf;
use std::process::Stdio;

use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use tokio::process::Command;

use crate::transport::{Attempt, BoxFuture, Connection, StatusSink, Transport};

/// Env vars never inherited from the developer's shell: they would move the
/// daemon's files out of the temp home or inject faults nobody asked for.
/// The server's own appear under both names (`hut_proto::server_env`).
pub const SCRUBBED_ENV: [&str; 7] = [
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_STATE_HOME",
    "CONCH_SERVER_FAULT",
    "CONCH_SERVER_IDLE_MS",
    "HUT_SERVER_FAULT",
    "HUT_SERVER_IDLE_MS",
];

/// Runs `conch-server proxy --identifier <id> [--reconnect|--replace] --generation <n>`
/// locally.
#[derive(Debug, Clone)]
pub struct MemTransport {
    /// The `conch-server` binary.
    pub server_bin: PathBuf,
    /// `$HOME` for the proxy and the daemon it spawns.
    pub home: PathBuf,
    /// The `--identifier`, one daemon per identifier.
    pub identifier: String,
    /// Extra environment (after `SCRUBBED_ENV` is removed), e.g.
    /// `CONCH_SERVER_FAULT` or `CONCH_SERVER_IDLE_MS`.
    pub env: Vec<(String, String)>,
}

impl MemTransport {
    pub fn new(server_bin: PathBuf, home: PathBuf, identifier: impl Into<String>) -> Self {
        Self { server_bin, home, identifier: identifier.into(), env: Vec::new() }
    }

    /// Add an environment variable for the proxy (and so the daemon).
    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }
}

impl Transport for MemTransport {
    /// Reports `ConnectStatus::StartingProxy`, spawns the proxy with piped
    /// stdio, and returns at once: whether the daemon came up shows in the
    /// stream and the exit status.
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            status.set(ConnectStatus::StartingProxy);
            let mut cmd = Command::new(&self.server_bin);
            cmd.args(["proxy", "--identifier", &self.identifier]);
            if attempt.reconnect {
                cmd.arg("--reconnect");
            }
            if attempt.replace {
                cmd.arg("--replace");
            }
            cmd.args(["--generation", &attempt.generation.to_string()]);
            if attempt.client != 0 {
                cmd.args(["--client", &format!("{:016x}", attempt.client)]);
            }
            for key in SCRUBBED_ENV {
                cmd.env_remove(key);
            }
            cmd.env("HOME", &self.home)
                .envs(self.env.iter().map(|(k, v)| (k, v)))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                // A connection dropped without waiting for its exit takes
                // the proxy with it; the daemon it started lives on.
                .kill_on_drop(true);
            let mut child = cmd.spawn().map_err(|e| {
                RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::ReinstallServer)
                    .with_status(ConnectStatus::StartingProxy)
                    .with_detail(format!("could not run {} proxy: {e}", self.server_bin.display()))
            })?;
            let stdin = child.stdin.take().expect("stdin is piped");
            let stdout = child.stdout.take().expect("stdout is piped");
            let stderr = child.stderr.take().expect("stderr is piped");
            Ok(Connection {
                stream: Box::new(tokio::io::join(stdout, stdin)),
                log: Some(Box::new(stderr)),
                exit: Box::pin(async move { child.wait().await.ok().and_then(|status| status.code()) }),
            })
        })
    }
}
