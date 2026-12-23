//! `FakeHost`: an in-memory host with a hut-server-like daemon, for tests on
//! tokio's paused clock.
//!
//! The daemon mirrors `conch_server::daemon::Session::handle` message for
//! message: a replay buffer that outlives links; `FlushBufferedMessages`
//! counts only for its ack, resends everything unacknowledged, then answers
//! `Ack`; duplicates are dropped; `Hello` is answered with a `Hello`, `Ping`
//! with an `Ack`. Requests are answered by a tiny command set instead of
//! hut-core:
//! - any command → `Response` of `{"cmd", "args", "generation"}`;
//! - a command starting with `fail` → `Error` of `"<cmd> failed"`;
//! - `slow` with `{"ms": n}` → the same `Response`, n ms later;
//! - `big` with `{"bytes": n}` → `{"cmd", "data"}`, `data` n bytes long (a
//!   large reply without a large request).
//!
//! Its connect follows `conch-server proxy`: a fresh connect kills any daemon
//! and starts a new one (a new *generation*, with an empty replay buffer),
//! unless another client id has used the daemon (#54): then it joins it as
//! a new session of its own (an empty replay buffer and a new session id,
//! the same generation). The fake keeps one session at a time, so the other
//! client's resume is refused and it starts afresh, as a forgotten one
//! would. A `replace` connect (Restart server) kills the daemon regardless;
//! a
//! `--reconnect` attaches to the running daemon, taking over from the
//! current link, or, with no daemon, gives a connection that ends at once
//! with exit 90 (`ProxyExit::ServerNotRunning`). Like conch-server, the
//! daemon refuses a proxy whose attempt generation is below the highest it
//! accepted (exit 95, `ProxyExit::Superseded`), leaving the current link
//! alone; and a fresh connect from the same client id with a generation
//! below the daemon's last accepted one leaves the daemon running and exits
//! 95 too. The checks are made when the connect finishes, which is when a
//! slow connect's proxy reaches the host. A link that ends while the
//! daemon lives exits like a proxy whose client went away.
//!
//! Test switches: refuse connects (as an unreachable host), stall the
//! current link (a half-open TCP session after sleep: frames vanish both
//! ways), sever it, kill the daemon, make the daemon panic on a command
//! (the panic text goes down the log stream first, as `HUT_SERVER_FAULT`
//! does) or panic on the `Hello` before answering it, hold a command unanswered, speak a stale proto, and write any line
//! down the log stream.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::transport::BoxFuture;
use hut_client::{Attempt, Connection, StatusSink, Transport};
use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{Ack, ErrorPayload, Event, Payload, Response};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::replay::{Receipt, ReplayBuffer};
use hut_proto::{ConnectStatus, Envelope, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

/// `ProxyExit::ServerNotRunning`.
pub const EXIT_SERVER_NOT_RUNNING: i32 = 90;
/// `ProxyExit::Forwarding`: the relay stopped, the daemon is alive.
pub const EXIT_FORWARDING: i32 = 1;
/// `ProxyExit::Superseded`: the daemon has accepted a newer attempt.
pub const EXIT_SUPERSEDED: i32 = 95;

/// The build string the fake daemon reports.
pub const FAKE_BUILD: &str = "fake-build";

/// One connect call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectCall {
    pub at: Instant,
    pub reconnect: bool,
    pub replace: bool,
    pub generation: u64,
    pub client: u64,
}

/// A request that reached a daemon.
#[derive(Debug, Clone, PartialEq)]
pub struct Applied {
    pub generation: u32,
    pub id: u32,
    pub cmd: String,
    pub args: Value,
}

/// Which daemons speak a stale proto.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mismatch {
    None,
    /// Only the daemon that is running before the first fresh connect: the
    /// "old daemon from another build" of the plan's §2 row.
    FirstDaemon,
    /// Every daemon: a server that really disagrees with us.
    Always,
}

#[derive(Clone)]
pub struct FakeHost {
    st: Arc<Mutex<HostState>>,
}

