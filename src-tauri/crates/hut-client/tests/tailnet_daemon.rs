//! #67: the tailnet-to-SSH failover end to end on this machine: a real
//! `conch-server` daemon (started by a real `conch-server proxy`, the SSH
//! carrier minus SSH, as in transport_mem.rs), conch-server's own tailnet
//! listener in front of it (`conch_server::tailnet::serve`, bound to loopback
//! through its test seam), a faked tailscaled that names the owner, a real
//! shell holder, and the app's `Preferred` transport choosing between the
//! two on every attempt.
//!
//! The pane is read the way the app reads it (src/remote/term.rs
//! `take_output`): output below where it is was replayed and is dropped,
//! and a hole is a loss; after every reconnect it re-attaches from where
//! its screen is. So the assertion is the exact byte stream: nothing lost
//! and nothing painted twice, across tailnet → SSH → tailnet.
//!
//! tests/tailnet.rs covers the same switches against
//! `FakeHost`; HUT_SSH_IT's docker fixture has no tailscaled.

mod support;

use std::io::{Read, Write};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::tailnet::{Preferred, Target, Via};
use hut_client::{ClientEvent, Outcome, RemoteClient, Transport};
use hut_proto::heartbeat::LinkState;
use conch_server::holders::HoldersDir;
use conch_server::paths::{self, PathEnv, ServerPaths};
use conch_server::tailnet::{self as listener, localapi::LocalApi, BindAddrs};
use serde_json::json;
use support::faulty::FaultyTransport;
use support::mem::{MemDaemon, MemHome};
use support::{config, wait_for, wait_state, Events};

const WAIT: Duration = Duration::from_secs(15);

const OWNER: i64 = 1420423027850566;

/// A tailscaled LocalAPI on a Unix socket that says this host is the
/// owner's and every caller is the owner's untagged iPad (conch-server's
/// tests/tailnet.rs fakes the refusals).
fn fake_tailscaled(dir: &Path) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join("tailscaled.sock");
    let listener = UnixListener::bind(&path).unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => req.extend_from_slice(&buf[..n]),
                }
            }
            let text = String::from_utf8_lossy(&req);
            let body = if text.starts_with("GET /localapi/v0/status ") {
                json!({
                    "Self": { "UserID": OWNER, "TailscaleIPs": ["100.64.0.7"], "Tags": null },
                    "User": { OWNER.to_string(): { "ID": OWNER, "LoginName": "owner@example.com" } },
                })
            } else {
                json!({
                    "Node": { "ID": 1, "User": OWNER, "Tags": null, "ComputedName": "ipad" },
                    "UserProfile": { "ID": OWNER, "LoginName": "owner@example.com" },
                })
            }
            .to_string();
            let _ = write!(stream, "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        }
    });
    path
}

fn path_env(home: &MemHome) -> PathEnv {
    PathEnv { home: home.path().to_path_buf(), xdg_data_home: None, xdg_runtime_dir: None, uid: unsafe { libc::getuid() } }
}

/// Kills the home's shell holders (and their shells) on drop: `MemHome`
/// kills only daemons.
struct Holders(HoldersDir);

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

/// conch-server's tailnet listener in front of the home's daemon for `ws`.
fn listen(home: &MemHome, tailscaled: &Path) -> (listener::Server, Target) {
    let p = ServerPaths::resolve_on_host(&path_env(home), "ws");
    let target = listener::Target { stdin_socket: p.stdin_socket, stdout_socket: p.stdout_socket, stderr_socket: p.stderr_socket };
    let server = listener::serve(BindAddrs::loopback_for_tests(0), Some(LocalApi::Unix(tailscaled.into())), target).unwrap();
    let port = server.local_addrs()[0].port();
    (server, Target { name: "127.0.0.1".into(), port })
}

/// A shell that echoes nothing typed and answers each line `l` with
/// `got:l`.
const SHELL: &str = "stty -echo; echo ready; while read l; do echo \"got:$l\"; done";

/// What the pane has painted, as the app keeps it.
struct Painted {
    next: u64,
    bytes: Vec<u8>,
    /// How many of the client's events have been looked at.
    seen: usize,
}

