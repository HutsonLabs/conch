//! RemoteClient session basics over `FakeHost` on a paused clock
//! (docs/plans/remote-server.md: T1.5 hello, T3.2 initial timeout, T3.3
//! status stages; Zed parity rows "Envelope", "Acks", "Reconnect" (initial
//! connect timeout 60 s), "Connection UI").
//!
//! - Hello: the first envelope; caps are negotiated in the client's order;
//!   `proto` must match exactly. A mismatch means a stale daemon: it is
//!   restarted once (a second fresh connect), and a second mismatch is a
//!   `Bug` at `Handshake`.
//! - Requests resolve by `responding_to`, in whatever order answers come.
//! - Every client envelope carries `ack_id`, and both replay buffers trim.
//! - A first connect that fails, or never completes within 60 s, goes
//!   straight to `Disconnected` with no reconnect attempts, reporting the
//!   stage it failed at; a proxy's exit status maps through
//!   `hut_proto::proxy_exit`. A `Transient` failure is then retried in the
//!   background like a lost link (sooner on a wake or network change); a
//!   `Fixable` one waits for Retry.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome, RemoteClient, RequestError};
use hut_proto::envelope::Payload;
use hut_proto::heartbeat::{LinkState, INITIAL_CONNECT_TIMEOUT};
use hut_proto::hello::PROTO_VERSION;
use hut_proto::proxy_exit::ProxyExit;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::json;
use support::fake::{FakeHost, Mismatch, FAKE_BUILD};
use support::{config, connected, spawn_request, wait_for, Events};
use tokio::time::Instant;

fn client(host: &FakeHost, caps: &[&str]) -> (Arc<RemoteClient>, Events) {
    let client = Arc::new(RemoteClient::new(Arc::new(host.clone()), config("ws", caps)));
    let events = Events::record(&client);
    (client, events)
}

// ---- hello and caps ----------------------------------------------------------------

/// The app's own `Hello` asks for every capability conch-server serves, in the
/// app's order, and no `pty`: the server's terminal capability served only
/// paired devices and went with them (coordinator decision 2026-09-26). It
/// asks for `term`, which carries holder panes only (#48); a legacy pane keeps
/// its own SSH channel; `layout`, the host's layout document (#58); `mods`, what a pane's Claude Code
/// mods report; and `jj`,
/// which a host offers only with a usable jj.
#[test]
fn the_apps_hello_asks_for_every_served_cap_and_no_pty() {
    let caps = hut_client::ClientConfig::new("ws").hello.caps;
    assert_eq!(caps, ["fs", "search", "git", "watch", "lsp", "agents", "term", "layout", "mods", "update", "jj"]);
}

#[tokio::test(start_paused = true)]
async fn hello_is_the_first_envelope_and_caps_are_negotiated_in_client_order() {
    let host = FakeHost::new();
    host.set_caps(&["git", "lsp", "fs"]);
    let (client, _events) = client(&host, &["fs", "search", "git"]);

    let negotiated = client.connect().await.expect("connect");
    assert_eq!(negotiated.caps, vec!["fs".to_string(), "git".to_string()], "shared caps, in our order");
    assert_eq!(negotiated.server_build, FAKE_BUILD);
    assert_eq!(client.negotiated(), Some(negotiated));
    assert_eq!(client.state(), LinkState::Connected);

    let first = host.frames_on_link(0).into_iter().next().expect("the daemon read a frame");
    match first.payload {
        Some(Payload::Hello(h)) => {
            assert_eq!(h.proto, PROTO_VERSION);
            assert_eq!(h.caps, vec!["fs", "search", "git"]);
        }
        other => panic!("the first envelope must be Hello, got {other:?}"),
    }
    assert_eq!(first.id, 1, "ids start at 1");
    assert_eq!(host.connects().len(), 1);
    assert!(!host.connects()[0].reconnect, "the initial connect is a fresh proxy");
}

