//! Rehydration that does not take: every intent a fresh daemon did not get
//! back leaves a record (docs/plans/remote-server.md §3, "every recovery
//! leaves a record"; T5.6).
//!
//! When a fresh daemon replaces one that died, the client replays the
//! rehydration registry into it. Nobody awaits those requests, so a failure
//! would otherwise vanish: the editor would believe a document is open that
//! the daemon never reopened. Two ways an intent fails to come back, each
//! reported as `ClientEvent::RehydrationFailed` with the intent's key:
//! - the fresh daemon answers its request with an error;
//! - the request cannot be sent at all (the replay buffer is full), which
//!   also keeps it out of `ServerRestarted`'s count.
//!
//! An intent the daemon accepts reports nothing.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Intent, RemoteClient};
use hut_proto::heartbeat::LinkState;
use serde_json::json;
use support::fake::FakeHost;
use support::{config, connected, wait_for, wait_state, Events};

fn failures(events: &Events) -> Vec<(String, String)> {
    events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::RehydrationFailed { key, message } => Some((key, message)),
            _ => None,
        })
        .collect()
}

/// Intents of kind `bad` rehydrate as a command the fake daemon fails.
fn rehydrator(client: &RemoteClient) {
    client.set_rehydrator(Arc::new(|i: &Intent| {
        let cmd = if i.kind == "bad" { "fail_rehydrate".to_string() } else { format!("rehydrate_{}", i.kind) };
        (cmd, i.payload.clone())
    }));
}

#[tokio::test(start_paused = true)]
async fn an_intent_the_fresh_daemon_rejects_is_reported() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    rehydrator(&client);
    client.record_intent(Intent { key: "lsp:/p/a.rs".into(), kind: "lsp".into(), payload: json!({"doc": "/p/a.rs"}) });
    client.record_intent(Intent { key: "lsp:/p/b.rs".into(), kind: "bad".into(), payload: json!({"doc": "/p/b.rs"}) });
    client.record_intent(Intent { key: "watch:/p".into(), kind: "watch".into(), payload: json!({"root": "/p"}) });

    host.kill_daemon();
    assert!(wait_for(Duration::from_secs(5), || !failures(&events).is_empty()).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    // Give the accepted intents' answers time to arrive too.
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_eq!(
        failures(&events),
        vec![("lsp:/p/b.rs".to_string(), "fail_rehydrate failed".to_string())],
        "only the rejected intent, with the daemon's reason"
    );
    assert!(events.all().contains(&ClientEvent::ServerRestarted { rehydrated: 3 }));
    let fresh: Vec<String> = host.applied_in(2).into_iter().map(|a| a.cmd).collect();
    assert_eq!(fresh, vec!["rehydrate_lsp", "fail_rehydrate", "rehydrate_watch"]);
    assert_eq!(client.intents().len(), 3, "a failed intent stays recorded for the owner to act on");
}

#[tokio::test(start_paused = true)]
async fn an_intent_that_cannot_be_sent_is_reported_and_not_counted() {
    let host = FakeHost::new();
    let mut cfg = config("ws", &["fs"]);
    // Room for two unacknowledged envelopes: three intents overflow.
    cfg.replay_capacity = 2;
    let client = Arc::new(RemoteClient::new(Arc::new(host.clone()), cfg));
    let events = Events::record(&client);
    client.connect().await.expect("initial connect");
    rehydrator(&client);
    for (key, kind) in [("lsp:a", "lsp"), ("watch:p", "watch"), ("pty:7", "pty")] {
        client.record_intent(Intent { key: key.into(), kind: kind.into(), payload: json!({}) });
    }

    host.kill_daemon();
    assert!(wait_for(Duration::from_secs(5), || events.all().iter().any(|e| matches!(e, ClientEvent::ServerRestarted { .. }))).await);

    let failed = failures(&events);
    assert_eq!(failed.len(), 1, "{failed:?}");
    assert_eq!(failed[0].0, "pty:7", "the intent that did not fit");
    assert!(failed[0].1.contains("awaiting acknowledgement"), "why: {:?}", failed[0].1);
    assert!(events.all().contains(&ClientEvent::ServerRestarted { rehydrated: 2 }), "{:?}", events.all());
    let fresh: Vec<String> = host.applied_in(2).into_iter().map(|a| a.cmd).collect();
    assert_eq!(fresh, vec!["rehydrate_lsp", "rehydrate_watch"]);
}

#[tokio::test(start_paused = true)]
async fn intents_the_fresh_daemon_accepts_report_nothing() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    rehydrator(&client);
    client.record_intent(Intent { key: "lsp:a".into(), kind: "lsp".into(), payload: json!({}) });

    host.kill_daemon();
    assert!(wait_for(Duration::from_secs(5), || events.all().iter().any(|e| matches!(e, ClientEvent::ServerRestarted { .. }))).await);
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    // Give the intent's answer time to arrive.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(failures(&events).is_empty());
    assert!(events.all().contains(&ClientEvent::ServerRestarted { rehydrated: 1 }));
    assert!(events.incidents().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_resume_after_a_disconnected_spell_gives_the_same_daemon_the_registry_again() {
    // While the workspace was Disconnected a registration (a new tree root's
    // watch, an opened document) went into the registry but could not reach
    // the daemon. The background retry later resumes the same daemon: it
    // must be told, or the registry and the daemon disagree until a restart.
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    rehydrator(&client);
    client.record_intent(Intent { key: "watch:c1".into(), kind: "watch".into(), payload: json!({"root": "/old"}) });

    host.set_refusing(true);
    host.sever_link();
    wait_state(&client, LinkState::Disconnected, Duration::from_secs(10)).await;
    client.record_intent(Intent { key: "watch:c1".into(), kind: "watch".into(), payload: json!({"root": "/new"}) });
    assert!(client.request("fs_watch", json!({"root": "/new"})).await.is_err(), "disconnected");

    host.set_refusing(false);
    client.retry();
    assert!(wait_for(Duration::from_secs(5), || events.all().contains(&ClientEvent::Reconnected)).await);
    assert_eq!(host.generation(), 1, "the same daemon, resumed");
    assert!(
        wait_for(Duration::from_secs(2), || host
            .applied()
            .iter()
            .any(|a| a.cmd == "rehydrate_watch" && a.args["root"] == "/new"))
        .await,
        "the watch the registry holds reached the daemon: {:?}",
        host.applied()
    );
    assert!(failures(&events).is_empty());
}
