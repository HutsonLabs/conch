// Loopback tests of the direct listener (direct/mod.rs): the PQ-only pair, the
// refusals, the identity pin, and the device-key check. The client here is a
// bare rustls client built the way a device must build one; hut-client's
// DirectTransport sends no device key yet (CD13, see mod.rs).

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use hut_proto::admission::AdmitMethod;
use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{Envelope, Payload};
use hut_proto::identity::IdentityInfo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::aws_lc_rs::kx_group::{X25519, X25519MLKEM768};
use rustls::crypto::{verify_tls13_signature, CryptoProvider, SupportedKxGroup};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::sign::CertifiedKey;
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};

use super::{serve, Server, ED25519_SPKI_PREFIX};
use crate::devices;
use crate::identity;
use crate::opener;
use crate::tailnet::Target;

/// The Ed25519 PKCS#8 wrapper for a 32-byte seed (RFC 8410), as the identity uses.
fn pkcs8_for(seed: &[u8; 32]) -> Vec<u8> {
    let mut der = vec![0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
    der.extend_from_slice(seed);
    der
}

/// A device: its seed (for the client's signing key) and its public key as the
/// raw-key SubjectPublicKeyInfo a device presents.
struct Device {
    seed: [u8; 32],
    spki: Vec<u8>,
    key: hut_proto::keys::PublicKey,
}

impl Device {
    fn new(seed: u8) -> Device {
        let seed = [seed; 32];
        let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let mut spki = ED25519_SPKI_PREFIX.to_vec();
        spki.extend_from_slice(ring::signature::KeyPair::public_key(&pair).as_ref());
        let key = hut_proto::keys::PublicKey::new(hut_proto::keys::Algorithm::Ed25519, spki[12..].to_vec()).unwrap();
        Device { seed, spki, key }
    }
}

/// Accepts exactly the pinned server certificate, as hut-client's verifier does.
#[derive(Debug)]
struct Pinned {
    pin: Vec<u8>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if !intermediates.is_empty() || end_entity.as_ref() != self.pin.as_slice() {
            return Err(rustls::Error::General("server key is not the pinned key".into()));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(m, c, d, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// A client config offering `kx` only, pinning `pin`, and presenting `device`
/// as its raw-key identity when given.
fn client_config(kx: Vec<&'static dyn SupportedKxGroup>, pin: Vec<u8>, device: Option<&Device>) -> Arc<ClientConfig> {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = kx;
    let provider = Arc::new(provider);
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned { pin, provider: provider.clone() }));
    let mut config = match device {
        None => builder.with_no_client_auth(),
        Some(d) => {
            let signer = provider.key_provider.load_private_key(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8_for(&d.seed)))).unwrap();
            let key = CertifiedKey::new(vec![CertificateDer::from(d.spki.clone())], signer);
            builder.with_client_cert_resolver(Arc::new(rustls::client::AlwaysResolvesClientRawPublicKeys::new(Arc::new(key))))
        }
    };
    config.alpn_protocols = vec![b"conch/1".to_vec()];
    Arc::new(config)
}

/// A stand-in daemon: three unix sockets. It echoes `len` bytes it reads on
/// the stdin socket back on the stdout socket, after checking each socket's
/// opener.
struct Fake {
    _dir: tempfile::TempDir,
    stdin: UnixListener,
    stdout: UnixListener,
    stderr: UnixListener,
}

impl Fake {
    fn new() -> Fake {
        let dir = tempfile::tempdir().unwrap();
        let bind = |name: &str| UnixListener::bind(dir.path().join(name)).unwrap();
        Fake { stdin: bind("in"), stdout: bind("out"), stderr: bind("err"), _dir: dir }
    }

    fn target(&self) -> Target {
        let at = |l: &UnixListener| l.local_addr().unwrap().as_pathname().unwrap().to_path_buf();
        Target { stdin_socket: at(&self.stdin), stdout_socket: at(&self.stdout), stderr_socket: at(&self.stderr) }
    }