#[tokio::test(start_paused = true)]
async fn a_stale_daemon_speaking_another_proto_is_restarted_once() {
    let host = FakeHost::new();
    host.set_mismatch(Mismatch::FirstDaemon);
    let (client, _events) = client(&host, &["fs"]);

    client.connect().await.expect("the restarted daemon speaks our proto");
    let connects = host.connects();
    assert_eq!(connects.len(), 2, "one restart: {connects:?}");
    assert!(connects.iter().all(|c| !c.reconnect), "a restart is a fresh proxy, which kills the old daemon");
    assert_eq!(host.generation(), 2);
    assert_eq!(client.state(), LinkState::Connected);
}

#[tokio::test(start_paused = true)]
async fn a_second_proto_mismatch_is_a_bug_at_handshake() {
    let host = FakeHost::new();
    host.set_mismatch(Mismatch::Always);
    let (client, _events) = client(&host, &["fs"]);

    let err = client.connect().await.expect_err("the server disagrees with us");
    assert_eq!(err.stage, Stage::Handshake);
    assert_eq!(err.kind, Kind::Bug);
    assert_eq!(err.remedy, Remedy::CopyDiagnostics);
    assert!(!err.retryable);
    assert!(!err.tried.is_empty(), "the restart is recorded in tried[]");
    assert_eq!(host.connects().len(), 2, "exactly one restart before giving up");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(client.error(), Some(err));
}

// ---- initial connect failures ----------------------------------------------------

#[tokio::test(start_paused = true)]
async fn the_initial_connect_gives_up_after_60_seconds() {
    let host = FakeHost::new();
    host.set_stall_new_links(true);
    let (client, _events) = client(&host, &["fs"]);

    let started = Instant::now();
    let err = client.connect().await.expect_err("nothing ever answers");
    let took = started.elapsed();
    assert!(
        took >= INITIAL_CONNECT_TIMEOUT && took < INITIAL_CONNECT_TIMEOUT + Duration::from_secs(2),
        "gave up after {took:?}, want 60 s"
    );
    assert_eq!(err.kind, Kind::Transient);
    assert!(err.retryable);
    assert_eq!(err.remedy, Remedy::Retry);
    assert_eq!(err.status, Some(ConnectStatus::Handshaking), "the stage showing when it gave up");
    assert_eq!(err.stage, Stage::Handshake);
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(client.error(), Some(err));
    assert_eq!(host.connects().len(), 1, "no reconnect attempts for a link that never came up");
}

#[tokio::test(start_paused = true)]
async fn the_60_seconds_start_when_the_server_does_not_during_its_install() {
    // Zed bounds only the wait for the server with its 60 s: installing it
    // (a slow uplink, a host with no egress falling back to an upload) has
    // its own step limits and may take longer.
    let host = FakeHost::new();
    host.set_statuses(&[ConnectStatus::Connecting, ConnectStatus::Probing, ConnectStatus::UploadingServer, ConnectStatus::StartingProxy]);
    host.set_install_delay(Duration::from_secs(90));
    let (first, _events) = client(&host, &["fs"]);
    first.connect().await.expect("a 90 s install then a quick start connects");
    assert_eq!(first.state(), LinkState::Connected);

    // And a server that never answers still gives up 60 s after it started.
    let host = FakeHost::new();
    host.set_statuses(&[ConnectStatus::Connecting, ConnectStatus::UploadingServer, ConnectStatus::StartingProxy]);
    host.set_install_delay(Duration::from_secs(90));
    host.set_stall_new_links(true);
    let (client, _events) = client(&host, &["fs"]);
    let started = Instant::now();
    let err = client.connect().await.expect_err("nothing answers");
    let took = started.elapsed();
    assert!(
        took >= Duration::from_secs(150) && took < Duration::from_secs(152),
        "gave up {took:?} after the start, want 90 s of install + 60 s"
    );
    assert_eq!(err.status, Some(ConnectStatus::Handshaking));
}

