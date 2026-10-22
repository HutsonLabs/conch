//! A daemon that died: fresh session, verify-before-retry, rehydration, and
//! the crash-loop breaker (docs/plans/remote-server.md T5.2 "a daemon that
//! has idled out starts fresh", T5.4, T5.6; §2 "Daemon crash"; §3).
//!
//! When `proxy --reconnect` finds no daemon (exit 90), the client starts a
//! fresh one. Its replay buffer is new, so exactly-once no longer holds for
//! what the old daemon never acknowledged:
//! - unacknowledged reads (`hut_proto::caps` class `Read`) are resent, and
//!   the caller never notices;
//! - unacknowledged mutations are never resent: they resolve as
//!   `Outcome::Unverified { cmd, args }` so the caller can check (stat, hash,
//!   agent dir) before offering a retry.
//! Before anything else reaches the fresh daemon, the rehydration registry
//! (open LSP docs, watches, ptys, recorded as opaque intents) is replayed
//! through the rehydrator, in recording order, and the user gets one
//! `ServerRestarted` note. A reconnect to a live daemon rehydrates nothing.
//!
//! A crash is a daemon death with a panic in its log stream. Three within
//! 5 min trip the breaker: `Disconnected` with a `Bug` carrying the panic
//! text, and no more automatic attempts. Only the daemon's own panic record
//! (its panic hook's `thread '…' panicked at` line) counts: a panic some
//! child printed, relayed as an ordinary log line, is not a crash of the
//! daemon, and a daemon that later dies without a panic of its own (killed,
//! idled out, lost in a reboot) is simply restarted. A daemon that panics
//! before it answers `Hello` (at startup, or on the handshake) crashed just
//! the same, whether a reconnect or the first connect started it.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Intent, Outcome, RequestError};
use hut_proto::heartbeat::LinkState;
use hut_proto::{Kind, Remedy, Stage};
use serde_json::{json, Value};
use support::fake::FakeHost;
use support::{connected, spawn_request, wait_for, wait_state};

fn restarted(e: &ClientEvent) -> bool {
    matches!(e, ClientEvent::ServerRestarted { .. })
}

#[tokio::test(start_paused = true)]
async fn after_a_daemon_restart_reads_are_retried_and_mutations_come_back_unverified() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    for cmd in ["fs_read_text", "fs_write_text", "fs_rename", "new_agent_launch"] {
        host.hold(cmd);
    }

    let read = spawn_request(&client, "fs_read_text", json!({"path": "/r"}));
    let write = spawn_request(&client, "fs_write_text", json!({"path": "/w", "text": "new"}));
    let rename = spawn_request(&client, "fs_rename", json!({"from": "/a", "to": "/b"}));
    let launch = spawn_request(&client, "new_agent_launch", json!({"dir": "/proj"}));
    assert!(wait_for(Duration::from_secs(1), || host.applied_in(1).len() == 4).await, "all four reached daemon 1");

    for cmd in ["fs_read_text", "fs_write_text", "fs_rename", "new_agent_launch"] {
        host.unhold(cmd);
    }
    host.kill_daemon();

    match read.await.unwrap().expect("the read is retried") {
        Outcome::Done(v) => {
            assert_eq!(v["generation"], 2, "answered by the fresh daemon");
            assert_eq!(v["args"]["path"], "/r");
        }
        other => panic!("a read is retried transparently, got {other:?}"),
    }
    for (h, cmd, args) in [
        (write, "fs_write_text", json!({"path": "/w", "text": "new"})),
        (rename, "fs_rename", json!({"from": "/a", "to": "/b"})),
        (launch, "new_agent_launch", json!({"dir": "/proj"})),
    ] {
        assert_eq!(
            h.await.unwrap(),
            Ok(Outcome::Unverified { cmd: cmd.into(), args }),
            "{cmd} is handed back for verification"
        );
    }

    let fresh: Vec<String> = host.applied_in(2).into_iter().map(|a| a.cmd).collect();
    assert_eq!(fresh, vec!["fs_read_text"], "no mutation was resent to the fresh daemon");
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(events.count(restarted), 1, "one 'server restarted' note");
    assert!(events.incidents().is_empty(), "a restart that works is not an incident");
}

