// `hut-server run`: the resident daemon for one identifier.
//
// It writes its pid file, binds the stdin/stdout/stderr sockets, and serves
// any number of connections (proxies), each on its own thread: frames
// arriving on a connection's stdin socket are hut-proto envelopes from its
// client, replies go out on its stdout socket, and every log line is also
// streamed on each connected stderr socket. The hut-proto replay buffers live
// here, not in the proxies, so a proxy killed mid-stream loses nothing: the
// next `proxy --reconnect` attaches and the client's `FlushBufferedMessages`
// replays both directions. With no connection for `IDLE_TIMEOUT` the daemon
// exits.
//
// Clients (#53). Each proxy names its client (`proxy --client`, carried in
// its opener), and each client id has its own session (`ClientSession`, on
// its own thread): a replay buffer, a session nonce, and at most one
// connection. A Mac and an iPad on one host are two clients, served side by
// side; one that stalls never holds up the other. Requests are answered to
// the client that sent them; what the services push (watch and git events,
// a language server's diagnostics, a holder pane's output) fans out to
// every client (`Slot::offer`). A client detached for `IDLE_TIMEOUT` while
// others stay is forgotten, its buffer with it; it resyncs against a session
// nonce that is no longer there, is refused, and starts afresh.
//
// The newest connection wins, per client id. After a sleep or a network
// change the old SSH session is usually half-open on this side (sshd may not
// notice for hours), so its proxy lives on, silent, or stalls with our
// writes to it blocked. Zed serves such a connection until it closes,
// leaving the client's reconnect waiting in the listen backlog; we deviate,
// as the plan's forgiveness rules require: the main thread keeps accepting,
// and when a newer complete connection of a client arrives it is handed to
// that client's thread, which closes the current one (its proxy exits),
// between frames or while a write is blocked, and serves the newcomer from
// the same replay buffer. Another client's connection is never displaced. A
// connection whose writes make no progress for `STALL_LIMIT` is closed
// without waiting for one: its client has missed its heartbeats and is about
// to reconnect anyway. Nor is one that has sent nothing for `SILENCE_LIMIT`
// (three heartbeat intervals; a live client pings sooner): with nothing to
// push, a dead half-open connection would otherwise be served forever, and
// the idle timer, which only runs with nobody attached, would never start.
//
// A "connection" is three socket connections that carry the same opener
// token (`opener`), never the oldest one waiting on each socket: an orphan (a
// proxy that died between its connects) would otherwise be handed to every
// later proxy in turn. "Newer" means the client's later attempt: the
// proxy's `--generation`, which the client raises with every proxy it
// starts, and between equal generations the proxy that started connecting
// later. A proxy of a lower generation than the last one accepted of its
// client is refused outright, attached client or not: it is an attempt the
// client abandoned, whose proxy started late on the host (#15). Arrival
// order can't tell, since such a proxy can start connecting after the
// client's live one. Each client's highest accepted generation is also
// written beside the pid file (`attempt`), where a fresh proxy, which kills
// the daemon instead of connecting to it, checks it is not such a stray too.
// That record names only the clients the daemon holds a session for, and a
// fresh proxy that finds another client there attaches instead of killing
// (#54: one daemon per host account × version, shared by a Mac and an
// iPad). Its opener says it is fresh, so its client's old session, if the
// daemon still holds one, ends and a new one starts: the client numbers a
// fresh session's messages from 1 again.
//
// Each served command runs on its own thread (`handlers`), as Zed runs each
// request as its own task: a 60 s `git push` must not hold up the heartbeat
// or the reads behind it, so replies can go out in any order.
//
// Pushed events go out like a reply, through each client's replay buffer.
// The services that push belong to the daemon, not to a connection, so they
// keep pushing while a client is detached: a reply or event that finishes
// then is buffered and reaches its next connection in the resync, like any
// other unacked send. Only events are bounded while detached
// (`EVENT_BUDGET`): past it the oldest go, never a reply, and the resync's
// `Ack` says how many were lost. Every connection's end counts as detached, a
// takeover included, so what piled up behind a stalled proxy is held to the
// budget before the newcomer's resync. While attached, what waits to be
// written is bounded by `BACKLOG_LIMIT`: a client further behind than that
// is dropped (and so detached and budgeted), however recently it read, so
// no client can grow the daemon without limit. A new connection writes
// nothing until the client's first message, so the resync's resend comes
// first and the ids the client sees never skip; until then it counts as
// detached too, and its pile is held to the budget.
//
// Plain threads and blocking sockets, no async runtime: a host has a client
// or two, and keeping the binary small matters more than it would for the
// app (it is downloaded to every host).

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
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
    BACKLOG_ENV, BACKLOG_LIMIT, EVENT_BUDGET, EVENT_BUDGET_ENV, FAULT_ENV, IDLE_ENV, IDLE_TIMEOUT, SILENCE_ENV,
    SILENCE_LIMIT, STALL_LIMIT,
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

