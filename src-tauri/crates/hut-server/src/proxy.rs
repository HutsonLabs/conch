// `hut-server proxy`: the per-connection bridge between a transport's stdio
// and the daemon's sockets.
//
// A fresh connect kills any daemon already running for the identifier,
// removes its sockets, spawns a new `run` (in its own session, stdio null, so
// it outlives this proxy and the SSH channel), and polls for the sockets.
// `--reconnect` attaches to the running daemon instead and fails with
// `ProxyExit::ServerNotRunning` if there is none. Either way the proxy then
// relays bytes verbatim until one side closes, and exits with a
// `hut_proto::proxy_exit::ProxyExit` code that tells the client why.
//
// "Running" means holding the pid file's lock (see `pid_file`), not merely
// "some process has that pid" as in Zed, so a recycled pid is never mistaken
// for the daemon, let alone killed.
//
// The proxy's stdout carries frames and its stderr carries the daemon's log
// stream, so the proxy itself says nothing on the happy path; it writes one
// `hut-server proxy: …` line to stderr only when it fails. The relay threads
// never hold the process's stdio locks across a blocking read: one that did
// would wedge that last line (and so the exit) behind a daemon that has
// nothing more to say.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use hut_proto::proxy_exit::ProxyExit;

use crate::pair;
use crate::paths::{PathEnv, ServerPaths};
use crate::pid_file;

/// How often a fresh connect checks for the new daemon's sockets (Zed: 20 ms).
pub const SOCKET_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// How long a fresh connect waits for the sockets before giving up with
/// `ProxyExit::SpawnTimeout` (Zed: 10 s).
pub const SOCKET_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a killed daemon may take to release its pid file lock.
const KILL_WAIT: Duration = Duration::from_secs(5);

/// After the daemon's side of the relay closes, how long to wait for the
/// daemon to be seen dead (its sockets can close a moment before its lock
/// is released), and then for the rest of its stderr (a panic's text) to be
/// relayed.
const DEATH_GRACE: Duration = Duration::from_secs(1);

/// Run the proxy for `identifier`; the exit status is the process's.
pub fn run(identifier: &str, reconnect: bool) -> ExitCode {
    let (exit, why) = proxy(identifier, reconnect);
    write_stderr_line(&format!("hut-server proxy: {why}\n"));
    ExitCode::from(exit.code() as u8)
}

/// Write straight to fd 2, bypassing `std::io::stderr`'s lock: a relay
/// thread may still be mid-write on it, and the exit must not wait on that.
fn write_stderr_line(line: &str) {
    use std::os::fd::FromRawFd;
    // Borrowed, not owned: fd 2 must stay open for the rest of the process.
    let mut fd2 = std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(libc::STDERR_FILENO) });
    let _ = fd2.write_all(line.as_bytes());
}

/// The daemon this proxy relays for.
struct Daemon {
    pid: u32,
    /// Set when this proxy spawned it: the daemon is then our child, and a
    /// dead child is a zombie until reaped, so liveness comes from `try_wait`.
    child: Option<Child>,
}

impl Daemon {
    fn alive(&mut self, paths: &ServerPaths) -> bool {
        match &mut self.child {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => matches!(pid_file::holder(&paths.pid_file), Ok(Some(pid)) if pid == self.pid),
        }
    }
}

/// Everything up to the proxy's exit: the reason and a line for stderr. A
/// proxy always ends with a failure code, as in Zed: even a client closing
/// stdin is `Forwarding` (the daemon is still there to reattach to).
fn proxy(identifier: &str, reconnect: bool) -> (ProxyExit, String) {
    let paths = ServerPaths::resolve_on_host(&PathEnv::from_process(), identifier);
    if let Err(e) = paths.prepare() {
        return (ProxyExit::StateDir, format!("state dir {}: {e}", paths.state_dir.display()));
    }
    let existing = match pid_file::clear_stale(&paths.pid_file) {
        Ok(pid) => pid,
        Err(e) => {
            let exit = if reconnect { ProxyExit::ServerNotRunning } else { ProxyExit::KillFailed };
            return (exit, format!("pid file {}: {e}", paths.pid_file.display()));
        }
    };
    let mut daemon = if reconnect {
        match existing {
            Some(pid) => Daemon { pid, child: None },
            None => return (ProxyExit::ServerNotRunning, "asked to reconnect, but no server is running".into()),
        }
    } else {
        if let Some(pid) = existing {
            if let Err(why) = kill_daemon(pid, &paths) {
                return (ProxyExit::KillFailed, why);
            }
        }
        match spawn_daemon(&paths) {
            Ok(daemon) => daemon,
            Err(failure) => return failure,
        }
    };
    relay(&paths, &mut daemon)
}

