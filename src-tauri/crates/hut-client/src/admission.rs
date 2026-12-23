// Admission on the device's side (CD11, #80: by account key; CD12, #81: by
// account password; docs/plans/conch-direct.html §3 D1, §4, §5 issues 11 and
// 12). The server's half is conch-server's `direct::admit`; the messages and the
// signed bytes are hut-proto's `admission` module, so both sides build the same thing.
//
// The caller has already completed the TLS handshake with its device key (no
// client certificate is sent by `DirectTransport` yet, CD13). These functions
// run on that link and do only the admission exchange:
//   1. read `AdmitChallenge`; it must offer the method used;
//   2. send `AdmitChoice` naming the method;
//   key:      3. take this session's exporter (`EXPORTER_LABEL`, 32 bytes), sign
//                `key_message(nonce, exporter)` with the caller's signer (an
//                ssh-agent or a key file; this crate reads no key from disk and
//                never holds a private key), send `AdmitKeyProof`;
//   password: 3. ask the caller's callback for the password, send `AdmitPassword`
//                (account and password). This crate reads nothing from disk or
//                the Keychain; the password is cleared once it is sent;
//   4. read `AdmitResult`. Admitted, or refused with one of hut-proto's REASONS.
// After a successful admission the server closes the link, and the device
// connects again on the device-key path.

use std::fmt;

use hut_proto::admission::{
    self, AdmitChallenge, AdmitChoice, AdmitKeyProof, AdmitMethod, AdmitPassword, AdmitResult, MessageDecoder, EXPORTER_LABEL, EXPORTER_LEN, REASONS,
};
use hut_proto::keys::PublicKey;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroize;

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
    /// The host does not accept the `password` method.
    NoPasswordMethod,
    /// The caller gave no password.
    NoPassword,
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
            AdmitError::NoPasswordMethod => "The host doesn't accept account-password admission.",
            AdmitError::NoPassword => "No account password was given.",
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
    let challenge = begin(link, &mut decoder, AdmitMethod::Key).await?;
    let exporter = link.export().ok_or(AdmitError::NoExporter)?;
    let message = admission::key_message(&challenge.nonce, &exporter);
    let signature = sign(&message).ok_or(AdmitError::SignerFailed)?;
    let proof = AdmitKeyProof { key: account.to_string(), signature };
    link.write_all(&admission::encode_message(&proof)).await.map_err(|_| AdmitError::Closed)?;
    link.flush().await.map_err(|_| AdmitError::Closed)?;

    finish(link, &mut decoder).await.map(|_| ())
}

/// Admit this device by the host account's password (CD12). `password` is asked
/// for once, after the host has accepted the method; `account` is the account
/// name the host runs as. On `Ok`, the host has recorded this device's key, and
/// the value is the host's identity fingerprint, for the first-seen prompt (CD14).
/// This crate holds no password after the call: the copy it sent is zeroized.
pub async fn admit_by_password<S>(link: &mut S, account: &str, password: impl FnOnce() -> Option<String>) -> Result<String, AdmitError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut decoder = MessageDecoder::new(MAX_MESSAGE);
    begin(link, &mut decoder, AdmitMethod::Password).await?;
    let Some(secret) = password() else {
        return Err(AdmitError::NoPassword);
    };
    let mut proof = AdmitPassword { account: account.to_string(), password: secret };
    let mut bytes = admission::encode_message(&proof);
    proof.password.zeroize();
    let sent = async {
        link.write_all(&bytes).await.map_err(|_| AdmitError::Closed)?;
        link.flush().await.map_err(|_| AdmitError::Closed)
    }
    .await;
    bytes.zeroize();
    sent?;
    finish(link, &mut decoder).await
}

/// Reads the challenge, checks that the host offers `method`, and names it.
async fn begin<S>(link: &mut S, decoder: &mut MessageDecoder, method: AdmitMethod) -> Result<AdmitChallenge, AdmitError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let challenge: AdmitChallenge = read_message(link, decoder).await?;
    if !challenge.methods.iter().any(|m| m == method.name()) {
        return Err(match method {
            AdmitMethod::Key => AdmitError::NoKeyMethod,
            AdmitMethod::Password => AdmitError::NoPasswordMethod,
        });
    }
    let choice = AdmitChoice { method: method.name().to_string() };
    link.write_all(&admission::encode_message(&choice)).await.map_err(|_| AdmitError::Closed)?;
    link.flush().await.map_err(|_| AdmitError::Closed)?;
    Ok(challenge)
}

/// Reads the host's answer. On admission, its host fingerprint.
async fn finish<S>(link: &mut S, decoder: &mut MessageDecoder) -> Result<String, AdmitError>
where
    S: AsyncRead + Unpin,
{
    let result: AdmitResult = read_message(link, decoder).await?;
    if result.admitted {
        return Ok(result.host_fingerprint);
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
