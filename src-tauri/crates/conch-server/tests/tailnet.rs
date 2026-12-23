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
use conch_server::tailnet::{self, localapi::LocalApi, BindAddrs, Settings, Target};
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

    /// Whether anything was asked a WhoIs.
    fn asked_whois(&self) -> bool {
        self.requests().iter().any(|r| r.contains("/localapi/v0/whois"))
    }

    /// tailscaled goes away: its socket is gone, so every call fails to
    /// connect, as when tailscaled stops or restarts.
    fn stop(&self) {
        std::fs::remove_file(&self.path).unwrap();
    }
}

/// The server log of this test process: the listener under test runs here,
/// and logs every refusal with its reason.
fn process_log() -> &'static Path {
    static LOG: OnceLock<PathBuf> = OnceLock::new();
    LOG.get_or_init(|| {
        let dir = tempfile::Builder::new().prefix("tnl").tempdir_in("/tmp").unwrap().keep();
        let path = dir.join("listener.log");
        conch_server::log::ServerLog::init(&path).unwrap();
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
    let attempt = conch_server::opener::Attempt { generation, client, fresh: true };
    // The token is the listener's to choose; a client may send zeros.
    tcp.write_all(&conch_server::opener::encode(&[0; conch_server::opener::TOKEN_LEN], attempt)).unwrap();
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
    home.set_env("CONCH_SERVER_TAILSCALED", home.scratch("ts").join("nobody.sock"));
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
    home.set_env("CONCH_SERVER_TAILSCALED", &fake.path);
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
    home.set_env("CONCH_SERVER_TAILSCALED", &fake.path);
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

// ---------------------------------------------------------------------------
// #67: what the listener refuses, and why it says so
// ---------------------------------------------------------------------------

/// Plain TCP that didn't come over Tailscale (the LAN, a loopback, any
/// interface but the tailnet one) is refused for its address alone: WhoIs
/// is never asked, so even a tailscaled that would name the owner (here,
/// faked to name the owner for every address) admits nobody that way.
#[test]
fn plain_tcp_from_a_non_tailnet_address_is_refused_without_asking_whois() {
    process_log();
    let home = Home::new();
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] });

    // The check itself, for addresses a test can't connect from.
    for remote in ["192.168.1.4:50000", "10.0.0.2:22", "[fe80::1]:7488", "100.128.0.1:1", "127.0.0.1:9"] {
        let remote: SocketAddr = remote.parse().unwrap();
        let refused = tailnet::admit(Some(&fake.api()), remote).expect_err(&remote.to_string());
        assert_eq!(refused, tailnet::Refusal::NotTailnet(remote.ip()), "{remote}");
    }
    assert!(!fake.asked_whois(), "WhoIs was asked about a non-tailnet address: {:?}", fake.requests());
    // A tailnet address is put to WhoIs as before.
    let caller = tailnet::admit(Some(&fake.api()), "100.64.0.9:41000".parse().unwrap()).expect("the owner, over the tailnet");
    assert_eq!(caller.login, OWNER_LOGIN);
    assert!(fake.asked_whois());

    // And through a listener that takes loopback for what it is: not the
    // tailnet. The connection is closed unanswered, nothing reaches the
    // daemon, and the log says why.
    let fake = FakeTailscaled::start(&home.scratch("ts2"), &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] });
    let (p, mut child) = daemon(&home);
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0).refusing_loopback_callers(), Some(fake.api()), target(&p)).unwrap();
    let mut link = tailnet_client(server.local_addrs()[0], 0xdd, 1);
    assert!(refused(&mut link), "plain TCP from loopback was refused");
    assert!(logged("tailnet: refused 127.0.0.1:"), "{}", log_text());
    assert!(logged("127.0.0.1 is not a tailnet address"), "the log says why: {}", log_text());
    assert!(!fake.asked_whois(), "{:?}", fake.requests());
    let daemon_log = std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(!daemon_log.contains("client dd"), "{daemon_log}");
    drop(server);
    let _ = child.kill();
    let _ = child.wait();
}