struct HostState {
    caps: Vec<String>,
    mismatch: Mismatch,
    statuses: Vec<ConnectStatus>,
    connect_delay: Duration,
    /// How long the stages before `StartingProxy` take (an install).
    install_delay: Duration,
    refusing: bool,
    /// Returned by every connect while set, instead of the refusal.
    connect_error: Option<RemoteError>,
    /// A fresh connect's proxy exits at once with this code.
    fresh_exit: Option<i32>,
    /// New links drop everything, as if the daemon never answers.
    stall_new_links: bool,
    hold: HashSet<String>,
    panic_on: HashMap<String, usize>,
    /// The next this-many daemons panic on `Hello` instead of answering.
    panic_on_hello: usize,
    hello_panics: usize,
    /// Reported as `lost_events` by the next flush's `Ack`, then cleared.
    lost_events: u64,
    /// A flush is answered `Ack` first, then the resend (the daemon since
    /// the large-frame fix), rather than resend first.
    ack_first: bool,
    /// The daemon reads `FlushBufferedMessages` and never answers it (its
    /// session loop is wedged).
    ignore_flush: bool,
    /// Every `--reconnect` proxy exits at once with this code, though the
    /// daemon lives (e.g. 1, `Forwarding`: it couldn't reach the socket).
    reconnect_exit: Option<i32>,

    generation: u32,
    daemon: Option<Daemon>,
    next_link: u64,
    link: Option<Link>,

    connects: Vec<ConnectCall>,
    applied: Vec<Applied>,
    /// Every frame a daemon read, per link, in order (stalled links read
    /// nothing).
    link_frames: Vec<Vec<Envelope>>,
    pings: Vec<Instant>,
    /// Proxies the daemon refused for a lower generation.
    superseded: usize,
    /// The next fresh connect takes this long (and only that one).
    next_fresh_delay: Duration,
}

struct Daemon {
    generation: u32,
    replay: ReplayBuffer,
    /// The highest attempt generation it has accepted, and that attempt's
    /// client id (conch-server's `attempt` record).
    accepted: u64,
    client: u64,
    /// Every client id it has served (conch-server's record of sessions).
    clients: HashSet<u64>,
    /// Sessions started in it: a join is a new one.
    sessions: u32,
}

impl Daemon {
    fn new(generation: u32) -> Self {
        Self { generation, replay: ReplayBuffer::new(usize::MAX), accepted: 0, client: 0, clients: HashSet::new(), sessions: 1 }
    }

    /// Its session, as its `Hello` states it.
    fn session(&self) -> String {
        if self.sessions == 1 {
            format!("fake-session-{}", self.generation)
        } else {
            format!("fake-session-{}.{}", self.generation, self.sessions)
        }
    }
}

struct Link {
    id: u64,
    /// Index into `link_frames`.
    index: usize,
    stalled: bool,
    out: mpsc::UnboundedSender<Vec<u8>>,
    log: mpsc::UnboundedSender<String>,
    /// Tells the reader to stop.
    close: watch::Sender<bool>,
    exit: Option<oneshot::Sender<Option<i32>>>,
}

impl FakeHost {
    pub fn new() -> Self {
        Self {
            st: Arc::new(Mutex::new(HostState {
                caps: vec!["fs".into(), "search".into(), "git".into(), "watch".into(), "lsp".into()],
                mismatch: Mismatch::None,
                statuses: vec![ConnectStatus::Connecting, ConnectStatus::StartingProxy],
                connect_delay: Duration::ZERO,
                install_delay: Duration::ZERO,
                refusing: false,
                connect_error: None,
                fresh_exit: None,
                stall_new_links: false,
                hold: HashSet::new(),
                panic_on: HashMap::new(),
                panic_on_hello: 0,
                hello_panics: 0,
                lost_events: 0,
                ignore_flush: false,
                ack_first: false,
                reconnect_exit: None,
                generation: 0,
                daemon: None,
                next_link: 0,
                link: None,
                connects: Vec::new(),
                applied: Vec::new(),
                link_frames: Vec::new(),
                pings: Vec::new(),
                superseded: 0,
                next_fresh_delay: Duration::ZERO,
            })),
        }
    }

    // ---- configuration --------------------------------------------------------

