// The direct listener (CD10, #79; docs/plans/conch-direct.html §2, §3 D2, D3,
// D5, §4 and §5 issue 10): the way every device other than the installer
// reaches the daemon. It is a TLS 1.3 listener on all interfaces, on the
// configured direct port (`remote.direct.port`, default 7488). It is off unless
// `remote.direct` is "on" (`conch-server direct on|off|status`), and a running
// daemon picks a change up within a second, as the tailnet listener does.
//
// This machine only. `remote.direct` can also be "loopback" (what `conch-server
// link` sets, link.rs): the same listener on 127.0.0.1 and [::1] alone, never
// announced, for the Conch app on this very Mac. Everything below holds there
// too: another account on the machine can reach the port, not the daemon.
//
// Binds. 0.0.0.0 and [::] at the port (`all_interfaces`). Whichever of the two
// the host won't give us is logged and skipped; the listener runs on the rest.
// On a dual-stack host the IPv6 bind may already be taken by the IPv4 one.
//
// Handshake (TLS 1.3, nothing else; the ClientHello must offer X25519MLKEM768):
//   - Key exchange: a provider whose only group is X25519MLKEM768. A classical
//     client is refused in the handshake and nothing else is read from it.
//   - Server identity: the certificate is self-signed and built from the
//     identity key (`direct::cert::certificate_der`, `identity::pkcs8`), so the
//     pin a client keeps (the certificate's exact DER, from `identity --json`'s
//     `cert`) is this server's identity. `conch-server identity` is the source
//     of truth; the listener presents the same bytes.
//   - Device key: the client must authenticate with its device key, presented
//     as a raw public key (RFC 7250) rather than an X.509 certificate. The key
//     is an Ed25519 SubjectPublicKeyInfo: 12 fixed bytes, then the 32-byte key.
//   - Listed or not (CD11). Once the handshake has proven the key, `session`
//     reads `authorized_devices` (at every connection, so a revoked device is
//     refused from its next connect). A listed key goes on to the Hello, the
//     opener and the relay. An unlisted key may ask for admission by
//     host-account key (`admit`, `authorized_keys`): nothing else is read from
//     it, no Hello is sent, and a refused or unadmitted device is closed. An
//     admitted device reconnects and is then listed.
//   The CertificateVerify signature is checked with the device key, so holding
//   the public key alone is not enough. An X.509 client certificate or a key
//   that isn't Ed25519 is refused in the handshake. Only the public key is ever
//   sent or stored here.
//   First frame. For a listed device the listener sends one hut-proto Hello
//   frame (`write_hello`) before it reads anything. A device that is not listed
//   gets no Hello: it gets the admission challenge instead, and the client's
//   connect() reads a refusal as "not allowed".
//
// Relay. For a listed device, after the handshake the connection's first 37 bytes are the same
// opener a proxy writes (`opener`), then hut-proto frames both ways, as a
// proxy's stdio carries them. The listener connects the daemon's three sockets
// with that opener and relays, as the tailnet listener does (tailnet/mod.rs),
// so a direct client is one more client of the same daemon. The daemon's log
// stream is drained, not sent. Only the opener's client id and generation are
// used; the token is the listener's own.
//
// Lifetime. Like the tailnet listener, it runs inside a running daemon and
// nothing here installs, upgrades or starts one. Idle exit is unchanged.
//
// Client follow-up (CD13, `hut-client::direct`): that client sends no client
// certificate and will be refused by this check until it presents its device
// key as a raw public key. That change is not made here.

mod admit;
mod password;
pub mod authorized_keys;
pub(crate) mod cert;
pub(crate) use cert::identity_info;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use hut_proto::codec::encode_frame;
use hut_proto::envelope::{Envelope, Payload};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::keys::{Algorithm, PublicKey};
use rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature_with_raw_key, CryptoProvider};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, SubjectPublicKeyInfoDer, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::ServerConnection;
use rustls::{DigitallySignedStruct, DistinguishedName, ServerConfig, SignatureScheme, StreamOwned};

use crate::devices;
use crate::discovery::Announcer;
use crate::handlers;
use crate::identity;
use crate::log::{log, Level};
use crate::opener;
use crate::paths::{self, PathEnv};
use crate::tailnet::{Target, SETTINGS_FILE};

