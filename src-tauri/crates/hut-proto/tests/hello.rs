//! T1.5: Hello negotiation.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::version_rule` — "exact match to the client, or install",
//!   applied at the handshake: the protocol version must match exactly.
//!
//! "Forgive automatically" row "Proto mismatch at handshake" is the recovery
//! half, in recovery.rs; this file pins the detection.

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::Payload;
use hut_proto::hello::{negotiate, Hello, Negotiated, ProtoMismatch, PROTO_VERSION};
use hut_proto::Envelope;

fn hello(proto: u32, build: &str, caps: &[&str]) -> Hello {
    Hello { proto, build: build.into(), caps: caps.iter().map(|c| c.to_string()).collect(), ..Default::default() }
}

mod zed_parity {
    use super::*;

    #[test]
    fn version_rule() {
        let ours = hello(PROTO_VERSION, "26.9.10", &["fs"]);
        for theirs in [PROTO_VERSION + 1, PROTO_VERSION.wrapping_sub(1), 0] {
            assert_eq!(
                negotiate(&ours, &hello(theirs, "26.9.10", &["fs"])),
                Err(ProtoMismatch { ours: PROTO_VERSION, theirs }),
            );
        }
    }
}

#[test]
fn matching_protos_negotiate_the_shared_caps_in_client_order() {
    let ours = hello(PROTO_VERSION, "26.9.10", &["git", "fs", "lsp", "search"]);
    let theirs = hello(PROTO_VERSION, "26.9.10", &["fs", "search", "git", "pty"]);
    assert_eq!(
        negotiate(&ours, &theirs),
        Ok(Negotiated { caps: vec!["git".into(), "fs".into(), "search".into()], server_build: "26.9.10".into() })
    );
}

#[test]
fn only_the_proto_has_to_match_not_the_build_string() {
    // A HUT_BUILD_REMOTE_SERVER dev build reports its own build string.
    let ours = hello(PROTO_VERSION, "26.9.10", &["fs"]);
    let theirs = hello(PROTO_VERSION, "26.9.10-dev+abc123", &["fs"]);
    let n = negotiate(&ours, &theirs).expect("same proto");
    assert_eq!(n.server_build, "26.9.10-dev+abc123");
    assert_eq!(n.caps, vec!["fs".to_string()]);
}

#[test]
fn no_shared_caps_is_still_a_session() {
    let n = negotiate(&hello(PROTO_VERSION, "a", &["fs"]), &hello(PROTO_VERSION, "a", &[])).unwrap();
    assert!(n.caps.is_empty());
}

#[test]
fn hello_travels_in_an_envelope() {
    let h = hello(PROTO_VERSION, "26.9.10", &["fs", "git"]);
    let e = Envelope { id: 1, responding_to: None, ack_id: Some(0), payload: Some(Payload::Hello(h.clone())) };
    let mut dec = FrameDecoder::new();
    dec.push(&encode_frame(&e).unwrap());
    match dec.next_frame().unwrap().and_then(|e| e.payload) {
        Some(Payload::Hello(got)) => assert_eq!(got, h),
        other => panic!("expected a Hello, got {other:?}"),
    }
}