    pub fn set_caps(&self, caps: &[&str]) {
        self.st.lock().unwrap().caps = caps.iter().map(|c| c.to_string()).collect();
    }

    pub fn set_mismatch(&self, m: Mismatch) {
        self.st.lock().unwrap().mismatch = m;
    }

    /// The stages every connect reports, in order.
    pub fn set_statuses(&self, statuses: &[ConnectStatus]) {
        self.st.lock().unwrap().statuses = statuses.to_vec();
    }

    pub fn set_connect_delay(&self, d: Duration) {
        self.st.lock().unwrap().connect_delay = d;
    }

    /// The stages before `StartingProxy` (dial, probe, install) take `d`
    /// before it is reported.
    pub fn set_install_delay(&self, d: Duration) {
        self.st.lock().unwrap().install_delay = d;
    }

    /// Refuse connects (the host is unreachable) until turned off.
    pub fn set_refusing(&self, on: bool) {
        self.st.lock().unwrap().refusing = on;
    }

    /// Fail every connect with `err` (e.g. a spawn failure) until cleared.
    pub fn set_connect_error(&self, err: Option<RemoteError>) {
        self.st.lock().unwrap().connect_error = err;
    }

    /// A fresh connect's proxy exits at once with `code` (e.g. 93, the
    /// state dir failed).
    pub fn set_fresh_exit(&self, code: Option<i32>) {
        self.st.lock().unwrap().fresh_exit = code;
    }

    pub fn set_stall_new_links(&self, on: bool) {
        self.st.lock().unwrap().stall_new_links = on;
    }

    /// The daemon reads `cmd` (it counts as applied) and never answers it.
    pub fn hold(&self, cmd: &str) {
        self.st.lock().unwrap().hold.insert(cmd.to_string());
    }

    /// Answer `cmd` normally again.
    pub fn unhold(&self, cmd: &str) {
        self.st.lock().unwrap().hold.remove(cmd);
    }

    /// The next `times` requests for `cmd` panic the daemon.
    pub fn panic_on(&self, cmd: &str, times: usize) {
        self.st.lock().unwrap().panic_on.insert(cmd.to_string(), times);
    }

    /// The next `times` daemons panic on reading the client's `Hello`,
    /// before answering it (a daemon that crashes at startup).
    pub fn panic_on_hello(&self, times: usize) {
        self.st.lock().unwrap().panic_on_hello = times;
    }

    /// The daemon pushes the event `name` with `payload`: buffered for
    /// replay, and written now if a link is up.
    pub fn push_event(&self, name: &str, payload: Value) {
        let mut st = self.st.lock().unwrap();
        let Some(daemon) = st.daemon.as_mut() else { return };
        let env = daemon
            .replay
            .send(Envelope { payload: Some(Payload::Event(Event::new(name, &payload))), ..Default::default() })
            .expect("unbounded");
        write(&st, &env);
    }

    /// The next resync's `Ack` reports `count` events lost while detached.
    pub fn set_lost_events(&self, count: u64) {
        self.st.lock().unwrap().lost_events = count;
    }

    /// Answer a flush with its `Ack` ahead of the resend, as conch-server now
    /// does, instead of behind it.
    pub fn set_ack_first(&self, on: bool) {
        self.st.lock().unwrap().ack_first = on;
    }

    /// Never answer `FlushBufferedMessages` (a live daemon that can't be
    /// resumed) while on.
    pub fn set_ignore_flush(&self, on: bool) {
        self.st.lock().unwrap().ignore_flush = on;
    }

    /// Every `--reconnect` exits with `code` at once while set, the daemon
    /// still running.
    pub fn set_reconnect_exit(&self, code: Option<i32>) {
        self.st.lock().unwrap().reconnect_exit = code;
    }

    // ---- faults -----------------------------------------------------------------

    /// The current link goes silent both ways but stays open.
    pub fn stall_link(&self) {
        if let Some(link) = self.st.lock().unwrap().link.as_mut() {
            link.stalled = true;
        }
    }

    /// The current link drops; its proxy is gone (killed by the host, so
    /// no exit code).
    pub fn sever_link(&self) {
        let mut st = self.st.lock().unwrap();
        end_link(&mut st, None);
    }

