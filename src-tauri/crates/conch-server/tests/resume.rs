//! T2.9: kill -9 the proxy mid-stream; `proxy --reconnect` resumes the session
//! with no loss and no duplicates (docs/plans/remote-server.md, Phase 2).
//!
//! Zed parity: `zed_parity::resync` — "on reconnect the client sends
//! `FlushBufferedMessages`; both sides resend unacked messages; server
//! replies `Ack`".
//!
//! The kill is arranged so both directions really lose frames:
//! - server → client: the daemon answers five pings, and the client throws
//!   the answers away unread, as if they were in the pipe when the proxy died;
//! - client → server: the proxy is SIGSTOPped, three more pings go into its
//!   stdin pipe, and it is killed with them still unread there.
//!
//! After `--reconnect` the client sends `FlushBufferedMessages` with a real
//! id (Zed's resync sends it unbuffered, taking the next id) and then resends
//! its own unacknowledged envelopes, which have lower ids than the flush.
//! Every ping must be answered exactly once, counted on the raw wire.

mod support;

use std::collections::BTreeMap;
use std::time::Duration;

use hut_proto::envelope::{FlushBufferedMessages, Payload};
use support::*;

#[test]
fn kill_9_of_the_proxy_mid_stream_then_reconnect_loses_and_duplicates_nothing() {
    let home = Home::new();
    let mut s = Session::new();

    let mut first = Proxy::spawn(&home, "ws", false);
    handshake(&mut first.link, &mut s);
    let daemon = home.daemon_pid("ws");

    // Answered by the server, never seen by the client.
    let answered: Vec<u32> = (0..5).map(|_| s.stamp(ping())).map(|p| {
        first.link.send(&p);
        p.id
    }).collect();
    for _ in &answered {
        first.link.expect("Ack (to be discarded)");
    }

    // Never seen by the server.
    signal(first.pid(), libc::SIGSTOP);
    let stranded: Vec<u32> = (0..3).map(|_| s.stamp(ping())).map(|p| {
        first.link.send_lossy(&p);
        p.id
    }).collect();
    first.kill9();
    assert!(pid_alive(daemon), "the daemon survives its proxy");

    // Resync.
    let mut second = Proxy::spawn(&home, "ws", true);
    let flush_id = stranded.last().unwrap() + 1;
    let flush = s.flush_request(flush_id);
    second.link.send(&flush);
    for resend in s.replay.flush() {
        second.link.send(&resend);
    }

    let pings: Vec<u32> = answered.iter().chain(&stranded).copied().collect();
    // Collect until every ping has a reply, then a quiet spell: anything
    // sent twice shows up among the stragglers.
    let mut got = Vec::new();
    let answered_all = |got: &[hut_proto::Envelope]| {
        pings.iter().all(|p| got.iter().any(|e| e.responding_to == Some(*p)))
    };
    let deadline = std::time::Instant::now() + WAIT;
    while std::time::Instant::now() < deadline && !answered_all(&got) {
        got.extend(second.link.recv(Duration::from_millis(50)));
    }
    got.extend(second.link.drain(Duration::from_millis(500)));

    let mut raw_replies: BTreeMap<u32, usize> = BTreeMap::new();
    let mut flush_acks = 0;
    let mut delivered = Vec::new();
    for env in &got {
        let Some(to) = env.responding_to else { continue };
        if to == flush_id {
            assert!(matches!(env.payload, Some(Payload::Ack(_))), "the flush is answered with Ack: {env:?}");
            flush_acks += 1;
        } else {
            *raw_replies.entry(to).or_default() += 1;
        }
        if s.accept(env) {
            delivered.push(to);
        }
    }

    for p in &pings {
        assert_eq!(raw_replies.get(p), Some(&1), "ping {p} answered exactly once on the wire; all: {raw_replies:?}");
    }
    assert_eq!(raw_replies.get(&1), None, "the acknowledged Hello reply is not resent: {raw_replies:?}");
    assert_eq!(raw_replies.len(), pings.len(), "no stray replies: {raw_replies:?}");
    assert_eq!(flush_acks, 1, "the flush is acknowledged once");
    let mut got: Vec<u32> = delivered.iter().copied().filter(|t| pings.contains(t)).collect();
    got.sort();
    assert_eq!(got, pings, "every ping's reply is delivered to the client");
    assert_eq!(home.daemon_pid("ws"), daemon, "same daemon, same session");

    // The flush's id is a control message's, not a watermark: the next real
    // message reuses it and is still answered.
    let next = s.stamp(ping());
    assert_eq!(next.id, flush_id);
    second.link.send(&next);
    let reply = second.link.expect("Ack to the first ping after resync");
    assert!(s.accept(&reply));
    assert_eq!(reply.responding_to, Some(next.id));
    assert!(second.link.drain(Duration::from_millis(300)).is_empty());
}

