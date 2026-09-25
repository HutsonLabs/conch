// `hut-server run`: the resident daemon for one identifier.
//
// It writes its pid file, binds the stdin/stdout/stderr sockets, and serves
// one connection (a proxy) at a time: frames arriving on the stdin socket are
// hut-proto envelopes from the client, replies go out on the stdout socket,
// and every log line is also streamed on the stderr socket. The hut-proto
// replay buffer lives here, not in the proxy, so a proxy killed mid-stream
// loses nothing: the next `proxy --reconnect` attaches and the client's
// `FlushBufferedMessages` replays both directions. With no connection for
// `IDLE_TIMEOUT` the daemon exits.

use std::path::PathBuf;
use std::process::ExitCode;

/// The `run` flags, Zed's set exactly.
#[derive(Debug, Clone)]
pub struct RunArgs {
    pub log_file: PathBuf,
    pub pid_file: PathBuf,
    pub stdin_socket: PathBuf,
    pub stdout_socket: PathBuf,
    pub stderr_socket: PathBuf,
}

/// Run the daemon until it idles out; the exit status is the process's.
pub fn run(args: RunArgs) -> ExitCode {
    let _ = args;
    todo!("C2.x: hut-server run")
}