    /// Another app's fresh connect under the same identifier: our daemon is
    /// killed and a new one (the other app's) now runs, with `replies`
    /// answers to the other app's requests waiting in its replay buffer. Our
    /// link ends as if the proxy relayed the death.
    pub fn replace_daemon(&self, replies: u32) {
        let mut st = self.st.lock().unwrap();
        end_link(&mut st, Some(EXIT_FORWARDING));
        st.generation += 1;
        let mut daemon = Daemon::new(st.generation);
        for to in 1..=replies {
            let body = serde_json::to_vec(&json!({"cmd": "someone else's", "generation": st.generation})).unwrap();
            daemon
                .replay
                .send(Envelope {
                    responding_to: Some(to),
                    payload: Some(Payload::Response(Response { result: body })),
                    ..Default::default()
                })
                .expect("unbounded");
        }
        daemon.replay.receive(&Envelope { id: replies, ..Default::default() });
        st.daemon = Some(daemon);
    }

    /// `kill -9` the daemon: its session is gone, its link ends with 90.
    pub fn kill_daemon(&self) {
        let mut st = self.st.lock().unwrap();
        st.daemon = None;
        end_link(&mut st, Some(EXIT_SERVER_NOT_RUNNING));
    }

    /// The daemon writes `line` down the current link's log stream, as it
    /// does for its own records and for what its children print.
    pub fn log_line(&self, line: &str) {
        if let Some(link) = self.st.lock().unwrap().link.as_ref() {
            let _ = link.log.send(line.to_string());
        }
    }

    // ---- observations -------------------------------------------------------------

    pub fn connects(&self) -> Vec<ConnectCall> {
        self.st.lock().unwrap().connects.clone()
    }

    pub fn applied(&self) -> Vec<Applied> {
        self.st.lock().unwrap().applied.clone()
    }

    /// Requests daemon `generation` read, in order.
    pub fn applied_in(&self, generation: u32) -> Vec<Applied> {
        self.applied().into_iter().filter(|a| a.generation == generation).collect()
    }

    /// The running daemon's generation (1 for the first), or 0 if none.
    pub fn generation(&self) -> u32 {
        let st = self.st.lock().unwrap();
        st.daemon.as_ref().map_or(0, |d| d.generation)
    }

    /// Frames the daemon read on link `index` (0-based, in connect order).
    pub fn frames_on_link(&self, index: usize) -> Vec<Envelope> {
        self.st.lock().unwrap().link_frames.get(index).cloned().unwrap_or_default()
    }

    /// The next fresh connect takes `d` to reach the host; later ones don't.
    pub fn delay_next_fresh(&self, d: Duration) {
        self.st.lock().unwrap().next_fresh_delay = d;
    }

    /// How many proxies the daemon refused for a lower generation.
    pub fn superseded(&self) -> usize {
        self.st.lock().unwrap().superseded
    }

    pub fn link_count(&self) -> usize {
        self.st.lock().unwrap().link_frames.len()
    }

    /// Every client frame any daemon read, in order.
    pub fn all_frames(&self) -> Vec<Envelope> {
        self.st.lock().unwrap().link_frames.iter().flatten().cloned().collect()
    }

    /// How many daemons panicked on `Hello`.
    pub fn hello_panics(&self) -> usize {
        self.st.lock().unwrap().hello_panics
    }

    /// When each `Ping` arrived.
    pub fn pings(&self) -> Vec<Instant> {
        self.st.lock().unwrap().pings.clone()
    }

    /// The daemon's unacknowledged sends.
    pub fn server_unacked(&self) -> usize {
        self.st.lock().unwrap().daemon.as_ref().map_or(0, |d| d.replay.len())
    }
}

