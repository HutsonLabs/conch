// Admission by host-account key (CD11, #80; docs/plans/conch-direct.html §3 D1,
// §4, §5 issue 11). A device whose key is not yet in `authorized_devices` may
// still open the TLS session (its key is proven by the handshake), and then
// asks to be admitted. Nothing else on the link is read until admission
// succeeds; a refused device is closed.
//
// The flow, on the TLS session the device's key was proven on:
//   1. The server draws a 32-byte nonce and sends `AdmitChallenge` with the
//      methods it accepts (`key` only here; `password` is CD12).
//   2. The device sends `AdmitKeyProof`: the public key of an `ed25519` line in
//      the account's authorized_keys (`authorized_keys`, which says which lines
//      count), and a signature over `key_message(nonce, exporter)`. The exporter
//      is 32 bytes of the TLS session under `EXPORTER_LABEL`, so the signature
//      is good for this session only.
//   3. The server checks, in order: the nonce is still within its 60 s; the key
//      parses; the signature verifies with that key; the key is usable from
//      this connection's address (`authorized_keys::read_usable`).
//   4. On success the device's own key (the one the handshake proved) is added
//      to `authorized_devices` (`devices::add`), `AdmitResult{admitted}` is
//      sent, and the connection ends. The device reconnects on the device-key
//      path, as an admitted device.
//   A refusal sends `AdmitResult{admitted: false, reason}` with one of
//   `hut_proto::admission::REASONS` (free text is never sent), then ends.
//
// Replay. The nonce is drawn for this connection and is consumed by the one
// proof read here; a second proof on the connection is never read. A proof from
// an earlier session carries that session's exporter, so it fails the signature
// on any other session. Expiry is checked at the proof's arrival.

use std::io::{self, Read, Write};
use std::net::{IpAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hut_proto::admission::{
    self, AdmitChallenge, AdmitKeyProof, AdmitMethod, AdmitResult, MessageDecoder, CHALLENGE_TTL_SECS, EXPORTER_LABEL,
    EXPORTER_LEN, NONCE_LEN,
};
use hut_proto::keys::{Algorithm, PublicKey};
use ring::rand::{SecureRandom, SystemRandom};
use rustls::server::ServerConnection;
use rustls::StreamOwned;

use super::authorized_keys;
use crate::devices;
use crate::log::{log, Level};

/// The largest admission message read. A proof is about 160 bytes.
const MAX_MESSAGE: usize = 4096;

/// How long a fresh nonce stays valid (hut-proto's `CHALLENGE_TTL_SECS`).
pub const TTL: Duration = Duration::from_secs(CHALLENGE_TTL_SECS);

/// Run admission for `device` on `tls`. Returns `true` if the device was
/// admitted (and is now in `authorized_devices`). Every failure is logged
/// without key text, and a refusal is sent to the device with its reason.
pub fn run(
    tls: &mut StreamOwned<ServerConnection, TcpStream>,
    remote: IpAddr,
    device: &PublicKey,
    data: &Path,
    keys_file: &Path,
) -> bool {
    let nonce = match fresh_nonce() {
        Ok(n) => n,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: {e}"));
            return false;
        }
    };
    let issued = Instant::now();
    let challenge = AdmitChallenge { nonce: nonce.to_vec(), methods: vec![AdmitMethod::Key.name().to_string()] };
    if let Err(e) = send(tls, &admission::encode_message(&challenge)) {
        log(Level::Warn, format_args!("direct: admission for {remote} failed: sending the challenge: {e}"));
        return false;
    }

    let proof = match read_proof(tls) {
        Ok(proof) => proof,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} ended without a proof: {e}"));
            return false;
        }
    };
    if issued.elapsed() > TTL {
        return refuse(tls, remote, device, "bad_signature", "the challenge expired");
    }
    let account_key: PublicKey = match proof.key.parse() {
        Ok(key) => key,
        Err(_) => return refuse(tls, remote, device, "unknown_key", "the proof's key does not parse"),
    };
    let mut exporter = [0u8; EXPORTER_LEN];
    if tls.conn.export_keying_material(&mut exporter[..], EXPORTER_LABEL, None).is_err() {
        return refuse(tls, remote, device, "bad_signature", "the session has no exporter");
    }
    let message = admission::key_message(&nonce, &exporter);
    if !verify(&account_key, &message, &proof.signature) {
        return refuse(tls, remote, device, "bad_signature", "the signature does not verify");
    }
    let usable = match authorized_keys::read_usable(keys_file, remote) {
        Ok(usable) => usable,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: reading the account's keys: {e}"));
            return false;
        }
    };
    if !usable.lists(&account_key) {
        return refuse(tls, remote, device, "unknown_key", "the key is not usable from here");
    }

    let label = format!("account key {}", account_key.fingerprint());
    let added_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    match devices::add(data, device.clone(), AdmitMethod::Key, &label, added_at) {
        Ok(_) | Err(devices::Error::AlreadyAdmitted(_)) => {}
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: recording the device: {e}"));
            return false;
        }
    }
    let result = AdmitResult { admitted: true, reason: String::new() };
    let _ = send(tls, &admission::encode_message(&result));
    log(Level::Info, format_args!("direct: admitted device {} from {remote} by account key {}", device.fingerprint(), account_key.fingerprint()));
    true
}

/// Refuse: log it, send the reason code (one of `REASONS`), and report `false`.
fn refuse(tls: &mut StreamOwned<ServerConnection, TcpStream>, remote: IpAddr, device: &PublicKey, reason: &str, why: &str) -> bool {
    log(Level::Warn, format_args!("direct: refused admission of {} from {remote}: {why}", device.fingerprint()));
    let result = AdmitResult { admitted: false, reason: reason.to_string() };
    let _ = send(tls, &admission::encode_message(&result));
    false
}

fn fresh_nonce() -> io::Result<[u8; NONCE_LEN]> {
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new().fill(&mut nonce).map_err(|_| io::Error::other("no randomness"))?;
    Ok(nonce)
}

fn send(tls: &mut StreamOwned<ServerConnection, TcpStream>, bytes: &[u8]) -> io::Result<()> {
    tls.write_all(bytes)?;
    tls.flush()
}

/// The next `AdmitKeyProof` on the link, or why there isn't one.
fn read_proof(tls: &mut StreamOwned<ServerConnection, TcpStream>) -> io::Result<AdmitKeyProof> {
    let mut decoder = MessageDecoder::new(MAX_MESSAGE);
    let mut chunk = [0u8; 1024];
    loop {
        match decoder.next_message::<AdmitKeyProof>() {
            Ok(Some(proof)) => return Ok(proof),
            Ok(None) => {}
            Err(e) => return Err(io::Error::new(io::ErrorKind::InvalidData, format!("{e:?}"))),
        }
        let n = tls.read(&mut chunk)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the device closed the link"));
        }
        decoder.push(&chunk[..n]);
    }
}

/// Whether `signature` is `key`'s ed25519 signature over `message`.
fn verify(key: &PublicKey, message: &[u8], signature: &[u8]) -> bool {
    if key.algorithm() != Algorithm::Ed25519 {
        return false;
    }
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key.bytes()).verify(message, signature).is_ok()
}
