// The direct listener's certificate (CD10, #79; docs/plans/conch-direct.html
// §3 D2). The server's self-signed X.509 is built here, from the identity key
// that `identity` owns (`identity::pkcs8`), and nowhere else: rcgen may be named
// only in crates/conch-server/src/direct/. It is a pure function of the key (Ed25519
// signatures are deterministic, and the name, serial and validity are fixed), so
// `identity --json` and the listener always present the same bytes.

use std::io;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hut_proto::identity::IdentityInfo;
use hut_proto::keys::PublicKey;

use crate::identity;

/// The common name of the self-signed certificate. Not a host name: clients
/// pin the certificate's bytes, not its name.
const CERT_NAME: &str = "conch-server";

/// The DER of the self-signed certificate for the identity key: what the
/// direct listener presents and what `identity --json` reports as `cert`.
/// Deterministic for a given key (see the module comment).
pub fn certificate_der(data: &Path) -> io::Result<Vec<u8>> {
    let key = rcgen::KeyPair::try_from(identity::pkcs8(data)?.as_slice()).map_err(io::Error::other)?;
    let mut params = rcgen::CertificateParams::new(vec![CERT_NAME.to_string()]).map_err(io::Error::other)?;
    params.not_before = rcgen::date_time_ymd(2000, 1, 1);
    params.not_after = rcgen::date_time_ymd(9999, 12, 31);
    params.serial_number = Some(rcgen::SerialNumber::from(1u64));
    let cert = params.self_signed(&key).map_err(io::Error::other)?;
    Ok(cert.der().to_vec())
}

/// The identity's `IdentityInfo`: the key and addresses as given, the port,
/// and the certificate the listener presents (base64 DER).
pub fn identity_info(data: &Path, key: PublicKey, addresses: Vec<String>, port: u16) -> io::Result<IdentityInfo> {
    Ok(IdentityInfo {
        key,
        addresses,
        port,
        cert: Some(STANDARD.encode(certificate_der(data)?)),
    })
}