#[tokio::test(start_paused = true)]
async fn a_failed_initial_connect_reports_its_stage_and_reason() {
    let host = FakeHost::new();
    host.set_statuses(&[ConnectStatus::Connecting, ConnectStatus::Authenticating, ConnectStatus::StartingProxy]);
    host.set_connect_error(Some(
        RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::ReinstallServer).with_detail("exec refused"),
    ));
    let (client, events) = client(&host, &["fs"]);

    let err = client.connect().await.expect_err("spawn fails");
    assert_eq!(err.stage, Stage::Spawn);
    assert_eq!(err.kind, Kind::Fixable);
    assert_eq!(err.remedy, Remedy::ReinstallServer);
    assert_eq!(err.detail, "exec refused", "the transport's reason is kept");
    assert_eq!(err.status, Some(ConnectStatus::StartingProxy), "the stage showing when it failed");
    assert_eq!(client.state(), LinkState::Disconnected);
    assert_eq!(client.error(), Some(err));
    assert_eq!(host.connects().len(), 1);
    assert!(
        !events.all().contains(&ClientEvent::Status(ConnectStatus::Handshaking)),
        "no handshake without a proxy"
    );
}

#[tokio::test(start_paused = true)]
async fn a_proxy_exit_status_becomes_the_matching_remote_error() {
    let host = FakeHost::new();
    host.set_fresh_exit(Some(ProxyExit::StateDir.code()));
    let (client, _events) = client(&host, &["fs"]);

    let err = client.connect().await.expect_err("the proxy exits at once");
    let want = ProxyExit::StateDir.remote_error();
    assert_eq!((err.stage, err.kind, err.remedy), (want.stage, want.kind, want.remedy));
    assert_eq!(err.detail, want.detail);
    assert_eq!(client.state(), LinkState::Disconnected);
}

// ---- status stages -----------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn status_stages_are_emitted_in_zed_order_then_connected() {
    let host = FakeHost::new();
    host.set_statuses(&[ConnectStatus::Connecting, ConnectStatus::Authenticating, ConnectStatus::StartingProxy]);
    let (client, events) = client(&host, &["fs"]);
    client.connect().await.expect("connect");
    assert!(wait_for(Duration::from_secs(1), || events.states().contains(&LinkState::Connected)).await);

    let all = events.all();
    let stages: Vec<ConnectStatus> = all
        .iter()
        .filter_map(|e| match e {
            ClientEvent::Status(s) => Some(*s),
            _ => None,
        })
        .collect();
    assert_eq!(
        stages,
        vec![
            ConnectStatus::Connecting,
            ConnectStatus::Authenticating,
            ConnectStatus::StartingProxy,
            ConnectStatus::Handshaking
        ],
        "the transport's stages, then the client's handshake"
    );
    let last_status = all.iter().rposition(|e| matches!(e, ClientEvent::Status(_))).unwrap();
    let connected = all.iter().position(|e| *e == ClientEvent::State(LinkState::Connected)).unwrap();
    assert!(last_status < connected, "Connected comes after every stage: {all:?}");
}

