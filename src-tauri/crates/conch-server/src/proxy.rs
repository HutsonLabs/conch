// `conch-server proxy`: the per-connection bridge between a transport's stdio
// and the daemon's sockets.
//
// A fresh connect kills any daemon already running for the identifier,
// removes its sockets, spawns a new `run` (in its own session, stdio null, so
// it outlives this proxy and the SSH channel), and polls for the sockets.
// Unless that daemon is shared (#54): the identifier is per host account ×
// version, so a Mac and an iPad reach the same daemon, and one whose record
// (`attempt`) names a session of any other client is attached to, never
// killed; the opener's fresh flag has the daemon start a new session of
// ours there. `--replace` (an explicit Restart server) is the exception: it
// replaces even a shared daemon, since holders keep every shell and the other
// clients recover through their reconnect, but a stray of an older attempt is
// still refused first (#15). `--reconnect` attaches to the running daemon instead and fails with
// `ProxyExit::ServerNotRunning` if there is none. `--generation` is the
// client's attempt number, passed on to the daemon, which refuses an attempt
// older than the one it last accepted (`ProxyExit::Superseded`; see `opener`).
// A fresh connect that finds a live daemon whose record (`attempt`) names
// this proxy's own `--client` with a higher generation is such a stray as
// well, and exits `Superseded` without killing it.
// Either way the proxy then
// relays bytes verbatim until one side closes, and exits with a
// `hut_proto::proxy_exit::ProxyExit` code that tells the client why.
//
// "Running" means holding the pid file's lock (see `pid_file`), not merely
// "some process has that pid" as in Zed, so a recycled pid is never mistaken
// for the daemon, let alone killed.
//
// The proxy's stdout carries frames and its stderr carries the daemon's log
// stream, so the proxy itself says nothing on the happy path; it writes one
// `conch-server proxy: …` line to stderr only when it fails. The stdin and
// stdout relay threads hold those streams' locks for their whole lives, and
// either can block for good (stdin on a half-open SSH channel, stdout on a
// full one), so nothing on the way out may wait for them: the last line goes
// straight to fd 2, the stderr relay takes its lock per chunk, the main
// thread watches the daemon's side of the connection itself, and the
// process exits without joining the relays.
//
// A fresh connect never unlinks a file it can't be sure is dead: a
// concurrent fresh connect may already have started a newer daemon there,
// which would be orphaned (alive, holding its lock, unreachable) until it
// idled out. The pid file goes only through `pid_file::clear_stale`, and a
// socket only while no daemon holds the lock and it is still the very
// inode that was found there.

use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use hut_proto::proxy_exit::ProxyExit;

use crate::attempt;
use crate::opener;
use crate::paths::{PathEnv, ServerPaths};
use crate::pid_file;

/// How often a fresh connect checks for the new daemon's sockets (Zed: 20 ms).
pub const SOCKET_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// How long a fresh connect waits for the sockets before giving up with
/// `ProxyExit::SpawnTimeout` (Zed: 10 s).
pub const SOCKET_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

/// While relaying, how often the main thread checks whether the daemon
/// hung up.
const HANGUP_CHECK: Duration = Duration::from_millis(200);

/// How long a killed daemon may take to release its pid file lock.
const KILL_WAIT: Duration = Duration::from_secs(5);

/// After the daemon's side of the relay closes, how long to wait for the
/// daemon to be seen dead (its sockets can close a moment before its lock
/// is released), and then for the rest of its stderr (a panic's text) to be
/// relayed.
const DEATH_GRACE: Duration = Duration::from_secs(1);

/// How a proxy treats a running daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// A fresh connect: start a daemon, replacing one only this client
    /// holds a session in, attaching to one shared with other clients.
    Fresh,
    /// `--replace`: an explicit Restart server, which replaces the daemon
    /// whoever else holds a session in it.
    Replace,
    /// `--reconnect`: attach to the running daemon, never start one.
    Reconnect,
}

