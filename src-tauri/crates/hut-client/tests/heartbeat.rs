//! Heartbeat, reconnect, flush, and the background retry, on a paused clock
//! (docs/plans/remote-server.md: T5.1, T5.2; Zed parity rows "Heartbeat",
//! "Reconnect", "Resync"; §2 "Link drop / sleep / Wi-Fi change").
//!
//! Zed's constants (`crates/remote/src/remote_client.rs`): a `Ping` after
//! 5 s without traffic, 5 s to answer, any traffic clears the count, five
//! misses in a row reconnect with `proxy --reconnect`, up to 3 attempts,
//! then `Disconnected`. A stream that ends (the proxy died) reconnects at
//! once. After each reconnect the first envelope on the new link is
//! `FlushBufferedMessages`, and every request resolves exactly once.
//!
//! The plan adds a background retry after Zed's attempts: a new round of
//! attempts 30 s later, doubling to 5 min, reset by a wake or a network
//! change; and a wake during a reconnect round restarts its budget. An
//! attempt whose connect hangs (a host asleep mid-handshake) gives up on its
//! own, so a round always ends.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome};
use hut_proto::envelope::Payload;
use hut_proto::heartbeat::LinkState;
use hut_proto::{ConnectStatus, Kind, Remedy, Stage};
use serde_json::json;
use support::fake::FakeHost;
use support::faulty::{Dir, Fault, FaultyTransport};
use support::{connected, spawn_request, wait_for, wait_state};
use tokio::time::Instant;

/// Group connect times into rounds: attempts less than 1 s apart.
fn rounds(times: &[Instant]) -> Vec<Vec<Instant>> {
    let mut out: Vec<Vec<Instant>> = Vec::new();
    for t in times {
        match out.last_mut() {
            Some(round) if t.duration_since(*round.last().unwrap()) < Duration::from_secs(1) => round.push(*t),
            _ => out.push(vec![*t]),
        }
    }
    out
}

fn secs(d: Duration) -> f64 {
    d.as_secs_f64()
}

// ---- heartbeat ---------------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn an_idle_link_is_pinged_every_5_seconds() {
    let host = FakeHost::new();
    let (_client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let start = Instant::now();
    tokio::time::sleep(Duration::from_secs(31)).await;

    let pings = host.pings();
    assert!((5..=6).contains(&pings.len()), "pings in 31 s: {}", pings.len());
    let first = pings[0].duration_since(start);
    assert!(first >= Duration::from_millis(4900) && first <= Duration::from_millis(5500), "first ping at {first:?}");
    assert_eq!(host.connects().len(), 1, "answered pings never reconnect");
}

/// The most unacknowledged envelopes the daemon held at any sample while
/// it pushed `per_tick` events every `every` for `total`, the client silent.
async fn server_backlog_while_streaming(host: &FakeHost, per_tick: usize, every: Duration, total: Duration) -> usize {
    let end = Instant::now() + total;
    let mut most = 0;
    while Instant::now() < end {
        for _ in 0..per_tick {
            host.push_event("pty://output/t1", json!({"data": "x"}));
        }
        most = most.max(host.server_unacked());
        tokio::time::sleep(every).await;
    }
    most
}

