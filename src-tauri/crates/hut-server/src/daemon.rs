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
//
// Plain threads and blocking sockets, no async runtime: there is one client
// at a time, and keeping the binary small matters more than it would for the
// app (it is downloaded to every host).

use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, CodecError, FrameDecoder};
use hut_proto::envelope::{Ack, ErrorPayload, Payload};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::replay::{Overflow, Receipt, ReplayBuffer};
use hut_proto::Envelope;

use crate::log::{log, Level, ServerLog};
use crate::pid_file::PidLock;
use crate::{FAULT_ENV, IDLE_ENV, IDLE_TIMEOUT};

/// Unacknowledged server → client envelopes kept for replay. The client's
/// heartbeat acks everything every 5 s, so reaching this means the client
/// has been gone far longer than any reconnect would wait.
const REPLAY_CAPACITY: usize = 4096;

/// Once a proxy's stdin connection is accepted, how long its stdout and
/// stderr connections may take to follow.
const PAIR_WAIT: Duration = Duration::from_secs(5);

/// A panic's exit status, the same as an unwinding panic out of `main`.
const PANIC_EXIT: i32 = 101;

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
    // The lock comes first: a second daemon must leave everything, the log
    // included, untouched.
    let mut pid_lock = match PidLock::acquire(&args.pid_file) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            eprintln!("hut-server: another daemon holds {}", args.pid_file.display());
            return ExitCode::FAILURE;
        }
        Err(e) => {
            eprintln!("hut-server: pid file {}: {e}", args.pid_file.display());
            return ExitCode::FAILURE;
        }
    };
    // Sockets a dead daemon left behind go before our pid appears: anyone
    // who sees our pid and then finds sockets must find ours.
    if let Err(e) = remove_stale_sockets(&args).and_then(|()| pid_lock.record_pid()) {
        eprintln!("hut-server: preparing {}: {e}", args.pid_file.display());
        return ExitCode::FAILURE;
    }
    let server_log = match ServerLog::init(&args.log_file) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("hut-server: log file {}: {e}", args.log_file.display());
            return ExitCode::FAILURE;
        }
    };
    install_panic_hook(server_log);
    log(Level::Info, format_args!("hut-server {} starting, pid {}", env!("CARGO_PKG_VERSION"), std::process::id()));

    let faults = Faults::from_env();
    faults.fire("startup");

    let listeners = match Listeners::bind(&args) {
        Ok(l) => l,
        Err(e) => {
            log(Level::Error, format_args!("failed to bind sockets: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let idle = idle_timeout();
    let mut session = Session { replay: ReplayBuffer::new(REPLAY_CAPACITY), faults };
    let status = loop {
        match listeners.accept(idle) {
            Ok(Some(conn)) => {
                if session.serve(conn, server_log).is_err() {
                    log(Level::Error, "replay buffer overflowed; the session can't be resumed, exiting");
                    break ExitCode::FAILURE;
                }
            }
            Ok(None) => {
                log(Level::Info, format_args!("no connection for {idle:?}, exiting"));
                break ExitCode::SUCCESS;
            }
            Err(e) => {
                log(Level::Error, format_args!("accepting connections failed: {e}"));
                break ExitCode::FAILURE;
            }
        }
    };
    remove_own_files(&args);
    status
}

/// `IDLE_TIMEOUT`, or `HUT_SERVER_IDLE_MS` when set.
fn idle_timeout() -> Duration {
    std::env::var(IDLE_ENV).ok().and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(IDLE_TIMEOUT)
}

/// Log a panic (with Zed's thread/location/backtrace text) to the file and
/// down the stderr socket, then exit: a panic on any thread is a crash, which
/// is what the client's crash-loop breaker counts.
fn install_panic_hook(server_log: &'static ServerLog) {
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let message = info.payload_as_str().unwrap_or("Box<dyn Any>");
        let location = info.location().map_or_else(|| "<unknown>".to_owned(), |l| l.to_string());
        let backtrace = std::backtrace::Backtrace::force_capture();
        server_log.log_from_panic(format_args!(
            "thread '{}' panicked at {location}:\n{message}\n{backtrace}",
            thread.name().unwrap_or("<unnamed>")
        ));
        std::process::exit(PANIC_EXIT);
    }));
}

/// On a clean exit, remove the pid file and sockets, but only while the pid
/// file still names us: once a proxy has cleaned up after us, the paths may
/// already belong to our successor.
fn remove_own_files(args: &RunArgs) {
    let ours = std::fs::read_to_string(&args.pid_file).is_ok_and(|p| p.trim() == std::process::id().to_string());
    if ours {
        for path in [&args.stdin_socket, &args.stdout_socket, &args.stderr_socket, &args.pid_file] {
            let _ = std::fs::remove_file(path);
        }
    }
}

// ---------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FaultAction {
    Panic,
    Hang,
}

