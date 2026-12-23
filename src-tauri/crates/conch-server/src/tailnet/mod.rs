// The tailnet listener (#65, docs/hut-server-next.html §8): a second way into
// the daemon besides `proxy` over SSH, for a device that has a Tailscale login
// but no SSH key (an iPad). It is opt-in: the `remote.tailnet` setting
// (`conch-server tailnet on|off|status`, which the app runs over SSH) is off
// by default.
//
// What it binds. Only this host's tailnet addresses, as the host's tailscaled
// lists them (`/localapi/v0/status`, Self.TailscaleIPs), and of those only
// what lies in Tailscale's ranges (100.64.0.0/10, fd7a:115c:a1e0::/48): never
// a wildcard, a LAN or a loopback address, whatever tailscaled says
// (`BindAddrs::tailnet`). The port is `DEFAULT_PORT` unless the setting
// names another. WireGuard encrypts and authenticates every packet on those
// addresses, so there is no key or handshake of our own.
//
// Whom it admits. Before it reads a byte, a connection whose remote
// address isn't a tailnet one is refused for that alone: it didn't come
// over Tailscale (the listener's address is reachable from the LAN on a
// host that forwards, or from the host itself), and WhoIs is not asked.
// Every other connection is put to the host's tailscaled: WhoIs at its
// remote address. It is admitted only if
// the caller's node belongs to the same Tailscale user as this host's
// node and carries no tags. A tagged node, another login, a lookup that
// fails or can't be read, a host that is itself tagged (no login owns it),
// and a host with no tailscaled to ask are all refused, and each refusal is
// logged with its reason. Nothing is ever admitted anonymously.
//
// What it carries. An admitted connection starts with the same opener a
// proxy writes on each of its sockets (`opener`: the client's id, its
// attempt generation and the fresh flag; the token is ignored, and the
// listener picks its own), then hut-proto frames both ways, exactly as a
// proxy's stdio carries them. The listener relays it into the daemon's own
// three sockets as a proxy would, so a tailnet client is one more client
// of the same daemon (#53): its own session and replay buffer, the same
// Hello, newest-wins per client id, refused as superseded below its
// generation floor. The daemon's log stream (the stderr socket) is not
// sent to a tailnet client. What a proxy's `--replace` does (restart the
// daemon) is not offered: the listener lives inside the daemon.
//
// Lifetime. The listener runs inside a running daemon, and installing,
// upgrading and starting the daemon stay on SSH (the exact-version SHA
// check with them); the listener never serves an install. Idle exit is
// unchanged: a tailnet client counts as attached like any other, and a
// daemon nobody is attached to exits after `IDLE_TIMEOUT`, its listener
// with it. The daemon reads the setting every `SETTING_POLL`, so `tailnet
// on` takes effect in a running daemon and `tailnet off` closes the
// listener and every tailnet connection. When two versions' daemons run
// on one host, the first to bind the port has it; the other retries.

pub mod localapi;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::log::{log, Level};
use crate::opener;
use crate::paths::{self, PathEnv};
use localapi::{ApiError, Caller, HostNode, LocalApi};

/// The port the listener binds unless the setting names another.
pub const DEFAULT_PORT: u16 = 7488;

/// The settings file in `<data>` (`paths::data_dir`): shared by every
/// installed version, so an upgrade keeps the setting.
pub const SETTINGS_FILE: &str = "server-settings.json";

/// The setting's key, `"on"` or `"off"`.
pub const SETTING_KEY: &str = "remote.tailnet";

/// The port's key.
pub const PORT_KEY: &str = "remote.tailnet.port";

/// How often a daemon reads the setting.
const SETTING_POLL: Duration = Duration::from_secs(1);

/// While the setting is on but nothing could be bound (tailscaled down,
/// the port taken), how long between tries.
const RETRY: Duration = Duration::from_secs(10);

/// How long an admitted connection may take to send its opener.
const OPENER_WAIT: Duration = Duration::from_secs(5);

/// How often the accept loop looks at the stop flag.
const ACCEPT_TICK: Duration = Duration::from_millis(200);

