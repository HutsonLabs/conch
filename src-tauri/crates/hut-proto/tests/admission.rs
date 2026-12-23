//! CD4: admission message types round-trip on the wire (conch-direct.html §4).

use hut_proto::admission::{AdmitChallenge, AdmitChoice, AdmitKeyProof, AdmitMethod, AdmitPassword, AdmitResult, REASONS};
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
    let ok = AdmitResult { admitted: true, reason: String::new(), host_fingerprint: "SHA256:abc".into() };
    assert_eq!(AdmitResult::decode(ok.encode_to_vec().as_slice()).unwrap(), ok);
    for reason in REASONS {
        let no = hut_proto::admission::refusal(reason);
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

#[test]
fn the_key_message_binds_the_nonce_and_the_exporter() {
    let a = hut_proto::admission::key_message(&[1, 2], &[3; 32]);
    assert_ne!(a, hut_proto::admission::key_message(&[1, 2], &[4; 32]), "another session's exporter differs");
    assert_ne!(a, hut_proto::admission::key_message(&[1, 3], &[3; 32]), "another nonce differs");
    assert_ne!(
        hut_proto::admission::key_message(&[1], &[2, 3]),
        hut_proto::admission::key_message(&[1, 2], &[3]),
        "the nonce is length-prefixed, so the split is not ambiguous"
    );
}

#[test]
fn messages_decode_across_pushes_and_a_long_one_is_refused() {
    use hut_proto::admission::{encode_message, DecodeError, MessageDecoder};
    let proof = AdmitKeyProof { key: "ed25519:AAAA".into(), signature: vec![9; 64] };
    let bytes = encode_message(&proof);
    let mut d = MessageDecoder::new(4096);
    for b in &bytes[..bytes.len() - 1] {
        d.push(std::slice::from_ref(b));
        assert_eq!(d.next_message::<AdmitKeyProof>().unwrap(), None);
    }
    d.push(&bytes[bytes.len() - 1..]);
    assert_eq!(d.next_message::<AdmitKeyProof>().unwrap(), Some(proof));

    let mut small = MessageDecoder::new(8);
    small.push(&bytes);
    assert_eq!(small.next_message::<AdmitKeyProof>(), Err(DecodeError::TooLong));
}

#[test]
fn choice_round_trips_and_a_refusal_carries_no_fingerprint() {
    let c = AdmitChoice { method: "password".into() };
    assert_eq!(AdmitChoice::decode(c.encode_to_vec().as_slice()).unwrap(), c);
    let no = hut_proto::admission::refusal("bad_password");
    assert!(!no.admitted);
    assert!(no.host_fingerprint.is_empty());
}
