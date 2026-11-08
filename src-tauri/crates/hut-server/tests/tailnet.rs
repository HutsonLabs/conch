//! #65: the opt-in tailnet listener (docs/hut-server-next.html §8). It is off
//! by default, binds only the host's tailnet addresses, and admits a TCP
//! connection only once the host's tailscaled says (WhoIs) that it comes
//! from the login that owns this host: never a tagged node, another login,
//! a caller the lookup can't place, or anyone at all with tailscaled
//! missing. An admitted connection starts with the same opener a proxy
//! writes and then carries the same hut-proto frames into the same daemon,
//! where it is one more client (#53).
//!
//! tailscaled is faked: a Unix socket answering `/localapi/v0/status` and
//! `/localapi/v0/whois` as the real one does (the shapes are the real
//! responses, trimmed). Tests can't bind 100.x, so the listener under test
//! binds loopback through `BindAddrs::loopback_for_tests`, the one seam that
//! allows a non-tailnet address; the production list (`BindAddrs::tailnet`)
//! is checked separately to hold tailnet addresses only.

mod support;

use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use hut_proto::envelope::Payload;
use hut_proto::Envelope;
use hut_server::tailnet::{self, localapi::LocalApi, BindAddrs, Settings, Target};
use serde_json::{json, Value};

use support::*;

/// The owner's Tailscale user id and login, as the fake reports them.
const OWNER: i64 = 1420423027850566;
const OWNER_LOGIN: &str = "owner@example.com";

/// What the fake tailscaled answers a WhoIs with.
#[derive(Clone)]
enum Whois {
    /// A node of this user id and login, with these tags.
    Node { user: i64, login: &'static str, tags: Vec<&'static str> },
    /// An HTTP error status and body (tailscaled's 404 "no match for IP:port").
    Fail(u16, &'static str),
}

/// A fake tailscaled LocalAPI on a Unix socket. Records each request's
/// request line and Host header.
struct FakeTailscaled {
    path: PathBuf,
    requests: Arc<Mutex<Vec<String>>>,
}

impl FakeTailscaled {
    fn start(dir: &Path, self_ips: &[&str], self_tags: Option<Vec<&str>>, whois: Whois) -> Self {
        let path = dir.join("tailscaled.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let status = json!({
            "BackendState": "Running",
            "Self": { "UserID": OWNER, "TailscaleIPs": self_ips, "Tags": self_tags, "HostName": "host" },
            "User": { OWNER.to_string(): { "ID": OWNER, "LoginName": OWNER_LOGIN, "DisplayName": "Owner" } },
        });
        let seen = requests.clone();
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
                let text = String::from_utf8_lossy(&req).into_owned();
                let line = text.lines().next().unwrap_or("").to_string();
                let host = text.lines().find_map(|l| l.strip_prefix("Host: ")).unwrap_or("").to_string();
                seen.lock().unwrap().push(format!("{line} | {host}"));
                let path = line.split(' ').nth(1).unwrap_or("");
                let (code, body) = if path == "/localapi/v0/status" {
                    (200, status.to_string())
                } else if path.starts_with("/localapi/v0/whois?addr=") {
                    match &whois {
                        Whois::Node { user, login, tags } => (
                            200,
                            json!({
                                "Node": { "ID": 8674759494985676i64, "User": user, "Tags": if tags.is_empty() { Value::Null } else { json!(tags) }, "ComputedName": "ipad" },
                                "UserProfile": { "ID": user, "LoginName": login, "DisplayName": "x" },
                                "CapMap": null,
                            })
                            .to_string(),
                        ),
                        Whois::Fail(code, body) => (*code, body.to_string()),
                    }
                } else {
                    (404, "not found".into())
                };
                let _ = write!(stream, "HTTP/1.0 {code} X\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            }
        });
        Self { path, requests }
    }

    fn api(&self) -> LocalApi {
        LocalApi::Unix(self.path.clone())
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

/// The server log of this test process: the listener under test runs here,
/// and logs every refusal with its reason.
fn process_log() -> &'static Path {
    static LOG: OnceLock<PathBuf> = OnceLock::new();
    LOG.get_or_init(|| {
        let dir = tempfile::Builder::new().prefix("tnl").tempdir_in("/tmp").unwrap().keep();
        let path = dir.join("listener.log");
        hut_server::log::ServerLog::init(&path).unwrap();
        path
    })
}

