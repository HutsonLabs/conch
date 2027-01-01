// DirectTransport: reaching a host's conch-server over a direct TLS 1.3 link
// (plan conch-direct §3 D2, §5 issue 13, #82).
//
// - Every known address is dialled at once, each with its own TCP connect,
//   TLS handshake and first frame (the host's Hello) under one timeout. The
//   first link that gets its Hello wins; the rest are dropped. A host that
//   refuses this device's key sends no Hello, so that is an error here.
// - The provider offers X25519MLKEM768 and nothing else, so a peer that
//   can't do post-quantum key exchange is refused in the handshake.
// - The server is pinned by its certificate: the client keeps the server's
//   self-signed certificate DER and accepts only that exact certificate. No
//   CA and no name check. The CertificateVerify signature is verified with
//   the pinned key.
// - `DirectSession` keeps one link. When the link drops, `resume` dials
//   again with the same race. What the server makes of the new link (session
//   identity, replay) is the layer above this one's business.
// - Errors are `DirectError`, whose `Display` is a short sentence for the
//   user. The raw io and TLS text goes to `tracing`, never to the user.
//
// The client may present a device key (`DeviceKey`, CD13 follow-up for the
// CD10 listener): an Ed25519 key sent as a raw public key (RFC 7250), not an
// X.509 certificate, which is what the listener's device-key check accepts.
// The key is supplied by the caller; this module reads no file or Keychain.
//
// `DirectTransport` is also a `Transport`: a link, then the opener a proxy
// writes (`tailnet::opener`), then hut-proto frames, relayed by the listener
// into the daemon it runs in. Like the tailnet listener's, it can't install,
// start or replace a daemon, so a replace is refused. The app uses it for
// This Mac (src-tauri/src/remote/this_mac.rs), over loopback.

use std::fmt;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::AlwaysResolvesClientRawPublicKeys;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::sign::CertifiedKey;
use rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{AlertDescription, ClientConfig, DigitallySignedStruct, NamedGroup, SignatureScheme};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::task::JoinSet;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

use hut_proto::hello::Hello;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};

use crate::transport::{Attempt, BoxFuture, Connection, StatusSink, Transport};

/// ALPN, the same as the CD1 spike's.
const ALPN: &[u8] = b"conch/1";

/// How long one address gets for TCP connect and TLS handshake together.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// The message the pinned verifier fails with. `classify` looks for it.
const PIN_MISMATCH: &str = "server key is not the pinned key";

/// A connected, handshaken link.
pub type DirectStream = TlsStream<TcpStream>;

/// Why a direct connection could not be made. `Display` is the user's words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectError {
    /// No address is known for the host.
    NoAddresses,
    /// Nothing answered at any known address.
    Unreachable,
    /// An address accepted the connection but did not finish in time.
    Timeout,
    /// The host does not offer post-quantum key exchange.
    NotPostQuantum,
    /// The host's key is not the pinned one.
    KeyMismatch,
    /// The host refused this device's key: it isn't listed as allowed yet.
    /// The refusal arrives as an alert or an early end of stream, before the
    /// host's first frame.
    NotAllowed,
    /// The secure link could not be set up for another reason.
    Handshake,
}

impl DirectError {
    /// Which failure to report when every address failed: the one most worth
    /// the user's attention. A wrong key outranks everything.
    fn severity(self) -> u8 {
        match self {
            DirectError::KeyMismatch => 6,
            DirectError::NotAllowed => 5,
            DirectError::NotPostQuantum => 4,
            DirectError::Timeout => 3,
            DirectError::Handshake => 2,
            DirectError::Unreachable => 1,
            DirectError::NoAddresses => 0,
        }
    }
}

impl fmt::Display for DirectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            DirectError::NoAddresses => "No address is known for this host yet.",
            DirectError::Unreachable => "Couldn't reach the host directly. Is it running, and on this network?",
            DirectError::Timeout => "The host didn't answer in time.",
            DirectError::NotPostQuantum => "The host doesn't support post-quantum encryption, so Conch won't connect to it.",
            DirectError::KeyMismatch => "The host's key has changed from the one Conch saved. Check the host before connecting.",
            DirectError::NotAllowed => "This device isn't allowed on that server yet.",
            DirectError::Handshake => "The secure connection couldn't be set up.",
        })
    }
}

impl std::error::Error for DirectError {}

