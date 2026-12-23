//! What the server says unasked (docs/plans/remote-server.md, Phase 6, and
//! "Architecture": the client re-emits the server's events verbatim).
//!
//! conch-server pushes a watcher's change, a language server's diagnostics, a
//! git status snapshot and a shell's output as `Event` envelopes carrying the
//! app's own event name and JSON payload. The client hands each one to its
//! subscribers as `ClientEvent::ServerEvent`, name and payload untouched,
//! once and in the order sent, including events the daemon held for replay
//! while no link was up. When a resync's `Ack` says the daemon had to drop
//! some of those (`lost_events`, its detached event budget), the client
//! reports `ClientEvent::EventsLost` so the app can re-read what they would
//! have told it; a resync that lost nothing reports nothing.
//!
//! The fake daemon covers the protocol on tokio's paused clock; the real
//! `conch-server` (over `MemTransport`) covers a watcher's `fs://changed`
//! arriving end to end, and its event budget producing `EventsLost`.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, RemoteClient};
use hut_proto::heartbeat::LinkState;
use serde_json::{json, Value};
use support::fake::FakeHost;
use support::faulty::FaultyTransport;
use support::mem::{MemDaemon, MemHome};
use support::{config, connected, wait_for, wait_state, Events};

/// The server events a client reported, in order.
fn server_events(events: &Events) -> Vec<(String, Value)> {
    events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::ServerEvent { name, payload } => Some((name, payload)),
            _ => None,
        })
        .collect()
}

/// The `EventsLost` counts a client reported, in order.
fn lost(events: &Events) -> Vec<u64> {
    events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::EventsLost { count } => Some(count),
            _ => None,
        })
        .collect()
}

/// One of each event family the app listens for, with the payloads hut-core
/// emits them with.
fn samples() -> Vec<(String, Value)> {
    vec![
        ("fs://changed".into(), json!({ "root": "/p", "dirs": ["/p", "/p/src"] })),
        ("fs://file-changed".into(), json!({ "paths": ["/p/src/main.rs"] })),
        (
            "lsp://diagnostics".into(),
            json!({ "path": "/p/src/main.rs", "diagnostics": [{ "message": "TODO at 1:7", "severity": 2 }] }),
        ),
        ("git://status".into(), json!({ "root": "/p", "snapshot": { "branch": "main", "files": [] } })),
        ("pty://output/t7".into(), json!({ "gen": 3, "bytes": [104, 105, 10] })),
        ("worktree://changed".into(), json!({ "anchorId": "a1", "repoPath": "/p", "worktrees": [] })),
    ]
}

// ---- verbatim re-emission --------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn every_pushed_event_is_reported_verbatim_in_order() {
    let host = FakeHost::new();
    let (_client, events) = connected(Arc::new(host.clone()), "ws").await;

    for (name, payload) in samples() {
        host.push_event(&name, payload);
    }
    assert!(wait_for(Duration::from_secs(2), || server_events(&events).len() == samples().len()).await, "{:?}", events.all());
    assert_eq!(server_events(&events), samples(), "names and payloads unchanged, in the order sent");
}

#[tokio::test(start_paused = true)]
async fn an_event_is_no_request_answer_and_settles_nothing() {
    let host = FakeHost::new();
    host.hold("slow_read");
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    let pending = support::spawn_request(&client, "slow_read", json!({}));

    host.push_event("fs://changed", json!({ "root": "/p", "dirs": ["/p"] }));
    assert!(wait_for(Duration::from_secs(2), || server_events(&events).len() == 1).await);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!pending.is_finished(), "an event answers no request");
}

#[tokio::test(start_paused = true)]
async fn events_pushed_while_the_link_is_down_arrive_once_after_the_resync() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.push_event("fs://changed", json!({ "root": "/p", "dirs": ["/p/a"] }));
    assert!(wait_for(Duration::from_secs(2), || server_events(&events).len() == 1).await);

    host.sever_link();
    host.push_event("fs://changed", json!({ "root": "/p", "dirs": ["/p/b"] }));
    host.push_event("git://status", json!({ "root": "/p", "snapshot": {} }));
    assert!(wait_for(Duration::from_secs(30), || events.all().contains(&ClientEvent::Reconnected)).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;

    assert_eq!(
        server_events(&events),
        vec![
            ("fs://changed".to_string(), json!({ "root": "/p", "dirs": ["/p/a"] })),
            ("fs://changed".to_string(), json!({ "root": "/p", "dirs": ["/p/b"] })),
            ("git://status".to_string(), json!({ "root": "/p", "snapshot": {} })),
        ],
        "the held events came with the resync; the one already seen was not repeated"
    );
    assert!(lost(&events).is_empty(), "nothing was lost: {:?}", events.all());
}

