// The server's identity key and `conch-server identity [--json]` (CD5, #74;
// docs/plans/conch-direct.html §2 and §5). The key is an Ed25519 keypair whose
// 32-byte seed lives in `identity.key` in the data dir (`paths::data_dir`), made
// on first use with mode 0600 and reused after that. Only the public key ever
// leaves this module: the seed is never printed, logged, or put in JSON.
//
// `identity --json` prints `hut_proto::identity::IdentityInfo`: the public key,
// the non-loopback interface addresses (IPv4 first), the direct port (the
// `remote.direct.port` setting, default 7488), and the certificate the direct
// listener presents (`certificate_der`, CD10, #79). Nothing here listens on
// anything.
//
// The certificate is the identity's TLS face. It is a self-signed X.509 built
// from the identity key, so the pin a client keeps (the certificate's exact
// DER) is the server identity. It is a pure function of the key: Ed25519
// signatures are deterministic and the name, serial and validity are fixed, so
// `identity --json` and the listener always carry the same bytes.

use std::io::{self, Read, Write};
use std::net::IpAddr;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hut_proto::identity::IdentityInfo;
use hut_proto::keys::{Algorithm, PublicKey};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{Ed25519KeyPair, KeyPair};

use crate::direct::Settings;
use crate::paths::{self, PathEnv};

/// The common name of the self-signed certificate. Not a host name: clients
/// pin the certificate's bytes, not its name.
const CERT_NAME: &str = "conch-server";

/// PKCS#8 (RFC 8410) for an Ed25519 seed: this 16-byte prefix, then the seed.
const ED25519_PKCS8_PREFIX: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

/// The key file's name in the data dir (`identity.key`, per hut-proto's identity.rs).
pub const KEY_FILE: &str = "identity.key";

/// Where the identity key lives under `data`.
pub fn key_path(data: &Path) -> PathBuf {
    data.join(KEY_FILE)
}

/// The server's public identity key, made in `data` on first use and reused
/// after. A key file that exists but is not a valid seed is an error: it is
/// never silently replaced, since that would change the server's identity.
pub fn public_key(data: &Path) -> io::Result<PublicKey> {
    let seed = load_or_create_seed(data)?;
    let pair = Ed25519KeyPair::from_seed_unchecked(&seed).map_err(|_| io::Error::other("identity key rejected"))?;
    PublicKey::new(Algorithm::Ed25519, pair.public_key().as_ref().to_vec())
        .map_err(|e| io::Error::other(format!("identity key: {e:?}")))
}

/// The public key already in `data`'s `identity.key`, if there is one. Unlike
/// `public_key` it never creates the file and never changes its mode, so a
/// read-only check (`doctor`) can't change the server's identity.
pub fn existing_public_key(data: &Path) -> io::Result<Option<PublicKey>> {
    let path = key_path(data);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let seed = parse_seed(&path, &text)?;
    let pair = Ed25519KeyPair::from_seed_unchecked(&seed).map_err(|_| io::Error::other("identity key rejected"))?;
    let key = PublicKey::new(Algorithm::Ed25519, pair.public_key().as_ref().to_vec())
        .map_err(|e| io::Error::other(format!("identity key: {e:?}")))?;
    Ok(Some(key))
}

/// The seed in `identity.key`, or a new one written with mode 0600 if the file
/// is absent. Creation is `create_new`, so two first runs can't both win.
fn load_or_create_seed(data: &Path) -> io::Result<[u8; 32]> {
    std::fs::create_dir_all(data)?;
    let path = key_path(data);
    match read_seed(&path) {
        Ok(seed) => return Ok(seed),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut seed = [0u8; 32];
    SystemRandom::new().fill(&mut seed).map_err(|_| io::Error::other("no system randomness"))?;
    let created = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path);
    match created {
        Ok(mut f) => {
            f.write_all(format!("{}\n", STANDARD.encode(seed)).as_bytes())?;
            f.sync_all()?;
            Ok(seed)
        }
        // Another first run made it between our read and our create.
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => read_seed(&path),
        Err(e) => Err(e),
    }
}

