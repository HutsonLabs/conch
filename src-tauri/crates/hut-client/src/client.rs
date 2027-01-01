// `RemoteClient`: one workspace's session with conch-server.
//
// Connect: the transport starts a fresh proxy, the client sends its `Hello`
// and requires the server's `proto` to match exactly (a mismatch restarts
// the daemon once, then is a `Bug`), and the negotiated caps are the ones
// both sides have. The initial connect gives up 60 s after the server starts
// (Zed's bound); installing it before that has limits of its own.
//
// Session: every request gets the next envelope id and resolves when an
// envelope with `responding_to` = that id arrives. Every send carries
// `ack_id` = the highest id received, so each side trims its replay buffer.
// A `Ping` goes out after 5 s of silence and must be answered within 5 s;
// five misses in a row (three while the app is in front, `set_foreground`),
// or the stream ending, start a reconnect. A stream of
// events is acknowledged (with a `Ping`) within 5 s of its first unacked
// event, and after every 256 envelopes, even though its traffic keeps the
// heartbeat quiet: the daemon holds whatever is unacked. What the
// server says unasked (an `Event`: a watcher's change, diagnostics, a status
// snapshot, a shell's output) goes to the event sink (below) as it arrives, once each
// and in order, whether live or replayed by a resync.
//
// Reconnect (Zed's): up to 3 attempts with `proxy --reconnect`, each followed
// by `FlushBufferedMessages` and a resend of everything unacknowledged. The
// flush's `Ack` counts the events the daemon had to drop while nobody was
// attached (ours, not Zed's), reported as `EventsLost` so the app re-reads
// what they would have said. The flush names the daemon session the `Hello`
// reported; a daemon holding another (ours was replaced under the
// identifier) refuses it before applying anything, and the attempt goes on
// as for a daemon that is gone: a restart, never a merged sequence.
// Requests made meanwhile are queued, not failed. When the attempts run out
// the workspace is `Disconnected`: queued and new requests fail with one
// grouped incident, and a background retry (30 s doubling to 5 min, reset by
// `on_wake`/`on_network_change`) keeps trying. Each attempt is bounded at
// every step (the transport's connect, the flush, the `Hello`), so a host
// that went to sleep mid-handshake cannot hold a round at one attempt.
// Requests already sent are
// settled then too (reads fail, mutations come back `Unverified`), so a later
// resume of the same daemon must not run them: the flush resends their ids as
// `Ping`s, keeping the sequence whole while executing nothing.
//
// A resume after the workspace was `Disconnected` also replays the registry
// into the same daemon: registrations made meanwhile never reached it.
//
// A daemon that is alive but can't be resumed (it never answers the flush,
// or the proxy keeps exiting non-90) is given up on after two such resumes
// in a row, or a round that ended after one: the next attempt starts a
// fresh daemon, as an app restart would. Restart server (`restart`) asks for
// that by hand, and Retry on a `Connected` link drops it for a new one.
//
// Daemon restart (the plan's, not Zed's): if `--reconnect` finds no daemon,
// the client starts a fresh one, replays the rehydration registry into it,
// resends unacknowledged reads, and hands every unacknowledged mutation back
// as `Outcome::Unverified` for the caller to check. An intent the fresh
// daemon rejects, or that cannot be sent, is reported, never dropped. A
// crash is a daemon death with its panic record in the log stream, whether
// it died in a session or before answering `Hello` (on any connect). Three
// crashes in 5 min trip the breaker, which stops with a `Bug` carrying the
// panic text.
//
// Events: what the server pushes unasked (`Event` envelopes) goes to the
// sink the caller set (`set_event_sink`), or without one to subscribers as
// `ClientEvent::ServerEvent`, once each: replayed envelopes are
// deduplicated like every other, so a resync never repeats a shell's output.
//
// Shape: `RemoteClient` is a handle on shared state behind one mutex. Each
// link (one proxy) has a reader task (frames in, plus the heartbeat tick), a
// writer task (frames out), and a log task (the daemon's stderr lines). One
// supervisor task per client owns the lifecycle after the initial connect:
// it waits for the link to end, runs reconnect rounds, and sleeps out the
// background retry. Requests never go through the supervisor: they are
// stamped and written directly while the link is live, and queued unstamped
// otherwise, so a queued request is never written to a link that turns out
// to be dead and its id always follows whatever the new session sent first.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use hut_proto::codec::{encode_frame, FrameDecoder, MAX_FRAME_LEN};
use hut_proto::envelope::{FlushBufferedMessages, Payload, Ping, Request};
use hut_proto::heartbeat::{
    Heartbeat, HeartbeatAction, Link, LinkState, FOREGROUND_MISSED_HEARTBEATS, HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT,
    INITIAL_CONNECT_TIMEOUT, MAX_MISSED_HEARTBEATS,
};
use hut_proto::hello::{negotiate, Hello, Negotiated, PROTO_VERSION};
use hut_proto::proxy_exit::{remote_error_for_exit, ProxyExit};
use hut_proto::recovery::{
    after_daemon_restart, classify, BackgroundRetry, CrashAction, CrashBreaker, HandshakeAction, HandshakeRecovery,
    IncidentLog, RequestClass, Unacked, BACKGROUND_RETRY_INITIAL,
};
use hut_proto::replay::{Receipt, ReplayBuffer};
use hut_proto::{ConnectStatus, Envelope, Kind, Remedy, RemoteError, Stage};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior};

use crate::transport::{Attempt, BoxFuture, ByteStream, Connection, StatusSink, Transport};

/// Every cap the app can use, in the order it prefers them. `term` carries
/// holder panes only (src-tauri/src/remote/term.rs): a legacy (pre-holder) pane keeps its
/// own SSH channel whatever is negotiated. `layout` is the host's
/// per-project layout document (#58, src-tauri/src/remote/session.rs relays
/// its `layout.changed`; ui/src/hostLayoutSync.js applies it). `mods` is
/// what a pane's Claude Code mods report (hut_proto::mods). `jj` is
/// offered only by a host with a usable jj (hut_core::vcs), `update` only by
/// This Mac's own server (hut_proto::update).
const APP_CAPS: [&str; 11] =
    ["fs", "search", "git", "watch", "lsp", "agents", "term", "layout", "mods", "update", "jj"];

/// Default `ClientConfig::request_timeout`: how long a request may go
/// unanswered on a live link before its caller gets a `TimedOut` (#4). The
/// heartbeat can't catch a hung handler: the daemon answers pings on its
/// main loop and runs each request on a thread of its own, so a request
/// stuck on a stale NFS `stat` or a lock never fails the link.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Request timeouts in a row, with nothing answered in between, after which
/// the daemon is taken for wedged: its heartbeat is fine but its handlers
/// are stuck, and only a fresh daemon frees them (#4). From then on a
/// timeout's error names `Remedy::RestartServer` rather than Retry, which
/// would resume the same daemon.
pub const WEDGED_TIMEOUTS: u32 = 3;

/// Default `ClientConfig::long_request_timeout`, for [`LONG_COMMANDS`].
pub const LONG_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);

/// Commands that may rightly take longer than [`REQUEST_TIMEOUT`]: a
/// search over a large tree, a language server's install, a copy-in of
/// dropped files, git's network operations and hooks, a worktree checkout.
pub const LONG_COMMANDS: [&str; 12] = [
    "content_search",
    "fs_search",
    "lsp_install_start",
    "fs_copy_in",
    "git_fetch",
    "git_pull",
    "git_push",
    "git_commit",
    "git_checkout",
    "create_worktree",
    "remove_worktree",
    // Downloads the release it updates to.
    hut_proto::update::UPDATE,
];

/// How long a request may be outstanding before the log says so, once per
/// request, with its command, wire id and age (#17): a request that hangs
/// for 30 s and then times out left no trace of what it was waiting on
/// until then, and one that is answered at 25 s left none at all.
pub const SLOW_REQUEST: Duration = Duration::from_secs(10);

/// Default `ClientConfig::replay_capacity`. The server acknowledges every
/// envelope it reads, so only a link that is down for a long time with a
/// busy client gets anywhere near it.
const REPLAY_CAPACITY: usize = 10_000;

/// Envelopes received without acknowledging them before the client sends
/// an acknowledgement on its own (a `Ping`): the daemon keeps everything it
/// sent until it is acked, and a busy stream (a shell's output, a watcher)
/// keeps the heartbeat from ever pinging.
const ACK_EVERY: u32 = 256;

/// Events a slow subscriber may fall behind by. A fresh daemon's log backlog
/// arrives as a burst of `ServerLog` lines.
const EVENT_CAPACITY: usize = 4096;

/// How often the reader polls the heartbeat. `Heartbeat` is a pure machine
/// with no "next deadline" getter, so it is polled; 100 ms keeps pings
/// within a tick of Zed's 5 s.
const HEARTBEAT_TICK: Duration = Duration::from_millis(100);

/// How long a reconnect attempt waits for the transport to hand over a
/// running proxy by default (`Timing::reconnect_timeout`): the
/// `ConnectTimeout=30` Zed gives ssh. The initial connect has its own
/// overall 60 s instead.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// The initial connect's bound before the server starts: the dial, the probe
/// and the install, whose steps have limits of their own (a stalled transfer
/// fails by itself). Zed's 60 s (`INITIAL_CONNECT_TIMEOUT`) starts only at
/// `StartingProxy`, as its `wait_for_remote_started` does, since a first
/// install on a slow uplink, or an upload after a host could not download,
/// can take longer; this only keeps a transport that never reports a stage
/// from holding the connect forever.
const INSTALL_LIMIT: Duration = Duration::from_secs(600);

/// How long a fresh daemon may take to answer `Hello` during a reconnect
/// attempt: longer than the proxy's 10 s wait for a new daemon's sockets.
/// The initial connect has its own overall 60 s instead.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a connect abandoned at its attempt's deadline may run on in the
/// background before it is dropped where it stands (`Shared::open`).
///
/// An abandoned `--reconnect` can still start its proxy on the host late,
/// after the attempt that replaced it is attached, and arrival order there
/// would make it the "newest" connection, displacing the live link (#15).
/// So every proxy start carries the attempt's generation (`Inner::attempts`,
/// `proxy --generation`), and the daemon refuses a proxy below the highest
/// generation it has accepted: the stray exits `ProxyExit::Superseded`
/// without the live link noticing, and its `Connection` is dropped here as
/// soon as its connect finishes. An abandoned fresh connect would kill the
/// daemon instead of connecting to it, so every proxy also carries this
/// client's random id (`Shared::id`, `proxy --client`): the daemon records
/// the id and generation it last accepted, and a fresh proxy that finds its
/// own id there with a higher generation leaves the daemon alone and exits
/// `Superseded` too. Restart server and the fresh-session fallback are new
/// attempts, numbered higher, so they are never taken for strays.
///
/// The flags cost no compatibility: the server installed on a host is
/// always this app's exact version (a new app installs its own, under its
/// own daemon identifier: one per host account × version), and the socket
/// opener already ties proxy and daemon to one build.
///
/// A second app's (an iPad's, or this one restarted) first attempt never
/// has to outrank this one's hundredth: it has another client id, and the
/// daemon keeps generations per client. Its fresh connect attaches to the
/// daemon as a session of its own (#54) rather than replacing it; only a
/// `replace` attempt (Restart server, or a join that didn't work) does,
/// and the other clients then resume, are refused, and start afresh.
const ABANDONED_CONNECT_WAIT: Duration = Duration::from_secs(30);

/// How long a closed link's proxy gets to exit and finish its log stream
/// (the proxy waits up to 1 s for a dying daemon, then up to 1 s for its
/// last words).
const EXIT_WAIT: Duration = Duration::from_secs(3);

/// The most of a frame written at once; a larger frame's chunks each count
/// as traffic (`write_frames`).
const OUT_CHUNK: usize = 64 * 1024;

/// Resume attempts in a row that reached a proxy and still failed (no
/// answer to the flush, or the proxy exited anything but 90) before the
/// next attempt starts a fresh daemon instead (#5). The daemon is alive but
/// can't be resumed: wedged, or not ours to reach. Two, so a round of three
/// still ends on a fresh attempt.
const RESUME_FAILURES_BEFORE_FRESH: u32 = 2;