#[tokio::test(start_paused = true)]
async fn the_registry_is_replayed_into_a_fresh_daemon_before_retried_reads() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    client.set_rehydrator(Arc::new(|i: &Intent| (format!("rehydrate_{}", i.kind), i.payload.clone())));
    client.record_intent(Intent { key: "lsp:/p/a.rs".into(), kind: "lsp".into(), payload: json!({"doc": "/p/a.rs"}) });
    client.record_intent(Intent { key: "watch:/p".into(), kind: "watch".into(), payload: json!({"root": "/p"}) });
    client.record_intent(Intent { key: "lsp:/p/gone.rs".into(), kind: "lsp".into(), payload: json!({"doc": "gone"}) });
    client.record_intent(Intent { key: "pty:7".into(), kind: "pty".into(), payload: json!({"id": 7}) });
    client.forget_intent("lsp:/p/gone.rs");
    // Re-recording a key replaces it in place.
    client.record_intent(Intent { key: "watch:/p".into(), kind: "watch".into(), payload: json!({"root": "/p", "v": 2}) });
    let keys: Vec<String> = client.intents().into_iter().map(|i| i.key).collect();
    assert_eq!(keys, vec!["lsp:/p/a.rs", "watch:/p", "pty:7"]);

    host.hold("fs_list");
    let read = spawn_request(&client, "fs_list", json!({"path": "/p"}));
    assert!(wait_for(Duration::from_secs(1), || host.applied_in(1).len() == 1).await);
    host.unhold("fs_list");
    host.kill_daemon();

    assert!(matches!(read.await.unwrap(), Ok(Outcome::Done(_))));
    let fresh: Vec<(String, Value)> = host.applied_in(2).into_iter().map(|a| (a.cmd, a.args)).collect();
    assert_eq!(
        fresh,
        vec![
            ("rehydrate_lsp".to_string(), json!({"doc": "/p/a.rs"})),
            ("rehydrate_watch".to_string(), json!({"root": "/p", "v": 2})),
            ("rehydrate_pty".to_string(), json!({"id": 7})),
            ("fs_list".to_string(), json!({"path": "/p"})),
        ],
        "intents in order, then the retried read"
    );
    assert!(wait_for(Duration::from_secs(1), || events.count(restarted) == 1).await);
    assert!(events.all().contains(&ClientEvent::ServerRestarted { rehydrated: 3 }));
    assert_eq!(client.intents().len(), 3, "the registry is kept for the next restart");
}

#[tokio::test(start_paused = true)]
async fn a_reconnect_to_a_live_daemon_rehydrates_nothing() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    client.set_rehydrator(Arc::new(|i: &Intent| (format!("rehydrate_{}", i.kind), i.payload.clone())));
    client.record_intent(Intent { key: "lsp:a".into(), kind: "lsp".into(), payload: json!({}) });

    host.sever_link();
    assert!(wait_for(Duration::from_secs(2), || events.all().contains(&ClientEvent::Reconnected)).await);
    client.request("fs_list", json!({})).await.expect("works");
    assert!(host.applied().iter().all(|a| !a.cmd.starts_with("rehydrate_")), "{:?}", host.applied());
    assert_eq!(events.count(restarted), 0);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_idled_out_during_an_outage_starts_fresh() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    host.kill_daemon(); // idled out while nobody was connected

    host.set_refusing(false);
    wait_state(&client, LinkState::Connected, Duration::from_secs(60)).await;
    assert_eq!(host.generation(), 2, "a fresh daemon");
    assert!(host.connects().last().is_some_and(|c| !c.reconnect), "started with a fresh proxy");
    assert!(wait_for(Duration::from_secs(1), || events.count(restarted) == 1).await);
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn a_third_crash_within_5_minutes_trips_the_breaker_with_the_panic_text() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    // A read that crashes every daemon it reaches: each restart resends it.
    host.panic_on("fs_list", 10);

    let err = match client.request("fs_list", json!({})).await {
        Err(RequestError::Disconnected { error, .. }) => error,
        other => panic!("expected the breaker to fail the request, got {other:?}"),
    };
    assert_eq!(err.stage, Stage::Session);
    assert_eq!(err.kind, Kind::Bug);
    assert_eq!(err.remedy, Remedy::ShowServerLog);
    assert!(err.detail.contains("injected fault: panic@fs_list"), "the panic text: {:?}", err.detail);
    assert_eq!(host.applied().iter().filter(|a| a.cmd == "fs_list").count(), 3, "three crashes, then stop");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(client.error(), Some(err.clone()));
    assert_eq!(events.incidents(), vec![err]);
    assert!(events.server_log().contains("injected fault: panic@fs_list"), "the log stream reached the client");

    let connects = host.connects().len();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(host.connects().len(), connects, "a tripped breaker stops retrying on its own");
}

