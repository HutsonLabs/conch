//! Spike for issue #70 (plan conch-direct, §3 D2 and §5 issue 1): rustls 0.23
//! with the aws-lc-rs provider, TLS 1.3 only, key exchange `X25519MLKEM768`
//! only, and pinned keys on both ends.
//!
//! Test only. Nothing here is wired into a listener or a client; production
//! listener behaviour is unchanged.
//!
//! What the tests pin down, for both pinning modes (`PinMode`):
//! - A PQ-only server and a PQ-only client on loopback complete a TLS 1.3
//!   handshake, exchange bytes, and both report `X25519MLKEM768` as the
//!   negotiated group.
//! - A classical-only peer (`X25519` only) is refused by a PQ-only peer, in
//!   both directions.
//! - A server key that is not the client's pin is refused by the client.
//! - A client key that is not the server's pin is refused by the server.
//!
//! DECISION (plan §3 D2, issue 1): pin pinned self-signed certificates, not raw
//! public keys. Both modes pass the same tests, so the choice rests on what
//! rustls supports cleanly. `PinMode::SelfSignedCert` pins the full DER of a
//! self-signed certificate (rcgen, ECDSA P-256) by byte equality.
//! `PinMode::RawPublicKey` (RFC 7250) also works on rustls 0.23.43, but the
//! verifier must handle SPKI signatures itself and it is the less-trodden path,
//! so it stays a fallback. Both modes pin by exact byte equality and verify
//! the CertificateVerify signature with the pinned key. No CA or name check.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use rcgen::{CertificateParams, KeyPair};
use rustls::client::danger::{ServerCertVerified, ServerCertVerifier};
use rustls::crypto::aws_lc_rs::{self, kx_group::X25519MLKEM768};
use rustls::crypto::{
    verify_tls12_signature, verify_tls13_signature, verify_tls13_signature_with_raw_key,
    CryptoProvider, SupportedKxGroup, WebPkiSupportedAlgorithms,
};
use rustls::pki_types::{
    CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer,
    UnixTime,
};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::{AlwaysResolvesServerRawPublicKeys, ServerConnection};
use rustls::sign::CertifiedKey;
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, DistinguishedName, NamedGroup,
    ServerConfig, SignatureScheme, StreamOwned,
};

const ALPN: &[u8] = b"conch/1";
const TIMEOUT: Duration = Duration::from_secs(10);

/// How keys are pinned. Both are checked by exact byte equality against the
/// pin, and both verify the CertificateVerify signature with the pinned key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PinMode {
    /// The pin is the full DER of a self-signed X.509 certificate.
    SelfSignedCert,
    /// The pin is the SubjectPublicKeyInfo (RFC 7250 raw public key).
    RawPublicKey,
}

const ALL_MODES: [PinMode; 2] = [PinMode::SelfSignedCert, PinMode::RawPublicKey];

/// One peer's identity: a fresh ECDSA P-256 key and its self-signed cert.
struct Identity {
    cert_der: Vec<u8>,
    spki_der: Vec<u8>,
    key_pkcs8: Vec<u8>,
}

impl Identity {
    fn new() -> Self {
        let kp = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).expect("generate key");
        let cert = CertificateParams::new(vec!["localhost".to_string()])
            .expect("cert params")
            .self_signed(&kp)
            .expect("self-sign");
        Identity {
            cert_der: cert.der().to_vec(),
            spki_der: p256_spki(kp.public_key_raw()),
            key_pkcs8: kp.serialize_der(),
        }
    }

    /// What a peer pins for this identity in the given mode.
    fn pin(&self, mode: PinMode) -> Vec<u8> {
        match mode {
            PinMode::SelfSignedCert => self.cert_der.clone(),
            PinMode::RawPublicKey => self.spki_der.clone(),
        }
    }

    fn key(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_pkcs8.clone()))
    }

    fn signer(&self) -> Arc<dyn rustls::sign::SigningKey> {
        rustls::crypto::aws_lc_rs::sign::any_supported_type(&self.key()).expect("signing key")
    }
}