// ---- lost events -----------------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn a_resync_that_lost_events_reports_how_many_once() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;

    host.set_lost_events(7);
    host.sever_link();
    assert!(wait_for(Duration::from_secs(30), || events.all().contains(&ClientEvent::Reconnected)).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    assert!(wait_for(Duration::from_secs(2), || !lost(&events).is_empty()).await, "{:?}", events.all());
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(lost(&events), vec![7]);

    // The next resync lost nothing and says nothing.
    host.sever_link();
    assert!(
        wait_for(Duration::from_secs(30), || events.count(|e| *e == ClientEvent::Reconnected) == 2).await,
        "{:?}",
        events.all()
    );
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(lost(&events), vec![7], "reported once");
}

#[tokio::test(start_paused = true)]
async fn a_fresh_daemon_has_lost_nothing_to_report() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.kill_daemon();
    assert!(
        wait_for(Duration::from_secs(30), || events.all().iter().any(|e| matches!(e, ClientEvent::ServerRestarted { .. })))
            .await
    );
    wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(lost(&events).is_empty(), "{:?}", events.all());
}

// ---- the event sink (#13) ------------------------------------------------------------------
//
// The sink is the app's code. It runs on its own thread, so a sink that
// panics loses only its own event, and one that blocks holds up neither the
// heartbeat nor the requests: the link must never be left `Connected` with
// nothing reading it.

/// Poll `cond` until it holds, failing after `max` of real time. The sink
/// runs on a real thread, so the paused clock's instant auto-advance would
/// outrun it: each poll also gives it a real millisecond.
async fn wait_real(max: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + max;
    while std::time::Instant::now() < deadline {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(1));
        tokio::task::yield_now().await;
    }
    cond()
}

/// A sink that records what it gets, after running `before` on each event.
fn recording_sink(
    before: impl Fn(&str) + Send + Sync + 'static,
) -> (hut_client::EventSink, Arc<std::sync::Mutex<Vec<String>>>) {
    let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    let sink: hut_client::EventSink = Arc::new(move |name: &str, _payload: Value| {
        before(name);
        log.lock().unwrap().push(name.to_string());
    });
    (sink, seen)
}

#[tokio::test(start_paused = true)]
async fn a_sink_that_panics_loses_one_event_and_the_link_stays_up() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let (sink, seen) = recording_sink(|name| {
        if name == "boom" {
            panic!("the app's sink panicked");
        }
    });
    client.set_event_sink(sink);

    for name in ["a", "boom", "b"] {
        host.push_event(name, json!({}));
    }
    assert!(wait_real(Duration::from_secs(5), || seen.lock().unwrap().len() == 2).await, "{:?}", seen.lock().unwrap());
    assert_eq!(*seen.lock().unwrap(), vec!["a".to_string(), "b".to_string()], "only the panicking event is lost");

    // The reader never noticed: requests are answered, pings keep going,
    // and later events still arrive.
    let out = client.request("fs_list", json!({})).await.expect("answered");
    assert!(matches!(out, hut_client::Outcome::Done(_)));
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(host.connects().len(), 1, "no reconnect");
    host.push_event("c", json!({}));
    assert!(wait_real(Duration::from_secs(5), || seen.lock().unwrap().len() == 3).await);
}

#[tokio::test(start_paused = true)]
async fn a_sink_that_blocks_stalls_neither_the_heartbeat_nor_requests() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let (release, released) = std::sync::mpsc::channel::<()>();
    let released = std::sync::Mutex::new(released);
    let (sink, seen) = recording_sink(move |name| {
        if name == "block" {
            let _ = released.lock().unwrap().recv();
        }
    });
    client.set_event_sink(sink);

    host.push_event("block", json!({}));
    host.push_event("after", json!({}));
    // A minute on the paused clock: twelve heartbeat intervals.
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert!(host.pings().len() >= 10, "the heartbeat kept pinging: {} pings", host.pings().len());
    let out = client.request("fs_list", json!({})).await.expect("answered while the sink is stuck");
    assert!(matches!(out, hut_client::Outcome::Done(_)));
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(host.connects().len(), 1, "no reconnect");
    assert!(seen.lock().unwrap().is_empty(), "the sink is still stuck on its first event");

    release.send(()).unwrap();
    assert!(wait_real(Duration::from_secs(5), || seen.lock().unwrap().len() == 2).await);
    assert_eq!(*seen.lock().unwrap(), vec!["block".to_string(), "after".to_string()], "in order, once each");
}

// ---- the real server ---------------------------------------------------------------------

const WAIT: Duration = Duration::from_secs(15);

