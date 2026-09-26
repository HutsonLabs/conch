//! T6: the `Event` payload, and the resync `Ack`'s `lost_events` count
//! (docs/plans/remote-server.md, Phase 6).
//!
//! Zed's protocol has no generic event: each pushed update is its own
//! message type. term.hut's frontend already names every push with an event
//! string and a JSON body (`fs://changed`, `lsp://diagnostics`,
//! `pty://output/<term_id>`, `git://status`, …), and the peer relay forwards
//! them verbatim, so the envelope carries exactly that pair and the client
//! re-emits it unchanged.
//!
//! Pinned:
//! - an `Event` round-trips through the framing with its name and JSON;
//! - `Event::new` / `Event::json` encode and decode the payload;
//! - `Ack.lost_events` round-trips, and an `Ack` with none lost still
//!   encodes to nothing (the empty `Ack` every older peer sends and expects).

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{Ack, Event, Payload};
use hut_proto::Envelope;
use prost::Message;
use serde_json::json;

fn round_trip(env: &Envelope) -> Envelope {
    let mut dec = FrameDecoder::new();
    dec.push(&encode_frame(env).unwrap());
    dec.next_frame().unwrap().expect("one whole frame")
}

/// The app's event names, one per capability that pushes.
const NAMES: [&str; 5] = ["fs://changed", "lsp://diagnostics", "pty://output/t-1", "git://status", "worktree://changed"];

#[test]
fn an_event_round_trips_with_its_name_and_json() {
    for (n, name) in NAMES.into_iter().enumerate() {
        let payload = json!({ "root": "/r", "dirs": ["/r/src"], "n": n, "bytes": [104, 105] });
        let env = Envelope {
            id: n as u32 + 1,
            responding_to: None,
            ack_id: Some(3),
            payload: Some(Payload::Event(Event { name: name.into(), payload: serde_json::to_vec(&payload).unwrap() })),
        };
        let back = round_trip(&env);
        assert_eq!(back, env);
        let Some(Payload::Event(ev)) = back.payload else { panic!("not an event: {back:?}") };
        assert_eq!(ev.name, name);
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&ev.payload).unwrap(), payload);
    }
}

#[test]
fn event_new_encodes_the_json_and_json_decodes_it() {
    let payload = json!({ "path": "/r/a b.rs", "diagnostics": [{ "message": "TODO at 1:7" }] });
    let ev = Event::new("lsp://diagnostics", &payload);
    assert_eq!(ev.name, "lsp://diagnostics");
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&ev.payload).unwrap(), payload);
    assert_eq!(ev.json(), Some(payload));
    assert_eq!(Event::new("git://status", &serde_json::Value::Null).json(), Some(serde_json::Value::Null));
}

#[test]
fn an_event_whose_payload_is_not_json_decodes_to_none() {
    let ev = Event { name: "fs://changed".into(), payload: b"{not json".to_vec() };
    assert_eq!(ev.json(), None);
}

/// An event is not a reply: it answers nothing.
#[test]
fn an_event_is_no_reply() {
    let env = Envelope {
        id: 9,
        responding_to: None,
        ack_id: Some(1),
        payload: Some(Payload::Event(Event::new("pty://exit/t-1", &json!({ "gen": 2 })))),
    };
    assert_eq!(round_trip(&env).responding_to, None);
}

#[test]
fn ack_carries_lost_events() {
    let env = Envelope { id: 4, responding_to: Some(7), ack_id: Some(2), payload: Some(Payload::Ack(Ack { lost_events: 1234, ..Default::default() })) };
    let back = round_trip(&env);
    assert_eq!(back, env);
    let Some(Payload::Ack(ack)) = back.payload else { panic!("not an ack") };
    assert_eq!(ack.lost_events, 1234);
}

/// Nothing lost is the default and costs no bytes: the `Ack` on the wire is
/// the empty message it always was.
#[test]
fn an_ack_with_nothing_lost_is_the_empty_message() {
    assert_eq!(Ack::default().lost_events, 0);
    assert_eq!(Ack::default().encoded_len(), 0);
    let decoded = Ack::decode(&[][..]).unwrap();
    assert_eq!(decoded.lost_events, 0);
}