/// A reconnect with nothing lost is a no-op resync: just the Ack.
#[test]
fn reconnect_with_nothing_in_flight_resends_nothing() {
    let home = Home::new();
    let mut s = Session::new();
    let mut first = Proxy::spawn(&home, "ws", false);
    handshake(&mut first.link, &mut s);
    ping_ok(&mut first.link, &mut s);
    first.kill9();

    let mut second = Proxy::spawn(&home, "ws", true);
    let flush = s.flush_request(100);
    second.link.send(&flush);
    // The server's replies acked our Hello and ping, and the flush's ack_id
    // acks those replies, so neither side has anything to resend. Run the
    // client's half of the resync anyway, as a real client would.
    for resend in s.replay.flush() {
        second.link.send(&resend);
    }
    let got = second.link.drain(Duration::from_millis(700));
    let replies: Vec<_> = got.iter().map(|e| e.responding_to).collect();
    assert_eq!(replies, vec![Some(flush.id)], "only the flush's Ack: {got:?}");
}

/// A resume that names another daemon's session (another app's daemon now
/// holds the identifier, or ours restarted) is refused: an out-of-sequence
/// `Ack` (id 0) with the daemon's own session, nothing applied (not the
/// flush's ack, not the resends after it), and the connection closed. The
/// right session still resumes afterwards.
#[test]
fn a_flush_naming_another_session_is_refused_and_applies_nothing() {
    let home = Home::new();
    let mut s = Session::new();
    let mut first = Proxy::spawn(&home, "ws", false);
    let theirs = handshake(&mut first.link, &mut s);
    assert!(theirs.session.len() >= 16, "the daemon states its session: {theirs:?}");
    // An answer we never read, so it stays unacked on the daemon.
    let unread = s.stamp(ping());
    first.link.send(&unread);
    first.link.expect("Ack (to be discarded)");
    first.kill9();

    let mut second = Proxy::spawn(&home, "ws", true);
    let mut flush = s.flush_request(50);
    flush.ack_id = Some(99);
    flush.payload = Some(Payload::FlushBufferedMessages(FlushBufferedMessages { session: "someone-else".into() }));
    second.link.send(&flush);
    let resent = s.stamp(ping());
    second.link.send(&resent);
    let refusal = second.link.expect("the refusal");
    assert_eq!(refusal.id, 0, "out of sequence: {refusal:?}");
    assert_eq!(refusal.responding_to, Some(50));
    match refusal.payload {
        Some(Payload::Ack(ack)) => assert_eq!(ack.session, theirs.session),
        other => panic!("expected Ack, got {other:?}"),
    }
    assert!(second.link.frames_eof(WAIT), "the connection is closed");

    let mut third = Proxy::spawn(&home, "ws", true);
    let mut flush = s.flush_request(60);
    flush.payload = Some(Payload::FlushBufferedMessages(FlushBufferedMessages { session: theirs.session.clone() }));
    third.link.send(&flush);
    for resend in s.replay.flush() {
        third.link.send(&resend);
    }
    // Wait for every reply (a loaded machine is slow to send the first), then a
    // quiet spell: anything sent twice shows up among the stragglers.
    let wanted = [unread.id, resent.id, 60];
    let mut got = Vec::new();
    let deadline = std::time::Instant::now() + WAIT;
    while std::time::Instant::now() < deadline
        && !wanted.iter().all(|w| got.iter().any(|e: &hut_proto::Envelope| e.responding_to == Some(*w)))
    {
        got.extend(third.link.recv(Duration::from_millis(50)));
    }
    got.extend(third.link.drain(Duration::from_millis(500)));
    let replies: Vec<_> = got.iter().map(|e| e.responding_to).collect();
    assert!(replies.contains(&Some(unread.id)), "the refused flush trimmed nothing: {replies:?}");
    assert_eq!(
        replies.iter().filter(|r| **r == Some(resent.id)).count(),
        1,
        "the ping sent behind the refused flush ran once, on the resume: {replies:?}"
    );
    assert!(replies.contains(&Some(60)), "resumed: {replies:?}");
}
