//! Requests while the link is down (docs/plans/remote-server.md T5.3, §3
//! "Never lose work", §5 "Tell the user once").
//!
//! While `Reconnecting`, requests are queued in the replay buffer (Zed's
//! model) and sent after the flush; the caller just waits. They fail only
//! when the workspace reaches `Disconnected`, and then all of them with the
//! same incident, which is shown once (`IncidentLog`). A request made while
//! already disconnected joins that incident at once. Recovery resolves the
//! incident, so the next outage is a new one.
//!
//! A request already sent when the link dropped is settled when the
//! workspace disconnects too, and never runs after that: a read fails with
//! the incident, and a mutation (which the daemon may or may not have read)
//! comes back `Outcome::Unverified` for the caller to check. The next
//! reconnect to the same daemon must not resend either of them.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome, RequestError};
use hut_proto::heartbeat::LinkState;
use hut_proto::{Kind, Stage};
use serde_json::json;
use support::fake::FakeHost;
use support::{connected, spawn_request, wait_for, wait_state};

#[tokio::test(start_paused = true)]
async fn requests_made_while_reconnecting_are_queued_and_succeed_after_the_flush() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_connect_delay(Duration::from_secs(3));
    host.set_refusing(true);
    host.sever_link();
    assert!(
        wait_for(Duration::from_secs(1), || matches!(client.state(), LinkState::Reconnecting { .. })).await,
        "reconnecting"
    );

    let read = spawn_request(&client, "fs_read_text", json!({"path": "/r"}));
    let write = spawn_request(&client, "fs_write_text", json!({"path": "/w"}));
    let rename = spawn_request(&client, "fs_rename", json!({"from": "/a", "to": "/b"}));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!read.is_finished() && !write.is_finished() && !rename.is_finished(), "queued, not failed");

    host.set_refusing(false);
    for h in [read, write, rename] {
        let out = h.await.unwrap().expect("succeeds after the flush");
        assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    }
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(host.applied().len(), 3, "each ran once: {:?}", host.applied());
    assert!(events.incidents().is_empty(), "reconnecting is not an error");
}

#[tokio::test(start_paused = true)]
async fn queued_requests_fail_as_one_incident_when_the_workspace_disconnects() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_connect_delay(Duration::from_secs(1));
    host.set_refusing(true);
    host.sever_link();
    assert!(wait_for(Duration::from_secs(1), || matches!(client.state(), LinkState::Reconnecting { .. })).await);

    let pending: Vec<_> = (0..5).map(|i| spawn_request(&client, "fs_list", json!({"i": i}))).collect();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(10)).await;

    let mut incident = None;
    for h in pending {
        match h.await.unwrap() {
            Err(RequestError::Disconnected { incident: n, error }) => {
                assert_eq!(error.stage, Stage::Connect);
                assert_eq!(error.kind, Kind::Transient);
                match incident {
                    None => incident = Some((n, error)),
                    Some((m, ref e)) => {
                        assert_eq!(n, m, "one incident for every queued request");
                        assert_eq!(&error, e);
                    }
                }
            }
            other => panic!("expected Disconnected, got {other:?}"),
        }
    }
    let (n, error) = incident.unwrap();
    assert_eq!(events.incidents(), vec![error.clone()], "shown once, not five times");

    // A request made now fails at once with the same incident.
    let late = tokio::time::timeout(Duration::from_millis(100), client.request("fs_list", json!({})))
        .await
        .expect("no waiting while disconnected");
    assert_eq!(late, Err(RequestError::Disconnected { incident: n, error }));
    assert_eq!(events.incidents().len(), 1, "still one message");
    assert_eq!(host.applied().len(), 0, "nothing reached a daemon");
}

#[tokio::test(start_paused = true)]
async fn after_recovery_the_next_outage_is_a_new_incident() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    let first = match client.request("fs_list", json!({})).await {
        Err(RequestError::Disconnected { incident, .. }) => incident,
        other => panic!("expected Disconnected, got {other:?}"),
    };

    host.set_refusing(false);
    client.retry();
    wait_state(&client, LinkState::Connected, Duration::from_secs(2)).await;
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));

    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(5)).await;
    let second = match client.request("fs_list", json!({})).await {
        Err(RequestError::Disconnected { incident, .. }) => incident,
        other => panic!("expected Disconnected, got {other:?}"),
    };
    assert_ne!(first, second, "a new outage is a new incident");
    assert_eq!(events.incidents().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn requests_in_flight_when_the_workspace_disconnects_never_run_later() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    // The link goes half-open: both requests are sent and vanish.
    host.stall_link();
    let write = spawn_request(&client, "fs_write_text", json!({"path": "/w", "text": "new"}));
    let read = spawn_request(&client, "fs_read_text", json!({"path": "/r"}));
    assert!(wait_for(Duration::from_secs(1), || client.unacked() >= 2).await, "both were sent");
    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(10)).await;

    assert_eq!(
        write.await.unwrap(),
        Ok(Outcome::Unverified { cmd: "fs_write_text".into(), args: json!({"path": "/w", "text": "new"}) }),
        "a mutation that may have reached the daemon is handed back for verification"
    );
    assert!(matches!(read.await.unwrap(), Err(RequestError::Disconnected { .. })), "a read fails with the incident");

    // The link comes back; the background retry resumes the same daemon.
    host.set_refusing(false);
    wait_state(&client, LinkState::Connected, Duration::from_secs(300)).await;
    assert!(events.all().contains(&ClientEvent::Reconnected));
    assert_eq!(host.generation(), 1, "the same daemon session was resumed");
    let out = client.request("fs_list", json!({})).await.expect("works again");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");

    let cmds: Vec<String> = host.applied().into_iter().map(|a| a.cmd).collect();
    assert_eq!(cmds, vec!["fs_list"], "nothing settled at the disconnect ran behind the caller's back");
}

#[tokio::test(start_paused = true)]
async fn a_first_connect_that_succeeds_on_a_second_try_closes_its_incident() {
    // A workspace restored before the network is up: the first connect
    // fails (incident 1), a later connect succeeds. The next outage must be
    // a new incident with its own error, not the first connect's.
    let host = FakeHost::new();
    let client = Arc::new(hut_client::RemoteClient::new(Arc::new(host.clone()), support::config("ws", &["fs"])));
    let events = support::Events::record(&client);
    host.set_connect_error(Some(
        hut_proto::RemoteError::new(Stage::Connect, Kind::Transient, hut_proto::Remedy::Retry).with_detail("FIRST"),
    ));
    client.connect().await.expect_err("the network is not up yet");
    host.set_connect_error(None);
    client.connect().await.expect("the second connect works");
    assert_eq!(client.state(), LinkState::Connected);

    host.set_refusing(true);
    host.kill_daemon();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(10)).await;
    let incidents = events.incidents();
    assert_eq!(incidents.len(), 2, "the new outage is shown: {incidents:?}");
    assert_eq!(incidents[1].detail, "connection refused");
    match client.request("fs_list", json!({})).await {
        Err(RequestError::Disconnected { incident, error }) => {
            assert_eq!(incident, 2, "a new incident");
            assert_eq!(error.detail, "connection refused", "the new failure, not the first connect's");
        }
        other => panic!("expected Disconnected, got {other:?}"),
    }
}
