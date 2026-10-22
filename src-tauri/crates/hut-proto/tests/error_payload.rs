//! C4.1: a failed command's `Error` envelope carries the structured
//! `RemoteError` (docs/plans/remote-server.md, "Failure handling" §1: every
//! failure becomes one, and callers match on its fields, never on text),
//! next to the plain message the frontend shows.

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{ErrorPayload, Payload};
use hut_proto::{Envelope, Kind, Remedy, RemoteError, Stage};

fn conflict() -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry)
        .with_detail("conflict: the file changed on disk since it was loaded (now abc)")
}

#[test]
fn a_remote_error_survives_the_payload_and_the_wire() {
    let e = conflict();
    let payload = ErrorPayload::from_remote(&e);
    assert_eq!(payload.message, e.detail, "the message is the error's detail, the text the UI shows");
    assert_eq!(payload.remote(), Some(e.clone()));

    let env = Envelope { id: 3, responding_to: Some(2), ack_id: Some(2), payload: Some(Payload::Error(payload)) };
    let mut dec = FrameDecoder::new();
    dec.push(&encode_frame(&env).unwrap());
    let back = dec.next_frame().unwrap().expect("one frame");
    match back.payload {
        Some(Payload::Error(p)) => assert_eq!(p.remote(), Some(e)),
        other => panic!("expected Error, got {other:?}"),
    }
}

#[test]
fn restart_server_is_a_remedy_by_its_snake_case_name() {
    let e = RemoteError::new(Stage::Session, Kind::Transient, Remedy::RestartServer);
    let json = serde_json::to_value(&e).unwrap();
    assert_eq!(json["remedy"], "restart_server", "the name the UI's buttons use");
    assert_eq!(ErrorPayload::from_remote(&e).remote(), Some(e));
}

#[test]
fn an_unknown_remedy_from_a_newer_peer_keeps_the_rest_of_the_error() {
    let mut json = serde_json::to_value(conflict()).unwrap();
    json["remedy"] = "summon_a_wizard".into();
    let payload = ErrorPayload { message: "m".into(), remote_error: serde_json::to_vec(&json).unwrap() };
    let back = payload.remote().expect("still structured");
    assert_eq!(back.remedy, Remedy::CopyDiagnostics);
    assert_eq!((back.stage, back.kind, back.detail), (Stage::Command, Kind::Fixable, conflict().detail));

    // An unknown stage is no such thing: that error is none, as before.
    let mut json = serde_json::to_value(conflict()).unwrap();
    json["stage"] = "teleport".into();
    let payload = ErrorPayload { message: "m".into(), remote_error: serde_json::to_vec(&json).unwrap() };
    assert_eq!(payload.remote(), None);
}

#[test]
fn a_payload_without_a_structured_error_has_none() {
    let plain = ErrorPayload { message: "unknown command: x".into(), ..Default::default() };
    assert_eq!(plain.remote(), None);
    let garbage = ErrorPayload { message: "x".into(), remote_error: b"{not json".to_vec() };
    assert_eq!(garbage.remote(), None, "an undecodable error is none, not a panic");
}
