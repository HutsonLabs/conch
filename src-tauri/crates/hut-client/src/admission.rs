// Admission by host-account key, the device's side (CD11, #80; docs/plans/
// conch-direct.html §3 D1, §4, §5 issue 11). The server's half is hut-server's
// `direct::admit`; the messages and the signed bytes are hut-proto's
// `admission` module, so both sides build the same thing.
//
// The caller has already completed the TLS handshake with its device key (no
// client certificate is sent by `DirectTransport` yet, CD13). This function
// runs on that link and does only the admission exchange:
//   1. read `AdmitChallenge`; it must offer the `key` method;
//   2. take this session's exporter (`EXPORTER_LABEL`, 32 bytes);
//   3. sign `key_message(nonce, exporter)` with the caller's signer. The signer
//      holds the account key (an ssh-agent or a key file on the device); this
//      crate reads no key from disk and never holds a private key;
//   4. send `AdmitKeyProof` naming the account's public key;
//   5. read `AdmitResult`. Admitted, or refused with one of hut-proto's REASONS.
// After a successful admission the server closes the link, and the device
// connects again on the device-key path.

use std::fmt;

use hut_proto::admission::{self, AdmitChallenge, AdmitKeyProof, AdmitMethod, AdmitResult, MessageDecoder, EXPORTER_LABEL, EXPORTER_LEN, REASONS};
use hut_proto::keys::PublicKey;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::direct::DirectStream;

/// The largest admission message read.
const MAX_MESSAGE: usize = 4096;

/// A TLS link that can export the keying material the proof is bound to.
pub trait Exporter {
    /// The `EXPORTER_LABEL` value for this session, or `None` if the link has none.
    fn export(&self) -> Option<[u8; EXPORTER_LEN]>;
}

impl Exporter for DirectStream {
    fn export(&self) -> Option<[u8; EXPORTER_LEN]> {
        let mut out = [0u8; EXPORTER_LEN];
        self.get_ref().1.export_keying_material(&mut out[..], EXPORTER_LABEL, None).ok()?;
        Some(out)
    }
}

/// Why admission did not complete. `Display` is a short sentence; the server's
/// reason is one of hut-proto's `REASONS`, never free text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdmitError {
    /// The link ended, or a message did not arrive whole.
    Closed,
    /// The server sent something that is not an admission message.
    Malformed,
    /// The server does not accept the `key` method.
    NoKeyMethod,
    /// The link has no keying material to bind the proof to.
    NoExporter,
    /// The signer declined or failed to sign.
    SignerFailed,
    /// The server refused, with this reason code.
    Refused(&'static str),
}

impl fmt::Display for AdmitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            AdmitError::Closed => "The host closed the connection before admitting this device.",
            AdmitError::Malformed => "The host sent an admission message that couldn't be read.",
            AdmitError::NoKeyMethod => "The host doesn't accept account-key admission.",
            AdmitError::NoExporter => "The secure connection can't be bound for admission.",
            AdmitError::SignerFailed => "The account key couldn't sign the admission challenge.",
            AdmitError::Refused(_) => "The host didn't admit this device with that account key.",
        })
    }
}

impl std::error::Error for AdmitError {}

/// Admit this device by `account`, a key the host account lists in its
/// authorized_keys. `sign` signs the bytes it is given with the private half
/// of `account`, and returns `None` if it can't. On `Ok`, the host has recorded
/// this device's key.
pub async fn admit_by_key<S>(link: &mut S, account: &PublicKey, sign: impl FnOnce(&[u8]) -> Option<Vec<u8>>) -> Result<(), AdmitError>
where
    S: AsyncRead + AsyncWrite + Exporter + Unpin,
{
    let mut decoder = MessageDecoder::new(MAX_MESSAGE);
    let challenge: AdmitChallenge = read_message(link, &mut decoder).await?;
    if !challenge.methods.iter().any(|m| m == AdmitMethod::Key.name()) {
        return Err(AdmitError::NoKeyMethod);
    }
    let exporter = link.export().ok_or(AdmitError::NoExporter)?;
    let message = admission::key_message(&challenge.nonce, &exporter);
    let signature = sign(&message).ok_or(AdmitError::SignerFailed)?;
    let proof = AdmitKeyProof { key: account.to_string(), signature };
    link.write_all(&admission::encode_message(&proof)).await.map_err(|_| AdmitError::Closed)?;
    link.flush().await.map_err(|_| AdmitError::Closed)?;

    let result: AdmitResult = read_message(link, &mut decoder).await?;
    if result.admitted {
        return Ok(());
    }
    match REASONS.iter().find(|r| **r == result.reason) {
        Some(reason) => Err(AdmitError::Refused(reason)),
        None => Err(AdmitError::Malformed),
    }
}

/// The next whole message from `link`.
async fn read_message<S, M>(link: &mut S, decoder: &mut MessageDecoder) -> Result<M, AdmitError>
where
    S: AsyncRead + Unpin,
    M: prost::Message + Default,
{
    let mut chunk = [0u8; 1024];
    loop {
        match decoder.next_message::<M>() {
            Ok(Some(message)) => return Ok(message),
            Ok(None) => {}
            Err(_) => return Err(AdmitError::Malformed),
        }
        let n = link.read(&mut chunk).await.map_err(|_| AdmitError::Closed)?;
        if n == 0 {
            return Err(AdmitError::Closed);
        }
        decoder.push(&chunk[..n]);
    }
}
