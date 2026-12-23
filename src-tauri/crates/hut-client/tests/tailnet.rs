//! #66: reaching a host's daemon over its tailnet listener (#65) instead of
//! an SSH proxy, and falling back to SSH.
//!
//! The tailnet side is a stub TCP listener on loopback that does what
//! conch-server's listener does once WhoIs has admitted a caller: read the
//! v4 opener (parsed with conch-server's own `opener::parse`, so the bytes
//! are the proxy's), then relay the connection into the daemon as one more
//! attach of that client (fresh, or resuming its session). The daemon is
//! `FakeHost`, whose replay buffer outlives links, so a link that moves
//! from the tailnet to SSH and back shows exactly what the resume replayed:
//! every request applied once, every event delivered once, in order.
//!
//! The SSH side is the same `FakeHost` behind a counting wrapper, so a test
//! can tell which carrier each attempt took.

mod support;

use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::tailnet::{self, Preferred, Target, Via};
use hut_client::transport::BoxFuture;
use hut_client::{Attempt, ClientEvent, Connection, StatusSink, Transport};
use hut_proto::RemoteError;
use serde_json::json;
use support::fake::FakeHost;
use support::{connected, spawn_request, wait_for};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

const WAIT: Duration = Duration::from_secs(15);

// ---- the stub listener -------------------------------------------------------

/// A loopback stand-in for conch-server's tailnet listener in front of
/// `FakeHost`. `down` closes the port (and every relayed connection), as a
/// daemon whose listener went away; `up` opens it again on the same port.
#[derive(Clone)]
struct Stub {
    fake: FakeHost,
    addr: SocketAddr,
    /// Each admitted connection's opener, in order.
    openers: Arc<Mutex<Vec<conch_server::opener::Attempt>>>,
    /// Accept, then close without a byte: what a WhoIs refusal looks like.
    refusing: Arc<std::sync::atomic::AtomicBool>,
    tasks: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl Stub {
    async fn start(fake: FakeHost) -> Stub {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stub = Stub {
            fake,
            addr: listener.local_addr().unwrap(),
            openers: Arc::default(),
            refusing: Arc::default(),
            tasks: Arc::default(),
        };
        stub.serve(listener);
        stub
    }

    fn target(&self) -> Target {
        Target { name: "127.0.0.1".into(), port: self.addr.port() }
    }

    fn serve(&self, listener: TcpListener) {
        let stub = self.clone();
        let accept = tokio::spawn(async move {
            loop {
                let Ok((mut tcp, _)) = listener.accept().await else { return };
                if stub.refusing.load(Ordering::SeqCst) {
                    drop(tcp);
                    continue;
                }
                let relay = {
                    let stub = stub.clone();
                    tokio::spawn(async move {
                        let mut head = [0u8; conch_server::opener::LEN];
                        if tcp.read_exact(&mut head).await.is_err() {
                            return;
                        }
                        let (_, attempt) = conch_server::opener::parse(&head).expect("the proxy's v4 opener");
                        stub.openers.lock().unwrap().push(attempt);
                        let wanted = Attempt {
                            reconnect: !attempt.fresh,
                            replace: false,
                            generation: attempt.generation,
                            client: attempt.client,
                        };
                        let Ok(mut conn) = stub.fake.connect_attempt(wanted, StatusSink::discard()).await else { return };
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut conn.stream).await;
                    })
                };
                stub.tasks.lock().unwrap().push(relay);
            }
        });
        self.tasks.lock().unwrap().push(accept);
    }

    /// Nothing listens on the port any more, and every relayed connection
    /// is cut.
    fn down(&self) {
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
    }

    async fn up(&self) {
        let listener = TcpListener::bind(self.addr).await.expect("the same port again");
        self.serve(listener);
    }

    fn admitted(&self) -> Vec<conch_server::opener::Attempt> {
        self.openers.lock().unwrap().clone()
    }
}

