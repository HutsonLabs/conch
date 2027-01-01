// The client half of the conch-server remote (docs/plans/remote-server.md,
// WS-D): getting the right `conch-server` onto an SSH host, proving it runs,
// and routing an SSH workspace's commands through it.
//
// `install` puts the binary in place over the pooled `SshManager` connection
// (exec + SFTP), driven by `hut_proto::install::plan_install` and the
// recovery chain in `hut_proto::recovery`. `doctor` runs every stage of a
// connection in order and reports each one, for `th remote doctor` and the
// UI's "Copy diagnostics". `transport` is the `SshTransport` a
// `RemoteClient` starts `conch-server proxy` with, and `session` keeps one
// `RemoteClient` per SSH workspace and runs every served command through
// it: it is the only way to an SSH workspace's files, search, git, watches,
// language servers and agents (the legacy SFTP/exec arms are gone, Phase 8).
// `wake` retries those sessions when the Mac wakes or its network changes.
// `holders` holds a host's panes in shell holders over the workspace's own
// SSH connection (Route::SshTerminal), installing conch-server for them, and
// `term` shows each one over the session's `term` cap while it has one,
// falling back to the pane's own attach channel (#48). `tailnet` keeps the
// hosts this device also reaches over their tailnet listener (#66), which
// the session's transport tries before SSH. `this_mac` is the machine the
// app itself runs on, for a sandboxed build (none today), reached only over the
// direct link.

pub mod doctor;
pub mod holders;
pub mod install;
pub mod mods;
pub mod session;
pub mod sudo;
pub mod tailnet;
pub mod term;
pub mod this_mac;
pub mod transport;
pub mod wake;

use crate::ssh::SshConn;

/// Refuse a remote `conn` in a command that runs on this machine. Dispatch
/// and the webview's invoke handler send an SSH workspace's served commands
/// to its conch-server session before any command runs
/// (`hut_proto::caps::carrier`), so a command handed an SSH conn anyway was
/// reached some other way, and it must not act on this machine's disk in
/// that host's place.
pub fn local_only(conn: Option<&SshConn>) -> Result<(), String> {
    conn.map_or(Ok(()), |c| Err(unrouted(c)))
}

/// The error of a command for `conn` that wasn't sent to its session.
pub fn unrouted(conn: &SshConn) -> String {
    format!("{} is reached through its conch-server session, and this command wasn't sent there", conn.host)
}