// ---------------------------------------------------------------------------
// The setting
// ---------------------------------------------------------------------------

/// The `remote.tailnet` setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub on: bool,
    pub port: u16,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { on: false, port: DEFAULT_PORT }
    }
}

impl Settings {
    /// The setting in `data` (`<data>`). A missing or unreadable file, or a
    /// value other than `"on"`, is off.
    pub fn load(data: &Path) -> Settings {
        let map = read_map(&data.join(SETTINGS_FILE));
        let on = map.get(SETTING_KEY).and_then(|v| v.as_str()) == Some("on");
        let port = map.get(PORT_KEY).and_then(|v| v.as_u64()).and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0);
        Settings { on, port: port.unwrap_or(DEFAULT_PORT) }
    }

    /// Write the setting into `data`'s settings file, keeping any other
    /// keys there.
    pub fn save(&self, data: &Path) -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(data)?;
        let path = data.join(SETTINGS_FILE);
        let mut map = read_map(&path);
        map.insert(SETTING_KEY.into(), (if self.on { "on" } else { "off" }).into());
        map.insert(PORT_KEY.into(), self.port.into());
        let staging = data.join(format!(".{SETTINGS_FILE}.{}", std::process::id()));
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&staging)?;
        f.write_all(serde_json::to_string_pretty(&map).map_err(std::io::Error::other)?.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&staging, &path)
    }
}

fn read_map(path: &Path) -> serde_json::Map<String, serde_json::Value> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// What may be bound
// ---------------------------------------------------------------------------

/// Whether `ip` is in Tailscale's address ranges: 100.64.0.0/10 (CGNAT) or
/// fd7a:115c:a1e0::/48.
pub fn is_tailnet(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 100 && (64..128).contains(&b)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[..3] == [0xfd7a, 0x115c, 0xa1e0]
        }
    }
}

/// The addresses a listener binds. Built only from tailnet addresses
/// (`tailnet`), or for tests from loopback (`loopback_for_tests`): there is
/// no way to ask for any other, and `serve` refuses an unspecified one
/// regardless.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindAddrs {
    addrs: Vec<SocketAddr>,
    /// Whether a loopback caller is put to WhoIs like a tailnet one rather
    /// than refused for its address: only the loopback test seam's, where
    /// every caller is loopback.
    loopback_callers: bool,
}

impl BindAddrs {
    /// `ips` (this host's, from tailscaled) that are tailnet addresses, at
    /// `port`, and the rest, refused.
    pub fn tailnet(ips: &[IpAddr], port: u16) -> (BindAddrs, Vec<IpAddr>) {
        let (ok, refused): (Vec<IpAddr>, Vec<IpAddr>) = ips.iter().partition(|ip| is_tailnet(**ip) && !ip.is_unspecified());
        (BindAddrs { addrs: ok.into_iter().map(|ip| SocketAddr::new(ip, port)).collect(), loopback_callers: false }, refused)
    }

    /// Loopback at `port` (0: any free port), for tests, which can't bind
    /// a tailnet address; its (loopback) callers are put to WhoIs as if
    /// they came over the tailnet. Never used by the daemon.
    pub fn loopback_for_tests(port: u16) -> BindAddrs {
        BindAddrs { addrs: vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)], loopback_callers: true }
    }

    /// The same addresses, refusing a loopback caller as the daemon's
    /// listener does: for a test of that refusal.
    pub fn refusing_loopback_callers(self) -> BindAddrs {
        BindAddrs { loopback_callers: false, ..self }
    }

    pub fn addrs(&self) -> &[SocketAddr] {
        &self.addrs
    }
}

// ---------------------------------------------------------------------------
// Whom it admits
// ---------------------------------------------------------------------------