/// Run the proxy for `identifier`; the exit status is the process's.
pub fn run(identifier: &str, mode: Mode, attempt: opener::Attempt) -> ExitCode {
    let (exit, why) = proxy(identifier, mode, attempt);
    write_stderr_line(&format!("conch-server proxy: {why}\n"));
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
fn proxy(identifier: &str, mode: Mode, attempt: opener::Attempt) -> (ProxyExit, String) {
    let reconnect = mode == Mode::Reconnect;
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
        let record = existing.and_then(|_| attempt::read(&attempt::file_for(&paths.pid_file)));
        match existing {
            Some(pid) => {
                if let Some(why) = stale_fresh_connect(record.as_deref(), attempt) {
                    return (ProxyExit::Superseded, why);
                }
                if mode == Mode::Fresh && attempt::others(record.as_deref(), attempt.client) {
                    // Shared (#54): attach, as a new session of our client.
                    Daemon { pid, child: None }
                } else {
                    if let Err(why) = kill_daemon(pid, &paths) {
                        return (ProxyExit::KillFailed, why);
                    }
                    match spawn_daemon(&paths) {
                        Ok(daemon) => daemon,
                        Err(failure) => return failure,
                    }
                }
            }
            None => match spawn_daemon(&paths) {
                Ok(daemon) => daemon,
                Err(failure) => return failure,
            },
        }
    };
    relay(&paths, &mut daemon, attempt)
}

/// Why this fresh connect must leave the live daemon alone, if it must: the
/// daemon's `record` names our client with a higher generation, so a newer
/// attempt of ours already reached it and this one is a stray the client
/// abandoned (`attempt`). This comes before attaching to a shared daemon:
/// a stray must not start a session there either.
fn stale_fresh_connect(record: Option<&[(attempt::ClientId, u64)]>, attempt: opener::Attempt) -> Option<String> {
    let opener::Attempt { generation, client, .. } = attempt;
    if !attempt::superseded(record, client, generation) {
        return None;
    }
    let newer = record.into_iter().flatten().filter(|(c, _)| *c == client).map(|(_, g)| *g).max().unwrap_or(0);
    Some(format!(
        "the server already serves a newer connection attempt (generation {newer}) than this one \
         (generation {generation}); left it running"
    ))
}

/// Zed's `kill_running_server`: SIGKILL the daemon and wait for its lock to
/// go. Unlike Zed it removes nothing: its pid file is stale the moment the
/// lock goes (and `clear_stale` or the next daemon deals with it), and its
/// sockets are cleared by `spawn_daemon`, which checks no daemon holds them.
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
    Ok(())
}

