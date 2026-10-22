//! T1.2: the seq/ack replay buffer.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::acks`   — "every outgoing envelope carries ack_id = max_received;
//!   the sender trims its buffer up to ack_id"
//! - `zed_parity::resync` — "on reconnect ... both sides resend unacked messages"
//!   (the receiver dropping `id <= max_received` is what makes that safe)
//!
//! Plan T1.2 extras: flush resends in order; the buffer is bounded and
//! overflow forces a fresh session.
//!
//! Phase 6, bounded replay of pushed events (`mod event_budget`): the
//! server keeps producing events while no client is attached, so their
//! bytes are budgeted. Trimming drops the oldest events only, never a
//! response; the count of dropped events is reported once, at the next
//! resync; and what `flush` resends after a trim is renumbered consecutively
//! from the peer's ack, because a receiver reads a hole in the ids as a lost
//! frame (hut-client breaks the link on one).

use hut_proto::envelope::{Event, Payload, Request, Response};
use hut_proto::replay::{Overflow, ReplayBuffer, Receipt};
use hut_proto::Envelope;

fn req(cmd: &str) -> Envelope {
    Envelope {
        id: 0,
        responding_to: None,
        ack_id: None,
        payload: Some(Payload::Request(Request { cmd: cmd.into(), args: b"{}".to_vec() })),
    }
}

/// An envelope as the peer would send it.
fn incoming(id: u32, ack_id: Option<u32>) -> Envelope {
    Envelope { id, responding_to: None, ack_id, payload: None }
}

fn ids(envs: &[Envelope]) -> Vec<u32> {
    envs.iter().map(|e| e.id).collect()
}

mod zed_parity {
    use super::*;

    #[test]
    fn acks() {
        let mut b = ReplayBuffer::new(64);
        let first = b.send(req("a")).unwrap();
        assert_eq!((first.id, first.ack_id), (1, Some(0)), "ids start at 1; nothing received yet");

        assert_eq!(b.receive(&incoming(1, None)), Receipt::Deliver);
        assert_eq!(b.receive(&incoming(2, None)), Receipt::Deliver);
        let second = b.send(req("b")).unwrap();
        assert_eq!((second.id, second.ack_id), (2, Some(2)), "ack_id piggybacks max_received");

        assert_eq!(b.len(), 2);
        b.receive(&incoming(3, Some(1)));
        assert_eq!(b.len(), 1, "the peer's ack_id trims everything up to it");
        assert_eq!(ids(&b.flush()), vec![2]);
        b.receive(&incoming(4, Some(2)));
        assert!(b.is_empty());
    }

    /// Two ends, a link that loses frames, a reconnect and a flush from both
    /// sides: every message is delivered exactly once.
    #[test]
    fn resync() {
        let mut client = ReplayBuffer::new(64);
        let mut server = ReplayBuffer::new(64);

        let c1 = client.send(req("fs_list")).unwrap();
        let c2 = client.send(req("fs_stat")).unwrap();
        let c3 = client.send(req("git_status")).unwrap();
        assert_eq!(server.receive(&c1), Receipt::Deliver);
        assert_eq!(server.receive(&c2), Receipt::Deliver);
        // c3 is lost on the wire; so is the server's reply to c1.
        let _s1 = server.send(req("reply-1")).unwrap();
        drop(c3);

        // Reconnect: both sides resend everything unacked.
        let mut delivered_to_server = Vec::new();
        for e in client.flush() {
            if server.receive(&e) == Receipt::Deliver {
                delivered_to_server.push(e.id);
            }
        }
        let mut delivered_to_client = Vec::new();
        for e in server.flush() {
            if client.receive(&e) == Receipt::Deliver {
                delivered_to_client.push(e.id);
            }
        }
        assert_eq!(delivered_to_server, vec![3], "c1 and c2 were already handled; c3 once");
        assert_eq!(delivered_to_client, vec![1]);

        // The next exchange acks everything on both sides.
        let c4 = client.send(req("fs_read_text")).unwrap();
        server.receive(&c4);
        let s2 = server.send(req("reply-4")).unwrap();
        client.receive(&s2);
        assert!(client.is_empty(), "server acked 1..=4");
        assert_eq!(ids(&server.flush()), vec![2], "client acked only reply-1 so far");
    }
}