/// SubjectPublicKeyInfo for an uncompressed P-256 point (rcgen gives the bare point) (65 bytes, `0x04 || x || y`).
fn p256_spki(raw: &[u8]) -> Vec<u8> {
    assert_eq!(raw.len(), 65, "expected an uncompressed P-256 point");
    assert_eq!(raw[0], 0x04, "expected an uncompressed P-256 point");
    let mut out = vec![
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
        0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ];
    out.extend_from_slice(raw);
    out
}

/// A provider restricted to the given key-exchange groups, TLS 1.3 only.
fn provider(kx: Vec<&'static dyn SupportedKxGroup>) -> Arc<CryptoProvider> {
    Arc::new(CryptoProvider {
        kx_groups: kx,
        ..aws_lc_rs::default_provider()
    })
}

fn pq_only() -> Vec<&'static dyn SupportedKxGroup> {
    vec![X25519MLKEM768]
}

fn classical_only() -> Vec<&'static dyn SupportedKxGroup> {
    vec![aws_lc_rs::kx_group::X25519]
}

/// Pins the server's key on the client side.
#[derive(Debug)]
struct PinnedServer {
    pin: Vec<u8>,
    mode: PinMode,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedServer {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if !intermediates.is_empty() || end_entity.as_ref() != self.pin.as_slice() {
            return Err(rustls::Error::General(
                "server key is not the pinned key".into(),
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        verify_signature_for(
            self.mode,
            &self.provider.signature_verification_algorithms,
            message,
            cert,
            dss,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        self.mode == PinMode::RawPublicKey
    }
}

/// Pins the client's key on the server side.
#[derive(Debug)]
struct PinnedClient {
    pin: Vec<u8>,
    mode: PinMode,
    provider: Arc<CryptoProvider>,
}

impl ClientCertVerifier for PinnedClient {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        if !intermediates.is_empty() || end_entity.as_ref() != self.pin.as_slice() {
            return Err(rustls::Error::General(
                "client key is not the pinned key".into(),
            ));
        }
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        verify_signature_for(
            self.mode,
            &self.provider.signature_verification_algorithms,
            message,
            cert,
            dss,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        self.mode == PinMode::RawPublicKey
    }
}

/// CertificateVerify check. In raw-key mode the presented bytes are an SPKI,
/// not a certificate, so rustls' raw-key helper is the right one.
fn verify_signature_for(
    mode: PinMode,
    algs: &WebPkiSupportedAlgorithms,
    message: &[u8],
    cert: &CertificateDer<'_>,
    dss: &DigitallySignedStruct,
) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
    match mode {
        PinMode::SelfSignedCert => verify_tls13_signature(message, cert, dss, algs),
        PinMode::RawPublicKey => {
            let spki = SubjectPublicKeyInfoDer::from(cert.as_ref());
            verify_tls13_signature_with_raw_key(message, &spki, dss, algs)
        }
    }
}

/// `server_pin`: the client pins this server key. `client_pin`: the server
/// requires a client key with this pin (None: no client auth).
fn server_config(
    kx: Vec<&'static dyn SupportedKxGroup>,
    id: &Identity,
    mode: PinMode,
    client_pin: Option<Vec<u8>>,
) -> Arc<ServerConfig> {
    let p = provider(kx);
    let b = ServerConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("tls1.3");
    let b = match client_pin {
        Some(pin) => b.with_client_cert_verifier(Arc::new(PinnedClient {
            pin,
            mode,
            provider: p.clone(),
        })),
        None => b.with_no_client_auth(),
    };
    let mut cfg = match mode {
        PinMode::SelfSignedCert => b
            .with_single_cert(vec![CertificateDer::from(id.cert_der.clone())], id.key())
            .expect("server cert"),
        PinMode::RawPublicKey => {
            b.with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(Arc::new(
                CertifiedKey::new(vec![CertificateDer::from(id.spki_der.clone())], id.signer()),
            ))))
        }
    };
    cfg.alpn_protocols = vec![ALPN.to_vec()];
    Arc::new(cfg)
}

/// `server_pin`: the server key this client accepts. `client_id`: the client's
/// own identity, presented when the server asks for it.
fn client_config(
    kx: Vec<&'static dyn SupportedKxGroup>,
    server_pin: Vec<u8>,
    client_id: &Identity,
    mode: PinMode,
) -> Arc<ClientConfig> {
    let p = provider(kx);
    let b = ClientConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("tls1.3")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedServer {
            pin: server_pin,
            mode,
            provider: p.clone(),
        }));
    let mut cfg = match mode {
        PinMode::SelfSignedCert => b
            .with_client_auth_cert(
                vec![CertificateDer::from(client_id.cert_der.clone())],
                client_id.key(),
            )
            .expect("client cert"),
        PinMode::RawPublicKey => b.with_client_cert_resolver(Arc::new(
            rustls::client::AlwaysResolvesClientRawPublicKeys::new(Arc::new(CertifiedKey::new(
                vec![CertificateDer::from(client_id.spki_der.clone())],
                client_id.signer(),
            ))),
        )),
    };
    cfg.alpn_protocols = vec![ALPN.to_vec()];
    Arc::new(cfg)
}