/// Read a seed file, tightening its mode to 0600 if something loosened it.
/// The error names the file, never its contents.
fn read_seed(path: &Path) -> io::Result<[u8; 32]> {
    let mut text = String::new();
    std::fs::File::open(path)?.read_to_string(&mut text)?;
    if std::fs::metadata(path)?.permissions().mode() & 0o777 != 0o600 {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    parse_seed(path, &text)
}

/// The seed in a key file's text. The error names the file, never its text.
fn parse_seed(path: &Path, text: &str) -> io::Result<[u8; 32]> {
    let bytes = STANDARD
        .decode(text.trim())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, format!("{}: not a base64 key", path.display())))?;
    <[u8; 32]>::try_from(bytes.as_slice())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, format!("{}: not a 32-byte seed", path.display())))
}

/// The identity key as PKCS#8 DER, for the listener's TLS key. Secret: it is
/// used in memory and never printed.
pub fn pkcs8(data: &Path) -> io::Result<Vec<u8>> {
    let seed = load_or_create_seed(data)?;
    let mut der = ED25519_PKCS8_PREFIX.to_vec();
    der.extend_from_slice(&seed);
    Ok(der)
}

/// The DER of the self-signed certificate for the identity key: what the
/// direct listener presents and what `identity --json` reports as `cert`.
/// Deterministic for a given key (see the module comment).
pub fn certificate_der(data: &Path) -> io::Result<Vec<u8>> {
    let key = rcgen::KeyPair::try_from(pkcs8(data)?.as_slice()).map_err(io::Error::other)?;
    let mut params = rcgen::CertificateParams::new(vec![CERT_NAME.to_string()]).map_err(io::Error::other)?;
    params.not_before = rcgen::date_time_ymd(2000, 1, 1);
    params.not_after = rcgen::date_time_ymd(9999, 12, 31);
    params.serial_number = Some(rcgen::SerialNumber::from(1u64));
    let cert = params.self_signed(&key).map_err(io::Error::other)?;
    Ok(cert.der().to_vec())
}

/// The non-loopback addresses among `ips`, as IP literals, IPv4 before IPv6,
/// each once, in the order given within a family.
pub fn non_loopback(ips: impl IntoIterator<Item = IpAddr>) -> Vec<String> {
    let mut v4 = Vec::new();
    let mut v6 = Vec::new();
    for ip in ips.into_iter().filter(|ip| !ip.is_loopback()) {
        let text = ip.to_string();
        let list = if ip.is_ipv4() { &mut v4 } else { &mut v6 };
        if !list.contains(&text) {
            list.push(text);
        }
    }
    v4.extend(v6);
    v4
}

/// This host's non-loopback interface addresses.
pub fn interface_addresses() -> io::Result<Vec<String>> {
    let ifaces = if_addrs::get_if_addrs()?;
    Ok(non_loopback(ifaces.into_iter().map(|i| i.ip())))
}

/// What `identity` reports for `data`, with the addresses given. The port is
/// the configured direct port, 7488 unless set; `cert` is the listener's.
pub fn info_with(data: &Path, addresses: Vec<String>) -> io::Result<IdentityInfo> {
    Ok(IdentityInfo {
        key: public_key(data)?,
        addresses,
        port: Settings::load(data).port,
        cert: Some(STANDARD.encode(certificate_der(data)?)),
    })
}

/// `info_with` for this host's real interface addresses.
pub fn info(data: &Path) -> io::Result<IdentityInfo> {
    info_with(data, interface_addresses()?)
}