#[test]
fn send_keeps_payload_and_responding_to() {
    let mut b = ReplayBuffer::new(8);
    let mut e = req("x");
    e.responding_to = Some(99);
    let sent = b.send(e.clone()).unwrap();
    assert_eq!(sent.responding_to, Some(99));
    assert_eq!(sent.payload, e.payload);
    assert_eq!(b.flush(), vec![sent], "the buffered copy is what went on the wire");
}

#[test]
fn duplicates_are_dropped_but_their_ack_still_counts() {
    let mut b = ReplayBuffer::new(8);
    for _ in 0..3 {
        b.send(req("x")).unwrap();
    }
    assert_eq!(b.receive(&incoming(5, None)), Receipt::Deliver);
    assert_eq!(b.max_received(), 5);
    assert_eq!(b.receive(&incoming(5, None)), Receipt::Duplicate);
    assert_eq!(b.receive(&incoming(4, Some(3))), Receipt::Duplicate, "below the watermark");
    assert_eq!(b.max_received(), 5, "a duplicate never moves the watermark");
    assert!(b.is_empty(), "the duplicate's ack_id still trimmed the buffer");
}

#[test]
fn flush_resends_in_order_with_a_fresh_ack() {
    let mut b = ReplayBuffer::new(8);
    for cmd in ["a", "b", "c", "d"] {
        b.send(req(cmd)).unwrap();
    }
    b.receive(&incoming(1, Some(1)));
    b.receive(&incoming(2, None));
    let resent = b.flush();
    assert_eq!(ids(&resent), vec![2, 3, 4]);
    assert!(resent.iter().all(|e| e.ack_id == Some(2)), "restamped with the current max_received");
    assert_eq!(b.len(), 3, "flushing does not acknowledge anything");
}

/// The server's flush `Ack` goes out ahead of its resend, numbered first,
/// and the resend and later sends run on from it without a hole.
#[test]
fn flush_with_first_puts_it_ahead_of_the_resend() {
    let mut b = ReplayBuffer::new(8);
    for cmd in ["a", "b", "c"] {
        b.send(req(cmd)).unwrap();
    }
    b.receive(&incoming(7, Some(1)));
    let resent = b.flush_with_first(req("ack"));
    assert_eq!(ids(&resent), vec![2, 3, 4]);
    assert!(matches!(&resent[0].payload, Some(Payload::Request(r)) if r.cmd == "ack"), "{resent:?}");
    assert!(resent.iter().all(|e| e.ack_id == Some(7)));
    assert_eq!(b.send(req("d")).unwrap().id, 5, "later sends follow the resend");
    b.receive(&incoming(8, Some(2)));
    assert_eq!(b.len(), 3, "the first is buffered and acknowledged like any send");
}

#[test]
fn an_envelope_with_no_ack_trims_nothing() {
    let mut b = ReplayBuffer::new(8);
    b.send(req("a")).unwrap();
    b.receive(&incoming(1, None));
    assert_eq!(b.len(), 1);
}

#[test]
fn overflow_forces_a_fresh_session() {
    let mut b = ReplayBuffer::new(2);
    b.send(req("a")).unwrap();
    b.send(req("b")).unwrap();
    assert_eq!(b.send(req("c")), Err(Overflow));
    assert_eq!(b.len(), 2, "the overflowing envelope was not buffered");

    b.receive(&incoming(1, Some(1)));
    let d = b.send(req("d")).unwrap();
    assert_eq!(d.id, 3, "the refused send did not consume an id");
}

mod event_budget {
    use super::*;
    use prost::Message;

    /// A pushed event of about `n` payload bytes.
    fn event(n: usize) -> Envelope {
        Envelope {
            id: 0,
            responding_to: None,
            ack_id: None,
            payload: Some(Payload::Event(Event { name: "pty://output/t".into(), payload: vec![b'x'; n] })),
        }
    }

    /// A command's reply.
    fn response(to: u32) -> Envelope {
        Envelope {
            id: 0,
            responding_to: Some(to),
            ack_id: None,
            payload: Some(Payload::Response(Response { result: vec![b'r'; 1000] })),
        }
    }

