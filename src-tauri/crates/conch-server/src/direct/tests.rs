// Loopback tests of the direct listener (direct/mod.rs): the PQ-only pair, the
// refusals, the identity pin, the device-key check, and admission by account
// key (direct/admit.rs, CD11) and by account password (CD12, direct/password.rs).
// The client here is a bare rustls client built
// the way a device must build one; hut-client's DirectTransport sends no device
// key yet (CD13, see mod.rs), so admission tests drive the device side by hand.

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use hut_proto::admission::{
    encode_message, key_message, AdmitChallenge, AdmitChoice, AdmitKeyProof, AdmitMethod, AdmitPassword, AdmitResult, MessageDecoder,
    EXPORTER_LABEL, EXPORTER_LEN,
};
use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{Envelope, Payload};
use hut_proto::identity::IdentityInfo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::aws_lc_rs::kx_group::{X25519, X25519MLKEM768};
use rustls::crypto::{verify_tls13_signature, CryptoProvider, SupportedKxGroup};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::sign::CertifiedKey;
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};

use super::password::{AccountCheck, Guard, Unavailable};
use super::{serve, serve_with, serve_with_guard, Server, ED25519_SPKI_PREFIX};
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
    let mut tls = handshake(&server, config).expect("the handshake proves the key");
    // An unlisted key may only ask for admission: it gets a challenge, and the
    // daemon is never connected to.
    let challenge: AdmitChallenge = read_message(&mut tls);
    assert_eq!(challenge.methods, ["key", "password"]);
    tls.write_all(&frame()).unwrap();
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
    let mut tls = handshake(&server, config).expect("the handshake proves the key");
    let challenge: AdmitChallenge = read_message(&mut tls);
    assert_eq!(challenge.methods, ["key", "password"], "a revoked key is unlisted, so it may only ask for admission");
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
    assert_eq!(Settings::load(dir.path()), Settings { on: false, loopback: false, port: 7488 });
    std::fs::write(dir.path().join(crate::tailnet::SETTINGS_FILE), r#"{"remote.tailnet":"on","other":1}"#).unwrap();
    Settings { on: true, loopback: false, port: 9100 }.save(dir.path()).unwrap();
    assert_eq!(Settings::load(dir.path()), Settings { on: true, loopback: false, port: 9100 });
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

// ---------------------------------------------------------------------------
// Admission by host-account key (CD11)
// ---------------------------------------------------------------------------

/// An account key: its ring pair (the signer), and its public key.
struct Account {
    pair: ring::signature::Ed25519KeyPair,
    key: hut_proto::keys::PublicKey,
}

impl Account {
    fn new(seed: u8) -> Account {
        let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let key = hut_proto::keys::PublicKey::new(hut_proto::keys::Algorithm::Ed25519, ring::signature::KeyPair::public_key(&pair).as_ref().to_vec()).unwrap();
        Account { pair, key }
    }

    /// The account's ed25519 signature over `message`.
    fn sign(&self, message: &[u8]) -> Vec<u8> {
        self.pair.sign(message).as_ref().to_vec()
    }

    /// An authorized_keys line for this key, with `options` before it (may be empty).
    fn line(&self, options: &str) -> String {
        let mut wire = Vec::new();
        for field in [&b"ssh-ed25519"[..], self.key.bytes()] {
            wire.extend_from_slice(&(field.len() as u32).to_be_bytes());
            wire.extend_from_slice(field);
        }
        use base64::Engine as _;
        let blob = base64::engine::general_purpose::STANDARD.encode(wire);
        if options.is_empty() { format!("ssh-ed25519 {blob} account\n") } else { format!("{options} ssh-ed25519 {blob} account\n") }
    }
}

/// An authorized_keys file in a temp dir, holding `text`.
fn keys_file(text: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("authorized_keys");
    std::fs::write(&path, text).unwrap();
    (dir, path)
}

fn listen_with_keys(data: &Path, fake: &Fake, keys: std::path::PathBuf) -> Server {
    serve_with(&[SocketAddr::from(([127, 0, 0, 1], 0))], data, fake.target(), keys).unwrap()
}

/// The TLS handshake alone, as a device with `config` makes it. Nothing is written.
fn handshake(server: &Server, config: Arc<ClientConfig>) -> io::Result<StreamOwned<ClientConnection, TcpStream>> {
    let addr = server.local_addrs()[0];
    let tcp = TcpStream::connect(addr)?;
    tcp.set_read_timeout(Some(Duration::from_secs(10)))?;
    let conn = ClientConnection::new(config, ServerName::IpAddress(addr.ip().into())).map_err(io::Error::other)?;
    let mut tls = StreamOwned::new(conn, tcp);
    tls.conn.complete_io(&mut tls.sock)?;
    Ok(tls)
}

/// The next length-delimited message the server sends.
fn read_message<M: prost::Message + Default>(tls: &mut StreamOwned<ClientConnection, TcpStream>) -> M {
    let mut decoder = MessageDecoder::new(4096);
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(message) = decoder.next_message::<M>().expect("a well-formed message") {
            return message;
        }
        let n = tls.read(&mut chunk).expect("the server sends a message");
        assert!(n > 0, "the server closed the link before a message");
        decoder.push(&chunk[..n]);
    }
}

