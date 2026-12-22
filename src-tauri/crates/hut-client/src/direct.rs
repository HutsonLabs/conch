// DirectTransport: reaching a host's hut-server over a direct TLS 1.3 link
// (plan conch-direct §3 D2, §5 issue 13, #82).
//
// - Every known address is dialled at once, each with its own TCP connect
//   and TLS handshake under one timeout. The first handshake that completes
//   wins; the rest are dropped.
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
// No client certificate is sent here. Nothing in this module is wired into
// the app or the server yet.

use std::fmt;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{AlertDescription, ClientConfig, DigitallySignedStruct, NamedGroup, SignatureScheme};
use tokio::net::TcpStream;
use tokio::task::JoinSet;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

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
    /// The secure link could not be set up for another reason.
    Handshake,
}

impl DirectError {
    /// Which failure to report when every address failed: the one most worth
    /// the user's attention. A wrong key outranks everything.
    fn severity(self) -> u8 {
        match self {
            DirectError::KeyMismatch => 5,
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

/// Dials a host's known addresses and makes one PQ-only, pinned link.
#[derive(Clone)]
pub struct DirectTransport {
    addresses: Vec<IpAddr>,
    port: u16,
    config: Arc<ClientConfig>,
    connect_timeout: Duration,
}

impl DirectTransport {
    /// A transport over `addresses` on `port`, accepting only `pin`.
    pub fn new(addresses: Vec<IpAddr>, port: u16, pin: ServerPin) -> Self {
        Self {
            addresses,
            port,
            config: client_config(pin),
            connect_timeout: CONNECT_TIMEOUT,
        }
    }

    /// Change the per-address timeout (tests use a short one).
    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    /// Dial every known address at once; the first link to complete the
    /// PQ-only, pinned handshake wins. If none does, the error is the most
    /// telling one (a wrong key before a classical peer before a timeout).
    pub async fn connect(&self) -> Result<DirectStream, DirectError> {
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
                Ok(Ok(stream)) => return Ok(stream),
                Ok(Err(e)) => worst = worse_of(worst, e),
                // A dial task that panicked or was cancelled counts as a failed handshake.
                Err(_) => worst = worse_of(worst, DirectError::Handshake),
            }
        }
        Err(worst)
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
async fn dial(addr: SocketAddr, config: Arc<ClientConfig>, timeout: Duration) -> Result<DirectStream, DirectError> {
    let attempt = async {
        let tcp = TcpStream::connect(addr).await.map_err(|e| {
            tracing::debug!(%addr, error = %e, "direct dial failed");
            if e.kind() == io::ErrorKind::TimedOut { DirectError::Timeout } else { DirectError::Unreachable }
        })?;
        let _ = tcp.set_nodelay(true);
        let name = ServerName::IpAddress(addr.ip().into());
        let tls = TlsConnector::from(config).connect(name, tcp).await.map_err(|e| {
            tracing::debug!(%addr, error = %e, "direct handshake failed");
            classify(&e)
        })?;
        let group = tls.get_ref().1.negotiated_key_exchange_group().map(|g| g.name());
        if group != Some(NamedGroup::X25519MLKEM768) {
            tracing::debug!(%addr, ?group, "direct link is not post-quantum");
            return Err(DirectError::NotPostQuantum);
        }
        Ok(tls)
    };
    match tokio::time::timeout(timeout, attempt).await {
        Ok(result) => result,
        Err(_) => Err(DirectError::Timeout),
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
/// verifier, no client certificate, ALPN `conch/1`.
fn client_config(pin: ServerPin) -> Arc<ClientConfig> {
    let provider = pq_only_provider();
    let verifier = PinnedServer { pin, provider: provider.clone() };
    let mut config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        // The TLS 1.3 version is in the provider's list above, so this cannot fail.
        .expect("TLS 1.3 is supported by the aws-lc-rs provider")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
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
