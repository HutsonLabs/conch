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
// The newest connection wins. After a sleep or a network change the old SSH
// session is usually half-open on this side (sshd may not notice for hours),
// so its proxy lives on, silent, or stalls with our writes to it blocked.
// Zed serves such a connection until it closes, leaving the client's
// reconnect waiting in the listen backlog; we deviate, as the plan's
// forgiveness rules require: while serving, the daemon keeps looking for a
// newer complete connection, between frames and while a write is blocked,
// and when one arrives it closes the current one (its proxy exits) and
// serves the newcomer from the same replay buffer. A connection whose writes
// make no progress for `STALL_LIMIT` is closed without waiting for one: its
// client has missed its heartbeats and is about to reconnect anyway.
//
// Each served command runs on its own thread (`handlers`), as Zed runs each
// request as its own task: a 60 s `git push` must not hold up the heartbeat
// or the reads behind it, so replies can go out in any order. The exception
// is a terminal's commands, which run in order on that terminal's own lane:
// keystrokes must reach the shell as they were typed (a kill excepted, see
// `handlers::lane`).
//
// What the served capabilities push (watch and git events, a language
// server's diagnostics, a shell's output) arrives here as `Event`s and goes
// out like a reply, through the same replay buffer. The services that push
// belong to the daemon, not to a connection, so they keep pushing while no
// client is attached: a reply or event that finishes then is buffered and
// reaches the next client in its resync, like any other unacked send. Only
// events are bounded while detached (`EVENT_BUDGET`): past it the oldest go,
// never a reply, and the resync's `Ack` says how many were lost. Every
// connection's end counts as detached, a takeover included, so what piled
// up behind a stalled proxy is held to the budget before the newcomer's
// resync, and the stall limit bounds how much can pile up at all. A new
// connection writes nothing until the client's first message, so the
// resync's resend comes first and the ids the client sees never skip; until
// then it counts as detached too, and its pile is held to the budget.
//
// Plain threads and blocking sockets, no async runtime: there is one client
// at a time, and keeping the binary small matters more than it would for the
// app (it is downloaded to every host).

use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, CodecError, FrameDecoder, MAX_FRAME_LEN};
use hut_proto::envelope::{Ack, ErrorPayload, Event, Payload, Response};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::replay::{Receipt, ReplayBuffer};
use hut_proto::Envelope;
use prost::Message;

use crate::handlers::{self, Services};
use crate::log::{log, Level, ServerLog};
use crate::pid_file::PidLock;
use crate::{EVENT_BUDGET, EVENT_BUDGET_ENV, FAULT_ENV, IDLE_ENV, IDLE_TIMEOUT, STALL_LIMIT, TMUX_SOCKET_ENV};

/// Unacknowledged server → client envelopes kept for replay: no limit, as in
/// Zed. A count can't tell a client that is gone from one that is merely
/// between heartbeats while the server streams (pty output, watch and lsp
/// events send far more than any fixed count between two acks), and losing
/// the session to a busy connected client is the worst outcome. What bounds
/// the buffer is time: a connected client acks within a heartbeat interval
/// of any event it receives (and after every 256 envelopes), even while the
/// stream keeps its heartbeat quiet, and a disconnected daemon exits after
/// `IDLE_TIMEOUT`.
const REPLAY_CAPACITY: usize = usize::MAX;

/// Once a proxy's stdin connection is accepted, how long its stdout and
/// stderr connections may take to follow.
const PAIR_WAIT: Duration = Duration::from_secs(5);

/// While serving, how often the daemon looks for a newer connection: between
/// frames from the client, and while a write to it is blocked.
const TAKEOVER_CHECK: Duration = Duration::from_millis(100);

/// A panic's exit status, the same as an unwinding panic out of `main`.
const PANIC_EXIT: i32 = 101;

/// While no client is attached, how often what the services pushed is
/// taken into the replay buffer (and held to the event budget).
const DETACHED_TICK: Duration = Duration::from_millis(100);

