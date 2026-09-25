//! T1.3: heartbeat and reconnect state machines on a fake clock. Time is a
//! `Duration` since the test's origin; nothing sleeps.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::heartbeat` — "Ping every 5 s, 5 s timeout; any traffic resets
//!   the count; 5 misses → reconnect"
//! - `zed_parity::reconnect` — "max 3 attempts, then disconnected; initial
//!   connect timeout 60 s"

use std::time::Duration;

use hut_proto::heartbeat::{
    Heartbeat, HeartbeatAction, Link, LinkState, HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT,
    INITIAL_CONNECT_TIMEOUT, MAX_MISSED_HEARTBEATS, MAX_RECONNECT_ATTEMPTS,
};
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};

fn s(secs: f64) -> Duration {
    Duration::from_secs_f64(secs)
}

mod zed_parity {
    use super::*;

    #[test]
    fn heartbeat() {
        assert_eq!(HEARTBEAT_INTERVAL, s(5.0));
        assert_eq!(HEARTBEAT_TIMEOUT, s(5.0));
        assert_eq!(MAX_MISSED_HEARTBEATS, 5);

        // Total silence from t=0: a ping every interval, each times out, and
        // the fifth miss asks for a reconnect at exactly 50 s.
        let mut hb = Heartbeat::new(s(0.0));
        let mut t = 0.0;
        for miss in 1..=5 {
            assert_eq!(hb.poll(s(t + 4.999)), HeartbeatAction::Wait);
            assert_eq!(hb.poll(s(t + 5.0)), HeartbeatAction::SendPing, "ping #{miss} at {}s", t + 5.0);
            assert_eq!(hb.poll(s(t + 9.999)), HeartbeatAction::Wait, "still inside the ping timeout");
            let expect = if miss < 5 { HeartbeatAction::Wait } else { HeartbeatAction::Reconnect };
            assert_eq!(hb.poll(s(t + 10.0)), expect, "timeout of ping #{miss}");
            assert_eq!(hb.missed(), miss);
            t += 10.0;
        }
        assert_eq!(t, 50.0);
    }

    #[test]
    fn reconnect() {
        assert_eq!(MAX_RECONNECT_ATTEMPTS, 3);
        let mut link = Link::new(s(0.0));
        link.on_connected();
        link.on_link_lost();
        assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
        link.on_reconnect_failed();
        assert_eq!(link.state(), LinkState::Reconnecting { attempt: 2 });
        link.on_reconnect_failed();
        assert_eq!(link.state(), LinkState::Reconnecting { attempt: 3 });
        link.on_reconnect_failed();
        assert_eq!(link.state(), LinkState::Disconnected, "three attempts, then disconnected");
    }

    #[test]
    fn initial_connect_timeout() {
        assert_eq!(INITIAL_CONNECT_TIMEOUT, s(60.0));
        let mut link = Link::new(s(10.0));
        assert_eq!(link.poll(s(69.999)), LinkState::Connecting);
        assert_eq!(link.poll(s(70.0)), LinkState::Disconnected);
    }
}

#[test]
fn an_answered_ping_clears_the_miss_count_and_restarts_the_interval() {
    let mut hb = Heartbeat::new(s(0.0));
    assert_eq!(hb.poll(s(5.0)), HeartbeatAction::SendPing);
    hb.on_traffic(s(7.0));
    assert_eq!(hb.missed(), 0);
    assert_eq!(hb.poll(s(11.999)), HeartbeatAction::Wait, "the ping was answered; no timeout at 10 s");
    assert_eq!(hb.poll(s(12.0)), HeartbeatAction::SendPing, "next ping one interval after the answer");
}

#[test]
fn any_traffic_resets_the_count_after_misses() {
    let mut hb = Heartbeat::new(s(0.0));
    for t in [5.0, 10.0, 15.0, 20.0, 25.0, 30.0] {
        hb.poll(s(t));
    }
    assert_eq!(hb.missed(), 3);
    hb.on_traffic(s(31.0));
    assert_eq!(hb.missed(), 0, "a response to anything proves the link is alive");
    assert_eq!(hb.poll(s(35.999)), HeartbeatAction::Wait);
    assert_eq!(hb.poll(s(36.0)), HeartbeatAction::SendPing);
}

