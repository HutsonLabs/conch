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
// client has missed its heartbeats and is about to reconnect anyway. Nor
// is one that has sent nothing for `SILENCE_LIMIT` (three heartbeat
// intervals; a live client pings sooner): with nothing to push, a dead
// half-open connection would otherwise be served forever, and the idle
// timer, which only runs with nobody attached, would never start.
//
// A "connection" is three socket connections that carry the same opener
// token (`opener`), never the oldest one waiting on each socket: an orphan (a
// proxy that died between its connects) would otherwise be handed to every
// later proxy in turn. "Newer" means the client's later attempt: the
// proxy's `--generation`, which the client raises with every proxy it
// starts, and between equal generations the proxy that started connecting
// later. A proxy of a lower generation than the last one accepted is
// refused outright, attached client or not: it is an attempt the client
// abandoned, whose proxy started late on the host (#15). Arrival order alone
// can't tell, since such a proxy can start connecting after the client's
// live one. Each accepted proxy's client id and generation are also written
// beside the pid file (`attempt`), where a fresh proxy, which kills the
// daemon instead of connecting to it, checks it is not such a stray too.
//
// Each served command runs on its own thread (`handlers`), as Zed runs each
// request as its own task: a 60 s `git push` must not hold up the heartbeat
// or the reads behind it, so replies can go out in any order.
//
// What the served capabilities push (watch and git events, a language
// server's diagnostics, a holder pane's output) arrives here as `Event`s and goes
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

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, CodecError, FrameDecoder, MAX_FRAME_LEN};
use hut_proto::envelope::{Ack, ErrorPayload, Event, Payload, Response};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::replay::{Receipt, ReplayBuffer};
use hut_proto::{Envelope, Kind, Remedy, RemoteError, Stage};
use prost::Message;

use crate::handlers::{self, Services};
use crate::log::{log, Level, ServerLog};
use crate::attempt::{self, ClientId};
use crate::opener::{self, Token};
use crate::pid_file::PidLock;
use crate::{
    EVENT_BUDGET, EVENT_BUDGET_ENV, FAULT_ENV, IDLE_ENV, IDLE_TIMEOUT, SILENCE_ENV, SILENCE_LIMIT, STALL_LIMIT,
};

/// Unacknowledged server → client envelopes kept for replay: no limit, as in
/// Zed. A count can't tell a client that is gone from one that is merely
/// between heartbeats while the server streams (watch and lsp events
/// send far more than any fixed count between two acks), and losing
/// the session to a busy connected client is the worst outcome. What bounds
/// the buffer is time: a connected client acks within a heartbeat interval
/// of any event it receives (and after every 256 envelopes), even while the
/// stream keeps its heartbeat quiet, and a disconnected daemon exits after
/// `IDLE_TIMEOUT`.
const REPLAY_CAPACITY: usize = usize::MAX;

/// Once the first of a proxy's connections is accepted, how long the other
/// two may take to follow (and each its opener); past it what
/// arrived is dropped.
const PAIR_WAIT: Duration = Duration::from_secs(5);

/// After an accept fails for want of resources (descriptors, buffers), how
/// long before the daemon tries again. The connection stays in the listen
/// backlog meanwhile, and a busy loop would only burn the CPU the shortage
/// leaves.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// While serving, how often the daemon looks for a newer connection: between
/// frames from the client, and while a write to it is blocked.
const TAKEOVER_CHECK: Duration = Duration::from_millis(100);

/// A panic's exit status, the same as an unwinding panic out of `main`.
const PANIC_EXIT: i32 = 101;