#[tokio::test(start_paused = true)]
async fn a_busy_stream_is_acknowledged_without_waiting_for_silence() {
    // A shell printing more often than the heartbeat interval while the user
    // types nothing: the traffic keeps the heartbeat from pinging, so the
    // client must still acknowledge, or the daemon keeps every event.
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let slow = server_backlog_while_streaming(&host, 1, Duration::from_millis(500), Duration::from_secs(60)).await;
    assert!(slow <= 20, "a slow stream is acked every heartbeat interval: {slow} unacked");
    let fast = server_backlog_while_streaming(&host, 200, Duration::from_millis(100), Duration::from_secs(20)).await;
    assert!(fast <= 1500, "a fast stream is acked by count: {fast} unacked");
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(host.connects().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn five_missed_heartbeats_reconnect_with_the_reconnect_flag_then_flush() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let t0 = Instant::now();
    host.stall_link();
    tokio::time::sleep(Duration::from_secs(43)).await;
    assert_eq!(client.state(), LinkState::Connected, "four misses are not enough");
    assert_eq!(host.connects().len(), 1);

    assert!(wait_for(Duration::from_secs(15), || host.connects().len() == 2).await, "no reconnect after 5 misses");
    let call = host.connects()[1];
    assert!(call.reconnect, "Zed reconnects with proxy --reconnect");
    let after = call.at.duration_since(t0);
    assert!(after >= Duration::from_secs(44) && after <= Duration::from_secs(52), "reconnected after {after:?}");

    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    assert!(wait_for(Duration::from_secs(1), || events.all().contains(&ClientEvent::Reconnected)).await);
    let first = host.frames_on_link(1).into_iter().next().expect("frames on the new link");
    assert!(
        matches!(first.payload, Some(Payload::FlushBufferedMessages(_))),
        "the first envelope after a reconnect is FlushBufferedMessages, got {first:?}"
    );
    assert!(events.states().contains(&LinkState::Reconnecting { attempt: 1 }));
    assert_eq!(host.generation(), 1, "the same daemon session");
    assert!(events.incidents().is_empty(), "a reconnect that works is not an incident");
}

/// In front of the user (#14) a half-open link is given up on after three
/// misses (~30 s), not five (~50 s).
#[tokio::test(start_paused = true)]
async fn in_the_foreground_three_missed_heartbeats_reconnect() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    client.set_foreground(true);
    tokio::time::sleep(Duration::from_millis(100)).await;

    let t0 = Instant::now();
    host.stall_link();
    tokio::time::sleep(Duration::from_secs(25)).await;
    assert_eq!(host.connects().len(), 1, "two misses are not enough");

    assert!(wait_for(Duration::from_secs(10), || host.connects().len() == 2).await, "no reconnect after 3 misses");
    let call = host.connects()[1];
    assert!(call.reconnect);
    let after = call.at.duration_since(t0);
    assert!(after >= Duration::from_secs(29) && after <= Duration::from_secs(32), "reconnected after {after:?}");
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;

    // The limit holds for the new link too; back behind, five again.
    client.set_foreground(false);
    tokio::time::sleep(Duration::from_millis(100)).await;
    host.stall_link();
    tokio::time::sleep(Duration::from_secs(43)).await;
    assert_eq!(host.connects().len(), 2, "behind, four misses are not enough");
    assert!(wait_for(Duration::from_secs(15), || host.connects().len() == 3).await);
}

/// Coming to the front with misses already counted applies the new limit
/// to them: the link two misses into a stall reconnects on the third.
#[tokio::test(start_paused = true)]
async fn coming_to_the_front_mid_stall_lowers_the_limit_at_once() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let t0 = Instant::now();
    host.stall_link();
    tokio::time::sleep(Duration::from_secs(21)).await;
    client.set_foreground(true);
    assert!(wait_for(Duration::from_secs(15), || host.connects().len() == 2).await);
    let after = host.connects()[1].at.duration_since(t0);
    assert!(after <= Duration::from_secs(32), "the third miss reconnected, at {after:?}");
}

#[tokio::test(start_paused = true)]
async fn late_traffic_clears_the_missed_count() {
    let host = FakeHost::new();
    let faulty = FaultyTransport::new(host.clone());
    let (client, events) = connected(Arc::new(faulty.clone()), "ws").await;

    // The next ping's answer, and everything behind it, arrives 22 s late:
    // three misses, then traffic.
    faulty.arm(Dir::ToClient, 1, Fault::Delay(Duration::from_secs(22)));
    tokio::time::sleep(Duration::from_secs(120)).await;

    assert_eq!(host.connects().len(), 1, "traffic reset the count before a fifth miss");
    assert_eq!(client.state(), LinkState::Connected);
    assert!(
        !events.states().iter().any(|s| matches!(s, LinkState::Reconnecting { .. })),
        "never reconnecting: {:?}",
        events.states()
    );
}