/// The `FlushBufferedMessages` id. The flush is a control message outside
/// the sequence: the daemon only reads its `ack_id` and answers it with an
/// `Ack` responding to this id, and 0 never names a real message.
const FLUSH_ID: u32 = 0;

/// Upper bound on an `Envelope`'s bytes besides a request's cmd and args
/// (ids, tags, and length varints), for refusing a request too large to
/// frame before it takes an id.
const ENVELOPE_OVERHEAD: usize = 64;

/// How the daemon's panic hook starts its record (Rust's `thread '<name>'
/// panicked at <location>:`), written down the log stream just before the
/// process exits. Only a line that starts with it (after the record's
/// timestamp and `ERROR` level) is the daemon's own panic; the same words
/// anywhere else are some child's output the daemon relayed.
const PANIC_RECORD_START: &str = "thread '";
const PANIC_RECORD_AT: &str = "' panicked at ";

/// The level the panic hook logs at.
const PANIC_LEVEL: &str = "ERROR";

/// Most panic text kept for the breaker's error.
const PANIC_TEXT_MAX: usize = 4096;

/// How a client identifies itself and what it asks for.
#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// The workspace this session serves: the key incidents are grouped by.
    pub workspace: String,
    /// Our `Hello`: this build's `PROTO_VERSION`, version, and caps.
    pub hello: Hello,
    /// Most unacknowledged envelopes the client buffers for replay.
    pub replay_capacity: usize,
    /// The recovery timers.
    pub timing: Timing,
    /// How long `request` lets a command go unanswered on a live link
    /// (`deadline_for`).
    pub request_timeout: Duration,
    /// The same for [`LONG_COMMANDS`].
    pub long_request_timeout: Duration,
    /// Whether daemon log lines also go out as `ClientEvent::ServerLog`
    /// (the default). They always go to `subscribe_logs`. A fresh daemon's
    /// log backlog is a burst that can push a `State` change out of a slow
    /// subscriber's window (#16); an app that reads the log through
    /// `subscribe_logs` turns this off so it never can.
    pub server_log_events: bool,
}

/// The timers of heartbeat and reconnect. The defaults are Zed's (and the
/// plan's background retry); only tests that walk a real link through a
/// cut, and must see it noticed and recovered in seconds, change them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    /// Silence before a `Ping` goes out (Zed: 5 s).
    pub heartbeat_interval: Duration,
    /// How long a `Ping`, and a reconnect's `FlushBufferedMessages`, may go
    /// unanswered (Zed: 5 s, its `resync(HEARTBEAT_TIMEOUT)`).
    pub heartbeat_timeout: Duration,
    /// How long one reconnect attempt waits for the transport to hand over a
    /// running proxy (Zed's ssh `ConnectTimeout=30`).
    pub reconnect_timeout: Duration,
    /// The first background retry after a round of attempts ran out (30 s,
    /// doubling to 5 min).
    pub background_retry: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            heartbeat_interval: HEARTBEAT_INTERVAL,
            heartbeat_timeout: HEARTBEAT_TIMEOUT,
            reconnect_timeout: CONNECT_TIMEOUT,
            background_retry: BACKGROUND_RETRY_INITIAL,
        }
    }
}

impl ClientConfig {
    /// This build's hello (`PROTO_VERSION`, the crate version, every cap
    /// the app can use) for `workspace`.
    pub fn new(workspace: impl Into<String>) -> Self {
        Self {
            workspace: workspace.into(),
            hello: Hello {
                proto: PROTO_VERSION,
                build: env!("CARGO_PKG_VERSION").to_string(),
                caps: APP_CAPS.iter().map(|c| c.to_string()).collect(),
                session: String::new(),
            },
            replay_capacity: REPLAY_CAPACITY,
            timing: Timing::default(),
            request_timeout: REQUEST_TIMEOUT,
            long_request_timeout: LONG_REQUEST_TIMEOUT,
            server_log_events: true,
        }
    }

    /// The deadline `request` gives `cmd`: `long_request_timeout` for
    /// [`LONG_COMMANDS`], `request_timeout` for everything else. A caller
    /// that knows better passes its own to `request_with_deadline`.
    pub fn deadline_for(&self, cmd: &str) -> Option<Duration> {
        if LONG_COMMANDS.contains(&cmd) {
            Some(self.long_request_timeout)
        } else {
            Some(self.request_timeout)
        }
    }
}

/// What a client reports to the UI, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientEvent {
    /// A connection-UI stage started (Zed's `set_status`), including those
    /// the transport reports.
    Status(ConnectStatus),
    /// The workspace chip's state changed.
    State(LinkState),
    /// A reconnect resumed the same daemon session.
    Reconnected,
    /// The daemon was gone and a fresh one now serves the workspace; the
    /// user sees one "server restarted" note. `rehydrated` intents were sent
    /// to it (those that could not be sent are not counted).
    ServerRestarted { rehydrated: usize },
    /// An intent did not come back after a daemon restart: the fresh daemon
    /// rejected its request, or the request could not be sent. The intent
    /// stays recorded; its owner decides what to do (reopen, tell the user).
    RehydrationFailed { key: String, message: String },
    /// A new incident to show: one per workspace per incident, never one per
    /// failed request.
    Incident(RemoteError),
    /// A line from the daemon's log stream.
    ServerLog(String),
    /// Something the server pushed unasked (an `Event` envelope): the app's
    /// own event name and JSON payload (`fs://changed`, `lsp://diagnostics`,
    /// `git://status`, `lsp://install`, …), exactly as sent, once
    /// each and in the order the server sent them, for the app to re-emit
    /// verbatim. Only while no event sink is set (`set_event_sink`).
    ServerEvent { name: String, payload: Value },
    /// A resync found that the server dropped `count` events while no client
    /// was attached (the flush `Ack`'s `lost_events`): whatever they would
    /// have said must be re-read. Only reported when `count` > 0.
    EventsLost { count: u64 },
    /// A request went unanswered past its deadline on a live link, and its
    /// caller got `RequestError::TimedOut`. `consecutive` counts the
    /// timeouts since the daemon last answered anything: a link whose
    /// heartbeat is fine but whose requests all time out has a wedged
    /// daemon, which only `RemoteClient::restart` (Restart server) clears.
    RequestTimedOut { cmd: String, after: Duration, consecutive: u32 },
}

/// A request still awaiting its answer (`RemoteClient::outstanding`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutstandingRequest {
    pub cmd: String,
    /// Its envelope id in the current daemon session; `None` while it is
    /// queued (made while not live), or caught in a restart that has not
    /// resent it yet.
    pub wire_id: Option<u32>,
    /// Since the caller made it.
    pub age: Duration,
}

/// A request's successful result.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The server answered: the command's JSON result.
    Done(Value),
    /// A mutation was in flight when its daemon died, or when the workspace
    /// went `Disconnected`. It may or may not have taken effect, and it is
    /// never resent: the caller checks (stat, hash, agent dir) before
    /// offering a retry.
    Unverified { cmd: String, args: Value },
}

/// Why a request produced no outcome.
#[derive(Debug, Clone, PartialEq)]
pub enum RequestError {
    /// The command failed: the server ran it and sent an `ErrorPayload`, or
    /// the client could not send it at all (too large for one frame, or the
    /// replay buffer is full).
    Remote { message: String },
    /// The workspace is `Disconnected`, and the request did not run (a read
    /// may have, but its answer is lost). Every request failed by the same
    /// incident carries the same `incident` number.
    Disconnected { incident: u64, error: RemoteError },
    /// The daemon did not answer within the request's deadline while the
    /// link was up (`Transient`, `Retry`; the detail names the command and
    /// the deadline). It reached the daemon and may still be running there,
    /// so a mutation may or may not take effect; its late answer is
    /// dropped, and a resume never runs it again.
    TimedOut { error: RemoteError },
}

/// Something the client asked the daemon to hold open (an LSP document, a
/// watch), recorded so a fresh daemon can be given it again. Opaque
/// to the client: `key` names it for `forget_intent`, and the rehydrator
/// turns it back into a request.
#[derive(Debug, Clone, PartialEq)]
pub struct Intent {
    pub key: String,
    pub kind: String,
    pub payload: Value,
}

/// Turns an intent into the request (`cmd`, `args`) that re-establishes it.
pub type Rehydrator = Arc<dyn Fn(&Intent) -> (String, Value) + Send + Sync>;

/// Where the server's pushed events go (`fs://changed`, `lsp://diagnostics`,
/// `git://status`, ...): the event's name and JSON payload, each once, in
/// the order the daemon sent them. A sink rather than a `ClientEvent`: a
/// language server's diagnostics can outpace any bounded channel, and a
/// lagging subscriber must never lose the chip's state changes to it.
///
/// It runs on a thread of its own, never on the link's reader (#13): the
/// reader also runs the heartbeat, so a sink that blocked would stall it,
/// and one that panicked would end it without a word, leaving the link
/// `Connected` with nothing reading. A panic drops that one event (it is
/// logged) and the sink goes on with the next. Events still reach it once
/// each and in order; a request's answer may overtake an event the daemon
/// sent before it.
pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// A rehydrator's request for the intent `key`.
struct Rehydration {
    key: String,
    cmd: String,
    args: Value,
}

/// One workspace's connection to conch-server.
pub struct RemoteClient {
    shared: Arc<Shared>,
}

impl RemoteClient {
    /// A client that has not connected yet; `subscribe` before `connect` to
    /// see every stage.
    pub fn new(transport: Arc<dyn Transport>, config: ClientConfig) -> Self {
        let (events, _) = broadcast::channel(EVENT_CAPACITY);
        let (logs, _) = broadcast::channel(EVENT_CAPACITY);
        let inner = Inner::new(config.replay_capacity);
        Self {
            shared: Arc::new(Shared {
                transport,
                config,
                epoch: Instant::now(),
                events,
                logs,
                wake: Notify::new(),
                restarts: watch::Sender::new(0),
                id: client_id(),
                inner: Mutex::new(inner),
            }),
        }
    }

    /// Events from now on. A subscriber that falls behind gets `Lagged` and
    /// has lost events, possibly a `State`: it re-reads `state()` and
    /// `error()`, which are always current.
    pub fn subscribe(&self) -> broadcast::Receiver<ClientEvent> {
        self.shared.events.subscribe()
    }

    /// The daemon's log lines from now on, on a channel of their own, so a
    /// burst of them can never cost a subscriber a state change
    /// (`ClientConfig::server_log_events`).
    pub fn subscribe_logs(&self) -> broadcast::Receiver<String> {
        self.shared.logs.subscribe()
    }

    /// The initial connect and handshake. On failure the workspace is
    /// `Disconnected` with the returned error. A `Transient` failure is
    /// retried in the background (30 s, doubling to 5 min, sooner on a wake
    /// or network change), each round a fresh first connect; the workspace
    /// then reports `Reconnecting` and `Connected` like a lost link. Calling
    /// `connect` again replaces that retry.
    pub async fn connect(&self) -> Result<Negotiated, RemoteError> {
        let s = &self.shared;
        tracing::info!(workspace = %s.config.workspace, "initial connect");
        {
            let mut i = s.lock();
            // A first connect made again (by the app, after one failed)
            // replaces the background retry that failure started, so the
            // two never race for the link.
            if let Some(supervisor) = i.supervisor.take() {
                supervisor.abort();
            }
            i.link = Link::new(s.now());
            i.last_status = None;
            s.sync_state(&mut i);
        }
        match s.bounded_first_session().await {
            Ok(Ok((ends, negotiated))) => {
                {
                    let mut i = s.lock();
                    s.start_session(&mut i, Vec::new());
                    i.link.on_connected();
                    s.sync_state(&mut i);
                    // A first connect made again (Retry, a wake) after an
                    // earlier one failed ends that incident, as `recovered`
                    // does: the next outage is a new one, with its own error.
                    i.incidents.resolve(&s.config.workspace);
                    i.incident = None;
                    i.background = None;
                    i.retry_now = false;
                    // A new daemon: it has nothing of the registry to miss.
                    i.intents_unsent = false;
                }
                s.spawn_supervisor(Phase::Connected(ends));
                Ok(negotiated)
            }
            // A first crash can't trip the breaker, but it is counted.
            Ok(Err(Failure::Attempt(err))) => Err(s.initial_connect_failed(err, false)),
            // A first connect made again by hand (after an earlier one
            // failed) can trip it. The trip ends the incident those failures
            // opened, as in `recover`: the Bug must be what is shown.
            Ok(Err(Failure::Trip(err))) => {
                s.lock().incidents.resolve(&s.config.workspace);
                Err(s.initial_connect_failed(err, true))
            }
            // Only a resume gives way to Restart server, and a first
            // connect never resumes; were one to, it is a failed connect
            // that a Retry repeats.
            Ok(Err(Failure::Restarted)) => {
                let err = RemoteError::new(Stage::Session, Kind::Transient, Remedy::Retry)
                    .with_detail("the connect was abandoned for Restart server");
                Err(s.initial_connect_failed(err, false))
            }
            Err(limit) => {
                s.teardown().await;
                let showing = s.lock().last_status;
                Err(s.initial_connect_failed(gave_up(showing, limit), false))
            }
        }
    }