#[test]
fn steady_traffic_never_pings() {
    let mut hb = Heartbeat::new(s(0.0));
    for i in 1..100 {
        let t = i as f64 * 4.0;
        hb.on_traffic(s(t));
        assert_eq!(hb.poll(s(t + 0.5)), HeartbeatAction::Wait);
    }
    assert_eq!(hb.missed(), 0);
}

#[test]
fn a_successful_reconnect_restores_the_full_attempt_budget() {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    link.on_link_lost();
    link.on_reconnect_failed();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 2 });
    link.on_connected();
    assert_eq!(link.state(), LinkState::Connected);
    link.on_link_lost();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
}

#[test]
fn a_connected_link_ignores_the_initial_timeout() {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    assert_eq!(link.poll(s(3600.0)), LinkState::Connected);
}

#[test]
fn restart_reconnect_from_disconnected_runs_a_new_round() {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    link.on_link_lost();
    for _ in 0..3 {
        link.on_reconnect_failed();
    }
    assert_eq!(link.state(), LinkState::Disconnected);
    link.restart_reconnect();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
}

// ---- wave 1 review follow-ups -------------------------------------------------

fn auth_failure() -> RemoteError {
    RemoteError::new(Stage::Auth, Kind::Fixable, Remedy::OpenTerminalOnHost)
        .with_status(ConnectStatus::Authenticating)
        .with_detail("permission denied (publickey)")
}

#[test]
fn a_failed_initial_connect_goes_straight_to_disconnected_with_its_error() {
    // Zed: reconnect attempts are for a link that was connected; a failed
    // initial connect surfaces its error at once.
    let mut link = Link::new(s(0.0));
    assert_eq!(link.error(), None);
    link.on_connect_failed(auth_failure());
    assert_eq!(link.state(), LinkState::Disconnected, "no reconnect attempts after a failed first connect");
    assert_eq!(link.error(), Some(&auth_failure()));
    assert_eq!(link.poll(s(3600.0)), LinkState::Disconnected);
}

#[test]
fn a_connect_failure_outside_connecting_changes_nothing() {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    link.on_connect_failed(auth_failure());
    assert_eq!(link.state(), LinkState::Connected, "a connected link's failures arrive as on_link_lost");
    assert_eq!(link.error(), None);

    link.on_link_lost();
    link.on_connect_failed(auth_failure());
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 }, "attempt failures are on_reconnect_failed");
}

#[test]
fn connecting_again_clears_the_error() {
    let mut link = Link::new(s(0.0));
    link.on_connect_failed(auth_failure());
    link.restart_reconnect();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
    link.on_connected();
    assert_eq!(link.state(), LinkState::Connected);
    assert_eq!(link.error(), None, "a working link has no error to show");
}

fn reconnecting_at(attempt: u32) -> Link {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    link.on_link_lost();
    for _ in 1..attempt {
        link.on_reconnect_failed();
    }
    assert_eq!(link.state(), LinkState::Reconnecting { attempt });
    link
}

#[test]
fn a_wake_during_reconnecting_resets_to_attempt_1() {
    let mut link = reconnecting_at(3);
    link.on_wake();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
    // The full budget again: three more failures before Disconnected.
    link.on_reconnect_failed();
    link.on_reconnect_failed();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 3 });
    link.on_reconnect_failed();
    assert_eq!(link.state(), LinkState::Disconnected);
}

#[test]
fn a_network_change_during_reconnecting_resets_to_attempt_1() {
    let mut link = reconnecting_at(2);
    link.on_network_change();
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 1 });
}

#[test]
fn a_wake_or_network_change_leaves_other_states_alone() {
    let mut connecting = Link::new(s(0.0));
    connecting.on_wake();
    connecting.on_network_change();
    assert_eq!(connecting.state(), LinkState::Connecting);

    let mut connected = Link::new(s(0.0));
    connected.on_connected();
    connected.on_wake();
    connected.on_network_change();
    assert_eq!(connected.state(), LinkState::Connected);
}
