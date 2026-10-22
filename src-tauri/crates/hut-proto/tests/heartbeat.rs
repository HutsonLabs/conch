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
    FOREGROUND_MISSED_HEARTBEATS, INITIAL_CONNECT_TIMEOUT, MAX_MISSED_HEARTBEATS, MAX_RECONNECT_ATTEMPTS,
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
        link.on_reconnect_failed(refused());
        assert_eq!(link.state(), LinkState::Reconnecting { attempt: 2 });
        link.on_reconnect_failed(refused());
        assert_eq!(link.state(), LinkState::Reconnecting { attempt: 3 });
        link.on_reconnect_failed(refused());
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
fn in_the_foreground_three_misses_give_up() {
    assert_eq!(FOREGROUND_MISSED_HEARTBEATS, 3);
    let mut hb = Heartbeat::new(s(0.0));
    hb.set_max_missed(FOREGROUND_MISSED_HEARTBEATS);
    let mut t = 0.0;
    for miss in 1..=3 {
        assert_eq!(hb.poll(s(t + 5.0)), HeartbeatAction::SendPing);
        let expect = if miss < 3 { HeartbeatAction::Wait } else { HeartbeatAction::Reconnect };
        assert_eq!(hb.poll(s(t + 10.0)), expect, "timeout of ping #{miss}");
        t += 10.0;
    }
    assert_eq!(t, 30.0, "a half-open link in front of the user is noticed in 30 s, not 50 s");
}

#[test]
fn the_miss_limit_changes_mid_count() {
    // Two misses in the background, then the window comes to the front:
    // the third miss gives up.
    let mut hb = Heartbeat::new(s(0.0));
    for t in [5.0, 10.0, 15.0, 20.0] {
        hb.poll(s(t));
    }
    assert_eq!(hb.missed(), 2);
    hb.set_max_missed(FOREGROUND_MISSED_HEARTBEATS);
    assert_eq!(hb.poll(s(25.0)), HeartbeatAction::SendPing);
    assert_eq!(hb.poll(s(30.0)), HeartbeatAction::Reconnect);

    // Four misses, then to the front: those misses are already enough.
    let mut hb = Heartbeat::new(s(0.0));
    for t in [5.0, 10.0, 15.0, 20.0, 25.0, 30.0, 35.0, 40.0] {
        hb.poll(s(t));
    }
    assert_eq!(hb.missed(), 4);
    hb.set_max_missed(FOREGROUND_MISSED_HEARTBEATS);
    assert_eq!(hb.poll(s(40.1)), HeartbeatAction::Reconnect);

    // Back to the background before the third: Zed's five again.
    let mut hb = Heartbeat::new(s(0.0));
    hb.set_max_missed(FOREGROUND_MISSED_HEARTBEATS);
    for t in [5.0, 10.0, 15.0, 20.0] {
        hb.poll(s(t));
    }
    hb.set_max_missed(MAX_MISSED_HEARTBEATS);
    assert_eq!(hb.poll(s(25.0)), HeartbeatAction::SendPing);
    assert_eq!(hb.poll(s(30.0)), HeartbeatAction::Wait, "three of five");
    assert_eq!(hb.max_missed(), MAX_MISSED_HEARTBEATS);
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
    link.on_reconnect_failed(refused());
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
        link.on_reconnect_failed(refused());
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
        link.on_reconnect_failed(refused());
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
    link.on_reconnect_failed(refused());
    link.on_reconnect_failed(refused());
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 3 });
    link.on_reconnect_failed(refused());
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

// ---- wave 1 review follow-ups, round 2 ----------------------------------------
//
// A `Disconnected` link always carries the failure that put it there, and it
// is always the most recent one: the workspace chip shows "disconnected, with
// the failed stage and reason" (docs/plans/remote-server.md T8.2), so a stale
// or missing error would explain the wrong thing or nothing.