    /// The workspace chip's state.
    pub fn state(&self) -> LinkState {
        self.shared.lock().link.state()
    }

    /// Why the workspace is `Disconnected`, if it is.
    pub fn error(&self) -> Option<RemoteError> {
        self.shared.lock().link.error().cloned()
    }

    /// The last successful handshake.
    pub fn negotiated(&self) -> Option<Negotiated> {
        self.shared.lock().negotiated.clone()
    }

    /// Run `cmd` on the server. Queued while reconnecting; fails at once
    /// (with the open incident) while disconnected. Times out after the
    /// command's default deadline (`ClientConfig::deadline_for`).
    pub async fn request(&self, cmd: &str, args: Value) -> Result<Outcome, RequestError> {
        let deadline = self.shared.config.deadline_for(cmd);
        self.request_with_deadline(cmd, args, deadline).await
    }

    /// `request` with the caller's own deadline; `None` waits for as long
    /// as the link lives. The deadline counts only while the request is out
    /// on a live link: one queued, or caught in a reconnect, waits a whole
    /// deadline again once it is, since the reconnect round has bounds of
    /// its own. On `TimedOut` the request is forgotten: its late answer is
    /// dropped and a resume resends its id as a `Ping`.
    pub async fn request_with_deadline(
        &self,
        cmd: &str,
        args: Value,
        deadline: Option<Duration>,
    ) -> Result<Outcome, RequestError> {
        let s = &self.shared;
        let (key, mut answer) = {
            let mut i = s.lock();
            if i.closed || i.link.state() == LinkState::Disconnected {
                return Err(i.disconnected_error());
            }
            let key = i.next_key;
            i.next_key += 1;
            let (tx, rx) = oneshot::channel();
            let made = s.now();
            i.pending.insert(key, Pending { cmd: cmd.to_string(), args, tx, made, slow_logged: false });
            if i.live {
                i.stamp(key);
            } else {
                i.queue.push_back(key);
            }
            (key, rx)
        };
        // The sender only goes away unanswered when the client is dropped.
        let Some(limit) = deadline else { return answer.await.unwrap_or_else(|_| Err(closed_error())) };
        loop {
            match tokio::time::timeout(limit, &mut answer).await {
                Ok(result) => return result.unwrap_or_else(|_| Err(closed_error())),
                Err(_elapsed) => {
                    if let Some(err) = s.expire(key, limit) {
                        return Err(err);
                    }
                }
            }
        }
    }

    /// Requests that timed out since the daemon last answered one: the app
    /// escalates (Restart server) when they keep coming.
    pub fn request_timeouts(&self) -> u32 {
        self.shared.lock().timeouts
    }

    /// Every request awaiting its answer, oldest first: what "Copy
    /// diagnostics" lists, so a report says what the client was waiting on
    /// and for how long, not just how many (#17).
    pub fn outstanding(&self) -> Vec<OutstandingRequest> {
        let s = &self.shared;
        let i = s.lock();
        let now = s.now();
        let wire: HashMap<u64, u32> = i.by_wire.iter().map(|(id, key)| (*key, *id)).collect();
        let mut out: Vec<(u64, OutstandingRequest)> = i
            .pending
            .iter()
            .map(|(key, p)| {
                let age = now.saturating_sub(p.made);
                (*key, OutstandingRequest { cmd: p.cmd.clone(), wire_id: wire.get(key).copied(), age })
            })
            .collect();
        // Keys are handed out in order, so they sort oldest first.
        out.sort_unstable_by_key(|(key, _)| *key);
        out.into_iter().map(|(_, r)| r).collect()
    }

    /// Envelopes sent and not yet acknowledged by the server.
    pub fn unacked(&self) -> usize {
        self.shared.lock().replay.len()
    }

    /// The Mac woke from sleep: restart the reconnect budget, or retry now
    /// if disconnected, and reset the background backoff. A `Connected`
    /// link is pinged at once and reconnected if that one ping goes
    /// unanswered for `heartbeat_timeout`.
    pub fn on_wake(&self) {
        let s = &self.shared;
        {
            let mut i = s.lock();
            let now = s.now();
            i.link.on_wake();
            if let Some(background) = i.background.as_mut() {
                background.on_wake(now);
            }
            s.retry_transient(&mut i);
            s.probe_link(&mut i, "wake");
            s.sync_state(&mut i);
        }
        s.wake.notify_one();
    }

    /// Network reachability changed: same as a wake.
    pub fn on_network_change(&self) {
        let s = &self.shared;
        {
            let mut i = s.lock();
            let now = s.now();
            i.link.on_network_change();
            if let Some(background) = i.background.as_mut() {
                background.on_network_change(now);
            }
            s.retry_transient(&mut i);
            s.probe_link(&mut i, "network change");
            s.sync_state(&mut i);
        }
        s.wake.notify_one();
    }

    /// The app came to the front (`true`) or went behind (`false`) (#14).
    /// In front, the heartbeat gives up on a silent link after
    /// [`FOREGROUND_MISSED_HEARTBEATS`] misses (~30 s) instead of Zed's five
    /// (~50 s): a half-open link is then someone looking at a workspace that
    /// answers nothing, and the sooner it reconnects the better. Behind,
    /// nobody is waiting, and a wake or a network change probes the link
    /// anyway. Applies to the live link at once (misses already counted
    /// count against the new limit) and to every link after it.
    pub fn set_foreground(&self, foreground: bool) {
        let mut i = self.shared.lock();
        if i.foreground == foreground {
            return;
        }
        i.foreground = foreground;
        let max = i.max_missed();
        if let Some(heartbeat) = i.heartbeat.as_mut() {
            heartbeat.set_max_missed(max);
        }
    }

    /// The user pressed Retry: a new round of reconnect attempts now. On a
    /// `Connected` link too (#4): the heartbeat can be fine while requests
    /// hang, and a Retry that did nothing there left only an app restart.
    /// That link is dropped and resumed on a new one.
    pub fn retry(&self) {
        self.shared.force_round(End::Retry);
    }

    /// Restart server: what an app restart does, without one. The next
    /// attempt starts a fresh daemon (killing the running one, even one
    /// other clients share: `Attempt::replace`; they recover through their
    /// own reconnect, and holders keep every shell) instead of resuming it: reads it never answered are resent, mutations come back
    /// `Unverified`, and the registry is replayed. From `Connected` the link
    /// is dropped for it at once; a resume attempt in flight is abandoned
    /// for a fresh one at once (a fresh one in flight just goes on);
    /// `Disconnected` starts it now. Nothing while the first connect runs
    /// (which is fresh anyway).
    pub fn restart(&self) {
        let s = &self.shared;
        {
            let mut i = s.lock();
            if i.link.state() != LinkState::Connecting {
                tracing::warn!(workspace = %s.config.workspace, "restart server requested");
                i.established = false;
            }
            i.replace_next = true;
        }
        s.restarts.send_modify(|n| *n += 1);
        s.force_round(End::Restart);
    }

    /// Record something to replay into a fresh daemon; replaces an intent
    /// with the same key, in its place. Answers the one it replaced.
    pub fn record_intent(&self, intent: Intent) -> Option<Intent> {
        let mut i = self.shared.lock();
        match i.intents.iter_mut().find(|existing| existing.key == intent.key) {
            Some(existing) => Some(std::mem::replace(existing, intent)),
            None => {
                i.intents.push(intent);
                None
            }
        }
    }

    /// Stop replaying the intent `key` (the document closed, the watch
    /// ended). Answers the one forgotten.
    pub fn forget_intent(&self, key: &str) -> Option<Intent> {
        let mut i = self.shared.lock();
        let at = i.intents.iter().position(|intent| intent.key == key)?;
        Some(i.intents.remove(at))
    }

    /// The intent recorded under `key`, without copying the registry.
    pub fn intent(&self, key: &str) -> Option<Intent> {
        self.shared.lock().intents.iter().find(|intent| intent.key == key).cloned()
    }

    /// The keys of the intents of `kind`, in recording order (oldest
    /// first), without copying their payloads.
    pub fn intent_keys(&self, kind: &str) -> Vec<String> {
        self.shared.lock().intents.iter().filter(|intent| intent.kind == kind).map(|intent| intent.key.clone()).collect()
    }

    /// The registry, in recording order.
    pub fn intents(&self) -> Vec<Intent> {
        self.shared.lock().intents.clone()
    }

    /// How intents become requests when a fresh daemon is rehydrated.
    pub fn set_rehydrator(&self, rehydrator: Rehydrator) {
        self.shared.lock().rehydrator = Some(rehydrator);
    }

    /// Hand the server's pushed events to `sink` from now on, instead of
    /// to subscribers as `ClientEvent::ServerEvent`. Events replayed after a resync are deduplicated
    /// like every envelope, so each reaches the sink once.
    pub fn set_event_sink(&self, sink: EventSink) {
        let mut i = self.shared.lock();
        i.event_sink = Some(sink);
        // The next event starts a thread for the new sink; the old one
        // finishes what it was handed and ends with its queue.
        i.sink_queue = None;
    }

    /// Close the session: drop the connection and stop every task.
    pub async fn shutdown(&self) {
        if let Some(link) = self.shared.stop() {
            link.finish().await;
        }
    }
}

impl Drop for RemoteClient {
    /// The tasks hold the shared state, so they would outlive the handle.
    fn drop(&mut self) {
        if let Some(link) = self.shared.stop() {
            link.abort();
        }
    }
}

/// The failure a request gets from a client that has been shut down.
fn closed_error() -> RequestError {
    RequestError::Disconnected {
        incident: 0,
        error: RemoteError::new(Stage::Session, Kind::Transient, Remedy::Retry).with_detail("the session was closed"),
    }
}

// ---- shared state --------------------------------------------------------------

/// Everything the handle, the supervisor, and the link tasks share.
struct Shared {
    transport: Arc<dyn Transport>,
    config: ClientConfig,
    /// The origin of the `Duration` clock the hut-proto machines take.
    epoch: Instant,
    events: broadcast::Sender<ClientEvent>,
    /// The daemon's log lines (`subscribe_logs`).
    logs: broadcast::Sender<String>,
    /// Wakes the supervisor while `Disconnected`: a wake, a network change,
    /// or Retry.
    wake: Notify,
    /// Counts Restart server presses (`restart`), so a resume attempt in
    /// flight hears of one and gives way to a fresh daemon at once.
    restarts: watch::Sender<u64>,
    /// This client's random id, passed with every proxy start
    /// (`Attempt::client`).
    id: u64,
    inner: Mutex<Inner>,
}

/// A request awaiting its answer.
struct Pending {
    cmd: String,
    args: Value,
    tx: oneshot::Sender<Result<Outcome, RequestError>>,
    /// When the caller made it (the `epoch` clock).
    made: Duration,
    /// The log has said it is past [`SLOW_REQUEST`].
    slow_logged: bool,
}