/// The ALPN protocol, the same as the client's and the spike's.
const ALPN: &[u8] = b"conch/1";

/// Ed25519 SubjectPublicKeyInfo: this prefix, then the 32-byte public key.
pub(crate) const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

/// The setting's key, `"on"`, `"loopback"` or `"off"`, in the settings file the tailnet setting shares.
pub const SETTING_KEY: &str = "remote.direct";

/// The port's key.
pub const PORT_KEY: &str = "remote.direct.port";

/// The port the listener binds unless the setting names another.
pub const DEFAULT_PORT: u16 = hut_proto::identity::DEFAULT_PORT;

/// How long a new connection may take to finish its handshake and send its opener.
const HANDSHAKE_WAIT: Duration = Duration::from_secs(10);

/// How often the accept loop looks at the stop flag.
const ACCEPT_TICK: Duration = Duration::from_millis(200);

/// How often a daemon reads the setting.
const SETTING_POLL: Duration = Duration::from_secs(1);

/// While the setting is on but nothing could be bound, how long between tries.
const RETRY: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// The setting
// ---------------------------------------------------------------------------

/// The `remote.direct` setting: off by default.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub on: bool,
    /// While on: listen on this machine's loopback addresses only.
    pub loopback: bool,
    pub port: u16,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { on: false, loopback: false, port: DEFAULT_PORT }
    }
}

impl Settings {
    /// The setting in `data`. A missing or unreadable file, or a value other
    /// than `"on"` and `"loopback"`, is off.
    pub fn load(data: &Path) -> Settings {
        let map = read_map(&data.join(SETTINGS_FILE));
        let value = map.get(SETTING_KEY).and_then(|v| v.as_str());
        let loopback = value == Some("loopback");
        let on = loopback || value == Some("on");
        let port = map
            .get(PORT_KEY)
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p != 0);
        Settings { on, loopback, port: port.unwrap_or(DEFAULT_PORT) }
    }

    /// The setting's value as the file and `direct status` say it.
    pub fn value(&self) -> &'static str {
        match (self.on, self.loopback) {
            (false, _) => "off",
            (true, true) => "loopback",
            (true, false) => "on",
        }
    }

    /// The addresses to bind: every interface, or loopback alone.
    pub fn binds(&self) -> [SocketAddr; 2] {
        if self.loopback {
            loopback(self.port)
        } else {
            all_interfaces(self.port)
        }
    }

    /// Write the setting into `data`'s settings file, keeping every other key
    /// there (the tailnet setting's among them).
    pub fn save(&self, data: &Path) -> io::Result<()> {
        std::fs::create_dir_all(data)?;
        let path = data.join(SETTINGS_FILE);
        let mut map = read_map(&path);
        map.insert(SETTING_KEY.into(), self.value().into());
        map.insert(PORT_KEY.into(), self.port.into());
        let staging = data.join(format!(".{SETTINGS_FILE}.{}", std::process::id()));
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&staging)?;
        f.write_all(serde_json::to_string_pretty(&map).map_err(io::Error::other)?.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&staging, &path)
    }
}

fn read_map(path: &Path) -> serde_json::Map<String, serde_json::Value> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The addresses the listener binds at `port`: every IPv4 and every IPv6 interface.
pub fn all_interfaces(port: u16) -> [SocketAddr; 2] {
    [SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port), SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), port)]
}

/// This machine's loopback addresses at `port`.
pub fn loopback(port: u16) -> [SocketAddr; 2] {
    [SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port), SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)]
}

/// Whether a daemon could listen as `setting` says: its first address binds.
pub(crate) fn port_free(setting: &Settings) -> io::Result<()> {
    TcpListener::bind(setting.binds()[0]).map(drop)
}

/// Whether anything accepts connections at `port` on this machine.
pub(crate) fn answers(port: u16) -> bool {
    TcpStream::connect_timeout(&loopback(port)[0], Duration::from_secs(1)).is_ok()
}

// ---------------------------------------------------------------------------
// TLS: the PQ-only provider, the server config and the device-key check
// ---------------------------------------------------------------------------