/// A file's identity, to tell the one found at a path from a newer one.
fn identity(path: &Path) -> Option<(u64, u64)> {
    std::fs::symlink_metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

/// Remove the sockets a dead daemon left, so the wait in `spawn_daemon`
/// can't mistake them for the new one's. Each is identified first; only
/// then is the lock checked; and only a socket still that same inode goes.
/// A daemon that locked in between bound new sockets (new inodes, renamed
/// into place), so they are left alone.
fn remove_dead_sockets(paths: &ServerPaths) -> Result<(), (ProxyExit, String)> {
    let socks = [&paths.stdin_socket, &paths.stdout_socket, &paths.stderr_socket];
    let found = socks.map(|s| identity(s));
    if !matches!(pid_file::holder(&paths.pid_file), Ok(None)) {
        return Ok(());
    }
    for (sock, was) in socks.into_iter().zip(found) {
        if was.is_none() || identity(sock) != was {
            continue;
        }
        match std::fs::remove_file(sock) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err((ProxyExit::StateDir, format!("removing {}: {e}", sock.display())));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Zed's `spawn_server`: remove leftover sockets, start `run` detached, and
/// poll for its sockets.
fn spawn_daemon(paths: &ServerPaths) -> Result<Daemon, (ProxyExit, String)> {
    remove_dead_sockets(paths)?;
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

    // Ready once it holds the lock and all three sockets are there: its
    // pid appears as it locks, and a dead daemon's sockets are gone (above),
    // so these are its own.
    let deadline = Instant::now() + SOCKET_WAIT_TIMEOUT;
    let sockets = [&paths.stdin_socket, &paths.stdout_socket, &paths.stderr_socket];
    loop {
        let holder = pid_file::holder(&paths.pid_file).ok().flatten();
        if holder == Some(pid) && sockets.iter().all(|s| s.exists()) {
            return Ok(Daemon { pid, child: Some(child) });
        }
        // A daemon that already exited will never bind; its log says why
        // (often that a concurrent fresh connect's daemon took the lock
        // first, which the client's next attempt replaces like any other).
        if let Ok(Some(status)) = child.try_wait() {
            let why = format!("the server exited before listening ({status}); see {}", paths.log_file.display());
            return Err((ProxyExit::SpawnTimeout, why));
        }
        if Instant::now() >= deadline {
            // It is wedged; leaving it would only hold the lock until the
            // next fresh connect kills it anyway. Killing our own child
            // releases the lock, which leaves the pid file stale, so nothing
            // needs unlinking (and a newer daemon may own it by now).
            let _ = child.kill();
            let _ = child.wait();
            let why = format!(
                "the server did not start listening within {SOCKET_WAIT_TIMEOUT:?}; see {}",
                paths.log_file.display()
            );
            return Err((ProxyExit::SpawnTimeout, why));
        }
        std::thread::sleep(SOCKET_POLL_INTERVAL);
    }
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
fn relay(paths: &ServerPaths, daemon: &mut Daemon, attempt: opener::Attempt) -> (ProxyExit, String) {
    // The same opener first on each socket, so the daemon serves these
    // three together and never pairs one with another proxy's, and knows
    // which attempt of the client's they are (see `opener`).
    let head = opener::encode(&opener::new_token(), attempt);
    let generation = attempt.generation;
    let connect = |path| UnixStream::connect(path).and_then(|mut s| s.write_all(&head).map(|()| s));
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
    // Watched for the daemon hanging up (see `hung_up`).
    let watch = stdin_sock.try_clone().ok();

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

    // The relays report how they stopped, but both can block for good with
    // the daemon long gone (output stuck on a full SSH stdout, input on a
    // half-open stdin), so the daemon's side is watched here as well: a
    // displaced proxy must exit, not linger until sshd reaps the session.
    let (from_daemon, what) = loop {
        match rx.recv_timeout(HANGUP_CHECK) {
            Ok(Stopped::Input(End::Source)) => break (false, "the client closed the stream"),
            Ok(Stopped::Input(End::Sink)) => break (true, "the server stopped reading"),
            Ok(Stopped::Output(End::Source)) => break (true, "the server closed the stream"),
            Ok(Stopped::Output(End::Sink)) => break (false, "the client stopped reading"),
            Err(mpsc::RecvTimeoutError::Disconnected) => break (true, "the relay stopped"),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if watch.as_ref().is_some_and(hung_up) {
                    break (true, "the server closed the connection");
                }
            }
        }
    };
    // Refused for a newer attempt: the daemon said so before closing.
    let (exit, why) = if watch.as_ref().is_some_and(superseded) {
        let why = format!("the server serves a newer connection attempt than this one (generation {generation})");
        (ProxyExit::Superseded, why)
    } else {
        stopped(paths, daemon, from_daemon, what.to_string())
    };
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

/// Whether the daemon has closed its end of our stdin connection. It writes
/// on that socket only to refuse us (`opener::SUPERSEDED`) just before it
/// closes it, so anything readable there is the end: that byte, EOF, or an
/// error. A peek tells without taking anything.
fn hung_up(sock: &UnixStream) -> bool {
    let mut fd = libc::pollfd { fd: sock.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    if unsafe { libc::poll(&mut fd, 1, 0) } <= 0 {
        return false;
    }
    if fd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
        return true;
    }
    let mut byte = 0u8;
    let n = unsafe {
        libc::recv(sock.as_raw_fd(), (&mut byte as *mut u8).cast(), 1, libc::MSG_PEEK | libc::MSG_DONTWAIT)
    };
    n >= 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::WouldBlock
}

/// Whether the daemon refused us for a newer attempt: its `opener::SUPERSEDED`
/// is waiting on our stdin connection. Written before it closed the
/// connection, so it is there by the time the relay sees the close.
fn superseded(sock: &UnixStream) -> bool {
    let mut byte = 0u8;
    let n = unsafe {
        libc::recv(sock.as_raw_fd(), (&mut byte as *mut u8).cast(), 1, libc::MSG_PEEK | libc::MSG_DONTWAIT)
    };
    n == 1 && byte == opener::SUPERSEDED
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