/// The mutable session state. Requests are keyed by a client-local key
/// rather than their envelope id, because a request can outlive its id: a
/// read resent to a fresh daemon gets a new one.
struct Inner {
    link: Link,
    /// The state last reported as a `ClientEvent::State`.
    shown: LinkState,
    /// Our side of the current daemon session.
    replay: ReplayBuffer,
    replay_capacity: usize,
    /// The current daemon session finished its handshake, so a lost link
    /// can be resumed with `--reconnect`. Cleared when a fresh session
    /// starts, so a handshake that never completed is retried fresh.
    established: bool,
    /// Sessions that have gone live; any after the first is a restart.
    sessions: u64,
    /// Requests are written as they are made (else queued).
    live: bool,
    current: Option<LinkIo>,
    next_link: u64,
    /// Proxies started so far; the next one's generation is one more
    /// (`Attempt::generation`). Only a daemon compares generations, and
    /// only among the proxies that reach it: its first is a fresh connect,
    /// which for a client is always its own first proxy or a later one, so
    /// a plain count from 1 is enough, never reset (the order must hold
    /// across fresh connects too, or a stray from before one could outrank
    /// the attempts after it). Another client (another app, or this one
    /// restarted) has generations of its own in the daemon: its fresh
    /// connect joins it as a session of its own, and one that resumes ours
    /// is refused for its session (the flush) if not for its generation.
    attempts: u64,
    /// Liveness of the live link.
    heartbeat: Option<Heartbeat>,
    /// The highest `ack_id` written in this session.
    ack_sent: u32,
    /// When the current link last delivered any bytes (the `epoch` clock):
    /// a resume's flush waits for silence, not for a flat time.
    last_rx: Duration,
    /// When a large frame last moved, either way (part of one arrived, or
    /// a chunk of one went out): a request's deadline doesn't count then.
    last_bulk: Option<Duration>,
    /// Since when an event the daemon pushed has gone unacknowledged. A
    /// busy stream keeps the heartbeat quiet, so without an ack of our own
    /// the daemon would keep every event (its replay buffer has no limit).
    owed_since: Option<Duration>,
    /// The handshake waiting for the daemon's `Hello` answering this id.
    hello_waiter: Option<(u32, oneshot::Sender<Hello>)>,
    /// A reconnect waiting for the `Ack` to its flush: the events the
    /// daemon says it dropped meanwhile, or `Err(its session)` if the daemon
    /// reached is not the one this session is with.
    flush_waiter: Option<oneshot::Sender<Result<u64, String>>>,
    /// The session the current daemon stated in its `Hello` (empty from a
    /// daemon that states none), which a resume names.
    daemon_session: String,

    next_key: u64,
    pending: HashMap<u64, Pending>,
    /// The current session's envelope ids of the pending requests sent in it.
    by_wire: HashMap<u32, u64>,
    /// The current session's envelope ids of rehydrated intents (by key)
    /// the daemon has not answered yet.
    rehydrating: HashMap<u32, String>,
    /// The current session's envelope ids of requests settled when the
    /// workspace went `Disconnected`, while still unacknowledged. A flush
    /// resends each as a `Ping`, so the caller's answer stays true.
    cancelled: HashSet<u32>,
    /// Requests made while not live, in order; they get ids when it is.
    queue: VecDeque<u64>,
    /// Requests sent to a daemon that died, oldest first, until a fresh
    /// session decides what to do with each.
    orphans: Vec<u64>,

    negotiated: Option<Negotiated>,
    /// The connect stage showing now, for errors that don't name one.
    last_status: Option<ConnectStatus>,
    /// A panic seen on the log stream, not yet counted as a crash.
    last_panic: Option<String>,
    breaker: CrashBreaker,
    incidents: IncidentLog,
    /// The open incident: its number and the error it was shown with.
    incident: Option<(u64, RemoteError)>,
    incident_count: u64,
    /// The background retry, while `Disconnected` after a lost link or a
    /// first connect that failed `Transient`. `None` after a `Fixable` or
    /// `Bug` first-connect failure or a tripped breaker: those wait for
    /// Retry.
    background: Option<BackgroundRetry>,
    retry_now: bool,
    intents: Vec<Intent>,
    /// The workspace went `Disconnected` since the daemon last had the
    /// registry: registrations made meanwhile never reached it, so a resume
    /// of the same daemon replays the registry (every intent re-establishes
    /// idempotently).
    intents_unsent: bool,
    rehydrator: Option<Rehydrator>,
    event_sink: Option<EventSink>,
    /// The queue to the thread running `event_sink`, started with the first
    /// event it gets.
    sink_queue: Option<std::sync::mpsc::Sender<(String, Value)>>,
    supervisor: Option<JoinHandle<()>>,
    closed: bool,
    /// Requests timed out since the daemon last answered one.
    timeouts: u32,
    /// Resume attempts in a row that reached a proxy and failed
    /// (`RESUME_FAILURES_BEFORE_FRESH`).
    resume_failures: u32,
    /// The next fresh connect replaces the daemon even while other clients
    /// hold sessions in it (`Attempt::replace`): set by Restart server, and
    /// when joining the daemon didn't work for us (no answer to `Hello`, or
    /// another build's proto). Cleared once a fresh session is up.
    replace_next: bool,
    /// The app is in front of the user (`set_foreground`): the heartbeat
    /// gives up after fewer misses.
    foreground: bool,
}

impl Inner {
    fn new(replay_capacity: usize) -> Self {
        Self {
            link: Link::new(Duration::ZERO),
            shown: LinkState::Connecting,
            replay: ReplayBuffer::new(replay_capacity),
            replay_capacity,
            established: false,
            sessions: 0,
            live: false,
            current: None,
            next_link: 0,
            attempts: 0,
            heartbeat: None,
            ack_sent: 0,
            last_rx: Duration::ZERO,
            last_bulk: None,
            owed_since: None,
            hello_waiter: None,
            flush_waiter: None,
            daemon_session: String::new(),
            next_key: 0,
            pending: HashMap::new(),
            by_wire: HashMap::new(),
            rehydrating: HashMap::new(),
            cancelled: HashSet::new(),
            queue: VecDeque::new(),
            orphans: Vec::new(),
            negotiated: None,
            last_status: None,
            last_panic: None,
            breaker: CrashBreaker::new(),
            incidents: IncidentLog::new(),
            incident: None,
            incident_count: 0,
            background: None,
            retry_now: false,
            intents: Vec::new(),
            intents_unsent: false,
            rehydrator: None,
            event_sink: None,
            sink_queue: None,
            supervisor: None,
            closed: false,
            timeouts: 0,
            resume_failures: 0,
            replace_next: false,
            foreground: false,
        }
    }

    /// The heartbeat's miss limit for where the app is (`set_foreground`).
    fn max_missed(&self) -> u32 {
        if self.foreground {
            FOREGROUND_MISSED_HEARTBEATS
        } else {
            MAX_MISSED_HEARTBEATS
        }
    }

    /// Put `env` on the current link, if there is one. A dead link's writer
    /// is gone and the send is dropped; the replay buffer still has it.
    fn write(&mut self, env: Envelope) {
        if let Some(link) = &self.current {
            if let Some(ack) = env.ack_id.filter(|ack| *ack >= self.ack_sent) {
                self.ack_sent = ack;
                if ack >= self.replay.max_received() {
                    self.owed_since = None;
                }
            }
            let _ = link.out.send(env);
        }
    }

    /// Acknowledge what arrived with a `Ping` (buffered like the heartbeat's;
    /// a full buffer skips it, and the next tick tries again).
    fn send_ack(&mut self) {
        if let Ok(ping) = self.replay.send(Envelope { payload: Some(Payload::Ping(Ping {})), ..Default::default() }) {
            self.write(ping);
        }
    }

    /// Give pending request `key` the next id and send it.
    fn stamp(&mut self, key: u64) {
        let Some(p) = self.pending.get(&key) else { return };
        let args = serde_json::to_vec(&p.args).expect("a JSON value always serializes");
        if p.cmd.len() + args.len() + ENVELOPE_OVERHEAD > MAX_FRAME_LEN {
            let message = format!("{}: the request is too large to send ({} bytes of args)", p.cmd, args.len());
            self.resolve(key, Err(RequestError::Remote { message }));
            return;
        }
        let env = Envelope { payload: Some(Payload::Request(Request { cmd: p.cmd.clone(), args })), ..Default::default() };
        match self.replay.send(env) {
            Ok(env) => {
                self.by_wire.insert(env.id, key);
                self.write(env);
            }
            Err(_overflow) => {
                let message = format!("{}: too many requests awaiting acknowledgement", p.cmd);
                self.resolve(key, Err(RequestError::Remote { message }));
            }
        }
    }

    /// Send the request that re-establishes intent `key`. Nobody awaits it,
    /// so its answer is watched for by id instead; `Err` says why it could
    /// not be sent.
    fn rehydrate(&mut self, key: String, cmd: String, args: Value) -> Result<(), String> {
        let args = serde_json::to_vec(&args).expect("a JSON value always serializes");
        if cmd.len() + args.len() + ENVELOPE_OVERHEAD > MAX_FRAME_LEN {
            return Err(format!("{cmd}: the request is too large to send ({} bytes of args)", args.len()));
        }
        let env = Envelope { payload: Some(Payload::Request(Request { cmd: cmd.clone(), args })), ..Default::default() };
        let env = self.replay.send(env).map_err(|_overflow| format!("{cmd}: too many requests awaiting acknowledgement"))?;
        self.rehydrating.insert(env.id, key);
        self.write(env);
        Ok(())
    }

    fn resolve(&mut self, key: u64, result: Result<Outcome, RequestError>) {
        if let Some(p) = self.pending.remove(&key) {
            let _ = p.tx.send(result);
        }
    }

    /// The answer to envelope `id` of this session arrived. A daemon that
    /// answers isn't wedged: the timeout count starts over.
    fn answer(&mut self, id: u32, result: Result<Outcome, RequestError>) {
        if let Some(key) = self.by_wire.remove(&id) {
            self.timeouts = 0;
            self.resolve(key, result);
        }
    }

    /// What a request fails with while `Disconnected`.
    fn disconnected_error(&self) -> RequestError {
        match &self.incident {
            Some((incident, error)) => RequestError::Disconnected { incident: *incident, error: error.clone() },
            None => closed_error(),
        }
    }
}

/// One running proxy's tasks and exit status.
struct LinkIo {
    id: u64,
    out: mpsc::UnboundedSender<Envelope>,
    /// Ends the link on purpose (Retry, Restart server, a failed wake
    /// probe): the supervisor then recovers it like any lost link.
    end: mpsc::UnboundedSender<End>,
    reader: JoinHandle<()>,
    writer: JoinHandle<()>,
    log: Option<JoinHandle<()>>,
    exit: BoxFuture<'static, Option<i32>>,
}

impl LinkIo {
    /// Stop at once, without waiting for the proxy.
    fn abort(self) {
        self.reader.abort();
        self.writer.abort();
        if let Some(log) = self.log {
            log.abort();
        }
    }

    /// Close the stream (the proxy's stdin hits EOF), then give the proxy
    /// `EXIT_WAIT` to exit and its log stream to drain, so a panic's text is
    /// in hand before anyone decides whether the daemon crashed. `None` if
    /// it was killed by a signal or did not exit in time.
    async fn finish(self) -> Option<i32> {
        self.reader.abort();
        self.writer.abort();
        drop(self.out);
        let deadline = Instant::now() + EXIT_WAIT;
        let code = tokio::time::timeout_at(deadline, self.exit).await.unwrap_or(None);
        if let Some(mut log) = self.log {
            if tokio::time::timeout_at(deadline, &mut log).await.is_err() {
                log.abort();
            }
        }
        code
    }
}

/// Signals that a link broke, and why.
type Ends = mpsc::UnboundedReceiver<End>;

/// Why a link ended, for the log (#17): the supervisor treats them alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// The proxy's stdout hit EOF: it exited, or the carrier closed.
    Eof,
    /// Reading the stream failed.
    ReadFailed,
    /// An unreadable, oversize, or out-of-sequence frame.
    BadFrame,
    /// The heartbeat gave up on the link.
    Heartbeat,
    /// Writing a frame failed.
    WriteFailed,
    /// The reader stopped without saying why: it panicked, or was aborted.
    ReaderGone,
    /// Retry was pressed on a `Connected` link: a new link, resumed.
    Retry,
    /// Restart server: a new link to a fresh daemon.
    Restart,
}

/// Where the supervisor picks up.
enum Phase {
    /// A live link; recover when it ends.
    Connected(Ends),
    /// `Disconnected`: wait for the background retry or the user.
    Waiting,
}