/// Zed's `kill_running_server`: SIGKILL the daemon and clean up its files,
/// waiting for its lock to go so the files are really free.
fn kill_daemon(pid: u32, paths: &ServerPaths) -> Result<(), String> {
    if unsafe { libc::kill(pid as i32, libc::SIGKILL) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() != Some(libc::ESRCH) {
            return Err(format!("killing the old server (pid {pid}): {e}"));
        }
    }
    let deadline = Instant::now() + KILL_WAIT;
    while matches!(pid_file::holder(&paths.pid_file), Ok(Some(p)) if p == pid) {
        if Instant::now() >= deadline {
            return Err(format!("the old server (pid {pid}) did not exit within {KILL_WAIT:?}"));
        }
        std::thread::sleep(SOCKET_POLL_INTERVAL);
    }
    for path in [&paths.pid_file, &paths.stdin_socket, &paths.stdout_socket, &paths.stderr_socket] {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

/// Zed's `spawn_server`: remove leftover sockets, start `run` detached, and
/// poll for its sockets.
fn spawn_daemon(paths: &ServerPaths) -> Result<Daemon, (ProxyExit, String)> {
    for sock in [&paths.stdin_socket, &paths.stdout_socket, &paths.stderr_socket] {
        match std::fs::remove_file(sock) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err((ProxyExit::StateDir, format!("removing {}: {e}", sock.display())));
            }
            _ => {}
        }
    }
    let exe = std::env::current_exe().map_err(|e| (ProxyExit::SpawnFailed, format!("current_exe: {e}")))?;
    let mut cmd = Command::new(&exe);
    cmd.arg("run")
        .arg("--log-file")
        .arg(&paths.log_file)
        .arg("--pid-file")
        .arg(&paths.pid_file)
        .arg("--stdin-socket")
        .arg(&paths.stdin_socket)
        .arg("--stdout-socket")
        .arg(&paths.stdout_socket)
        .arg("--stderr-socket")
        .arg(&paths.stderr_socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Its own session: no controlling terminal and no SIGHUP when the SSH
    // channel that started us closes.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child =
        cmd.spawn().map_err(|e| (ProxyExit::SpawnFailed, format!("starting {} run: {e}", exe.display())))?;
    let pid = child.id();

    let deadline = Instant::now() + SOCKET_WAIT_TIMEOUT;
    let sockets = [&paths.stdin_socket, &paths.stdout_socket, &paths.stderr_socket];
    while !sockets.iter().all(|s| s.exists()) {
        // A daemon that already exited will never bind; its log says why.
        if let Ok(Some(status)) = child.try_wait() {
            let why = format!("the server exited before listening ({status}); see {}", paths.log_file.display());
            return Err((ProxyExit::SpawnTimeout, why));
        }
        if Instant::now() >= deadline {
            // It is wedged; leaving it would only hold the lock until the next
            // fresh connect kills it anyway.
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&paths.pid_file);
            let why = format!(
                "the server did not start listening within {SOCKET_WAIT_TIMEOUT:?}; see {}",
                paths.log_file.display()
            );
            return Err((ProxyExit::SpawnTimeout, why));
        }
        std::thread::sleep(SOCKET_POLL_INTERVAL);
    }
    Ok(Daemon { pid, child: Some(child) })
}

/// Which end of a relay stopped it.
enum End {
    /// The source hit EOF or failed.
    Source,
    /// Writing to the destination failed.
    Sink,
}

/// A relay that stopped, by direction.
enum Stopped {
    /// Our stdin → the daemon's stdin socket.
    Input(End),
    /// The daemon's stdout socket → our stdout.
    Output(End),
}

