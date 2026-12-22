//! CD4: public keys and fingerprints with an algorithm tag (conch-direct.html §4).

use hut_proto::keys::{Algorithm, Fingerprint, KeyError, PublicKey};

fn key(fill: u8) -> PublicKey {
    PublicKey::new(Algorithm::Ed25519, vec![fill; 32]).unwrap()
}

#[test]
fn text_form_round_trips() {
    let k = key(7);
    let text = k.to_string();
    assert!(text.starts_with("ed25519:"), "{text}");
    assert_eq!(text.parse::<PublicKey>().unwrap(), k);
}

#[test]
fn wrong_length_is_refused() {
    assert_eq!(
        PublicKey::new(Algorithm::Ed25519, vec![0; 31]),
        Err(KeyError::BadLength { algorithm: Algorithm::Ed25519, got: 31 })
    );
    assert!("ed25519:AAAA".parse::<PublicKey>().is_err());
}

#[test]
fn unknown_algorithm_and_bad_base64_are_refused() {
    assert_eq!(
        "rsa:AAAA".parse::<PublicKey>(),
        Err(KeyError::UnknownAlgorithm("rsa".into()))
    );
    assert_eq!("ed25519:!!!".parse::<PublicKey>(), Err(KeyError::BadBase64));
    assert!(matches!("ed25519".parse::<PublicKey>(), Err(KeyError::Malformed(_))));
}

#[test]
fn fingerprint_is_sha256_of_the_raw_bytes_with_the_algorithm_tag() {
    // SHA-256 of 32 zero bytes, a published test vector.
    let zero = PublicKey::new(Algorithm::Ed25519, vec![0; 32]).unwrap();
    let fp = zero.fingerprint();
    assert_eq!(fp.algorithm(), Algorithm::Ed25519);
    let hex: String = fp.digest().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(hex, "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
    assert!(fp.to_string().starts_with("ed25519:SHA256:"), "{fp}");
}

#[test]
fn fingerprint_text_round_trips_and_differs_per_key() {
    let fp = key(1).fingerprint();
    let text = fp.to_string();
    assert_eq!(text.parse::<Fingerprint>().unwrap(), fp);
    assert_ne!(key(1).fingerprint(), key(2).fingerprint());
    assert_eq!(key(1).fingerprint(), key(1).fingerprint());
}

#[test]
fn fingerprint_refuses_wrong_shape() {
    assert!(matches!("ed25519:MD5:AAAA".parse::<Fingerprint>(), Err(KeyError::Malformed(_))));
    assert!(matches!("ed25519:SHA256:AAAA".parse::<Fingerprint>(), Err(KeyError::Malformed(_))));
    assert!(matches!("dsa:SHA256:AAAA".parse::<Fingerprint>(), Err(KeyError::UnknownAlgorithm(_))));
}

#[test]
fn serde_uses_the_text_forms() {
    let k = key(9);
    let json = serde_json::to_string(&k).unwrap();
    assert_eq!(json, format!("\"{k}\""));
    assert_eq!(serde_json::from_str::<PublicKey>(&json).unwrap(), k);

    let fp = k.fingerprint();
    let json = serde_json::to_string(&fp).unwrap();
    assert_eq!(serde_json::from_str::<Fingerprint>(&json).unwrap(), fp);
}