/// Why a reconnect attempt did not get the workspace back.
enum Failure {
    /// This attempt failed; the round goes on.
    Attempt(RemoteError),
    /// The crash-loop breaker tripped: stop.
    Trip(RemoteError),
    /// Restart server was pressed during a resume: it was abandoned, and
    /// the round goes on with a fresh attempt, not counted as a failure.
    Restarted,
}

/// What a successful reconnect attempt reached.
enum Recovered {
    /// The same daemon session, resumed by the flush, which said how many
    /// events the daemon dropped while no client was attached.
    Resumed { lost_events: u64 },
    /// A fresh daemon replacing one that was gone, with this many intents
    /// replayed into it.
    Restarted(usize),
    /// The first session, after a first connect that failed.
    Started,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn now(&self) -> Duration {
        self.epoch.elapsed()
    }

    fn emit(&self, event: ClientEvent) {
        let _ = self.events.send(event);
    }

    /// Report the link's state if it changed. Every transition is also
    /// traced, with the error a `Disconnected` link records: the app's log
    /// is the only place a wedged workspace leaves a trail (#17).
    fn sync_state(&self, i: &mut Inner) {
        let state = i.link.state();
        if state != i.shown {
            let from = i.shown;
            i.shown = state;
            match i.link.error() {
                Some(err) => tracing::warn!(
                    workspace = %self.config.workspace,
                    from = ?from,
                    to = ?state,
                    stage = ?err.stage,
                    kind = ?err.kind,
                    remedy = ?err.remedy,
                    detail = %err.detail,
                    "link state"
                ),
                None => tracing::info!(workspace = %self.config.workspace, from = ?from, to = ?state, "link state"),
            }
            self.emit(ClientEvent::State(state));
        }
    }

    fn status(&self, status: ConnectStatus) {
        self.lock().last_status = Some(status);
        self.emit(ClientEvent::Status(status));
    }

    /// A wake or a network change while `Connected`: the link may have died
    /// meanwhile without a word, and the heartbeat's five misses would take
    /// ~50 s to notice (#14). Ping now; if nothing arrives within
    /// `heartbeat_timeout`, the reader ends the link and it reconnects.
    fn probe_link(&self, i: &mut Inner, why: &str) {
        if i.link.state() != LinkState::Connected || !i.live {
            return;
        }
        let now = self.now();
        let Some(heartbeat) = i.heartbeat.as_mut() else { return };
        heartbeat.probe(now, self.config.timing.heartbeat_timeout);
        tracing::info!(workspace = %self.config.workspace, why, "probing the link");
        i.send_ack();
    }

    /// A wake or a network change while `Disconnected` by a `Transient`
    /// error with no background retry scheduled: retry now, since the
    /// network that failed it may be back (#11). A `Fixable` or `Bug`
    /// error (a tripped breaker) still waits for Retry.
    fn retry_transient(&self, i: &mut Inner) {
        let transient = i.link.error().is_some_and(|e| e.kind == Kind::Transient);
        if i.link.state() == LinkState::Disconnected && i.background.is_none() && transient {
            i.retry_now = true;
        }
    }

    /// Start a recovery round now (Retry, Restart server): end a
    /// `Connected` link with `why`, restart a round in progress with the
    /// full budget, or wake a `Disconnected` supervisor.
    fn force_round(&self, why: End) {
        {
            let mut i = self.lock();
            match i.link.state() {
                // Also after a tripped breaker or a first connect that
                // failed for good, which never retry on their own.
                LinkState::Disconnected => i.retry_now = true,
                // A round in progress starts over with the full budget.
                LinkState::Reconnecting { .. } => i.link.on_wake(),
                LinkState::Connected => {
                    tracing::info!(workspace = %self.config.workspace, reason = ?why, "dropping a connected link");
                    if let Some(link) = &i.current {
                        let _ = link.end.send(why);
                    }
                }
                LinkState::Connecting => {}
            }
            self.sync_state(&mut i);
        }
        self.wake.notify_one();
    }

    /// A request's deadline passed. It times out if it is out on a link
    /// that is demonstrably fine: forgotten (its late answer dropped, and a
    /// resume resends its id as a `Ping`), counted, and reported. `None`
    /// (wait another deadline) if it was answered meanwhile; if it is
    /// queued or caught in a reconnect, which have bounds of their own; if
    /// the heartbeat is missing pings, so the link is suspect and the
    /// heartbeat will recover it (a half-open link must resume, not fail
    /// what it carried); or if a large frame moved during the wait, so its
    /// answer may simply be queued behind it on a slow link.
    fn expire(&self, key: u64, limit: Duration) -> Option<RequestError> {
        let mut i = self.lock();
        let now = self.now();
        let healthy = i.live && i.heartbeat.as_ref().is_some_and(|h| h.missed() == 0);
        let busy = i.last_bulk.is_some_and(|at| now.saturating_sub(at) < limit);
        if !healthy || busy || !i.pending.contains_key(&key) {
            return None;
        }
        let id = i.by_wire.iter().find_map(|(id, k)| (*k == key).then_some(*id))?;
        i.by_wire.remove(&id);
        i.cancelled.insert(id);
        let cmd = i.pending.remove(&key).map(|p| p.cmd).unwrap_or_default();
        i.timeouts += 1;
        let consecutive = i.timeouts;
        tracing::warn!(
            workspace = %self.config.workspace,
            cmd = %cmd,
            wire_id = id,
            after_ms = limit.as_millis() as u64,
            consecutive,
            "request timed out"
        );
        drop(i);
        self.emit(ClientEvent::RequestTimedOut { cmd: cmd.clone(), after: limit, consecutive });
        let secs = limit.as_secs_f64();
        let remedy = if consecutive >= WEDGED_TIMEOUTS { Remedy::RestartServer } else { Remedy::Retry };
        Some(RequestError::TimedOut {
            error: RemoteError::new(Stage::Session, Kind::Transient, remedy)
                .with_detail(format!("the server didn't answer {cmd} in {secs} s")),
        })
    }

    /// Stop the supervisor, fail every pending request, and hand back the
    /// current link for the caller to close.
    fn stop(&self) -> Option<LinkIo> {
        let mut i = self.lock();
        i.closed = true;
        i.live = false;
        i.heartbeat = None;
        if let Some(supervisor) = i.supervisor.take() {
            supervisor.abort();
        }
        for (_, p) in i.pending.drain() {
            let _ = p.tx.send(Err(closed_error()));
        }
        i.current.take()
    }

    fn spawn_supervisor(self: &Arc<Self>, phase: Phase) {
        let task = tokio::spawn(self.clone().supervise(phase));
        if let Some(old) = self.lock().supervisor.replace(task) {
            old.abort();
        }
    }

    // ---- links ------------------------------------------------------------------