/// The aws-lc-rs provider with X25519MLKEM768 as its only key-exchange group.
pub fn pq_only_provider() -> CryptoProvider {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = vec![X25519MLKEM768];
    provider
}

/// The Ed25519 public key in a raw-key SubjectPublicKeyInfo, if that is what
/// `spki` is.
pub(crate) fn device_key(spki: &[u8]) -> Option<PublicKey> {
    let raw = spki.strip_prefix(&ED25519_SPKI_PREFIX[..])?;
    PublicKey::new(Algorithm::Ed25519, raw.to_vec()).ok()
}

/// The server config: TLS 1.3 only, the identity's certificate, and a required
/// device key that `DeviceKeys` checks against `authorized_devices`.
fn server_config(data: &Path) -> io::Result<Arc<ServerConfig>> {
    let provider = Arc::new(pq_only_provider());
    let cert = cert::certificate_der(data)?;
    let key = identity::pkcs8(data)?;
    let verifier = DeviceKeys { provider: provider.clone() };
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(io::Error::other)?
        .with_client_cert_verifier(Arc::new(verifier))
        .with_single_cert(vec![CertificateDer::from(cert)], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)))
        .map_err(io::Error::other)?;
    config.alpn_protocols = vec![ALPN.to_vec()];
    Ok(Arc::new(config))
}

/// Requires a client to present a raw Ed25519 public key, and proves that the
/// client holds it. Whether the key is listed is checked by `session`, after
/// the handshake (CD11).
#[derive(Debug)]
struct DeviceKeys {
    provider: Arc<CryptoProvider>,
}

impl ClientCertVerifier for DeviceKeys {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        let refuse = |why: &str| rustls::Error::General(format!("device key refused: {why}"));
        if !intermediates.is_empty() {
            return Err(refuse("a chain is not a device key"));
        }
        device_key(end_entity.as_ref()).ok_or_else(|| refuse("not an Ed25519 public key"))?;
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        // The presented bytes are an SPKI, so the raw-key helper checks the signature.
        let spki = SubjectPublicKeyInfoDer::from(cert.as_ref());
        verify_tls13_signature_with_raw_key(message, &spki, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

// ---------------------------------------------------------------------------
// The listener
// ---------------------------------------------------------------------------

/// A running listener. Dropping it closes the listening sockets and every
/// connection it has accepted.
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
        // Stop accepting first, then cut the connections, as the tailnet listener does.
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        for (_, conn) in lock(&self.conns).drain() {
            let _ = conn.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// What every connection's thread shares.
struct Gate {
    config: Arc<ServerConfig>,
    target: Target,
    stop: Arc<AtomicBool>,
    conns: Arc<Mutex<HashMap<u64, TcpStream>>>,
    next: AtomicU64,
    /// The data dir (`authorized_devices`).
    data: PathBuf,
    /// The account's authorized_keys, read for admission by key.
    keys_file: PathBuf,
    /// Admission by the account password (CD12): the account and its rate limit.
    guard: Arc<password::Guard>,
}

/// Listen on `binds`, and relay each connection that passes the handshake and
/// device-key check into `target`. Binds what it can, logging each failure;
/// fails if it binds none. The identity and `authorized_devices` are read from
/// `data`.
pub fn serve(binds: &[SocketAddr], data: &Path, target: Target) -> io::Result<Server> {
    let keys_file = authorized_keys::path(&PathEnv::from_process().home);
    serve_with(binds, data, target, keys_file)
}

/// [`serve`], with the account's authorized_keys file given.
pub fn serve_with(binds: &[SocketAddr], data: &Path, target: Target, keys_file: PathBuf) -> io::Result<Server> {
    serve_with_guard(binds, data, target, keys_file, password::Guard::host()?)
}

/// [`serve_with`], with the password guard given (tests use a fake account check).
pub(crate) fn serve_with_guard(
    binds: &[SocketAddr],
    data: &Path,
    target: Target,
    keys_file: PathBuf,
    guard: password::Guard,
) -> io::Result<Server> {
    let config = server_config(data)?;
    let mut listeners = Vec::new();
    let mut failures = Vec::new();
    for addr in binds {
        match TcpListener::bind(addr).and_then(|l| l.set_nonblocking(true).map(|()| l)) {
            Ok(l) => listeners.push(l),
            Err(e) => failures.push(format!("binding {addr}: {e}")),
        }
    }
    if listeners.is_empty() {
        let why = if failures.is_empty() { "no address to bind".to_string() } else { failures.join("; ") };
        return Err(io::Error::other(why));
    }
    for f in &failures {
        log(Level::Warn, format_args!("direct: {f}"));
    }
    let local = listeners.iter().filter_map(|l| l.local_addr().ok()).collect();
    let stop = Arc::new(AtomicBool::new(false));
    let conns: Arc<Mutex<HashMap<u64, TcpStream>>> = Arc::default();
    let gate = Arc::new(Gate {
        config,
        target,
        stop: stop.clone(),
        conns: conns.clone(),
        next: AtomicU64::new(0),
        data: data.to_path_buf(),
        keys_file,
        guard: Arc::new(guard),
    });
    let thread = std::thread::spawn(move || accept_loop(&listeners, &gate));
    Ok(Server { local, stop, conns, thread: Some(thread) })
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
                        std::thread::spawn(move || connection(&gate, stream, remote));
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        log(Level::Warn, format_args!("direct: accepting a connection failed: {e}"));
                        std::thread::sleep(ACCEPT_TICK);
                        break;
                    }
                }
            }
        }
    }
}

