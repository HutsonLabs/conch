// Mutual TLS where the only trust anchor is a fingerprint we were told about
// during pairing.
//
// The usual rustls verifiers ask "does this chain to a trusted root, and does
// the name match?". Neither question is useful here: there is no root, and the
// peer's address is whatever mDNS said this minute. The question we actually
// want answered is "is this the exact machine I paired with?", so
// `PinnedVerifier` ignores chains, names, expiry and OCSP entirely and checks
// one thing — that the SPKI fingerprint of the presented end-entity cert is in
// the pinned set. A cert signed by a real public CA fails this exactly as
// hard as a self-signed forgery does, which is the point: on a LAN, "valid
// certificate" is not evidence of anything.
//
// The same verifier implements both `ServerCertVerifier` and
// `ClientCertVerifier`, because the rule genuinely is symmetric. Both ends
// present a cert and both ends pin, so an attacker who can impersonate an IP
// still cannot complete a handshake in either direction.
//
// What this deliberately does NOT do is verify signatures itself. Proof of
// possession of the pinned key still has to happen, and rustls' own
// `verify_tls12_signature` / `verify_tls13_signature` do it against the
// crypto provider's algorithm set. Pinning the cert without that check would
// accept anyone who could replay a copy of the certificate.

use std::collections::HashSet;
use std::sync::Arc;

use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use tokio_rustls::rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use tokio_rustls::rustls::crypto::CryptoProvider;
use tokio_rustls::rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use tokio_rustls::rustls::{
    CertificateError, ClientConfig, CommonState, DigitallySignedStruct, DistinguishedName, Error,
    ServerConfig, SignatureScheme,
};

use super::identity::{normalize_fingerprint, spki_fingerprint, DeviceIdentity};

/// The `ServerName` to dial a peer with. The verifier never reads it, but
/// rustls requires *some* name, and using the address would make session
/// resumption keys churn every time DHCP moved the peer.
pub const PEER_SERVER_NAME: &str = "peer.term.hut";

/// The process crypto provider. rustls 0.23 only auto-selects one when exactly
/// one backend is compiled in, and this build pulls in both aws-lc-rs (via
/// tokio-rustls) and ring (via reqwest), so `ClientConfig::builder()` would
/// panic. Picking explicitly — preferring whatever the process already
/// installed, so we agree with any other rustls user in-process — avoids both
/// the panic and an install-order dependency on main().
pub fn crypto_provider() -> Arc<CryptoProvider> {
    match CryptoProvider::get_default() {
        Some(p) => p.clone(),
        None => Arc::new(tokio_rustls::rustls::crypto::aws_lc_rs::default_provider()),
    }
}

// --- the verifier -----------------------------------------------------------

/// Accepts exactly the certs whose SPKI fingerprint is in `pinned`, in either
/// direction. An empty set accepts nothing, which is the correct behaviour for
/// a daemon with no pairings — it should refuse peer TLS outright rather than
/// fall open.
#[derive(Debug)]
pub struct PinnedVerifier {
    pinned: HashSet<String>,
    provider: Arc<CryptoProvider>,
}

impl PinnedVerifier {
    pub fn new(fingerprints: &[String]) -> Self {
        Self {
            pinned: fingerprints.iter().map(|f| normalize_fingerprint(f)).collect(),
            provider: crypto_provider(),
        }
    }

    /// The fingerprint the peer actually presented, if we pinned it. Returned
    /// rather than discarded so a caller that pins several peers can tell
    /// *which* one connected.
    pub fn matched(&self, end_entity: &CertificateDer<'_>) -> Result<String, Error> {
        let fp = spki_fingerprint(end_entity)
            .map_err(|_| Error::InvalidCertificate(CertificateError::BadEncoding))?;
        if self.pinned.contains(&fp) {
            Ok(fp)
        } else {
            // ApplicationVerificationFailure rather than UnknownIssuer: there
            // is no issuer question here, and the alert should not suggest the
            // peer could fix this by presenting a longer chain.
            Err(Error::InvalidCertificate(CertificateError::ApplicationVerificationFailure))
        }
    }

    /// A peer chain must be exactly the end-entity cert. Intermediates cannot
    /// help — we do not build paths — so accepting them would only widen what
    /// an attacker gets to feed the parser.
    fn check(&self, end_entity: &CertificateDer<'_>, intermediates: &[CertificateDer<'_>]) -> Result<(), Error> {
        if !intermediates.is_empty() {
            return Err(Error::InvalidCertificate(CertificateError::ApplicationVerificationFailure));
        }
        self.matched(end_entity).map(|_| ())
    }

    fn schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        self.check(end_entity, intermediates)?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes()
    }
}

impl ClientCertVerifier for PinnedVerifier {
    /// No hints: sending the pinned peers' subjects would leak who we are
    /// paired with to anyone who opens a TCP connection, and our certs carry
    /// no meaningful subject anyway.
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, Error> {
        self.check(end_entity, intermediates)?;
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes()
    }
}

// --- the pairing tier -------------------------------------------------------

