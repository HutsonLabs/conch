//! Requests while the link is down (docs/plans/remote-server.md T5.3, §3
//! "Never lose work", §5 "Tell the user once").
//!
//! While `Reconnecting`, requests are queued in the replay buffer (Zed's
//! model) and sent after the flush; the caller just waits. They fail only
//! when the workspace reaches `Disconnected`, and then all of them with the
//! same incident, which is shown once (`IncidentLog`). A request made while
//! already disconnected joins that incident at once. Recovery resolves the
//! incident, so the next outage is a new one.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{Outcome, RequestError};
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