/// `FakeHost` as the SSH transport, counting the attempts that reach it.
#[derive(Clone)]
struct Ssh {
    fake: FakeHost,
    attempts: Arc<Mutex<Vec<Attempt>>>,
}

impl Ssh {
    fn new(fake: &FakeHost) -> Self {
        Ssh { fake: fake.clone(), attempts: Arc::default() }
    }

    fn attempts(&self) -> Vec<Attempt> {
        self.attempts.lock().unwrap().clone()
    }
}

impl Transport for Ssh {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.attempts.lock().unwrap().push(attempt);
        self.fake.connect_attempt(attempt, status)
    }
}

fn preferred(target: Option<Target>, ssh: &Ssh) -> Preferred {
    Preferred::new(Arc::new(move || target.clone()), Some(Arc::new(ssh.clone()) as Arc<dyn Transport>))
}

/// A port nothing listens on.
async fn closed_port() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    l.local_addr().unwrap().port()
}

fn server_events(events: &support::Events) -> Vec<String> {
    events
        .all()
        .into_iter()
        .filter_map(|e| match e {
            ClientEvent::ServerEvent { name, .. } => Some(name),
            _ => None,
        })
        .collect()
}

// ---- the opener ----------------------------------------------------------------

#[test]
fn the_opener_is_the_one_a_proxy_writes() {
    for (attempt, fresh) in [
        (Attempt { reconnect: false, replace: false, generation: 3, client: 0xfeed }, true),
        (Attempt { reconnect: true, replace: false, generation: u64::MAX - 1, client: 1 }, false),
    ] {
        let bytes = tailnet::opener(attempt);
        assert_eq!(bytes.len(), conch_server::opener::LEN);
        let (_, parsed) = conch_server::opener::parse(&bytes).expect("conch-server reads it");
        assert_eq!(parsed, conch_server::opener::Attempt { generation: attempt.generation, client: attempt.client, fresh });
    }
    let (a, b) = (tailnet::opener(Attempt { reconnect: false, replace: false, generation: 1, client: 1 }), tailnet::opener(Attempt { reconnect: false, replace: false, generation: 1, client: 1 }));
    assert_ne!(a[4..20], b[4..20], "each connection has its own token");
}

// ---- which carrier ---------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn the_tailnet_is_preferred_when_it_is_reachable() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    let ssh = Ssh::new(&fake);
    let transport = Arc::new(preferred(Some(stub.target()), &ssh));
    let (client, _events) = connected(transport.clone(), "ws").await;

    assert_eq!(stub.admitted().len(), 1, "one tailnet connection");
    assert!(stub.admitted()[0].fresh, "a first connect is a fresh session");
    assert!(ssh.attempts().is_empty(), "SSH never ran: {:?}", ssh.attempts());
    assert_eq!(transport.via(), Some(Via::Tailnet));
    let res = tokio::time::timeout(WAIT, client.request("hello", json!({}))).await.expect("in time");
    assert!(res.is_ok(), "{res:?}");
    stub.down();
}