/// The server certificate this client accepts, as DER. Exact byte equality:
/// any other certificate, including one for the same key reissued, is refused.
#[derive(Clone, PartialEq, Eq)]
pub struct ServerPin {
    cert_der: Vec<u8>,
}

impl ServerPin {
    /// Pin the server's self-signed certificate, DER-encoded.
    pub fn from_cert_der(cert_der: impl Into<Vec<u8>>) -> Self {
        Self { cert_der: cert_der.into() }
    }
}

impl fmt::Debug for ServerPin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ServerPin({} bytes)", self.cert_der.len())
    }
}

/// The Ed25519 device key this client presents, as a raw public key. Built
/// from the 32-byte seed the caller holds; the seed is used only to sign the
/// handshake and is not kept in a readable form beyond that.
#[derive(Clone)]
pub struct DeviceKey {
    public: [u8; 32],
    certified: Arc<CertifiedKey>,
}

/// PKCS#8 wrapper for a 32-byte Ed25519 seed (RFC 8410).
const ED25519_PKCS8_PREFIX: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
/// SubjectPublicKeyInfo prefix for an Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

impl DeviceKey {
    /// The device key for an Ed25519 `seed`. Any 32 bytes are a valid seed.
    pub fn from_seed(seed: [u8; 32]) -> Self {
        let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed).expect("a 32-byte Ed25519 seed is valid");
        let mut public = [0u8; 32];
        public.copy_from_slice(ring::signature::KeyPair::public_key(&pair).as_ref());
        let mut pkcs8 = ED25519_PKCS8_PREFIX.to_vec();
        pkcs8.extend_from_slice(&seed);
        let signer = rustls::crypto::aws_lc_rs::default_provider()
            .key_provider
            .load_private_key(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8)))
            .expect("an Ed25519 PKCS#8 key loads");
        let mut spki = ED25519_SPKI_PREFIX.to_vec();
        spki.extend_from_slice(&public);
        let certified = CertifiedKey::new(vec![CertificateDer::from(spki)], signer);
        Self { public, certified: Arc::new(certified) }
    }

    /// The public key the server lists in `authorized_devices`.
    pub fn public_key(&self) -> [u8; 32] {
        self.public
    }
}

impl fmt::Debug for DeviceKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DeviceKey(<redacted>)")
    }
}

/// Dials a host's known addresses and makes one PQ-only, pinned link.
#[derive(Clone)]
pub struct DirectTransport {
    addresses: Vec<IpAddr>,
    port: u16,
    pin: ServerPin,
    config: Arc<ClientConfig>,
    connect_timeout: Duration,
}

impl DirectTransport {
    /// A transport over `addresses` on `port`, accepting only `pin`, with no
    /// device key presented.
    pub fn new(addresses: Vec<IpAddr>, port: u16, pin: ServerPin) -> Self {
        Self {
            addresses,
            port,
            config: client_config(pin.clone(), None),
            pin,
            connect_timeout: CONNECT_TIMEOUT,
        }
    }

    /// Present `key` as a raw public key on every link this transport makes.
    /// The host refuses a link whose key it doesn't list.
    pub fn with_device_key(mut self, key: &DeviceKey) -> Self {
        self.config = client_config(self.pin.clone(), Some(key));
        self
    }

    /// Change the per-address timeout (tests use a short one).
    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    /// Dial every known address at once; the first link to complete the
    /// PQ-only, pinned handshake and receive the host's Hello wins. A host
    /// that refuses this device's key returns `NotAllowed`. If none does, the error is the most
    /// telling one (a wrong key before a classical peer before a timeout).
    pub async fn connect(&self) -> Result<DirectStream, DirectError> {
        self.connect_hello().await.map(|(stream, _)| stream)
    }

    /// [`connect`](Self::connect), with the Hello the host opened the link
    /// with: which build it is, before any session is negotiated on it.
    pub async fn connect_hello(&self) -> Result<(DirectStream, Hello), DirectError> {
        if self.addresses.is_empty() {
            return Err(DirectError::NoAddresses);
        }
        let mut dials = JoinSet::new();
        for ip in &self.addresses {
            let addr = SocketAddr::new(*ip, self.port);
            dials.spawn(dial(addr, self.config.clone(), self.connect_timeout));
        }
        let mut worst = DirectError::Unreachable;
        while let Some(joined) = dials.join_next().await {
            match joined {
                // Dropping `dials` on return aborts the attempts still running.
                Ok(Ok(link)) => return Ok(link),
                Ok(Err(e)) => worst = worse_of(worst, e),
                // A dial task that panicked or was cancelled counts as a failed handshake.
                Err(_) => worst = worse_of(worst, DirectError::Handshake),
            }
        }
        Err(worst)
    }
}

