//! `MemTransport` against the real `conch-server` binary in a temp HOME
//! (docs/plans/remote-server.md, test layer 2), on the wall clock.
//!
//! The transport contract first (a fresh proxy speaks framed hut-proto;
//! `--reconnect` with no daemon exits 90, which `proxy_exit` maps to
//! "server not running"; the proxy's stderr carries the daemon's log), then
//! `RemoteClient` end to end: handshake, a request answered by id, a severed
//! link resumed on the same daemon, a `kill -9`ed daemon replaced by a fresh
//! one, and a mutation that panics the daemon (`HUT_SERVER_FAULT`) handed
//! back as `Unverified` with the panic in the log stream.
//!
//! The daemon doesn't serve any hut-core command yet, so requests use a
//! command it will never know and expect its "unknown command" error: still
//! a response matched by id.

mod support;

use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use hut_client::{ClientEvent, Outcome, RemoteClient, RequestError, StatusSink, Transport};
use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::Payload;
use hut_proto::heartbeat::LinkState;
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::proxy_exit::{remote_error_for_exit, ProxyExit};
use hut_proto::{ConnectStatus, Envelope};
use serde_json::json;
use support::faulty::FaultyTransport;
use support::mem::{server_bin, MemDaemon, MemHome};
use support::{config, wait_for, wait_state, Events};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const WAIT: Duration = Duration::from_secs(15);

async fn read_frame(stream: &mut (impl AsyncRead + Unpin), decoder: &mut FrameDecoder) -> Option<Envelope> {
    let mut buf = [0u8; 4096];
    loop {
        if let Some(env) = decoder.next_frame().expect("well-formed frames") {
            return Some(env);
        }
        let n = stream.read(&mut buf).await.ok()?;
        if n == 0 {
            return None;
        }
        decoder.push(&buf[..n]);
    }
}