#[tokio::test(start_paused = true)]
async fn a_stream_that_ends_reconnects_at_once() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let t0 = Instant::now();
    host.sever_link();

    assert!(wait_for(Duration::from_secs(2), || host.connects().len() == 2).await, "no reconnect after EOF");
    let call = host.connects()[1];
    assert!(call.reconnect);
    assert!(call.at.duration_since(t0) < Duration::from_secs(1), "no heartbeat wait for a dead stream");
    wait_state(&client, LinkState::Connected, Duration::from_secs(2)).await;
}

// ---- exactly once across a cut -----------------------------------------------------

#[tokio::test(start_paused = true)]
async fn requests_in_flight_across_a_30s_cut_resolve_exactly_once() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    host.stall_link();

    let paths = ["/a", "/b", "/c"];
    let pending: Vec<_> =
        paths.iter().map(|p| spawn_request(&client, "fs_write_text", json!({"path": p, "text": "x"}))).collect();
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert!(pending.iter().all(|h| !h.is_finished()), "nothing resolves while the link is cut");

    for (h, p) in pending.into_iter().zip(paths) {
        match h.await.unwrap().expect("resolves after the flush") {
            Outcome::Done(v) => assert_eq!(v["args"]["path"], p),
            other => panic!("expected Done, got {other:?}"),
        }
    }
    for p in paths {
        let n = host.applied().iter().filter(|a| a.args["path"] == p).count();
        assert_eq!(n, 1, "{p} applied {n} times");
    }
    assert!(host.connects()[1..].iter().all(|c| c.reconnect));
}

#[tokio::test(start_paused = true)]
async fn a_response_cut_mid_frame_is_replayed_after_the_flush() {
    let host = FakeHost::new();
    let faulty = FaultyTransport::new(host.clone());
    let (client, _events) = connected(Arc::new(faulty.clone()), "ws").await;

    faulty.arm(Dir::ToClient, 1, Fault::Truncate);
    let out = client.request("fs_write_text", json!({"path": "/t"})).await.expect("resolves");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    assert_eq!(host.applied().len(), 1, "applied once, answered from the replay buffer");
    assert!(host.connects().len() >= 2 && host.connects()[1].reconnect);
    assert_eq!(client.state(), LinkState::Connected);
}

// ---- reconnect attempts and the background retry -------------------------------

#[tokio::test(start_paused = true)]
async fn three_failed_attempts_leave_the_workspace_disconnected() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();

    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    let reconnects = host.connects().iter().filter(|c| c.reconnect).count();
    assert_eq!(reconnects, 3, "Zed's MAX_RECONNECT_ATTEMPTS");
    let states = events.states();
    for attempt in 1..=3 {
        assert!(states.contains(&LinkState::Reconnecting { attempt }), "attempt {attempt} missing: {states:?}");
    }
    let err = client.error().expect("why it is disconnected");
    assert_eq!(err.kind, Kind::Transient);
    assert_eq!(err.remedy, Remedy::Retry);
    assert_eq!(err.tried.len(), 3, "each attempt's reason: {:?}", err.tried);
    assert_eq!(events.incidents().len(), 1, "one incident");
}