    /// Start a proxy, reporting the transport's stages live and in order.
    /// A connect still running after `limit` is dropped and fails as a
    /// transient error at the stage that was showing.
    async fn open(&self, reconnect: bool, limit: Option<Duration>) -> Result<Connection, RemoteError> {
        let attempt = {
            let mut i = self.lock();
            i.last_status = None;
            i.attempts += 1;
            Attempt { reconnect, replace: !reconnect && i.replace_next, generation: i.attempts, client: self.id }
        };
        let (sink, mut stages) = StatusSink::channel();
        // The transport's connect runs on a task of its own, never inside
        // this future: whoever gives up on it (this deadline, the initial
        // connect's bound around the whole session, a supervisor abort)
        // drops only the wait. Dropped mid-step, the connect could lose a
        // channel it had just opened (an SSH exec channel whose `Channel` is
        // dropped without a close), and a few of those use up the host's
        // MaxSessions (#15). Abandoned, it gets `ABANDONED_CONNECT_WAIT` to
        // finish, and whatever it opened is dropped through its
        // `Connection`, which closes it. Its generation keeps the proxy of an
        // abandoned connect from displacing a later attempt's link
        // (`ABANDONED_CONNECT_WAIT`).
        let transport = self.transport.clone();
        let (tx, mut connect) = oneshot::channel::<Result<Connection, RemoteError>>();
        tokio::spawn(async move {
            let mut tx = tx;
            let connecting = transport.connect_attempt(attempt, sink);
            tokio::pin!(connecting);
            tokio::select! {
                result = &mut connecting => {
                    // A send to nobody hands the result back: dropped here.
                    let _ = tx.send(result);
                }
                () = tx.closed() => {
                    let _ = tokio::time::timeout(ABANDONED_CONNECT_WAIT, connecting).await;
                }
            }
        });
        let deadline = sleep_for(limit);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                biased;
                Some(stage) = stages.recv() => self.status(stage),
                result = &mut connect => {
                    while let Ok(stage) = stages.try_recv() {
                        self.status(stage);
                    }
                    // Only a runtime shutting down drops the task unsent.
                    return result.unwrap_or_else(|_| Err(gave_up(None, Duration::ZERO)));
                }
                _ = &mut deadline => {
                    let showing = self.lock().last_status;
                    return Err(gave_up(showing, limit.unwrap_or_default()));
                }
            }
        }
    }

    /// Make `conn` the current link and start its tasks. `fresh` means it
    /// leads to a new daemon: a new replay buffer, and whatever was sent to
    /// the old daemon becomes an orphan. A client closed meanwhile (the
    /// supervisor's abort only lands at its next await) drops `conn`, which
    /// kills its proxy, and gets a link that has already ended.
    fn install(self: &Arc<Self>, conn: Connection, fresh: bool) -> Ends {
        let (end_tx, ends) = mpsc::unbounded_channel();
        let mut i = self.lock();
        if i.closed {
            let _ = end_tx.send(End::Eof);
            return ends;
        }
        let Connection { stream, log, exit } = conn;
        let (read, write) = tokio::io::split(stream);
        let (out, out_rx) = mpsc::unbounded_channel();
        i.next_link += 1;
        let id = i.next_link;
        let link = LinkIo {
            id,
            out,
            end: end_tx.clone(),
            reader: tokio::spawn(self.clone().read_frames(id, read, end_tx.clone())),
            writer: tokio::spawn(write_frames(self.clone(), id, write, out_rx, end_tx)),
            log: log.map(|log| tokio::spawn(self.clone().read_log(log))),
            exit,
        };
        if let Some(old) = i.current.replace(link) {
            old.abort();
        }
        // A new link has delivered nothing yet; its quiet starts now.
        i.last_rx = self.now();
        if fresh {
            let mut sent: Vec<(u32, u64)> = i.by_wire.drain().collect();
            sent.sort_unstable();
            i.orphans.extend(sent.into_iter().map(|(_, key)| key));
            i.replay = ReplayBuffer::new(i.replay_capacity);
            i.ack_sent = 0;
            i.owed_since = None;
            i.rehydrating.clear();
            i.cancelled.clear();
            i.established = false;
            i.resume_failures = 0;
        }
        ends
    }

    /// Close the current link; its proxy's exit status.
    async fn teardown(&self) -> Option<i32> {
        let link = {
            let mut i = self.lock();
            i.live = false;
            i.heartbeat = None;
            i.hello_waiter = None;
            i.flush_waiter = None;
            i.current.take()
        };
        match link {
            Some(link) => link.finish().await,
            None => None,
        }
    }

    /// Frames in, and the heartbeat, until the link breaks.
    async fn read_frames(self: Arc<Self>, id: u64, mut read: ReadHalf<Box<dyn ByteStream>>, end: mpsc::UnboundedSender<End>) {
        // However the reader stops (a panic in its own code, or an abort
        // that teardown didn't start), the supervisor hears of it: a link
        // with no reader would stay `Connected` with nothing answered.
        let end = EndGuard { end: Some(end) };
        let mut decoder = FrameDecoder::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut tick = tokio::time::interval(HEARTBEAT_TICK);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let broken = tokio::select! {
                n = read.read(&mut buf) => match n {
                    Ok(0) => Some(End::Eof),
                    Err(_) => Some(End::ReadFailed),
                    Ok(n) => {
                        self.on_progress(id, true);
                        decoder.push(&buf[..n]);
                        match self.on_bytes(id, &mut decoder) {
                            None => Some(End::BadFrame),
                            // Bytes that completed no frame: a large one
                            // is arriving (`expire`).
                            Some(0) => {
                                self.lock().last_bulk = Some(self.now());
                                None
                            }
                            Some(_) => None,
                        }
                    }
                },
                _ = tick.tick() => (!self.on_tick(id)).then_some(End::Heartbeat),
            };
            if let Some(why) = broken {
                end.send(why);
                return;
            }
        }
    }

    /// Link `id` moved bytes: `inbound` ones arrived, or else a large frame
    /// went out a chunk further. Either proves the link alive, so it counts
    /// as heartbeat traffic (#6): a 10 MB response on a 200 KB/s link
    /// completes no frame for 50 s, and the `Ping` that would prove the link
    /// is queued behind it (both ways), so counting whole frames only tore
    /// the link down mid-frame, every time. Duplicates (a resend of what we
    /// had) count too. Arriving bytes also push out a resume's flush
    /// deadline (`last_rx`).
    fn on_progress(&self, id: u64, inbound: bool) {
        let mut i = self.lock();
        if i.current.as_ref().is_none_or(|link| link.id != id) {
            return;
        }
        let now = self.now();
        if inbound {
            i.last_rx = now;
        } else {
            i.last_bulk = Some(now);
        }
        if let Some(heartbeat) = i.heartbeat.as_mut() {
            heartbeat.on_traffic(now);
        }
    }

    /// Handle every complete frame: how many, or `None` if the link is
    /// broken.
    fn on_bytes(&self, id: u64, decoder: &mut FrameDecoder) -> Option<usize> {
        let mut frames = 0;
        loop {
            match decoder.next_frame() {
                Ok(Some(env)) => {
                    if !self.on_frame(id, env) {
                        return None;
                    }
                    frames += 1;
                }
                Ok(None) => return Some(frames),
                // Oversize or undecodable: no telling what else was lost.
                Err(_) => return None,
            }
        }
    }

    /// One envelope from the daemon; false if the link is broken.
    fn on_frame(&self, id: u64, env: Envelope) -> bool {
        let mut guard = self.lock();
        let i = &mut *guard;
        if i.current.as_ref().is_none_or(|link| link.id != id) {
            // A superseded link, being torn down.
            return true;
        }
        // A refused resume: the daemon reached is another daemon (another
        // app's under our identifier, or ours restarted), answering outside
        // its sequence with its own session. Nothing was applied there.
        if env.id == 0 && env.responding_to == Some(FLUSH_ID) {
            if let Some(Payload::Ack(ack)) = env.payload {
                if let Some(tx) = i.flush_waiter.take() {
                    let _ = tx.send(Err(ack.session));
                }
            }
            return true;
        }
        // The daemon stamps every envelope from one counter, so its ids are
        // consecutive; a skipped id is a frame lost on the way. Accepting
        // the next one would acknowledge the lost one forever, so the link
        // counts as broken and the flush after the reconnect brings it back.
        if env.id > i.replay.max_received() + 1 {
            return false;
        }
        // (The heartbeat already counted its bytes, duplicate or not:
        // `on_progress`.)
        if i.replay.receive(&env) == Receipt::Duplicate {
            return true;
        }
        let Some(to) = env.responding_to else {
            // An event: owed an acknowledgement, which a busy stream gets
            // without waiting for the heartbeat (`on_tick`), and at once
            // once `ACK_EVERY` envelopes are waiting.
            if i.owed_since.is_none() {
                i.owed_since = Some(self.now());
            }
            if i.live && i.replay.max_received().saturating_sub(i.ack_sent) >= ACK_EVERY {
                i.send_ack();
            }
            // Said unasked: an event, handed on as sent: to the sink's
            // thread when the caller set one (the sink is the caller's code,
            // see `EventSink`), to subscribers otherwise. A payload that
            // isn't JSON can't be re-emitted as the app's event, so it goes.
            if let Some(Payload::Event(event)) = &env.payload {
                let queue = match i.event_sink.clone() {
                    Some(sink) => {
                        let workspace = &self.config.workspace;
                        Some(i.sink_queue.get_or_insert_with(|| spawn_sink(workspace, sink)).clone())
                    }
                    None => None,
                };
                drop(guard);
                if let Some(payload) = event.json() {
                    match queue {
                        // Only a sink thread that could not start is gone.
                        Some(queue) => {
                            let _ = queue.send((event.name.clone(), payload));
                        }
                        None => self.emit(ClientEvent::ServerEvent { name: event.name.clone(), payload }),
                    }
                }
            }
            return true;
        };
        match env.payload {
            Some(Payload::Ack(ack)) if to == FLUSH_ID => {
                if let Some(tx) = i.flush_waiter.take() {
                    let _ = tx.send(Ok(ack.lost_events));
                }
            }
            Some(Payload::Hello(theirs)) => {
                if i.hello_waiter.as_ref().is_some_and(|(hello, _)| *hello == to) {
                    let (_, tx) = i.hello_waiter.take().expect("checked above");
                    let _ = tx.send(theirs);
                }
            }
            Some(Payload::Response(response)) => self.settle(i, to, parse_result(&response.result)),
            Some(Payload::Error(error)) => self.settle(i, to, Err(RequestError::Remote { message: error.message })),
            // A command with no result; a `Ping`'s answer matches nothing.
            Some(Payload::Ack(_)) => self.settle(i, to, Ok(Outcome::Done(Value::Null))),
            _ => {}
        }
        true
    }

    /// The daemon answered envelope `to`: a caller's request, or a
    /// rehydrated intent, whose failure is reported since nobody awaits it.
    fn settle(&self, i: &mut Inner, to: u32, result: Result<Outcome, RequestError>) {
        let Some(key) = i.rehydrating.remove(&to) else { return i.answer(to, result) };
        if let Err(RequestError::Remote { message }) = result {
            self.emit(ClientEvent::RehydrationFailed { key, message });
        }
    }

    /// Poll the heartbeat; false once it gives up on the link.
    fn on_tick(&self, id: u64) -> bool {
        let mut guard = self.lock();
        let i = &mut *guard;
        if i.current.as_ref().is_none_or(|link| link.id != id) {
            return true;
        }
        let now = self.now();
        self.log_slow_requests(i, now);
        if i.live && i.owed_since.is_some_and(|since| now.saturating_sub(since) >= self.config.timing.heartbeat_interval) {
            i.send_ack();
        }
        let Some(heartbeat) = i.heartbeat.as_mut() else { return true };
        let missed = heartbeat.missed();
        let action = heartbeat.poll(now);
        if heartbeat.missed() > missed {
            tracing::warn!(workspace = %self.config.workspace, missed = heartbeat.missed(), "heartbeat missed");
        }
        match action {
            HeartbeatAction::Wait => true,
            HeartbeatAction::SendPing => {
                // Buffered like any request, as Zed's are. A full buffer
                // skips the ping, which then counts as a miss.
                i.send_ack();
                true
            }
            HeartbeatAction::Reconnect => {
                tracing::warn!(workspace = %self.config.workspace, "heartbeat gave up: reconnecting");
                false
            }
        }
    }

    /// Say once of each request that it has been outstanding past
    /// [`SLOW_REQUEST`], with what it is (#17). On the reader's tick, so
    /// whenever a link is up, including a reconnect attempt's; a request
    /// that crossed the line with no link at all is said of at the next one.
    fn log_slow_requests(&self, i: &mut Inner, now: Duration) {
        let slow: Vec<u64> = i
            .pending
            .iter()
            .filter(|(_, p)| !p.slow_logged && now.saturating_sub(p.made) >= SLOW_REQUEST)
            .map(|(key, _)| *key)
            .collect();
        for key in slow {
            let wire_id = i.by_wire.iter().find_map(|(id, k)| (*k == key).then_some(*id));
            let Some(p) = i.pending.get_mut(&key) else { continue };
            p.slow_logged = true;
            tracing::warn!(
                workspace = %self.config.workspace,
                cmd = %p.cmd,
                wire_id = ?wire_id,
                age_ms = now.saturating_sub(p.made).as_millis() as u64,
                live = i.live,
                "request outstanding"
            );
        }
    }

    /// The daemon's log stream: every line becomes a `ServerLog` event, and
    /// the text of the daemon's own panic (from its panic record on) is kept
    /// for the crash-loop breaker.
    async fn read_log(self: Arc<Self>, log: Box<dyn AsyncRead + Send + Unpin>) {
        let mut log = BufReader::new(log);
        let mut line = Vec::new();
        let mut panic: Option<String> = None;
        loop {
            line.clear();
            match log.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            let text = String::from_utf8_lossy(&line).trim_end_matches(['\n', '\r']).to_string();
            if is_panic_record(&text) {
                panic = Some(String::new());
            }
            if let Some(panic) = panic.as_mut().filter(|p| p.len() < PANIC_TEXT_MAX) {
                if !panic.is_empty() {
                    panic.push('\n');
                }
                panic.push_str(&text);
                self.lock().last_panic = Some(panic.clone());
            }
            let _ = self.logs.send(text.clone());
            if self.config.server_log_events {
                self.emit(ClientEvent::ServerLog(text));
            }
        }
    }

    // ---- sessions ----------------------------------------------------------------

    /// Start a fresh proxy (replacing the workspace's daemon, or joining it
    /// while other clients hold sessions there and this isn't a `replace`) and
    /// handshake with the new daemon: `Hello` first, and its `proto` must
    /// match ours. A mismatch restarts the daemon once (a stale daemon from
    /// another build), then is a `Bug`. A daemon that dies before answering
    /// with its panic record in the log crashed, and the crash counts toward
    /// the breaker. `bounded` (a reconnect attempt) limits the connect and
    /// the wait for `Hello`; the initial connect bounds the whole thing
    /// instead.
    async fn fresh_session(self: &Arc<Self>, bounded: bool) -> Result<(Ends, Negotiated), Failure> {
        let mut recovery = HandshakeRecovery::new();
        let hello_timeout = bounded.then_some(HANDSHAKE_TIMEOUT);
        loop {
            let limit = bounded.then_some(self.config.timing.reconnect_timeout);
            let conn = self.open(false, limit).await.map_err(Failure::Attempt)?;
            let mut ends = self.install(conn, true);
            self.status(ConnectStatus::Handshaking);
            let (tx, rx) = oneshot::channel();
            {
                let mut i = self.lock();
                let hello = Envelope { payload: Some(Payload::Hello(self.config.hello.clone())), ..Default::default() };
                let hello = i.replay.send(hello).expect("a fresh replay buffer has room");
                i.hello_waiter = Some((hello.id, tx));
                i.write(hello);
            }
            let reply = tokio::select! {
                hello = rx => hello.ok().map(Ok),
                _ = ends.recv() => None,
                _ = sleep_for(hello_timeout) => Some(Err(())),
            };
            match reply {
                Some(Ok(theirs)) => match negotiate(&self.config.hello, &theirs) {
                    Ok(negotiated) => {
                        let mut i = self.lock();
                        i.replace_next = false;
                        i.negotiated = Some(negotiated.clone());
                        i.daemon_session = theirs.session;
                        drop(i);
                        return Ok((ends, negotiated));
                    }
                    Err(mismatch) => {
                        self.teardown().await;
                        // Another build's daemon: ours can't work in it, so
                        // the restart replaces it even if it is shared.
                        self.lock().replace_next = true;
                        match recovery.on_mismatch(mismatch) {
                            HandshakeAction::RestartDaemon => continue,
                            HandshakeAction::GiveUp(err) => return Err(Failure::Attempt(err)),
                        }
                    }
                },
                Some(Err(())) => {
                    self.teardown().await;
                    // Joined a daemon that doesn't answer: the next fresh
                    // attempt replaces it, shared or not.
                    self.lock().replace_next = true;
                    let secs = hello_timeout.unwrap_or_default().as_secs();
                    return Err(Failure::Attempt(
                        RemoteError::new(Stage::Handshake, Kind::Transient, Remedy::Retry)
                            .with_status(ConnectStatus::Handshaking)
                            .with_detail(format!("the server did not answer Hello within {secs} s")),
                    ));
                }
                None => {
                    let code = self.teardown().await;
                    tracing::warn!(workspace = %self.config.workspace, code = ?code, "proxy exited before Hello");
                    if let Some(CrashAction::Trip(err)) = self.count_crash() {
                        return Err(Failure::Trip(err));
                    }
                    return Err(Failure::Attempt(remote_error_for_exit(code)));
                }
            }
        }
    }

    /// The initial connect's `fresh_session`, bounded as Zed bounds it: 60 s
    /// from the moment the server is being started (`StartingProxy`, or the
    /// handshake), with the install before it under [`INSTALL_LIMIT`]. `Err`
    /// names the limit that ran out.
    async fn bounded_first_session(self: &Arc<Self>) -> Result<Result<(Ends, Negotiated), Failure>, Duration> {
        let session = self.fresh_session(false);
        tokio::pin!(session);
        let mut limit = INSTALL_LIMIT;
        let mut deadline = Instant::now() + INSTALL_LIMIT;
        let mut starting = false;
        let mut tick = tokio::time::interval(HEARTBEAT_TICK);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                result = &mut session => return Ok(result),
                _ = tokio::time::sleep_until(deadline) => return Err(limit),
                _ = tick.tick(), if !starting => {
                    let status = self.lock().last_status;
                    if matches!(status, Some(ConnectStatus::StartingProxy | ConnectStatus::Handshaking)) {
                        starting = true;
                        limit = INITIAL_CONNECT_TIMEOUT;
                        deadline = deadline.min(Instant::now() + INITIAL_CONNECT_TIMEOUT);
                    }
                }
            }
        }
    }

    /// A handshake succeeded: go live on the new session. After a restart,
    /// the registry's requests (`rehydrate`) go first, then the reads the
    /// dead daemon never answered; its unanswered mutations are handed back
    /// as `Unverified`, never resent. `Some(intents sent)` for a restart;
    /// one that could not be sent is reported as it is skipped.
    fn start_session(&self, i: &mut Inner, rehydrate: Vec<Rehydration>) -> Option<usize> {
        let restart = i.sessions > 0;
        i.sessions += 1;
        i.established = true;
        let mut rehydrated = None;
        if restart {
            let mut sent = 0;
            for Rehydration { key, cmd, args } in rehydrate {
                match i.rehydrate(key.clone(), cmd, args) {
                    Ok(()) => sent += 1,
                    Err(message) => self.emit(ClientEvent::RehydrationFailed { key, message }),
                }
            }
            rehydrated = Some(sent);
            for key in std::mem::take(&mut i.orphans) {
                let Some(p) = i.pending.get(&key) else { continue };
                match after_daemon_restart(&p.cmd) {
                    Unacked::Resend => i.stamp(key),
                    Unacked::VerifyFirst => {
                        let Pending { cmd, args, tx, .. } = i.pending.remove(&key).expect("checked above");
                        let _ = tx.send(Ok(Outcome::Unverified { cmd, args }));
                    }
                }
            }
        }
        self.go_live(i);
        rehydrated
    }

    /// Send the queue and start the heartbeat, unless the client was closed
    /// while the session was coming up.
    fn go_live(&self, i: &mut Inner) {
        if i.closed {
            return;
        }
        while let Some(key) = i.queue.pop_front() {
            i.stamp(key);
        }
        i.live = true;
        let timing = &self.config.timing;
        let mut heartbeat = Heartbeat::with_timing(self.now(), timing.heartbeat_interval, timing.heartbeat_timeout);
        heartbeat.set_max_missed(i.max_missed());
        i.heartbeat = Some(heartbeat);
    }

    /// A first connect failed (or timed out): `Disconnected` with the
    /// error, which names the stage that was showing. A `Transient` failure
    /// (the host unreachable, a timeout) gets the background retry like a
    /// lost link does (#11): nothing else would retry it, short of a wake
    /// the app noticed or Retry. A `Fixable` or `Bug` error, or a tripped
    /// breaker, waits for the user.
    fn initial_connect_failed(self: &Arc<Self>, mut err: RemoteError, tripped: bool) -> RemoteError {
        let err = {
            let mut i = self.lock();
            if err.status.is_none() {
                err.status = i.last_status;
            }
            let background = !tripped && err.kind == Kind::Transient;
            i.link.on_connect_failed(err);
            self.sync_state(&mut i);
            self.enter_disconnected(&mut i, background);
            i.link.error().cloned().expect("a Disconnected link records why")
        };
        self.spawn_supervisor(Phase::Waiting);
        err
    }

    // ---- recovery -----------------------------------------------------------------

    /// After the initial connect: recover every lost link, for as long as
    /// the client lives.
    async fn supervise(self: Arc<Self>, mut phase: Phase) {
        loop {
            phase = match phase {
                Phase::Connected(mut ends) => {
                    // `None`: every sender is gone, which only a link whose
                    // tasks all ended without saying why can do.
                    let why = ends.recv().await;
                    tracing::warn!(workspace = %self.config.workspace, reason = ?why, "link ended");
                    let code = self.teardown().await;
                    tracing::info!(workspace = %self.config.workspace, code = ?code, "proxy exited");
                    {
                        let mut i = self.lock();
                        i.link.on_link_lost();
                        self.sync_state(&mut i);
                    }
                    self.recover().await
                }
                Phase::Waiting => {
                    self.wait_for_round().await;
                    {
                        let mut i = self.lock();
                        i.link.restart_reconnect();
                        self.sync_state(&mut i);
                    }
                    self.recover().await
                }
            };
        }
    }

    /// Run reconnect attempts until one works or the round runs out.
    async fn recover(self: &Arc<Self>) -> Phase {
        loop {
            match self.attempt().await {
                Ok((ends, recovered)) => {
                    self.recovered(recovered);
                    return Phase::Connected(ends);
                }
                Err(Failure::Attempt(err)) => {
                    let mut i = self.lock();
                    i.link.on_reconnect_failed(err);
                    self.sync_state(&mut i);
                    if i.link.state() == LinkState::Disconnected {
                        // A round that ran out after reaching the daemon
                        // and failing to resume it goes fresh next time
                        // (#5). One that never reached the host (refused,
                        // timed out) keeps the daemon: it is likely fine,
                        // and its LSPs and watches with it.
                        if i.resume_failures > 0 && i.established {
                            tracing::warn!(
                                workspace = %self.config.workspace,
                                "a round failed to resume the daemon: the next attempt starts a fresh one"
                            );
                            i.established = false;
                        }
                        self.enter_disconnected(&mut i, true);
                        return Phase::Waiting;
                    }
                }
                // The round's budget was restarted with the press
                // (`force_round`); the next attempt is fresh.
                Err(Failure::Restarted) => {}
                Err(Failure::Trip(err)) => {
                    let mut i = self.lock();
                    // `Link` has no "stop now"; a new one failed with the
                    // breaker's error is exactly the state to show.
                    i.link = Link::new(self.now());
                    i.link.on_connect_failed(err);
                    self.sync_state(&mut i);
                    // The trip ends whatever incident was showing (a failed
                    // round, a first connect that crashed): its Retry no
                    // longer applies, and the Bug must be what the user and
                    // every request see.
                    i.incidents.resolve(&self.config.workspace);
                    self.enter_disconnected(&mut i, false);
                    return Phase::Waiting;
                }
            }
        }
    }

    /// One reconnect attempt. With a session to resume: `proxy --reconnect`,
    /// then `FlushBufferedMessages` and a resend of everything
    /// unacknowledged. If the daemon is gone (exit 90), count a crash if it
    /// left a panic, and start a fresh one.
    async fn attempt(self: &Arc<Self>) -> Result<(Ends, Recovered), Failure> {
        let established = self.lock().established;
        tracing::info!(
            workspace = %self.config.workspace,
            mode = if established { "reconnect" } else { "fresh" },
            "connect attempt"
        );
        if established {
            // Restart server pressed while this resume is in flight wants a
            // fresh daemon now, not after this attempt has run its course
            // (up to the connect's 30 s, then the flush's quiet): the wait
            // is dropped, and the round goes on fresh. A resume that got
            // through anyway would leave the user's restart undone, and the
            // live session marked unresumable, so it is dropped too.
            let mut restarts = self.restarts.subscribe();
            let limit = Some(self.config.timing.reconnect_timeout);
            // Dropping `open` mid-connect is safe: the connect runs on a
            // task of its own and closes whatever it opened (#15).
            let conn = tokio::select! {
                conn = self.open(true, limit) => conn.map_err(Failure::Attempt)?,
                Ok(()) = restarts.changed() => return Err(self.restarted("connecting").await),
            };
            let mut ends = self.install(conn, false);
            let (tx, mut rx) = oneshot::channel();
            {
                let mut i = self.lock();
                i.flush_waiter = Some(tx);
                let flush = Envelope {
                    id: FLUSH_ID,
                    ack_id: Some(i.replay.max_received()),
                    payload: Some(Payload::FlushBufferedMessages(FlushBufferedMessages {
                        session: i.daemon_session.clone(),
                    })),
                    ..Default::default()
                };
                i.write(flush);
                let resend = i.replay.flush();
                // What the daemon acknowledged needs no stand-in any more.
                i.cancelled.retain(|id| resend.iter().any(|env| env.id == *id));
                for mut env in resend {
                    if i.cancelled.contains(&env.id) {
                        env.payload = Some(Payload::Ping(Ping {}));
                    }
                    i.write(env);
                }
            }
            // The daemon may resend a large backlog before its `Ack` (a big
            // response cut mid-frame, over a slow link), so the flush has
            // `heartbeat_timeout` of *silence*, not in all: every byte that
            // arrives pushes the deadline out (#6). A flat 5 s could never
            // finish behind a resend longer than that, and every attempt
            // would cut it off and start it over.
            let quiet = self.config.timing.heartbeat_timeout;
            let resynced = loop {
                let quiet_until = self.epoch + self.lock().last_rx + quiet;
                tokio::select! {
                    // A refusal arrives just before the link closes: it wins.
                    biased;
                    acked = &mut rx => break Some(acked.ok()),
                    _ = ends.recv() => break Some(None),
                    Ok(()) = restarts.changed() => return Err(self.restarted("flushing").await),
                    _ = tokio::time::sleep_until(quiet_until) => {
                        if self.now() >= self.lock().last_rx + quiet {
                            break None;
                        }
                    }
                }
            };
            let flush = match &resynced {
                Some(Some(Ok(_))) => "resumed",
                Some(Some(Err(_))) => "refused: another daemon",
                Some(None) => "link ended",
                None => "timed out",
            };
            tracing::info!(workspace = %self.config.workspace, result = flush, "flush");
            if restarts.has_changed().unwrap_or(false) {
                return Err(self.restarted("resumed").await);
            }
            match resynced {
                Some(Some(Ok(lost_events))) => {
                    let rehydrate = if self.lock().intents_unsent { self.rehydrations() } else { Vec::new() };
                    let mut i = self.lock();
                    i.intents_unsent = false;
                    for Rehydration { key, cmd, args } in rehydrate {
                        if let Err(message) = i.rehydrate(key.clone(), cmd, args) {
                            self.emit(ClientEvent::RehydrationFailed { key, message });
                        }
                    }
                    self.go_live(&mut i);
                    return Ok((ends, Recovered::Resumed { lost_events }));
                }
                None => {
                    let code = self.teardown().await;
                    tracing::info!(workspace = %self.config.workspace, code = ?code, "proxy exited");
                    self.resume_failed();
                    return Err(Failure::Attempt(unresumable(
                        RemoteError::new(Stage::Session, Kind::Transient, Remedy::Retry).with_detail(format!(
                            "no answer to FlushBufferedMessages, and nothing else for {} ms",
                            self.config.timing.heartbeat_timeout.as_millis()
                        )),
                    )));
                }
                Some(None) => {
                    let code = self.teardown().await;
                    tracing::info!(workspace = %self.config.workspace, code = ?code, "proxy exited");
                    if code == Some(ProxyExit::Superseded.code()) {
                        // A newer attempt than this one holds the daemon.
                        // Ours are numbered in order and this is our latest,
                        // so that one isn't ours: transient, and counted
                        // like any resume that reached a live daemon and
                        // failed, so a daemon held by someone else is
                        // eventually replaced, as one that refuses our
                        // session is.
                        self.resume_failed();
                        return Err(Failure::Attempt(remote_error_for_exit(code)));
                    }
                    if code != Some(ProxyExit::ServerNotRunning.code()) {
                        // Alive (or unknown: `None` is a status lost past
                        // `EXIT_WAIT`, never "not running"), yet not
                        // resumed.
                        self.resume_failed();
                        return Err(Failure::Attempt(unresumable(remote_error_for_exit(code))));
                    }
                }
                // Our daemon is gone: another now holds the identifier. Its
                // replies and sequence are not ours, so this is a restart
                // (a fresh session, in that daemon), never a resume.
                Some(Some(Err(_their_session))) => {
                    self.teardown().await;
                }
            }
            // The daemon is gone and its session with it.
            if let Some(CrashAction::Trip(err)) = self.count_crash() {
                return Err(Failure::Trip(err));
            }
        }
        // The very first session (a first connect that failed, retried in
        // the background) may still have to install the server: it gets the
        // first connect's bounds, not a reconnect's 30 s.
        let first = self.lock().sessions == 0;
        let (ends, _) = if first {
            match self.bounded_first_session().await {
                Ok(session) => session?,
                Err(limit) => {
                    self.teardown().await;
                    let showing = {
                        let mut i = self.lock();
                        // Stuck waiting for `Hello`: as a bounded attempt's
                        // Hello timeout, the next one replaces the daemon.
                        if i.last_status == Some(ConnectStatus::Handshaking) {
                            i.replace_next = true;
                        }
                        i.last_status
                    };
                    return Err(Failure::Attempt(gave_up(showing, limit)));
                }
            }
        } else {
            self.fresh_session(true).await?
        };
        let rehydrate = self.rehydrations();
        let mut i = self.lock();
        i.intents_unsent = false;
        let recovered = match self.start_session(&mut i, rehydrate) {
            Some(rehydrated) => Recovered::Restarted(rehydrated),
            None => Recovered::Started,
        };
        Ok((ends, recovered))
    }

    /// Restart server was pressed during a resume attempt, which was at
    /// `stage`: close whatever link it had, and say so.
    async fn restarted(&self, stage: &str) -> Failure {
        tracing::warn!(workspace = %self.config.workspace, stage, "restart server: abandoning the resume in flight");
        let code = self.teardown().await;
        tracing::info!(workspace = %self.config.workspace, code = ?code, "proxy exited");
        Failure::Restarted
    }

    /// A resume reached a proxy and failed anyway. Enough of those in a row
    /// and the daemon is given up on: the next attempt starts a fresh one,
    /// as an app restart would, instead of `--reconnect` forever (#5).
    fn resume_failed(&self) {
        let mut i = self.lock();
        i.resume_failures += 1;
        if i.resume_failures >= RESUME_FAILURES_BEFORE_FRESH && i.established {
            tracing::warn!(
                workspace = %self.config.workspace,
                failures = i.resume_failures,
                "the daemon can't be resumed: starting a fresh one"
            );
            i.established = false;
        }
    }

    /// The registry as requests. The rehydrator runs outside the lock: it is
    /// the caller's code.
    fn rehydrations(&self) -> Vec<Rehydration> {
        let (rehydrator, intents) = {
            let i = self.lock();
            (i.rehydrator.clone(), i.intents.clone())
        };
        match rehydrator {
            Some(rehydrator) => intents
                .iter()
                .map(|intent| {
                    let (cmd, args) = rehydrator(intent);
                    Rehydration { key: intent.key.clone(), cmd, args }
                })
                .collect(),
            None => Vec::new(),
        }
    }

    /// A daemon died: if it left its panic record, that is a crash for the
    /// breaker. `None` for a death without one (killed, idled out).
    fn count_crash(&self) -> Option<CrashAction> {
        let mut guard = self.lock();
        let i = &mut *guard;
        let now = self.now();
        let action = i.last_panic.take().map(|panic| i.breaker.on_crash(now, &panic));
        if let Some(action) = &action {
            let tripped = matches!(action, CrashAction::Trip(_));
            tracing::error!(workspace = %self.config.workspace, tripped, "daemon crashed");
        }
        action
    }

    /// An attempt got the workspace back: the incident is over.
    fn recovered(&self, recovered: Recovered) {
        let mut i = self.lock();
        i.link.on_connected();
        self.sync_state(&mut i);
        i.resume_failures = 0;
        i.incidents.resolve(&self.config.workspace);
        i.incident = None;
        i.background = None;
        i.last_panic = None;
        i.retry_now = false;
        match recovered {
            Recovered::Resumed { lost_events } => {
                self.emit(ClientEvent::Reconnected);
                if lost_events > 0 {
                    self.emit(ClientEvent::EventsLost { count: lost_events });
                }
            }
            Recovered::Restarted(rehydrated) => self.emit(ClientEvent::ServerRestarted { rehydrated }),
            Recovered::Started => {}
        }
    }

    /// The link is `Disconnected`: open an incident (unless one is already
    /// showing), settle every pending request, and schedule the background
    /// retry if `background` (a later failed round backs off). A mutation
    /// that was sent (to this daemon, or to one that died) may have taken
    /// effect, so it comes back `Unverified`; everything else fails with the
    /// incident. What was sent in this session is marked cancelled, so a
    /// later resume never runs it behind the caller's back.
    fn enter_disconnected(&self, i: &mut Inner, background: bool) {
        let error = i.link.error().cloned().expect("a Disconnected link records why");
        if let Some(shown) = i.incidents.report(&self.config.workspace, error) {
            i.incident_count += 1;
            i.incident = Some((i.incident_count, shown.clone()));
            self.emit(ClientEvent::Incident(shown));
        }
        i.intents_unsent = true;
        let failure = i.disconnected_error();
        let sent: Vec<(u32, u64)> = i.by_wire.drain().collect();
        let mut sent_keys: Vec<u64> = std::mem::take(&mut i.orphans);
        for (id, key) in sent {
            i.cancelled.insert(id);
            sent_keys.push(key);
        }
        for key in sent_keys {
            let Some(Pending { cmd, args, tx, .. }) = i.pending.remove(&key) else { continue };
            let result = match classify(&cmd) {
                RequestClass::Mutation => Ok(Outcome::Unverified { cmd, args }),
                RequestClass::Read => Err(failure.clone()),
            };
            let _ = tx.send(result);
        }
        for (_, p) in i.pending.drain() {
            let _ = p.tx.send(Err(failure.clone()));
        }
        i.queue.clear();
        let now = self.now();
        i.background = match (background, i.background.take()) {
            (false, _) => None,
            (true, None) => Some(BackgroundRetry::with_initial(now, self.config.timing.background_retry)),
            (true, Some(mut retry)) => {
                retry.on_failed(now);
                Some(retry)
            }
        };
    }

    /// While `Disconnected`: until the background retry is due, or Retry
    /// (or a wake, which makes it due now) is pressed.
    async fn wait_for_round(&self) {
        loop {
            let notified = self.wake.notified();
            let due = {
                let mut i = self.lock();
                if std::mem::take(&mut i.retry_now) {
                    return;
                }
                i.background.as_ref().map(BackgroundRetry::next_attempt_at)
            };
            match due {
                Some(at) if self.now() >= at => return,
                Some(at) => {
                    tokio::select! {
                        _ = tokio::time::sleep_until(self.epoch + at) => {}
                        _ = notified => {}
                    }
                }
                None => notified.await,
            }
        }
    }
}

