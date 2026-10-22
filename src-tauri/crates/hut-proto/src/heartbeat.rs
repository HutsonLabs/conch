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

use crate::{ConnectStatus, Kind, Remedy, RemoteError, Stage};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_MISSED_HEARTBEATS: u32 = 5;
/// The miss limit while the app is in front of the user (#14): a half-open
/// link there is someone staring at a frozen workspace, and three misses
/// (~30 s) notice it sooner than Zed's five (~50 s). Not lower: a laptop on
/// a congested Wi-Fi drops a ping or two without the link being dead, and a
/// needless reconnect costs a resume. In the background the full five stand,
/// since nobody is waiting and a wake or a network change probes anyway.
pub const FOREGROUND_MISSED_HEARTBEATS: u32 = 3;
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
    interval: Duration,
    timeout: Duration,
    /// The outstanding ping is a probe (`probe`): its miss alone gives up.
    probing: bool,
    /// Misses in a row that give up on the link (`set_max_missed`).
    max_missed: u32,
}

impl Heartbeat {
    /// A freshly connected link at time `now`: the first ping is due one
    /// interval later.
    pub fn new(now: Duration) -> Self {
        Self::with_timing(now, HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT)
    }

    /// Like [`Heartbeat::new`], pinging after `interval` of silence and
    /// waiting `timeout` for each answer instead of Zed's 5 s and 5 s. The
    /// app shortens both for tests that cut a link and must see it noticed
    /// quickly; the miss limit stays Zed's (`set_max_missed` changes it).
    pub fn with_timing(now: Duration, interval: Duration, timeout: Duration) -> Self {
        Self {
            next_ping_at: now + interval,
            ping_deadline: None,
            missed: 0,
            interval,
            timeout,
            probing: false,
            max_missed: MAX_MISSED_HEARTBEATS,
        }
    }

    /// Give up after `max` misses in a row instead (at least one), from the
    /// next `poll` on: [`FOREGROUND_MISSED_HEARTBEATS`] while the app is in
    /// front, [`MAX_MISSED_HEARTBEATS`] again when it isn't. Lowered below
    /// the misses already counted, the next `poll` gives up: those misses
    /// happened, and the new limit says they are enough.
    pub fn set_max_missed(&mut self, max: u32) {
        self.max_missed = max.max(1);
    }

    /// The misses in a row that give up on the link.
    pub fn max_missed(&self) -> u32 {
        self.max_missed
    }

    /// Any incoming envelope (including the ping's answer) arrived at `now`.
    pub fn on_traffic(&mut self, now: Duration) {
        self.missed = 0;
        self.ping_deadline = None;
        self.probing = false;
        self.next_ping_at = now + self.interval;
    }

    /// The Mac woke, or the network changed, while connected: the link may
    /// have died meanwhile without a word (a half-open TCP session), and
    /// five misses would take ~50 s to say so. The caller sends a `Ping`
    /// now; if nothing at all arrives within `timeout`, the next `poll`
    /// answers `Reconnect`: one miss, not five. Traffic clears it as usual.
    pub fn probe(&mut self, now: Duration, timeout: Duration) {
        self.ping_deadline = Some(now + timeout);
        self.probing = true;
    }

    /// A probe is outstanding.
    pub fn probing(&self) -> bool {
        self.probing
    }