/// One connection, from accept to the end of its relay. It is registered for
/// shutdown while it runs, so a stopping listener can close it.
fn connection(gate: &Gate, stream: TcpStream, remote: SocketAddr) {
    let id = gate.next.fetch_add(1, Ordering::SeqCst);
    if let Ok(clone) = stream.try_clone() {
        lock(&gate.conns).insert(id, clone);
    }
    if gate.stop.load(Ordering::SeqCst) {
        let _ = stream.shutdown(std::net::Shutdown::Both);
    } else {
        session(gate, stream, remote);
    }
    lock(&gate.conns).remove(&id);
}

/// Handshake (which includes the device-key check), opener, daemon sockets,
/// then the relay.
fn session(gate: &Gate, tcp: TcpStream, remote: SocketAddr) {
    let _ = tcp.set_nodelay(true);
    // Accepted sockets may inherit the listener's non-blocking mode (BSD).
    let _ = tcp.set_nonblocking(false);
    let _ = tcp.set_read_timeout(Some(HANDSHAKE_WAIT));
    let _ = tcp.set_write_timeout(Some(crate::STALL_LIMIT));
    let conn = match ServerConnection::new(gate.config.clone()) {
        Ok(conn) => conn,
        Err(e) => {
            log(Level::Warn, format_args!("direct: refused {remote}: {e}"));
            return;
        }
    };
    let mut tls = StreamOwned::new(conn, tcp);
    // Nothing past this point is read from a peer that fails the handshake.
    if let Err(e) = tls.conn.complete_io(&mut tls.sock) {
        log(Level::Warn, format_args!("direct: refused {remote}: handshake: {e}"));
        return;
    }
    let device = match tls.conn.peer_certificates().and_then(|c| c.first()).and_then(|c| device_key(c.as_ref())) {
        Some(device) => device,
        None => {
            log(Level::Warn, format_args!("direct: refused {remote}: no device key"));
            return;
        }
    };
    let listed = match devices::load(&gate.data) {
        Ok(all) => all.devices.iter().any(|d| d.key == device),
        Err(_) => {
            log(Level::Warn, format_args!("direct: refused {remote}: authorized_devices can't be read"));
            return;
        }
    };
    if !listed {
        // Not admitted yet: the only thing this link may do is ask for admission.
        admit::run(&mut tls, remote.ip(), &device, &gate.data, &gate.keys_file, &gate.guard);
        let _ = tls.sock.shutdown(std::net::Shutdown::Both);
        return;
    }
    // The device is admitted: its first frame is our Hello. A client's connect()
    // waits for it, so a refused key shows up there rather than on a later read.
    if let Err(e) = write_hello(&mut tls) {
        log(Level::Warn, format_args!("direct: dropped {remote}: sending the hello: {e}"));
        return;
    }

    let mut head = [0u8; opener::LEN];
    let attempt = match tls.read_exact(&mut head).ok().and_then(|()| opener::parse(&head)) {
        Some((_, attempt)) => attempt,
        None => {
            log(Level::Warn, format_args!("direct: dropped {remote}: it did not start with an opener"));
            return;
        }
    };
    let _ = tls.sock.set_read_timeout(None);
    let _ = tls.sock.set_write_timeout(Some(crate::STALL_LIMIT));

    let target = &gate.target;
    let head = opener::encode(&opener::new_token(), attempt);
    let connect = |path: &Path| UnixStream::connect(path).and_then(|mut s| s.write_all(&head).map(|()| s));
    let (stdin, stdout, stderr) = match (connect(&target.stdin_socket), connect(&target.stdout_socket), connect(&target.stderr_socket)) {
        (Ok(a), Ok(b), Ok(c)) => (a, b, c),
        (a, b, c) => {
            let e = [a.err(), b.err(), c.err()].into_iter().flatten().next().expect("one connect failed");
            log(Level::Warn, format_args!("direct: dropped {remote}: connecting to the daemon's sockets: {e}"));
            return;
        }
    };
    // The daemon's log stream is not the device's: drained, so its writes never block.
    std::thread::spawn(move || {
        let _ = io::copy(&mut &stderr, &mut io::sink());
    });
    log(
        Level::Info,
        format_args!("direct: admitted device {} from {remote}; client {:x} (generation {})", device.fingerprint(), attempt.client, attempt.generation),
    );
    relay(tls, stdin, stdout);
    log(Level::Info, format_args!("direct: {} from {remote} disconnected", device.fingerprint()));
}