/// Why a connection was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The caller's address isn't a tailnet one: it didn't come over
    /// Tailscale.
    NotTailnet(IpAddr),
    /// No LocalAPI was found on this host.
    NoTailscaled,
    /// tailscaled's LocalAPI didn't answer.
    Unreachable(String),
    /// tailscaled's status (this host's owner) couldn't be read.
    StatusFailed(String),
    /// This host is a tagged node: no login owns it.
    HostTagged(Vec<String>),
    /// WhoIs had no answer for the caller, or one we couldn't read.
    LookupFailed(String),
    /// The caller is a tagged node.
    Tagged { login: String, tags: Vec<String> },
    /// The caller is another Tailscale login's.
    OtherLogin { login: String, owner: String },
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::NotTailnet(ip) => write!(f, "{ip} is not a tailnet address: only a connection over Tailscale is admitted"),
            Refusal::NoTailscaled => write!(f, "no tailscaled was found on this host"),
            Refusal::Unreachable(why) => write!(f, "{why}"),
            Refusal::StatusFailed(why) => write!(f, "this host's owner is unknown: {why}"),
            Refusal::HostTagged(tags) => write!(f, "this host is a tagged node, which no login owns ({})", tags.join(",")),
            Refusal::LookupFailed(why) => write!(f, "WhoIs failed: {why}"),
            Refusal::Tagged { login, tags } => write!(f, "is a tagged node ({}) of {login}", tags.join(",")),
            Refusal::OtherLogin { login, owner } => write!(f, "is {login}, not this host's owner ({owner})"),
        }
    }
}

/// Refuse `remote` unless it is a tailnet address, then ask `api` who is
/// there and admit only this host's owner (see the module comment).
/// `None`: no tailscaled, so nobody.
pub fn admit(api: Option<&LocalApi>, remote: SocketAddr) -> Result<Caller, Refusal> {
    if !is_tailnet(remote.ip()) {
        return Err(Refusal::NotTailnet(remote.ip()));
    }
    ask(api, remote)
}

/// `admit` past the address check: WhoIs and the owner check.
fn ask(api: Option<&LocalApi>, remote: SocketAddr) -> Result<Caller, Refusal> {
    let api = api.ok_or(Refusal::NoTailscaled)?;
    let host = api.status().map_err(|e| match e {
        ApiError::Unreachable(why) => Refusal::Unreachable(why),
        ApiError::Failed(why) => Refusal::StatusFailed(why),
    })?;
    if !host.tags.is_empty() {
        return Err(Refusal::HostTagged(host.tags));
    }
    let caller = api.whois(remote).map_err(|e| match e {
        ApiError::Unreachable(why) => Refusal::Unreachable(why),
        ApiError::Failed(why) => Refusal::LookupFailed(why),
    })?;
    decide(&host, caller)
}

/// The owner check itself: an untagged caller whose node and profile are
/// this host's owner's user.
pub fn decide(host: &HostNode, caller: Caller) -> Result<Caller, Refusal> {
    if !host.tags.is_empty() {
        return Err(Refusal::HostTagged(host.tags.clone()));
    }
    if !caller.tags.is_empty() {
        return Err(Refusal::Tagged { login: caller.login, tags: caller.tags });
    }
    if caller.user != host.user || caller.node_user != host.user {
        let owner = host.login.clone().unwrap_or_else(|| format!("user {}", host.user));
        return Err(Refusal::OtherLogin { login: caller.login, owner });
    }
    Ok(caller)
}

// ---------------------------------------------------------------------------
// The listener
// ---------------------------------------------------------------------------

/// The daemon's three sockets, which an admitted connection is relayed to.
#[derive(Debug, Clone, Default)]
pub struct Target {
    pub stdin_socket: PathBuf,
    pub stdout_socket: PathBuf,
    pub stderr_socket: PathBuf,
}