impl Painted {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    /// Paint every `term.output` that arrived since the last call.
    fn take(&mut self, events: &Events) {
        let all = events.all();
        for e in &all[self.seen..] {
            let ClientEvent::ServerEvent { name, payload } = e else { continue };
            if name != "term.output" {
                continue;
            }
            let out: hut_proto::term::Output = serde_json::from_value(payload.clone()).expect("a term.output payload");
            let end = out.seq + out.bytes.len() as u64;
            if end <= self.next {
                continue;
            }
            assert!(out.seq <= self.next, "{}..{} never arrived (painted {:?})", self.next, out.seq, self.text());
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

async fn ok(client: &RemoteClient, cmd: &str, args: serde_json::Value) -> serde_json::Value {
    match tokio::time::timeout(WAIT, client.request(cmd, args.clone())).await.expect("answered in time") {
        Ok(Outcome::Done(v)) => v,
        other => panic!("{cmd} {args}: {other:?}"),
    }
}

async fn type_lines(client: &RemoteClient, lines: std::ops::Range<usize>) {
    for i in lines {
        let write = hut_proto::term::Write { pane: "p1".into(), bytes: format!("l{i}\n").into_bytes() };
        ok(client, "term.write", serde_json::to_value(write).unwrap()).await;
    }
}

/// Wait for the `n`th `Reconnected`, then re-attach from where the pane is.
async fn resumed(client: &RemoteClient, events: &Events, painted: &mut Painted, n: usize) {
    assert!(
        wait_for(WAIT, || events.count(|e| *e == ClientEvent::Reconnected) == n).await,
        "reconnect {n} never came: {:?}",
        events.all()
    );
    wait_state(client, LinkState::Connected, WAIT).await;
    painted.take(events);
    ok(client, "term.attach", json!({ "pane": "p1", "from_seq": painted.next })).await;
}

fn got(lines: std::ops::Range<usize>) -> String {
    lines.map(|i| format!("got:l{i}\r\n")).collect()
}

/// SSH starts the daemon (the listener lives in it); then the session
/// moves to the tailnet, the tailnet drops mid-stream and it resumes over
/// SSH, and the tailnet comes back and it resumes there again. The same
/// session (never `ServerRestarted`), the same daemon, every line of the
/// shell's output painted exactly once.
#[tokio::test(flavor = "multi_thread")]
async fn over_a_real_daemon_the_tailnet_drops_and_ssh_carries_on_and_back() {
    let home = MemHome::new();
    let _holders = Holders(HoldersDir::at(paths::data_dir(&path_env(&home)).join("holders")));
    let tailscaled = fake_tailscaled(&home.path().join("ts"));
    let work = std::fs::canonicalize(home.path()).unwrap().join("work");
    std::fs::create_dir_all(&work).unwrap();

    let ssh = FaultyTransport::new(MemDaemon::new(&home, "ws"));
    let tailnet: Arc<Mutex<Option<Target>>> = Arc::default();
    let preferred = {
        let tailnet = tailnet.clone();
        Arc::new(Preferred::new(Arc::new(move || tailnet.lock().unwrap().clone()), Some(Arc::new(ssh.clone()) as Arc<dyn Transport>)))
    };
    let client = Arc::new(RemoteClient::new(preferred.clone(), config("ws", &["fs", "term"])));
    let events = Events::record(&client);
    tokio::time::timeout(WAIT, client.connect()).await.expect("connects in time").expect("connects");
    assert_eq!(preferred.via(), Some(Via::Ssh), "no tailnet yet: SSH starts the daemon");
    let daemon = home.daemon_pid("ws").expect("a daemon");

    let spawn = hut_proto::term::Spawn {
        pane: "p1".into(),
        cwd: work.to_string_lossy().into_owned(),
        env: Default::default(),
        argv: vec!["/bin/sh".into(), "-c".into(), SHELL.into()],
        cols: 80,
        rows: 24,
        shell_integration: false,
        project: None,
    };
    ok(&client, "term.spawn", serde_json::to_value(spawn).unwrap()).await;
    ok(&client, "term.attach", json!({ "pane": "p1", "from_seq": 0 })).await;
    let mut painted = Painted { next: 0, bytes: Vec::new(), seen: 0 };
    painted.until(&events, "ready\r\n").await;

    // The host's tailnet listener is on: the next attempt takes it.
    let (server, target) = listen(&home, &tailscaled);
    *tailnet.lock().unwrap() = Some(target);
    ssh.sever();
    resumed(&client, &events, &mut painted, 1).await;
    assert_eq!(preferred.via(), Some(Via::Tailnet));
    type_lines(&client, 0..3).await;
    painted.until(&events, "got:l2\r\n").await;

    // The tailnet goes mid-stream (the listener and every connection it
    // relayed): the next attempt finds nothing listening and takes SSH.
    type_lines(&client, 3..6).await;
    drop(server);
    resumed(&client, &events, &mut painted, 2).await;
    assert_eq!(preferred.via(), Some(Via::Ssh));
    type_lines(&client, 6..9).await;
    painted.until(&events, "got:l8\r\n").await;

    // The tailnet is back; the SSH link drops mid-stream; the session goes
    // back to the tailnet.
    let (server, target) = listen(&home, &tailscaled);
    *tailnet.lock().unwrap() = Some(target);
    type_lines(&client, 9..12).await;
    ssh.sever();
    resumed(&client, &events, &mut painted, 3).await;
    assert_eq!(preferred.via(), Some(Via::Tailnet));
    type_lines(&client, 12..15).await;
    painted.until(&events, "got:l14\r\n").await;

    // Stragglers (replays) arrive and are dropped; the stream is exact.
    tokio::time::sleep(Duration::from_millis(300)).await;
    painted.take(&events);
    assert_eq!(painted.text(), format!("ready\r\n{}", got(0..15)));
    assert_eq!(events.count(|e| matches!(e, ClientEvent::ServerRestarted { .. })), 0, "{:?}", events.all());
    assert_eq!(home.daemon_pid("ws"), Some(daemon), "one daemon throughout");
    drop(server);
}
