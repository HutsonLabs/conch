// Heartbeat and reconnect state machines with Zed's constants
// (zed `crates/remote/src/remote_client.rs`: HEARTBEAT_INTERVAL,
// HEARTBEAT_TIMEOUT, MAX_MISSED_HEARTBEATS, MAX_RECONNECT_ATTEMPTS, and the
// initial connection timeout).
//
// Zed's loop: every 5 s without traffic, send a `Ping` and wait up to 5 s for
// the answer. An unanswered ping is a miss; any incoming traffic clears the
// count and restarts the interval. Five misses in a row and the client
// reconnects, up to 3 attempts before the connection is declared lost. Both
// machines are pure: the caller passes `now` and performs the returned action.

use std::time::Duration;

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_MISSED_HEARTBEATS: u32 = 5;
pub const MAX_RECONNECT_ATTEMPTS: u32 = 3;
pub const INITIAL_CONNECT_TIMEOUT: Duration = Duration::from_secs(60);

/// What the transport should do after `Heartbeat::poll`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeartbeatAction {
    /// Nothing is due.
    Wait,
    /// Send a `Ping` now.
    SendPing,
    /// Too many misses: tear the link down and reconnect.
    Reconnect,
}

/// Liveness tracking for one connected link.
#[derive(Debug)]
pub struct Heartbeat {}

impl Heartbeat {
    /// A freshly connected link at time `now`: the first ping is due one
    /// interval later.
    pub fn new(now: Duration) -> Self {
        let _ = now;
        todo!("A1.3")
    }

    /// Any incoming envelope (including the ping's answer) arrived at `now`.
    pub fn on_traffic(&mut self, now: Duration) {
        let _ = now;
        todo!("A1.3")
    }

    /// Advance to `now` and say what is due.
    pub fn poll(&mut self, now: Duration) -> HeartbeatAction {
        let _ = now;
        todo!("A1.3")
    }

    /// Consecutive unanswered pings.
    pub fn missed(&self) -> u32 {
        todo!("A1.3")
    }
}

/// The workspace-visible connection state (the chip in the UI).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    /// The initial connect is in progress.
    Connecting,
    Connected,
    /// Reconnect attempt `attempt` (1-based) is in progress.
    Reconnecting { attempt: u32 },
    Disconnected,
}

/// Connect/reconnect bookkeeping around one workspace's link.
#[derive(Debug)]
pub struct Link {}

impl Link {
    /// Start the initial connect at `now`.
    pub fn new(now: Duration) -> Self {
        let _ = now;
        todo!("A1.3")
    }

    pub fn state(&self) -> LinkState {
        todo!("A1.3")
    }

    /// Advance to `now`; an initial connect older than
    /// `INITIAL_CONNECT_TIMEOUT` gives up (`Disconnected`).
    pub fn poll(&mut self, now: Duration) -> LinkState {
        let _ = now;
        todo!("A1.3")
    }

    /// The initial connect or a reconnect attempt succeeded.
    pub fn on_connected(&mut self) {
        todo!("A1.3")
    }

    /// The heartbeat asked for a reconnect (or the transport closed).
    pub fn on_link_lost(&mut self) {
        todo!("A1.3")
    }

    /// The current reconnect attempt failed.
    pub fn on_reconnect_failed(&mut self) {
        todo!("A1.3")
    }

    /// From `Disconnected`, run a new round of Zed's reconnect attempts (the
    /// background retry, a wake, or the user pressed Retry).
    pub fn restart_reconnect(&mut self) {
        todo!("A1.3")
    }
}