/// The device side of admission on `tls`: take the challenge, prove `claimed`
/// with `sign` over this session's exporter, and return the proof's bytes and
/// the server's answer.
fn prove(tls: &mut StreamOwned<ClientConnection, TcpStream>, claimed: &hut_proto::keys::PublicKey, sign: impl Fn(&[u8]) -> Vec<u8>) -> (Vec<u8>, AdmitResult) {
    let challenge: AdmitChallenge = read_message(tls);
    tls.write_all(&encode_message(&AdmitChoice { method: "key".into() })).unwrap();
    let mut exporter = [0u8; EXPORTER_LEN];
    tls.conn.export_keying_material(&mut exporter[..], EXPORTER_LABEL, None).unwrap();
    let proof = AdmitKeyProof { key: claimed.to_string(), signature: sign(&key_message(&challenge.nonce, &exporter)) };
    let bytes = encode_message(&proof);
    tls.write_all(&bytes).unwrap();
    let result: AdmitResult = read_message(tls);
    (bytes, result)
}

#[test]
fn a_device_admitted_by_a_listed_account_key_is_recorded_and_connects_on_the_device_key_path() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = keys_file(&Account::new(40).line(""));
    let account = Account::new(40);
    let device = Device::new(41);
    let fake = Fake::new();
    let server = listen_with_keys(data.path(), &fake, keys);

    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&device))).unwrap();
    let (_, result) = prove(&mut tls, &account.key, |m| account.sign(m));
    assert!(result.admitted, "a listed account key admits the device: {result:?}");
    let listed = devices::list(data.path()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].key, device.key);
    assert_eq!(listed[0].how, AdmitMethod::Key);

    // Now the device connects on the device-key path, and its frame is relayed.
    let sent = frame();
    let daemon = fake.echo_once(sent.len());
    let mut link = connect(&server, client_config(pq(), pin_of(data.path()), Some(&device)), &sent).expect("admitted device connects");
    // A listed device gets the listener's Hello first (CD13); skip it.
    let mut header = [0u8; 4];
    link.read_exact(&mut header).expect("the listener's hello");
    let mut body = vec![0u8; u32::from_le_bytes(header) as usize];
    link.read_exact(&mut body).expect("the listener's hello body");
    let mut echoed = vec![0u8; sent.len()];
    link.read_exact(&mut echoed).expect("the frame comes back");
    assert_eq!(echoed, sent);
    daemon.join().unwrap();
}

#[test]
fn a_proof_signed_by_the_wrong_key_is_refused() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = keys_file(&Account::new(42).line(""));
    let listed = Account::new(42);
    let other = Account::new(43);
    let device = Device::new(44);
    let fake = Fake::new();
    let server = listen_with_keys(data.path(), &fake, keys);

    // Claims the listed key, signed by another: the signature does not verify.
    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&device))).unwrap();
    let (_, result) = prove(&mut tls, &listed.key, |m| other.sign(m));
    assert!(!result.admitted);
    assert_eq!(result.reason, "bad_signature");

    // Signed by a key the account does not list: refused as unknown.
    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&device))).unwrap();
    let (_, result) = prove(&mut tls, &other.key, |m| other.sign(m));
    assert!(!result.admitted);
    assert_eq!(result.reason, "unknown_key");

    assert!(devices::list(data.path()).unwrap().is_empty(), "nothing was admitted");
}

