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

use hut_proto::envelope::{Payload, Request};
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