/// The sending side of a link's `Ends`, held by its reader: dropped without
/// having said why the link ended (the reader panicked, or was aborted), it
/// says `ReaderGone`.
struct EndGuard {
    end: Option<mpsc::UnboundedSender<End>>,
}

impl EndGuard {
    fn send(mut self, why: End) {
        if let Some(end) = self.end.take() {
            let _ = end.send(why);
        }
    }
}

impl Drop for EndGuard {
    fn drop(&mut self) {
        if let Some(end) = self.end.take() {
            let _ = end.send(End::ReaderGone);
        }
    }
}

/// Start the thread that hands pushed events to `sink`, in order, until the
/// queue's sender is dropped (the client, or a sink replacing this one). A
/// thread rather than a task: a sink that blocks then holds up nothing of
/// the runtime's. A panic loses only its own event.
fn spawn_sink(workspace: &str, sink: EventSink) -> std::sync::mpsc::Sender<(String, Value)> {
    let (tx, rx) = std::sync::mpsc::channel::<(String, Value)>();
    let ours = workspace.to_string();
    let workspace = ours.clone();
    let started = std::thread::Builder::new().name("hut-client-events".into()).spawn(move || {
        for (name, payload) in rx {
            let call = std::panic::AssertUnwindSafe(|| sink(&name, payload));
            if std::panic::catch_unwind(call).is_err() {
                tracing::error!(workspace = %workspace, event = %name, "the event sink panicked; event dropped");
            }
        }
    });
    if let Err(e) = started {
        tracing::error!(workspace = %ours, error = %e, "could not start the event sink thread");
    }
    tx
}

