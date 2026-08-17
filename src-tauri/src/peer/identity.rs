// The device keypair: this machine's permanent identity to other term.hut
// daemons on the LAN.
//
// There is no CA and no cloud. The cert is self-signed and *means* nothing on
// its own — what identifies a machine is the SHA-256 hash of its SPKI
// (SubjectPublicKeyInfo), the DER blob that carries the public key. Pinning the
// SPKI rather than the whole certificate is deliberate: it survives a cert
// re-issue with the same key, and it is the same value both sides can compute
// from the cert the other one presents during the TLS handshake, with no
// out-of-band exchange beyond the fingerprint itself.
//
// The keypair is generated exactly once, on the first call, and lives in
// `~/.term.hut/peer/` at 0600. Regenerating it would silently break every
// existing pairing (the peer pins the old fingerprint and would reject us), so
// the load path never overwrites: a file that exists is used as-is, and a file
// that fails to parse is an error rather than a reason to mint a new identity.
//
// Cert parsing is done here by hand rather than by pulling in an X.509 crate.
// We need exactly one field — the SPKI element of the TBSCertificate — and its
// position is fixed by RFC 5280, so walking the DER TLVs is a dozen lines and
// spares the dependency. Nothing here interprets the key material itself;
// rustls and rcgen do that.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

const CERT_FILE: &str = "device.crt";
const KEY_FILE: &str = "device.key";

/// SAN placed on the self-signed cert. Our verifier pins fingerprints and never
/// looks at names, but rustls still requires a `ServerName` to dial with, and a
/// cert with no SAN at all is rejected by some tooling before it reaches us.
const CERT_SAN: &str = "peer.term.hut";

// --- the identity -----------------------------------------------------------

/// This machine's device identity. Cheap to clone via the `Arc` that
/// `load_or_create` hands out; construction touches disk, the accessors do not.
#[derive(Debug)]
pub struct DeviceIdentity {
    fingerprint: String,
    cert_pem: String,
    key_pem: String,
    cert_der: Vec<u8>,
    key_der: Vec<u8>,
}

impl DeviceIdentity {
    /// Lowercase hex SHA-256 of the SPKI. This is the string peers pin, the
    /// string that goes in the mDNS TXT record, and one of the two inputs to
    /// the SAS.
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn cert_pem(&self) -> &str {
        &self.cert_pem
    }

    /// PKCS#8 private key, PEM. Secret — never log it, never put it on the
    /// wire; it exists so callers can hand it to a TLS stack.
    pub fn key_pem(&self) -> &str {
        &self.key_pem
    }

    /// DER forms, for handing straight to rustls without a PEM round trip.
    pub fn cert_der(&self) -> CertificateDer<'static> {
        CertificateDer::from(self.cert_der.clone())
    }

    pub fn key_der(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key_der.clone()))
    }

    /// Build from an already-materialised cert/key pair, deriving the
    /// fingerprint. Used by both the load and the generate path so there is
    /// only one place that decides what a fingerprint is.
    fn from_pem(cert_pem: String, key_pem: String) -> Result<Self, String> {
        let cert_der = pem_to_der(&cert_pem, "CERTIFICATE")?;
        let key_der = pem_to_der(&key_pem, "PRIVATE KEY")?;
        // Parse the key once here so a corrupt file fails loudly at startup
        // rather than at the first handshake attempt.
        rcgen::KeyPair::from_pem(&key_pem).map_err(|e| format!("device key is unusable: {e}"))?;
        let fingerprint = spki_fingerprint(&cert_der)?;
        Ok(Self { fingerprint, cert_pem, key_pem, cert_der, key_der })
    }
}

// --- persistence ------------------------------------------------------------

/// `~/.term.hut/peer/`, created 0700 — it holds the device private key and the
/// pairings list, both owner-only.
pub fn peer_dir() -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    let dir = PathBuf::from(home).join(".term.hut/peer");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    Ok(dir)
}

/// Process-wide memo. Every caller wants the same identity, generating one is
/// not cheap, and holding the lock across the whole load-or-generate is what
/// stops two threads racing to write two different keypairs on first run.
static CACHE: Mutex<Option<Arc<DeviceIdentity>>> = Mutex::new(None);