/// While no client is attached, how often what the services pushed is
/// taken into the replay buffer (and held to the event budget).
const DETACHED_TICK: Duration = Duration::from_millis(100);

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
    // Before anything that may fail for want of descriptors.
    raise_fd_limit();
    let faults = Faults::from_env();
    // Held for the daemon's life; dropping it releases the lock.
    let _pid_lock = match PidLock::acquire(&args.pid_file) {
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
    // Our pid is already in the pid file, so a fresh connect can kill us
    // even if this stalls. A proxy that sees our pid before we have bound
    // may find a dead predecessor's sockets and be refused; a fresh connect
    // removes those before starting us, and a `--reconnect` retries.
    faults.fire("locked");
    if let Err(e) = remove_stale_sockets(&args) {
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
    link_osc_tap();

    faults.report_malformed();
    faults.fire("startup");

    let listeners = match Listeners::bind(&args) {
        Ok(l) => l,
        Err(e) => {
            log(Level::Error, format_args!("failed to bind sockets: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let idle = idle_timeout();
    let mut session = Session::new(faults, event_budget(), silence_limit());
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

/// Point ~/.term-hut/bin/hut-tap at this binary, the OSC tap a pane's
/// tmux window on this host runs (hut_core::osc_tap): the SSH attach
/// (shells.rs remote_attach_cmd) has no other way to find a hut-server, whose
/// name carries its version and whose directory is a setting. Best effort:
/// without it a pane rings its bell and nothing more.
fn link_osc_tap() {
    let (Some(home), Ok(exe)) = (std::env::home_dir(), std::env::current_exe()) else { return };
    if let Err(e) = hut_core::osc_tap::link(&home, &exe) {
        log(Level::Warn, format_args!("linking the OSC tap: {e}"));
    }
}

/// `EVENT_BUDGET`, or `HUT_SERVER_EVENT_BUDGET` when set.
fn event_budget() -> usize {
    std::env::var(EVENT_BUDGET_ENV).ok().and_then(|v| v.parse().ok()).unwrap_or(EVENT_BUDGET)
}

/// `SILENCE_LIMIT`, or `HUT_SERVER_SILENCE_MS` when set.
fn silence_limit() -> Duration {
    std::env::var(SILENCE_ENV).ok().and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(SILENCE_LIMIT)
}

/// `IDLE_TIMEOUT`, or `HUT_SERVER_IDLE_MS` when set.
fn idle_timeout() -> Duration {
    std::env::var(IDLE_ENV).ok().and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(IDLE_TIMEOUT)
}

thread_local! {
    /// Set while this thread runs a request handler under `catch_unwind`
    /// (`run_contained`): a panic there fails that request, not the daemon.
    static CONTAINED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Log a panic (with Zed's thread/location/backtrace text) to the file and
/// down the stderr socket, then exit: a panic outside a request handler (on
/// the main loop, a reader, a service's own thread) is a crash, which is
/// what the client's crash-loop breaker counts.
///
/// A request handler's panic is contained instead (`run_contained`): it is
/// logged, the request gets an `Error` reply, and the daemon, its language
/// servers and its watches carry on. Exiting would have cost all of them,
/// and the client would replay the same request into the fresh daemon and
/// crash it again until the breaker gave up. Its record deliberately doesn't
/// start like a crash's (`thread '…' panicked at`), which the client reads
/// as "the daemon is dying" and would count as a crash at the next exit.
fn install_panic_hook(server_log: &'static ServerLog) {
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("<unnamed>");
        let message = info.payload_as_str().unwrap_or("Box<dyn Any>");
        let location = info.location().map_or_else(|| "<unknown>".to_owned(), |l| l.to_string());
        let backtrace = std::backtrace::Backtrace::force_capture();
        if CONTAINED.with(std::cell::Cell::get) {
            server_log.log_from_panic(format_args!(
                "a request handler panicked (the request fails, the server carries on), thread '{name}' at {location}:\n{message}\n{backtrace}"
            ));
            return;
        }
        server_log.log_from_panic(format_args!("thread '{name}' panicked at {location}:\n{message}\n{backtrace}"));
        std::process::exit(PANIC_EXIT);
    }));
}

/// The most of an error's detail a reply carries.
const MAX_ERROR_DETAIL: usize = 8 * 1024;

/// An `Error` reply for `error`, its detail cut to `MAX_ERROR_DETAIL`.
/// Results are capped below the frame limit (`handlers::run`), but an
/// error's detail can echo its input (a request's args, a `$bin` entry's
/// base64), and it goes out twice (the message and the structured error).
/// One past the frame limit could never be encoded: the write fails, the
/// connection drops, and since the reply stays buffered every resync fails
/// on it again, forever. Nobody reads more than a few KB of detail anyway.
fn error_payload(error: &RemoteError) -> ErrorPayload {
    if error.detail.len() <= MAX_ERROR_DETAIL {
        return ErrorPayload::from_remote(error);
    }
    let mut cut = MAX_ERROR_DETAIL;
    while !error.detail.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut capped = error.clone();
    capped.detail = format!("{}… ({} more bytes)", &error.detail[..cut], error.detail.len() - cut);
    ErrorPayload::from_remote(&capped)
}

/// Run request `cmd`'s handler, turning a panic in it into an `Error`
/// reply (see `install_panic_hook`).
fn run_contained(cmd: &str, handler: impl FnOnce() -> Payload) -> Payload {
    CONTAINED.with(|c| c.set(true));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(handler));
    CONTAINED.with(|c| c.set(false));
    result.unwrap_or_else(|panic| {
        let message = panic
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "Box<dyn Any>".into());
        let error = RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics)
            .with_detail(format!("{cmd}: the server hit a bug running this command: {message}"));
        Payload::Error(error_payload(&error))
    })
}

/// Raise the soft limit on open files to the hard one. macOS hosts start
/// at 256, and every proxy waiting to pair, every watch and language server
/// takes descriptors; running out costs a reconnect at best. macOS refuses
/// a soft limit past `kern.maxfilesperproc` even when the hard one is
/// unlimited, so smaller steps are tried after it.
fn raise_fd_limit() {
    let mut rl = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl) } != 0 {
        return;
    }
    for target in [rl.rlim_max, 1 << 20, 1 << 16, 10240] {
        if target <= rl.rlim_cur || target > rl.rlim_max {
            continue;
        }
        let raised = libc::rlimit { rlim_cur: target, rlim_max: rl.rlim_max };
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } == 0 {
            return;
        }
    }
}

