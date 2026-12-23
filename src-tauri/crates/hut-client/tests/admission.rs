// The device side of admission by account key (src/admission.rs, CD11, #80) and
// by account password (CD12, #81), run over an in-memory link against a
// scripted host. The host's half is
// conch-server's `direct::admit`, tested in its own crate over real TLS; here the
// point is the device's messages: the challenge's method, the bytes it signs,
// the proof it sends, and how it reads the answer.

use std::pin::Pin;
use std::task::{Context, Poll};

use hut_proto::admission::{encode_message, key_message, AdmitChallenge, AdmitChoice, AdmitKeyProof, AdmitPassword, AdmitResult, MessageDecoder, EXPORTER_LEN};
use hut_proto::keys::{Algorithm, PublicKey};
use hut_client::admission::{admit_by_key, admit_by_password, AdmitError, Exporter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf};

const EXPORTER: [u8; EXPORTER_LEN] = [4; EXPORTER_LEN];
const NONCE: [u8; 32] = [9; 32];

/// The device's end of the link, with a fixed exporter standing in for TLS.
struct Link {
    io: DuplexStream,
}

impl AsyncRead for Link {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for Link {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

impl Exporter for Link {
    fn export(&self) -> Option<[u8; EXPORTER_LEN]> {
        Some(EXPORTER)
    }
}

fn account() -> PublicKey {
    PublicKey::new(Algorithm::Ed25519, vec![7; 32]).unwrap()
}

/// The next message of type `M` the host reads from the device.
async fn next<M: prost::Message + Default>(io: &mut DuplexStream, decoder: &mut MessageDecoder) -> Option<M> {
    let mut chunk = [0u8; 256];
    loop {
        if let Some(message) = decoder.next_message::<M>().ok()? {
            return Some(message);
        }
        let n = io.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        decoder.push(&chunk[..n]);
    }
}

/// A host that offers `methods`, reads the device's choice and one proof, and
/// answers with `result`. Returns the proof it read, if any.
async fn host(mut io: DuplexStream, methods: Vec<String>, result: AdmitResult) -> Option<AdmitKeyProof> {
    let challenge = AdmitChallenge { nonce: NONCE.to_vec(), methods };
    io.write_all(&encode_message(&challenge)).await.ok()?;
    let mut decoder = MessageDecoder::new(4096);
    let choice: AdmitChoice = next(&mut io, &mut decoder).await?;
    assert_eq!(choice.method, "key", "the device names the method it proves");
    let proof: AdmitKeyProof = next(&mut io, &mut decoder).await?;
    io.write_all(&encode_message(&result)).await.ok()?;
    Some(proof)
}

/// A host that offers `methods`, reads the device's choice and its password
/// proof, and answers with `result`. Returns the password proof it read, if any.
async fn host_password(mut io: DuplexStream, methods: Vec<String>, result: AdmitResult) -> Option<AdmitPassword> {
    let challenge = AdmitChallenge { nonce: NONCE.to_vec(), methods };
    io.write_all(&encode_message(&challenge)).await.ok()?;
    let mut decoder = MessageDecoder::new(4096);
    let choice: AdmitChoice = next(&mut io, &mut decoder).await?;
    assert_eq!(choice.method, "password");
    let proof: AdmitPassword = next(&mut io, &mut decoder).await?;
    io.write_all(&encode_message(&result)).await.ok()?;
    Some(proof)
}

fn refused(reason: &str) -> AdmitResult {
    hut_proto::admission::refusal(reason)
}

fn admitted_by(host_fingerprint: &str) -> AdmitResult {
    AdmitResult { admitted: true, reason: String::new(), host_fingerprint: host_fingerprint.into() }
}

#[tokio::test]
async fn the_device_signs_the_session_bound_message_and_is_admitted() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host(host_end, vec!["key".into()], admitted_by("SHA256:host")));
    let mut link = Link { io: device_end };
    let mut signed = Vec::new();
    let result = admit_by_key(&mut link, &account(), |m| {
        signed = m.to_vec();
        Some(vec![5; 64])
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(signed, key_message(&NONCE, &EXPORTER), "the signature covers the nonce and this session's exporter");
    let proof = host_task.await.unwrap().expect("the host read a proof");
    assert_eq!(proof.key, account().to_string());
    assert_eq!(proof.signature, vec![5; 64]);
}

#[tokio::test]
async fn a_refusal_is_reported_with_the_servers_reason_code() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    tokio::spawn(host(host_end, vec!["key".into()], refused("unknown_key")));
    let mut link = Link { io: device_end };
    let result = admit_by_key(&mut link, &account(), |_| Some(vec![1; 64])).await;
    assert_eq!(result, Err(AdmitError::Refused("unknown_key")));
}

#[tokio::test]
async fn a_host_that_does_not_offer_key_admission_is_not_asked_for_a_proof() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host(host_end, vec!["password".into()], refused("method_not_allowed")));
    let mut link = Link { io: device_end };
    let mut asked = false;
    let result = admit_by_key(&mut link, &account(), |_| {
        asked = true;
        Some(vec![1; 64])
    })
    .await;
    assert_eq!(result, Err(AdmitError::NoKeyMethod));
    assert!(!asked, "no signature is made for a method the host does not accept");
    drop(link);
    let _ = host_task.await;
}