#[tokio::test(start_paused = true)]
async fn crashes_more_than_5_minutes_apart_do_not_trip_the_breaker() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    host.panic_on("fs_list", 1);
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))), "crash 1, retried");
    tokio::time::sleep(Duration::from_secs(6 * 60)).await;
    host.panic_on("fs_list", 1);
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))), "crash 2, retried");
    host.panic_on("fs_list", 1);
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))), "crash 3, retried");

    assert_eq!(client.state(), LinkState::Connected, "only two crashes in the window");
    assert_eq!(host.generation(), 4);
    assert_eq!(events.count(restarted), 3);
    assert!(events.incidents().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_panic_line_the_daemon_relays_is_not_counted_as_its_crash() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    for n in 1..=3 {
        // A child (say rust-analyzer) panics; the daemon relays its stderr.
        let line = format!("2026-09-25T10:00:0{n}.000Z WARN lsp: thread 'main' panicked at crates/ide/src/lib.rs:{n}:1:");
        host.log_line(&line);
        assert!(wait_for(Duration::from_secs(1), || events.server_log().contains(&line)).await, "line {n} arrived");
        // Later the daemon dies with no panic of its own (kill -9).
        host.kill_daemon();
        assert!(wait_for(Duration::from_secs(5), || events.count(restarted) == n).await, "restart {n}");
        wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    }

    assert_eq!(host.generation(), 4, "each death got a fresh daemon");
    assert!(events.incidents().is_empty(), "no crash was counted: {:?}", events.incidents());
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn daemons_that_panic_before_answering_hello_trip_the_breaker() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.panic_on_hello(10);
    // The daemon dies without a panic; every fresh one panics at startup.
    host.kill_daemon();

    assert!(
        wait_for(Duration::from_secs(120), || client.error().is_some_and(|e| e.kind == Kind::Bug)).await,
        "the breaker trips, got {:?}",
        client.error()
    );
    let err = client.error().unwrap();
    assert_eq!(err.stage, Stage::Session);
    assert_eq!(err.remedy, Remedy::ShowServerLog);
    assert!(err.detail.contains("injected fault: panic@hello"), "the panic text: {:?}", err.detail);
    assert_eq!(host.hello_panics(), 3, "three crashes, then stop");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(events.incidents(), vec![err]);

    let connects = host.connects().len();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(host.connects().len(), connects, "a tripped breaker stops retrying on its own");
    assert_eq!(host.hello_panics(), 3);
}

#[tokio::test(start_paused = true)]
async fn a_daemon_that_panics_at_the_first_connect_counts_as_a_crash() {
    let host = FakeHost::new();
    host.panic_on_hello(10);
    let client = Arc::new(hut_client::RemoteClient::new(Arc::new(host.clone()), support::config("ws", &["fs"])));
    let events = support::Events::record(&client);

    client.connect().await.expect_err("the daemon panics on Hello");
    assert_eq!(host.hello_panics(), 1);
    assert_eq!(client.state(), LinkState::Disconnected);

    // Two more crashes in the round Retry starts make three.
    client.retry();
    assert!(
        wait_for(Duration::from_secs(120), || client.error().is_some_and(|e| e.kind == Kind::Bug)).await,
        "the breaker trips, got {:?}",
        client.error()
    );
    assert_eq!(host.hello_panics(), 3, "the first connect's crash was counted");
    assert!(client.error().unwrap().detail.contains("injected fault: panic@hello"));
    assert_tripped_incident_is_shown(&client, &events).await;

    let connects = host.connects().len();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(host.connects().len(), connects, "a tripped breaker stops retrying on its own");
}

#[tokio::test(start_paused = true)]
async fn a_breaker_trip_after_a_network_failure_replaces_the_transient_incident() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    // The host becomes unreachable and the daemon dies with it: the round
    // ends on the network, with a Transient incident open.
    host.set_refusing(true);
    host.kill_daemon();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(120)).await;
    let first = events.incidents();
    assert_eq!(first.len(), 1, "one incident for the lost network: {first:?}");
    assert_eq!(first[0].kind, Kind::Transient);

    // The network is back, but every daemon started now panics on Hello.
    host.set_refusing(false);
    host.panic_on_hello(10);
    client.retry();
    assert!(
        wait_for(Duration::from_secs(120), || client.error().is_some_and(|e| e.kind == Kind::Bug)).await,
        "the breaker trips, got {:?}",
        client.error()
    );
    assert_eq!(host.hello_panics(), 3, "three crashes, then stop");
    assert_tripped_incident_is_shown(&client, &events).await;
}

