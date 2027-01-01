//! This Mac end to end, on this machine: a real `conch-server link <key>`
//! (its own loopback listener, daemon and shell holders, in a temp home),
//! and `DirectTransport` as the app's only way to it. No SSH and no proxy.
//!
//! As in tailnet_daemon.rs, the pane is read the way the app reads it, so
//! the assertion is the exact byte stream across a dropped link and a
//! restarted server.

mod support;

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use conch_server::holders::HoldersDir;
use conch_server::paths::{self, PathEnv};
use hut_client::direct::{DeviceKey, DirectTransport, ServerPin};
use hut_client::{Attempt, ClientEvent, Outcome, RemoteClient, StatusSink, Transport};
use hut_proto::heartbeat::LinkState;
use hut_proto::identity::IdentityInfo;
use hut_proto::keys::{Algorithm, PublicKey};
use hut_proto::term::{List, Output};
use hut_proto::Kind;
use serde_json::{json, Value};
use support::faulty::FaultyTransport;
use support::mem::{server_bin, MemHome};
use support::{config, wait_for, wait_state, Events};

const WAIT: Duration = Duration::from_secs(15);

/// A shell that echoes nothing typed and answers each line `l` with `got:l`.
const SHELL: &str = "stty -echo; echo ready; while read l; do echo \"got:$l\"; done";

/// `conch-server link` in the foreground, killed on drop.
struct Linked {
    child: Child,
    info: IdentityInfo,
}

impl Linked {
    fn start(home: &MemHome, key: &DeviceKey, port: u16) -> Linked {
        let public = PublicKey::new(Algorithm::Ed25519, key.public_key().to_vec()).unwrap();
        let mut child = Command::new(server_bin())
            .args(["link", &public.to_string(), "--foreground", "--port", &port.to_string()])
            .env("HOME", home.path())
            .env("CLAUDE_CONFIG_DIR", home.path().join(".claude"))
            .env_remove("XDG_DATA_HOME")
            .env_remove("XDG_RUNTIME_DIR")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("conch-server link");
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let info = IdentityInfo::from_json(line.trim()).unwrap_or_else(|e| panic!("{line:?}: {e:?}"));
        Linked { child, info }
    }

    fn transport(&self) -> DirectTransport {
        let addresses = self.info.addresses.iter().map(|a| a.parse().unwrap()).collect();
        let pin = ServerPin::from_cert_der(self.info.cert_der().unwrap().unwrap());
        DirectTransport::new(addresses, self.info.port, pin)
    }
}

