// Admission of a new device on the direct link (docs/plans/conch-direct.html,
// §4): the messages that run inside the PQ TLS session before any hut-proto
// frame. A device is admitted by one of two methods, which the server names in
// its challenge:
//
//   key       the device signs the server's nonce (bound to the TLS session by
//             the exporter) with a key in the account's authorized_keys;
//   password  the device sends the account password, which the host checks.
//
// On success the device's own key is added to authorized_devices. The messages
// are prost, like the rest of the protocol, and are only types here: no
// signing, checking, or rate limiting happens in this crate.

use std::fmt;

/// An admission method, as named on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmitMethod {
    Key,
    Password,
}

impl AdmitMethod {
    /// Every method, in the order a server prefers them.
    pub const ALL: [AdmitMethod; 2] = [AdmitMethod::Key, AdmitMethod::Password];

    /// The name a challenge lists the method by, and authorized_devices records it by.
    pub fn name(self) -> &'static str {
        match self {
            AdmitMethod::Key => "key",
            AdmitMethod::Password => "password",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|m| m.name() == name)
    }
}

/// Server → device: the nonce to sign, and the methods this account accepts.
#[derive(Clone, PartialEq, prost::Message)]
pub struct AdmitChallenge {
    /// Random bytes, fresh per attempt.
    #[prost(bytes = "vec", tag = "1")]
    pub nonce: Vec<u8>,
    /// Accepted methods by name (`key`, `password`), in preference order.
    #[prost(string, repeated, tag = "2")]
    pub methods: Vec<String>,
}

/// Device → server, method `key`: the device's public key (text form) and its
/// signature over the challenge.
#[derive(Clone, PartialEq, prost::Message)]
pub struct AdmitKeyProof {
    /// The public key, `ed25519:<base64>`.
    #[prost(string, tag = "1")]
    pub key: String,
    #[prost(bytes = "vec", tag = "2")]
    pub signature: Vec<u8>,
}

/// Device → server, method `password`: the account and its password. The
/// password is secret, so `Debug` (written by hand, `skip_debug`) does not print it.
#[derive(Clone, PartialEq, prost::Message)]
#[prost(skip_debug)]
pub struct AdmitPassword {
    #[prost(string, tag = "1")]
    pub account: String,
    #[prost(string, tag = "2")]
    pub password: String,
}

impl fmt::Debug for AdmitPassword {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AdmitPassword").field("account", &self.account).field("password", &"<redacted>").finish()
    }
}

/// Server → device: the outcome. `reason` is one of [`REASONS`] when refused.
#[derive(Clone, PartialEq, prost::Message)]
pub struct AdmitResult {
    #[prost(bool, tag = "1")]
    pub admitted: bool,
    #[prost(string, tag = "2")]
    pub reason: String,
}

/// Reason codes an [`AdmitResult`] refusal carries. Free text is never sent.
pub const REASONS: [&str; 5] = ["bad_signature", "unknown_key", "bad_password", "rate_limited", "method_not_allowed"];