#[derive(Debug)]
struct Outcome {
    client: Result<NamedGroup, String>,
    server: Result<NamedGroup, String>,
}

impl Outcome {
    fn accepted(&self) -> bool {
        self.client.is_ok() && self.server.is_ok()
    }
}

fn negotiated<T>(conn: &rustls::ConnectionCommon<T>) -> Result<NamedGroup, String> {
    conn.negotiated_key_exchange_group()
        .map(|g| g.name())
        .ok_or_else(|| "no key exchange group negotiated".to_string())
}

/// Runs one loopback handshake. A round trip (`ping`/`pong`) is required so the
/// client only counts as connected once the server has accepted the handshake,
/// including any client certificate check.
fn run(server_cfg: Arc<ServerConfig>, client_cfg: Arc<ClientConfig>) -> Outcome {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");

    let server = thread::spawn(move || -> Result<NamedGroup, String> {
        let (tcp, _) = listener.accept().map_err(|e| e.to_string())?;
        tcp.set_read_timeout(Some(TIMEOUT))
            .map_err(|e| e.to_string())?;
        tcp.set_write_timeout(Some(TIMEOUT))
            .map_err(|e| e.to_string())?;
        let conn = ServerConnection::new(server_cfg).map_err(|e| e.to_string())?;
        let mut tls = StreamOwned::new(conn, tcp);
        let mut buf = [0u8; 4];
        tls.read_exact(&mut buf).map_err(|e| e.to_string())?;
        if &buf != b"ping" {
            return Err("unexpected request".into());
        }
        tls.write_all(b"pong").map_err(|e| e.to_string())?;
        tls.flush().map_err(|e| e.to_string())?;
        negotiated(&tls.conn)
    });

    let client = (|| -> Result<NamedGroup, String> {
        let tcp = TcpStream::connect(addr).map_err(|e| e.to_string())?;
        tcp.set_read_timeout(Some(TIMEOUT))
            .map_err(|e| e.to_string())?;
        tcp.set_write_timeout(Some(TIMEOUT))
            .map_err(|e| e.to_string())?;
        let name = ServerName::try_from("localhost").map_err(|e| e.to_string())?;
        let conn = ClientConnection::new(client_cfg, name).map_err(|e| e.to_string())?;
        let mut tls = StreamOwned::new(conn, tcp);
        tls.write_all(b"ping").map_err(|e| e.to_string())?;
        tls.flush().map_err(|e| e.to_string())?;
        let mut buf = [0u8; 4];
        tls.read_exact(&mut buf).map_err(|e| e.to_string())?;
        if &buf != b"pong" {
            return Err("unexpected reply".into());
        }
        negotiated(&tls.conn)
    })();

    let server = server.join().expect("server thread panicked");
    Outcome { client, server }
}