    /// Accept the daemon's three connections, check the opener on each, then
    /// echo `len` bytes from stdin to stdout. Returns the openers' clients.
    fn echo_once(self, len: usize) -> JoinHandle<u64> {
        std::thread::spawn(move || {
            // Take the whole stand-in, TempDir included: a closure that only
            // used its sockets would drop the directory they live in.
            let this = self;
            let accept = |l: &UnixListener| {
                let (mut s, _) = l.accept().unwrap();
                s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
                let mut head = [0u8; opener::LEN];
                s.read_exact(&mut head).unwrap();
                let (_, attempt) = opener::parse(&head).expect("an opener on every daemon socket");
                (s, attempt)
            };
            let (mut stdin, attempt) = accept(&this.stdin);
            let (mut stdout, _) = accept(&this.stdout);
            let (_stderr, _) = accept(&this.stderr);
            let mut got = vec![0u8; len];
            stdin.read_exact(&mut got).unwrap();
            stdout.write_all(&got).unwrap();
            attempt.client
        })
    }
}

/// The server's pin: the certificate `identity --json` reports for `data`.
fn pin_of(data: &Path) -> Vec<u8> {
    let info: IdentityInfo = identity::info_with(data, vec![]).unwrap();
    info.cert_der().expect("the identity reports its certificate").unwrap()
}

fn frame() -> Vec<u8> {
    encode_frame(&Envelope { id: 1, ..Default::default() }).unwrap()
}

fn listen(data: &Path, fake: &Fake) -> Server {
    serve(&[SocketAddr::from(([127, 0, 0, 1], 0))], data, fake.target()).unwrap()
}

/// Connect, handshake, send an opener and `payload`. Returns the stream, or
/// the handshake's error.
fn connect(server: &Server, config: Arc<ClientConfig>, payload: &[u8]) -> io::Result<StreamOwned<ClientConnection, TcpStream>> {
    let addr = server.local_addrs()[0];
    let tcp = TcpStream::connect(addr)?;
    tcp.set_read_timeout(Some(Duration::from_secs(10)))?;
    let conn = ClientConnection::new(config, ServerName::IpAddress(addr.ip().into())).map_err(io::Error::other)?;
    let mut tls = StreamOwned::new(conn, tcp);
    tls.conn.complete_io(&mut tls.sock)?;
    tls.write_all(&opener::encode(&opener::new_token(), opener::Attempt { generation: 1, client: 7, fresh: true }))?;
    tls.write_all(payload)?;
    Ok(tls)
}

fn pq() -> Vec<&'static dyn SupportedKxGroup> {
    vec![X25519MLKEM768]
}

#[test]
fn a_listed_device_on_the_pq_only_pair_round_trips_a_frame() {
    let data = tempfile::tempdir().unwrap();
    let device = Device::new(1);
    devices::add(data.path(), device.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);
    let sent = frame();
    let daemon = fake.echo_once(sent.len());

    let config = client_config(pq(), pin_of(data.path()), Some(&device));
    let mut tls = connect(&server, config, &sent).expect("an admitted device connects");
    assert_eq!(tls.conn.negotiated_key_exchange_group().map(|g| g.name()), Some(X25519MLKEM768.name()));
    assert_eq!(tls.conn.peer_certificates().unwrap()[0].as_ref(), pin_of(data.path()).as_slice(), "the pin is the listener's certificate");

    // The listener's own Hello comes first, before anything relayed.
    let mut header = [0u8; 4];
    tls.read_exact(&mut header).expect("the listener's hello");
    let mut body = vec![0u8; u32::from_le_bytes(header) as usize];
    tls.read_exact(&mut body).expect("the listener's hello body");
    let mut decoder = FrameDecoder::new();
    decoder.push(&header);
    decoder.push(&body);
    let first = decoder.next_frame().unwrap().expect("the listener's hello comes first");
    assert!(matches!(first.payload, Some(Payload::Hello(_))), "the first frame is a Hello");

    let mut echoed = vec![0u8; sent.len()];
    tls.read_exact(&mut echoed).expect("the frame comes back");
    assert_eq!(echoed, sent);
    decoder.push(&echoed);
    assert_eq!(decoder.next_frame().unwrap().unwrap().id, 1, "a hut-proto frame, relayed");
    assert_eq!(daemon.join().unwrap(), 7, "the daemon saw the client's id from the opener");
}