// ---- requests ------------------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn responses_are_matched_by_responding_to_not_arrival_order() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;

    let slow = spawn_request(&client, "slow", json!({"ms": 500, "tag": "slow"}));
    let fast = spawn_request(&client, "fs_list", json!({"path": "/fast"}));

    let fast = fast.await.unwrap().expect("fast resolves");
    assert!(!slow.is_finished(), "the slow reply has not arrived yet");
    match fast {
        Outcome::Done(v) => assert_eq!(v["args"], json!({"path": "/fast"})),
        other => panic!("expected Done, got {other:?}"),
    }
    match slow.await.unwrap().expect("slow resolves") {
        Outcome::Done(v) => assert_eq!(v["args"]["tag"], "slow"),
        other => panic!("expected Done, got {other:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn a_server_error_is_a_remote_request_error() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let err = client.request("fail_thing", json!({})).await.expect_err("the server says no");
    assert_eq!(err, RequestError::Remote { message: "fail_thing failed".into() });
    assert_eq!(client.state(), LinkState::Connected, "a failed command is not a failed link");
}

#[tokio::test(start_paused = true)]
async fn every_envelope_piggybacks_ack_id_and_both_buffers_trim() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;

    for i in 0..3 {
        client.request("fs_list", json!({"i": i})).await.expect("answered");
    }
    // The server has sent Hello + 3 responses (ids 1..=4); the next request
    // must carry ack_id 4, which trims the server's buffer to the one reply
    // it sends back.
    client.request("fs_list", json!({"i": 3})).await.expect("answered");

    let frames = host.frames_on_link(0);
    assert!(frames.iter().all(|f| f.ack_id.is_some()), "every client envelope carries ack_id: {frames:?}");
    let acks: Vec<u32> = frames.iter().map(|f| f.ack_id.unwrap()).collect();
    assert!(acks.windows(2).all(|w| w[0] <= w[1]), "acks never go backwards: {acks:?}");
    let last_request = frames.iter().rev().find(|f| matches!(f.payload, Some(Payload::Request(_)))).unwrap();
    assert!(last_request.ack_id.unwrap() >= 4, "acks everything received so far: {last_request:?}");

    assert!(wait_for(Duration::from_secs(1), || client.unacked() == 0).await, "answered requests are trimmed");
    assert_eq!(host.server_unacked(), 1, "the server holds only its last reply");
}

#[tokio::test(start_paused = true)]
async fn concurrent_requests_all_resolve_once_on_one_session() {
    let host = FakeHost::new();
    let (client, _events) = connected(Arc::new(host.clone()), "ws").await;
    let handles: Vec<_> = (0..5).map(|i| spawn_request(&client, "fs_read_text", json!({"i": i}))).collect();
    for (i, h) in handles.into_iter().enumerate() {
        match h.await.unwrap().expect("answered") {
            Outcome::Done(v) => assert_eq!(v["args"]["i"], i),
            other => panic!("expected Done, got {other:?}"),
        }
    }
    assert_eq!(host.connects().len(), 1, "five concurrent commands share one session");
    assert_eq!(host.applied().len(), 5);
}

// ---- retrying a failed first connect (#11) -------------------------------------------

#[tokio::test(start_paused = true)]
async fn a_transient_first_connect_failure_is_retried_in_the_background() {
    let host = FakeHost::new();
    host.set_refusing(true);
    let (client, events) = client(&host, &["fs"]);
    let err = client.connect().await.expect_err("the host is unreachable");
    assert_eq!(err.kind, Kind::Transient);
    assert_eq!(client.state(), LinkState::Disconnected);

    // The host comes up; nobody presses Retry.
    tokio::time::sleep(Duration::from_secs(10)).await;
    host.set_refusing(false);
    support::wait_state(&client, LinkState::Connected, Duration::from_secs(60)).await;
    assert!(host.connects().iter().all(|c| !c.reconnect), "every attempt a fresh first connect: {:?}", host.connects());
    assert!(client.negotiated().is_some());
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
    assert_eq!(events.incidents().len(), 1, "one incident, resolved by the retry");
}

#[tokio::test(start_paused = true)]
async fn a_network_change_retries_a_failed_first_connect_now() {
    let host = FakeHost::new();
    host.set_refusing(true);
    let (client, _events) = client(&host, &["fs"]);
    client.connect().await.expect_err("the host is unreachable");

    tokio::time::sleep(Duration::from_secs(5)).await;
    host.set_refusing(false);
    let changed = Instant::now();
    client.on_network_change();
    support::wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    assert!(changed.elapsed() < Duration::from_secs(2), "not the 30 s background round");
}

#[tokio::test(start_paused = true)]
async fn a_fixable_first_connect_failure_waits_for_retry() {
    let host = FakeHost::new();
    host.set_connect_error(Some(RemoteError::new(Stage::Auth, Kind::Fixable, Remedy::Retry).with_detail("no key")));
    let (client, _events) = client(&host, &["fs"]);
    client.connect().await.expect_err("auth fails");

    client.on_wake();
    client.on_network_change();
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(host.connects().len(), 1, "nothing retries a Fixable error on its own");
    assert_eq!(client.state(), LinkState::Disconnected);
}

