//! DirectTransport on loopback (#82, plan conch-direct §5 issue 13): the
//! parallel PQ-only dial, the pinned server key, and resume after a drop.
//!
//! The server here is a plain std thread running rustls with the same
//! PQ-only settings the spike used (tests/pq_tls_spike.rs in the app crate).
//! Each accepted connection answers one `ping` with `pong`, then closes
//! without close_notify, which is what a dropped link looks like.

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use hut_client::direct::{DeviceKey, DirectError, DirectSession, DirectStream, DirectTransport, ServerPin};
use hut_proto::admission::AdmitMethod;
use hut_proto::codec::encode_frame;
use hut_proto::envelope::{Envelope, Payload};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::keys::{Algorithm, PublicKey};
use conch_server::tailnet::Target;
use std::os::unix::net::UnixListener;
use rcgen::{CertificateParams, KeyPair};
use rustls::crypto::aws_lc_rs::kx_group::{X25519, X25519MLKEM768};
use rustls::crypto::{CryptoProvider, SupportedKxGroup};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::ServerConnection;
use rustls::{NamedGroup, ServerConfig, StreamOwned};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ALPN: &[u8] = b"conch/1";
const IO_TIMEOUT: Duration = Duration::from_secs(10);
/// Short, so a dead address costs the race little and the tests stay quick.
const TEST_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// A self-signed ECDSA P-256 certificate for "localhost": (DER, PKCS#8 key).
fn identity() -> (Vec<u8>, Vec<u8>) {
    let kp = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("generate key");
    let cert = CertificateParams::new(vec!["localhost".to_string()])
        .expect("cert params")
        .self_signed(&kp)
        .expect("self-sign");
    (cert.der().to_vec(), kp.serialize_der())
}

fn server_config(kx: Vec<&'static dyn SupportedKxGroup>, cert_der: &[u8], key: &[u8]) -> Arc<ServerConfig> {
    let provider = Arc::new(CryptoProvider {
        kx_groups: kx,
        ..rustls::crypto::aws_lc_rs::default_provider()
    });
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("tls1.3")
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert_der.to_vec())],
            PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.to_vec())),
        )
        .expect("server cert");
    cfg.alpn_protocols = vec![ALPN.to_vec()];
    Arc::new(cfg)
}

/// One hut-proto Hello frame, as the CD10 listener sends first once it admits a device.
fn hello_frame() -> Vec<u8> {
    let hello = Hello { proto: PROTO_VERSION, build: "test".into(), caps: Vec::new(), session: String::new() };
    let env = Envelope { id: 0, responding_to: None, ack_id: None, payload: Some(Payload::Hello(hello)) };
    encode_frame(&env).expect("a Hello encodes")
}

/// A server on `listener` that serves `conns` connections: send its Hello,
/// read `ping`, answer `pong`, drop the link. A failed handshake just moves on.
fn serve(listener: TcpListener, cfg: Arc<ServerConfig>, conns: usize) -> JoinHandle<()> {
    thread::spawn(move || {
        for _ in 0..conns {
            let Ok((tcp, _)) = listener.accept() else { return };
            let _ = tcp.set_read_timeout(Some(IO_TIMEOUT));
            let _ = tcp.set_write_timeout(Some(IO_TIMEOUT));
            let Ok(conn) = ServerConnection::new(cfg.clone()) else { continue };
            let mut tls = StreamOwned::new(conn, tcp);
            if tls.write_all(&hello_frame()).and_then(|()| tls.flush()).is_err() {
                continue;
            }
            let mut buf = [0u8; 4];
            if tls.read_exact(&mut buf).is_ok() && &buf == b"ping" {
                let _ = tls.write_all(b"pong");
                let _ = tls.flush();
            }
        }
    })
}

/// Loopback listener on an ephemeral port: (listener, port).
fn listen() -> (TcpListener, u16) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let port = listener.local_addr().expect("local addr").port();
    (listener, port)
}

const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
/// Another loopback address. Nothing listens on it, so a dial to it fails.
const OTHER_LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2));

/// One round trip over a link; true if the reply is `pong`.
async fn ping(stream: &mut DirectStream) -> bool {
    if stream.write_all(b"ping").await.is_err() || stream.flush().await.is_err() {
        return false;
    }
    let mut buf = [0u8; 4];
    stream.read_exact(&mut buf).await.is_ok() && &buf == b"pong"
}