#[test]
fn a_classical_only_client_is_refused_by_the_handshake() {
    let data = tempfile::tempdir().unwrap();
    let device = Device::new(2);
    devices::add(data.path(), device.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);

    let classical = vec![X25519 as &'static dyn SupportedKxGroup];
    let config = client_config(classical, pin_of(data.path()), Some(&device));
    assert!(connect(&server, config, b"").is_err(), "no X25519MLKEM768, no link");
    fake.stdin.set_nonblocking(true).unwrap();
    assert!(fake.stdin.accept().is_err(), "nothing was relayed to the daemon");
}

#[test]
fn an_unlisted_device_key_is_refused_before_any_frame_is_read() {
    let data = tempfile::tempdir().unwrap();
    let listed = Device::new(3);
    let unlisted = Device::new(4);
    devices::add(data.path(), listed.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);

    let config = client_config(pq(), pin_of(data.path()), Some(&unlisted));
    let sent = frame();
    // TLS 1.3 lets the client finish before the server checks its key, so the
    // refusal arrives as the connection ending, not as a failed connect.
    match connect(&server, config, &sent) {
        Err(_) => {}
        Ok(mut tls) => {
            let mut echoed = Vec::new();
            let _ = tls.read_to_end(&mut echoed);
            assert!(echoed.is_empty(), "no frame comes back to an unlisted device");
        }
    }
    fake.stdin.set_nonblocking(true).unwrap();
    assert!(fake.stdin.accept().is_err(), "the daemon was never connected to");
}

#[test]
fn a_device_revoked_after_admission_is_refused() {
    let data = tempfile::tempdir().unwrap();
    let device = Device::new(5);
    devices::add(data.path(), device.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    devices::revoke(data.path(), &device.key.fingerprint()).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);

    let config = client_config(pq(), pin_of(data.path()), Some(&device));
    let sent = frame();
    if let Ok(mut tls) = connect(&server, config, &sent) {
        let mut echoed = Vec::new();
        let _ = tls.read_to_end(&mut echoed);
        assert!(echoed.is_empty());
    }
    fake.stdin.set_nonblocking(true).unwrap();
    assert!(fake.stdin.accept().is_err());
}

#[test]
fn a_client_with_no_device_key_is_refused() {
    let data = tempfile::tempdir().unwrap();
    let device = Device::new(6);
    devices::add(data.path(), device.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);

    let config = client_config(pq(), pin_of(data.path()), None);
    let sent = frame();
    if let Ok(mut tls) = connect(&server, config, &sent) {
        let mut echoed = Vec::new();
        let _ = tls.read_to_end(&mut echoed);
        assert!(echoed.is_empty());
    }
    fake.stdin.set_nonblocking(true).unwrap();
    assert!(fake.stdin.accept().is_err());
}

#[test]
fn the_identity_json_certificate_is_the_one_the_listener_presents() {
    let data = tempfile::tempdir().unwrap();
    let device = Device::new(7);
    devices::add(data.path(), device.key.clone(), AdmitMethod::Key, "laptop", 1).unwrap();
    let fake = Fake::new();
    let server = listen(data.path(), &fake);

    // A pin from the JSON a device would read, not from the function.
    let json = identity::info_with(data.path(), vec![]).unwrap().to_json();
    let reported = IdentityInfo::from_json(&json).unwrap().cert_der().unwrap().unwrap();
    let config = client_config(pq(), reported.clone(), Some(&device));
    let tls = connect(&server, config, b"").expect("pinned to the JSON's certificate, the listener is reached");
    assert_eq!(tls.conn.peer_certificates().unwrap()[0].as_ref(), reported.as_slice());

    // A different pin, the wrong key's certificate, is refused.
    let other = tempfile::tempdir().unwrap();
    identity::public_key(other.path()).unwrap();
    let wrong = client_config(pq(), pin_of(other.path()), Some(&device));
    assert!(connect(&server, wrong, b"").is_err(), "a certificate for another identity is not the pin");
}

#[test]
fn settings_default_off_and_keep_the_other_keys() {
    use super::Settings;
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(Settings::load(dir.path()), Settings { on: false, port: 7488 });
    std::fs::write(dir.path().join(crate::tailnet::SETTINGS_FILE), r#"{"remote.tailnet":"on","other":1}"#).unwrap();
    Settings { on: true, port: 9100 }.save(dir.path()).unwrap();
    assert_eq!(Settings::load(dir.path()), Settings { on: true, port: 9100 });
    let text = std::fs::read_to_string(dir.path().join(crate::tailnet::SETTINGS_FILE)).unwrap();
    assert!(text.contains("\"remote.tailnet\"") && text.contains("\"other\""), "the tailnet setting is kept");
}

#[test]
fn a_listener_that_can_bind_nothing_fails() {
    let data = tempfile::tempdir().unwrap();
    let fake = Fake::new();
    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap();
    assert!(serve(&[port], data.path(), fake.target()).is_err(), "the port is taken");
}
