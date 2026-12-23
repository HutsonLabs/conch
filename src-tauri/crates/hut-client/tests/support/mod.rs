//! Shared harness for the hut-client tests.
//!
//! Three pieces:
//! - `fake::FakeHost`: an in-process `Transport` whose "daemon" is a small
//!   tokio task speaking hut-proto exactly as `conch_server::daemon` does
//!   (Hello, Ping → Ack, FlushBufferedMessages → resend + Ack, duplicate
//!   drop, a replay buffer that outlives links). Everything is in memory,
//!   so the heartbeat and retry tests run on tokio's paused clock and step
//!   through minutes of outage instantly. The real daemon can't be used for
//!   those: it is a separate process on the wall clock.
//! - `faulty::FaultyTransport`: wraps any transport and drops, delays,
//!   truncates, or corrupts the Nth frame in either direction, severs the
//!   link, or kills the daemon (the plan's failure-matrix switches).
//! - `mem`: temp homes and the real `conch-server` binary for `MemTransport`.
//!
//! Plus `Events`, which records a client's events with their (virtual) time,
//! and `wait_for`, which polls a condition in small sleeps so it works on the
//! paused clock and the wall clock alike.

#![allow(dead_code)]

pub mod fake;
pub mod faulty;
pub mod mem;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::{ClientConfig, ClientEvent, RemoteClient};
use hut_proto::heartbeat::LinkState;
use tokio::time::Instant;

/// Record every event a client emits, with the time it arrived.
#[derive(Clone)]
pub struct Events {
    log: Arc<Mutex<Vec<(Instant, ClientEvent)>>>,
}

impl Events {
    /// Start recording; call before `connect` to see the connect stages.
    pub fn record(client: &RemoteClient) -> Self {
        let log = Arc::new(Mutex::new(Vec::new()));
        let mut rx = client.subscribe();
        let sink = log.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => sink.lock().unwrap().push((Instant::now(), ev)),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        panic!("event recorder lagged by {n}: the client's event channel is too small")
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        Self { log }
    }

    pub fn all(&self) -> Vec<ClientEvent> {
        self.log.lock().unwrap().iter().map(|(_, e)| e.clone()).collect()
    }

    pub fn timed(&self) -> Vec<(Instant, ClientEvent)> {
        self.log.lock().unwrap().clone()
    }

    pub fn incidents(&self) -> Vec<hut_proto::RemoteError> {
        self.all()
            .into_iter()
            .filter_map(|e| match e {
                ClientEvent::Incident(err) => Some(err),
                _ => None,
            })
            .collect()
    }

    pub fn states(&self) -> Vec<LinkState> {
        self.all()
            .into_iter()
            .filter_map(|e| match e {
                ClientEvent::State(s) => Some(s),
                _ => None,
            })
            .collect()
    }

    pub fn count(&self, pred: impl Fn(&ClientEvent) -> bool) -> usize {
        self.all().iter().filter(|e| pred(e)).count()
    }

    pub fn server_log(&self) -> String {
        self.all()
            .into_iter()
            .filter_map(|e| match e {
                ClientEvent::ServerLog(line) => Some(line),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// Poll `cond` every 50 ms until it holds or `max` passes; true if it held.
/// Sleeping (rather than yielding) lets a paused clock auto-advance.
pub async fn wait_for(max: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + max;
    loop {
        if cond() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Wait until the client reaches `state`, failing the test after `max`.
pub async fn wait_state(client: &RemoteClient, state: LinkState, max: Duration) {
    let mut last = None;
    let reached = wait_for(max, || {
        let s = client.state();
        last = Some(s);
        s == state
    })
    .await;
    assert!(reached, "expected {state:?} within {max:?}, still {last:?}");
}

/// A client config for tests: this build's hello with the given caps.
pub fn config(workspace: &str, caps: &[&str]) -> ClientConfig {
    let mut cfg = ClientConfig::new(workspace);
    cfg.hello.caps = caps.iter().map(|c| c.to_string()).collect();
    cfg
}

/// A client over `transport`, connected, with an event recorder attached
/// before the connect.
pub async fn connected(transport: Arc<dyn hut_client::Transport>, workspace: &str) -> (Arc<RemoteClient>, Events) {
    let client = Arc::new(RemoteClient::new(transport, config(workspace, &["fs", "search", "git"])));
    let events = Events::record(&client);
    client.connect().await.expect("initial connect");
    assert_eq!(client.state(), LinkState::Connected);
    (client, events)
}

/// Spawn `client.request(cmd, args)` so the test can go on while it is
/// pending; the handle yields its result.
pub fn spawn_request(
    client: &Arc<RemoteClient>,
    cmd: &str,
    args: serde_json::Value,
) -> tokio::task::JoinHandle<Result<hut_client::Outcome, hut_client::RequestError>> {
    let client = client.clone();
    let cmd = cmd.to_string();
    tokio::spawn(async move { client.request(&cmd, args).await })
}