impl Default for FakeHost {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport for FakeHost {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        let Attempt { reconnect, replace, generation, client } = attempt;
        Box::pin(async move {
            let (statuses, delay, install) = {
                let mut st = self.st.lock().unwrap();
                st.connects.push(ConnectCall { at: Instant::now(), reconnect, replace, generation, client });
                let fresh_delay = if reconnect { Duration::ZERO } else { std::mem::take(&mut st.next_fresh_delay) };
                (st.statuses.clone(), st.connect_delay + fresh_delay, st.install_delay)
            };
            let mut installed = install.is_zero();
            for s in statuses {
                if !installed && matches!(s, ConnectStatus::StartingProxy | ConnectStatus::Handshaking) {
                    tokio::time::sleep(install).await;
                    installed = true;
                }
                status.set(s);
            }
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            let mut st = self.st.lock().unwrap();
            if let Some(err) = st.connect_error.clone() {
                return Err(err);
            }
            if st.refusing {
                return Err(RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
                    .with_status(ConnectStatus::Connecting)
                    .with_detail("connection refused"));
            }
            if reconnect {
                if st.daemon.is_none() {
                    return Ok(dead_connection(EXIT_SERVER_NOT_RUNNING));
                }
                if let Some(code) = st.reconnect_exit {
                    return Ok(dead_connection(code));
                }
                if st.daemon.as_ref().is_some_and(|d| generation < d.accepted) {
                    st.superseded += 1;
                    return Ok(dead_connection(EXIT_SUPERSEDED));
                }
            } else {
                if let Some(code) = st.fresh_exit {
                    return Ok(dead_connection(code));
                }
                // A stray of this client's older attempt: a newer one holds
                // the daemon, which it leaves running.
                if st.daemon.as_ref().is_some_and(|d| client != 0 && d.client == client && generation < d.accepted) {
                    st.superseded += 1;
                    return Ok(dead_connection(EXIT_SUPERSEDED));
                }
                let shared = st.daemon.as_ref().is_some_and(|d| d.clients.iter().any(|&c| c != client));
                if shared && !replace {
                    // Another client's daemon: join it as a new session.
                    let daemon = st.daemon.as_mut().unwrap();
                    daemon.replay = ReplayBuffer::new(usize::MAX);
                    daemon.sessions += 1;
                } else {
                    // Zed's fresh connect: kill whatever runs, start anew.
                    st.daemon = None;
                    end_link(&mut st, Some(EXIT_SERVER_NOT_RUNNING));
                    st.generation += 1;
                    st.daemon = Some(Daemon::new(st.generation));
                }
            }
            // The newest connection wins (the coordinator's wave-2 deviation).
            if let Some(daemon) = st.daemon.as_mut() {
                daemon.accepted = daemon.accepted.max(generation);
                daemon.client = client;
                daemon.clients.insert(client);
            }
            end_link(&mut st, Some(EXIT_FORWARDING));
            Ok(open_link(&self.st, &mut st))
        })
    }
}

/// A proxy that exits with `code` before relaying anything.
fn dead_connection(code: i32) -> Connection {
    let (client, _server) = tokio::io::duplex(64);
    Connection { stream: Box::new(client), log: None, exit: Box::pin(async move { Some(code) }) }
}