impl Drop for Linked {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Holders(HoldersDir);

impl Holders {
    fn of(home: &MemHome) -> Holders {
        let env = PathEnv { home: home.path().to_path_buf(), xdg_data_home: None, xdg_runtime_dir: None, uid: unsafe { libc::getuid() } };
        Holders(HoldersDir::at(paths::data_dir(&env).join("holders")))
    }
}

impl Drop for Holders {
    fn drop(&mut self) {
        for rec in self.0.list().unwrap_or_default() {
            unsafe {
                libc::kill(-(rec.shell_pid as i32), libc::SIGKILL);
                libc::kill(rec.pid as i32, libc::SIGKILL);
            }
        }
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// The listener comes up within a second of the daemon.
async fn listening(link: &DirectTransport) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while let Err(e) = link.connect().await {
        assert!(tokio::time::Instant::now() < deadline, "the listener never came up: {e}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn ok(client: &RemoteClient, cmd: &str, args: Value) -> Value {
    match tokio::time::timeout(WAIT, client.request(cmd, args.clone())).await.expect("answered in time") {
        Ok(Outcome::Done(v)) => v,
        other => panic!("{cmd} {args}: {other:?}"),
    }
}

async fn type_line(client: &RemoteClient, line: &str) {
    let write = hut_proto::term::Write { pane: "hut_a".into(), bytes: format!("{line}\n").into_bytes() };
    ok(client, "term.write", serde_json::to_value(write).unwrap()).await;
}

#[derive(Default)]
struct Painted {
    next: u64,
    bytes: Vec<u8>,
    seen: usize,
}

impl Painted {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    fn take(&mut self, events: &Events) {
        let all = events.all();
        for e in &all[self.seen..] {
            let ClientEvent::ServerEvent { name, payload } = e else { continue };
            if name != "term.output" {
                continue;
            }
            let out: Output = serde_json::from_value(payload.clone()).unwrap();
            let end = out.seq + out.bytes.len() as u64;
            if end <= self.next {
                continue;
            }
            assert!(out.seq <= self.next, "{}..{} never arrived", self.next, out.seq);
            self.bytes.extend_from_slice(&out.bytes[(self.next - out.seq) as usize..]);
            self.next = end;
        }
        self.seen = all.len();
    }

    async fn until(&mut self, events: &Events, needle: &str) {
        let shown = wait_for(WAIT, || {
            self.take(events);
            self.text().contains(needle)
        })
        .await;
        assert!(shown, "no {needle:?} within {WAIT:?}; painted {:?}", self.text());
    }
}

async fn list(client: &RemoteClient) -> Vec<(String, Option<String>)> {
    let l: List = serde_json::from_value(ok(client, "term.list", json!({})).await).unwrap();
    l.panes.into_iter().map(|p| (p.holder.pane, p.project)).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn this_mac_is_linked_and_its_shell_outlives_the_link_and_the_server() {
    let home = MemHome::new();
    let _holders = Holders::of(&home);
    let key = DeviceKey::from_seed([7; 32]);
    let port = free_port();
    let server = Linked::start(&home, &key, port);
    assert!(server.info.addresses.iter().all(|a| a.parse::<std::net::IpAddr>().unwrap().is_loopback()));
    let direct = server.transport().with_device_key(&key);
    listening(&direct).await;

    let link = FaultyTransport::new(direct);
    let client = Arc::new(RemoteClient::new(Arc::new(link.clone()), config("this-mac", &["fs", "term"])));
    let events = Events::record(&client);
    tokio::time::timeout(WAIT, client.connect()).await.expect("connects in time").expect("connects");

    let spawn = json!({
        "pane": "hut_a", "cwd": home.path(), "argv": ["/bin/sh", "-c", SHELL], "project": "conch",
    });
    ok(&client, "term.spawn", spawn).await;
    assert_eq!(list(&client).await, [("hut_a".to_string(), Some("conch".to_string()))]);
    ok(&client, "term.attach", json!({ "pane": "hut_a", "from_seq": 0 })).await;
    let mut painted = Painted::default();
    painted.until(&events, "ready\r\n").await;
    type_line(&client, "one").await;
    painted.until(&events, "got:one\r\n").await;

    // The link drops with output on its way: the same session resumes.
    type_line(&client, "two").await;
    link.sever();
    assert!(wait_for(WAIT, || events.count(|e| *e == ClientEvent::Reconnected) == 1).await, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, WAIT).await;
    painted.until(&events, "got:two\r\n").await;
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), 0);

    // The server is stopped and started again: the shell is its holder's.
    drop(server);
    let server = Linked::start(&home, &key, port);
    listening(&server.transport().with_device_key(&key)).await;
    client.retry();
    let back = wait_for(WAIT, || events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })) == 1).await;
    assert!(back, "{:?}", events.all());
    wait_state(&client, LinkState::Connected, WAIT).await;
    painted.take(&events);
    ok(&client, "term.attach", json!({ "pane": "hut_a", "from_seq": painted.next })).await;
    type_line(&client, "three").await;
    painted.until(&events, "got:three\r\n").await;
    assert_eq!(painted.text(), "ready\r\ngot:one\r\ngot:two\r\ngot:three\r\n");
    assert_eq!(list(&client).await, [("hut_a".to_string(), Some("conch".to_string()))]);

    ok(&client, "term.kill", json!({ "pane": "hut_a" })).await;
    let mut left = 1;
    for _ in 0..100 {
        left = list(&client).await.len();
        if left == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(left, 0, "a killed pane leaves the list");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_was_not_linked_is_refused_and_a_replace_never_dials() {
    let home = MemHome::new();
    let key = DeviceKey::from_seed([7; 32]);
    let server = Linked::start(&home, &key, free_port());
    let direct = server.transport().with_device_key(&key);
    listening(&direct).await;

    let stranger = server.transport().with_device_key(&DeviceKey::from_seed([8; 32]));
    let attempt = Attempt { reconnect: false, replace: false, generation: 1, client: 1 };
    let Err(e) = stranger.connect_attempt(attempt, StatusSink::discard()).await else { panic!("a stranger was let in") };
    assert_eq!(e.kind, Kind::Fixable);
    assert!(e.detail.contains("isn't allowed"), "{}", e.detail);

    let replace = Attempt { replace: true, ..attempt };
    let Err(e) = direct.connect_attempt(replace, StatusSink::discard()).await else { panic!("a replace connected") };
    assert!(e.detail.contains("restart it on the host"), "{}", e.detail);
}