#[tokio::test(flavor = "multi_thread")]
async fn ssh_is_used_when_nothing_listens_on_the_tailnet() {
    let fake = FakeHost::new();
    let ssh = Ssh::new(&fake);
    let target = Target { name: "127.0.0.1".into(), port: closed_port().await };
    let transport = Arc::new(preferred(Some(target), &ssh));
    let (client, _events) = connected(transport.clone(), "ws").await;
    assert_eq!(ssh.attempts().len(), 1);
    assert_eq!(transport.via(), Some(Via::Ssh));
    assert!(tokio::time::timeout(WAIT, client.request("hello", json!({}))).await.unwrap().is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn off_by_default_every_attempt_is_ssh() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    let ssh = Ssh::new(&fake);
    let transport = Arc::new(preferred(None, &ssh));
    let (_client, _events) = connected(transport.clone(), "ws").await;
    assert!(stub.admitted().is_empty(), "no tailnet name, no tailnet connection");
    assert_eq!(ssh.attempts().len(), 1);
    assert_eq!(transport.via(), Some(Via::Ssh));
    stub.down();
}

/// With no SSH to fall back on (an iPad without a key on the host), the
/// error says plainly what the tailnet answered.
#[tokio::test(flavor = "multi_thread")]
async fn with_no_ssh_the_error_says_nothing_is_listening() {
    let target = Target { name: "127.0.0.1".into(), port: closed_port().await };
    let transport = Preferred::new(Arc::new(move || Some(target.clone())), None);
    let attempt = Attempt { reconnect: false, replace: false, generation: 1, client: 7 };
    let err = transport.connect_attempt(attempt, StatusSink::discard()).await.err().expect("no carrier");
    assert!(err.detail.contains("nothing is listening"), "{}", err.detail);
    assert!(err.detail.contains("started over SSH"), "{}", err.detail);
}

/// Restart server replaces the daemon, which only a proxy over SSH can do:
/// the tailnet listener lives inside the daemon.
#[tokio::test(flavor = "multi_thread")]
async fn a_replace_goes_over_ssh() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    let ssh = Ssh::new(&fake);
    let transport = preferred(Some(stub.target()), &ssh);
    let attempt = Attempt { reconnect: false, replace: true, generation: 1, client: 7 };
    let _conn = transport.connect_attempt(attempt, StatusSink::discard()).await.expect("over SSH");
    assert_eq!(ssh.attempts(), vec![attempt]);
    assert!(stub.admitted().is_empty());
    stub.down();
}

/// A listener that accepts and closes without a byte (WhoIs refused us)
/// would win every attempt over SSH; after one such link the next attempts
/// go over SSH for a while.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_tailnet_link_sends_the_next_attempts_over_ssh() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    stub.refusing.store(true, Ordering::SeqCst);
    let ssh = Ssh::new(&fake);
    let transport = preferred(Some(stub.target()), &ssh);
    let attempt = Attempt { reconnect: false, replace: false, generation: 1, client: 7 };
    let mut conn = transport.connect_attempt(attempt, StatusSink::discard()).await.expect("the TCP connect works");
    assert_eq!(transport.via(), Some(Via::Tailnet));
    let mut buf = [0u8; 16];
    assert_eq!(tokio::time::timeout(WAIT, conn.stream.read(&mut buf)).await.unwrap().unwrap_or(0), 0, "closed at once");
    drop(conn);
    let next = Attempt { generation: 2, ..attempt };
    let _conn = transport.connect_attempt(next, StatusSink::discard()).await.expect("over SSH");
    assert_eq!(ssh.attempts(), vec![next]);
    assert_eq!(transport.via(), Some(Via::Ssh));
    stub.down();
}

// ---- switching mid-session ---------------------------------------------------------