    fn is_event(e: &Envelope) -> bool {
        matches!(e.payload, Some(Payload::Event(_)))
    }

    /// Bytes of the buffered events, the way `event_bytes` counts them: each
    /// envelope's encoded length as it sits in the buffer.
    fn buffered_event_bytes(b: &mut ReplayBuffer) -> usize {
        b.flush().iter().filter(|e| is_event(e)).map(|e| e.encoded_len()).sum()
    }

    #[test]
    fn event_bytes_counts_only_buffered_events() {
        let mut b = ReplayBuffer::new(usize::MAX);
        assert_eq!(b.event_bytes(), 0);
        b.send(response(1)).unwrap();
        assert_eq!(b.event_bytes(), 0, "a response is not an event");
        b.send(event(100)).unwrap();
        b.send(event(200)).unwrap();
        let want = buffered_event_bytes(&mut b);
        assert!(want > 300, "{want}");
        assert_eq!(b.event_bytes(), want);
        // Acked events leave the count with the buffer.
        b.receive(&incoming(1, Some(2)));
        assert_eq!(b.event_bytes(), buffered_event_bytes(&mut b));
        b.receive(&incoming(2, Some(3)));
        assert_eq!(b.event_bytes(), 0);
    }

    #[test]
    fn under_budget_nothing_is_dropped() {
        let mut b = ReplayBuffer::new(usize::MAX);
        for _ in 0..10 {
            b.send(event(100)).unwrap();
        }
        let before = b.flush();
        b.trim_events(b.event_bytes());
        assert_eq!(b.flush(), before);
        assert_eq!(b.take_lost_events(), 0);
    }

    /// An event of about 1 KB whose payload starts with its tag.
    fn tagged(tag: u8) -> Envelope {
        let mut e = event(1000);
        if let Some(Payload::Event(ev)) = e.payload.as_mut() {
            ev.payload[0] = tag;
        }
        e
    }

    fn tag(e: &Envelope) -> Option<u8> {
        match &e.payload {
            Some(Payload::Event(ev)) => Some(ev.payload[0]),
            _ => None,
        }
    }

    #[test]
    fn trim_drops_the_oldest_events_and_never_a_response() {
        let mut b = ReplayBuffer::new(usize::MAX);
        // e e r e e r e e r e e, each event ~1 KB and tagged with its place.
        let mut responses = Vec::new();
        let mut tags = Vec::new();
        for i in 0..11u8 {
            if i % 3 == 2 {
                b.send(response(100 + i as u32)).unwrap();
                responses.push(Some(100 + i as u32));
            } else {
                b.send(tagged(i)).unwrap();
                tags.push(i);
            }
        }
        assert_eq!(tags.len(), 8);

        // Room for about three events.
        b.trim_events(3 * 1100);
        assert!(b.event_bytes() <= 3 * 1100, "{} bytes of events left", b.event_bytes());
        let left = b.flush();
        let kept: Vec<u8> = left.iter().filter_map(tag).collect();
        assert_eq!(kept, tags[tags.len() - 3..], "the newest events are kept");
        let kept_responses: Vec<Option<u32>> = left.iter().filter(|e| !is_event(e)).map(|e| e.responding_to).collect();
        assert_eq!(kept_responses, responses, "every response survives the trim");
        // What is left keeps its original order.
        let order: Vec<String> = left
            .iter()
            .map(|e| match tag(e) {
                Some(t) => format!("e{t}"),
                None => format!("r{}", e.responding_to.unwrap()),
            })
            .collect();
        assert_eq!(order, ["r102", "r105", "e7", "r108", "e9", "e10"]);
        assert_eq!(b.take_lost_events(), 5);
    }

    /// With every event dropped, the responses are still all there, even
    /// over a budget of zero.
    #[test]
    fn a_zero_budget_keeps_every_response() {
        let mut b = ReplayBuffer::new(usize::MAX);
        b.send(event(10)).unwrap();
        b.send(response(1)).unwrap();
        b.send(event(10)).unwrap();
        b.send(response(2)).unwrap();
        b.trim_events(0);
        let left = b.flush();
        assert_eq!(left.len(), 2);
        assert!(left.iter().all(|e| !is_event(e)));
        assert_eq!(left.iter().map(|e| e.responding_to).collect::<Vec<_>>(), [Some(1), Some(2)]);
        assert_eq!(b.event_bytes(), 0);
        assert_eq!(b.take_lost_events(), 2);
    }

