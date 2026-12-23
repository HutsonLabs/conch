// Admission by host-account key (CD11, #80) and by host-account password (CD12,
// #81; docs/plans/conch-direct.html §3 D1, §4, §5 issues 11 and 12). A device
// whose key is not yet in `authorized_devices` may still open the TLS session
// (its key is proven by the handshake), and then asks to be admitted. Nothing
// else on the link is read until admission succeeds; a refused device is closed.
//
// The flow, on the TLS session the device's key was proven on:
//   1. The server draws a 32-byte nonce and sends `AdmitChallenge` with the
//      methods it accepts: `key` and `password`.
//   2. The device sends `AdmitChoice` naming the method it will use. Then:
//   2a. method `password`: the device sends `AdmitPassword` (account and
//      password). `password::Guard` checks it with the OS login stack, after
//      the rate limit (5 failures per device key in 10 min, then 10 min
//      refused). Right: the device's key is recorded with how=PASSWORD. Wrong:
//      `bad_password`; locked: `rate_limited`. The password is zeroized after
//      the check and is in no log line or reason.
//   2b. method `key`: the device sends `AdmitKeyProof`: the public key of an `ed25519` line in
//      the account's authorized_keys (`authorized_keys`, which says which lines
//      count), and a signature over `key_message(nonce, exporter)`. The exporter
//      is 32 bytes of the TLS session under `EXPORTER_LABEL`, so the signature
//      is good for this session only.
//   3. The server checks, in order: the nonce is still within its 60 s; the key
//      parses; the signature verifies with that key; the key is usable from
//      this connection's address (`authorized_keys::read_usable`).
//   4. On success the device's own key (the one the handshake proved) is added
//      to `authorized_devices` (`devices::add`), `AdmitResult{admitted,
//      host_fingerprint}` is sent, and the connection ends. The device reconnects
//      on the device-key path, as an admitted device.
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
    self, AdmitChallenge, AdmitChoice, AdmitKeyProof, AdmitMethod, AdmitPassword, AdmitResult, MessageDecoder, CHALLENGE_TTL_SECS, EXPORTER_LABEL,
    EXPORTER_LEN, NONCE_LEN,
};
use hut_proto::keys::{Algorithm, PublicKey};
use ring::rand::{SecureRandom, SystemRandom};
use rustls::server::ServerConnection;
use rustls::StreamOwned;
use zeroize::Zeroize;

use super::authorized_keys;
use super::password::{Guard, Outcome};
use crate::devices;
use crate::identity;
use crate::log::{log, Level};

/// The largest admission message read. A proof is about 160 bytes.
const MAX_MESSAGE: usize = 4096;

/// How long a fresh nonce stays valid (hut-proto's `CHALLENGE_TTL_SECS`).
pub const TTL: Duration = Duration::from_secs(CHALLENGE_TTL_SECS);

/// Run admission for `device` on `tls`. Returns `true` if the device was
/// admitted (and is now in `authorized_devices`). Every failure is logged
/// without key or password text, and a refusal is sent to the device with its reason.
pub fn run(
    tls: &mut StreamOwned<ServerConnection, TcpStream>,
    remote: IpAddr,
    device: &PublicKey,
    data: &Path,
    keys_file: &Path,
    guard: &Guard,
) -> bool {
    let nonce = match fresh_nonce() {
        Ok(n) => n,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: {e}"));
            return false;
        }
    };
    let issued = Instant::now();
    let applicant = Applicant { remote, device, data };
    let methods = [AdmitMethod::Key, AdmitMethod::Password].iter().map(|m| m.name().to_string()).collect();
    let challenge = AdmitChallenge { nonce: nonce.to_vec(), methods };
    if let Err(e) = send(tls, &admission::encode_message(&challenge)) {
        log(Level::Warn, format_args!("direct: admission for {remote} failed: sending the challenge: {e}"));
        return false;
    }

    // One decoder for the whole exchange: the device may send its choice and its
    // proof in one read, and bytes past the choice belong to the proof.
    let mut decoder = MessageDecoder::new(MAX_MESSAGE);
    let choice: AdmitChoice = match read_message(tls, &mut decoder) {
        Ok(choice) => choice,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} ended without a choice of method: {e}"));
            return false;
        }
    };
    match AdmitMethod::from_name(&choice.method) {
        Some(AdmitMethod::Key) => by_key(tls, &mut decoder, applicant, keys_file, &nonce, issued),
        Some(AdmitMethod::Password) => by_password(tls, &mut decoder, applicant, guard, issued),
        None => refuse(tls, remote, device, "method_not_allowed", "the method is not one the host offers"),
    }
}

/// Who is being admitted: the address it came from, its device key, and the data dir.
#[derive(Clone, Copy)]
struct Applicant<'a> {
    remote: IpAddr,
    device: &'a PublicKey,
    data: &'a Path,
}

