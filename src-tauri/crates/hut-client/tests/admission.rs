// The device side of admission by account key (src/admission.rs, CD11, #80),
// run over an in-memory link against a scripted host. The host's half is
// hut-server's `direct::admit`, tested in its own crate over real TLS; here the
// point is the device's messages: the challenge's method, the bytes it signs,
// the proof it sends, and how it reads the answer.

use std::pin::Pin;
use std::task::{Context, Poll};

use hut_proto::admission::{encode_message, key_message, AdmitChallenge, AdmitKeyProof, AdmitResult, MessageDecoder, EXPORTER_LEN};
use hut_proto::keys::{Algorithm, PublicKey};
use hut_client::admission::{admit_by_key, AdmitError, Exporter};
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

/// A host that offers `methods`, reads one proof, and answers with `result`.
/// Returns the proof it read, if any.
async fn host(mut io: DuplexStream, methods: Vec<String>, result: AdmitResult) -> Option<AdmitKeyProof> {
    let challenge = AdmitChallenge { nonce: NONCE.to_vec(), methods };
    io.write_all(&encode_message(&challenge)).await.ok()?;
    let mut decoder = MessageDecoder::new(4096);
    let mut chunk = [0u8; 256];
    let proof = loop {
        if let Some(proof) = decoder.next_message::<AdmitKeyProof>().ok()? {
            break proof;
        }
        let n = io.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        decoder.push(&chunk[..n]);
    };
    io.write_all(&encode_message(&result)).await.ok()?;
    Some(proof)
}

fn refused(reason: &str) -> AdmitResult {
    AdmitResult { admitted: false, reason: reason.into() }
}

#[tokio::test]
async fn the_device_signs_the_session_bound_message_and_is_admitted() {
    let (device_end, host_end) = tokio::io::duplex(4096);
    let host_task = tokio::spawn(host(host_end, vec!["key".into()], AdmitResult { admitted: true, reason: String::new() }));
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