#[tokio::test(start_paused = true)]
async fn a_reconnect_attempt_whose_connect_hangs_times_out() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    // A host that went to sleep: the TCP connect neither completes nor fails.
    host.set_statuses(&[ConnectStatus::Connecting]);
    host.set_connect_delay(Duration::from_secs(24 * 3600));
    let t0 = Instant::now();
    host.sever_link();

    wait_state(&client, LinkState::Disconnected, Duration::from_secs(300)).await;
    let took = t0.elapsed();
    assert!(took <= Duration::from_secs(3 * 30 + 5), "three attempts of at most 30 s each, took {took:?}");
    assert_eq!(host.connects().iter().filter(|c| c.reconnect).count(), 3, "Zed's MAX_RECONNECT_ATTEMPTS");
    let err = client.error().expect("why it is disconnected");
    assert_eq!(err.stage, Stage::Connect);
    assert_eq!(err.kind, Kind::Transient);
    assert_eq!(err.remedy, Remedy::Retry);
    assert_eq!(err.status, Some(ConnectStatus::Connecting), "the stage that hung");
    assert_eq!(err.tried.len(), 3, "each attempt's reason: {:?}", err.tried);
    assert_eq!(events.incidents().len(), 1);

    // The host wakes: the background retry gets the workspace back.
    host.set_connect_delay(Duration::ZERO);
    wait_state(&client, LinkState::Connected, Duration::from_secs(60)).await;
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn the_background_retry_runs_rounds_30s_then_doubling_to_5_min() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    let down = Instant::now();

    tokio::time::sleep(Duration::from_secs(1100)).await;
    let times: Vec<Instant> =
        host.connects().iter().filter(|c| c.reconnect && c.at >= down).map(|c| c.at).collect();
    let rounds = rounds(&times);
    let starts: Vec<f64> = rounds.iter().map(|r| secs(r[0].duration_since(down))).collect();
    let want = [30.0, 90.0, 210.0, 450.0, 750.0, 1050.0];
    assert_eq!(starts.len(), want.len(), "round starts {starts:?}, want {want:?}");
    for (got, want) in starts.iter().zip(want) {
        assert!((got - want).abs() <= 1.0, "round starts {starts:?}, want {want:?}");
    }
    assert!(rounds.iter().all(|r| r.len() == 3), "each round is Zed's 3 attempts: {rounds:?}");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(events.incidents().len(), 1, "background failures don't repeat the incident");
}

#[tokio::test(start_paused = true)]
async fn after_a_2_minute_outage_the_background_retry_reconnects_by_itself() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    let t0 = Instant::now();
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;

    tokio::time::sleep_until(t0 + Duration::from_secs(120)).await;
    host.set_refusing(false);
    wait_state(&client, LinkState::Connected, Duration::from_secs(300)).await;
    assert!(Instant::now().duration_since(t0) <= Duration::from_secs(215), "reconnected by the 210 s round");
    assert!(events.all().contains(&ClientEvent::Reconnected));
    assert_eq!(host.generation(), 1, "the daemon outlived the outage");
    let out = client.request("fs_list", json!({})).await.expect("works again");
    assert!(matches!(out, Outcome::Done(_)));
}

#[tokio::test(start_paused = true)]
async fn a_wake_retries_now_and_resets_the_backoff() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    let down = Instant::now();

    // Rounds at +30 and +90; wake at +100.
    tokio::time::sleep_until(down + Duration::from_secs(100)).await;
    let woke = Instant::now();
    client.on_wake();
    tokio::time::sleep(Duration::from_secs(40)).await;

    let times: Vec<Instant> = host.connects().iter().filter(|c| c.reconnect && c.at >= woke).map(|c| c.at).collect();
    let rounds = rounds(&times);
    assert!(rounds.len() >= 2, "a round on wake and one 30 s later: {rounds:?}");
    let first = rounds[0][0].duration_since(woke);
    assert!(first < Duration::from_secs(1), "the wake retried after {first:?}");
    let next = secs(rounds[1][0].duration_since(rounds[0].last().copied().unwrap()));
    assert!((next - 30.0).abs() <= 1.0, "backoff reset to 30 s, next round after {next} s");
}

#[tokio::test(start_paused = true)]
async fn a_network_change_retries_now() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;

    tokio::time::sleep(Duration::from_secs(10)).await;
    host.set_refusing(false);
    let changed = Instant::now();
    client.on_network_change();
    wait_state(&client, LinkState::Connected, Duration::from_secs(2)).await;
    assert!(changed.elapsed() < Duration::from_secs(2), "not the 30 s background round");
}

