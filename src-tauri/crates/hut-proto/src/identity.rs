// `conch-server identity --json`: what a server tells the installer and the app
// about itself (docs/plans/conch-direct.html, §2 and §4). The server key is
// `identity.key` in its data dir, made on first run; the app pins its
// fingerprint, and the addresses and port are where a direct dial starts.
//
// Shape:
//   {"key":"ed25519:<base64>","addresses":["192.0.2.10","fd7a::1"],"port":7488}
// The fingerprint is not in the JSON: a reader computes it from `key`
// (`PublicKey::fingerprint`), so it cannot disagree with the key.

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
}