#[tokio::test(start_paused = true)]
async fn connecting_again_replaces_the_background_retry() {
    let host = FakeHost::new();
    host.set_refusing(true);
    let (client, _events) = client(&host, &["fs"]);
    client.connect().await.expect_err("the host is unreachable");
    host.set_refusing(false);
    client.connect().await.expect("connects");

    // The background round the first failure scheduled is gone.
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert_eq!(host.connects().len(), 2, "no background attempt after the connect: {:?}", host.connects());
    assert_eq!(host.generation(), 1, "one daemon, started by the second connect");
    assert_eq!(client.state(), LinkState::Connected);
}

// ---- a log burst can't cost a state change (#16) ---------------------------------------

#[tokio::test(start_paused = true)]
async fn with_server_log_events_off_a_log_flood_never_lags_the_state_events() {
    let host = FakeHost::new();
    let mut cfg = config("ws", &["fs"]);
    cfg.server_log_events = false;
    let client = Arc::new(RemoteClient::new(Arc::new(host.clone()), cfg));
    let mut events = client.subscribe();
    let mut logs = client.subscribe_logs();
    client.connect().await.expect("connects");

    // A fresh daemon's backlog around a reconnect, read by nobody meanwhile.
    for n in 0..5000 {
        host.log_line(&format!("backlog {n}"));
    }
    host.sever_link();
    support::wait_state(&client, LinkState::Connected, Duration::from_secs(5)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    let mut states = Vec::new();
    loop {
        match events.try_recv() {
            Ok(ClientEvent::State(s)) => states.push(s),
            Ok(ClientEvent::ServerLog(line)) => panic!("a log line on the event channel: {line}"),
            Ok(_) => {}
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => break,
            Err(e) => panic!("the event channel failed: {e:?}"),
        }
    }
    assert_eq!(states.last(), Some(&LinkState::Connected), "every state change kept: {states:?}");
    assert!(states.iter().any(|s| matches!(s, LinkState::Reconnecting { .. })), "{states:?}");

    // The lines went to the log channel (which may lag on its own).
    let mut lines = 0;
    loop {
        match logs.try_recv() {
            Ok(_) => lines += 1,
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(n)) => lines += n as usize,
            Err(_) => break,
        }
    }
    assert!(lines >= 4096, "the backlog reached subscribe_logs: {lines}");
}

// ---- a connect abandoned at its deadline (#15) ------------------------------------------

/// A transport whose proxy starts `after` the connect is asked for, and
/// counts the connections it handed over that were then dropped.
struct LateTransport {
    after: Duration,
    dropped: Arc<std::sync::atomic::AtomicUsize>,
}

/// A stream that counts its own drop.
struct Counted {
    inner: tokio::io::DuplexStream,
    dropped: Arc<std::sync::atomic::AtomicUsize>,
}