impl DirectError {
    /// The failure as a connection attempt reports it. One the host would
    /// only repeat (a refused device, a changed key) isn't retried by itself.
    pub fn remote(self) -> RemoteError {
        let settled = matches!(self, DirectError::NotAllowed | DirectError::KeyMismatch | DirectError::NotPostQuantum);
        let kind = if settled { Kind::Fixable } else { Kind::Transient };
        RemoteError::new(Stage::Connect, kind, Remedy::Retry)
            .with_status(ConnectStatus::Connecting)
            .with_detail(self.to_string())
    }
}

impl Transport for DirectTransport {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            if attempt.replace {
                return Err(RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost)
                    .with_detail("conch-server can't be restarted over its own connection: restart it on the host"));
            }
            status.set(ConnectStatus::Connecting);
            let link = DirectTransport::connect(self).await.map_err(DirectError::remote)?;
            self.open(link, attempt, status).await
        })
    }
}

impl DirectTransport {
    /// Start attempt `attempt` on a link already made: the opener, then the
    /// session's frames.
    pub async fn open(&self, mut link: DirectStream, attempt: Attempt, status: StatusSink) -> Result<Connection, RemoteError> {
        let opened = async {
            link.write_all(&crate::tailnet::opener(attempt)).await?;
            link.flush().await
        };
        opened.await.map_err(|e| {
            tracing::debug!(error = %e, "sending the opener failed");
            DirectError::Unreachable.remote()
        })?;
        status.set(ConnectStatus::StartingProxy);
        // No proxy, so no log stream and no exit status: a link that
        // ends is a lost link.
        Ok(Connection { stream: Box::new(link), log: None, exit: Box::pin(async { None }) })
    }
}

fn worse_of(a: DirectError, b: DirectError) -> DirectError {
    if b.severity() > a.severity() { b } else { a }
}

/// One link to one host, redialled when it drops.
pub struct DirectSession {
    transport: DirectTransport,
    stream: DirectStream,
}

impl DirectSession {
    /// Open the first link.
    pub async fn open(transport: DirectTransport) -> Result<Self, DirectError> {
        let stream = transport.connect().await?;
        Ok(Self { transport, stream })
    }

    /// The current link. Call `resume` when a read or write on it fails
    /// because the peer went away.
    pub fn stream(&mut self) -> &mut DirectStream {
        &mut self.stream
    }

    /// Replace a dropped link with a new one from the same race. On error
    /// the old link is kept, so the caller can try again later.
    pub async fn resume(&mut self) -> Result<(), DirectError> {
        self.stream = self.transport.connect().await?;
        Ok(())
    }
}

/// One address: TCP connect, TLS handshake, and the check that the group is
/// the PQ one, all under one timeout.
async fn dial(addr: SocketAddr, config: Arc<ClientConfig>, timeout: Duration) -> Result<(DirectStream, Hello), DirectError> {
    let attempt = async {
        let tcp = TcpStream::connect(addr).await.map_err(|e| {
            tracing::debug!(%addr, error = %e, "direct dial failed");
            if e.kind() == io::ErrorKind::TimedOut { DirectError::Timeout } else { DirectError::Unreachable }
        })?;
        let _ = tcp.set_nodelay(true);
        let name = ServerName::IpAddress(addr.ip().into());
        let mut tls = TlsConnector::from(config).connect(name, tcp).await.map_err(|e| {
            tracing::debug!(%addr, error = %e, "direct handshake failed");
            classify(&e)
        })?;
        let group = tls.get_ref().1.negotiated_key_exchange_group().map(|g| g.name());
        if group != Some(NamedGroup::X25519MLKEM768) {
            tracing::debug!(%addr, ?group, "direct link is not post-quantum");
            return Err(DirectError::NotPostQuantum);
        }
        // TLS 1.3 completes before the host checks the device key, so a refused
        // key only shows here: the link is up until the host's first frame.
        let hello = read_hello(&mut tls).await?;
        Ok((tls, hello))
    };
    match tokio::time::timeout(timeout, attempt).await {
        Ok(result) => result,
        Err(_) => Err(DirectError::Timeout),
    }
}