/// The `HUT_SERVER_FAULT` points (see `FAULT_ENV`).
struct Faults {
    points: Vec<(FaultAction, String)>,
}

impl Faults {
    fn from_env() -> Self {
        let spec = std::env::var(FAULT_ENV).unwrap_or_default();
        let mut points = Vec::new();
        for item in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            match item.split_once('@') {
                Some(("panic", point)) => points.push((FaultAction::Panic, point.to_string())),
                Some(("hang", point)) => points.push((FaultAction::Hang, point.to_string())),
                _ => log(Level::Warn, format_args!("ignoring malformed {FAULT_ENV} entry {item:?}")),
            }
        }
        Self { points }
    }

    /// Panic or hang if a fault is set for `point`.
    fn fire(&self, point: &str) {
        for (action, p) in &self.points {
            if p != point {
                continue;
            }
            match action {
                FaultAction::Panic => panic!("injected fault: panic@{point}"),
                FaultAction::Hang => {
                    log(Level::Warn, format_args!("injected fault: hang@{point}"));
                    loop {
                        std::thread::sleep(Duration::from_secs(3600));
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

struct Listeners {
    stdin: UnixListener,
    stdout: UnixListener,
    stderr: UnixListener,
}

/// One proxy's three connections.
struct Connection {
    stdin: UnixStream,
    stdout: UnixStream,
    stderr: UnixStream,
}

impl Listeners {
    fn bind(args: &RunArgs) -> std::io::Result<Self> {
        Ok(Self {
            stdin: bind_socket(&args.stdin_socket, 0)?,
            stdout: bind_socket(&args.stdout_socket, 1)?,
            stderr: bind_socket(&args.stderr_socket, 2)?,
        })
    }

    /// The next proxy's connections, or `None` once `idle` passes with none.
    fn accept(&self, idle: Duration) -> std::io::Result<Option<Connection>> {
        let deadline = Instant::now() + idle;
        loop {
            if !wait_readable(&self.stdin, deadline.saturating_duration_since(Instant::now()))? {
                return Ok(None);
            }
            let (stdin, _) = self.stdin.accept()?;
            let pair_deadline = Instant::now() + PAIR_WAIT;
            let stdout = accept_by(&self.stdout, pair_deadline)?;
            let stderr = accept_by(&self.stderr, pair_deadline)?;
            match (stdout, stderr) {
                (Some(stdout), Some(stderr)) => return Ok(Some(Connection { stdin, stdout, stderr })),
                _ => log(Level::Warn, "a client connected stdin but not stdout and stderr; dropped it"),
            }
        }
    }
}

/// Remove sockets (final or half-bound staging ones) a dead daemon left at
/// our paths. We hold the pid lock, so no live daemon owns them.
fn remove_stale_sockets(args: &RunArgs) -> std::io::Result<()> {
    for (n, path) in [&args.stdin_socket, &args.stdout_socket, &args.stderr_socket].into_iter().enumerate() {
        for p in [path.clone(), staging_path(path, n)] {
            if std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_socket()) {
                std::fs::remove_file(&p)?;
            }
        }
    }
    Ok(())
}

/// A short temporary name beside `path`; `n` keeps the three apart. Shorter
/// than any final name, so it fits wherever the final path does.
fn staging_path(path: &Path, n: usize) -> PathBuf {
    path.with_file_name(format!(".b{n}"))
}

/// Bind `path` under its staging name and rename it into place once it is
/// listening, so a proxy that sees the path can always connect to it.
fn bind_socket(path: &Path, n: usize) -> std::io::Result<UnixListener> {
    let staging = staging_path(path, n);
    let listener = UnixListener::bind(&staging)?;
    std::fs::rename(&staging, path)?;
    Ok(listener)
}

fn accept_by(listener: &UnixListener, deadline: Instant) -> std::io::Result<Option<UnixStream>> {
    if wait_readable(listener, deadline.saturating_duration_since(Instant::now()))? {
        Ok(Some(listener.accept()?.0))
    } else {
        Ok(None)
    }
}

/// Wait until `listener` has a pending connection; false on timeout.
fn wait_readable(listener: &UnixListener, timeout: Duration) -> std::io::Result<bool> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let mut fd = libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        let ms = left.as_millis().min(i32::MAX as u128) as i32;
        match unsafe { libc::poll(&mut fd, 1, ms) } {
            0 if left.is_zero() => return Ok(false),
            0 => continue,
            n if n > 0 => return Ok(true),
            _ => {
                let e = std::io::Error::last_os_error();
                if e.kind() != std::io::ErrorKind::Interrupted {
                    return Err(e);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

/// What outlives a connection: the replay buffer (our unacked sends and the
/// client's watermark) and the fault points.
struct Session {
    replay: ReplayBuffer,
    faults: Faults,
}

/// Why handling a message ended the connection.
enum Stop {
    /// The stdout socket failed; the reply stays buffered for replay.
    Write(std::io::Error),
    /// The replay buffer is full; the session is unrecoverable.
    Overflow,
}

impl From<Overflow> for Stop {
    fn from(_: Overflow) -> Self {
        Stop::Overflow
    }
}

/// A frame read from the client, or why reading stopped.
enum Incoming {
    Frame(Envelope),
    Bad(CodecError),
}

impl Session {
    /// Serve one proxy until it goes away. `Err` only for a replay overflow.
    fn serve(&mut self, conn: Connection, server_log: &ServerLog) -> Result<(), Overflow> {
        server_log.set_stream(Some(conn.stderr));
        log(Level::Info, "client connected");

        let (tx, rx) = mpsc::channel();
        let reader = conn.stdin.try_clone();
        match reader {
            Ok(stdin) => {
                std::thread::spawn(move || read_frames(stdin, tx));
            }
            Err(e) => log(Level::Error, format_args!("cloning the stdin socket failed: {e}")),
        }
        let mut stdout = conn.stdout;
        let mut result = Ok(());
        for incoming in rx {
            match incoming {
                Incoming::Frame(env) => match self.handle(env, &mut stdout) {
                    Ok(()) => {}
                    Err(Stop::Write(e)) => {
                        log(Level::Warn, format_args!("writing to the client failed: {e}"));
                        break;
                    }
                    Err(Stop::Overflow) => {
                        result = Err(Overflow);
                        break;
                    }
                },
                Incoming::Bad(e) => {
                    log(Level::Warn, format_args!("unreadable frame from the client, dropping the connection: {e:?}"));
                    break;
                }
            }
        }
        // Stops the reader thread if we ended the connection first.
        let _ = conn.stdin.shutdown(std::net::Shutdown::Both);
        log(Level::Info, "client disconnected");
        server_log.set_stream(None);
        result
    }

    fn handle(&mut self, env: Envelope, out: &mut UnixStream) -> Result<(), Stop> {
        if let Some(Payload::FlushBufferedMessages(_)) = env.payload {
            // The flush's id is a control message's, not part of the
            // sequence: the client's resends that follow have lower ids and
            // must not be dropped as duplicates. So only its ack counts;
            // id 0 never names a real message, which makes this ack-only.
            self.replay.receive(&Envelope { id: 0, ack_id: env.ack_id, ..Default::default() });
            // Resend before stamping the Ack, or the Ack would be resent too.
            for resend in self.replay.flush() {
                write_frame(out, &resend)?;
            }
            return self.reply(out, env.id, Payload::Ack(Ack {}));
        }
        if self.replay.receive(&env) == Receipt::Duplicate {
            return Ok(());
        }
        match env.payload {
            Some(Payload::Hello(hello)) => {
                log(Level::Info, format_args!("client hello: proto {} build {}", hello.proto, hello.build));
                let ours =
                    Hello { proto: PROTO_VERSION, build: env!("CARGO_PKG_VERSION").to_string(), caps: Vec::new() };
                self.reply(out, env.id, Payload::Hello(ours))
            }
            Some(Payload::Ping(_)) => self.reply(out, env.id, Payload::Ack(Ack {})),
            Some(Payload::Request(req)) => {
                self.faults.fire(&req.cmd);
                let message = format!("unknown command: {}", req.cmd);
                self.reply(out, env.id, Payload::Error(ErrorPayload { message }))
            }
            other => {
                log(Level::Warn, format_args!("ignoring unexpected message {}: {other:?}", env.id));
                Ok(())
            }
        }
    }

    /// Send a buffered reply to message `to`.
    fn reply(&mut self, out: &mut UnixStream, to: u32, payload: Payload) -> Result<(), Stop> {
        let env = self.replay.send(Envelope { responding_to: Some(to), payload: Some(payload), ..Default::default() })?;
        write_frame(out, &env)
    }
}

fn write_frame(out: &mut UnixStream, env: &Envelope) -> Result<(), Stop> {
    let frame = encode_frame(env)
        .map_err(|e| Stop::Write(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("{e:?}"))))?;
    out.write_all(&frame).and_then(|()| out.flush()).map_err(Stop::Write)
}

/// Decode frames from the stdin socket until EOF or a bad frame. Each
/// connection gets a fresh decoder, so a frame cut short by a dying proxy
/// never runs into the next connection's bytes.
fn read_frames(mut stdin: UnixStream, tx: mpsc::Sender<Incoming>) {
    let mut decoder = FrameDecoder::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match stdin.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        decoder.push(&buf[..n]);
        loop {
            let item = match decoder.next_frame() {
                Ok(Some(env)) => Incoming::Frame(env),
                Ok(None) => break,
                Err(e) => Incoming::Bad(e),
            };
            let bad = matches!(item, Incoming::Bad(_));
            if tx.send(item).is_err() || bad {
                return;
            }
        }
    }
}