fn server_version() -> String {
    let out = Command::new(server_bin()).arg("version").output().expect("conch-server version");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

// ---- the transport contract ----------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_proxy_speaks_framed_hut_proto_and_reports_starting_proxy() {
    let home = MemHome::new();
    let transport = home.transport("ws");
    let (sink, mut stages) = StatusSink::channel();
    let mut conn = tokio::time::timeout(WAIT, transport.connect(false, sink)).await.expect("in time").expect("spawned");
    assert_eq!(stages.recv().await, Some(ConnectStatus::StartingProxy));

    let hello = Envelope {
        id: 1,
        ack_id: Some(0),
        payload: Some(Payload::Hello(Hello { proto: PROTO_VERSION, build: "test".into(), caps: vec![], ..Default::default() })),
        ..Default::default()
    };
    conn.stream.write_all(&encode_frame(&hello).unwrap()).await.unwrap();
    let mut decoder = FrameDecoder::new();
    let reply = tokio::time::timeout(WAIT, read_frame(&mut conn.stream, &mut decoder))
        .await
        .expect("a reply in time")
        .expect("a frame");
    assert_eq!(reply.responding_to, Some(1));
    match reply.payload {
        Some(Payload::Hello(h)) => assert_eq!(h.proto, PROTO_VERSION),
        other => panic!("expected Hello, got {other:?}"),
    }
    assert!(home.daemon_pid("ws").is_some(), "the daemon's pid file is in the temp home");
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnect_with_no_daemon_exits_90_which_maps_to_server_not_running() {
    let home = MemHome::new();
    let transport = home.transport("ws");
    let mut conn = tokio::time::timeout(WAIT, transport.connect(true, StatusSink::discard()))
        .await
        .expect("in time")
        .expect("the proxy starts");
    let mut decoder = FrameDecoder::new();
    let frame = tokio::time::timeout(WAIT, read_frame(&mut conn.stream, &mut decoder)).await.expect("EOF in time");
    assert!(frame.is_none(), "nothing to relay");
    let code = tokio::time::timeout(WAIT, conn.exit).await.expect("exits in time");
    assert_eq!(code, Some(ProxyExit::ServerNotRunning.code()));
    assert_eq!(remote_error_for_exit(code), ProxyExit::ServerNotRunning.remote_error());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_proxy_stderr_carries_the_daemon_log() {
    let home = MemHome::new();
    let transport = home.transport("ws");
    let conn = tokio::time::timeout(WAIT, transport.connect(false, StatusSink::discard()))
        .await
        .expect("in time")
        .expect("spawned");
    let mut log = conn.log.expect("a MemTransport connection has a log stream");
    let mut text = String::new();
    let mut buf = [0u8; 4096];
    let found = tokio::time::timeout(WAIT, async {
        while !text.contains("client connected") {
            let n = log.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return false;
            }
            text.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        true
    })
    .await
    .unwrap_or(false);
    assert!(found, "the daemon's log reached the proxy's stderr: {text:?}");
}

// ---- RemoteClient end to end -------------------------------------------------------------

async fn client_over(transport: Arc<dyn Transport>) -> (Arc<RemoteClient>, Events) {
    let client = Arc::new(RemoteClient::new(transport, config("ws", &["fs", "search", "git"])));
    let events = Events::record(&client);
    tokio::time::timeout(WAIT, client.connect()).await.expect("connects in time").expect("connects");
    (client, events)
}

async fn unknown_command_answered(client: &RemoteClient) {
    let res = tokio::time::timeout(WAIT, client.request("no_such_command", json!({"x": 1}))).await.expect("in time");
    assert_eq!(res, Err(RequestError::Remote { message: "unknown command: no_such_command".into() }));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_client_handshakes_with_the_real_daemon() {
    let home = MemHome::new();
    let (client, events) = client_over(Arc::new(home.transport("ws"))).await;
    assert_eq!(client.state(), LinkState::Connected);
    let negotiated = client.negotiated().expect("negotiated");
    assert_eq!(negotiated.server_build, server_version(), "the daemon reports its own version");
    let stages: Vec<ClientEvent> =
        events.all().into_iter().filter(|e| matches!(e, ClientEvent::Status(_))).collect();
    assert_eq!(
        stages,
        vec![ClientEvent::Status(ConnectStatus::StartingProxy), ClientEvent::Status(ConnectStatus::Handshaking)]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_are_answered_by_id_by_the_real_daemon() {
    let home = MemHome::new();
    let (client, _events) = client_over(Arc::new(home.transport("ws"))).await;
    let handles: Vec<_> = (0..5)
        .map(|i| {
            let client = client.clone();
            tokio::spawn(async move { client.request("no_such_command", json!({"i": i})).await })
        })
        .collect();
    for h in handles {
        let res = tokio::time::timeout(WAIT, h).await.expect("in time").unwrap();
        assert_eq!(res, Err(RequestError::Remote { message: "unknown command: no_such_command".into() }));
    }
    assert!(wait_for(WAIT, || client.unacked() == 0).await, "answered requests are trimmed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_severed_link_resumes_on_the_same_daemon() {
    let home = MemHome::new();
    let faulty = FaultyTransport::new(MemDaemon::new(&home, "ws"));
    let (client, events) = client_over(Arc::new(faulty.clone())).await;
    let pid = home.daemon_pid("ws").expect("daemon running");

    faulty.sever();
    assert!(wait_for(WAIT, || events.all().contains(&ClientEvent::Reconnected)).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, WAIT).await;
    assert_eq!(home.daemon_pid("ws"), Some(pid), "the same daemon");
    unknown_command_answered(&client).await;
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_killed_daemon_is_replaced_by_a_fresh_one() {
    let home = MemHome::new();
    let faulty = FaultyTransport::new(MemDaemon::new(&home, "ws"));
    let (client, events) = client_over(Arc::new(faulty.clone())).await;
    let pid = home.daemon_pid("ws").expect("daemon running");

    faulty.kill_daemon();
    assert!(
        wait_for(WAIT, || events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })) == 1).await,
        "{:?}",
        events.all()
    );
    wait_state(&client, LinkState::Connected, WAIT).await;
    assert!(home.daemon_pid("ws").is_some_and(|p| p != pid), "a new daemon");
    unknown_command_answered(&client).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_mutation_that_panics_the_daemon_comes_back_unverified() {
    let home = MemHome::new();
    let transport = home.transport("ws").with_env("CONCH_SERVER_FAULT", "panic@new_agent_launch");
    let (client, events) = client_over(Arc::new(transport)).await;

    let res = tokio::time::timeout(WAIT, client.request("new_agent_launch", json!({"dir": "/p"})))
        .await
        .expect("in time");
    assert_eq!(res, Ok(Outcome::Unverified { cmd: "new_agent_launch".into(), args: json!({"dir": "/p"}) }));
    assert!(
        wait_for(WAIT, || events.server_log().contains("injected fault: panic@new_agent_launch")).await,
        "the panic arrived on the log stream: {:?}",
        events.server_log()
    );
    wait_state(&client, LinkState::Connected, WAIT).await;
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), 1);
    unknown_command_answered(&client).await;
}