/// While serving, how often a client's thread looks for a newer connection
/// of its client: between frames from the client, and while a write to it
/// is blocked.
const TAKEOVER_CHECK: Duration = Duration::from_millis(100);

/// A panic's exit status, the same as an unwinding panic out of `main`.
const PANIC_EXIT: i32 = 101;

/// While a client is detached, how often what the services pushed is taken
/// into its replay buffer (and held to the event budget); also how often
/// the main thread checks the idle timer.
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
    /// Service mode (`run --service`, service.rs): the daemon never exits for
    /// want of a connection. Sessions of detached clients still age out.
    pub service: bool,
}

/// Run the daemon until it idles out (never, in service mode); the exit status is the process's.
pub fn run(args: RunArgs) -> ExitCode {
    // The lock comes first: a second daemon must leave everything, the log
    // included, untouched.
    // Before anything that may fail for want of descriptors.
    hut_core::rlimit::raise_fd_limit();
    let faults = Faults::from_env();
    // Held for the daemon's life; dropping it releases the lock.
    let _pid_lock = match PidLock::acquire(&args.pid_file) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            eprintln!("conch-server: another daemon holds {}", args.pid_file.display());
            return ExitCode::FAILURE;
        }
        Err(e) => {
            eprintln!("conch-server: pid file {}: {e}", args.pid_file.display());
            return ExitCode::FAILURE;
        }
    };
    // Our pid is already in the pid file, so a fresh connect can kill us
    // even if this stalls. A proxy that sees our pid before we have bound
    // may find a dead predecessor's sockets and be refused; a fresh connect
    // removes those before starting us, and a `--reconnect` retries.
    faults.fire("locked");
    if let Err(e) = remove_stale_sockets(&args) {
        eprintln!("conch-server: preparing {}: {e}", args.pid_file.display());
        return ExitCode::FAILURE;
    }
    let server_log = match ServerLog::init(&args.log_file) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("conch-server: log file {}: {e}", args.log_file.display());
            return ExitCode::FAILURE;
        }
    };
    install_panic_hook(server_log);
    log(Level::Info, format_args!("conch-server {} starting, pid {}", env!("CARGO_PKG_VERSION"), std::process::id()));

    faults.report_malformed();
    faults.fire("startup");

    let listeners = match Listeners::bind(&args) {
        Ok(l) => l,
        Err(e) => {
            log(Level::Error, format_args!("failed to bind sockets: {e}"));
            return ExitCode::FAILURE;
        }
    };
    let shared = Shared::new(faults, server_log, !args.service);
    // Conch's Claude Code mods, registered with this host's Claude Code in
    // the background (claude_mods.rs): a Claude session in a pane here is
    // this host's Claude Code.
    crate::claude_mods::spawn_sync();
    // The opt-in tailnet listener (`tailnet`), while its setting is on: what
    // it admits comes in through the sockets just bound, like a proxy.
    let target = crate::tailnet::Target {
        stdin_socket: args.stdin_socket.clone(),
        stdout_socket: args.stdout_socket.clone(),
        stderr_socket: args.stderr_socket.clone(),
    };
    crate::tailnet::run_in_daemon(target.clone());
    // The opt-in direct listener (`direct`, CD10): the same sockets, behind
    // the handshake and the device-key check.
    crate::direct::run_in_daemon(target);
    // `th` on this host (ctl.rs): a split's layout change goes through the
    // services, so every client is told.
    let services = shared.services.clone();
    let ctl = crate::ctl::serve_daemon(move |args| {
        let cmd = hut_proto::layout::OPEN;
        let bytes = serde_json::to_vec(args).map_err(|e| e.to_string())?;
        let out = handlers::check(cmd).and_then(|()| handlers::run(&services, cmd, &bytes)).map_err(|e| e.detail)?;
        serde_json::from_slice(&out).map_err(|e| e.to_string())
    });
    let status = serve_clients(&shared, &listeners);
    if let Some(path) = ctl {
        let _ = std::fs::remove_file(path);
    }
    remove_own_files(&args);
    status
}

/// `EVENT_BUDGET`, or `CONCH_SERVER_EVENT_BUDGET` (or `HUT_SERVER_EVENT_BUDGET`) when set.
fn event_budget() -> usize {
    hut_proto::server_env::var(EVENT_BUDGET_ENV).and_then(|v| v.parse().ok()).unwrap_or(EVENT_BUDGET)
}

/// `BACKLOG_LIMIT`, or `CONCH_SERVER_BACKLOG_BYTES` (or `HUT_SERVER_BACKLOG_BYTES`) when set.
fn backlog_limit() -> usize {
    hut_proto::server_env::var(BACKLOG_ENV).and_then(|v| v.parse().ok()).unwrap_or(BACKLOG_LIMIT)
}

/// `SILENCE_LIMIT`, or `CONCH_SERVER_SILENCE_MS` (or `HUT_SERVER_SILENCE_MS`) when set.
fn silence_limit() -> Duration {
    hut_proto::server_env::var(SILENCE_ENV).and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(SILENCE_LIMIT)
}