fn transient_connect_failure(err: &RemoteError) {
    assert_eq!(err.stage, Stage::Connect);
    assert_eq!(err.kind, Kind::Transient);
    assert!(err.retryable);
    assert_eq!(err.remedy, Remedy::Retry);
    assert_eq!(err.status, Some(ConnectStatus::Connecting));
}

#[test]
fn an_initial_connect_timeout_records_a_connect_error() {
    let mut link = Link::new(s(0.0));
    assert_eq!(link.poll(INITIAL_CONNECT_TIMEOUT), LinkState::Disconnected);
    let err = link.error().expect("a timed-out connect says why it is disconnected");
    transient_connect_failure(err);
}

#[test]
fn polling_before_the_timeout_records_nothing() {
    let mut link = Link::new(s(0.0));
    link.poll(s(59.999));
    assert_eq!(link.error(), None);
}

#[test]
fn a_new_reconnect_round_clears_the_previous_error() {
    let mut link = Link::new(s(0.0));
    link.on_connect_failed(auth_failure());
    link.restart_reconnect();
    assert_eq!(link.error(), None, "the old failure no longer describes the link while it retries");
}

#[test]
fn a_reconnect_round_that_fails_records_its_own_error() {
    // The first connect failed on auth; the retry round fails for some other
    // reason. The chip must not keep blaming auth.
    let mut link = Link::new(s(0.0));
    link.on_connect_failed(auth_failure());
    link.restart_reconnect();
    for _ in 0..MAX_RECONNECT_ATTEMPTS {
        link.on_reconnect_failed(refused());
    }
    assert_eq!(link.state(), LinkState::Disconnected);
    let err = link.error().expect("an exhausted round says why it is disconnected");
    transient_connect_failure(err);
    assert_eq!(err.tried.len(), MAX_RECONNECT_ATTEMPTS as usize, "one entry per failed attempt");
}

#[test]
fn losing_a_connected_link_for_good_records_an_error() {
    let mut link = reconnecting_at(1);
    for _ in 0..MAX_RECONNECT_ATTEMPTS {
        link.on_reconnect_failed(refused());
    }
    assert_eq!(link.state(), LinkState::Disconnected);
    transient_connect_failure(link.error().expect("a lost link says why"));
}

#[test]
fn a_failed_attempt_short_of_the_budget_records_nothing() {
    let mut link = reconnecting_at(1);
    link.on_reconnect_failed(refused());
    assert_eq!(link.state(), LinkState::Reconnecting { attempt: 2 });
    assert_eq!(link.error(), None);
}

// ---- wave 1 review follow-ups, round 3 ----------------------------------------
//
// Each reconnect attempt reports why it failed. The round's error is the last
// attempt's, so an attempt that failed on auth or a changed host key shows the
// fixable remedy instead of blaming the network and offering Retry, and
// `tried[]` names what each attempt ran into (plan §1: "which step failed,
// what it already tried").

/// A reconnect attempt that failed on the network: the ordinary transient case.
fn refused() -> RemoteError {
    RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
        .with_status(ConnectStatus::Connecting)
        .with_detail("connection refused")
}

fn host_key_changed() -> RemoteError {
    RemoteError::new(Stage::HostKey, Kind::Fixable, Remedy::OpenTerminalOnHost)
        .with_status(ConnectStatus::Authenticating)
        .with_detail("host key for devbox changed")
}

#[test]
fn an_exhausted_round_keeps_the_last_attempts_error() {
    let mut link = reconnecting_at(1);
    link.on_reconnect_failed(refused());
    link.on_reconnect_failed(refused());
    link.on_reconnect_failed(auth_failure());
    assert_eq!(link.state(), LinkState::Disconnected);
    let err = link.error().expect("an exhausted round says why");
    assert_eq!(err.stage, Stage::Auth);
    assert_eq!(err.kind, Kind::Fixable);
    assert!(!err.retryable, "a revoked key won't come back by retrying");
    assert_eq!(err.remedy, Remedy::OpenTerminalOnHost);
    assert_eq!(err.status, Some(ConnectStatus::Authenticating));
    assert_eq!(err.detail, "permission denied (publickey)");
}

