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

use crate::RemoteError;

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
pub struct Heartbeat {
    /// When the next ping is due, if none is outstanding.
    next_ping_at: Duration,
    /// When the outstanding ping times out.
    ping_deadline: Option<Duration>,
    missed: u32,
}

impl Heartbeat {
    /// A freshly connected link at time `now`: the first ping is due one
    /// interval later.
    pub fn new(now: Duration) -> Self {
        Self { next_ping_at: now + HEARTBEAT_INTERVAL, ping_deadline: None, missed: 0 }
    }

    /// Any incoming envelope (including the ping's answer) arrived at `now`.
    pub fn on_traffic(&mut self, now: Duration) {
        self.missed = 0;
        self.ping_deadline = None;
        self.next_ping_at = now + HEARTBEAT_INTERVAL;
    }

    /// Advance to `now` and say what is due. Once the misses reach
    /// `MAX_MISSED_HEARTBEATS` it keeps answering `Reconnect` until traffic
    /// arrives.
    pub fn poll(&mut self, now: Duration) -> HeartbeatAction {
        if self.missed >= MAX_MISSED_HEARTBEATS {
            return HeartbeatAction::Reconnect;
        }
        match self.ping_deadline {
            Some(deadline) if now >= deadline => {
                self.missed += 1;
                self.ping_deadline = None;
                self.next_ping_at = deadline + HEARTBEAT_INTERVAL;
                if self.missed >= MAX_MISSED_HEARTBEATS {
                    HeartbeatAction::Reconnect
                } else {
                    HeartbeatAction::Wait
                }
            }
            Some(_) => HeartbeatAction::Wait,
            None if now >= self.next_ping_at => {
                self.ping_deadline = Some(now + HEARTBEAT_TIMEOUT);
                HeartbeatAction::SendPing
            }
            None => HeartbeatAction::Wait,
        }
    }

    /// Consecutive unanswered pings.
    pub fn missed(&self) -> u32 {
        self.missed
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
pub struct Link {
    state: LinkState,
    /// When the initial connect began; it times out from here.
    started_at: Duration,
    /// The failure that ended the initial connect, until a connect succeeds.
    error: Option<RemoteError>,
}

impl Link {
    /// Start the initial connect at `now`.
    pub fn new(now: Duration) -> Self {
        Self { state: LinkState::Connecting, started_at: now, error: None }
    }

    pub fn state(&self) -> LinkState {
        self.state
    }

    /// Advance to `now`; an initial connect older than
    /// `INITIAL_CONNECT_TIMEOUT` gives up (`Disconnected`).
    pub fn poll(&mut self, now: Duration) -> LinkState {
        if self.state == LinkState::Connecting && now >= self.started_at + INITIAL_CONNECT_TIMEOUT {
            self.state = LinkState::Disconnected;
        }
        self.state
    }

    /// The initial connect or a reconnect attempt succeeded. The next loss
    /// gets the full attempt budget again, and there is no error to show.
    pub fn on_connected(&mut self) {
        self.state = LinkState::Connected;
        self.error = None;
    }

    /// The heartbeat asked for a reconnect (or the transport closed). Only a
    /// connected link starts reconnecting; a loss during an attempt is that
    /// attempt failing (`on_reconnect_failed`).
    pub fn on_link_lost(&mut self) {
        if self.state == LinkState::Connected {
            self.state = LinkState::Reconnecting { attempt: 1 };
        }
    }

    /// The current reconnect attempt failed.
    pub fn on_reconnect_failed(&mut self) {
        if let LinkState::Reconnecting { attempt } = self.state {
            self.state = if attempt < MAX_RECONNECT_ATTEMPTS {
                LinkState::Reconnecting { attempt: attempt + 1 }
            } else {
                LinkState::Disconnected
            };
        }
    }

    /// The initial connect failed with `err`: no reconnect attempts, straight
    /// to `Disconnected`, keeping `err` for the UI. Zed's reconnect attempts
    /// are for a link that was up; a first connect that fails shows its error
    /// at once. Outside `Connecting` it does nothing: a connected link's
    /// failures arrive as `on_link_lost`, an attempt's as `on_reconnect_failed`.
    pub fn on_connect_failed(&mut self, err: RemoteError) {
        if self.state == LinkState::Connecting {
            self.state = LinkState::Disconnected;
            self.error = Some(err);
        }
    }

    /// Why the initial connect failed, until a connect succeeds.
    pub fn error(&self) -> Option<&RemoteError> {
        self.error.as_ref()
    }

    /// The Mac woke from sleep: a reconnect round in progress starts over at
    /// attempt 1 with the full budget, since failures while asleep or off the
    /// network say nothing about the host. `Disconnected` is the background
    /// retry's business (`recovery::BackgroundRetry::on_wake`, then
    /// `restart_reconnect`).
    pub fn on_wake(&mut self) {
        if let LinkState::Reconnecting { .. } = self.state {
            self.state = LinkState::Reconnecting { attempt: 1 };
        }
    }

    /// Network reachability changed: same as a wake.
    pub fn on_network_change(&mut self) {
        self.on_wake();
    }

    /// From `Disconnected`, run a new round of Zed's reconnect attempts (the
    /// background retry, a wake, or the user pressed Retry).
    pub fn restart_reconnect(&mut self) {
        if self.state == LinkState::Disconnected {
            self.state = LinkState::Reconnecting { attempt: 1 };
        }
    }
}