/// Wire a new link to the running daemon.
fn open_link(shared: &Arc<Mutex<HostState>>, st: &mut HostState) -> Connection {
    let (client_end, server_end) = tokio::io::duplex(1 << 20);
    let (log_client, log_server) = tokio::io::duplex(1 << 16);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let (log_tx, mut log_rx) = mpsc::unbounded_channel::<String>();
    let (close_tx, mut close_rx) = watch::channel(false);
    let (exit_tx, exit_rx) = oneshot::channel::<Option<i32>>();
    let (exit_code_tx, exit_code_rx) = oneshot::channel::<Option<i32>>();

    st.next_link += 1;
    let id = st.next_link;
    st.link_frames.push(Vec::new());
    let index = st.link_frames.len() - 1;
    st.link = Some(Link {
        id,
        index,
        stalled: st.stall_new_links,
        out: out_tx,
        log: log_tx,
        close: close_tx,
        exit: Some(exit_code_tx),
    });

    let (mut read_half, mut write_half) = tokio::io::split(server_end);
    // Frames out; ends (closing the client's read side) when the link does.
    let writer = tokio::spawn(async move {
        while let Some(bytes) = out_rx.recv().await {
            if write_half.write_all(&bytes).await.is_err() {
                break;
            }
        }
        let _ = write_half.shutdown().await;
    });
    // Log lines out, the same way.
    let mut log_server = log_server;
    let log_writer = tokio::spawn(async move {
        while let Some(line) = log_rx.recv().await {
            if log_server.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                break;
            }
        }
        let _ = log_server.shutdown().await;
    });
    // The proxy exits only after its stdout and stderr are drained, so the
    // client always has the whole log (a panic's text) by the exit.
    tokio::spawn(async move {
        let code = exit_code_rx.await.unwrap_or(Some(EXIT_FORWARDING));
        let _ = writer.await;
        let _ = log_writer.await;
        let _ = exit_tx.send(code);
    });
    // Frames in.
    let shared = shared.clone();
    tokio::spawn(async move {
        let mut decoder = FrameDecoder::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = tokio::select! {
                r = read_half.read(&mut buf) => match r { Ok(0) | Err(_) => break, Ok(n) => n },
                _ = close_rx.changed() => return,
            };
            decoder.push(&buf[..n]);
            loop {
                match decoder.next_frame() {
                    Ok(Some(env)) => handle(&shared, id, env),
                    Ok(None) => break,
                    Err(_) => {
                        // The real daemon drops a connection that sends an
                        // unreadable frame.
                        let mut st = shared.lock().unwrap();
                        if st.link.as_ref().is_some_and(|l| l.id == id) {
                            end_link(&mut st, Some(EXIT_FORWARDING));
                        }
                        return;
                    }
                }
            }
        }
        // The client closed its end: the proxy's stdin hit EOF.
        let mut st = shared.lock().unwrap();
        if st.link.as_ref().is_some_and(|l| l.id == id) {
            end_link(&mut st, Some(EXIT_FORWARDING));
        }
    });

    Connection {
        stream: Box::new(client_end),
        log: Some(Box::new(log_client)),
        exit: Box::pin(async move { exit_rx.await.unwrap_or(Some(EXIT_FORWARDING)) }),
    }
}

/// End the current link, if any, with `code` as its proxy's exit status.
fn end_link(st: &mut HostState, code: Option<i32>) {
    if let Some(mut link) = st.link.take() {
        let _ = link.close.send(true);
        if let Some(exit) = link.exit.take() {
            let _ = exit.send(code);
        }
        // Dropping `out` and `log` ends the writers.
    }
}