/// A running listener. Dropping it closes the listening sockets and every
/// connection it admitted.
pub struct Server {
    local: Vec<SocketAddr>,
    stop: Arc<AtomicBool>,
    conns: Arc<Mutex<HashMap<u64, TcpStream>>>,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    /// The addresses it listens on (with the port chosen, for port 0).
    pub fn local_addrs(&self) -> &[SocketAddr] {
        &self.local
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        // Stop accepting first: the accept thread owns the listening
        // sockets, which close as it ends. Cutting the connections before
        // that would let a client's immediate reconnect in through a
        // listener that is going away.
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        // A connection still being admitted sees `stop` once it has
        // registered here, and closes itself (`handle`).
        for (_, conn) in lock(&self.conns).drain() {
            let _ = conn.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// Listen on `addrs`, admitting through `api` (`admit`) and relaying each
/// admitted connection into `target`. Binds what it can of `addrs`, logging
/// each failure; fails if it binds none, or is asked for an unspecified
/// address.
pub fn serve(addrs: BindAddrs, api: Option<LocalApi>, target: Target) -> std::io::Result<Server> {
    let mut listeners = Vec::new();
    let mut failures = Vec::new();
    let loopback_callers = addrs.loopback_callers;
    for addr in addrs.addrs {
        if addr.ip().is_unspecified() {
            return Err(std::io::Error::other(format!("refusing to bind {addr}: not a single address")));
        }
        match TcpListener::bind(addr).and_then(|l| l.set_nonblocking(true).map(|()| l)) {
            Ok(l) => listeners.push(l),
            Err(e) => failures.push(format!("binding {addr}: {e}")),
        }
    }
    if listeners.is_empty() {
        let why = if failures.is_empty() { "no tailnet address to bind".to_string() } else { failures.join("; ") };
        return Err(std::io::Error::other(why));
    }
    for f in &failures {
        log(Level::Warn, format_args!("tailnet: {f}"));
    }
    let local = listeners.iter().filter_map(|l| l.local_addr().ok()).collect();
    let stop = Arc::new(AtomicBool::new(false));
    let conns: Arc<Mutex<HashMap<u64, TcpStream>>> = Arc::default();
    let shared = Arc::new(Gate { api, target, loopback_callers, stop: stop.clone(), conns: conns.clone(), next: AtomicU64::new(0) });
    let thread = std::thread::spawn(move || accept_loop(&listeners, &shared));
    Ok(Server { local, stop, conns, thread: Some(thread) })
}

/// What every connection's thread shares.
struct Gate {
    api: Option<LocalApi>,
    target: Target,
    /// `BindAddrs::loopback_callers`.
    loopback_callers: bool,
    /// Set when the listener stops.
    stop: Arc<AtomicBool>,
    /// Admitted connections, to close when the listener stops.
    conns: Arc<Mutex<HashMap<u64, TcpStream>>>,
    next: AtomicU64,
}

fn accept_loop(listeners: &[TcpListener], gate: &Arc<Gate>) {
    while !gate.stop.load(Ordering::SeqCst) {
        let mut fds: Vec<libc::pollfd> =
            listeners.iter().map(|l| libc::pollfd { fd: l.as_raw_fd(), events: libc::POLLIN, revents: 0 }).collect();
        let ms = ACCEPT_TICK.as_millis() as i32;
        if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, ms) } <= 0 {
            continue;
        }
        for l in listeners {
            loop {
                match l.accept() {
                    Ok((stream, _)) if gate.stop.load(Ordering::SeqCst) => drop(stream),
                    Ok((stream, remote)) => {
                        let gate = gate.clone();
                        std::thread::spawn(move || handle(&gate, stream, remote));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        log(Level::Warn, format_args!("tailnet: accepting a connection failed: {e}"));
                        // Out of descriptors and the like: let it pass.
                        std::thread::sleep(ACCEPT_TICK);
                        break;
                    }
                }
            }
        }
    }
}

/// One connection: admit it or refuse it, read its opener, and relay it into
/// the daemon until either side ends.
fn handle(gate: &Gate, stream: TcpStream, remote: SocketAddr) {
    let checked = if gate.loopback_callers && remote.ip().is_loopback() {
        ask(gate.api.as_ref(), remote)
    } else {
        admit(gate.api.as_ref(), remote)
    };
    let caller = match checked {
        Ok(caller) => caller,
        Err(why) => {
            log(Level::Warn, format_args!("tailnet: refused {remote}: {}", refusal_line(remote, &why)));
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return;
        }
    };
    let who = format!("{} ({}) from {remote}", caller.login, caller.name);
    log(Level::Info, format_args!("tailnet: admitted {who}"));
    let id = gate.next.fetch_add(1, Ordering::SeqCst);
    if let Ok(clone) = stream.try_clone() {
        lock(&gate.conns).insert(id, clone);
    }
    if gate.stop.load(Ordering::SeqCst) {
        // The listener stopped while this one was being admitted.
        let _ = stream.shutdown(std::net::Shutdown::Both);
        lock(&gate.conns).remove(&id);
        return;
    }
    relay(gate, stream, &who);
    lock(&gate.conns).remove(&id);
}

/// A refusal's log text: its reason, with the caller's address where the
/// reason is about the caller.
fn refusal_line(remote: SocketAddr, why: &Refusal) -> String {
    match why {
        Refusal::Tagged { .. } | Refusal::OtherLogin { .. } => format!("{remote} {why}"),
        _ => why.to_string(),
    }
}

/// Read the opener, connect to the daemon's sockets with it, and copy both
/// ways until one side ends.
fn relay(gate: &Gate, mut tcp: TcpStream, who: &str) {
    let _ = tcp.set_nodelay(true);
    // Accepted sockets may inherit the listener's non-blocking mode (BSD).
    let _ = tcp.set_nonblocking(false);
    let mut head = [0u8; opener::LEN];
    let read = tcp.set_read_timeout(Some(OPENER_WAIT)).and_then(|()| tcp.read_exact(&mut head));
    let attempt = match read.ok().and_then(|()| opener::parse(&head)) {
        Some((_, attempt)) => attempt,
        None => {
            log(Level::Warn, format_args!("tailnet: dropped {who}: it did not start with an opener"));
            let _ = tcp.shutdown(std::net::Shutdown::Both);
            return;
        }
    };
    let _ = tcp.set_read_timeout(None);
    // A client that reads nothing stops costing a thread once the daemon
    // has dropped it (STALL_LIMIT) and this write gives up too.
    let _ = tcp.set_write_timeout(Some(crate::STALL_LIMIT));

    let head = opener::encode(&opener::new_token(), attempt);
    let connect = |path: &Path| UnixStream::connect(path).and_then(|mut s| s.write_all(&head).map(|()| s));
    let t = &gate.target;
    let (stdin, stdout, stderr) = match (connect(&t.stdin_socket), connect(&t.stdout_socket), connect(&t.stderr_socket)) {
        (Ok(a), Ok(b), Ok(c)) => (a, b, c),
        (a, b, c) => {
            let e = [a.err(), b.err(), c.err()].into_iter().flatten().next().expect("one connect failed");
            log(Level::Warn, format_args!("tailnet: dropped {who}: connecting to the daemon's sockets: {e}"));
            let _ = tcp.shutdown(std::net::Shutdown::Both);
            return;
        }
    };
    log(Level::Info, format_args!("tailnet: {who} is client {:x} (generation {})", attempt.client, attempt.generation));

    // Clones of all four, to shut every one down once either direction
    // stops: the daemon sees EOF at once, and the client's connection ends.
    let ends = Arc::new(Ends {
        tcp: tcp.try_clone().ok(),
        unix: [&stdin, &stdout, &stderr].into_iter().filter_map(|s| s.try_clone().ok()).collect(),
    });
    // The daemon's log stream is not the tailnet client's: drained, so the
    // daemon's writes to it never block.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut &stderr, &mut std::io::sink());
    });
    let inbound = {
        let ends = ends.clone();
        let from = tcp.try_clone();
        std::thread::spawn(move || {
            if let Ok(from) = from {
                copy(from, stdin);
            }
            ends.close();
        })
    };
    copy(stdout, tcp);
    ends.close();
    let _ = inbound.join();
    log(Level::Info, format_args!("tailnet: {who} disconnected"));
}