/// On a clean exit, remove the pid file and sockets, but only while the pid
/// file still names us: once a proxy has cleaned up after us, the paths may
/// already belong to our successor.
fn remove_own_files(args: &RunArgs) {
    let ours = std::fs::read_to_string(&args.pid_file).is_ok_and(|p| p.trim() == std::process::id().to_string());
    if ours {
        let record = attempt::file_for(&args.pid_file);
        for path in [&args.stdin_socket, &args.stdout_socket, &args.stderr_socket, &record, &args.pid_file] {
            let _ = std::fs::remove_file(path);
        }
    }
}

// ---------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FaultAction {
    /// `panic@<point>`: on the main loop, so the daemon crashes.
    Panic,
    /// `hang@<point>`: on the main loop, so the daemon wedges.
    Hang,
    /// `handler-panic@<cmd>`: inside the command's handler, where the panic
    /// is contained.
    HandlerPanic,
}

/// The `HUT_SERVER_FAULT` points (see `FAULT_ENV`).
struct Faults {
    points: Vec<(FaultAction, String)>,
    /// Entries that didn't parse, logged once the log is up.
    malformed: Vec<String>,
}

impl Faults {
    fn from_env() -> Self {
        let spec = std::env::var(FAULT_ENV).unwrap_or_default();
        let (mut points, mut malformed) = (Vec::new(), Vec::new());
        for item in spec.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            match item.split_once('@') {
                Some(("panic", point)) => points.push((FaultAction::Panic, point.to_string())),
                Some(("hang", point)) => points.push((FaultAction::Hang, point.to_string())),
                Some(("handler-panic", point)) => points.push((FaultAction::HandlerPanic, point.to_string())),
                _ => malformed.push(item.to_string()),
            }
        }
        Self { points, malformed }
    }

    fn report_malformed(&self) {
        for item in &self.malformed {
            log(Level::Warn, format_args!("ignoring malformed {FAULT_ENV} entry {item:?}"));
        }
    }

    /// Panic or hang if a fault is set for `point`, on the calling thread
    /// (the main loop's).
    fn fire(&self, point: &str) {
        for (action, p) in &self.points {
            if p != point {
                continue;
            }
            match action {
                FaultAction::Panic => panic!("injected fault: panic@{point}"),
                FaultAction::HandlerPanic => {}
                FaultAction::Hang => {
                    log(Level::Warn, format_args!("injected fault: hang@{point}"));
                    loop {
                        std::thread::sleep(Duration::from_secs(3600));
                    }
                }
            }
        }
    }

    /// Panic if a `handler-panic` fault is set for `cmd`; called from the
    /// command's handler thread.
    fn fire_in_handler(&self, cmd: &str) {
        if self.points.iter().any(|(action, p)| *action == FaultAction::HandlerPanic && p == cmd) {
            panic!("injected fault: handler-panic@{cmd}");
        }
    }
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