/// Relay until one direction stops, then decide the exit code (Zed's
/// `execute_proxy` tail: a stop with the daemon gone is "server not
/// running", anything else is a forwarding failure).
fn relay(paths: &ServerPaths, daemon: &mut Daemon) -> (ProxyExit, String) {
    // The same preamble first on each socket, so the daemon serves these
    // three together and never pairs one with another proxy's (see `pair`).
    let preamble = pair::preamble(&pair::new_token());
    let connect = |path| UnixStream::connect(path).and_then(|mut s| s.write_all(&preamble).map(|()| s));
    let (stdin_sock, stdout_sock, stderr_sock) =
        match (connect(&paths.stdin_socket), connect(&paths.stdout_socket), connect(&paths.stderr_socket)) {
            (Ok(a), Ok(b), Ok(c)) => (a, b, c),
            (a, b, c) => {
                let e = [a.err(), b.err(), c.err()].into_iter().flatten().next().expect("one connect failed");
                return stopped(paths, daemon, false, format!("connecting to the server's sockets: {e}"));
            }
        };

    // Kept to shut the connection down once the relay stops, so the daemon
    // sees EOF at once and is free for the next proxy, rather than staying
    // attached to this one until it exits.
    let handles: Vec<UnixStream> = [&stdin_sock, &stdout_sock, &stderr_sock]
        .into_iter()
        .filter_map(|s| s.try_clone().ok())
        .collect();

    let (tx, rx) = mpsc::channel();
    let input_tx = tx.clone();
    std::thread::spawn(move || {
        let end = copy(std::io::stdin().lock(), stdin_sock);
        let _ = input_tx.send(Stopped::Input(end));
    });
    std::thread::spawn(move || {
        let end = copy(stdout_sock, std::io::stdout().lock());
        let _ = tx.send(Stopped::Output(end));
    });
    let (stderr_tx, stderr_done) = mpsc::channel();
    std::thread::spawn(move || {
        // Unlocked `Stderr`: the lock is taken per chunk, never while
        // waiting on the daemon.
        copy(stderr_sock, std::io::stderr());
        let _ = stderr_tx.send(());
    });

    let (from_daemon, what) = match rx.recv() {
        Ok(Stopped::Input(End::Source)) => (false, "the client closed the stream"),
        Ok(Stopped::Input(End::Sink)) => (true, "the server stopped reading"),
        Ok(Stopped::Output(End::Source)) => (true, "the server closed the stream"),
        Ok(Stopped::Output(End::Sink)) => (false, "the client stopped reading"),
        Err(_) => (true, "the relay stopped"),
    };
    let (exit, why) = stopped(paths, daemon, from_daemon, what.to_string());
    if exit == ProxyExit::ServerNotRunning {
        // Let the daemon's last words (a panic) reach the client first.
        let _ = stderr_done.recv_timeout(DEATH_GRACE);
    }
    for sock in handles {
        let _ = sock.shutdown(std::net::Shutdown::Both);
    }
    (exit, why)
}

/// The exit for a relay that stopped: `ServerNotRunning` if the daemon is
/// gone, else `Forwarding`. When the daemon's side closed, give it a moment
/// to finish dying before calling it alive.
fn stopped(paths: &ServerPaths, daemon: &mut Daemon, from_daemon: bool, what: String) -> (ProxyExit, String) {
    let deadline = Instant::now() + if from_daemon { DEATH_GRACE } else { Duration::ZERO };
    loop {
        if !daemon.alive(paths) {
            return (ProxyExit::ServerNotRunning, format!("{what}; the server (pid {}) exited", daemon.pid));
        }
        if Instant::now() >= deadline {
            return (ProxyExit::Forwarding, what);
        }
        std::thread::sleep(SOCKET_POLL_INTERVAL);
    }
}

/// Copy bytes until the source ends or the sink fails, flushing each chunk
/// so a frame never sits in a buffer.
fn copy(mut from: impl Read, mut to: impl Write) -> End {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => return End::Source,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return End::Source,
        };
        if to.write_all(&buf[..n]).and_then(|()| to.flush()).is_err() {
            return End::Sink;
        }
    }
}