/// How long a terminal's lane waits for its next command before its thread
/// ends (the next command starts a new one).
const LANE_IDLE: Duration = Duration::from_secs(30);

/// The largest event pushed: the frame limit less room for the envelope.
/// A bigger one could never be sent, and would fail every resend.
const MAX_EVENT_LEN: usize = MAX_FRAME_LEN - 1024;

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
    let mut session = Session::new(faults, event_budget());
    let mut newer = None;
    let status = loop {
        let conn = match newer.take() {
            Some(conn) => conn,
            None => match session.await_connection(&listeners, idle) {
                Ok(Some(conn)) => conn,
                Ok(None) => {
                    log(Level::Info, format_args!("no connection for {idle:?}, exiting"));
                    break ExitCode::SUCCESS;
                }
                Err(e) => {
                    log(Level::Error, format_args!("accepting connections failed: {e}"));
                    break ExitCode::FAILURE;
                }
            },
        };
        newer = session.serve(conn, &listeners, server_log);
        // However briefly, nothing is attached now: what piled up behind the
        // last connection (a stalled one's backlog, before a takeover) is
        // held to the budget before the next resync resends it.
        session.absorb_detached();
    };
    remove_own_files(&args);
    status
}

/// `EVENT_BUDGET`, or `HUT_SERVER_EVENT_BUDGET` when set.
fn event_budget() -> usize {
    std::env::var(EVENT_BUDGET_ENV).ok().and_then(|v| v.parse().ok()).unwrap_or(EVENT_BUDGET)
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
            if let Some(conn) = self.accept_pending()? {
                return Ok(Some(conn));
            }
        }
    }

    /// A newer proxy's connections, if all three are already waiting; never
    /// blocks, so the current client is not held up by half a connection.
    fn newcomer(&self) -> Option<Connection> {
        let waiting = [&self.stdin, &self.stdout, &self.stderr]
            .into_iter()
            .all(|l| wait_readable(l, Duration::ZERO).unwrap_or(false));
        if !waiting {
            return None;
        }
        self.accept_pending().unwrap_or_else(|e| {
            log(Level::Warn, format_args!("accepting a newer connection failed: {e}"));
            None
        })
    }

    /// Accept a connection whose stdin is waiting, pairing it with the
    /// stdout and stderr connections that follow; `None` if they don't.
    fn accept_pending(&self) -> std::io::Result<Option<Connection>> {
        let (stdin, _) = self.stdin.accept()?;
        let pair_deadline = Instant::now() + PAIR_WAIT;
        let stdout = accept_by(&self.stdout, pair_deadline)?;
        let stderr = accept_by(&self.stderr, pair_deadline)?;
        match (stdout, stderr) {
            (Some(stdout), Some(stderr)) => Ok(Some(Connection { stdin, stdout, stderr })),
            _ => {
                log(Level::Warn, "a client connected stdin but not stdout and stderr; dropped it");
                Ok(None)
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

/// Bind `path` under its staging name, make it private (0700, whatever the
/// umask: `run` may be given socket paths outside a private state dir), and
/// rename it into place once it is listening, so a proxy that sees the path
/// can always connect to it, and never to a socket anyone else could.
fn bind_socket(path: &Path, n: usize) -> std::io::Result<UnixListener> {
    let staging = staging_path(path, n);
    let listener = UnixListener::bind(&staging)?;
    std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o700))?;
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
/// client's watermark), the services and what they started, the fault
/// points, and the channel that connections' frames, finished commands'
/// replies and the services' events arrive on.
struct Session {
    replay: ReplayBuffer,
    faults: Faults,
    services: Arc<Services>,
    lanes: Lanes,
    /// Bytes of events kept for replay while no client is attached.
    budget: usize,
    inputs: mpsc::Receiver<Input>,
    sender: mpsc::Sender<Input>,
    /// The current connection's number; inputs from earlier ones are stale.
    conn: u64,
    /// Whether the current connection may be written to: not until the
    /// client's first message, so a resync's resend goes out first.
    synced: bool,
    /// This daemon's session, random per process: stated in `Hello`, and a
    /// `FlushBufferedMessages` naming another is refused.
    nonce: String,
}

/// Why serving a connection stopped mid-write; either way the reply stays
/// buffered for replay.
enum Stop {
    /// The stdout socket failed.
    WriteFailed(std::io::Error),
    /// The write made no progress for `STALL_LIMIT`.
    Stalled,
    /// A newer connection arrived while the write was blocked.
    Replaced(Connection),
    /// The client resumed another daemon's session (its flush named one
    /// that isn't ours); it was told, and is dropped.
    Refused,
}

/// What the daemon waits for: a connection's frames (tagged with its
/// number) and the end of them, a command's reply, or a pushed event.
enum Input {
    Frame(u64, Envelope),
    /// An unreadable frame; the connection is dropped.
    Bad(u64, CodecError),
    /// The connection's stdin reached EOF or failed.
    Closed(u64),
    /// A finished command's reply to request `.0`.
    Reply(u32, Payload),
    /// Something a service pushed.
    Push(Event),
}

impl Session {
    fn new(faults: Faults, budget: usize) -> Self {
        let (sender, inputs) = mpsc::channel();
        let pushes = Mutex::new(sender.clone());
        let sink = move |name: &str, payload: serde_json::Value| {
            // Fails only once the daemon is exiting.
            let _ = pushes.lock().unwrap().send(Input::Push(Event::new(name, &payload)));
        };
        let socket = std::env::var(TMUX_SOCKET_ENV).ok().filter(|s| !s.is_empty());
        let services = Services::new(Arc::new(sink), socket.as_deref().unwrap_or(hut_core::pty::SOCKET));
        Self {
            replay: ReplayBuffer::new(REPLAY_CAPACITY),
            faults,
            services: Arc::new(services),
            lanes: Lanes::default(),
            budget,
            inputs,
            sender,
            conn: 0,
            synced: false,
            nonce: session_nonce(),
        }
    }

    /// Wait up to `idle` for the next connection, meanwhile taking what the
    /// services push (and commands finish) into the replay buffer, held to
    /// the event budget.
    fn await_connection(&mut self, listeners: &Listeners, idle: Duration) -> std::io::Result<Option<Connection>> {
        let deadline = Instant::now() + idle;
        loop {
            self.absorb_detached();
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            if let Some(conn) = listeners.accept(left.min(DETACHED_TICK))? {
                self.absorb_detached();
                return Ok(Some(conn));
            }
        }
    }

    /// Buffer every reply and event waiting, then drop the oldest events
    /// past the budget. Frames from connections that have gone are stale:
    /// the client resends them after its flush.
    fn absorb_detached(&mut self) {
        while let Ok(input) = self.inputs.try_recv() {
            match input {
                Input::Reply(to, payload) => drop(self.buffer(Some(to), payload)),
                Input::Push(event) => drop(self.buffer_event(event)),
                Input::Frame(..) | Input::Bad(..) | Input::Closed(_) => {}
            }
        }
        self.replay.trim_events(self.budget);
    }

    /// Buffer an envelope for the client without writing it; the replay
    /// buffer is unbounded (REPLAY_CAPACITY), so it is always taken.
    fn buffer(&mut self, responding_to: Option<u32>, payload: Payload) -> Envelope {
        self.replay
            .send(Envelope { responding_to, payload: Some(payload), ..Default::default() })
            .expect("the replay buffer is unbounded (REPLAY_CAPACITY)")
    }

    /// Buffer a pushed event, unless it could never be framed.
    fn buffer_event(&mut self, event: Event) -> Option<Envelope> {
        if event.encoded_len() > MAX_EVENT_LEN {
            log(Level::Warn, format_args!("dropped a {} event too large to send ({} bytes)", event.name, event.encoded_len()));
            return None;
        }
        Some(self.buffer(None, Payload::Event(event)))
    }

    /// Serve one proxy until it goes away or a newer one arrives; returns
    /// the newer one.
    fn serve(&mut self, conn: Connection, listeners: &Listeners, server_log: &ServerLog) -> Option<Connection> {
        server_log.set_stream(Some(conn.stderr));
        log(Level::Info, "client connected");

        self.conn += 1;
        self.synced = false;
        let (id, tx) = (self.conn, self.sender.clone());
        let reader = conn.stdin.try_clone();
        match reader {
            Ok(stdin) => {
                std::thread::spawn(move || read_frames(stdin, id, tx));
            }
            Err(e) => log(Level::Error, format_args!("cloning the stdin socket failed: {e}")),
        }
        // Bounded writes, so a blocked one can look for a newer connection.
        if let Err(e) = conn.stdout.set_write_timeout(Some(TAKEOVER_CHECK)) {
            log(Level::Warn, format_args!("setting the stdout socket's write timeout failed: {e}"));
        }
        let out = Out { stream: &conn.stdout, listeners };
        let newer = loop {
            // Checked before every frame too, so a client that never pauses
            // can't keep a newer one waiting.
            if let Some(newer) = listeners.newcomer() {
                break Some(newer);
            }
            let sent = match self.inputs.recv_timeout(TAKEOVER_CHECK) {
                Ok(Input::Frame(c, env)) if c == id => self.handle(env, &out),
                Ok(Input::Reply(to, payload)) => self.reply(&out, to, payload),
                Ok(Input::Push(event)) => self.push(&out, event),
                Ok(Input::Bad(c, e)) if c == id => {
                    log(Level::Warn, format_args!("unreadable frame from the client, dropping the connection: {e:?}"));
                    break None;
                }
                Ok(Input::Closed(c)) if c == id => break None,
                // An earlier connection's leftovers: its queued frames are
                // dropped, and the client resends them after its flush.
                Ok(Input::Frame(..) | Input::Bad(..) | Input::Closed(_)) => Ok(()),
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(()),
                Err(mpsc::RecvTimeoutError::Disconnected) => unreachable!("the session holds a sender"),
            };
            match sent {
                Ok(()) => {}
                Err(Stop::WriteFailed(e)) => {
                    log(Level::Warn, format_args!("writing to the client failed: {e}"));
                    break None;
                }
                Err(Stop::Stalled) => {
                    log(Level::Warn, format_args!("the client read nothing for {STALL_LIMIT:?}; dropped it"));
                    break None;
                }
                Err(Stop::Replaced(newer)) => break Some(newer),
                Err(Stop::Refused) => break None,
            }
        };
        // Stops the reader thread if we ended the connection first, and lets
        // a displaced proxy see EOF and exit. Frames it had queued are
        // dropped (they carry this connection's number): the client resends
        // them after its flush.
        let _ = conn.stdin.shutdown(std::net::Shutdown::Both);
        let _ = conn.stdout.shutdown(std::net::Shutdown::Both);
        if newer.is_some() {
            log(Level::Info, "a newer client connected; dropped this one");
        }
        log(Level::Info, "client disconnected");
        server_log.set_stream(None);
        newer
    }

    fn handle(&mut self, env: Envelope, out: &Out) -> Result<(), Stop> {
        if let Some(Payload::FlushBufferedMessages(flush)) = &env.payload {
            if !flush.session.is_empty() && flush.session != self.nonce {
                // Another daemon's client (ours was killed and replaced, by
                // another app's fresh connect or a restart): its ack and
                // ids mean nothing here. Say whose session this is, outside
                // the sequence (id 0, unbuffered), apply nothing, and drop
                // the connection before its resends are read.
                log(Level::Warn, "a client resumed another daemon's session; refused it");
                let refusal = Envelope {
                    id: 0,
                    responding_to: Some(env.id),
                    payload: Some(Payload::Ack(Ack { lost_events: 0, session: self.nonce.clone() })),
                    ..Default::default()
                };
                out.write_frame(&refusal)?;
                return Err(Stop::Refused);
            }
            // The flush's id is a control message's, not part of the
            // sequence: the client's resends that follow have lower ids and
            // must not be dropped as duplicates. So only its ack counts;
            // id 0 never names a real message, which makes this ack-only.
            self.replay.receive(&Envelope { id: 0, ack_id: env.ack_id, ..Default::default() });
            // Resend before stamping the Ack, or the Ack would be resent too.
            self.synced = true;
            for resend in self.replay.flush() {
                out.write_frame(&resend)?;
            }
            let lost_events = self.replay.take_lost_events();
            if lost_events > 0 {
                log(Level::Info, format_args!("{lost_events} events were dropped while no client was attached"));
            }
            return self.reply(out, env.id, Payload::Ack(Ack { lost_events, ..Default::default() }));
        }
        let receipt = self.replay.receive(&env);
        if !self.synced {
            // A client that opens with anything but a flush has no resync to
            // wait for: what is buffered goes out first, then the answer.
            self.synced = true;
            for pending in self.replay.flush() {
                out.write_frame(&pending)?;
            }
        }
        if receipt == Receipt::Duplicate {
            return Ok(());
        }
        match env.payload {
            Some(Payload::Hello(hello)) => {
                log(Level::Info, format_args!("client hello: proto {} build {}", hello.proto, hello.build));
                let ours = Hello {
                    proto: PROTO_VERSION,
                    build: env!("CARGO_PKG_VERSION").to_string(),
                    caps: handlers::served_caps(),
                    session: self.nonce.clone(),
                };
                self.reply(out, env.id, Payload::Hello(ours))
            }
            Some(Payload::Ping(_)) => self.reply(out, env.id, Payload::Ack(Ack::default())),
            Some(Payload::Request(req)) => {
                self.faults.fire(&req.cmd);
                if let Err(e) = handlers::check(&req.cmd) {
                    return self.reply(out, env.id, Payload::Error(ErrorPayload::from_remote(&e)));
                }
                let (to, tx, services) = (env.id, self.sender.clone(), self.services.clone());
                let lane = handlers::lane(&req.cmd, &req.args);
                let job = move || {
                    let payload = match handlers::run(&services, &req.cmd, &req.args) {
                        Ok(result) => Payload::Response(Response { result }),
                        Err(e) => Payload::Error(ErrorPayload::from_remote(&e)),
                    };
                    // Fails only once the daemon is exiting.
                    let _ = tx.send(Input::Reply(to, payload));
                };
                match lane {
                    Some(key) => self.lanes.run(key, Box::new(job)),
                    None => drop(std::thread::spawn(job)),
                }
                Ok(())
            }
            other => {
                log(Level::Warn, format_args!("ignoring unexpected message {}: {other:?}", env.id));
                Ok(())
            }
        }
    }

    /// Send a buffered reply to message `to`.
    fn reply(&mut self, out: &Out, to: u32, payload: Payload) -> Result<(), Stop> {
        let env = self.buffer(Some(to), payload);
        self.write(out, &env)
    }

    /// Send a buffered event. Until the connection is synced nothing can
    /// be written, so, as when nothing is attached, what piles up is held
    /// to the event budget: a client that attaches and then says nothing
    /// (a laptop asleep mid-reconnect) must not grow the buffer unbounded.
    fn push(&mut self, out: &Out, event: Event) -> Result<(), Stop> {
        match self.buffer_event(event) {
            Some(env) if self.synced => out.write_frame(&env),
            Some(_) => {
                self.replay.trim_events(self.budget);
                Ok(())
            }
            None => Ok(()),
        }
    }

    /// Write a buffered envelope, once the connection is synced; until then
    /// it waits in the buffer for the resync.
    fn write(&self, out: &Out, env: &Envelope) -> Result<(), Stop> {
        if self.synced {
            out.write_frame(env)
        } else {
            Ok(())
        }
    }
}

/// A job for a lane.
type Job = Box<dyn FnOnce() + Send>;

/// Per-key serial queues: a lane's jobs run one at a time, in the order
/// they were queued, on the lane's own thread, so a slow terminal holds up
/// only its own commands. A lane with nothing to do for `LANE_IDLE` ends;
/// the next job for its key starts a new one.
#[derive(Default)]
struct Lanes {
    queues: Arc<Mutex<HashMap<String, mpsc::Sender<Job>>>>,
}

impl Lanes {
    fn run(&self, key: String, job: Job) {
        let mut queues = self.queues.lock().unwrap();
        let job = match queues.get(&key) {
            Some(tx) => match tx.send(job) {
                Ok(()) => return,
                Err(mpsc::SendError(job)) => job,
            },
            None => job,
        };
        let (tx, rx) = mpsc::channel();
        let _ = tx.send(job);
        queues.insert(key.clone(), tx);
        let queues = self.queues.clone();
        std::thread::spawn(move || loop {
            match rx.recv_timeout(LANE_IDLE) {
                Ok(job) => job(),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Queuing takes the lock, so nothing can arrive between
                    // this last look and the lane's removal.
                    let mut queues = queues.lock().unwrap();
                    match rx.try_recv() {
                        Ok(job) => {
                            drop(queues);
                            job();
                        }
                        Err(_) => {
                            queues.remove(&key);
                            return;
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        });
    }
}

/// The current connection's stdout socket (with its `TAKEOVER_CHECK` write
/// timeout), and where to look for a newer connection while a write to it
/// is blocked.
struct Out<'a> {
    stream: &'a UnixStream,
    listeners: &'a Listeners,
}

impl Out<'_> {
    /// Write one whole frame. A write that times out is resumed where it
    /// stopped, so a slow client still gets an intact stream; it only ends
    /// if the socket fails, a newer connection is waiting, or nothing has
    /// gone out for `STALL_LIMIT`.
    fn write_frame(&self, env: &Envelope) -> Result<(), Stop> {
        let frame = encode_frame(env).map_err(|e| {
            Stop::WriteFailed(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("{e:?}")))
        })?;
        let mut rest = &frame[..];
        let mut stream = self.stream;
        let mut progress = Instant::now();
        while !rest.is_empty() {
            match stream.write(rest) {
                Ok(0) => return Err(Stop::WriteFailed(std::io::ErrorKind::WriteZero.into())),
                Ok(n) => {
                    rest = &rest[n..];
                    progress = Instant::now();
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                    if let Some(newer) = self.listeners.newcomer() {
                        return Err(Stop::Replaced(newer));
                    }
                    if progress.elapsed() >= STALL_LIMIT {
                        return Err(Stop::Stalled);
                    }
                }
                Err(e) => return Err(Stop::WriteFailed(e)),
            }
        }
        Ok(())
    }
}

/// Decode frames from connection `conn`'s stdin socket until EOF or a bad
/// frame, then say it closed. Each connection gets a fresh decoder, so a
/// frame cut short by a dying proxy never runs into the next connection's
/// bytes.
fn read_frames(mut stdin: UnixStream, conn: u64, tx: mpsc::Sender<Input>) {
    let mut decoder = FrameDecoder::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match stdin.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        decoder.push(&buf[..n]);
        loop {
            let item = match decoder.next_frame() {
                Ok(Some(env)) => Input::Frame(conn, env),
                Ok(None) => break,
                Err(e) => Input::Bad(conn, e),
            };
            let bad = matches!(item, Input::Bad(..));
            if tx.send(item).is_err() || bad {
                return;
            }
        }
    }
    let _ = tx.send(Input::Closed(conn));
}

/// A new daemon session's nonce: 16 random bytes as hex (the pid and the
/// clock if `/dev/urandom` can't be read, which still differs between
/// daemons).
fn session_nonce() -> String {
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).is_ok();
    if !random {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        return format!("{:08x}{:024x}", std::process::id(), now.as_nanos());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
