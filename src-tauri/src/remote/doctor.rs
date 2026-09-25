// `th remote doctor` (docs/plans/remote-server.md, §5 and T3.5): run every
// stage of a connection to an SSH host in order and report each one with its
// `RemoteError`. The UI's "Copy diagnostics" produces the same report, and
// the tests use it as an oracle: for any host, doctor's error must be the one
// the install path itself returns.

use hut_proto::RemoteError;
use serde::Serialize;

use super::install::InstallOptions;
use crate::ssh::{SshConn, SshManager};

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
}

/// Run every stage against `conn` with the user's remote settings.
pub fn run(ssh: &SshManager, conn: &SshConn, opts: &InstallOptions) -> Report {
    let _ = (ssh, conn, opts);
    todo!("D3.5: th remote doctor")
}