/// The device identity, minted on first use and stable forever after.
pub fn load_or_create() -> Result<Arc<DeviceIdentity>, String> {
    let mut cache = CACHE.lock().map_err(|_| "peer identity lock poisoned")?;
    if let Some(id) = cache.as_ref() {
        return Ok(id.clone());
    }
    let dir = peer_dir()?;
    let id = Arc::new(load_or_create_at(&dir)?);
    *cache = Some(id.clone());
    Ok(id)
}

/// The uncached form, parameterised by directory so tests can use a temp dir.
pub fn load_or_create_at(dir: &std::path::Path) -> Result<DeviceIdentity, String> {
    let cert_path = dir.join(CERT_FILE);
    let key_path = dir.join(KEY_FILE);

    // Both halves must be present; one without the other is a torn write from
    // a previous run and is safe to redo, since a lone cert or lone key is
    // useless and cannot have been pinned by anyone.
    if let (Ok(cert_pem), Ok(key_pem)) =
        (std::fs::read_to_string(&cert_path), std::fs::read_to_string(&key_path))
    {
        return DeviceIdentity::from_pem(cert_pem, key_pem);
    }

    let mut params = rcgen::CertificateParams::new(vec![CERT_SAN.to_string()])
        .map_err(|e| format!("cert params: {e}"))?;
    params.distinguished_name.push(rcgen::DnType::CommonName, "term.hut peer");
    let key = rcgen::KeyPair::generate().map_err(|e| format!("keygen: {e}"))?;
    let cert = params.self_signed(&key).map_err(|e| format!("self-sign: {e}"))?;

    let cert_pem = cert.pem();
    let key_pem = key.serialize_pem();
    // Key first: a crash between the two writes leaves an orphan key, which the
    // branch above discards. The reverse order would leave an orphan cert whose
    // fingerprint someone might already have seen advertised.
    crate::cli::write_private(&key_path, key_pem.as_bytes())
        .map_err(|e| format!("write {}: {e}", key_path.display()))?;
    crate::cli::write_private(&cert_path, cert_pem.as_bytes())
        .map_err(|e| format!("write {}: {e}", cert_path.display()))?;

    DeviceIdentity::from_pem(cert_pem, key_pem)
}

// --- PEM / DER --------------------------------------------------------------

/// Decode a single-object PEM body. We only ever read files we wrote, so this
/// deliberately handles just the one shape rather than the full grammar.
pub fn pem_to_der(pem: &str, label: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let begin = format!("-----BEGIN {label}-----");
    let end = format!("-----END {label}-----");
    let start = pem.find(&begin).ok_or_else(|| format!("missing {begin}"))? + begin.len();
    let stop = pem[start..].find(&end).ok_or_else(|| format!("missing {end}"))? + start;
    let body: String = pem[start..stop].chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .map_err(|e| format!("bad base64 in {label}: {e}"))
}

/// Split one DER TLV off the front of `buf`, returning `(tag, contents, rest)`.
/// Only the definite-length forms exist in a certificate, so the indefinite
/// form is rejected rather than handled.
fn der_tlv(buf: &[u8]) -> Result<(u8, &[u8], &[u8]), String> {
    if buf.len() < 2 {
        return Err("truncated DER".into());
    }
    let tag = buf[0];
    let first = buf[1];
    let (len, header) = if first < 0x80 {
        (first as usize, 2usize)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 || buf.len() < 2 + n {
            return Err("unsupported DER length".into());
        }
        let mut len = 0usize;
        for b in &buf[2..2 + n] {
            len = (len << 8) | *b as usize;
        }
        (len, 2 + n)
    };
    let end = header.checked_add(len).ok_or("DER length overflow")?;
    if end > buf.len() {
        return Err("truncated DER".into());
    }
    Ok((tag, &buf[header..end], &buf[end..]))
}