#[test]
fn an_exhausted_round_lists_what_each_attempt_ran_into() {
    let mut link = reconnecting_at(1);
    link.on_reconnect_failed(refused());
    link.on_reconnect_failed(auth_failure());
    link.on_reconnect_failed(host_key_changed());
    let err = link.error().expect("an exhausted round says why");
    assert_eq!(err.stage, Stage::HostKey);
    assert_eq!(err.kind, Kind::Fixable);
    assert_eq!(err.tried.len(), MAX_RECONNECT_ATTEMPTS as usize);
    for (entry, detail) in err.tried.iter().zip(["connection refused", "permission denied (publickey)", "host key for devbox changed"]) {
        assert!(entry.contains(detail), "{entry:?} should say {detail:?}");
    }
}

#[test]
fn the_initial_connect_timeout_still_blames_connect() {
    // Only the initial-connect timeout has no transport error to report.
    let mut link = Link::new(s(0.0));
    link.poll(INITIAL_CONNECT_TIMEOUT);
    let err = link.error().unwrap();
    transient_connect_failure(err);
    assert!(err.tried.is_empty());
}

#[test]
fn a_wake_mid_round_starts_the_tried_list_over() {
    let mut link = reconnecting_at(3);
    link.on_wake();
    for _ in 0..MAX_RECONNECT_ATTEMPTS {
        link.on_reconnect_failed(refused());
    }
    assert_eq!(link.state(), LinkState::Disconnected);
    assert_eq!(
        link.error().unwrap().tried.len(),
        MAX_RECONNECT_ATTEMPTS as usize,
        "failures from before the wake say nothing about the host"
    );
}

#[test]
fn a_wake_or_network_change_leaves_disconnected_and_its_error_alone() {
    let mut link = Link::new(s(0.0));
    link.on_connect_failed(auth_failure());
    link.on_wake();
    link.on_network_change();
    assert_eq!(link.state(), LinkState::Disconnected, "restarting is the background retry's business");
    assert_eq!(link.error(), Some(&auth_failure()));
}

#[test]
fn a_reconnect_failure_outside_reconnecting_changes_nothing() {
    let mut link = Link::new(s(0.0));
    link.on_connected();
    link.on_reconnect_failed(auth_failure());
    assert_eq!(link.state(), LinkState::Connected);
    assert_eq!(link.error(), None);
}

#[test]
fn a_probe_that_goes_unanswered_reconnects_after_one_miss() {
    // A wake on a link that died while asleep: one probe, not five misses.
    let mut hb = Heartbeat::new(s(0.0));
    hb.on_traffic(s(1.0));
    hb.probe(s(2.0), s(5.0));
    assert!(hb.probing());
    assert_eq!(hb.poll(s(6.999)), HeartbeatAction::Wait);
    assert_eq!(hb.poll(s(7.0)), HeartbeatAction::Reconnect);
    assert_eq!(hb.poll(s(7.1)), HeartbeatAction::Reconnect, "it keeps asking until traffic arrives");
}

#[test]
fn a_probe_answered_by_any_traffic_leaves_the_link_alone() {
    let mut hb = Heartbeat::new(s(0.0));
    hb.probe(s(2.0), s(5.0));
    hb.on_traffic(s(3.0));
    assert!(!hb.probing());
    assert_eq!(hb.poll(s(7.0)), HeartbeatAction::Wait);
    assert_eq!(hb.poll(s(8.0)), HeartbeatAction::SendPing, "the interval goes on from the traffic");
    assert_eq!(hb.poll(s(13.0)), HeartbeatAction::Wait, "and an ordinary ping's miss is one of five");
    assert_eq!(hb.missed(), 1);
}