/// Read the host's first frame: its hut-proto Hello, which it sends once it has
/// admitted this device. Reads exactly that frame and nothing after it. An
/// alert or an early end of stream means the host refused the device.
///
/// Anything else as the first message means the host is not admitting this
/// device either: a device that isn't listed yet gets the admission challenge
/// instead of a Hello (CD11, conch-server `direct::admit`). That is `NotAllowed`,
/// as is a first message too long to be a frame, which is not a Hello either.
async fn read_hello(tls: &mut DirectStream) -> Result<Hello, DirectError> {
    let mut header = [0u8; 4];
    tls.read_exact(&mut header).await.map_err(|e| first_frame_error(&e))?;
    let len = u32::from_le_bytes(header) as usize;
    if len > hut_proto::codec::MAX_FRAME_LEN {
        return Err(DirectError::NotAllowed);
    }
    let mut frame = vec![0u8; 4 + len];
    frame[..4].copy_from_slice(&header);
    tls.read_exact(&mut frame[4..]).await.map_err(|e| first_frame_error(&e))?;
    let mut decoder = hut_proto::codec::FrameDecoder::new();
    decoder.push(&frame);
    match decoder.next_frame().ok().flatten().and_then(|env| env.payload) {
        Some(hut_proto::envelope::Payload::Hello(hello)) => Ok(hello),
        _ => Err(DirectError::NotAllowed),
    }
}

/// Map a failure to read the first frame to the user's category.
fn first_frame_error(e: &io::Error) -> DirectError {
    if e.kind() == io::ErrorKind::TimedOut {
        return DirectError::Timeout;
    }
    if e.kind() == io::ErrorKind::UnexpectedEof {
        return DirectError::NotAllowed;
    }
    match e.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
        // The host's alert after the handshake: a refused device key.
        Some(rustls::Error::AlertReceived(_)) => DirectError::NotAllowed,
        _ => DirectError::Handshake,
    }
}

/// Map a handshake io error to the user's category.
fn classify(e: &io::Error) -> DirectError {
    if e.kind() == io::ErrorKind::TimedOut {
        return DirectError::Timeout;
    }
    match e.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
        Some(rustls::Error::General(msg)) if msg == PIN_MISMATCH => DirectError::KeyMismatch,
        Some(rustls::Error::PeerIncompatible(_)) => DirectError::NotPostQuantum,
        // A classical-only server sends this when the ClientHello offers
        // nothing it accepts.
        Some(rustls::Error::AlertReceived(AlertDescription::HandshakeFailure)) => DirectError::NotPostQuantum,
        Some(_) => DirectError::Handshake,
        None => match e.kind() {
            io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionReset | io::ErrorKind::UnexpectedEof => {
                DirectError::Unreachable
            }
            _ => DirectError::Handshake,
        },
    }
}

/// The client config: TLS 1.3 only, one key-exchange group, the pinned
/// verifier, the device key as a raw public key if given, ALPN `conch/1`.
fn client_config(pin: ServerPin, device: Option<&DeviceKey>) -> Arc<ClientConfig> {
    let provider = pq_only_provider();
    let verifier = PinnedServer { pin, provider: provider.clone() };
    let builder = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        // The TLS 1.3 version is in the provider's list above, so this cannot fail.
        .expect("TLS 1.3 is supported by the aws-lc-rs provider")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier));
    let mut config = match device {
        None => builder.with_no_client_auth(),
        Some(key) => builder.with_client_cert_resolver(Arc::new(AlwaysResolvesClientRawPublicKeys::new(key.certified.clone()))),
    };
    config.alpn_protocols = vec![ALPN.to_vec()];
    Arc::new(config)
}

/// The aws-lc-rs provider with X25519MLKEM768 as its only key-exchange group.
fn pq_only_provider() -> Arc<CryptoProvider> {
    Arc::new(CryptoProvider {
        kx_groups: vec![X25519MLKEM768],
        ..rustls::crypto::aws_lc_rs::default_provider()
    })
}

/// Accepts exactly one server certificate, by byte equality.
#[derive(Debug)]
struct PinnedServer {
    pin: ServerPin,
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
        if !intermediates.is_empty() || end_entity.as_ref() != self.pin.cert_der.as_slice() {
            return Err(rustls::Error::General(PIN_MISMATCH.into()));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}