#[tokio::test]
async fn a_signer_that_declines_sends_no_proof() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host(host_end, vec!["key".into()], refused("bad_signature")));
    let mut link = Link { io: device_end };
    let result = admit_by_key(&mut link, &account(), |_| None).await;
    assert_eq!(result, Err(AdmitError::SignerFailed));
    drop(link);
    assert!(host_task.await.unwrap().is_none(), "the host read no proof");
}

// ---------------------------------------------------------------------------
// Admission by account password (CD12, #81)
// ---------------------------------------------------------------------------

const SECRET: &str = "hunter2-secret-passphrase";

#[tokio::test]
async fn the_right_password_is_sent_and_the_host_fingerprint_is_returned() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host_password(host_end, vec!["key".into(), "password".into()], admitted_by("SHA256:host")));
    let mut link = Link { io: device_end };
    let result = admit_by_password(&mut link, "alice", || Some(SECRET.to_string())).await;
    assert_eq!(result, Ok("SHA256:host".to_string()), "the host's fingerprint is returned for the first-seen prompt");
    let proof = host_task.await.unwrap().expect("the host read a password proof");
    assert_eq!(proof.account, "alice");
    assert_eq!(proof.password, SECRET);
}

#[tokio::test]
async fn a_refused_password_reports_the_reason_and_never_the_password() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    tokio::spawn(host_password(host_end, vec!["key".into(), "password".into()], refused("bad_password")));
    let mut link = Link { io: device_end };
    let result = admit_by_password(&mut link, "alice", || Some(SECRET.to_string())).await;
    assert_eq!(result, Err(AdmitError::Refused("bad_password")));
    let text = format!("{result:?}");
    assert!(!text.contains(SECRET), "{text}");
}

#[tokio::test]
async fn a_rate_limited_host_says_so() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    tokio::spawn(host_password(host_end, vec!["password".into()], refused("rate_limited")));
    let mut link = Link { io: device_end };
    let result = admit_by_password(&mut link, "alice", || Some(SECRET.to_string())).await;
    assert_eq!(result, Err(AdmitError::Refused("rate_limited")));
}

#[tokio::test]
async fn a_host_that_does_not_offer_password_is_not_sent_one() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host_password(host_end, vec!["key".into()], refused("method_not_allowed")));
    let mut link = Link { io: device_end };
    let mut asked = false;
    let result = admit_by_password(&mut link, "alice", || {
        asked = true;
        Some(SECRET.to_string())
    })
    .await;
    assert_eq!(result, Err(AdmitError::NoPasswordMethod));
    assert!(!asked, "no password is asked for a method the host does not accept");
    drop(link);
    assert!(host_task.await.unwrap().is_none(), "the host read no password");
}

#[tokio::test]
async fn a_caller_with_no_password_sends_nothing() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host_password(host_end, vec!["password".into()], refused("bad_password")));
    let mut link = Link { io: device_end };
    let result = admit_by_password(&mut link, "alice", || None).await;
    assert_eq!(result, Err(AdmitError::NoPassword));
    drop(link);
    assert!(host_task.await.unwrap().is_none(), "the host read no password");
}

#[test]
fn no_admission_error_text_contains_the_password() {
    let errors = [
        AdmitError::Closed,
        AdmitError::Malformed,
        AdmitError::NoKeyMethod,
        AdmitError::NoPasswordMethod,
        AdmitError::NoExporter,
        AdmitError::SignerFailed,
        AdmitError::NoPassword,
        AdmitError::Refused("bad_password"),
    ];
    for e in errors {
        assert!(!format!("{e}").contains(SECRET), "{e}");
        assert!(!format!("{e:?}").contains(SECRET), "{e:?}");
    }
    let proof = AdmitPassword { account: "alice".into(), password: SECRET.into() };
    assert!(!format!("{proof:?}").contains(SECRET), "the password's Debug hides it");
}