fn log_text() -> String {
    std::fs::read_to_string(process_log()).unwrap_or_default()
}

/// The daemon's three sockets, as the listener relays to them.
fn target(p: &RunPaths) -> Target {
    Target {
        stdin_socket: p.stdin_socket.clone(),
        stdout_socket: p.stdout_socket.clone(),
        stderr_socket: p.stderr_socket.clone(),
    }
}

/// A daemon started with `run`, its sockets up.
fn daemon(home: &Home) -> (RunPaths, std::process::Child) {
    let p = home.run_paths("s");
    let child = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    (p, child)
}

/// A tailnet client: a TCP connection that writes client `client`'s opener
/// (a fresh connect at `generation`) and then frames.
fn tailnet_client(addr: SocketAddr, client: u64, generation: u64) -> Link {
    let mut tcp = TcpStream::connect(addr).unwrap();
    let attempt = hut_server::opener::Attempt { generation, client, fresh: true };
    // The token is the listener's to choose; a client may send zeros.
    tcp.write_all(&hut_server::opener::encode(&[0; hut_server::opener::TOKEN_LEN], attempt)).unwrap();
    let reader = tcp.try_clone().unwrap();
    Link::new(tcp, reader, std::io::empty())
}

/// Whether the listener closed `link` without a frame.
fn refused(link: &mut Link) -> bool {
    let mut s = Session::new();
    link.send_lossy(&s.stamp(our_hello()));
    link.frames_eof(WAIT) && link.recv(Duration::ZERO).is_none()
}

/// Wait for the process log to contain `needle`.
fn logged(needle: &str) -> bool {
    wait_until(WAIT, || log_text().contains(needle))
}

#[test]
fn the_owner_is_admitted_and_shares_the_daemon_with_a_proxy_client() {
    process_log();
    let home = Home::new();
    let (p, mut child) = daemon(&home);
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] });
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), Some(fake.api()), target(&p)).unwrap();
    let addr = server.local_addrs()[0];

    // A proxy-style client (the Mac over SSH) and a tailnet one (the iPad).
    let (mut mac, mut ms) = (connect_as(&p, 0xaa, 1), Session::new());
    handshake(&mut mac, &mut ms);
    let (mut ipad, mut is) = (tailnet_client(addr, 0xbb, 1), Session::new());
    let hello = handshake(&mut ipad, &mut is);
    assert_eq!(hello.proto, hut_proto::hello::PROTO_VERSION, "the same Hello as over SSH");
    ping_ok(&mut ipad, &mut is);

    // An event either one causes reaches both.
    let root = std::fs::canonicalize(home.scratch("tree")).unwrap();
    call(&mut ipad, &mut is, "fs_watch", json!({ "path": root })).expect("fs_watch over the tailnet");
    std::thread::sleep(Duration::from_millis(300));
    std::fs::write(root.join("touched"), "x").unwrap();
    for (who, link) in [("the proxy client", &mut mac), ("the tailnet client", &mut ipad)] {
        let deadline = Instant::now() + WAIT;
        let mut saw = false;
        while !saw && Instant::now() < deadline {
            if let Some(Envelope { payload: Some(Payload::Event(e)), .. }) = link.recv(Duration::from_millis(50)) {
                saw = e.name == "fs://changed";
            }
        }
        assert!(saw, "{who} gets the event");
    }
    ping_ok(&mut mac, &mut ms);

    // tailscaled was asked who the caller is, at its address, with the
    // Host the tailscale CLI sends.
    let reqs = fake.requests();
    assert!(reqs.iter().any(|r| r.starts_with("GET /localapi/v0/whois?addr=127.0.0.1%3A") && r.ends_with("| local-tailscaled.sock")), "{reqs:?}");
    assert!(logged(&format!("tailnet: admitted {OWNER_LOGIN}")), "the log names whom it admitted: {}", log_text());

    // Newest wins per client id over the tailnet too: the iPad's next
    // connection closes its first.
    let mut ipad2 = tailnet_client(addr, 0xbb, 2);
    handshake(&mut ipad2, &mut Session::new());
    assert!(ipad.frames_eof(WAIT), "the iPad's older connection was closed");
    ping_ok(&mut mac, &mut ms);

    drop(server);
    let _ = child.kill();
    let _ = child.wait();
}