/// The three sockets' names, in the order of `Listeners::sockets` and of
/// `Partial::streams`.
const STREAMS: [&str; 3] = ["stdin", "stdout", "stderr"];

/// The bound sockets, and the connections accepted on them that are not
/// yet a whole proxy (see `opener`). Only the main loop thread uses them; the
/// matching state sits in a `RefCell` because a blocked write looks for a
/// newer connection through the same shared reference as the loop.
struct Listeners {
    sockets: [UnixListener; 3],
    /// Where the attempt each accepted proxy belongs to is recorded
    /// (`attempt`).
    record: PathBuf,
    matching: RefCell<Matching>,
}

/// One proxy's three connections.
struct Connection {
    stdin: UnixStream,
    stdout: UnixStream,
    stderr: UnixStream,
    /// Which of two proxies is newer.
    rank: Rank,
    /// Its client's id, from the opener.
    client: ClientId,
}

/// How new a proxy is: its client's attempt generation first, then when the
/// first of its connections was accepted. A higher rank takes over.
type Rank = (u64, Instant);

/// Connections accepted but not yet served. Everything here is
/// non-blocking, so looking for a newcomer never holds up the attached
/// client.
#[derive(Default)]
struct Matching {
    /// Accepted, their opener still arriving.
    greeting: Vec<Greeting>,
    /// Opener read, waiting for the rest of their proxy's connections.
    partial: HashMap<Token, Partial>,
    /// The highest generation accepted so far: a proxy below it is an
    /// attempt the client already moved on from, and is refused.
    accepted: Option<u64>,
    /// Until when accepting is paused after a transient failure.
    backoff_until: Option<Instant>,
    /// Whether the last accept failed transiently: the failure is logged
    /// once, not every `ACCEPT_BACKOFF`, and the recovery once.
    accept_failing: bool,
}

/// An accepted connection whose opener isn't complete yet.
struct Greeting {
    stream: UnixStream,
    /// Which socket it came in on (an index into `STREAMS`).
    which: usize,
    read: [u8; opener::LEN],
    len: usize,
    since: Instant,
}

/// Some of one proxy's connections, by socket.
struct Partial {
    streams: [Option<UnixStream>; 3],
    /// Its client's attempt generation, from the opener.
    generation: u64,
    /// Its client's id, from the opener.
    client: ClientId,
    /// When its first connection was accepted; the rest must follow within
    /// `PAIR_WAIT` of it.
    since: Instant,
}

impl Partial {
    fn complete(&self) -> bool {
        self.streams.iter().all(Option::is_some)
    }

    /// "stdin but not stdout and stderr", for the log.
    fn describe(&self) -> String {
        let names = |present: bool| {
            STREAMS
                .iter()
                .zip(&self.streams)
                .filter(|(_, s)| s.is_some() == present)
                .map(|(n, _)| *n)
                .collect::<Vec<_>>()
                .join(" and ")
        };
        format!("{} but not {}", names(true), names(false))
    }
}

impl Listeners {
    fn bind(args: &RunArgs) -> std::io::Result<Self> {
        let sockets = [
            bind_socket(&args.stdin_socket, 0)?,
            bind_socket(&args.stdout_socket, 1)?,
            bind_socket(&args.stderr_socket, 2)?,
        ];
        for l in &sockets {
            l.set_nonblocking(true)?;
        }
        Ok(Self { sockets, record: attempt::file_for(&args.pid_file), matching: RefCell::default() })
    }