impl Drop for Counted {
    fn drop(&mut self) {
        self.dropped.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl tokio::io::AsyncRead for Counted {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for Counted {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl hut_client::Transport for LateTransport {
    fn connect(
        &self,
        _reconnect: bool,
        status: hut_client::StatusSink,
    ) -> hut_client::transport::BoxFuture<'_, Result<hut_client::Connection, RemoteError>> {
        Box::pin(async move {
            status.set(ConnectStatus::StartingProxy);
            tokio::time::sleep(self.after).await;
            let (ours, _theirs) = tokio::io::duplex(64);
            let stream = Counted { inner: ours, dropped: self.dropped.clone() };
            Ok(hut_client::Connection { stream: Box::new(stream), log: None, exit: Box::pin(async { None }) })
        })
    }
}

#[tokio::test(start_paused = true)]
async fn a_connect_abandoned_at_its_deadline_is_finished_and_closed_not_leaked() {
    let dropped = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let transport = LateTransport { after: INITIAL_CONNECT_TIMEOUT + Duration::from_secs(10), dropped: dropped.clone() };
    let client = RemoteClient::new(Arc::new(transport), config("ws", &["fs"]));
    client.connect().await.expect_err("the proxy starts after the 60 s limit");

    // The channel the late connect opened is closed through its Connection,
    // not lost with a future dropped mid-step.
    let closed = wait_for(Duration::from_secs(30), || dropped.load(std::sync::atomic::Ordering::SeqCst) >= 1).await;
    assert!(closed, "the late connection was handed over and dropped");
}

/// The race the attempt generation closes: a `--reconnect` abandoned at its
/// 30 s deadline whose proxy reaches the daemon only after the next attempt
/// is live. Arriving last, it used to take over as the newest connection
/// and cost the live link a reconnect; the daemon now refuses it for its
/// lower generation, and the live link never notices.
#[tokio::test(start_paused = true)]
async fn an_abandoned_attempt_finishing_late_cannot_displace_the_live_link() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.set_connect_delay(Duration::from_secs(40));
    host.sever_link();
    assert!(wait_for(Duration::from_secs(1), || host.connects().len() == 2).await);
    tokio::time::sleep(Duration::from_secs(2)).await;
    // Only that first resume is slow: the next one gets through at once.
    host.set_connect_delay(Duration::ZERO);

    assert!(wait_for(Duration::from_secs(60), || events.all().contains(&ClientEvent::Reconnected)).await);
    let calls = host.connects();
    assert_eq!(calls.len(), 3, "{calls:?}");
    assert!(calls.iter().skip(1).all(|c| c.reconnect), "{calls:?}");
    assert!(
        calls.windows(2).all(|w| w[0].generation < w[1].generation),
        "every proxy start has a higher generation than the last: {calls:?}"
    );
    let live = host.link_count();

    // The abandoned resume's proxy reaches the daemon 40 s in, behind the
    // live one, and is refused.
    assert!(wait_for(Duration::from_secs(30), || host.superseded() == 1).await, "the stray was refused");
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(host.link_count(), live, "no link was opened for the stray");
    assert_eq!(client.state(), LinkState::Connected);
    assert_eq!(events.count(|e| *e == ClientEvent::Reconnected), 1, "the live link was never lost: {:?}", events.all());
    assert!(events.incidents().is_empty(), "{:?}", events.incidents());
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
    assert_eq!(host.connects().len(), 3, "and nothing reconnected");
}

/// The same race for a fresh connect: the daemon died, the resume found it
/// gone, and the fresh connect that followed was abandoned at its 30 s
/// deadline; the next attempt's fresh connect started a new daemon and went
/// live. When the abandoned one's proxy finally starts on the host it would
/// kill that daemon, and the session with it. It finds a newer attempt of
/// the same client recorded there instead, leaves the daemon running, and
/// exits 95.
#[tokio::test(start_paused = true)]
async fn an_abandoned_fresh_connect_finishing_late_cannot_kill_the_live_daemon() {
    let host = FakeHost::new();
    let (client, events) = connected(Arc::new(host.clone()), "ws").await;
    host.delay_next_fresh(Duration::from_secs(40));
    host.kill_daemon();

    assert!(wait_for(Duration::from_secs(90), || client.state() == LinkState::Connected && host.generation() == 2).await);
    let calls = host.connects();
    let fresh: Vec<_> = calls.iter().filter(|c| !c.reconnect).collect();
    assert_eq!(fresh.len(), 3, "the first connect, the abandoned one, the one that got through: {calls:?}");
    assert!(calls.iter().all(|c| c.client != 0 && c.client == calls[0].client), "one client id throughout: {calls:?}");
    assert!(calls.windows(2).all(|w| w[0].generation < w[1].generation), "{calls:?}");
    let live = host.link_count();

    // 40 s after it was asked for, the abandoned fresh connect reaches the
    // host: the daemon stays, and so does the link.
    assert!(wait_for(Duration::from_secs(30), || host.superseded() == 1).await, "the stray was refused");
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(host.generation(), 2, "the live daemon was not replaced");
    assert_eq!(host.link_count(), live, "no link was opened for the stray");
    assert_eq!(client.state(), LinkState::Connected);
    let restarts = events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. }));
    assert!(matches!(client.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
    assert_eq!(host.connects().len(), calls.len(), "and nothing reconnected");
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), restarts);
}