/// Start a listener in front of a daemon with `fake`, connect, and return
/// whether it was refused.
fn refusal_case(fake: impl FnOnce(&Path) -> Option<LocalApi>, reason: &str) {
    process_log();
    let home = Home::new();
    let (p, mut child) = daemon(&home);
    let api = fake(&home.scratch("ts"));
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), api, target(&p)).unwrap();
    let mut link = tailnet_client(server.local_addrs()[0], 0xcc, 1);
    assert!(refused(&mut link), "the connection was refused");
    assert!(logged(reason), "the log says why ({reason:?}): {}", log_text());
    // Nothing reached the daemon: its log never saw client cc.
    let daemon_log = std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(!daemon_log.contains("client cc"), "{daemon_log}");
    drop(server);
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn another_login_is_refused() {
    refusal_case(
        |dir| Some(FakeTailscaled::start(dir, &["100.64.0.7"], None, Whois::Node { user: 42, login: "someone@else.com", tags: vec![] }).api()),
        "is someone@else.com, not this host's owner",
    );
}

#[test]
fn a_tagged_node_is_refused_even_as_the_owner() {
    refusal_case(
        |dir| Some(FakeTailscaled::start(dir, &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec!["tag:server"] }).api()),
        "is a tagged node (tag:server)",
    );
}

#[test]
fn a_failed_lookup_is_refused() {
    refusal_case(
        |dir| Some(FakeTailscaled::start(dir, &["100.64.0.7"], None, Whois::Fail(404, "no match for IP:port")).api()),
        "WhoIs failed: tailscaled answered 404: no match for IP:port",
    );
}

#[test]
fn everyone_is_refused_when_this_host_is_tagged() {
    refusal_case(
        |dir| {
            Some(
                FakeTailscaled::start(dir, &["100.64.0.7"], Some(vec!["tag:server"]), Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] })
                    .api(),
            )
        },
        "this host is a tagged node, which no login owns",
    );
}

#[test]
fn no_tailscaled_refuses_everyone() {
    // A socket path nobody listens on, and no LocalAPI found at all.
    refusal_case(|dir| Some(LocalApi::Unix(dir.join("nobody.sock"))), "nobody.sock: tailscaled is not reachable");
    refusal_case(|_| None, "no tailscaled was found on this host");
}

#[test]
fn a_client_that_sends_no_opener_is_dropped() {
    process_log();
    let home = Home::new();
    let (p, mut child) = daemon(&home);
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] });
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), Some(fake.api()), target(&p)).unwrap();
    let mut tcp = TcpStream::connect(server.local_addrs()[0]).unwrap();
    tcp.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n\r\n\r\n\r\n").unwrap();
    tcp.set_read_timeout(Some(WAIT)).unwrap();
    let mut buf = [0u8; 16];
    assert!(matches!(tcp.read(&mut buf), Ok(0) | Err(_)), "closed without an answer");
    assert!(logged("did not start with an opener"), "{}", log_text());
    drop(server);
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn the_production_bind_list_is_tailnet_addresses_only() {
    let ips: Vec<IpAddr> = ["100.105.216.41", "fd7a:115c:a1e0::a435:d82a", "127.0.0.1", "0.0.0.0", "::", "192.168.1.4", "100.63.255.255", "fd7a:115c:a1e1::1"]
        .iter()
        .map(|s| s.parse().unwrap())
        .collect();
    let (addrs, refused) = BindAddrs::tailnet(&ips, 7488);
    let bound: Vec<String> = addrs.addrs().iter().map(|a| a.to_string()).collect();
    assert_eq!(bound, ["100.105.216.41:7488", "[fd7a:115c:a1e0::a435:d82a]:7488"]);
    assert_eq!(refused.len(), 6, "{refused:?}");
    for a in addrs.addrs() {
        assert!(!a.ip().is_unspecified() && tailnet::is_tailnet(a.ip()), "{a}");
    }
}