    /// Advance to `now` and say what is due. Once the misses reach the limit
    /// (`MAX_MISSED_HEARTBEATS` unless `set_max_missed` changed it) it keeps
    /// answering `Reconnect` until traffic arrives.
    pub fn poll(&mut self, now: Duration) -> HeartbeatAction {
        if self.missed >= self.max_missed {
            return HeartbeatAction::Reconnect;
        }
        match self.ping_deadline {
            Some(deadline) if now >= deadline && self.probing => {
                self.missed = self.max_missed;
                self.ping_deadline = None;
                HeartbeatAction::Reconnect
            }
            Some(deadline) if now >= deadline => {
                self.missed += 1;
                self.ping_deadline = None;
                self.next_ping_at = deadline + self.interval;
                if self.missed >= self.max_missed {
                    HeartbeatAction::Reconnect
                } else {
                    HeartbeatAction::Wait
                }
            }
            Some(_) => HeartbeatAction::Wait,
            None if now >= self.next_ping_at => {
                self.ping_deadline = Some(now + self.timeout);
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
    /// Why the link is `Disconnected`: always the most recent failure.
    error: Option<RemoteError>,
    /// What each failed attempt of the current reconnect round ran into, for
    /// the error recorded when the round runs out.
    tried: Vec<String>,
}

impl Link {
    /// Start the initial connect at `now`.
    pub fn new(now: Duration) -> Self {
        Self { state: LinkState::Connecting, started_at: now, error: None, tried: Vec::new() }
    }

    pub fn state(&self) -> LinkState {
        self.state
    }

    /// Advance to `now`; an initial connect older than
    /// `INITIAL_CONNECT_TIMEOUT` gives up (`Disconnected`) with a transient
    /// connect error, so the chip can say why and offer Retry.
    pub fn poll(&mut self, now: Duration) -> LinkState {
        if self.state == LinkState::Connecting && now >= self.started_at + INITIAL_CONNECT_TIMEOUT {
            self.state = LinkState::Disconnected;
            self.error = Some(
                connect_gave_up().with_detail(format!(
                    "no connection within {} s",
                    INITIAL_CONNECT_TIMEOUT.as_secs()
                )),
            );
        }
        self.state
    }

    /// The initial connect or a reconnect attempt succeeded. The next loss
    /// gets the full attempt budget again, and there is no error to show.
    pub fn on_connected(&mut self) {
        self.state = LinkState::Connected;
        self.error = None;
        self.tried.clear();
    }

    /// The heartbeat asked for a reconnect (or the transport closed). Only a
    /// connected link starts reconnecting; a loss during an attempt is that
    /// attempt failing (`on_reconnect_failed`).
    pub fn on_link_lost(&mut self) {
        if self.state == LinkState::Connected {
            self.state = LinkState::Reconnecting { attempt: 1 };
        }
    }

    /// The current reconnect attempt failed with `err`. Its detail joins the
    /// round's `tried` list; the last attempt of the round leaves the link
    /// `Disconnected` with that attempt's error (so an auth or host-key
    /// failure shows its own remedy, not Retry) carrying every attempt's
    /// detail, replacing whatever an earlier round recorded.
    pub fn on_reconnect_failed(&mut self, err: RemoteError) {
        if let LinkState::Reconnecting { attempt } = self.state {
            self.tried.push(format!("reconnect attempt {attempt}: {}", err.detail));
            if attempt < MAX_RECONNECT_ATTEMPTS {
                self.state = LinkState::Reconnecting { attempt: attempt + 1 };
            } else {
                self.state = LinkState::Disconnected;
                self.error = Some(err.with_tried(std::mem::take(&mut self.tried)));
            }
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

    /// Why the link is `Disconnected`: the most recent failure (a failed or
    /// timed-out initial connect, or a reconnect round that ran out). `None`
    /// while connecting, connected, or reconnecting.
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
            self.tried.clear();
        }
    }

    /// Network reachability changed: same as a wake.
    pub fn on_network_change(&mut self) {
        self.on_wake();
    }

    /// From `Disconnected`, run a new round of Zed's reconnect attempts (the
    /// background retry, a wake, or the user pressed Retry). The previous
    /// error is dropped: it no longer describes a link that is trying again,
    /// and the round records its own if it fails.
    pub fn restart_reconnect(&mut self) {
        if self.state == LinkState::Disconnected {
            self.state = LinkState::Reconnecting { attempt: 1 };
            self.error = None;
            self.tried.clear();
        }
    }
}

/// The error for an initial connect that timed out, the one failure with no
/// transport error to report: transient, so Retry is the remedy.
fn connect_gave_up() -> RemoteError {
    RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_status(ConnectStatus::Connecting)
}