/// One frame from link `id`, handled as `conch_server::daemon` does.
fn handle(shared: &Arc<Mutex<HostState>>, id: u64, env: Envelope) {
    let mut st = shared.lock().unwrap();
    let Some(link) = st.link.as_ref() else { return };
    if link.id != id || link.stalled {
        return;
    }
    let index = link.index;
    st.link_frames[index].push(env.clone());
    if st.daemon.is_none() {
        return;
    }

    if let Some(Payload::FlushBufferedMessages(flush)) = &env.payload {
        if st.ignore_flush {
            return;
        }
        let ours = st.daemon.as_ref().unwrap().session();
        if !flush.session.is_empty() && flush.session != ours {
            // Another daemon's session: refuse out of sequence, apply
            // nothing, and close, as `conch_server::daemon` does.
            let refusal = Envelope {
                id: 0,
                responding_to: Some(env.id),
                payload: Some(Payload::Ack(Ack { lost_events: 0, session: ours })),
                ..Default::default()
            };
            write(&st, &refusal);
            end_link(&mut st, Some(EXIT_FORWARDING));
            return;
        }
        let lost_events = std::mem::take(&mut st.lost_events);
        let ack_first = st.ack_first;
        let daemon = st.daemon.as_mut().unwrap();
        daemon.replay.receive(&Envelope { id: 0, ack_id: env.ack_id, ..Default::default() });
        let ack = Payload::Ack(Ack { lost_events, ..Default::default() });
        if ack_first {
            // Today's daemon: the Ack takes the next id, ahead of the resend.
            let ack = Envelope { responding_to: Some(env.id), payload: Some(ack), ..Default::default() };
            for out in daemon.replay.flush_with_first(ack) {
                write(&st, &out);
            }
        } else {
            for resend in daemon.replay.flush() {
                write(&st, &resend);
            }
            reply(&mut st, env.id, ack);
        }
        return;
    }
    if st.daemon.as_mut().unwrap().replay.receive(&env) == Receipt::Duplicate {
        return;
    }
    let generation = st.daemon.as_ref().unwrap().generation;
    match env.payload {
        Some(Payload::Hello(_)) => {
            if st.panic_on_hello > 0 {
                st.panic_on_hello -= 1;
                st.hello_panics += 1;
                crash(&mut st, "thread 'main' panicked at crates/conch-server/src/daemon.rs:1:1:\ninjected fault: panic@hello");
                return;
            }
            let stale = match st.mismatch {
                Mismatch::None => false,
                Mismatch::FirstDaemon => generation == 1,
                Mismatch::Always => true,
            };
            let proto = if stale { PROTO_VERSION + 1 } else { PROTO_VERSION };
            let session = st.daemon.as_ref().unwrap().session();
            let hello = Hello { proto, build: FAKE_BUILD.into(), caps: st.caps.clone(), session };
            reply(&mut st, env.id, Payload::Hello(hello));
        }
        Some(Payload::Ping(_)) => {
            st.pings.push(Instant::now());
            reply(&mut st, env.id, Payload::Ack(Ack::default()));
        }
        Some(Payload::Request(req)) => {
            let args: Value = serde_json::from_slice(&req.args).unwrap_or(Value::Null);
            st.applied.push(Applied { generation, id: env.id, cmd: req.cmd.clone(), args: args.clone() });
            if let Some(left) = st.panic_on.get_mut(&req.cmd).filter(|n| **n > 0) {
                *left -= 1;
                let text = format!(
                    "thread 'main' panicked at crates/conch-server/src/daemon.rs:1:1:\ninjected fault: panic@{}",
                    req.cmd
                );
                crash(&mut st, &text);
                return;
            }
            if st.hold.contains(&req.cmd) {
                return;
            }
            let result = json!({ "cmd": req.cmd, "args": args, "generation": generation });
            if req.cmd.starts_with("fail") {
                let message = format!("{} failed", req.cmd);
                reply(&mut st, env.id, Payload::Error(ErrorPayload { message, ..Default::default() }));
            } else if req.cmd == "big" {
                let n = args.get("bytes").and_then(Value::as_u64).unwrap_or(0) as usize;
                let body = serde_json::to_vec(&json!({ "cmd": "big", "data": "x".repeat(n) })).unwrap();
                reply(&mut st, env.id, Payload::Response(Response { result: body }));
            } else if req.cmd == "slow" {
                let ms = args.get("ms").and_then(Value::as_u64).unwrap_or(0);
                let shared = shared.clone();
                let to = env.id;
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    let mut st = shared.lock().unwrap();
                    if st.daemon.as_ref().is_some_and(|d| d.generation == generation) {
                        let body = serde_json::to_vec(&result).unwrap();
                        reply(&mut st, to, Payload::Response(Response { result: body }));
                    }
                });
            } else {
                let body = serde_json::to_vec(&result).unwrap();
                reply(&mut st, env.id, Payload::Response(Response { result: body }));
            }
        }
        _ => {}
    }
}

/// The daemon panics: `text` goes down the log stream, then it dies and its
/// link ends with 90.
fn crash(st: &mut HostState, text: &str) {
    if let Some(link) = st.link.as_ref() {
        let _ = link.log.send(text.to_string());
    }
    st.daemon = None;
    end_link(st, Some(EXIT_SERVER_NOT_RUNNING));
}

/// Buffer a reply to `to` and send it on the current link, if it carries
/// anything.
fn reply(st: &mut HostState, to: u32, payload: Payload) {
    let Some(daemon) = st.daemon.as_mut() else { return };
    let env = daemon
        .replay
        .send(Envelope { responding_to: Some(to), payload: Some(payload), ..Default::default() })
        .expect("unbounded");
    write(st, &env);
}

fn write(st: &HostState, env: &Envelope) {
    if let Some(link) = st.link.as_ref().filter(|l| !l.stalled) {
        let _ = link.out.send(encode_frame(env).expect("encodable"));
    }
}