/// Copy between the TLS link and the daemon's stdin and stdout sockets until
/// either side ends. One thread polls both, since a rustls connection can't be
/// read and written from two threads at once without a lock held across I/O.
/// Plaintext already buffered in rustls (the first frame often arrives with the
/// opener) is moved on before each wait, since no socket event will announce it.
fn relay(mut tls: StreamOwned<ServerConnection, TcpStream>, mut stdin: UnixStream, mut stdout: UnixStream) {
    let tcp_fd = tls.sock.as_raw_fd();
    let out_fd = stdout.as_raw_fd();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        if flush(&mut tls).is_err() || !deliver_plaintext(&mut tls.conn, &mut stdin, &mut buf) {
            break;
        }
        let mut fds = [
            libc::pollfd { fd: tcp_fd, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: out_fd, events: libc::POLLIN, revents: 0 },
        ];
        if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if fds[0].revents != 0 {
            match tls.conn.read_tls(&mut tls.sock) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::Interrupted || e.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
            if tls.conn.process_new_packets().is_err() {
                break;
            }
        }
        if fds[1].revents != 0 {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tls.conn.writer().write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted || e.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }
    }
    let _ = tls.sock.shutdown(std::net::Shutdown::Both);
    let _ = stdin.shutdown(std::net::Shutdown::Both);
    let _ = stdout.shutdown(std::net::Shutdown::Both);
}

/// Write every plaintext byte rustls has buffered to the daemon's stdin.
/// `false` when the link is closed or the daemon's stdin is gone.
fn deliver_plaintext(conn: &mut ServerConnection, stdin: &mut UnixStream, buf: &mut [u8]) -> bool {
    loop {
        match conn.reader().read(buf) {
            Ok(0) => return false,
            Ok(n) => {
                if stdin.write_all(&buf[..n]).is_err() {
                    return false;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return true,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return false,
        }
    }
}

/// Send the Hello that opens every admitted link: this build's protocol
/// version, build and caps, as one hut-proto frame. The session is left empty:
/// this listener doesn't know the daemon's session nonce.
fn write_hello(tls: &mut StreamOwned<ServerConnection, TcpStream>) -> io::Result<()> {
    let hello = Hello {
        proto: PROTO_VERSION,
        build: env!("CARGO_PKG_VERSION").to_string(),
        caps: handlers::served_caps(),
        session: String::new(),
    };
    let env = Envelope { id: 0, responding_to: None, ack_id: None, payload: Some(Payload::Hello(hello)) };
    let frame = encode_frame(&env).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("{e:?}")))?;
    tls.write_all(&frame)?;
    tls.flush()
}