/// The breaker can also trip on a first connect made again by hand (the
/// app's session manager connects a workspace whose first connect failed
/// when the user asks it to). The incident the earlier failures opened is
/// still showing then, and the trip must replace it, not be folded into it.
#[tokio::test(start_paused = true)]
async fn a_breaker_trip_on_a_repeated_first_connect_replaces_the_open_incident() {
    let host = FakeHost::new();
    host.panic_on_hello(10);
    let client = Arc::new(hut_client::RemoteClient::new(Arc::new(host.clone()), support::config("ws", &["fs"])));
    let events = support::Events::record(&client);

    // Two crashed first connects: one incident, not yet a Bug.
    client.connect().await.expect_err("the daemon panics on Hello");
    client.connect().await.expect_err("and again");
    assert_eq!(host.hello_panics(), 2);
    assert!(
        wait_for(Duration::from_secs(1), || events.incidents().len() == 1).await,
        "the first failure opened one incident, got {:?}",
        events.incidents()
    );
    assert_ne!(events.incidents()[0].kind, Kind::Bug, "two crashes don't trip the breaker");

    // The third crash trips it while that incident is open.
    let err = client.connect().await.expect_err("the third crash trips the breaker");
    assert_eq!(host.hello_panics(), 3);
    assert_eq!(err.kind, Kind::Bug, "the connect reports the trip: {err:?}");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_tripped_incident_is_shown(&client, &events).await;

    let connects = host.connects().len();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(host.connects().len(), connects, "a tripped breaker stops retrying on its own");
}

