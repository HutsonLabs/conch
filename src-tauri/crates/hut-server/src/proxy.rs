// `hut-server proxy`: the per-connection bridge between a transport's stdio
// and the daemon's sockets.
//
// A fresh connect kills any daemon already running for the identifier,
// removes its sockets, spawns a new `run` (in its own session, stdio null, so
// it outlives this proxy and the SSH channel), and polls for the sockets.
// `--reconnect` attaches to the running daemon instead and fails with
// `ProxyExit::ServerNotRunning` if there is none. Either way the proxy then
// relays length-prefixed frames verbatim until one side closes, and exits
// with a `hut_proto::proxy_exit::ProxyExit` code that tells the client why.

use std::process::ExitCode;
use std::time::Duration;

/// How often a fresh connect checks for the new daemon's sockets (Zed: 20 ms).
pub const SOCKET_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// How long a fresh connect waits for the sockets before giving up with
/// `ProxyExit::SpawnTimeout` (Zed: 10 s).
pub const SOCKET_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

/// Run the proxy for `identifier`; the exit status is the process's.
pub fn run(identifier: &str, reconnect: bool) -> ExitCode {
    let _ = (identifier, reconnect);
    todo!("C2.x: hut-server proxy")
}
