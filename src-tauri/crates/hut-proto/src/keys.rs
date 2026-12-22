// Keys and fingerprints for the direct link (docs/plans/conch-direct.html, §4).
//
// A public key is an algorithm tag plus the raw public bytes. Its text form is
// `<alg>:<standard base64>`, e.g. `ed25519:…`. A fingerprint is the SHA-256 of
// the raw public bytes, tagged with the same algorithm, and its text form is
// `<alg>:SHA256:<unpadded base64>`, the shape `ssh-keygen -l` uses for its
// SHA256 digests. Both serialize to those strings, so they read the same in
// JSON, in `authorized_devices`, and in the app.
//
// Only Ed25519 exists today; the tag leaves room for another algorithm without
// a format change. No signing or verifying happens here.

use std::fmt;
use std::str::FromStr;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};

/// A public-key algorithm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Algorithm {
    Ed25519,
}

impl Algorithm {
    /// Every algorithm this build knows.
    pub const ALL: [Algorithm; 1] = [Algorithm::Ed25519];

    /// The tag used in text forms.
    pub fn name(self) -> &'static str {
        match self {
            Algorithm::Ed25519 => "ed25519",
        }
    }

    /// Length of a raw public key of this algorithm, in bytes.
    pub fn public_key_len(self) -> usize {
        match self {
            Algorithm::Ed25519 => 32,
        }
    }

    /// The algorithm a tag names, if this build knows it.
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|a| a.name() == name)
    }
}

/// Why a key or fingerprint was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyError {
    /// The algorithm tag is not one this build knows.
    UnknownAlgorithm(String),
    /// The raw key is not the algorithm's length.
    BadLength { algorithm: Algorithm, got: usize },
    /// The text is not `<alg>:<base64>` or `<alg>:SHA256:<base64>`.
    Malformed(&'static str),
    /// The base64 does not decode.
    BadBase64,
}

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KeyError::UnknownAlgorithm(a) => write!(f, "unknown key algorithm {a:?}"),
            KeyError::BadLength { algorithm, got } => {
                write!(f, "{} public key must be {} bytes, got {got}", algorithm.name(), algorithm.public_key_len())
            }
            KeyError::Malformed(what) => write!(f, "malformed key text: {what}"),
            KeyError::BadBase64 => write!(f, "key is not valid base64"),
        }
    }
}

impl std::error::Error for KeyError {}

/// A raw public key with its algorithm.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PublicKey {
    algorithm: Algorithm,
    bytes: Vec<u8>,
}

impl PublicKey {
    /// A key from its raw bytes. Fails unless the length fits the algorithm.
    pub fn new(algorithm: Algorithm, bytes: Vec<u8>) -> Result<Self, KeyError> {
        if bytes.len() != algorithm.public_key_len() {
            return Err(KeyError::BadLength { algorithm, got: bytes.len() });
        }
        Ok(Self { algorithm, bytes })
    }

    pub fn algorithm(&self) -> Algorithm {
        self.algorithm
    }

    /// The raw public bytes.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// SHA-256 of the raw public bytes, tagged with this key's algorithm.
    pub fn fingerprint(&self) -> Fingerprint {
        Fingerprint { algorithm: self.algorithm, digest: Sha256::digest(&self.bytes).into() }
    }
}

impl fmt::Display for PublicKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.algorithm.name(), STANDARD.encode(&self.bytes))
    }
}

impl FromStr for PublicKey {
    type Err = KeyError;

    fn from_str(s: &str) -> Result<Self, KeyError> {
        let (alg, b64) = s.split_once(':').ok_or(KeyError::Malformed("expected <alg>:<base64>"))?;
        let algorithm = Algorithm::from_name(alg).ok_or_else(|| KeyError::UnknownAlgorithm(alg.to_string()))?;
        let bytes = STANDARD.decode(b64).map_err(|_| KeyError::BadBase64)?;
        Self::new(algorithm, bytes)
    }
}

/// The SHA-256 fingerprint of a public key, tagged with its algorithm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Fingerprint {
    algorithm: Algorithm,
    digest: [u8; 32],
}

impl Fingerprint {
    pub fn algorithm(&self) -> Algorithm {
        self.algorithm
    }

    /// The 32-byte SHA-256 digest.
    pub fn digest(&self) -> &[u8; 32] {
        &self.digest
    }
}

impl fmt::Display for Fingerprint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:SHA256:{}", self.algorithm.name(), STANDARD_NO_PAD.encode(self.digest))
    }
}

impl FromStr for Fingerprint {
    type Err = KeyError;

    fn from_str(s: &str) -> Result<Self, KeyError> {
        let mut parts = s.splitn(3, ':');
        let (Some(alg), Some("SHA256"), Some(b64)) = (parts.next(), parts.next(), parts.next()) else {
            return Err(KeyError::Malformed("expected <alg>:SHA256:<base64>"));
        };
        let algorithm = Algorithm::from_name(alg).ok_or_else(|| KeyError::UnknownAlgorithm(alg.to_string()))?;
        let raw = STANDARD_NO_PAD.decode(b64).map_err(|_| KeyError::BadBase64)?;
        let digest: [u8; 32] = raw.try_into().map_err(|_| KeyError::Malformed("SHA256 digest must be 32 bytes"))?;
        Ok(Self { algorithm, digest })
    }
}

impl Serialize for PublicKey {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for PublicKey {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = String::deserialize(d)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}

impl Serialize for Fingerprint {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Fingerprint {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = String::deserialize(d)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}
