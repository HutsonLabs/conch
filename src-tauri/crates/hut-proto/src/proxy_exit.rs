// Proxy exit codes: how `hut-server proxy` tells the client why it stopped.
//
// The proxy's stdio carries protocol frames, so the only side channel a
// failed proxy has is its exit status. Zed reserves one code, 90, for "asked
// to reconnect but no server is running" (zed `crates/remote/src/proxy.rs`,
// `ProxyLaunchError`), and uses 1 for everything else. term.hut keeps 90 and
// 1 with Zed's meaning and gives every other lifecycle failure its own code in
// the 9x block, so the client can turn a bare exit status into the right
// `RemoteError` (docs/plans/remote-server.md, T2.10) without parsing stderr.
//
// The table below is the contract between hut-server (which exits with these)
// and the client (which maps them back). Codes 0-78 collide with shell and
// sysexits conventions and >128 means "killed by a signal", hence the 9x block.

use crate::RemoteError;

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
        let _ = code;
        todo!("C2.10: map exit status to ProxyExit")
    }

    /// The `RemoteError` the client reports for this failure: its stage, kind,
    /// and the remedy the UI offers.
    pub fn remote_error(self) -> RemoteError {
        todo!("C2.10: map ProxyExit to RemoteError")
    }
}

/// The `RemoteError` for a proxy that exited with `code`, where `None` means
/// it was killed by a signal. A signal is treated like a dropped link (the
/// host reaped the proxy; retrying reattaches to the daemon). A code the
/// proxy never uses is a bug, reported with the diagnostics remedy.
pub fn remote_error_for_exit(code: Option<i32>) -> RemoteError {
    let _ = code;
    todo!("C2.10: classify an arbitrary proxy exit status")
}