/// `IDLE_TIMEOUT`, or `CONCH_SERVER_IDLE_MS` (or `HUT_SERVER_IDLE_MS`) when set.
fn idle_timeout() -> Duration {
    hut_proto::server_env::var(IDLE_ENV).and_then(|v| v.parse().ok()).map(Duration::from_millis).unwrap_or(IDLE_TIMEOUT)
}

thread_local! {
    /// Set while this thread runs a request handler under `catch_unwind`
    /// (`run_contained`): a panic there fails that request, not the daemon.
    static CONTAINED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Log a panic (with Zed's thread/location/backtrace text) to the file and
/// down the stderr sockets, then exit: a panic outside a request handler (on
/// the main thread, a client's, a reader, a service's own thread) is a
/// crash, which is what the client's crash-loop breaker counts.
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
    /// `panic@<point>`: outside a handler, so the daemon crashes.
    Panic,
    /// `hang@<point>`: outside a handler, so the daemon (or, for a
    /// request, its client's thread) wedges.
    Hang,
    /// `handler-panic@<cmd>`: inside the command's handler, where the panic
    /// is contained.
    HandlerPanic,
}

/// The `CONCH_SERVER_FAULT` (or `HUT_SERVER_FAULT`) points (see `FAULT_ENV`).
struct Faults {
    points: Vec<(FaultAction, String)>,
    /// Entries that didn't parse, logged once the log is up.
    malformed: Vec<String>,
}

impl Faults {
    fn from_env() -> Self {
        let spec = hut_proto::server_env::var(FAULT_ENV).unwrap_or_default();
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
    /// (the main thread's, or a client's).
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
/// yet a whole proxy (see `opener`). Only the main thread uses them.
struct Listeners {
    sockets: [UnixListener; 3],
    /// Where the attempt each accepted proxy belongs to is recorded
    /// (`attempt`).
    record: PathBuf,
    /// What the record last said, so it is only rewritten on a change.
    recorded: RefCell<Option<Vec<(ClientId, u64)>>>,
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
    /// A fresh connect's: the client starts a new session (`opener`).
    fresh: bool,
}

/// How new a proxy is: its client's attempt generation first, then when the
/// first of its connections was accepted. A higher rank takes over.
type Rank = (u64, Instant);

/// Connections accepted but not yet served. Everything here is
/// non-blocking, so a half-made connection never holds up the main thread.
#[derive(Default)]
struct Matching {
    /// Accepted, their opener still arriving.
    greeting: Vec<Greeting>,
    /// Opener read, waiting for the rest of their proxy's connections.
    partial: HashMap<Token, Partial>,
    /// Each client's highest generation accepted so far: a proxy below it
    /// is an attempt the client already moved on from, and is refused.
    accepted: HashMap<ClientId, u64>,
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
    /// Whether it is a fresh connect, from the opener.
    fresh: bool,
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
        Ok(Self {
            sockets,
            record: attempt::file_for(&args.pid_file),
            recorded: RefCell::default(),
            matching: RefCell::default(),
        })
    }

    /// Accept everything waiting, read what openers have arrived, drop
    /// what has waited too long, and return each client's newest proxy
    /// whose three connections are all here, if it is newer than the one
    /// `than` says the client has (`take_newest`). An accept that
    /// fails leaves everything already accepted where it is: a proxy's stdin
    /// is never dropped because accepting its stdout failed.
    ///
    /// A transient failure (out of descriptors or buffers, a connection
    /// aborted before it was accepted) pauses accepting for
    /// `ACCEPT_BACKOFF` instead of failing: it costs a waiting proxy a
    /// moment, where exiting would cost the session. Only an error that
    /// says the listener itself is broken is returned.
    fn gather(&self, than: impl Fn(ClientId) -> Option<Rank>) -> std::io::Result<Vec<Connection>> {
        let mut matching = self.matching.borrow_mut();
        if matching.backoff_until.is_some_and(|until| Instant::now() < until) {
            matching.read_openers();
            matching.expire(Instant::now());
            return Ok(matching.take_newest(than));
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
        Ok(matching.take_newest(than))
    }

    /// Record the clients the daemon holds a session for (`live`), each with
    /// its highest generation accepted, for a fresh proxy to find
    /// (`attempt`): a late one of an older attempt leaves the daemon alone,
    /// and another client's attaches instead of killing it. Rewritten only
    /// when it changes: a client accepted, a newer attempt, a session
    /// forgotten.
    fn record(&self, live: &[ClientId]) {
        let matching = self.matching.borrow();
        let mut now: Vec<(ClientId, u64)> =
            matching.accepted.iter().filter(|(c, _)| live.contains(c)).map(|(c, g)| (*c, *g)).collect();
        now.sort();
        let mut recorded = self.recorded.borrow_mut();
        if recorded.as_ref() == Some(&now) {
            return;
        }
        let accepted: HashMap<ClientId, u64> = now.iter().copied().collect();
        match attempt::write(&self.record, &accepted) {
            Ok(()) => *recorded = Some(now),
            Err(e) => log(Level::Warn, format_args!("recording the accepted attempt in {} failed: {e}", self.record.display())),
        }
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
        let Some((token, opener::Attempt { generation, client, fresh })) = opener::parse(&g.read) else {
            log(
                Level::Warn,
                format_args!("a {which} connection didn't start with an opener (another build's proxy?); dropped it"),
            );
            return;
        };
        let partial = self
            .partial
            .entry(token)
            .or_insert_with(|| Partial { streams: Default::default(), generation, client, fresh, since: g.since });
        if (partial.generation, partial.client, partial.fresh) != (generation, client, fresh) {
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

    /// Each client's newest proxy whose three connections are all here, if
    /// it is newer than `than(client)` (the client's connection being
    /// served, or waiting to be). "Newest" is the highest rank: the
    /// client's latest attempt by its generation, and between equal
    /// generations the proxy that started connecting last, however slowly
    /// an earlier one's connects trickle in. Every other whole proxy of the
    /// same client is refused: the newest wins anyway, so serving an older
    /// one first would only delay it, and one older than the client's
    /// connection, or of a generation below one already accepted of the
    /// client (served or gone by now), is an attempt the client has moved
    /// on from (#15). Another client's proxies are never compared.
    fn take_newest(&mut self, than: impl Fn(ClientId) -> Option<Rank>) -> Vec<Connection> {
        let complete: Vec<(Token, ClientId, Rank)> = self
            .partial
            .iter()
            .filter(|(_, p)| p.complete())
            .map(|(t, p)| (*t, p.client, (p.generation, p.since)))
            .collect();
        let mut newest: HashMap<ClientId, (Token, Rank)> = HashMap::new();
        for &(token, client, rank) in &complete {
            let floor = self.accepted.get(&client);
            if floor.is_some_and(|floor| rank.0 < *floor) || than(client).is_some_and(|than| rank <= than) {
                continue;
            }
            if newest.get(&client).is_none_or(|(_, best)| rank > *best) {
                newest.insert(client, (token, rank));
            }
        }
        for (token, client, (generation, _)) in complete {
            if newest.get(&client).map(|(t, _)| *t) != Some(token) {
                if let Some(partial) = self.partial.remove(&token) {
                    refuse(&partial);
                }
                log(Level::Info, format_args!("a client's older attempt (generation {generation}) connected; refused it"));
            }
        }
        let mut conns = Vec::new();
        for (token, _) in newest.into_values() {
            let Some(partial) = self.partial.remove(&token) else { continue };
            let floor = self.accepted.entry(partial.client).or_insert(partial.generation);
            *floor = (*floor).max(partial.generation);
            let [stdin, stdout, stderr] = partial.streams.map(|s| s.expect("complete"));
            // Served with blocking reads and timed writes.
            let blocking = [&stdin, &stdout, &stderr].iter().try_for_each(|s| s.set_nonblocking(false));
            if let Err(e) = blocking {
                log(Level::Warn, format_args!("a client's connection can't be made blocking; dropped it: {e}"));
                continue;
            }
            let rank = (partial.generation, partial.since);
            conns.push(Connection { stdin, stdout, stderr, rank, client: partial.client, fresh: partial.fresh });
        }
        conns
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
// The clients
// ---------------------------------------------------------------------------

/// What every client shares: the services and what they started, the fault
/// points, the limits, and the clients themselves.
struct Shared {
    faults: Faults,
    services: Arc<Services>,
    /// Bytes of events kept for replay while a client is detached.
    budget: usize,
    /// How long an attached client may send nothing before it is dropped.
    silence: Duration,
    /// How long the daemon (and a detached client's session) lives with
    /// nobody attached.
    idle: Duration,
    /// Whether the daemon itself exits once nobody has been connected for `idle`.
    idle_exit: bool,
    clients: Arc<Clients>,
    presence: Arc<Presence>,
    server_log: &'static ServerLog,
    /// Numbers connections: the log stream's keys, and what tells a
    /// connection's inputs from an earlier one's.
    conns: AtomicU64,
}

/// Every client the daemon has a session for, by id.
type Clients = Mutex<HashMap<ClientId, Arc<Slot>>>;

impl Shared {
    fn new(faults: Faults, server_log: &'static ServerLog, idle_exit: bool) -> Arc<Shared> {
        let backlog = backlog_limit();
        let clients: Arc<Clients> = Arc::default();
        let sink = {
            let clients = clients.clone();
            move |name: &str, payload: serde_json::Value| {
                let event = Event::new(name, &payload);
                let len = event.encoded_len();
                if len > MAX_EVENT_LEN {
                    log(Level::Warn, format_args!("dropped a {} event too large to send ({len} bytes)", event.name));
                    return;
                }
                // Poison-tolerant like hut-core's locks (#13): every service
                // pushes through here, and a panic one of them caught
                // mid-push must not cost the rest their events.
                for slot in lock(&clients).values() {
                    slot.offer(&event, len, backlog);
                }
            }
        };
        let presence = Arc::new(Presence { flag: Arc::new(AtomicBool::new(false)), state: Mutex::new((0, Instant::now())) });
        let services = Services::new(Arc::new(sink), presence.flag.clone());
        Arc::new(Shared {
            faults,
            services: Arc::new(services),
            budget: event_budget(),
            silence: silence_limit(),
            idle: idle_timeout(),
            idle_exit,
            clients,
            presence,
            server_log,
            conns: AtomicU64::new(0),
        })
    }

    /// The rank of the connection client `client` is served on or about to
    /// be, if any: only a newer one of the same client takes over.
    fn rank_of(&self, client: ClientId) -> Option<Rank> {
        lock(&self.clients).get(&client).and_then(|slot| lock(&slot.handoff).rank)
    }

    /// Hand a newly accepted connection to its client's thread, starting a
    /// session for a client seen for the first time.
    fn route(self: &Arc<Self>, conn: Connection) {
        self.presence.touch();
        // The clients' lock is held throughout, so a session that expires
        // can't miss a connection handed to it.
        let mut clients = lock(&self.clients);
        if conn.fresh {
            // A fresh connect is a new session of the client (#54: it found
            // the daemon shared and attached). The old one ends, its
            // connection and its buffer with it, and the replies its
            // commands still owe go nowhere: they answer another session's ids.
            if let Some(old) = clients.remove(&conn.client) {
                old.retire();
                log(Level::Info, format_args!("client {:x} started a new session; ended its old one", conn.client));
            }
        }
        let slot = clients.entry(conn.client).or_insert_with(|| self.start_client(conn.client)).clone();
        let mut handoff = lock(&slot.handoff);
        handoff.rank = Some(conn.rank);
        // One that never got served: it is as displaced as a served one.
        if handoff.newer.replace(conn).is_some() {
            log(Level::Info, "a newer client connected; dropped one still waiting");
        }
        drop(handoff);
        let _ = slot.sender.send(Input::Wake);
    }

    /// A new client's slot, its session running on a thread of its own.
    fn start_client(self: &Arc<Self>, client: ClientId) -> Arc<Slot> {
        let (sender, inputs) = mpsc::channel();
        let slot = Arc::new(Slot {
            sender,
            queued: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
            behind: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            handoff: Mutex::default(),
        });
        let session = ClientSession {
            shared: self.clone(),
            client,
            slot: slot.clone(),
            replay: ReplayBuffer::new(REPLAY_CAPACITY),
            inputs,
            conn: 0,
            synced: false,
            nonce: session_nonce(),
            lost: 0,
        };
        std::thread::spawn(move || session.run());
        slot
    }
}

/// Accept connections and hand each to its client until nobody has been
/// attached for the idle timeout.
fn serve_clients(shared: &Arc<Shared>, listeners: &Listeners) -> ExitCode {
    loop {
        match listeners.gather(|client| shared.rank_of(client)) {
            Ok(conns) => {
                // Recorded before their sessions start: once a client's
                // handshake is answered, another client's fresh connect
                // must find it here and join, not take the daemon for
                // nobody's and replace it (#56).
                if !conns.is_empty() {
                    let mut live: Vec<ClientId> = lock(&shared.clients).keys().copied().collect();
                    live.extend(conns.iter().map(|c| c.client));
                    listeners.record(&live);
                }
                conns.into_iter().for_each(|conn| shared.route(conn))
            }
            Err(e) => {
                log(Level::Error, format_args!("accepting connections failed: {e}"));
                return ExitCode::FAILURE;
            }
        }
        let live: Vec<ClientId> = lock(&shared.clients).keys().copied().collect();
        listeners.record(&live);
        let idle_for = shared.presence.idle_for();
        if shared.idle_exit && idle_for.is_some_and(|d| d >= shared.idle) {
            log(Level::Info, format_args!("no connection for {:?}, exiting", shared.idle));
            return ExitCode::SUCCESS;
        }
        // Wake for a new connection, an opener's bytes, the first
        // connection whose pair wait runs out, or the idle timer (a client
        // detaching doesn't wake this thread).
        let now = Instant::now();
        let mut timeout = DETACHED_TICK;
        if let Some(d) = idle_for.filter(|_| shared.idle_exit) {
            timeout = timeout.min(shared.idle - d);
        }
        if let Some(next) = listeners.matching.borrow().next_deadline() {
            timeout = timeout.min(next.saturating_duration_since(now));
        }
        if let Err(e) = listeners.wait(timeout) {
            log(Level::Error, format_args!("accepting connections failed: {e}"));
            return ExitCode::FAILURE;
        }
    }
}

/// How many connections are served, and since when none has been: the
/// idle timer, and the flag the notch's broker asks before it holds a hook
/// (hut_core::notch).
struct Presence {
    flag: Arc<AtomicBool>,
    /// Connections being served, and when the last one ended (or the daemon
    /// started, or a connection was last accepted).
    state: Mutex<(usize, Instant)>,
}

impl Presence {
    /// Count a connection as served for as long as the guard lives.
    fn attach(self: &Arc<Self>) -> Attached {
        lock(&self.state).0 += 1;
        self.flag.store(true, Ordering::SeqCst);
        Attached(self.clone())
    }

    /// A connection was accepted: the idle timer starts over.
    fn touch(&self) {
        let mut state = lock(&self.state);
        if state.0 == 0 {
            state.1 = Instant::now();
        }
    }

    /// How long nobody has been attached; `None` while someone is.
    fn idle_for(&self) -> Option<Duration> {
        let state = lock(&self.state);
        (state.0 == 0).then(|| state.1.elapsed())
    }
}

/// One served connection, counted for as long as it lives.
struct Attached(Arc<Presence>);

impl Drop for Attached {
    fn drop(&mut self) {
        let mut state = lock(&self.0.state);
        state.0 -= 1;
        if state.0 == 0 {
            state.1 = Instant::now();
            self.0.flag.store(false, Ordering::SeqCst);
        }
    }
}

/// A client's end that others reach it by: the main thread hands it
/// connections, the services' fan-out offers it events, and its commands'
/// handlers send it their replies.
struct Slot {
    sender: mpsc::Sender<Input>,
    /// Bytes of events offered and not yet taken by the client's thread.
    queued: AtomicUsize,
    /// Events refused since its thread last counted them lost.
    dropped: AtomicU64,
    /// More than the backlog limit was waiting: events are refused until
    /// the client's thread has dropped its connection and drained.
    behind: AtomicBool,
    /// The client started a new session (a fresh connect): this one ends.
    retired: AtomicBool,
    handoff: Mutex<Handoff>,
}

/// A connection on its way from the main thread to a client's thread.
#[derive(Default)]
struct Handoff {
    /// The newest connection accepted for the client, not yet served.
    newer: Option<Connection>,
    /// The rank of the connection served or waiting, if any.
    rank: Option<Rank>,
}

impl Slot {
    /// Queue a pushed event for the client, unless more than `backlog`
    /// bytes already wait for it: then it, and every event until the
    /// client's thread catches up, is counted lost instead (`behind`).
    fn offer(&self, event: &Event, len: usize, backlog: usize) {
        if !self.behind.load(Ordering::SeqCst) {
            if self.queued.fetch_add(len, Ordering::SeqCst) + len <= backlog
                && self.sender.send(Input::Push(event.clone(), len)).is_ok()
            {
                return;
            }
            self.queued.fetch_sub(len, Ordering::SeqCst);
            self.behind.store(true, Ordering::SeqCst);
        }
        self.dropped.fetch_add(1, Ordering::SeqCst);
    }

    fn take_newer(&self) -> Option<Connection> {
        lock(&self.handoff).newer.take()
    }

    /// The connection served ended with no newer one waiting: any rank of
    /// this client may connect next (above the generation floor).
    fn release(&self) {
        let mut handoff = lock(&self.handoff);
        if handoff.newer.is_none() {
            handoff.rank = None;
        }
    }

    fn behind(&self) -> bool {
        self.behind.load(Ordering::SeqCst)
    }

    /// End this session: its thread drops its connection (and any waiting
    /// one) and exits.
    fn retire(&self) {
        self.retired.store(true, Ordering::SeqCst);
        drop(lock(&self.handoff).newer.take());
        let _ = self.sender.send(Input::Wake);
    }

    fn retired(&self) -> bool {
        self.retired.load(Ordering::SeqCst)
    }
}

/// What outlives a client's connection: its replay buffer (our unacked sends
/// and its watermark) and its session nonce, and the channel its
/// connections' frames, its commands' replies and the services' events
/// arrive on.
struct ClientSession {
    shared: Arc<Shared>,
    client: ClientId,
    slot: Arc<Slot>,
    replay: ReplayBuffer,
    inputs: mpsc::Receiver<Input>,
    /// The current connection's number; inputs from earlier ones are stale.
    conn: u64,
    /// Whether the current connection may be written to: not until the
    /// client's first message, so a resync's resend goes out first.
    synced: bool,
    /// This session's nonce, random per client session: stated in `Hello`,
    /// and a `FlushBufferedMessages` naming another is refused.
    nonce: String,
    /// Events the fan-out refused (`Slot::offer`), for the next resync.
    lost: u64,
}

/// Why serving a connection stopped mid-write; either way the reply stays
/// buffered for replay.
enum Stop {
    /// The stdout socket failed.
    WriteFailed(std::io::Error),
    /// The write made no progress for `STALL_LIMIT`.
    Stalled,
    /// More than the backlog limit of events waited for the client.
    Behind,
    /// A newer connection of the client arrived while the write was blocked.
    Replaced(Connection),
    /// The client resumed another session (its flush named one that isn't
    /// ours); it was told, and is dropped.
    Refused,
    /// The client started a new session while the write was blocked.
    Retired,
}

/// What a client's thread waits for: a connection's frames (tagged with its
/// number) and the end of them, a command's reply, a pushed event, or a
/// newer connection.
enum Input {
    Frame(u64, Envelope),
    /// An unreadable frame; the connection is dropped.
    Bad(u64, CodecError),
    /// The connection's stdin reached EOF or failed.
    Closed(u64),
    /// A finished command's reply to request `.0`.
    Reply(u32, Payload),
    /// Something a service pushed, and its encoded length.
    Push(Event, usize),
    /// A newer connection waits in the slot's handoff.
    Wake,
}

impl ClientSession {
    /// Serve the client's connections, one at a time, until it has been
    /// detached for the idle timeout.
    fn run(mut self) {
        while let Some(mut conn) = self.await_connection() {
            loop {
                let newer = self.serve(conn);
                if self.slot.retired() {
                    return;
                }
                // However briefly, nothing is attached now: what piled up
                // behind the last connection (a stalled one's backlog,
                // before a takeover) is held to the budget before the next
                // resync resends it.
                self.absorb_detached();
                match newer {
                    Some(c) => conn = c,
                    None => break,
                }
            }
            self.slot.release();
        }
    }

    /// Wait for the client's next connection, meanwhile taking what the
    /// services push (and commands finish) into the replay buffer, held to
    /// the event budget. After the idle timeout the session is forgotten.
    fn await_connection(&mut self) -> Option<Connection> {
        let since = Instant::now();
        loop {
            self.absorb_detached();
            if self.slot.retired() {
                return None;
            }
            if let Some(conn) = self.slot.take_newer() {
                return Some(conn);
            }
            if since.elapsed() >= self.shared.idle {
                let mut clients = lock(&self.shared.clients);
                if lock(&self.slot.handoff).newer.is_none() {
                    // Ours, not a newer session of the client's.
                    if clients.get(&self.client).is_some_and(|s| Arc::ptr_eq(s, &self.slot)) {
                        clients.remove(&self.client);
                    }
                    log(Level::Info, format_args!("client {:x} gone for {:?}; forgot its session", self.client, self.shared.idle));
                    return None;
                }
                continue;
            }
            if let Ok(input) = self.inputs.recv_timeout(DETACHED_TICK) {
                self.take_detached(input);
            }
        }
    }

    /// Buffer a reply or event that arrived with no connection to write to.
    /// Frames from connections that have gone are stale: the client resends
    /// them after its flush.
    fn take_detached(&mut self, input: Input) {
        match input {
            Input::Reply(to, payload) => drop(self.buffer(Some(to), payload)),
            Input::Push(event, len) => {
                self.slot.queued.fetch_sub(len, Ordering::SeqCst);
                drop(self.buffer(None, Payload::Event(event)));
            }
            Input::Frame(..) | Input::Bad(..) | Input::Closed(_) | Input::Wake => {}
        }
    }

    /// Buffer every reply and event waiting, then drop the oldest events
    /// past the budget. Drained, the client is no longer behind: what the
    /// fan-out refused meanwhile is counted lost, and it queues again.
    fn absorb_detached(&mut self) {
        while let Ok(input) = self.inputs.try_recv() {
            self.take_detached(input);
        }
        self.slot.behind.store(false, Ordering::SeqCst);
        self.lost += self.slot.dropped.swap(0, Ordering::SeqCst);
        self.replay.trim_events(self.shared.budget);
    }

    /// Buffer an envelope for the client without writing it; the replay
    /// buffer is unbounded (REPLAY_CAPACITY), so it is always taken.
    fn buffer(&mut self, responding_to: Option<u32>, payload: Payload) -> Envelope {
        self.replay
            .send(Envelope { responding_to, payload: Some(payload), ..Default::default() })
            .expect("the replay buffer is unbounded (REPLAY_CAPACITY)")
    }

    /// Serve one proxy until it goes away or a newer one of the client
    /// arrives; returns the newer one.
    fn serve(&mut self, conn: Connection) -> Option<Connection> {
        let id = self.shared.conns.fetch_add(1, Ordering::SeqCst) + 1;
        self.shared.server_log.add_stream(id, conn.stderr);
        log(Level::Info, format_args!("client connected (client {:x}, connection {id})", self.client));
        // Attached until this returns, whichever way it does.
        let _attached = self.shared.presence.attach();

        self.conn = id;
        self.synced = false;
        // When the reader last got a byte from the client.
        let heard = Arc::new(Mutex::new(Instant::now()));
        match conn.stdin.try_clone() {
            Ok(stdin) => {
                let (heard, tx) = (heard.clone(), self.slot.sender.clone());
                std::thread::spawn(move || read_frames(stdin, id, tx, &heard));
            }
            Err(e) => log(Level::Error, format_args!("cloning the stdin socket failed: {e}")),
        }
        // Bounded writes, so a blocked one can look for a newer connection.
        if let Err(e) = conn.stdout.set_write_timeout(Some(TAKEOVER_CHECK)) {
            log(Level::Warn, format_args!("setting the stdout socket's write timeout failed: {e}"));
        }
        let slot = self.slot.clone();
        let out = Out { stream: &conn.stdout, slot: &slot };
        let newer = loop {
            // Checked before every frame too, so a client that never pauses
            // can't keep a newer one waiting.
            if let Some(newer) = self.slot.take_newer() {
                break Some(newer);
            }
            if self.slot.retired() {
                log(Level::Info, "the client started a new session; dropped this one's connection");
                break None;
            }
            if self.slot.behind() {
                log(Level::Warn, "the client fell behind (too many events waiting for it); dropped it");
                break None;
            }
            if lock(&heard).elapsed() >= self.shared.silence {
                log(Level::Warn, format_args!("nothing from the client for {:?}; dropped it", self.shared.silence));
                break None;
            }
            let sent = match self.inputs.recv_timeout(TAKEOVER_CHECK) {
                Ok(Input::Frame(c, env)) if c == id => self.handle(env, &out),
                Ok(Input::Reply(to, payload)) => self.reply(&out, to, payload),
                Ok(Input::Push(event, len)) => {
                    self.slot.queued.fetch_sub(len, Ordering::SeqCst);
                    self.push(&out, event)
                }
                Ok(Input::Bad(c, e)) if c == id => {
                    log(Level::Warn, format_args!("unreadable frame from the client, dropping the connection: {e:?}"));
                    break None;
                }
                Ok(Input::Closed(c)) if c == id => break None,
                // An earlier connection's leftovers: its queued frames are
                // dropped, and the client resends them after its flush.
                Ok(Input::Frame(..) | Input::Bad(..) | Input::Closed(_) | Input::Wake) => Ok(()),
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(()),
                Err(mpsc::RecvTimeoutError::Disconnected) => unreachable!("the slot holds a sender"),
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
                Err(Stop::Behind) => {
                    log(Level::Warn, "the client fell behind (too many events waiting for it); dropped it");
                    break None;
                }
                Err(Stop::Replaced(newer)) => break Some(newer),
                Err(Stop::Refused | Stop::Retired) => break None,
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
        log(Level::Info, format_args!("client disconnected (client {:x}, connection {id})", self.client));
        self.shared.server_log.remove_stream(id);
        newer
    }

    fn handle(&mut self, env: Envelope, out: &Out) -> Result<(), Stop> {
        if let Some(Payload::FlushBufferedMessages(flush)) = &env.payload {
            if !flush.session.is_empty() && flush.session != self.nonce {
                // Another session's client (ours was killed and replaced, by
                // another app's fresh connect or a restart, or forgotten):
                // its ack and ids mean nothing here. Say whose session this
                // is, outside the sequence (id 0, unbuffered), apply
                // nothing, and drop the connection before its resends are
                // read.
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
            let refused = std::mem::take(&mut self.lost) + self.slot.dropped.swap(0, Ordering::SeqCst);
            let lost_events = self.replay.take_lost_events() + refused;
            if lost_events > 0 {
                log(Level::Info, format_args!("{lost_events} events were dropped while the client was away or behind"));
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
                self.shared.faults.fire(&req.cmd);
                if let Err(e) = handlers::check(&req.cmd) {
                    return self.reply(out, env.id, Payload::Error(error_payload(&e)));
                }
                // Answered to this client, whichever connection it is on by then.
                let (to, tx, shared) = (env.id, self.slot.sender.clone(), self.shared.clone());
                std::thread::spawn(move || {
                    let payload = run_contained(&req.cmd, || {
                        shared.faults.fire_in_handler(&req.cmd);
                        match handlers::run(&shared.services, &req.cmd, &req.args) {
                            Ok(result) => Payload::Response(Response { result }),
                            Err(e) => Payload::Error(error_payload(&e)),
                        }
                    });
                    // Fails only once the client's session is forgotten.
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
        let env = self.buffer(None, Payload::Event(event));
        if self.synced {
            return out.write_frame(&env);
        }
        self.replay.trim_events(self.shared.budget);
        Ok(())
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
/// timeout), and the client's slot, where a newer connection or the news
/// that the client fell behind turns up while a write to it is blocked.
struct Out<'a> {
    stream: &'a UnixStream,
    slot: &'a Slot,
}

impl Out<'_> {
    /// Write one whole frame. A write that times out is resumed where it
    /// stopped, so a slow client still gets an intact stream; it only ends
    /// if the socket fails, a newer connection of the client is waiting,
    /// the client fell behind, or nothing has gone out for `STALL_LIMIT`.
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
                    if let Some(newer) = self.slot.take_newer() {
                        return Err(Stop::Replaced(newer));
                    }
                    if self.slot.behind() {
                        return Err(Stop::Behind);
                    }
                    if self.slot.retired() {
                        return Err(Stop::Retired);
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

/// Lock, ignoring poisoning: what is behind these locks (a timestamp, a
/// count, a handoff, the clients' slots) stays consistent between
/// statements.
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// A new client session's nonce: 16 random bytes as hex (the pid and the
/// clock if `/dev/urandom` can't be read, which still differs between
/// sessions).
fn session_nonce() -> String {
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).is_ok();
    if !random {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        return format!("{:08x}{:024x}", std::process::id(), now.as_nanos());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
