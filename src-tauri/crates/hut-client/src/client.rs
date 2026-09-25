// `RemoteClient`: one workspace's session with hut-server.
//
// Connect: the transport starts a fresh proxy, the client sends its `Hello`
// and requires the server's `proto` to match exactly (a mismatch restarts
// the daemon once, then is a `Bug`), and the negotiated caps are the ones
// both sides have. The initial connect gives up after 60 s.
//
// Session: every request gets the next envelope id and resolves when an
// envelope with `responding_to` = that id arrives. Every send carries
// `ack_id` = the highest id received, so each side trims its replay buffer.
// A `Ping` goes out after 5 s of silence and must be answered within 5 s;
// five misses in a row, or the stream ending, start a reconnect.
//
// Reconnect (Zed's): up to 3 attempts with `proxy --reconnect`, each followed
// by `FlushBufferedMessages` and a resend of everything unacknowledged.
// Requests made meanwhile are queued, not failed. When the attempts run out
// the workspace is `Disconnected`: queued and new requests fail with one
// grouped incident, and a background retry (30 s doubling to 5 min, reset by
// `on_wake`/`on_network_change`) keeps trying.
//
// Daemon restart (the plan's, not Zed's): if `--reconnect` finds no daemon,
// the client starts a fresh one, replays the rehydration registry into it,
// resends unacknowledged reads, and hands every unacknowledged mutation back
// as `Outcome::Unverified` for the caller to check. Three crashes in 5 min
// trip the breaker, which stops with a `Bug` carrying the panic text.

use std::sync::Arc;

use hut_proto::heartbeat::LinkState;
use hut_proto::hello::{Hello, Negotiated};
use hut_proto::{ConnectStatus, RemoteError};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::transport::Transport;

/// How a client identifies itself and what it asks for.
#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// The workspace this session serves: the key incidents are grouped by.
    pub workspace: String,
    /// Our `Hello`: this build's `PROTO_VERSION`, version, and caps.
    pub hello: Hello,
    /// Most unacknowledged envelopes the client buffers for replay.
    pub replay_capacity: usize,
}

impl ClientConfig {
    /// This build's hello (`PROTO_VERSION`, the crate version, every cap
    /// the app can use) for `workspace`.
    pub fn new(workspace: impl Into<String>) -> Self {
        let _ = workspace.into();
        todo!("ClientConfig::new")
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
    /// user sees one "server restarted" note. `rehydrated` intents were
    /// replayed into it.
    ServerRestarted { rehydrated: usize },
    /// A new incident to show: one per workspace per incident, never one per
    /// failed request.
    Incident(RemoteError),
    /// A line from the daemon's log stream.
    ServerLog(String),
}

/// A request's successful result.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The server answered: the command's JSON result.
    Done(Value),
    /// A mutation was in flight when its daemon died. It may or may not have
    /// taken effect, and it was not resent: the caller checks (stat, hash,
    /// agent dir) before offering a retry.
    Unverified { cmd: String, args: Value },
}

/// Why a request produced no outcome.
#[derive(Debug, Clone, PartialEq)]
pub enum RequestError {
    /// The server ran the command and it failed (its `ErrorPayload`).
    Remote { message: String },
    /// The workspace is `Disconnected`. Every request failed by the same
    /// incident carries the same `incident` number.
    Disconnected { incident: u64, error: RemoteError },
}

/// Something the client asked the daemon to hold open (an LSP document, a
/// watch, a pty), recorded so a fresh daemon can be given it again. Opaque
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

/// One workspace's connection to hut-server.
pub struct RemoteClient {
    _private: (),
}

impl RemoteClient {
    /// A client that has not connected yet; `subscribe` before `connect` to
    /// see every stage.
    pub fn new(transport: Arc<dyn Transport>, config: ClientConfig) -> Self {
        let _ = (transport, config);
        todo!("RemoteClient::new")
    }

    /// Events from now on.
    pub fn subscribe(&self) -> broadcast::Receiver<ClientEvent> {
        todo!("RemoteClient::subscribe")
    }

    /// The initial connect and handshake. On failure the workspace is
    /// `Disconnected` with the returned error; there are no reconnect
    /// attempts for a link that never came up.
    pub async fn connect(&self) -> Result<Negotiated, RemoteError> {
        todo!("RemoteClient::connect")
    }

    /// The workspace chip's state.
    pub fn state(&self) -> LinkState {
        todo!("RemoteClient::state")
    }

    /// Why the workspace is `Disconnected`, if it is.
    pub fn error(&self) -> Option<RemoteError> {
        todo!("RemoteClient::error")
    }

    /// The last successful handshake.
    pub fn negotiated(&self) -> Option<Negotiated> {
        todo!("RemoteClient::negotiated")
    }

    /// Run `cmd` on the server. Queued while reconnecting; fails at once
    /// (with the open incident) while disconnected.
    pub async fn request(&self, cmd: &str, args: Value) -> Result<Outcome, RequestError> {
        let _ = (cmd, args);
        todo!("RemoteClient::request")
    }

    /// Envelopes sent and not yet acknowledged by the server.
    pub fn unacked(&self) -> usize {
        todo!("RemoteClient::unacked")
    }

    /// The Mac woke from sleep: restart the reconnect budget, or retry now
    /// if disconnected, and reset the background backoff.
    pub fn on_wake(&self) {
        todo!("RemoteClient::on_wake")
    }

    /// Network reachability changed: same as a wake.
    pub fn on_network_change(&self) {
        todo!("RemoteClient::on_network_change")
    }

    /// The user pressed Retry: a new round of reconnect attempts now.
    pub fn retry(&self) {
        todo!("RemoteClient::retry")
    }

    /// Record something to replay into a fresh daemon; replaces an intent
    /// with the same key.
    pub fn record_intent(&self, intent: Intent) {
        let _ = intent;
        todo!("RemoteClient::record_intent")
    }

    /// Stop replaying the intent `key` (the document closed, the watch
    /// ended).
    pub fn forget_intent(&self, key: &str) {
        let _ = key;
        todo!("RemoteClient::forget_intent")
    }

    /// The registry, in recording order.
    pub fn intents(&self) -> Vec<Intent> {
        todo!("RemoteClient::intents")
    }

    /// How intents become requests when a fresh daemon is rehydrated.
    pub fn set_rehydrator(&self, rehydrator: Rehydrator) {
        let _ = rehydrator;
        todo!("RemoteClient::set_rehydrator")
    }

    /// Close the session: drop the connection and stop every task.
    pub async fn shutdown(&self) {
        todo!("RemoteClient::shutdown")
    }
}