#[test]
fn the_listener_never_binds_a_wildcard_even_for_tests() {
    // The loopback seam gives loopback, nothing else; and serve refuses an
    // unspecified address however it is asked for.
    for a in BindAddrs::loopback_for_tests(0).addrs() {
        assert!(a.ip().is_loopback(), "{a}");
    }
    let (wild, _) = BindAddrs::tailnet(&["0.0.0.0".parse().unwrap(), "::".parse().unwrap()], 7488);
    assert!(wild.addrs().is_empty());
    assert!(tailnet::serve(wild, None, Target::default()).is_err(), "nothing to bind is an error, not a wildcard");
}

#[test]
fn the_listener_is_off_by_default() {
    let home = Home::new();
    let data = home.data_dir();
    assert_eq!(Settings::load(&data), Settings { on: false, port: tailnet::DEFAULT_PORT });

    // The CLI says so, writes the setting, and reads it back.
    let status = |home: &Home| -> Value {
        let out = home.command().args(["tailnet", "status", "--json"]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice(&out.stdout).unwrap()
    };
    let mut home = home;
    home.set_env("HUT_SERVER_TAILSCALED", home.scratch("ts").join("nobody.sock"));
    let s = status(&home);
    assert_eq!(s["tailnet"], "off", "{s}");
    assert_eq!(s["port"], tailnet::DEFAULT_PORT, "{s}");
    let on = home.command().args(["tailnet", "on", "--port", "7600"]).output().unwrap();
    assert!(on.status.success(), "{}", String::from_utf8_lossy(&on.stderr));
    assert_eq!(Settings::load(&data), Settings { on: true, port: 7600 });
    let s = status(&home);
    assert_eq!((s["tailnet"].as_str(), s["port"].as_u64()), (Some("on"), Some(7600)), "{s}");
    assert!(s["tailscaled"].as_str().is_some_and(|e| e.contains("not reachable")), "{s}");
    let off = home.command().args(["tailnet", "off"]).output().unwrap();
    assert!(off.status.success());
    assert_eq!(Settings::load(&data), Settings { on: false, port: 7600 });
}

#[test]
fn a_daemon_with_the_setting_off_opens_no_listener() {
    let mut home = Home::new();
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["100.64.0.7"], None, Whois::Fail(500, "x"));
    home.set_env("HUT_SERVER_TAILSCALED", &fake.path);
    let (p, mut child) = daemon(&home);
    std::thread::sleep(Duration::from_millis(600));
    let log = std::fs::read_to_string(&p.log_file).unwrap();
    assert!(!log.contains("tailnet"), "{log}");
    assert!(fake.requests().is_empty(), "the daemon asked tailscaled anything: {:?}", fake.requests());
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn a_daemon_with_the_setting_on_binds_only_what_is_a_tailnet_address() {
    // tailscaled (faked) lists a loopback address among this host's: the
    // daemon refuses to bind it, and tries the tailnet one only (which a
    // test machine doesn't have, so that bind fails and is logged).
    let mut home = Home::new();
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["127.0.0.1", "100.64.0.7"], None, Whois::Fail(500, "x"));
    home.set_env("HUT_SERVER_TAILSCALED", &fake.path);
    Settings { on: true, port: 7601 }.save(&home.data_dir()).unwrap();
    let (p, mut child) = daemon(&home);
    let log = || std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(wait_until(WAIT, || log().contains("tailnet: not binding 127.0.0.1: not a tailnet address")), "{}", log());
    assert!(wait_until(WAIT, || log().contains("100.64.0.7:7601")), "{}", log());
    assert!(!log().contains("listening on 127.0.0.1"), "{}", log());
    assert!(TcpStream::connect_timeout(&"127.0.0.1:7601".parse().unwrap(), Duration::from_millis(300)).is_err());
    let _ = child.kill();
    let _ = child.wait();
}