/// tailscaled goes away while the listener runs (it stopped, restarted,
/// crashed): every new connection is refused, and the log names the
/// LocalAPI it couldn't reach. A connection admitted before stays: it was
/// admitted once, as an SSH session is authenticated once. When tailscaled
/// is back, the owner is admitted again without restarting anything.
#[test]
fn a_localapi_outage_while_listening_refuses_new_connections_until_tailscaled_is_back() {
    process_log();
    let home = Home::new();
    let (p, mut child) = daemon(&home);
    let dir = home.scratch("ts");
    let owner = || Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] };
    let fake = FakeTailscaled::start(&dir, &["100.64.0.7"], None, owner());
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), Some(fake.api()), target(&p)).unwrap();
    let addr = server.local_addrs()[0];
    let (mut before, mut bs) = (tailnet_client(addr, 0xe1, 1), Session::new());
    handshake(&mut before, &mut bs);

    fake.stop();
    let mut during = tailnet_client(addr, 0xe2, 1);
    assert!(refused(&mut during), "a new connection during the outage was refused");
    let socket = dir.join("tailscaled.sock");
    assert!(logged(&format!("{}: tailscaled is not reachable", socket.display())), "the log names the LocalAPI: {}", log_text());
    ping_ok(&mut before, &mut bs);

    let _back = FakeTailscaled::start(&dir, &["100.64.0.7"], None, owner());
    let (mut after, mut afs) = (tailnet_client(addr, 0xe3, 1), Session::new());
    handshake(&mut after, &mut afs);
    ping_ok(&mut after, &mut afs);
    let daemon_log = std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(!daemon_log.contains("client e2"), "{daemon_log}");
    drop(server);
    let _ = child.kill();
    let _ = child.wait();
}

// ---------------------------------------------------------------------------
// #67: the tailnet drops mid-session, SSH carries on, and back
// ---------------------------------------------------------------------------

/// Kills every holder left in `dir` (and its shell's process group) on drop.
struct Holders(conch_server::holders::HoldersDir);

impl Holders {
    fn of(home: &Home) -> Holders {
        Holders(conch_server::holders::HoldersDir::at(home.data_dir().join("holders")))
    }