/// Both peers PQ-only, both pinned. Used by the positive tests.
fn pq_pair(mode: PinMode) -> Outcome {
    let server_id = Identity::new();
    let client_id = Identity::new();
    let s = server_config(pq_only(), &server_id, mode, Some(client_id.pin(mode)));
    let c = client_config(pq_only(), server_id.pin(mode), &client_id, mode);
    run(s, c)
}

fn assert_pq_accepted(mode: PinMode) {
    let o = pq_pair(mode);
    assert!(o.accepted(), "{mode:?}: PQ-only pinned pair refused: {o:?}");
    assert_eq!(
        o.client,
        Ok(NamedGroup::X25519MLKEM768),
        "{mode:?}: client group"
    );
    assert_eq!(
        o.server,
        Ok(NamedGroup::X25519MLKEM768),
        "{mode:?}: server group"
    );
}

/// The refusal came from the intended check, not from some unrelated failure.
fn assert_reason(mode: PinMode, side: &Result<NamedGroup, String>, want: &str) {
    match side {
        Err(e) if e.contains(want) => {}
        other => panic!("{mode:?}: expected a refusal mentioning {want:?}, got {other:?}"),
    }
}

fn assert_refused(mode: PinMode, label: &str, o: &Outcome) {
    assert!(!o.accepted(), "{mode:?}: {label} was accepted: {o:?}");
}

#[test]
fn pq_only_pinned_pair_negotiates_x25519mlkem768_self_signed_cert() {
    assert_pq_accepted(PinMode::SelfSignedCert);
}

#[test]
fn pq_only_pinned_pair_negotiates_x25519mlkem768_raw_public_key() {
    assert_pq_accepted(PinMode::RawPublicKey);
}

#[test]
fn classical_only_client_is_refused_by_pq_only_server() {
    for mode in ALL_MODES {
        let server_id = Identity::new();
        let client_id = Identity::new();
        let s = server_config(pq_only(), &server_id, mode, Some(client_id.pin(mode)));
        let c = client_config(classical_only(), server_id.pin(mode), &client_id, mode);
        let o = run(s, c);
        assert_refused(mode, "classical-only client", &o);
        assert_reason(mode, &o.server, "NoKxGroupsInCommon");
    }
}

#[test]
fn pq_only_client_is_refused_by_classical_only_server() {
    for mode in ALL_MODES {
        let server_id = Identity::new();
        let client_id = Identity::new();
        let s = server_config(
            classical_only(),
            &server_id,
            mode,
            Some(client_id.pin(mode)),
        );
        let c = client_config(pq_only(), server_id.pin(mode), &client_id, mode);
        let o = run(s, c);
        assert_refused(mode, "PQ-only client against classical-only server", &o);
        assert_reason(mode, &o.server, "NoKxGroupsInCommon");
    }
}

#[test]
fn unpinned_server_key_is_refused_by_client() {
    for mode in ALL_MODES {
        let pinned_server = Identity::new();
        let actual_server = Identity::new();
        let client_id = Identity::new();
        // The server presents a key the client did not pin.
        let s = server_config(pq_only(), &actual_server, mode, Some(client_id.pin(mode)));
        let c = client_config(pq_only(), pinned_server.pin(mode), &client_id, mode);
        let o = run(s, c);
        assert_refused(mode, "unpinned server key", &o);
        assert_reason(mode, &o.client, "not the pinned key");
    }
}

#[test]
fn unpinned_client_key_is_refused_by_server() {
    for mode in ALL_MODES {
        let server_id = Identity::new();
        let pinned_client = Identity::new();
        let actual_client = Identity::new();
        // The server pins a different client key than the one presented.
        let s = server_config(pq_only(), &server_id, mode, Some(pinned_client.pin(mode)));
        let c = client_config(pq_only(), server_id.pin(mode), &actual_client, mode);
        let o = run(s, c);
        assert_refused(mode, "unpinned client key", &o);
        assert_reason(mode, &o.server, "not the pinned key");
    }
}