/// One relayed connection's sockets.
struct Ends {
    tcp: Option<TcpStream>,
    unix: Vec<UnixStream>,
}

impl Ends {
    fn close(&self) {
        if let Some(tcp) = &self.tcp {
            let _ = tcp.shutdown(std::net::Shutdown::Both);
        }
        for s in &self.unix {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// Copy bytes until the source ends or the sink fails.
fn copy(mut from: impl Read, mut to: impl Write) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        };
        if to.write_all(&buf[..n]).and_then(|()| to.flush()).is_err() {
            return;
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------
// In the daemon
// ---------------------------------------------------------------------------

/// Run the listener in the daemon whose sockets are `target` for as long as
/// the setting is on (see the module comment), on a thread of its own.
pub fn run_in_daemon(target: Target) {
    let data = paths::data_dir(&PathEnv::from_process());
    std::thread::spawn(move || {
        let mut current: Option<(u16, Server)> = None;
        let mut next_try = Instant::now();
        let mut last_failure = String::new();
        let mut refused_before = Vec::new();
        loop {
            let setting = Settings::load(&data);
            match &current {
                Some((port, _)) if setting.on && *port == setting.port => {}
                Some(_) => {
                    current = None;
                    log(Level::Info, "tailnet: the listener is off");
                    next_try = Instant::now();
                }
                None if setting.on && Instant::now() >= next_try => match start(setting.port, &target, &mut refused_before) {
                    Ok(server) => {
                        let addrs: Vec<String> = server.local_addrs().iter().map(|a| a.to_string()).collect();
                        log(Level::Info, format_args!("tailnet: listening on {}", addrs.join(", ")));
                        last_failure.clear();
                        current = Some((setting.port, server));
                    }
                    Err(why) => {
                        if why != last_failure {
                            log(Level::Warn, format_args!("tailnet: the setting is on, but {why}; retrying every {RETRY:?}"));
                            last_failure = why;
                        }
                        next_try = Instant::now() + RETRY;
                    }
                },
                None => {}
            }
            std::thread::sleep(SETTING_POLL);
        }
    });
}

/// Find tailscaled, ask it for this host's addresses, and listen on the
/// tailnet ones at `port`. Each address it won't bind is logged, once
/// while `refused_before` (the last try's) still lists it.
fn start(port: u16, target: &Target, refused_before: &mut Vec<IpAddr>) -> Result<Server, String> {
    let api = LocalApi::find().ok_or_else(|| Refusal::NoTailscaled.to_string())?;
    let host = api.status().map_err(|e| e.to_string())?;
    let (addrs, refused) = BindAddrs::tailnet(&host.ips, port);
    for ip in refused.iter().filter(|ip| !refused_before.contains(ip)) {
        log(Level::Warn, format_args!("tailnet: not binding {ip}: not a tailnet address"));
    }
    *refused_before = refused;
    serve(addrs, Some(api), target.clone()).map_err(|e| format!("can't listen: {e}"))
}

// ---------------------------------------------------------------------------
// `conch-server tailnet on|off|status`
// ---------------------------------------------------------------------------

/// What `conch-server tailnet` was asked to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    On { port: Option<u16> },
    Off,
    Status,
}

/// Run `conch-server tailnet`: change the setting (`on`/`off`), then report
/// it with this host's tailnet addresses and owner, as text or as JSON
/// (`{"tailnet":"on"|"off","port":N,"addresses":[…],"owner":…,"tailscaled":"ok"|why,"settings":path}`).
/// A running daemon picks a change up within `SETTING_POLL`.
pub fn cli(cmd: Command, json: bool) -> ExitCode {
    let data = paths::data_dir(&PathEnv::from_process());
    let mut setting = Settings::load(&data);
    let changed = match cmd {
        Command::On { port } => {
            setting.on = true;
            setting.port = port.unwrap_or(setting.port);
            true
        }
        Command::Off => {
            setting.on = false;
            true
        }
        Command::Status => false,
    };
    if changed {
        if let Err(e) = setting.save(&data) {
            eprintln!("conch-server: writing {}: {e}", data.join(SETTINGS_FILE).display());
            return ExitCode::FAILURE;
        }
    }
    let report = status_report(&data, setting);
    if json {
        println!("{report}");
    } else {
        let addrs: Vec<&str> = report["addresses"].as_array().into_iter().flatten().filter_map(|a| a.as_str()).collect();
        println!(
            "tailnet: {}, port {}; addresses: {}; owner: {}; tailscaled: {}",
            report["tailnet"].as_str().unwrap_or("off"),
            setting.port,
            if addrs.is_empty() { "none".to_string() } else { addrs.join(", ") },
            report["owner"].as_str().unwrap_or("unknown"),
            report["tailscaled"].as_str().unwrap_or(""),
        );
    }
    ExitCode::SUCCESS
}

/// The setting, and what tailscaled says this host would listen on and
/// admit.
fn status_report(data: &Path, setting: Settings) -> serde_json::Value {
    let host = match LocalApi::find() {
        None => Err(Refusal::NoTailscaled.to_string()),
        Some(api) => api.status().map_err(|e| e.to_string()),
    };
    let (addresses, owner, tailscaled) = match &host {
        Ok(h) if !h.tags.is_empty() => (vec![], None, Refusal::HostTagged(h.tags.clone()).to_string()),
        Ok(h) => {
            let (addrs, _) = BindAddrs::tailnet(&h.ips, setting.port);
            (addrs.addrs.iter().map(|a| a.to_string()).collect(), h.login.clone(), "ok".to_string())
        }
        Err(why) => (vec![], None, why.clone()),
    };
    serde_json::json!({
        "tailnet": if setting.on { "on" } else { "off" },
        "port": setting.port,
        "addresses": addresses,
        "owner": owner,
        "tailscaled": tailscaled,
        "settings": data.join(SETTINGS_FILE),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(user: i64, tags: &[&str]) -> HostNode {
        HostNode { user, login: Some("o@x".into()), tags: tags.iter().map(|t| t.to_string()).collect(), ips: vec![] }
    }

    fn caller(user: i64, node_user: i64, tags: &[&str]) -> Caller {
        Caller { node_user, user, login: "c@x".into(), tags: tags.iter().map(|t| t.to_string()).collect(), name: "n".into() }
    }

    #[test]
    fn only_the_owners_untagged_node_is_admitted() {
        assert!(decide(&host(1, &[]), caller(1, 1, &[])).is_ok());
        assert!(matches!(decide(&host(1, &[]), caller(2, 2, &[])), Err(Refusal::OtherLogin { .. })));
        assert!(matches!(decide(&host(1, &[]), caller(1, 2, &[])), Err(Refusal::OtherLogin { .. })));
        assert!(matches!(decide(&host(1, &[]), caller(1, 1, &["tag:x"])), Err(Refusal::Tagged { .. })));
        assert!(matches!(decide(&host(1, &["tag:srv"]), caller(1, 1, &[])), Err(Refusal::HostTagged(_))));
        assert_eq!(admit(None, "100.64.0.1:1".parse().unwrap()), Err(Refusal::NoTailscaled));
        assert_eq!(admit(None, "192.168.1.4:1".parse().unwrap()), Err(Refusal::NotTailnet("192.168.1.4".parse().unwrap())));
    }

    #[test]
    fn tailnet_ranges() {
        for ip in ["100.64.0.0", "100.127.255.255", "100.105.216.41", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ffff::1"] {
            assert!(is_tailnet(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["100.63.255.255", "100.128.0.0", "127.0.0.1", "10.0.0.1", "::1", "fd7a:115c:a1e1::1", "fe80::1"] {
            assert!(!is_tailnet(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn the_setting_keeps_other_keys_and_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Settings::load(dir.path()), Settings::default());
        std::fs::write(dir.path().join(SETTINGS_FILE), r#"{"other":1,"remote.tailnet":"yes"}"#).unwrap();
        assert!(!Settings::load(dir.path()).on, "only \"on\" is on");
        Settings { on: true, port: 9000 }.save(dir.path()).unwrap();
        assert_eq!(Settings::load(dir.path()), Settings { on: true, port: 9000 });
        let map = read_map(&dir.path().join(SETTINGS_FILE));
        assert_eq!(map["other"], 1);
    }
}