/// A client with every cap over `transport`, connected, with its recorder.
async fn real_client(transport: Arc<dyn hut_client::Transport>) -> (Arc<RemoteClient>, Events) {
    let client = Arc::new(RemoteClient::new(
        transport,
        config("ws", &["fs", "search", "git", "watch", "lsp", "agents"]),
    ));
    let events = Events::record(&client);
    client.connect().await.expect("initial connect");
    (client, events)
}

/// T6.1 at the protocol level: a watch registered on the real daemon turns
/// a file created under it into an `fs://changed` for its directory, within
/// a second.
#[tokio::test(flavor = "multi_thread")]
async fn a_watched_tree_change_arrives_as_its_fs_event() {
    let home = MemHome::new();
    let root = std::fs::canonicalize(home.path()).unwrap().join("tree");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    let (client, events) = real_client(Arc::new(home.transport("ws"))).await;
    let root_s = root.to_string_lossy().into_owned();
    client.request("fs_watch", json!({ "path": root_s, "clientId": "gui" })).await.expect("fs_watch");
    // Let the watcher arm.
    tokio::time::sleep(Duration::from_millis(300)).await;

    let touched = std::time::Instant::now();
    std::fs::write(root.join("sub/new.txt"), "x").unwrap();
    let sub = root.join("sub").to_string_lossy().into_owned();
    let got = wait_for(WAIT, || {
        server_events(&events)
            .iter()
            .any(|(n, p)| n == "fs://changed" && p["root"] == root_s.as_str() && p["dirs"].as_array().is_some_and(|d| d.iter().any(|x| x == sub.as_str())))
    })
    .await;
    assert!(got, "no fs://changed for {sub}: {:?}", server_events(&events));
    assert!(touched.elapsed() < Duration::from_secs(1), "arrived {:?} after the touch", touched.elapsed());
}

/// Refuses every connect while `refusing` is set: the host is out of reach,
/// so the daemon, still running, has no client to send to.
struct Gate<T> {
    inner: T,
    refusing: std::sync::atomic::AtomicBool,
}

impl<T: hut_client::Transport> hut_client::Transport for Gate<T> {
    fn connect(
        &self,
        reconnect: bool,
        status: hut_client::StatusSink,
    ) -> hut_client::transport::BoxFuture<'_, Result<hut_client::Connection, hut_proto::RemoteError>> {
        Box::pin(async move {
            if self.refusing.load(std::sync::atomic::Ordering::SeqCst) {
                use hut_proto::{Kind, Remedy, RemoteError, Stage};
                return Err(RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry).with_detail("refused"));
            }
            self.inner.connect(reconnect, status).await
        })
    }
}

/// Past the daemon's event budget while no client is attached
/// (`HUT_SERVER_EVENT_BUDGET`), the oldest events go, and the resync
/// reports them as lost.
#[tokio::test(flavor = "multi_thread")]
async fn events_dropped_past_the_budget_while_detached_are_reported_lost() {
    use std::sync::atomic::Ordering;
    let home = MemHome::new();
    let root = std::fs::canonicalize(home.path()).unwrap().join("tree");
    std::fs::create_dir_all(&root).unwrap();
    let mut daemon = MemDaemon::new(&home, "ws");
    daemon.transport = daemon.transport.with_env("CONCH_SERVER_EVENT_BUDGET", "1");
    let faulty = FaultyTransport::new(daemon);
    let gate = Arc::new(Gate { inner: faulty.clone(), refusing: std::sync::atomic::AtomicBool::new(false) });
    let mut cfg = config("ws", &["fs", "search", "git", "watch", "lsp", "agents"]);
    cfg.timing.background_retry = Duration::from_millis(500);
    let client = Arc::new(RemoteClient::new(gate.clone(), cfg));
    let events = Events::record(&client);
    client.connect().await.expect("initial connect");
    client
        .request("fs_watch", json!({ "path": root.to_string_lossy(), "clientId": "gui" }))
        .await
        .expect("fs_watch");
    tokio::time::sleep(Duration::from_millis(300)).await;

    // The link drops and the host is out of reach: the daemon holds its
    // events for nobody, past its budget.
    gate.refusing.store(true, Ordering::SeqCst);
    faulty.sever();
    tokio::time::sleep(Duration::from_millis(300)).await;
    for i in 0..20 {
        std::fs::create_dir_all(root.join(format!("d{i}"))).unwrap();
        std::fs::write(root.join(format!("d{i}/f")), "x").unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let pid = home.daemon_pid("ws");
    gate.refusing.store(false, Ordering::SeqCst);

    assert!(wait_for(Duration::from_secs(60), || !lost(&events).is_empty()).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, WAIT).await;
    assert_eq!(home.daemon_pid("ws"), pid, "the same daemon, resumed");
    assert!(lost(&events).iter().all(|n| *n > 0), "{:?}", lost(&events));
}