#[tokio::test]
async fn pq_only_pinned_link_connects_and_round_trips() {
    let (cert, key) = identity();
    let (listener, port) = listen();
    let server = serve(listener, server_config(vec![X25519MLKEM768], &cert, &key), 1);

    let transport = DirectTransport::new(vec![LOOPBACK], port, ServerPin::from_cert_der(cert))
        .with_connect_timeout(TEST_CONNECT_TIMEOUT);
    let mut stream = transport.connect().await.expect("PQ-only pinned link");
    assert_eq!(stream.get_ref().1.negotiated_key_exchange_group().map(|g| g.name()), Some(NamedGroup::X25519MLKEM768));
    assert!(ping(&mut stream).await, "round trip failed");
    server.join().expect("server thread");
}

#[tokio::test]
async fn two_address_race_picks_the_reachable_one() {
    let (cert, key) = identity();
    let (listener, port) = listen();
    let server = serve(listener, server_config(vec![X25519MLKEM768], &cert, &key), 1);

    // The unreachable address is listed first, so the race has to pick the
    // second one rather than take the first.
    let transport = DirectTransport::new(vec![OTHER_LOOPBACK, LOOPBACK], port, ServerPin::from_cert_der(cert))
        .with_connect_timeout(TEST_CONNECT_TIMEOUT);
    let started = Instant::now();
    let stream = transport.connect().await.expect("the reachable address should win");
    assert!(started.elapsed() < TEST_CONNECT_TIMEOUT, "race waited for the dead address");
    let peer = stream.get_ref().0.peer_addr().expect("peer addr");
    assert_eq!(peer, SocketAddr::new(LOOPBACK, port));
    drop(stream);
    server.join().expect("server thread");
}

#[tokio::test]
async fn classical_only_peer_is_refused() {
    let (cert, key) = identity();
    let (listener, port) = listen();
    // The server offers only X25519: a classical peer.
    let server = serve(listener, server_config(vec![X25519], &cert, &key), 1);

    let transport = DirectTransport::new(vec![LOOPBACK], port, ServerPin::from_cert_der(cert))
        .with_connect_timeout(TEST_CONNECT_TIMEOUT);
    let err = transport.connect().await.expect_err("classical-only peer must be refused");
    assert_eq!(err, DirectError::NotPostQuantum);
    server.join().expect("server thread");
}

#[tokio::test]
async fn wrong_pinned_key_is_refused() {
    let (cert, key) = identity();
    let (other_cert, _) = identity();
    let (listener, port) = listen();
    let server = serve(listener, server_config(vec![X25519MLKEM768], &cert, &key), 1);

    // The client pins a different certificate than the one the server shows.
    let transport = DirectTransport::new(vec![LOOPBACK], port, ServerPin::from_cert_der(other_cert))
        .with_connect_timeout(TEST_CONNECT_TIMEOUT);
    let err = transport.connect().await.expect_err("unpinned server key must be refused");
    assert_eq!(err, DirectError::KeyMismatch);
    server.join().expect("server thread");
}

#[tokio::test]
async fn reconnects_after_the_link_drops() {
    let (cert, key) = identity();
    let (listener, port) = listen();
    // Two connections: the first is dropped by the server after one exchange,
    // the second is the resumed one.
    let server = serve(listener, server_config(vec![X25519MLKEM768], &cert, &key), 2);

    let transport = DirectTransport::new(vec![LOOPBACK], port, ServerPin::from_cert_der(cert))
        .with_connect_timeout(TEST_CONNECT_TIMEOUT);
    let mut session = DirectSession::open(transport).await.expect("first link");
    assert!(ping(session.stream()).await, "first round trip failed");

    // The server has closed the link: the next read fails or ends.
    let mut buf = [0u8; 1];
    let read = session.stream().read(&mut buf).await;
    assert!(matches!(read, Ok(0) | Err(_)), "expected the link to be gone, got {read:?}");

    session.resume().await.expect("resumed link");
    assert!(ping(session.stream()).await, "round trip after resume failed");
    server.join().expect("server thread");
}

#[tokio::test]
async fn no_known_address_is_its_own_error() {
    let (cert, _) = identity();
    let transport = DirectTransport::new(Vec::new(), 1, ServerPin::from_cert_der(cert));
    assert_eq!(transport.connect().await.expect_err("no addresses"), DirectError::NoAddresses);
}

#[test]
fn errors_speak_in_user_words_not_io_text() {
    let all = [
        DirectError::NoAddresses,
        DirectError::Unreachable,
        DirectError::Timeout,
        DirectError::NotPostQuantum,
        DirectError::KeyMismatch,
        DirectError::NotAllowed,
        DirectError::Handshake,
    ];
    for e in all {
        let words = e.to_string();
        assert!(!words.is_empty());
        assert!(!words.contains("os error"), "raw io text in {words:?}");
        assert!(!words.contains("rustls"), "raw TLS text in {words:?}");
        assert!(!words.contains("Error"), "raw error text in {words:?}");
    }
}