/// Accepts any single self-signed end-entity certificate, in either direction,
/// and asserts nothing whatsoever about whose it is.
///
/// This exists for exactly one connection in the app's life: the one that
/// carries a pairing handshake between two machines that have never met. There
/// is no pin set to check against yet — establishing one is the point of the
/// conversation — so TLS here provides confidentiality and proof-of-possession
/// and nothing else. The identity question is answered *above* it, by the six
/// words both users compare, derived from `presented_fingerprint` on each side.
/// That is why this verifier is safe despite accepting everyone: nothing
/// downstream of it treats "the handshake completed" as evidence of identity.
///
/// It still refuses chains and still verifies the handshake signature. A cert
/// whose key the sender does not hold would let an attacker replay someone
/// else's public key into a SAS derivation, which is the one attack the words
/// are supposed to catch.
#[derive(Debug)]
pub struct OpenVerifier {
    provider: Arc<CryptoProvider>,
}

impl OpenVerifier {
    pub fn new() -> Self {
        Self { provider: crypto_provider() }
    }

    fn check(&self, intermediates: &[CertificateDer<'_>]) -> Result<(), Error> {
        if !intermediates.is_empty() {
            return Err(Error::InvalidCertificate(CertificateError::ApplicationVerificationFailure));
        }
        Ok(())
    }

    fn schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

impl Default for OpenVerifier {
    fn default() -> Self {
        Self::new()
    }
}

impl ServerCertVerifier for OpenVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        self.check(intermediates)?;
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes()
    }
}

