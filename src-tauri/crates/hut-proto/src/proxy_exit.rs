// Proxy exit codes: how `conch-server proxy` tells the client why it stopped.
//
// The proxy's stdio carries protocol frames, so the only side channel a
// failed proxy has is its exit status. Zed reserves one code, 90, for "asked
// to reconnect but no server is running" (zed `crates/remote/src/proxy.rs`,
// `ProxyLaunchError`), and uses 1 for everything else. term.hut keeps 90 and
// 1 with Zed's meaning and gives every other lifecycle failure its own code in
// the 9x block, so the client can turn a bare exit status into the right
// `RemoteError` (docs/plans/remote-server.md, T2.10) without parsing stderr.
//
// The table below is the contract between conch-server (which exits with these)
// and the client (which maps them back). Codes 0-78 collide with shell and
// sysexits conventions and >128 means "killed by a signal", hence the 9x block.

use crate::{Kind, Remedy, RemoteError, Stage};

/// Why a proxy exited unsuccessfully.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyExit {
    /// Relaying stopped for another reason while the daemon is still alive
    /// (the client closed the stream, a socket write failed). Zed's code 1.
    Forwarding = 1,
    /// `--reconnect` found no daemon for the identifier, or the daemon died
    /// while this proxy was relaying for it. Zed's code 90, same meaning.
    ServerNotRunning = 90,
    /// A fresh daemon was spawned but its sockets did not appear within the
    /// 10 s wait.
    SpawnTimeout = 91,
    /// The daemon process could not be started at all (current_exe missing,
    /// exec refused).
    SpawnFailed = 92,
    /// The state or log directory could not be created, or an existing one
    /// failed the owner/mode/symlink check.
    StateDir = 93,
    /// A fresh connect found an old daemon for the identifier and could not
    /// kill it.
    KillFailed = 94,
    /// The daemon refused this proxy: it already serves (or last served) a
    /// newer attempt of the client's (a higher `--generation`). The proxy of
    /// an attempt the client abandoned, which started late on the host, ends
    /// this way instead of displacing the client's live link.
    Superseded = 95,
    /// The proxy itself panicked (Rust's panic exit status).
    Panicked = 101,
}

impl ProxyExit {
    /// The process exit status for this failure.
    pub const fn code(self) -> i32 {
        self as i32
    }

    /// The failure class for an exit status; `None` for success (0) and for
    /// codes the proxy never uses.
    pub fn from_code(code: i32) -> Option<Self> {
        Some(match code {
            1 => Self::Forwarding,
            90 => Self::ServerNotRunning,
            91 => Self::SpawnTimeout,
            92 => Self::SpawnFailed,
            93 => Self::StateDir,
            94 => Self::KillFailed,
            95 => Self::Superseded,
            101 => Self::Panicked,
            _ => return None,
        })
    }

    /// The `RemoteError` the client reports for this failure: its stage, kind,
    /// and the remedy the UI offers.
    pub fn remote_error(self) -> RemoteError {
        let (stage, kind, remedy, detail) = match self {
            // The daemon is alive; reattaching resumes the session.
            Self::Forwarding => (Stage::Session, Kind::Transient, Remedy::Retry, "the proxy stopped relaying"),
            // Nothing to reattach to; the retry becomes a fresh connect.
            Self::ServerNotRunning => (Stage::Session, Kind::Transient, Remedy::Retry, "the server is not running"),
            // The daemon started but never bound its sockets; why is in its log.
            Self::SpawnTimeout => {
                (Stage::Spawn, Kind::Bug, Remedy::ShowServerLog, "the server did not start listening within 10 s")
            }
            Self::SpawnFailed => (Stage::Spawn, Kind::Fixable, Remedy::ReinstallServer, "the server could not be started"),
            Self::StateDir => (
                Stage::Spawn,
                Kind::Fixable,
                Remedy::OpenTerminalOnHost,
                "the server's state directory could not be created or is not private",
            ),
            Self::KillFailed => {
                (Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost, "an old server could not be stopped")
            }
            // A newer attempt holds the daemon; the client only sees this
            // on an attempt it is still waiting for if something newer than
            // its latest got there, and the next attempt is newer still.
            Self::Superseded => {
                (Stage::Session, Kind::Transient, Remedy::Retry, "a newer connection attempt holds the server")
            }
            Self::Panicked => (Stage::Session, Kind::Bug, Remedy::ShowServerLog, "the proxy panicked"),
        };
        RemoteError::new(stage, kind, remedy).with_detail(format!("{detail} (proxy exit {})", self.code()))
    }
}

/// The `RemoteError` for a proxy that exited with `code`, where `None` means
/// it was killed by a signal. A signal is treated like a dropped link (the
/// host reaped the proxy; retrying reattaches to the daemon). A code the
/// proxy never uses is a bug, reported with the diagnostics remedy.
pub fn remote_error_for_exit(code: Option<i32>) -> RemoteError {
    match code {
        None => RemoteError::new(Stage::Session, Kind::Transient, Remedy::Retry)
            .with_detail("the proxy was killed by a signal"),
        Some(code) => ProxyExit::from_code(code).map(ProxyExit::remote_error).unwrap_or_else(|| {
            RemoteError::new(Stage::Session, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("the proxy exited with unexpected status {code}"))
        }),
    }
}
