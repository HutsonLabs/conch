// `conch-server identity --json`: what a server tells the installer and the app
// about itself (docs/plans/conch-direct.html, §2 and §4). The server key is
// `identity.key` in its data dir, made on first run; the app pins its
// fingerprint, and the addresses and port are where a direct dial starts.
//
// Shape:
//   {"key":"ed25519:<base64>","addresses":["192.0.2.10","fd7a::1"],"port":7488,
//    "cert":"<base64 DER>"}
// The fingerprint is not in the JSON: a reader computes it from `key`
// (`PublicKey::fingerprint`), so it cannot disagree with the key.
//
// `cert` (CD10, #79) is the self-signed certificate the direct listener
// presents, built from the identity key, so the pin a client keeps is the
// server's identity. It is optional and additive: JSON from a server that
// predates it has no `cert`, and parses with `cert: None`.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::keys::PublicKey;

/// The default direct port (`direct.port`).
pub const DEFAULT_PORT: u16 = 7488;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IdentityInfo {
    /// The server's public identity key.
    pub key: PublicKey,
    /// Addresses the server listens on, as IP literals, in its preference order.
    pub addresses: Vec<String>,
    /// The port the direct listener is on.
    pub port: u16,
    /// The DER of the self-signed certificate the direct listener presents,
    /// base64 (standard alphabet). Absent from JSON that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert: Option<String>,
}

impl IdentityInfo {
    /// The compact JSON `identity --json` prints.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("IdentityInfo has no non-string map keys")
    }

    /// Parse what `identity --json` printed.
    pub fn from_json(text: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(text)
    }

    /// The certificate's DER: `None` if the server didn't report one, an
    /// error if what it reported isn't base64.
    pub fn cert_der(&self) -> Option<Result<Vec<u8>, base64::DecodeError>> {
        self.cert.as_deref().map(|c| STANDARD.decode(c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::Algorithm;

    fn info(cert: Option<&str>) -> IdentityInfo {
        IdentityInfo {
            key: PublicKey::new(Algorithm::Ed25519, vec![3; 32]).unwrap(),
            addresses: vec!["192.0.2.10".into()],
            port: DEFAULT_PORT,
            cert: cert.map(str::to_string),
        }
    }

    #[test]
    fn json_without_cert_still_parses() {
        let old = format!(r#"{{"key":"{}","addresses":["192.0.2.10"],"port":7488}}"#, info(None).key);
        let parsed = IdentityInfo::from_json(&old).unwrap();
        assert_eq!(parsed.cert, None);
        assert_eq!(parsed.cert_der(), None);
        assert_eq!(parsed, info(None));
        assert!(!info(None).to_json().contains("cert"), "no cert, no field");
    }

    #[test]
    fn cert_round_trips_and_decodes() {
        let der = vec![0x30, 0x03, 0x02, 0x01, 0x05];
        let encoded = STANDARD.encode(&der);
        let with = info(Some(&encoded));
        let back = IdentityInfo::from_json(&with.to_json()).unwrap();
        assert_eq!(back, with);
        assert_eq!(back.cert_der().unwrap().unwrap(), der);
        assert!(info(Some("%%not base64%%")).cert_der().unwrap().is_err());
    }
}