// ---------------------------------------------------------------------------
// The CD10 listener (conch-server's `direct::serve`), with the device-key check.
// conch-server is already a dev-dependency here, so these use its public API
// directly rather than a stand-in.
// ---------------------------------------------------------------------------

/// A running CD10 listener over a temp data dir, with `listed` admitted, and
/// the daemon sockets it would relay into. The sockets are bound so a relay
/// has somewhere to go; nothing here accepts on them.
struct Cd10 {
    _dir: tempfile::TempDir,
    _daemon: [UnixListener; 3],
    server: conch_server::direct::Server,
    pin: Vec<u8>,
}

impl Cd10 {
    fn start(listed: &[DeviceKey]) -> Cd10 {
        let dir = tempfile::tempdir().expect("temp dir");
        let data = dir.path();
        for device in listed {
            let key = PublicKey::new(Algorithm::Ed25519, device.public_key().to_vec()).expect("an Ed25519 key");
            conch_server::devices::add(data, key, AdmitMethod::Key, "laptop", 1).expect("admit device");
        }
        let daemon = ["stdin", "stdout", "stderr"].map(|n| UnixListener::bind(data.join(n)).expect("daemon socket"));
        let at = |n: &str| data.join(n);
        let target = Target { stdin_socket: at("stdin"), stdout_socket: at("stdout"), stderr_socket: at("stderr") };
        let pin = conch_server::identity::info_with(data, Vec::new())
            .expect("the identity")
            .cert_der()
            .expect("the identity has a certificate")
            .expect("the certificate is base64 DER");
        let server = conch_server::direct::serve(&[SocketAddr::new(LOOPBACK, 0)], data, target).expect("CD10 listener");
        Cd10 { _dir: dir, _daemon: daemon, server, pin }
    }

    fn port(&self) -> u16 {
        self.server.local_addrs()[0].port()
    }

    fn transport(&self, device: Option<&DeviceKey>) -> DirectTransport {
        let transport = DirectTransport::new(vec![LOOPBACK], self.port(), ServerPin::from_cert_der(self.pin.clone()))
            .with_connect_timeout(TEST_CONNECT_TIMEOUT);
        match device {
            Some(key) => transport.with_device_key(key),
            None => transport,
        }
    }
}

#[tokio::test]
async fn a_listed_device_key_connects_to_the_cd10_listener() {
    let device = DeviceKey::from_seed([11; 32]);
    let listener = Cd10::start(std::slice::from_ref(&device));

    let stream = listener.transport(Some(&device)).connect().await.expect("an admitted device connects");
    assert_eq!(stream.get_ref().1.negotiated_key_exchange_group().map(|g| g.name()), Some(NamedGroup::X25519MLKEM768));
}

#[tokio::test]
async fn an_unlisted_device_key_is_refused_by_the_cd10_listener() {
    let listed = DeviceKey::from_seed([21; 32]);
    let unlisted = DeviceKey::from_seed([22; 32]);
    let listener = Cd10::start(std::slice::from_ref(&listed));

    // TLS 1.3 lets the client finish before the listener checks its key; the
    // listener sends no Hello for a refused key, so connect() is the error.
    let err = listener.transport(Some(&unlisted)).connect().await.expect_err("an unlisted device must not connect");
    assert_eq!(err, DirectError::NotAllowed);
    assert_user_words(&err.to_string());
}

#[tokio::test]
async fn a_device_key_is_not_presented_unless_given() {
    let device = DeviceKey::from_seed([31; 32]);
    let listener = Cd10::start(std::slice::from_ref(&device));

    // No device key: the listener requires one, so connect() is an error. The
    // handshake alert for a missing certificate looks like the classical
    // refusal, so the category is not asserted here, only that it is an error in user words.
    let err = listener.transport(None).connect().await.expect_err("a keyless client must not connect");
    assert_user_words(&err.to_string());
}

#[test]
fn device_key_debug_never_prints_the_seed() {
    let key = DeviceKey::from_seed([41; 32]);
    let shown = format!("{key:?}");
    assert_eq!(shown, "DeviceKey(<redacted>)");
    assert!(!shown.contains("41"));
}

fn assert_user_words(words: &str) {
    assert!(!words.is_empty());
    assert!(!words.contains("os error"), "raw io text in {words:?}");
    assert!(!words.contains("rustls"), "raw TLS text in {words:?}");
    assert!(!words.contains("Error"), "raw error text in {words:?}");
}