#[tokio::test(start_paused = true)]
async fn a_wake_during_a_reconnect_round_restarts_its_budget() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_connect_delay(Duration::from_secs(2));
    host.set_refusing(true);
    let t0 = Instant::now();
    host.sever_link();

    tokio::time::sleep_until(t0 + Duration::from_secs(3)).await;
    assert!(matches!(client.state(), LinkState::Reconnecting { attempt: 2 }), "{:?}", client.state());
    client.on_wake();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(20)).await;

    let reconnects = host.connects().iter().filter(|c| c.reconnect).count();
    assert!(reconnects >= 4, "the wake gave a fresh budget of 3 after attempt 2: {reconnects} attempts");
}

#[tokio::test(start_paused = true)]
async fn retry_from_disconnected_runs_a_round_now() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;

    host.set_refusing(false);
    client.retry();
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
    assert!(events.all().contains(&ClientEvent::Reconnected));
    assert_eq!(client.error(), None);
}

// ---- large frames on a slow link (#6) ------------------------------------------------
//
// Any bytes moving count as the heartbeat's traffic, not only whole frames:
// a large frame on a slow link completes nothing for longer than five
// misses, and the `Ping` that would prove the link sits behind it. A
// resume's flush waits for silence rather than a flat 5 s, so a big resend
// ahead of its `Ack` can finish.

/// 50 KB/s: a 2 MB frame takes 40 s.
const SLOW_LINK: u64 = 50_000;
const LARGE: usize = 2_000_000;

/// A client over `faulty` with a 1 s heartbeat (five misses in about 10 s,
/// and a 1 s flush), so a 40 s frame would trip it several times over if
/// only whole frames counted.
async fn quick_client(faulty: &FaultyTransport<FakeHost>) -> (Arc<hut_client::RemoteClient>, support::Events) {
    let mut cfg = support::config("ws", &["fs"]);
    cfg.timing.heartbeat_interval = Duration::from_secs(1);
    cfg.timing.heartbeat_timeout = Duration::from_secs(1);
    let client = Arc::new(hut_client::RemoteClient::new(Arc::new(faulty.clone()), cfg));
    let events = support::Events::record(&client);
    client.connect().await.expect("initial connect");
    (client, events)
}