/// A restarted app is a new client, with a new id: its fresh connect joins
/// the daemon the old one left (#54), as a session of its own, whatever
/// generations the old one reached; it neither replaces it nor is refused.
#[tokio::test(start_paused = true)]
async fn another_clients_fresh_connect_joins_the_daemon() {
    let host = FakeHost::new();
    let (first, _events) = connected(Arc::new(host.clone()), "ws").await;
    for _ in 0..3 {
        host.sever_link();
        assert!(wait_for(Duration::from_secs(10), || first.state() == LinkState::Connected).await);
    }
    assert_eq!(host.generation(), 1);
    // The app quits; its daemon lives on, holding the old client's session
    // (attempt 4).
    first.shutdown().await;
    let (second, _) = connected(Arc::new(host.clone()), "ws").await;
    assert_eq!(host.generation(), 1, "the second client joined the daemon");
    assert_eq!(host.superseded(), 0);
    let calls = host.connects();
    assert_ne!(calls[0].client, calls.last().unwrap().client, "two clients, two ids");
    assert!(!calls.last().unwrap().replace, "a plain fresh connect");
    assert!(matches!(second.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}

/// Restart server replaces the daemon even while another client holds a
/// session in it (`Attempt::replace`); the next fresh connect after that is
/// a plain one again.
#[tokio::test(start_paused = true)]
async fn restart_server_replaces_a_shared_daemon() {
    let host = FakeHost::new();
    let (first, _) = connected(Arc::new(host.clone()), "ws").await;
    first.shutdown().await;
    let (second, _) = connected(Arc::new(host.clone()), "ws").await;
    assert_eq!(host.generation(), 1, "shared");

    second.restart();
    assert!(wait_for(Duration::from_secs(30), || host.generation() == 2 && second.state() == LinkState::Connected).await);
    let last = *host.connects().last().unwrap();
    assert!(last.replace && !last.reconnect, "{last:?}");
    assert!(matches!(second.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));

    host.kill_daemon();
    assert!(wait_for(Duration::from_secs(60), || host.generation() == 3 && second.state() == LinkState::Connected).await);
    let fresh: Vec<_> = host.connects().into_iter().filter(|c| !c.reconnect).collect();
    assert!(!fresh.last().unwrap().replace, "only the restart replaced: {fresh:?}");
}

/// The fresh-session fallback after failed resumes (#5) joins a shared
/// daemon like any fresh connect; only when the join itself fails (no
/// answer to `Hello`: our session can't be made to work there) does the
/// next fresh attempt replace it.
#[tokio::test(start_paused = true)]
async fn a_shared_daemon_is_replaced_only_once_joining_it_fails() {
    let host = FakeHost::new();
    let (first, _) = connected(Arc::new(host.clone()), "ws").await;
    first.shutdown().await;
    let (second, _) = connected(Arc::new(host.clone()), "ws").await;
    let before = host.connects().len();

    host.set_stall_new_links(true);
    host.sever_link();
    assert!(
        wait_for(Duration::from_secs(300), || host.connects().iter().any(|c| c.replace)).await,
        "a replace came: {:?}",
        host.connects()
    );
    let after: Vec<_> = host.connects().into_iter().skip(before).collect();
    let fresh: Vec<_> = after.iter().filter(|c| !c.reconnect).collect();
    assert!(fresh.len() >= 2 && !fresh[0].replace, "the fallback joined first: {after:?}");
    let first_replace = after.iter().position(|c| c.replace).unwrap();
    assert!(after[..first_replace].iter().any(|c| !c.reconnect), "a join came before the replace: {after:?}");

    host.set_stall_new_links(false);
    assert!(wait_for(Duration::from_secs(120), || second.state() == LinkState::Connected && host.generation() >= 2).await);
    assert!(matches!(second.request("fs_list", json!({})).await, Ok(Outcome::Done(_))));
}