/// SHA-256 over the SubjectPublicKeyInfo element of a DER certificate,
/// lowercase hex.
///
/// RFC 5280 fixes the field order of TBSCertificate, so reaching the SPKI is a
/// matter of skipping the optional `[0] EXPLICIT version` and then exactly five
/// elements (serialNumber, signature, issuer, validity, subject). The hash
/// covers the whole SPKI TLV — tag and length included — which is the same
/// convention as `openssl x509 -pubkey | openssl dgst -sha256` over the DER
/// public key, so an operator can reproduce a fingerprint by hand.
pub fn spki_fingerprint(cert_der: &[u8]) -> Result<String, String> {
    use sha2::Digest;

    let (tag, cert_body, _) = der_tlv(cert_der)?;
    if tag != 0x30 {
        return Err("certificate is not a DER SEQUENCE".into());
    }
    let (tag, tbs, _) = der_tlv(cert_body)?;
    if tag != 0x30 {
        return Err("tbsCertificate is not a DER SEQUENCE".into());
    }

    let mut rest = tbs;
    let (tag, _, after_version) = der_tlv(rest)?;
    if tag == 0xa0 {
        rest = after_version;
    }
    for _ in 0..5 {
        let (_, _, next) = der_tlv(rest)?;
        rest = next;
    }

    let (tag, _, after_spki) = der_tlv(rest)?;
    if tag != 0x30 {
        return Err("subjectPublicKeyInfo is not a DER SEQUENCE".into());
    }
    let spki = &rest[..rest.len() - after_spki.len()];
    Ok(hex(&sha2::Sha256::digest(spki)))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Normalised form for comparison and for the SAS. Fingerprints reach us from
/// mDNS TXT records, JSON, and user paste, so tolerate case and separators
/// rather than failing a pairing over a stray colon.
pub fn normalize_fingerprint(fp: &str) -> String {
    fp.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("termhut-peer-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        dir
    }

    #[test]
    fn identity_is_stable_across_reloads() {
        let dir = tmpdir("identity");
        let first = load_or_create_at(&dir).expect("first");
        let second = load_or_create_at(&dir).expect("second");
        assert_eq!(first.fingerprint(), second.fingerprint());
        assert_eq!(first.cert_pem(), second.cert_pem());
        assert_eq!(first.key_pem(), second.key_pem());
        assert_eq!(first.fingerprint().len(), 64, "sha-256 hex");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn distinct_devices_get_distinct_fingerprints() {
        let a = tmpdir("dev-a");
        let b = tmpdir("dev-b");
        let ia = load_or_create_at(&a).expect("a");
        let ib = load_or_create_at(&b).expect("b");
        assert_ne!(ia.fingerprint(), ib.fingerprint());
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }

    #[test]
    fn key_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tmpdir("perms");
        load_or_create_at(&dir).expect("identity");
        for name in [KEY_FILE, CERT_FILE] {
            let mode = std::fs::metadata(dir.join(name)).expect("stat").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "{name} must be owner-only");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_follows_the_key_not_the_cert() {
        // Two certs over the same keypair must fingerprint identically; that is
        // the whole reason we pin the SPKI rather than the certificate.
        let key = rcgen::KeyPair::generate().expect("keygen");
        let one = rcgen::CertificateParams::new(vec!["a.example".to_string()])
            .expect("params")
            .self_signed(&key)
            .expect("sign");
        let two = rcgen::CertificateParams::new(vec!["b.example".to_string()])
            .expect("params")
            .self_signed(&key)
            .expect("sign");
        assert_ne!(one.der().as_ref(), two.der().as_ref());
        assert_eq!(
            spki_fingerprint(one.der()).expect("fp one"),
            spki_fingerprint(two.der()).expect("fp two"),
        );
    }

    #[test]
    fn fingerprint_normalisation_is_forgiving() {
        assert_eq!(normalize_fingerprint("AB:CD ef"), "abcdef");
        assert_eq!(normalize_fingerprint("abcdef"), "abcdef");
    }

    #[test]
    fn garbage_der_is_rejected_not_hashed() {
        assert!(spki_fingerprint(&[]).is_err());
        assert!(spki_fingerprint(&[0x30, 0x02, 0x01, 0x00]).is_err());
    }
}