impl ClientCertVerifier for OpenVerifier {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    /// Mandatory, even here. The responder derives its half of the SAS from the
    /// initiator's key, so a client that presents no certificate has nothing to
    /// be compared *to* — the words would be a function of one identity and a
    /// nonce, and would agree with anyone.
    fn client_auth_mandatory(&self) -> bool {
        true
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, Error> {
        self.check(intermediates)?;
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls12_signature(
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
    ) -> Result<HandshakeSignatureValid, Error> {
        tokio_rustls::rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes()
    }
}

// --- who actually connected --------------------------------------------------

/// The SPKI fingerprint of the certificate the other end proved possession of
/// during *this* handshake.
///
/// This is the only trustworthy statement of peer identity we have. A hello
/// frame's `fingerprint` field is a claim the peer types about itself, and
/// `PinnedVerifier` only establishes that the cert is in the pinned set — with
/// several pairings, "pinned" is not "this pairing". Paired A can present A's
/// own valid cert and claim B's fingerprint; only the handshake distinguishes
/// them, because only the handshake required the private key. So every caller
/// resolves a pairing from *this* value and treats the hello's claim as
/// something to check against it, never as a source.
///
/// Takes `CommonState` rather than a connection type so both directions use
/// one function: server side asks who the client was, client side asks who
/// answered, and there is one place to audit.
pub fn presented_fingerprint(conn: &CommonState) -> Result<String, String> {
    let certs = conn.peer_certificates().ok_or("peer presented no certificate")?;
    // The verifier already refused chains, so index 0 is the whole story.
    let leaf = certs.first().ok_or("peer certificate chain is empty")?;
    spki_fingerprint(leaf)
}

// --- configs ----------------------------------------------------------------

/// Client side of peer mTLS: present our device cert, accept only `pinned`.
pub fn client_config(id: &DeviceIdentity, pinned: &[String]) -> Result<ClientConfig, String> {
    ClientConfig::builder_with_provider(crypto_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedVerifier::new(pinned)))
        .with_client_auth_cert(vec![id.cert_der()], id.key_der())
        .map_err(|e| format!("peer client tls: {e}"))
}

/// Server side of peer mTLS. Client auth is mandatory by construction:
/// `PinnedVerifier` never returns the "no cert offered" acceptance, so an
/// anonymous client is refused at the handshake rather than deeper in.
pub fn server_config(id: &DeviceIdentity, pinned: &[String]) -> Result<ServerConfig, String> {
    ServerConfig::builder_with_provider(crypto_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_client_cert_verifier(Arc::new(PinnedVerifier::new(pinned)))
        .with_single_cert(vec![id.cert_der()], id.key_der())
        .map_err(|e| format!("peer server tls: {e}"))
}

/// Client side of the pairing handshake: present our device cert so the far end
/// can fingerprint it, and pin nothing, because there is nothing to pin yet.
pub fn pairing_client_config(id: &DeviceIdentity) -> Result<ClientConfig, String> {
    ClientConfig::builder_with_provider(crypto_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(OpenVerifier::new()))
        .with_client_auth_cert(vec![id.cert_der()], id.key_der())
        .map_err(|e| format!("pairing client tls: {e}"))
}

/// Server side of the pairing handshake. Only ever installed on the listener
/// that exists while a user is actively waiting to pair (see
/// `peer::invite::arm`) — never on the RPC port, which pins.
pub fn pairing_server_config(id: &DeviceIdentity) -> Result<ServerConfig, String> {
    ServerConfig::builder_with_provider(crypto_provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_client_cert_verifier(Arc::new(OpenVerifier::new()))
        .with_single_cert(vec![id.cert_der()], id.key_der())
        .map_err(|e| format!("pairing server tls: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cert() -> (CertificateDer<'static>, String) {
        let key = rcgen::KeyPair::generate().expect("keygen");
        let c = rcgen::CertificateParams::new(vec![PEER_SERVER_NAME.to_string()])
            .expect("params")
            .self_signed(&key)
            .expect("sign");
        let fp = spki_fingerprint(c.der()).expect("fp");
        (c.der().clone(), fp)
    }

    fn now() -> UnixTime {
        UnixTime::since_unix_epoch(std::time::Duration::from_secs(1_800_000_000))
    }

    #[test]
    fn pinned_cert_is_accepted_in_both_directions() {
        let (der, fp) = cert();
        let v = PinnedVerifier::new(&[fp]);
        assert!(ServerCertVerifier::verify_server_cert(
            &v,
            &der,
            &[],
            &ServerName::try_from(PEER_SERVER_NAME).expect("name"),
            &[],
            now(),
        )
        .is_ok());
        assert!(ClientCertVerifier::verify_client_cert(&v, &der, &[], now()).is_ok());
    }

    #[test]
    fn unpinned_cert_is_rejected() {
        let (_, pinned) = cert();
        let (other_der, _) = cert();
        let v = PinnedVerifier::new(&[pinned]);
        assert!(ServerCertVerifier::verify_server_cert(
            &v,
            &other_der,
            &[],
            &ServerName::try_from(PEER_SERVER_NAME).expect("name"),
            &[],
            now(),
        )
        .is_err());
        assert!(ClientCertVerifier::verify_client_cert(&v, &other_der, &[], now()).is_err());
    }

    #[test]
    fn empty_pin_set_accepts_nothing() {
        let (der, _) = cert();
        let v = PinnedVerifier::new(&[]);
        assert!(ClientCertVerifier::verify_client_cert(&v, &der, &[], now()).is_err());
    }

    #[test]
    fn a_chain_is_rejected_even_when_the_leaf_is_pinned() {
        let (der, fp) = cert();
        let (extra, _) = cert();
        let v = PinnedVerifier::new(&[fp]);
        assert!(ClientCertVerifier::verify_client_cert(&v, &der, &[extra], now()).is_err());
    }

    #[test]
    fn pins_tolerate_colon_separated_and_uppercase_input() {
        let (der, fp) = cert();
        let pretty = fp
            .as_bytes()
            .chunks(2)
            .map(|c| String::from_utf8_lossy(c).to_uppercase())
            .collect::<Vec<_>>()
            .join(":");
        let v = PinnedVerifier::new(&[pretty]);
        assert_eq!(v.matched(&der).expect("matched"), fp);
    }

    fn identity_in(tag: &str) -> super::super::identity::DeviceIdentity {
        let dir = std::env::temp_dir().join(format!("termhut-peer-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        let id = super::super::identity::load_or_create_at(&dir).expect("identity");
        let _ = std::fs::remove_dir_all(&dir);
        id
    }

    /// The property the whole peer identity path rests on: after a real
    /// handshake, each end can name the other by the key it just proved it
    /// holds — no self-declaration involved. Everything upstream (the pairing
    /// lookup in web/mod.rs, the hello check in route.rs) is only as sound as
    /// this.
    #[test]
    fn a_completed_handshake_names_both_ends_by_their_keys() {
        let (server, client) = (identity_in("srv"), identity_in("cli"));
        let (sfp, cfp) = (server.fingerprint().to_string(), client.fingerprint().to_string());
        let s_cfg = Arc::new(server_config(&server, &[cfp.clone()]).expect("server config"));
        let c_cfg = Arc::new(client_config(&client, &[sfp.clone()]).expect("client config"));

        let (seen_by_server, seen_by_client) = tauri::async_runtime::block_on(async move {
            let (a, b) = tokio::io::duplex(64 * 1024);
            // Both streams are held until the end: TLS 1.3 finishes the client
            // first, and dropping its half early breaks the server's ticket
            // write rather than the handshake we mean to test.
            let accept = async {
                let tls = tokio_rustls::TlsAcceptor::from(s_cfg).accept(a).await.expect("accept");
                (presented_fingerprint(tls.get_ref().1).expect("client identity"), tls)
            };
            let connect = async {
                let name = ServerName::try_from(PEER_SERVER_NAME).expect("name");
                let tls = tokio_rustls::TlsConnector::from(c_cfg).connect(name, b).await.expect("connect");
                (presented_fingerprint(tls.get_ref().1).expect("server identity"), tls)
            };
            let ((by_server, _s), (by_client, _c)) = tokio::join!(accept, connect);
            (by_server, by_client)
        });
        assert_eq!(seen_by_server, cfp, "the server learns the client's real key");
        assert_eq!(seen_by_client, sfp, "and the client learns the server's");
    }

    #[test]
    fn configs_build_from_a_real_identity() {
        let dir = std::env::temp_dir().join(format!("termhut-peer-tls-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        let id = super::super::identity::load_or_create_at(&dir).expect("identity");
        let (_, peer_fp) = cert();
        client_config(&id, &[peer_fp.clone()]).expect("client config");
        server_config(&id, &[peer_fp]).expect("server config");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