fn data_len(out: Outcome) -> usize {
    match out {
        Outcome::Done(v) => v["data"].as_str().map_or(0, str::len),
        other => panic!("expected Done, got {other:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn a_large_response_on_a_slow_link_arrives_without_a_reconnect() {
    let host = FakeHost::new();
    let faulty = FaultyTransport::new(host.clone());
    let (client, events) = quick_client(&faulty).await;
    faulty.throttle(Dir::ToClient, Some(SLOW_LINK));

    let t0 = Instant::now();
    let download = client.request("big", json!({"bytes": LARGE}));
    let out = tokio::time::timeout(Duration::from_secs(300), download).await.expect("in time").expect("delivered");
    assert_eq!(data_len(out), LARGE);
    assert!(t0.elapsed() >= Duration::from_secs(30), "the link really was slow: {:?}", t0.elapsed());
    assert_eq!(host.connects().len(), 1, "no heartbeat reconnect mid-frame");
    assert!(!events.states().iter().any(|s| matches!(s, LinkState::Reconnecting { .. })), "{:?}", events.states());
}

#[tokio::test(start_paused = true)]
async fn a_large_response_cut_mid_frame_resumes_and_arrives_on_the_slow_link() {
    cut_mid_frame_on_a_slow_link(false).await;
}

/// The same with the daemon answering the flush before its resend, as
/// conch-server does now: the client must work with either order.
#[tokio::test(start_paused = true)]
async fn a_large_response_cut_mid_frame_resumes_when_the_ack_comes_first() {
    cut_mid_frame_on_a_slow_link(true).await;
}

async fn cut_mid_frame_on_a_slow_link(ack_first: bool) {
    let host = FakeHost::new();
    host.set_ack_first(ack_first);
    let faulty = FaultyTransport::new(host.clone());
    let (client, events) = quick_client(&faulty).await;
    faulty.throttle(Dir::ToClient, Some(SLOW_LINK));

    let pending = spawn_request(&client, "big", json!({"bytes": LARGE}));
    // About 750 KB in, the link drops.
    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(!pending.is_finished());
    faulty.sever();

    // The resume's flush resends the whole frame, 40 s at this rate, before
    // its Ack: the flush must wait it out.
    let out = tokio::time::timeout(Duration::from_secs(300), pending).await.expect("in time").unwrap().expect("delivered after the resume");
    assert_eq!(data_len(out), LARGE);
    assert!(events.all().contains(&ClientEvent::Reconnected), "resumed: {:?}", events.states());
    assert_eq!(host.generation(), 1, "the same daemon, never a fresh one");
    assert_eq!(host.connects().len(), 2, "one reconnect, which held: {:?}", host.connects());
    assert!(host.connects()[1].reconnect);
    assert_eq!(host.applied().iter().filter(|a| a.cmd == "big").count(), 1, "answered from the replay buffer");
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
}

#[tokio::test(start_paused = true)]
async fn a_large_upload_on_a_slow_link_completes_without_a_reconnect() {
    // Zed's timing this time: what the writer hands the carrier still has
    // to drain from the carrier's buffer (1 MB here, an SSH channel's
    // window on a host) with nothing to show for it, so only progress the
    // writer sees can count. 4 MB at 50 KB/s is 80 s, well past five misses
    // (about 50 s); the last 1 MB drains in 20 s of silence, inside them.
    let host = FakeHost::new();
    let faulty = FaultyTransport::new(host.clone());
    let (client, events) = connected(Arc::new(faulty.clone()), "ws").await;
    faulty.throttle(Dir::ToServer, Some(SLOW_LINK));

    let t0 = Instant::now();
    let text = "y".repeat(2 * LARGE);
    let upload = client.request("fs_write_text", json!({"path": "/big", "text": text}));
    let out = tokio::time::timeout(Duration::from_secs(300), upload).await.expect("in time").expect("written");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    assert!(t0.elapsed() >= Duration::from_secs(60), "the upload really was slow: {:?}", t0.elapsed());
    assert_eq!(host.connects().len(), 1, "no heartbeat reconnect behind the upload");
    assert_eq!(host.applied().len(), 1, "the upload ran once");
    assert!(!events.states().iter().any(|s| matches!(s, LinkState::Reconnecting { .. })), "{:?}", events.states());
}

// ---- a wake on a Connected link (#14) -------------------------------------------------
//
// A link that died while the Mac slept (half-open: no EOF, frames vanish)
// still reads `Connected`, and five misses take ~50 s to say otherwise. A
// wake or network change pings it at once; one unanswered ping reconnects.

#[tokio::test(start_paused = true)]
async fn a_wake_on_a_dead_connected_link_reconnects_within_one_ping() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    host.stall_link();

    let woke = Instant::now();
    client.on_wake();
    assert!(
        wait_for(Duration::from_secs(10), || matches!(client.state(), LinkState::Reconnecting { .. })
            || host.connects().len() >= 2)
        .await,
        "still {:?}",
        client.state()
    );
    let after = woke.elapsed();
    assert!(after <= Duration::from_millis(5500), "noticed after {after:?}, not ~50 s");
    wait_state(&client, LinkState::Connected, Duration::from_secs(10)).await;
    assert!(wait_for(Duration::from_secs(1), || events.all().contains(&ClientEvent::Reconnected)).await);
    assert_eq!(host.generation(), 1, "resumed the same daemon");
}

#[tokio::test(start_paused = true)]
async fn a_network_change_on_a_live_link_only_pings_it() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let pings = host.pings().len();

    client.on_network_change();
    assert!(wait_for(Duration::from_secs(1), || host.pings().len() > pings).await, "pinged at once");
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert_eq!(host.connects().len(), 1, "an answered probe leaves the link alone");
    assert_eq!(client.state(), LinkState::Connected);
}