/// Admission by an account key (CD11): the device signs the nonce bound to this session.
fn by_key(
    tls: &mut StreamOwned<ServerConnection, TcpStream>,
    decoder: &mut MessageDecoder,
    applicant: Applicant<'_>,
    keys_file: &Path,
    nonce: &[u8; NONCE_LEN],
    issued: Instant,
) -> bool {
    let Applicant { remote, device, data } = applicant;
    let proof: AdmitKeyProof = match read_message(tls, decoder) {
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
    let message = admission::key_message(nonce, &exporter);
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
    if !record(tls, remote, device, data, AdmitMethod::Key, &label) {
        return false;
    }
    log(Level::Info, format_args!("direct: admitted device {} from {remote} by account key {}", device.fingerprint(), account_key.fingerprint()));
    true
}

/// Admission by the host account's password (CD12): the OS login stack checks it.
fn by_password(tls: &mut StreamOwned<ServerConnection, TcpStream>, decoder: &mut MessageDecoder, applicant: Applicant<'_>, guard: &Guard, issued: Instant) -> bool {
    let Applicant { remote, device, data } = applicant;
    let mut proof: AdmitPassword = match read_message(tls, decoder) {
        Ok(proof) => proof,
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} ended without a password: {e}"));
            return false;
        }
    };
    if issued.elapsed() > TTL {
        proof.password.zeroize();
        return refuse(tls, remote, device, "bad_password", "the challenge expired");
    }
    let outcome = guard.attempt(&device.fingerprint().to_string(), &proof.account, &proof.password, Instant::now());
    proof.password.zeroize();
    match outcome {
        Outcome::Admitted => {}
        Outcome::Wrong => return refuse(tls, remote, device, "bad_password", "the password was refused"),
        Outcome::Locked => return refuse(tls, remote, device, "rate_limited", "too many failed passwords for this device"),
        Outcome::Unavailable => {
            return refuse(tls, remote, device, "method_not_allowed", "the host's account check is unavailable");
        }
    }
    let label = format!("account password for {}", guard.account());
    if !record(tls, remote, device, data, AdmitMethod::Password, &label) {
        return false;
    }
    log(Level::Info, format_args!("direct: admitted device {} from {remote} by the account password", device.fingerprint()));
    true
}

/// Records the device in `authorized_devices` with `how`, and sends the admission
/// (with this host's fingerprint). `false` if the record could not be written.
fn record(tls: &mut StreamOwned<ServerConnection, TcpStream>, remote: IpAddr, device: &PublicKey, data: &Path, how: AdmitMethod, label: &str) -> bool {
    let added_at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    match devices::add(data, device.clone(), how, label, added_at) {
        Ok(_) | Err(devices::Error::AlreadyAdmitted(_)) => {}
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: recording the device: {e}"));
            return false;
        }
    }
    let host_fingerprint = match identity::public_key(data) {
        Ok(key) => key.fingerprint().to_string(),
        Err(e) => {
            log(Level::Warn, format_args!("direct: admission for {remote} failed: reading the host identity: {e}"));
            return false;
        }
    };
    let result = AdmitResult { admitted: true, reason: String::new(), host_fingerprint };
    let _ = send(tls, &admission::encode_message(&result));
    true
}

/// Refuse: log it, send the reason code (one of `REASONS`), and report `false`.
fn refuse(tls: &mut StreamOwned<ServerConnection, TcpStream>, remote: IpAddr, device: &PublicKey, reason: &str, why: &str) -> bool {
    log(Level::Warn, format_args!("direct: refused admission of {} from {remote}: {why}", device.fingerprint()));
    let _ = send(tls, &admission::encode_message(&admission::refusal(reason)));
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

/// The next admission message of type `M` on the link, or why there isn't one.
fn read_message<M: prost::Message + Default>(tls: &mut StreamOwned<ServerConnection, TcpStream>, decoder: &mut MessageDecoder) -> io::Result<M> {
    let mut chunk = [0u8; 1024];
    let result = loop {
        match decoder.next_message::<M>() {
            Ok(Some(message)) => break Ok(message),
            Ok(None) => {}
            Err(e) => break Err(io::Error::new(io::ErrorKind::InvalidData, format!("{e:?}"))),
        }
        let n = match tls.read(&mut chunk) {
            Ok(n) => n,
            Err(e) => break Err(e),
        };
        if n == 0 {
            break Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the device closed the link"));
        }
        decoder.push(&chunk[..n]);
    };
    chunk.zeroize();
    result
}

/// Whether `signature` is `key`'s ed25519 signature over `message`.
fn verify(key: &PublicKey, message: &[u8], signature: &[u8]) -> bool {
    if key.algorithm() != Algorithm::Ed25519 {
        return false;
    }
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key.bytes()).verify(message, signature).is_ok()
}
