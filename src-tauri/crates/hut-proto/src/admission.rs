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
//
// The device names its method first: after the challenge it sends one
// `AdmitChoice` (CD12), then the message for that method (`AdmitKeyProof`, or
// `AdmitPassword`). The two proofs have the same wire shape, so the choice is
// what tells the host which one it is reading.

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

/// Device → server: the method the proof that follows is for (`key` or `password`).
#[derive(Clone, PartialEq, prost::Message)]
pub struct AdmitChoice {
    #[prost(string, tag = "1")]
    pub method: String,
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
/// On admission, `host_fingerprint` is the server's identity fingerprint (the
/// first-seen prompt on the device shows it, CD14); it is empty when refused.
#[derive(Clone, PartialEq, prost::Message)]
pub struct AdmitResult {
    #[prost(bool, tag = "1")]
    pub admitted: bool,
    #[prost(string, tag = "2")]
    pub reason: String,
    #[prost(string, tag = "3")]
    pub host_fingerprint: String,
}

/// Reason codes an [`AdmitResult`] refusal carries. Free text is never sent.
pub const REASONS: [&str; 5] = ["bad_signature", "unknown_key", "bad_password", "rate_limited", "method_not_allowed"];

/// The default `AdmitResult` for a refusal with `reason`.
pub fn refusal(reason: &str) -> AdmitResult {
    AdmitResult { admitted: false, reason: reason.to_string(), host_fingerprint: String::new() }
}

// ---------------------------------------------------------------------------
// The key method's binding and framing (CD11, #80)
// ---------------------------------------------------------------------------

/// The TLS exporter label for the `key` method's challenge (RFC 5705 export of
/// the session the challenge is sent on).
pub const EXPORTER_LABEL: &[u8] = b"EXPORTER-conch-admit-key-v1";

/// Bytes exported under [`EXPORTER_LABEL`] (no context).
pub const EXPORTER_LEN: usize = 32;

/// Bytes of a server-chosen nonce.
pub const NONCE_LEN: usize = 32;

/// Seconds a challenge's nonce stays valid after it is issued.
pub const CHALLENGE_TTL_SECS: u64 = 60;

/// What a `key` proof's signature covers: a domain tag, the nonce (length
/// prefixed), then the TLS exporter value of the session it was issued on. A
/// signature over one session's exporter is useless on any other session.
pub fn key_message(nonce: &[u8], exporter: &[u8]) -> Vec<u8> {
    let mut m = b"conch-admit-key-v1\0".to_vec();
    m.extend_from_slice(&(nonce.len() as u32).to_be_bytes());
    m.extend_from_slice(nonce);
    m.extend_from_slice(exporter);
    m
}

/// A message on the admission channel, length-delimited (a protobuf varint
/// length, then the message), as prost writes it.
pub fn encode_message<M: prost::Message>(message: &M) -> Vec<u8> {
    message.encode_length_delimited_to_vec()
}

/// Why bytes on the admission channel are not a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    /// The length prefix is longer than the decoder allows.
    TooLong,
    /// The length prefix is not a varint.
    BadLength,
    /// The message does not decode.
    Malformed,
}

/// Reads length-delimited messages from a byte stream, one at a time. Feed it
/// what arrives with [`push`](Self::push) and take whole messages with
/// [`next`](Self::next).
#[derive(Debug, Clone)]
pub struct MessageDecoder {
    buf: Vec<u8>,
    max_len: usize,
}

impl MessageDecoder {
    /// A decoder that refuses any message longer than `max_len` bytes.
    pub fn new(max_len: usize) -> Self {
        Self { buf: Vec::new(), max_len }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next whole message, or `None` while one is still arriving.
    pub fn next_message<M: prost::Message + Default>(&mut self) -> Result<Option<M>, DecodeError> {
        let mut len: u64 = 0;
        let mut header = 0;
        loop {
            let Some(&byte) = self.buf.get(header) else { return Ok(None) };
            if header >= 10 {
                return Err(DecodeError::BadLength);
            }
            len |= u64::from(byte & 0x7f) << (7 * header);
            header += 1;
            if byte & 0x80 == 0 {
                break;
            }
        }
        let len = usize::try_from(len).map_err(|_| DecodeError::TooLong)?;
        if len > self.max_len {
            return Err(DecodeError::TooLong);
        }
        if self.buf.len() < header + len {
            return Ok(None);
        }
        let message = M::decode(&self.buf[header..header + len]).map_err(|_| DecodeError::Malformed)?;
        // The bytes may be a password: clear them before they are dropped.
        self.buf[..header + len].fill(0);
        self.buf.drain(..header + len);
        Ok(Some(message))
    }
}
