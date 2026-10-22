//! A daemon that answers pings but not a request (#4): request deadlines,
//! Retry on a `Connected` link, and Restart server.
//!
//! The daemon answers pings on its main loop and runs each request on its
//! own thread, so a handler stuck on a stale NFS `stat` or a lock leaves the
//! heartbeat healthy and the link `Connected`. Every request therefore has a
//! deadline (30 s by default, longer for searches, installs, copies and
//! git's network operations), after which its caller gets a `Transient`
//! `TimedOut` and the request is forgotten: its late answer is dropped, and
//! nothing else waits behind it. Retry on a `Connected` link drops it and
//! resumes on a new one, and Restart server does what an app restart did:
//! a fresh daemon, reads resent, mutations `Unverified`.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome, RequestError, LONG_REQUEST_TIMEOUT, REQUEST_TIMEOUT};
use hut_proto::heartbeat::LinkState;
use hut_proto::{Kind, Remedy, Stage};
use serde_json::json;
use support::fake::FakeHost;
use support::{connected, spawn_request, wait_for, wait_state};
use tokio::time::Instant;

fn restarted(e: &ClientEvent) -> bool {
    matches!(e, ClientEvent::ServerRestarted { .. })
}

// ---- deadlines ----------------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn a_request_the_daemon_never_answers_times_out_and_later_ones_still_work() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.hold("fs_read_text");

    let t0 = Instant::now();
    let err = client.request("fs_read_text", json!({"path": "/stuck"})).await.expect_err("never answered");
    let took = t0.elapsed();
    assert!(took >= REQUEST_TIMEOUT && took < REQUEST_TIMEOUT + Duration::from_secs(1), "timed out after {took:?}");
    match err {
        RequestError::TimedOut { error } => {
            assert_eq!((error.stage, error.kind, error.remedy), (Stage::Session, Kind::Transient, Remedy::Retry));
            assert!(error.detail.contains("fs_read_text"), "names the command: {}", error.detail);
        }
        other => panic!("expected TimedOut, got {other:?}"),
    }
    assert_eq!(client.state(), LinkState::Connected, "the heartbeat was fine all along");
    assert_eq!(client.request_timeouts(), 1);
    let reported = |e: &ClientEvent| matches!(e, ClientEvent::RequestTimedOut { cmd, consecutive: 1, .. } if cmd == "fs_read_text");
    assert!(wait_for(Duration::from_secs(1), || events.count(reported) == 1).await, "{:?}", events.all());

    // Nothing waits behind it, and an answer clears the count.
    let out = client.request("fs_list", json!({})).await.expect("answered");
    assert!(matches!(out, Outcome::Done(_)));
    assert_eq!(client.request_timeouts(), 0);
    assert_eq!(host.connects().len(), 1, "a timeout alone is no reconnect");
}

#[tokio::test(start_paused = true)]
async fn a_late_answer_to_a_timed_out_request_is_dropped() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;

    // Answered 40 s later, 10 s after its 30 s deadline.
    let err = client.request("slow", json!({"ms": 40_000})).await.expect_err("too slow");
    assert!(matches!(err, RequestError::TimedOut { .. }), "{err:?}");
    let next = spawn_request(&client, "fs_list", json!({"n": 1}));
    tokio::time::sleep(Duration::from_secs(15)).await;
    match next.await.unwrap().expect("answered") {
        Outcome::Done(v) => assert_eq!(v["cmd"], "fs_list", "its own answer, never the late one: {v}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(client.unacked(), 0, "the late answer was acknowledged and dropped");
}

#[tokio::test(start_paused = true)]
async fn long_commands_and_callers_get_their_own_deadlines() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    host.hold("content_search");
    host.hold("fs_read_text");

    // A search gets the long deadline.
    let search = spawn_request(&client, "content_search", json!({"q": "x"}));
    tokio::time::sleep(REQUEST_TIMEOUT * 2).await;
    assert!(!search.is_finished(), "a search outlives the default deadline");
    tokio::time::sleep(LONG_REQUEST_TIMEOUT).await;
    assert!(matches!(search.await.unwrap(), Err(RequestError::TimedOut { .. })));

    // A caller's own deadline, shorter or none.
    let short = client.request_with_deadline("fs_read_text", json!({}), Some(Duration::from_secs(2))).await;
    assert!(matches!(short, Err(RequestError::TimedOut { .. })), "{short:?}");
    let c = client.clone();
    let unbounded = tokio::spawn(async move { c.request_with_deadline("fs_read_text", json!({}), None).await });
    tokio::time::sleep(Duration::from_secs(3600)).await;
    assert!(!unbounded.is_finished(), "no deadline waits as long as the link lives");
}

#[tokio::test(start_paused = true)]
async fn a_request_queued_while_reconnecting_is_not_timed_out_by_the_round() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    // Every reconnect attempt takes 20 s: a round outlasts a deadline.
    host.set_connect_delay(Duration::from_secs(20));
    host.sever_link();
    assert!(wait_for(Duration::from_secs(1), || matches!(client.state(), LinkState::Reconnecting { .. })).await);

    let out = client.request("fs_list", json!({})).await.expect("queued, then answered");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
}

// ---- Retry and Restart server -------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn retry_on_a_connected_link_makes_a_new_link() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    client.retry();
    assert!(wait_for(Duration::from_secs(5), || host.connects().len() == 2).await, "a new proxy");
    assert!(host.connects()[1].reconnect, "resumed with --reconnect");
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    assert!(wait_for(Duration::from_secs(1), || events.all().contains(&ClientEvent::Reconnected)).await);
    assert_eq!(host.generation(), 1, "the same daemon");
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn restart_server_replaces_the_daemon_resends_reads_and_unverifies_mutations() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.hold("fs_read_text");
    host.hold("fs_write_text");
    let read = spawn_request(&client, "fs_read_text", json!({"path": "/r"}));
    let write = spawn_request(&client, "fs_write_text", json!({"path": "/w", "text": "new"}));
    assert!(wait_for(Duration::from_secs(1), || host.applied_in(1).len() == 2).await, "both reached daemon 1");
    host.unhold("fs_read_text");
    host.unhold("fs_write_text");

    client.restart();
    assert!(wait_for(Duration::from_secs(20), || events.count(restarted) == 1).await, "{:?}", events.all());
    assert_eq!(host.generation(), 2, "a fresh daemon replaced the wedged one");
    assert!(!host.connects()[1].reconnect, "a fresh connect, not a resume");

    match read.await.unwrap().expect("the read is resent") {
        Outcome::Done(v) => assert_eq!(v["generation"], 2),
        other => panic!("expected Done, got {other:?}"),
    }
    match write.await.unwrap().expect("the mutation comes back") {
        Outcome::Unverified { cmd, .. } => assert_eq!(cmd, "fs_write_text"),
        other => panic!("expected Unverified, got {other:?}"),
    }
    assert!(host.applied_in(2).iter().all(|a| a.cmd != "fs_write_text"), "the mutation is never resent");
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn restart_server_from_disconnected_starts_a_fresh_daemon_now() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;

    host.set_refusing(false);
    client.restart();
    wait_state(&client, LinkState::Connected, Duration::from_secs(2)).await;
    assert_eq!(host.generation(), 2);
    assert!(!host.connects().last().unwrap().reconnect);
    assert!(wait_for(Duration::from_secs(1), || events.count(restarted) == 1).await);
}