    fn pid(&self, pane: &str) -> Option<u32> {
        self.0.lookup(pane).ok().flatten().map(|r| r.pid)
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

/// A shell that echoes nothing typed and answers each line `l` with
/// `got:l`, so what a pane shows is exactly known (two_clients.rs's).
const SHELL: &str = "stty -echo; echo ready; while read l; do echo \"got:$l\"; done";

fn type_line(c: &mut Client, pane: &str, line: &str) {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD.encode(format!("{line}\n"));
    c.ok("term.write", json!({ "pane": pane, "bytes": bytes }));
}

/// What one client has painted of a pane, kept as the app keeps it
/// (src/remote/term.rs `take_output`): output below where it is was
/// replayed and is dropped, and a hole is a loss.
struct Painted {
    who: &'static str,
    pane: &'static str,
    next: u64,
    bytes: Vec<u8>,
}

impl Painted {
    fn new(who: &'static str, pane: &'static str) -> Painted {
        Painted { who, pane, next: 0, bytes: Vec::new() }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    fn paint(&mut self, out: hut_proto::term::Output) {
        let end = out.seq + out.bytes.len() as u64;
        if end <= self.next {
            return;
        }
        assert!(out.seq <= self.next, "{}: {}..{} never arrived (painted {:?})", self.who, self.next, out.seq, self.text());
        self.bytes.extend_from_slice(&out.bytes[(self.next - out.seq) as usize..]);
        self.next = end;
    }

    fn take(&mut self, c: &mut Client) {
        for e in c.take_events(|e| e.name == "term.output" && e.payload["pane"] == self.pane) {
            self.paint(serde_json::from_value(e.payload).expect("a term.output payload"));
        }
    }

    fn until(&mut self, c: &mut Client, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        self.take(c);
        while !self.text().contains(needle) {
            let pane = self.pane;
            let left = deadline.saturating_duration_since(Instant::now());
            let Some(e) = c.wait_event(left, |e| e.name == "term.output" && e.payload["pane"] == pane) else {
                panic!("{}: no {needle:?} within 10 s; painted {:?}", self.who, self.text());
            };
            self.paint(serde_json::from_value(e.payload).expect("a term.output payload"));
        }
    }

    fn assert_exactly(&mut self, c: &mut Client, want: &str) {
        c.settle(Duration::from_millis(300));
        self.take(c);
        assert_eq!(self.text(), want, "{}: painted {}", self.who, self.pane);
        assert!(c.gaps.is_empty(), "{}: holes in the session's ids: {:?}", self.who, c.gaps);
    }
}

/// Client `client`'s attempt `generation` over the tailnet listener at
/// `addr`, as the `Proxy` a `Client` runs over: the TCP connection is its
/// link. There is no proxy process; `child` is a placeholder that has
/// already exited.
fn over_tailnet(addr: SocketAddr, client: u64, generation: u64, fresh: bool) -> Proxy {
    let mut tcp = TcpStream::connect(addr).unwrap();
    let attempt = conch_server::opener::Attempt { generation, client, fresh };
    tcp.write_all(&conch_server::opener::encode(&[0; conch_server::opener::TOKEN_LEN], attempt)).unwrap();
    let reader = tcp.try_clone().unwrap();
    let child = std::process::Command::new("/usr/bin/true").spawn_locked().unwrap();
    Proxy { child, link: Link::new(tcp, reader, std::io::empty()) }
}

/// The iPad is on the tailnet while the Mac, over SSH, types into a shell
/// they both show. The tailnet goes (the listener and every connection it
/// relayed, mid-stream): the iPad resumes the same session over SSH
/// (`proxy --reconnect`, the same client id) and re-attaches from where its
/// screen is. Then the tailnet is back, the SSH link drops, and it resumes
/// over the tailnet again. Each client ends with exactly the shell's
/// output: nothing lost, nothing painted twice, no hole in the session's
/// ids; one daemon and one holder throughout, and the iPad's session was
/// never started afresh.
#[test]
fn the_tailnet_drops_mid_stream_and_the_session_goes_on_over_ssh_and_back() {
    process_log();
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let fake = FakeTailscaled::start(&home.scratch("ts"), &["100.64.0.7"], None, Whois::Node { user: OWNER, login: OWNER_LOGIN, tags: vec![] });
    let target = target(&home.proxy_paths("ws"));

    // The Mac's fresh connect over SSH starts the daemon, as it must: the
    // listener lives in a running daemon.
    let mut mac = Client::connect_as(&home, "ws", "aa", 1);
    let daemon = home.daemon_pid("ws");
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), Some(fake.api()), target.clone()).unwrap();
    let mut ipad = Client::over(over_tailnet(server.local_addrs()[0], 0xbb, 1, true));
    assert!(logged("is client bb (generation 1)"), "{}", log_text());

    mac.ok("term.spawn", json!({ "pane": "p1", "cwd": work, "argv": ["/bin/sh", "-c", SHELL], "cols": 80, "rows": 24 }));
    let holder = holders.pid("p1").expect("a holder");
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let (mut on_mac, mut on_ipad) = (Painted::new("mac", "p1"), Painted::new("ipad", "p1"));
    on_mac.until(&mut mac, "ready\r\n");
    on_ipad.until(&mut ipad, "ready\r\n");

    let mut n = 0;
    let type_three = |mac: &mut Client, n: &mut usize| {
        for _ in 0..3 {
            type_line(mac, "p1", &format!("l{n}"));
            *n += 1;
        }
    };

    // The tailnet goes mid-stream: some of these lines are in flight to
    // the iPad when it does.
    type_three(&mut mac, &mut n);
    drop(server);
    assert!(ipad.proxy.link.frames_eof(WAIT), "the iPad's tailnet link ended");
    type_three(&mut mac, &mut n);
    on_mac.until(&mut mac, &format!("got:l{}\r\n", n - 1));

    // Over SSH: the same client, resuming.
    ipad.reconnect_as(&home, "ws", "bb", 2);
    on_ipad.take(&mut ipad);
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": on_ipad.next }));
    on_ipad.until(&mut ipad, &format!("got:l{}\r\n", n - 1));
    type_three(&mut mac, &mut n);
    on_ipad.until(&mut ipad, &format!("got:l{}\r\n", n - 1));

    // The tailnet is back; the SSH link drops mid-stream; the iPad resumes
    // over the tailnet.
    let server = tailnet::serve(BindAddrs::loopback_for_tests(0), Some(fake.api()), target).unwrap();
    type_three(&mut mac, &mut n);
    ipad.kill_proxy();
    type_three(&mut mac, &mut n);
    on_mac.until(&mut mac, &format!("got:l{}\r\n", n - 1));
    ipad.resume_over(over_tailnet(server.local_addrs()[0], 0xbb, 3, false));
    assert!(logged("is client bb (generation 3)"), "{}", log_text());
    on_ipad.take(&mut ipad);
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": on_ipad.next }));
    on_ipad.until(&mut ipad, &format!("got:l{}\r\n", n - 1));
    type_three(&mut mac, &mut n);

    let want = format!("ready\r\n{}", (0..n).map(|i| format!("got:l{i}\r\n")).collect::<String>());
    on_mac.until(&mut mac, &format!("got:l{}\r\n", n - 1));
    on_ipad.until(&mut ipad, &format!("got:l{}\r\n", n - 1));
    on_mac.assert_exactly(&mut mac, &want);
    on_ipad.assert_exactly(&mut ipad, &want);
    assert!(mac.proxy.child.try_wait().unwrap().is_none(), "the Mac's proxy was never displaced");
    assert_eq!(home.daemon_pid("ws"), daemon, "one daemon throughout");
    assert_eq!(holders.pid("p1"), Some(holder), "one holder throughout");
    let daemon_log = std::fs::read_to_string(home.log_file("ws")).unwrap_or_default();
    assert!(!daemon_log.contains("older attempt"), "no attempt was refused as stale: {daemon_log}");
    assert!(!daemon_log.contains("client bb started a new session"), "the iPad's session was never started afresh: {daemon_log}");
    drop(server);
}