/// After the breaker tripped, what the user sees and what a request gets
/// are the same `Bug` with the panic text and the server-log remedy, even
/// if an earlier incident was still open.
async fn assert_tripped_incident_is_shown(client: &Arc<hut_client::RemoteClient>, events: &support::Events) {
    let bug = client.error().expect("the tripped breaker's error");
    assert_eq!(bug.kind, Kind::Bug);
    assert_eq!(bug.remedy, Remedy::ShowServerLog);
    assert!(bug.detail.contains("injected fault: panic@hello"), "the panic text: {:?}", bug.detail);
    assert!(
        wait_for(Duration::from_secs(1), || events.incidents().last() == Some(&bug)).await,
        "the Bug is the incident shown, got {:?}",
        events.incidents()
    );
    assert_eq!(events.incidents().iter().filter(|e| e.kind == Kind::Bug).count(), 1, "the Bug is shown once");
    match client.request("fs_read_text", json!({"path": "/r"})).await {
        Err(RequestError::Disconnected { error, .. }) => assert_eq!(error, bug, "a request fails with the Bug"),
        other => panic!("a request fails with the incident, got {other:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn a_resume_that_reaches_another_daemon_is_a_restart_not_a_merged_session() {
    // Another app's fresh connect killed our daemon and started its own
    // under the identifier. Our `--reconnect` finds that one running: its
    // replies must never answer our requests, our resends must never run
    // there, and the workspace comes back as after a restart.
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    for i in 0..3 {
        assert!(matches!(client.request("fs_list", json!({"i": i})).await, Ok(Outcome::Done(_))));
    }
    host.hold("fs_read_text");
    let read = spawn_request(&client, "fs_read_text", json!({"path": "/mine"}));
    assert!(wait_for(Duration::from_secs(1), || host.applied().iter().any(|a| a.cmd == "fs_read_text")).await);
    host.unhold("fs_read_text");

    host.replace_daemon(10);
    assert!(
        wait_for(Duration::from_secs(20), || events.count(restarted) == 1).await,
        "a restart: {:?}",
        events.all()
    );
    assert!(!events.all().contains(&ClientEvent::Reconnected), "not resumed: {:?}", events.all());
    assert!(host.applied_in(2).is_empty(), "nothing of ours ran on the other daemon: {:?}", host.applied_in(2));
    let out = read.await.unwrap().expect("the read is retried on our fresh daemon");
    match out {
        Outcome::Done(v) => {
            assert_eq!(v["cmd"], "fs_read_text", "our own answer, not another app's: {v}");
            assert_eq!(v["generation"], 3);
        }
        other => panic!("expected Done, got {other:?}"),
    }
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
}

// ---- a daemon that is alive but can't be resumed (#5) -------------------------------
//
// `--reconnect` alone never gives up on a running daemon, so one that is
// wedged, or that the proxy can't reach, looped resumes forever (an app
// restart fixed it only because a first connect is fresh). Two resumes in a
// row that reach a proxy and still fail, or a round that ends after one,
// make the next attempt a fresh daemon. A host that can't be reached at all
// keeps its daemon (`after_a_2_minute_outage_...` in heartbeat.rs).

/// The connect calls as `R` (`--reconnect`) and `F` (fresh).
fn modes(host: &FakeHost) -> String {
    host.connects().iter().map(|c| if c.reconnect { 'R' } else { 'F' }).collect()
}

#[tokio::test(start_paused = true)]
async fn a_live_daemon_that_never_answers_the_flush_is_replaced_within_the_round() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.hold("fs_read_text");
    let read = spawn_request(&client, "fs_read_text", json!({"path": "/r"}));
    assert!(wait_for(Duration::from_secs(1), || !host.applied_in(1).is_empty()).await);
    host.unhold("fs_read_text");
    host.set_ignore_flush(true);
    host.sever_link();

    assert!(wait_for(Duration::from_secs(60), || events.count(restarted) == 1).await, "{:?}", events.states());
    assert_eq!(modes(&host), "FRRF", "two failed resumes, then a fresh daemon in the same round");
    assert_eq!(host.generation(), 2);
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
    assert!(!events.states().contains(&LinkState::Disconnected), "never disconnected: {:?}", events.states());
    match read.await.unwrap().expect("the read is resent to the fresh daemon") {
        Outcome::Done(v) => assert_eq!(v["generation"], 2),
        other => panic!("expected Done, got {other:?}"),
    }
}

/// A round that ends on a resume that reached the daemon and failed names
/// Restart server (#4): the daemon is alive and won't be resumed, so Retry,
/// another resume, is the wrong button. Attempts that couldn't reach the
/// host keep Retry.
#[tokio::test(start_paused = true)]
async fn a_round_that_ends_on_an_unresumable_daemon_names_restart_server() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    // Each attempt takes 5 s; the first two are refused, the third reaches
    // a daemon that never answers the flush.
    host.set_connect_delay(Duration::from_secs(5));
    host.set_refusing(true);
    host.sever_link();
    assert!(wait_for(Duration::from_secs(14), || host.connects().len() == 4).await, "{}", modes(&host));
    host.set_refusing(false);
    host.set_ignore_flush(true);

    wait_state(&client, LinkState::Disconnected, Duration::from_secs(60)).await;
    assert_eq!(modes(&host), "FRRR");
    let err = client.error().expect("why it is disconnected");
    assert_eq!(err.remedy, Remedy::RestartServer, "{err:?}");
    assert_eq!((err.stage, err.kind), (Stage::Session, Kind::Transient));
    assert!(err.tried[0].contains("refused") && err.tried[2].contains("FlushBufferedMessages"), "{:?}", err.tried);
}

#[tokio::test(start_paused = true)]
async fn a_proxy_that_exits_1_on_every_reconnect_falls_back_to_a_fresh_daemon() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_reconnect_exit(Some(support::fake::EXIT_FORWARDING));
    host.sever_link();

    assert!(wait_for(Duration::from_secs(60), || events.count(restarted) == 1).await, "{:?}", events.states());
    assert_eq!(modes(&host), "FRRF");
    assert_eq!(host.generation(), 2);
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn a_round_that_ended_after_a_failed_resume_goes_fresh_next_time() {
    // One resume reaches a daemon that won't take it, the other two attempts
    // can't reach the host: the round ends Disconnected, and the background
    // retry starts a fresh daemon rather than trying that one again.
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_ignore_flush(true);
    host.sever_link();
    assert!(wait_for(Duration::from_secs(10), || host.connects().len() == 2).await);
    host.set_refusing(true);
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(60)).await;
    assert_eq!(modes(&host), "FRRR");

    host.set_refusing(false);
    wait_state(&client, LinkState::Connected, Duration::from_secs(60)).await;
    assert_eq!(modes(&host), "FRRRF", "the background round starts fresh");
    assert_eq!(host.generation(), 2);
    assert!(wait_for(Duration::from_secs(1), || events.count(restarted) == 1).await);
}