/// Sleep for `limit`, or forever without one.
async fn sleep_for(limit: Option<Duration>) {
    match limit {
        Some(limit) => tokio::time::sleep(limit).await,
        None => std::future::pending().await,
    }
}

/// A connect that ran out of `limit`: transient, at the stage that was
/// showing (`Connecting` if the transport reported none).
fn gave_up(showing: Option<ConnectStatus>, limit: Duration) -> RemoteError {
    let status = showing.unwrap_or(ConnectStatus::Connecting);
    RemoteError::new(status.stage(), Kind::Transient, Remedy::Retry)
        .with_status(status)
        .with_detail(format!("no connection within {} s", limit.as_secs()))
}

/// A resume reached the daemon and failed anyway: it is alive but can't be
/// resumed, so Retry (another resume) is the wrong button, and the error
/// names Restart server instead (#4). The client goes fresh by itself after
/// enough of these (`RESUME_FAILURES_BEFORE_FRESH`); a round that ends on
/// one shows the remedy that says so. A more specific remedy (the proxy's
/// exit status had one) is kept.
fn unresumable(mut err: RemoteError) -> RemoteError {
    if err.remedy == Remedy::Retry {
        err.remedy = Remedy::RestartServer;
    }
    err
}

/// A random id for a new client, never 0 (which means "none"). `RandomState`
/// is seeded from the OS once per process and stepped for every instance,
/// so two clients never share one, in this process or another.
fn client_id() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    hasher.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
    hasher.finish().max(1)
}

/// Whether a log line starts the daemon's own panic record: `thread '…'
/// panicked at …`, bare or after the record's timestamp and `ERROR` level.
fn is_panic_record(line: &str) -> bool {
    let body = match line.split_once(' ') {
        // A record: `<RFC 3339 UTC timestamp> <LEVEL> <message>`.
        Some((stamp, rest)) if stamp.ends_with('Z') && stamp.starts_with(|c: char| c.is_ascii_digit()) => {
            match rest.strip_prefix(PANIC_LEVEL).and_then(|r| r.strip_prefix(' ')) {
                Some(message) => message,
                None => return false,
            }
        }
        _ => line,
    };
    body.starts_with(PANIC_RECORD_START) && body.contains(PANIC_RECORD_AT)
}

/// Frames out until the link is closed or a write fails. A frame larger than
/// `OUT_CHUNK` goes out in chunks, each one written counting as the link's
/// traffic (`on_progress`): an upload on a slow link holds every `Ping`
/// behind it, and would otherwise read as a dead link. Only big frames
/// count, so the heartbeat's own pings can never vouch for a link; and what
/// a dead link accepts is bounded by its buffers, after which the writes
/// block and the misses count again.
async fn write_frames(
    shared: Arc<Shared>,
    id: u64,
    mut write: WriteHalf<Box<dyn ByteStream>>,
    mut out: mpsc::UnboundedReceiver<Envelope>,
    end: mpsc::UnboundedSender<End>,
) {
    while let Some(env) = out.recv().await {
        let written = match encode_frame(&env) {
            Ok(frame) => {
                let mut ok = true;
                for chunk in frame.chunks(OUT_CHUNK) {
                    if write.write_all(chunk).await.is_err() {
                        ok = false;
                        break;
                    }
                    if frame.len() > OUT_CHUNK {
                        shared.on_progress(id, false);
                    }
                }
                ok && write.flush().await.is_ok()
            }
            Err(_) => false,
        };
        if !written {
            let _ = end.send(End::WriteFailed);
            return;
        }
    }
}

/// A `Response`'s JSON result (empty means `null`).
fn parse_result(bytes: &[u8]) -> Result<Outcome, RequestError> {
    if bytes.is_empty() {
        return Ok(Outcome::Done(Value::Null));
    }
    serde_json::from_slice(bytes)
        .map(Outcome::Done)
        .map_err(|e| RequestError::Remote { message: format!("unreadable result from the server: {e}") })
}