    /// The next proxy's connections, or `None` once `idle` passes with none.
    fn accept(&self, idle: Duration) -> std::io::Result<Option<Connection>> {
        let deadline = Instant::now() + idle;
        loop {
            if let Some(conn) = self.gather(None)? {
                return Ok(Some(conn));
            }
            let now = Instant::now();
            let left = deadline.saturating_duration_since(now);
            if left.is_zero() {
                return Ok(None);
            }
            // Wake for a new connection, an opener's bytes, or the first
            // connection whose pair wait runs out.
            let next = self.matching.borrow().next_deadline();
            self.wait(next.map_or(left, |d| d.saturating_duration_since(now).min(left)))?;
        }
    }

    /// The connections of a proxy newer than the one served (of rank
    /// `current`), if all three have arrived; never blocks, so the current
    /// client is not held up by half a connection.
    fn newcomer(&self, current: Rank) -> Option<Connection> {
        self.gather(Some(current)).unwrap_or_else(|e| {
            log(Level::Warn, format_args!("accepting a newer connection failed: {e}"));
            None
        })
    }

    /// Accept everything waiting, read what openers have arrived, drop
    /// what has waited too long, and return the newest proxy whose three
    /// connections are all here, if it is newer than `than`. An accept that
    /// fails leaves everything already accepted where it is: a proxy's stdin
    /// is never dropped because accepting its stdout failed.
    ///
    /// A transient failure (out of descriptors or buffers, a connection
    /// aborted before it was accepted) pauses accepting for
    /// `ACCEPT_BACKOFF` instead of failing: it costs a waiting proxy a
    /// moment, where exiting would cost the session. Only an error that
    /// says the listener itself is broken is returned.
    fn gather(&self, than: Option<Rank>) -> std::io::Result<Option<Connection>> {
        let mut matching = self.matching.borrow_mut();
        if matching.backoff_until.is_some_and(|until| Instant::now() < until) {
            matching.read_openers();
            matching.expire(Instant::now());
            return Ok(self.recorded(matching.take_newest(than)));
        }
        matching.backoff_until = None;
        'sockets: for (which, listener) in self.sockets.iter().enumerate() {
            loop {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if std::mem::take(&mut matching.accept_failing) {
                            log(Level::Info, "accepting connections works again");
                        }
                        matching.greet(stream, which)
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) if transient_accept_error(&e) => {
                        if !std::mem::replace(&mut matching.accept_failing, true) {
                            log(Level::Warn, format_args!("accepting a connection failed: {e}; retrying"));
                        }
                        matching.backoff_until = Some(Instant::now() + ACCEPT_BACKOFF);
                        break 'sockets;
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        matching.read_openers();
        matching.expire(Instant::now());
        Ok(self.recorded(matching.take_newest(than)))
    }

    /// Record the attempt a just-accepted proxy belongs to, for a late fresh
    /// proxy of an older one to find (`attempt`). It only ever names the
    /// highest generation accepted: nothing lower is.
    fn recorded(&self, conn: Option<Connection>) -> Option<Connection> {
        if let Some(conn) = &conn {
            if let Err(e) = attempt::write(&self.record, conn.client, conn.rank.0) {
                log(Level::Warn, format_args!("recording the accepted attempt in {} failed: {e}", self.record.display()));
            }
        }
        conn
    }

    /// Sleep until a socket has a connection waiting, a greeting has bytes,
    /// or `timeout` passes. While accepting is paused the sockets aren't
    /// watched (what fails to be accepted keeps them readable), and the
    /// sleep ends with the pause.
    fn wait(&self, mut timeout: Duration) -> std::io::Result<()> {
        let matching = self.matching.borrow();
        let paused = matching.backoff_until.map(|until| until.saturating_duration_since(Instant::now()));
        if let Some(left) = paused {
            timeout = timeout.min(left);
        }
        let listening = if paused.is_some() { &self.sockets[..0] } else { &self.sockets[..] };
        let mut fds: Vec<libc::pollfd> = listening
            .iter()
            .map(|l| l.as_raw_fd())
            .chain(matching.greeting.iter().map(|g| g.stream.as_raw_fd()))
            .map(|fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 })
            .collect();
        drop(matching);
        // Rounded up: a sub-millisecond wait must not become a busy loop.
        let ms = timeout.as_micros().div_ceil(1000).min(i32::MAX as u128) as i32;
        if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ms) } < 0 {
            let e = std::io::Error::last_os_error();
            match e.raw_os_error() {
                Some(libc::EINTR) => {}
                // Short of memory, like a transient accept failure.
                Some(libc::EAGAIN | libc::ENOMEM) => std::thread::sleep(timeout.min(ACCEPT_BACKOFF)),
                _ => return Err(e),
            }
        }
        Ok(())
    }
}

