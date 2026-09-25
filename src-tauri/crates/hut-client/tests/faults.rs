//! Frame-level faults from `FaultyTransport` (docs/plans/remote-server.md,
//! "Failure matrix": drop, delay, truncate, or corrupt the Nth frame), on a
//! paused clock over `FakeHost`.
//!
//! In every case the §3 guarantee holds: the request resolves exactly once
//! and nothing is applied twice.
//! - A delayed frame is just slow: no reconnect.
//! - A corrupt frame (an oversize length prefix) is a broken link, either
//!   way: the reader drops the link, the client reconnects with
//!   `--reconnect` and the flush replays what was lost.
//! - A dropped daemon → client frame shows up as a gap in the daemon's
//!   ids (they are consecutive: the daemon's replay buffer stamps each
//!   one). `ReplayBuffer::receive` would accept the next frame and so
//!   acknowledge the lost one forever; the client must treat a gap as a
//!   broken link instead, and the flush brings the lost frame back. Zed
//!   never sees this on a real stream; the failure matrix asks for it.
//! - Dropping a client → daemon frame is not tested: the daemon accepts
//!   gaps, so nothing on the client side can recover it.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome};
use hut_proto::heartbeat::LinkState;
use serde_json::json;
use support::fake::FakeHost;
use support::faulty::{Dir, Fault, FaultyTransport};
use support::{connected, wait_for, wait_state};
use tokio::time::Instant;

async fn setup() -> (FakeHost, FaultyTransport<FakeHost>, Arc<hut_client::RemoteClient>, support::Events) {
    let host = FakeHost::new();
    let faulty = FaultyTransport::new(host.clone());
    let (client, events) = connected(Arc::new(faulty.clone()), "ws").await;
    (host, faulty, client, events)
}

fn applied_once(host: &FakeHost, path: &str) {
    let n = host.applied().iter().filter(|a| a.args["path"] == path).count();
    assert_eq!(n, 1, "{path} applied {n} times: {:?}", host.applied());
}

#[tokio::test(start_paused = true)]
async fn a_delayed_frame_is_only_slow() {
    let (host, faulty, client, _events) = setup().await;
    faulty.arm(Dir::ToClient, 1, Fault::Delay(Duration::from_secs(3)));
    let started = Instant::now();
    let out = client.request("fs_write_text", json!({"path": "/d"})).await.expect("resolves");
    assert!(matches!(out, Outcome::Done(_)));
    assert!(started.elapsed() >= Duration::from_secs(3));
    assert_eq!(host.connects().len(), 1, "no reconnect for a 3 s delay");
    applied_once(&host, "/d");
}

#[tokio::test(start_paused = true)]
async fn a_corrupt_frame_from_the_daemon_drops_the_link_and_resyncs() {
    let (host, faulty, client, _events) = setup().await;
    faulty.arm(Dir::ToClient, 1, Fault::Corrupt);
    let out = client.request("fs_write_text", json!({"path": "/c"})).await.expect("resolves");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    applied_once(&host, "/c");
    assert!(host.connects().len() >= 2 && host.connects()[1].reconnect, "{:?}", host.connects());
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
}

#[tokio::test(start_paused = true)]
async fn a_corrupt_frame_to_the_daemon_drops_the_link_and_resyncs() {
    let (host, faulty, client, _events) = setup().await;
    faulty.arm(Dir::ToServer, 1, Fault::Corrupt);
    let out = client.request("fs_write_text", json!({"path": "/s"})).await.expect("resolves");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    applied_once(&host, "/s");
    assert!(host.connects().len() >= 2 && host.connects()[1].reconnect);
}

#[tokio::test(start_paused = true)]
async fn a_truncated_frame_resyncs() {
    let (host, faulty, client, _events) = setup().await;
    faulty.arm(Dir::ToClient, 1, Fault::Truncate);
    let out = client.request("fs_create", json!({"path": "/t"})).await.expect("resolves");
    assert!(matches!(out, Outcome::Done(_)));
    applied_once(&host, "/t");
}

#[tokio::test(start_paused = true)]
async fn a_dropped_frame_from_the_daemon_is_a_gap_that_resyncs() {
    let (host, faulty, client, events) = setup().await;
    faulty.arm(Dir::ToClient, 1, Fault::Drop);
    let out = tokio::time::timeout(Duration::from_secs(30), client.request("fs_write_text", json!({"path": "/g"})))
        .await
        .expect("the lost response is recovered")
        .expect("resolves");
    assert!(matches!(out, Outcome::Done(_)), "{out:?}");
    applied_once(&host, "/g");
    assert!(host.connects().len() >= 2 && host.connects()[1].reconnect, "healed by a reconnect and flush");
    assert!(events.all().contains(&ClientEvent::Reconnected));
}

#[tokio::test(start_paused = true)]
async fn severing_the_link_reconnects_to_the_same_daemon() {
    let (host, faulty, client, events) = setup().await;
    faulty.sever();
    assert!(wait_for(Duration::from_secs(2), || events.all().contains(&ClientEvent::Reconnected)).await);
    assert_eq!(host.generation(), 1);
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

#[tokio::test(start_paused = true)]
async fn killing_the_daemon_through_the_wrapper_starts_a_fresh_one() {
    let (host, faulty, client, events) = setup().await;
    faulty.kill_daemon();
    assert!(
        wait_for(Duration::from_secs(5), || events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })) == 1)
            .await
    );
    assert_eq!(host.generation(), 2);
    wait_state(&client, LinkState::Connected, Duration::from_secs(1)).await;
}