/// Run `conch-server identity`: JSON (`IdentityInfo`) with `--json`, else
/// text lines for a person to read. Only the public key and fingerprint are
/// printed.
pub fn cli(json: bool) -> ExitCode {
    let data = paths::data_dir(&PathEnv::from_process());
    match info(&data) {
        Ok(info) if json => {
            println!("{}", info.to_json());
            ExitCode::SUCCESS
        }
        Ok(info) => {
            println!("key: {}", info.key);
            println!("fingerprint: {}", info.key.fingerprint());
            println!("addresses: {}", info.addresses.join(" "));
            println!("port: {}", info.port);
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("conch-server: identity ({}): {e}", key_path(&data).display());
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_is_created_once_and_reused() {
        let dir = tempfile::tempdir().unwrap();
        let first = public_key(dir.path()).unwrap();
        let file_before = std::fs::read(key_path(dir.path())).unwrap();
        let second = public_key(dir.path()).unwrap();
        assert_eq!(first, second, "a second run must report the same key");
        assert_eq!(file_before, std::fs::read(key_path(dir.path())).unwrap(), "the seed file must not be rewritten");
        assert_eq!(first.algorithm(), Algorithm::Ed25519);
        assert_eq!(first.bytes().len(), 32);
    }

    #[test]
    fn key_file_is_mode_0600_and_tightened_when_loosened() {
        let dir = tempfile::tempdir().unwrap();
        public_key(dir.path()).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&key_path(dir.path())), 0o600);

        std::fs::set_permissions(key_path(dir.path()), std::fs::Permissions::from_mode(0o644)).unwrap();
        let key = public_key(dir.path()).unwrap();
        assert_eq!(mode(&key_path(dir.path())), 0o600, "a loosened key file is put back to 0600");
        assert_eq!(key, public_key(dir.path()).unwrap());
    }

    #[test]
    fn corrupt_key_file_is_an_error_and_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(key_path(dir.path()), "not a key\n").unwrap();
        assert!(public_key(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(key_path(dir.path())).unwrap(), "not a key\n");
    }

    #[test]
    fn info_json_round_trips_through_hut_proto_and_carries_no_seed() {
        let dir = tempfile::tempdir().unwrap();
        let info = info_with(dir.path(), vec!["192.0.2.10".into(), "fd7a::1".into()]).unwrap();
        assert_eq!(info.port, hut_proto::identity::DEFAULT_PORT);

        let json = info.to_json();
        let back = IdentityInfo::from_json(&json).unwrap();
        assert_eq!(back, info);

        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        let mut keys: Vec<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["addresses", "cert", "key", "port"]);
        assert_eq!(value["port"], 7488);

        // The seed's base64 is in the file and must not be in what's printed.
        let seed_text = std::fs::read_to_string(key_path(dir.path())).unwrap();
        assert!(!json.contains(seed_text.trim()), "identity --json must not print the seed");
    }

    #[test]
    fn port_is_the_configured_direct_port() {
        let dir = tempfile::tempdir().unwrap();
        Settings { on: false, port: 9001 }.save(dir.path()).unwrap();
        assert_eq!(info_with(dir.path(), vec![]).unwrap().port, 9001);
    }

    #[test]
    fn identity_json_carries_the_certificate_from_the_identity_key() {
        let dir = tempfile::tempdir().unwrap();
        let info = info_with(dir.path(), vec![]).unwrap();
        let der = info.cert_der().expect("cert reported").expect("base64");
        assert_eq!(der, certificate_der(dir.path()).unwrap(), "the same bytes every time");
        // The certificate's public key is the identity key: its Ed25519 SPKI
        // (the fixed prefix, then the key) appears in the certificate.
        let mut spki = crate::direct::ED25519_SPKI_PREFIX.to_vec();
        spki.extend_from_slice(info.key.bytes());
        assert!(der.windows(spki.len()).any(|w| w == spki.as_slice()), "the certificate is for the identity key");
    }

    #[test]
    fn addresses_drop_loopback_put_ipv4_first_and_dedupe() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let got = non_loopback([
            ip("::1"),
            ip("2001:db8::1"),
            ip("127.0.0.1"),
            ip("192.0.2.10"),
            ip("192.0.2.10"),
            ip("fd7a::1"),
        ]);
        assert_eq!(got, ["192.0.2.10", "2001:db8::1", "fd7a::1"]);
    }
}