/// Send what the TLS engine has queued.
fn flush(tls: &mut StreamOwned<ServerConnection, TcpStream>) -> io::Result<()> {
    while tls.conn.wants_write() {
        tls.conn.write_tls(&mut tls.sock)?;
    }
    Ok(())
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------
// In the daemon
// ---------------------------------------------------------------------------

/// The `_conch._tcp` announce for a listener on `port`, keyed by the identity's
/// fingerprint. A failure is logged and the listener runs without it.
fn announce_listener(port: u16, data: &Path) -> Option<Announcer> {
    let fingerprint = match crate::identity::public_key(data) {
        Ok(key) => key.fingerprint().to_string(),
        Err(e) => {
            log(Level::Warn, format_args!("discovery: not announcing: {e}"));
            return None;
        }
    };
    let addrs = match crate::discovery::lan_addresses() {
        Ok(addrs) => addrs,
        Err(e) => {
            log(Level::Warn, format_args!("discovery: not announcing: {e}"));
            return None;
        }
    };
    match Announcer::start(port, &addrs, &fingerprint) {
        Ok(announcer) => {
            log(Level::Info, format_args!("discovery: announcing {} on port {port}", crate::discovery::SERVICE_TYPE));
            Some(announcer)
        }
        Err(e) => {
            log(Level::Warn, format_args!("discovery: not announcing: {e}"));
            None
        }
    }
}

/// Run the listener in the daemon whose sockets are `target`, for as long as
/// `remote.direct` is on, on a thread of its own. A loopback listener is for
/// the app on this machine, so only This Mac's daemon (`this_mac`) opens it:
/// one another device installed here over SSH would take its port.
pub fn run_in_daemon(target: Target, this_mac: bool) {
    let data = paths::data_dir(&PathEnv::from_process());
    std::thread::spawn(move || {
        // The listener and, while it is up, its `_conch._tcp` announce (CD16).
        let mut current: Option<(Settings, Server, Option<Announcer>)> = None;
        let mut next_try = Instant::now();
        let mut last_failure = String::new();
        loop {
            let mut setting = Settings::load(&data);
            setting.on &= this_mac || !setting.loopback;
            match &current {
                Some((serving, _, _)) if *serving == setting => {}
                Some(_) => {
                    current = None;
                    log(Level::Info, "direct: the listener is off");
                    next_try = Instant::now();
                }
                None if setting.on && Instant::now() >= next_try => match serve(&setting.binds(), &data, target.clone()) {
                    Ok(server) => {
                        let addrs: Vec<String> = server.local_addrs().iter().map(|a| a.to_string()).collect();
                        log(Level::Info, format_args!("direct: listening on {}", addrs.join(", ")));
                        last_failure.clear();
                        // A loopback listener is nobody else's to find.
                        let announce = if setting.loopback { None } else { announce_listener(setting.port, &data) };
                        current = Some((setting, server, announce));
                    }
                    Err(e) => {
                        let why = format!("can't listen: {e}");
                        if why != last_failure {
                            log(Level::Warn, format_args!("direct: the setting is on, but {why}; retrying every {RETRY:?}"));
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

// ---------------------------------------------------------------------------
// `conch-server direct on|off|status`
// ---------------------------------------------------------------------------

/// What `conch-server direct` was asked to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Command {
    On { port: Option<u16> },
    Off,
    Status,
}

/// Run `conch-server direct`: change the setting, then report it, as text or
/// as JSON (`{"direct":"on"|"loopback"|"off","port":N,"listens":[…],"settings":path}`).
pub fn cli(cmd: Command, json: bool) -> ExitCode {
    let data = paths::data_dir(&PathEnv::from_process());
    let mut setting = Settings::load(&data);
    let changed = match cmd {
        Command::On { port } => {
            setting.on = true;
            setting.loopback = false;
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
    let on = setting.value();
    if json {
        let report = serde_json::json!({
            "direct": on,
            "port": setting.port,
            "listens": setting.binds().map(|a| a.to_string()),
            "settings": data.join(SETTINGS_FILE),
        });
        println!("{report}");
    } else {
        let scope = if setting.loopback { "this machine only" } else { "all interfaces" };
        println!("direct: {on}, port {} ({scope})", setting.port);
    }
    ExitCode::SUCCESS
}
