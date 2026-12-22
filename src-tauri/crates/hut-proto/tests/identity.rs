//! CD4: `conch-server identity --json` schema (conch-direct.html §2, §4).

use hut_proto::identity::{IdentityInfo, DEFAULT_PORT};
use hut_proto::keys::{Algorithm, PublicKey};

fn info() -> IdentityInfo {
    IdentityInfo {
        key: PublicKey::new(Algorithm::Ed25519, vec![3; 32]).unwrap(),
        addresses: vec!["192.0.2.10".into(), "fd7a::1".into()],
        port: DEFAULT_PORT,
        cert: None,
    }
}

#[test]
fn json_round_trips() {
    let i = info();
    let json = i.to_json();
    assert_eq!(IdentityInfo::from_json(&json).unwrap(), i);
}

#[test]
fn json_has_the_documented_fields_and_no_fingerprint() {
    let v: serde_json::Value = serde_json::from_str(&info().to_json()).unwrap();
    let obj = v.as_object().unwrap();
    let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["addresses", "key", "port"]);
    assert_eq!(obj["port"], 7488);
    assert!(obj["key"].as_str().unwrap().starts_with("ed25519:"));
}

#[test]
fn a_bad_key_in_the_json_is_refused() {
    let json = r#"{"key":"ed25519:AAAA","addresses":[],"port":7488}"#;
    assert!(IdentityInfo::from_json(json).is_err());
}

#[test]
fn a_reported_certificate_is_an_optional_documented_field() {
    let mut with_cert = info();
    with_cert.cert = Some("MAMCAQU=".into());
    let v: serde_json::Value = serde_json::from_str(&with_cert.to_json()).unwrap();
    let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["addresses", "cert", "key", "port"]);
    assert_eq!(IdentityInfo::from_json(&with_cert.to_json()).unwrap(), with_cert);
}