#[test]
fn a_listed_key_with_a_command_option_is_refused_for_admission() {
    let data = tempfile::tempdir().unwrap();
    let account = Account::new(45);
    let (_keys_dir, keys) = keys_file(&account.line(r#"command="/bin/true""#));
    let device = Device::new(46);
    let fake = Fake::new();
    let server = listen_with_keys(data.path(), &fake, keys);

    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&device))).unwrap();
    let (_, result) = prove(&mut tls, &account.key, |m| account.sign(m));
    assert!(!result.admitted, "a command= key is not a login");
    assert_eq!(result.reason, "unknown_key");
    assert!(devices::list(data.path()).unwrap().is_empty());
}

#[test]
fn a_proof_replayed_on_another_session_is_refused() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = keys_file(&Account::new(47).line(""));
    let account = Account::new(47);
    let first = Device::new(48);
    let second = Device::new(49);
    let fake = Fake::new();
    let server = listen_with_keys(data.path(), &fake, keys);

    // Session one: a valid proof, admitted. Its bytes are kept.
    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&first))).unwrap();
    let (captured, result) = prove(&mut tls, &account.key, |m| account.sign(m));
    assert!(result.admitted);

    // Session two, another device: the captured proof signed the first session's
    // exporter and nonce, so it fails here.
    let mut tls = handshake(&server, client_config(pq(), pin_of(data.path()), Some(&second))).unwrap();
    let _challenge: AdmitChallenge = read_message(&mut tls);
    tls.write_all(&encode_message(&AdmitChoice { method: "key".into() })).unwrap();
    tls.write_all(&captured).unwrap();
    let result: AdmitResult = read_message(&mut tls);
    assert!(!result.admitted);
    assert_eq!(result.reason, "bad_signature");
    let listed: Vec<_> = devices::list(data.path()).unwrap().into_iter().map(|d| d.key).collect();
    assert_eq!(listed, vec![first.key.clone()], "only the first device was admitted");
}

// ---------------------------------------------------------------------------
// Admission by account password (CD12, #81)
// ---------------------------------------------------------------------------

/// The account the fake host runs as, and its password.
const HOST_ACCOUNT: &str = "conch-host";
const HOST_PASSWORD: &str = "correct-horse-battery-staple";

/// An OS check that knows one account and password, and counts its calls.
struct Checker {
    calls: Arc<std::sync::atomic::AtomicUsize>,
    available: bool,
}

impl AccountCheck for Checker {
    fn verify(&self, account: &str, password: &str) -> Result<bool, Unavailable> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if !self.available {
            return Err(Unavailable(3));
        }
        Ok(account == HOST_ACCOUNT && password == HOST_PASSWORD)
    }
}

fn listen_with_guard(data: &Path, fake: &Fake, keys: std::path::PathBuf, checker: Checker) -> Server {
    let guard = Guard::new(HOST_ACCOUNT.into(), Box::new(checker));
    serve_with_guard(&[SocketAddr::from(([127, 0, 0, 1], 0))], data, fake.target(), keys, guard).unwrap()
}

/// The device side of password admission on a fresh link: take the challenge,
/// name the method, send `account` and `password`, and read the answer.
fn admit_with_password(server: &Server, data: &Path, device: &Device, account: &str, password: &str) -> AdmitResult {
    let mut tls = handshake(server, client_config(pq(), pin_of(data), Some(device))).unwrap();
    let challenge: AdmitChallenge = read_message(&mut tls);
    assert_eq!(challenge.methods, vec!["key".to_string(), "password".to_string()], "the host offers both methods");
    tls.write_all(&encode_message(&AdmitChoice { method: "password".into() })).unwrap();
    let proof = AdmitPassword { account: account.into(), password: password.into() };
    tls.write_all(&encode_message(&proof)).unwrap();
    read_message(&mut tls)
}

fn no_keys() -> (tempfile::TempDir, std::path::PathBuf) {
    keys_file("")
}

