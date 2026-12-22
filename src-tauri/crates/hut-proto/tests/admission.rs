//! CD4: admission message types round-trip on the wire (conch-direct.html §4).

use hut_proto::admission::{AdmitChallenge, AdmitKeyProof, AdmitMethod, AdmitPassword, AdmitResult, REASONS};
use prost::Message;

#[test]
fn challenge_round_trips() {
    let c = AdmitChallenge { nonce: vec![1, 2, 3, 0, 255], methods: vec!["key".into(), "password".into()] };
    let bytes = c.encode_to_vec();
    assert_eq!(AdmitChallenge::decode(bytes.as_slice()).unwrap(), c);
}

#[test]
fn key_proof_round_trips() {
    let p = AdmitKeyProof { key: "ed25519:AAAA".into(), signature: vec![9; 64] };
    assert_eq!(AdmitKeyProof::decode(p.encode_to_vec().as_slice()).unwrap(), p);
}

#[test]
fn password_round_trips_and_debug_hides_it() {
    let p = AdmitPassword { account: "alice".into(), password: "hunter2-secret".into() };
    assert_eq!(AdmitPassword::decode(p.encode_to_vec().as_slice()).unwrap(), p);
    let dbg = format!("{p:?}");
    assert!(dbg.contains("alice"));
    assert!(!dbg.contains("hunter2-secret"), "{dbg}");
}

#[test]
fn result_round_trips_for_admit_and_refuse() {
    let ok = AdmitResult { admitted: true, reason: String::new() };
    assert_eq!(AdmitResult::decode(ok.encode_to_vec().as_slice()).unwrap(), ok);
    for reason in REASONS {
        let no = AdmitResult { admitted: false, reason: reason.into() };
        assert_eq!(AdmitResult::decode(no.encode_to_vec().as_slice()).unwrap(), no);
    }
}

#[test]
fn method_names_round_trip() {
    for m in AdmitMethod::ALL {
        assert_eq!(AdmitMethod::from_name(m.name()), Some(m));
    }
    assert_eq!(AdmitMethod::from_name("token"), None);
    assert_eq!(AdmitMethod::Key.name(), "key");
    assert_eq!(AdmitMethod::Password.name(), "password");
}