    /// The count is reported once: the next resync with nothing lost says 0.
    /// Trims accumulate until they are reported.
    #[test]
    fn lost_events_are_reported_once() {
        let mut b = ReplayBuffer::new(usize::MAX);
        for _ in 0..4 {
            b.send(event(100)).unwrap();
        }
        b.trim_events(0);
        for _ in 0..3 {
            b.send(event(100)).unwrap();
        }
        b.trim_events(0);
        assert_eq!(b.take_lost_events(), 7);
        assert_eq!(b.take_lost_events(), 0);
    }

    /// Events the peer acknowledged were delivered, not lost.
    #[test]
    fn acked_events_are_not_counted_lost() {
        let mut b = ReplayBuffer::new(usize::MAX);
        for _ in 0..5 {
            b.send(event(100)).unwrap();
        }
        b.receive(&incoming(1, Some(3)));
        b.trim_events(0);
        assert_eq!(b.take_lost_events(), 2);
    }

    /// After a trim, the resend is gap-free from the peer's ack, and the
    /// next send continues the sequence, so the receiver neither sees a hole
    /// nor drops a resend as a duplicate.
    #[test]
    fn flush_after_a_trim_renumbers_consecutively_from_the_peers_ack() {
        let mut server = ReplayBuffer::new(usize::MAX);
        let mut client = ReplayBuffer::new(usize::MAX);
        // The client got 1..=2, then the link went.
        let first: Vec<Envelope> = (0..2).map(|_| server.send(event(50)).unwrap()).collect();
        for e in &first {
            assert_eq!(client.receive(e), Receipt::Deliver);
        }
        // Detached: events and replies pile up; the oldest events go.
        let mut responding = Vec::new();
        for i in 0..20u32 {
            if i % 5 == 4 {
                server.send(response(200 + i)).unwrap();
                responding.push(Some(200 + i));
            } else {
                server.send(event(50)).unwrap();
            }
        }
        server.trim_events(4 * 80);
        // Resync: the client's flush carries its ack (2).
        server.receive(&Envelope { id: 0, ack_id: Some(client.max_received()), ..Default::default() });
        let resent = server.flush();
        let resent_ids: Vec<u32> = resent.iter().map(|e| e.id).collect();
        let want: Vec<u32> = (3..3 + resent.len() as u32).collect();
        assert_eq!(resent_ids, want, "consecutive from the client's ack");
        for e in &resent {
            assert_eq!(client.receive(e), Receipt::Deliver, "resend {} is new to the client", e.id);
        }
        let got: Vec<Option<u32>> = resent.iter().filter(|e| !is_event(e)).map(|e| e.responding_to).collect();
        assert_eq!(got, responding, "every reply is resent, in order");

        let next = server.send(event(1)).unwrap();
        assert_eq!(next.id, 3 + resent.len() as u32, "the sequence continues after the renumbered resend");
        assert_eq!(client.receive(&next), Receipt::Deliver);

        // The client's ack of the renumbered ids trims exactly them.
        server.receive(&incoming(1, Some(client.max_received())));
        assert!(server.is_empty(), "{:?}", ids(&server.flush()));
    }

    /// A second flush (the client reconnected again before acking) resends
    /// the same renumbered ids, not fresh ones.
    #[test]
    fn a_second_flush_resends_the_same_ids() {
        let mut b = ReplayBuffer::new(usize::MAX);
        for i in 0..6u32 {
            if i % 2 == 0 {
                b.send(event(40)).unwrap();
            } else {
                b.send(response(i)).unwrap();
            }
        }
        b.trim_events(0);
        b.receive(&Envelope { id: 0, ack_id: Some(0), ..Default::default() });
        let once = ids(&b.flush());
        assert_eq!(once, vec![1, 2, 3]);
        b.receive(&Envelope { id: 0, ack_id: Some(0), ..Default::default() });
        assert_eq!(ids(&b.flush()), once);
    }
}