/// An accept failure that passes: a shortage of descriptors or memory, or
/// a connection that was gone before it could be accepted.
fn transient_accept_error(e: &std::io::Error) -> bool {
    matches!(
        e.raw_os_error(),
        Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM | libc::ECONNABORTED | libc::EPROTO)
    )
}

impl Matching {
    /// Take a just-accepted connection in, to wait for its opener.
    fn greet(&mut self, stream: UnixStream, which: usize) {
        if let Err(e) = stream.set_nonblocking(true) {
            log(Level::Warn, format_args!("a {} connection can't be made non-blocking; dropped it: {e}", STREAMS[which]));
            return;
        }
        self.greeting.push(Greeting { stream, which, read: [0; opener::LEN], len: 0, since: Instant::now() });
    }

    /// Read what has arrived of each opener (never past it: the frames
    /// behind it are the session's), and file each complete one under its
    /// token.
    fn read_openers(&mut self) {
        let mut i = 0;
        while i < self.greeting.len() {
            let g = &mut self.greeting[i];
            let done = loop {
                match (&g.stream).read(&mut g.read[g.len..]) {
                    // Closed before saying whose it is: nothing to pair.
                    Ok(0) => break Some(false),
                    Ok(n) => {
                        g.len += n;
                        if g.len == opener::LEN {
                            break Some(true);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break None,
                    Err(_) => break Some(false),
                }
            };
            match done {
                None => i += 1,
                Some(whole) => {
                    let g = self.greeting.swap_remove(i);
                    if whole {
                        self.file(g);
                    }
                }
            }
        }
    }

    /// File a greeting with a whole opener under its proxy's token.
    fn file(&mut self, g: Greeting) {
        let which = STREAMS[g.which];
        let Some((token, opener::Attempt { generation, client })) = opener::parse(&g.read) else {
            log(
                Level::Warn,
                format_args!("a {which} connection didn't start with an opener (another build's proxy?); dropped it"),
            );
            return;
        };
        let partial =
            self.partial.entry(token).or_insert_with(|| Partial { streams: Default::default(), generation, client, since: g.since });
        if (partial.generation, partial.client) != (generation, client) {
            log(Level::Warn, format_args!("a {which} connection whose attempt differs from its token's; dropped it"));
            return;
        }
        // Openers can complete out of accept order.
        partial.since = partial.since.min(g.since);
        if partial.streams[g.which].is_some() {
            log(Level::Warn, format_args!("a second {which} connection with the same token; dropped it"));
            return;
        }
        partial.streams[g.which] = Some(g.stream);
    }

    /// Drop what has waited `PAIR_WAIT` without becoming a whole proxy: a
    /// greeting that never finished its opener, a proxy missing some of
    /// its connections. Dropping closes them, so an orphan can never be
    /// handed to a later proxy.
    fn expire(&mut self, now: Instant) {
        self.greeting.retain(|g| {
            let keep = now < g.since + PAIR_WAIT;
            if !keep {
                log(
                    Level::Warn,
                    format_args!("a client connected {} but sent no opener; dropped it", STREAMS[g.which]),
                );
            }
            keep
        });
        self.partial.retain(|_, p| {
            let keep = p.complete() || now < p.since + PAIR_WAIT;
            if !keep {
                log(Level::Warn, format_args!("a client connected {}; dropped it", p.describe()));
            }
            keep
        });
    }

    /// The newest proxy whose three connections are all here, if it is
    /// newer than `than` (the one being served). "Newest" is the highest
    /// rank: the client's latest attempt by its generation, and between
    /// equal generations the proxy that started connecting last, however
    /// slowly an earlier one's connects trickle in. Every other whole proxy
    /// is refused: the newest wins anyway, so serving an older one first
    /// would only delay it, and one older than the client being served, or
    /// of a generation below one already accepted (served or gone by now),
    /// is an attempt the client has moved on from (#15).
    fn take_newest(&mut self, than: Option<Rank>) -> Option<Connection> {
        let complete: Vec<(Token, Rank)> =
            self.partial.iter().filter(|(_, p)| p.complete()).map(|(t, p)| (*t, (p.generation, p.since))).collect();
        let floor = self.accepted;
        let newest = complete
            .iter()
            .filter(|(_, rank)| floor.is_none_or(|floor| rank.0 >= floor))
            .filter(|(_, rank)| than.is_none_or(|than| *rank > than))
            .max_by_key(|(_, rank)| *rank)
            .map(|(t, _)| *t);
        for (token, (generation, _)) in complete {
            if Some(token) != newest {
                if let Some(partial) = self.partial.remove(&token) {
                    refuse(&partial);
                }
                log(Level::Info, format_args!("a client's older attempt (generation {generation}) connected; refused it"));
            }
        }
        let partial = self.partial.remove(&newest?)?;
        self.accepted = Some(self.accepted.map_or(partial.generation, |g| g.max(partial.generation)));
        let [stdin, stdout, stderr] = partial.streams.map(|s| s.expect("complete"));
        // Served with blocking reads and timed writes.
        for s in [&stdin, &stdout, &stderr] {
            if let Err(e) = s.set_nonblocking(false) {
                log(Level::Warn, format_args!("a client's connection can't be made blocking; dropped it: {e}"));
                return None;
            }
        }
        Some(Connection { stdin, stdout, stderr, rank: (partial.generation, partial.since), client: partial.client })
    }

    /// When the first waiting connection's pair wait runs out.
    fn next_deadline(&self) -> Option<Instant> {
        let greetings = self.greeting.iter().map(|g| g.since);
        let partials = self.partial.values().filter(|p| !p.complete()).map(|p| p.since);
        greetings.chain(partials).min().map(|since| since + PAIR_WAIT)
    }
}

/// Tell a whole proxy the daemon serves a newer attempt than it
/// (`opener::SUPERSEDED` on its stdin connection, where we otherwise never
/// write), before it is closed: the proxy exits `ProxyExit::Superseded`.
/// One byte, non-blocking, into a connection never written to before, so
/// it can't hold up the attached client.
fn refuse(partial: &Partial) {
    if let Some(mut stdin) = partial.streams[0].as_ref() {
        let _ = stdin.write(&[opener::SUPERSEDED]);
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

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

/// What outlives a connection: the replay buffer (our unacked sends and the
/// client's watermark), the services and what they started, the fault
/// points, and the channel that connections' frames, finished commands'
/// replies and the services' events arrive on.
struct Session {
    /// A client is being served (`serve`): what the notch's broker asks
    /// before it holds a hook (hut_core::notch).
    attached: Arc<AtomicBool>,
    replay: ReplayBuffer,
    faults: Arc<Faults>,
    services: Arc<Services>,
    /// Bytes of events kept for replay while no client is attached.
    budget: usize,
    /// How long the attached client may send nothing before it is dropped.
    silence: Duration,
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

/// Sets the flag for as long as it lives.
struct Attached(Arc<AtomicBool>);

impl Attached {
    fn on(flag: &Arc<AtomicBool>) -> Attached {
        flag.store(true, Ordering::SeqCst);
        Attached(flag.clone())
    }
}

impl Drop for Attached {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl Session {
    fn new(faults: Faults, budget: usize, silence: Duration) -> Self {
        let (sender, inputs) = mpsc::channel();
        let pushes = Mutex::new(sender.clone());
        let sink = move |name: &str, payload: serde_json::Value| {
            // Fails only once the daemon is exiting. Poison-tolerant like
            // hut-core's locks (#13): every service pushes through here, and
            // a panic one of them caught mid-push must not cost the rest
            // their events.
            let event = Event::new(name, &payload);
            let _ = pushes.lock().unwrap_or_else(|p| p.into_inner()).send(Input::Push(event));
        };
        let attached = Arc::new(AtomicBool::new(false));
        let services = Services::new(Arc::new(sink), attached.clone());
        Self {
            attached,
            replay: ReplayBuffer::new(REPLAY_CAPACITY),
            faults: Arc::new(faults),
            services: Arc::new(services),
            budget,
            silence,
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
        // Attached until this returns, whichever way it does.
        let _attached = Attached::on(&self.attached);

        self.conn += 1;
        self.synced = false;
        let (id, tx) = (self.conn, self.sender.clone());
        // When the reader last got a byte from the client.
        let heard = Arc::new(Mutex::new(Instant::now()));
        let reader = conn.stdin.try_clone();
        match reader {
            Ok(stdin) => {
                let heard = heard.clone();
                std::thread::spawn(move || read_frames(stdin, id, tx, &heard));
            }
            Err(e) => log(Level::Error, format_args!("cloning the stdin socket failed: {e}")),
        }
        // Bounded writes, so a blocked one can look for a newer connection.
        if let Err(e) = conn.stdout.set_write_timeout(Some(TAKEOVER_CHECK)) {
            log(Level::Warn, format_args!("setting the stdout socket's write timeout failed: {e}"));
        }
        let out = Out { stream: &conn.stdout, listeners, rank: conn.rank };
        let newer = loop {
            // Checked before every frame too, so a client that never pauses
            // can't keep a newer one waiting.
            if let Some(newer) = listeners.newcomer(conn.rank) {
                break Some(newer);
            }
            if lock(&heard).elapsed() >= self.silence {
                log(Level::Warn, format_args!("nothing from the client for {:?}; dropped it", self.silence));
                break None;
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
            let lost_events = self.replay.take_lost_events();
            if lost_events > 0 {
                log(Level::Info, format_args!("{lost_events} events were dropped while no client was attached"));
            }
            // The Ack goes first, numbered ahead of the resend: the client
            // waits only a few seconds for it, and behind a resend of a
            // large reply on a slow link it would never arrive in time, so
            // every attempt would fail the same way. In the sequence (not
            // id 0, which is the refusal above), so the ids stay consecutive.
            self.synced = true;
            let ack = Envelope {
                responding_to: Some(env.id),
                payload: Some(Payload::Ack(Ack { lost_events, ..Default::default() })),
                ..Default::default()
            };
            for resend in self.replay.flush_with_first(ack) {
                out.write_frame(&resend)?;
            }
            return Ok(());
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
                    return self.reply(out, env.id, Payload::Error(error_payload(&e)));
                }
                let (to, tx, services, faults) = (env.id, self.sender.clone(), self.services.clone(), self.faults.clone());
                std::thread::spawn(move || {
                    let payload = run_contained(&req.cmd, || {
                        faults.fire_in_handler(&req.cmd);
                        match handlers::run(&services, &req.cmd, &req.args) {
                            Ok(result) => Payload::Response(Response { result }),
                            Err(e) => Payload::Error(error_payload(&e)),
                        }
                    });
                    // Fails only once the daemon is exiting.
                    let _ = tx.send(Input::Reply(to, payload));
                });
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

/// The current connection's stdout socket (with its `TAKEOVER_CHECK` write
/// timeout), and where to look for a newer connection while a write to it
/// is blocked.
struct Out<'a> {
    stream: &'a UnixStream,
    listeners: &'a Listeners,
    /// How new the connection's proxy is.
    rank: Rank,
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
                    if let Some(newer) = self.listeners.newcomer(self.rank) {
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
/// bytes. Every read stamps `heard`, for the silence limit.
fn read_frames(mut stdin: UnixStream, conn: u64, tx: mpsc::Sender<Input>, heard: &Mutex<Instant>) {
    let mut decoder = FrameDecoder::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match stdin.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        // Any byte is a sign of life, a frame's first as much as its last.
        *lock(heard) = Instant::now();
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

/// Lock, ignoring poisoning: the value is a plain timestamp.
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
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