#[test]
fn a_wrong_password_is_refused_and_nothing_is_admitted() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = no_keys();
    let device = Device::new(60);
    let fake = Fake::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server = listen_with_guard(data.path(), &fake, keys, Checker { calls: calls.clone(), available: true });

    let result = admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, "not-the-password");
    assert!(!result.admitted);
    assert_eq!(result.reason, "bad_password");
    assert!(result.host_fingerprint.is_empty(), "a refusal names no host");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1, "the password was checked once");
    assert!(devices::list(data.path()).unwrap().is_empty(), "nothing was admitted");

    // Another account name, even with the right password, is not this host's login.
    let result = admit_with_password(&server, data.path(), &device, "someone-else", HOST_PASSWORD);
    assert_eq!(result.reason, "bad_password");
    assert!(devices::list(data.path()).unwrap().is_empty());
}

#[test]
fn the_right_password_admits_the_device_by_password_and_names_the_host() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = no_keys();
    let device = Device::new(61);
    let fake = Fake::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server = listen_with_guard(data.path(), &fake, keys, Checker { calls, available: true });

    let result = admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, HOST_PASSWORD);
    assert!(result.admitted, "the right password admits: {result:?}");
    let host = identity::public_key(data.path()).unwrap().fingerprint().to_string();
    assert_eq!(result.host_fingerprint, host, "the host's identity fingerprint is in the result, for CD14");
    let listed = devices::list(data.path()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].key, device.key);
    assert_eq!(listed[0].how, AdmitMethod::Password);
}

#[test]
fn five_failures_lock_the_device_and_the_right_password_is_then_refused_unchecked() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = no_keys();
    let device = Device::new(62);
    let fake = Fake::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server = listen_with_guard(data.path(), &fake, keys, Checker { calls: calls.clone(), available: true });

    for attempt in 1..=super::password::MAX_FAILURES {
        let result = admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, "wrong");
        assert_eq!(result.reason, "bad_password", "failure {attempt} is refused as a bad password");
    }
    let before = calls.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(before, super::password::MAX_FAILURES as usize);

    let result = admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, HOST_PASSWORD);
    assert!(!result.admitted, "locked: even the right password is refused");
    assert_eq!(result.reason, "rate_limited");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), before, "a locked device's password is not checked");
    assert!(devices::list(data.path()).unwrap().is_empty());

    // Another device key is not locked by this one.
    let other = Device::new(63);
    let result = admit_with_password(&server, data.path(), &other, HOST_ACCOUNT, HOST_PASSWORD);
    assert!(result.admitted, "a different device key is not locked out");
}

#[test]
fn a_password_is_not_stored_anywhere_in_the_data_or_keys_files() {
    let data = tempfile::tempdir().unwrap();
    let (keys_dir, keys) = no_keys();
    let device = Device::new(64);
    let fake = Fake::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server = listen_with_guard(data.path(), &fake, keys.clone(), Checker { calls, available: true });
    assert!(admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, HOST_PASSWORD).admitted);

    let mut stack = vec![data.path().to_path_buf(), keys_dir.path().to_path_buf()];
    let mut seen = 0;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            seen += 1;
            let bytes = std::fs::read(&path).unwrap();
            assert!(!bytes.windows(HOST_PASSWORD.len()).any(|w| w == HOST_PASSWORD.as_bytes()), "{} holds the password", path.display());
        }
    }
    assert!(seen >= 1, "the admission wrote a file to check");
}

#[test]
fn an_unavailable_account_check_refuses_without_counting_a_failure() {
    let data = tempfile::tempdir().unwrap();
    let (_keys_dir, keys) = no_keys();
    let device = Device::new(65);
    let fake = Fake::new();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server = listen_with_guard(data.path(), &fake, keys, Checker { calls, available: false });
    for _ in 0..(super::password::MAX_FAILURES + 1) {
        let result = admit_with_password(&server, data.path(), &device, HOST_ACCOUNT, HOST_PASSWORD);
        assert_eq!(result.reason, "method_not_allowed", "the host cannot check; the device is not locked");
    }
    assert!(devices::list(data.path()).unwrap().is_empty());
}