/// The tailnet link drops and nothing listens any more: the client's
/// reconnect goes over SSH, resumes the same session (same client id, not
/// fresh) and the replay buffer delivers what was in flight once. Then the
/// SSH link drops with the tailnet back, and the next resume is over the
/// tailnet again.
#[tokio::test(flavor = "multi_thread")]
async fn a_mid_session_switch_resumes_from_the_replay_buffer() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    let ssh = Ssh::new(&fake);
    let transport = Arc::new(preferred(Some(stub.target()), &ssh));
    let (client, events) = connected(transport.clone(), "ws").await;
    let client_id = stub.admitted()[0].client;
    assert_ne!(client_id, 0);

    // In flight when the tailnet goes: a request the daemon has applied
    // and answers only once the link is gone, and an event pushed while
    // nothing is attached.
    fake.push_event("e1", json!({}));
    assert!(wait_for(WAIT, || server_events(&events) == ["e1"]).await, "{:?}", server_events(&events));
    let held = spawn_request(&client, "slow", json!({"ms": 500}));
    assert!(wait_for(WAIT, || fake.applied().iter().any(|a| a.cmd == "slow")).await);

    stub.down();
    fake.push_event("e2", json!({}));
    assert!(wait_for(WAIT, || events.count(|e| *e == ClientEvent::Reconnected) == 1).await, "{:?}", events.all());
    let over_ssh = ssh.attempts();
    assert_eq!(over_ssh.len(), 1, "{over_ssh:?}");
    assert!(over_ssh[0].reconnect, "a resume, not a fresh session");
    assert_eq!(over_ssh[0].client, client_id, "the same client");
    assert_eq!(transport.via(), Some(Via::Ssh));

    let answered = tokio::time::timeout(WAIT, held).await.expect("in time").unwrap();
    assert!(answered.is_ok(), "{answered:?}");
    fake.push_event("e3", json!({}));
    let second = tokio::time::timeout(WAIT, client.request("after", json!({}))).await.unwrap();
    assert!(second.is_ok(), "{second:?}");
    assert!(wait_for(WAIT, || server_events(&events) == ["e1", "e2", "e3"]).await, "{:?}", server_events(&events));

    // And back: the tailnet is listening again when the SSH link drops.
    stub.up().await;
    let held2 = spawn_request(&client, "slow", json!({"ms": 500, "n": 2}));
    assert!(wait_for(WAIT, || fake.applied().iter().filter(|a| a.cmd == "slow").count() == 2).await);
    fake.sever_link();
    fake.push_event("e4", json!({}));
    assert!(wait_for(WAIT, || events.count(|e| *e == ClientEvent::Reconnected) == 2).await, "{:?}", events.all());
    let back = stub.admitted();
    assert_eq!(back.len(), 2, "{back:?}");
    assert!(!back[1].fresh, "a resume over the tailnet");
    assert_eq!(back[1].client, client_id);
    assert_eq!(ssh.attempts().len(), 1, "SSH wasn't needed this time");
    assert_eq!(transport.via(), Some(Via::Tailnet));
    assert!(tokio::time::timeout(WAIT, held2).await.unwrap().unwrap().is_ok());
    assert!(wait_for(WAIT, || server_events(&events) == ["e1", "e2", "e3", "e4"]).await, "{:?}", server_events(&events));

    // Nothing lost, nothing applied twice, never a fresh daemon.
    let applied: Vec<(u32, u32)> = fake.applied().iter().map(|a| (a.generation, a.id)).collect();
    let unique: std::collections::HashSet<_> = applied.iter().collect();
    assert_eq!(applied.len(), unique.len(), "each request applied once: {:?}", fake.applied());
    assert_eq!(fake.applied().iter().filter(|a| a.cmd == "slow").count(), 2);
    assert_eq!(fake.applied().iter().filter(|a| a.cmd == "after").count(), 1);
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), 0);
    stub.down();
}

/// `probe` (the dialog's and doctor's check): reachable and admitted when
/// the listener answers the `Hello`, and plain words when nothing listens.
#[tokio::test(flavor = "multi_thread")]
async fn the_probe_says_whether_anything_listens_and_answers() {
    let fake = FakeHost::new();
    let stub = Stub::start(fake.clone()).await;
    let ok = tailnet::probe(&stub.target(), Duration::from_secs(3)).await;
    assert!(ok.reachable.is_ok(), "{ok:?}");
    assert!(matches!(&ok.admitted, Some(Ok(_))), "{ok:?}");

    stub.refusing.store(true, Ordering::SeqCst);
    let refused = tailnet::probe(&stub.target(), Duration::from_secs(3)).await;
    assert!(refused.reachable.is_ok());
    assert!(matches!(&refused.admitted, Some(Err(why)) if why.contains("closed")), "{refused:?}");
    stub.down();

    let none = tailnet::probe(&Target { name: "127.0.0.1".into(), port: closed_port().await }, Duration::from_secs(3)).await;
    assert!(matches!(&none.reachable, Err(why) if why.contains("nothing is listening")), "{none:?}");
    assert!(none.admitted.is_none());
}
