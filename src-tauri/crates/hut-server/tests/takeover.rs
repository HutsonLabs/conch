//! §2 "Link drop / sleep / Wi-Fi change": a newer connection takes over from
//! one that never went away (docs/plans/remote-server.md, "Failure handling
//! and forgiveness").
//!
//! After a laptop sleeps or changes network, the host's end of the old SSH
//! session is usually half-open: sshd doesn't notice for hours, so the old
//! proxy stays alive, its stdin open and silent. A daemon that serves one
//! connection until it closes would stay attached to that corpse while the
//! client's `proxy --reconnect` waits in the listen backlog, and the only way
//! out would be a fresh connect that kills the session. So the newest
//! complete connection always wins: the old one is shut down (its proxy
//! exits) and the new one resumes the session through
//! `FlushBufferedMessages` with nothing lost or duplicated.
//!
//! Two shapes of "never went away": a proxy that is alive and idle, and a
//! client that stopped reading while the daemon has output for it (a
//! SIGSTOPped proxy, or a stalled link), which leaves the daemon blocked
//! writing to it.

mod support;

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use hut_proto::envelope::Payload;
use hut_proto::proxy_exit::ProxyExit;
use hut_proto::replay::ReplayBuffer;
use hut_proto::Envelope;
use support::*;

/// Resync over `link` after the previous connection lost track, and check
/// each of `pings` is answered exactly once on the wire and the flush exactly
/// once with `Ack`. The flush's Ack must come within `budget`; only then are
/// the client's unacked envelopes resent, so a daemon that never reads this
/// connection fails the test rather than blocking the resend.
fn resync_and_check(link: &mut Link, s: &mut Session, pings: &[u32], budget: Duration) {
    let flush = s.flush_request(pings.last().copied().unwrap_or(1) + 1);
    let mut replies: BTreeMap<u32, usize> = BTreeMap::new();
    let mut flush_acks = 0;
    let tally = |env: &Envelope, replies: &mut BTreeMap<u32, usize>, flush_acks: &mut usize| {
        if env.responding_to == Some(flush.id) {
            assert!(matches!(env.payload, Some(Payload::Ack(_))), "the flush is answered with Ack: {env:?}");
            *flush_acks += 1;
        } else if let Some(to) = env.responding_to {
            *replies.entry(to).or_default() += 1;
        }
    };

    link.send(&flush);
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline && flush_acks == 0 {
        if let Some(env) = link.recv(Duration::from_millis(50)) {
            tally(&env, &mut replies, &mut flush_acks);
        }
    }
    assert_eq!(
        flush_acks,
        1,
        "the newer connection's FlushBufferedMessages is answered within {budget:?}; side channel: {}",
        link.side_text()
    );

    let resends: Vec<u8> = s.replay.flush().iter().flat_map(|e| hut_proto::codec::encode_frame(e).unwrap()).collect();
    link.send_raw(&resends);
    let deadline = Instant::now() + budget;
    // Replies come in order, so a reply to the last ping means all are in.
    let last = pings.last().copied();
    while Instant::now() < deadline && last.is_some_and(|l| !replies.contains_key(&l)) {
        if let Some(env) = link.recv(Duration::from_millis(50)) {
            tally(&env, &mut replies, &mut flush_acks);
        }
    }
    for env in link.drain(Duration::from_millis(500)) {
        tally(&env, &mut replies, &mut flush_acks);
    }
    assert_eq!(flush_acks, 1, "the flush is acknowledged once");
    let missing: Vec<_> = pings.iter().filter(|p| !replies.contains_key(p)).collect();
    assert!(missing.is_empty(), "{} of {} pings never answered", missing.len(), pings.len());
    let twice: Vec<_> = replies.iter().filter(|(_, n)| **n != 1).collect();
    assert!(twice.is_empty(), "pings answered more than once on the wire: {twice:?}");
    let stray: Vec<_> = replies.keys().filter(|t| !pings.contains(t)).collect();
    assert!(stray.is_empty(), "replies to acknowledged messages were resent: {stray:?}");
}

/// The half-open SSH session: proxy A is alive and its stdin stays open, it
/// just never says anything again. `proxy --reconnect` must get through, and
/// A must be let go.
#[test]
fn a_reconnect_takes_over_from_a_proxy_that_is_still_attached() {
    let home = Home::new();
    let mut s = Session::new();
    let mut a = Proxy::spawn(&home, "ws", false);
    handshake(&mut a.link, &mut s);
    let daemon = home.daemon_pid("ws");

    // Answered, but the answers are lost with the old link.
    let pings: Vec<u32> = (0..3)
        .map(|_| {
            let p = s.stamp(ping());
            a.link.send(&p);
            a.link.expect("Ack (lost with the old link)");
            p.id
        })
        .collect();

    // A stays attached: its stdin is never closed.
    let mut b = Proxy::spawn(&home, "ws", true);
    resync_and_check(&mut b.link, &mut s, &pings, WAIT);
    assert_eq!(home.daemon_pid("ws"), daemon, "the same daemon, so the same session");
    ping_ok(&mut b.link, &mut s);

    let code = a.exit_code(WAIT);
    assert_eq!(code, Some(ProxyExit::Forwarding.code()), "the displaced proxy exits, and the server is still running");
    assert!(pid_alive(daemon));
    ping_ok(&mut b.link, &mut s);
}

/// A client that stopped reading while the daemon has output for it (a
/// SIGSTOPped proxy, a stalled link): the daemon's writes to it block. The
/// next connection must still be served, and the stalled one closed.
#[test]
fn a_reconnect_takes_over_from_a_client_that_stopped_reading() {
    const BURST: usize = 20_000;
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");

    // Connection A, by hand: it sends a burst of pings and never reads a
    // reply, so the daemon's stdout socket fills and its writes block.
    let [mut a_stdin, mut a_stdout, a_stderr] = connect_raw(&p);
    let mut s = Session { replay: ReplayBuffer::new(BURST + 16) };
    let mut burst = Vec::new();
    let pings: Vec<u32> = (0..BURST)
        .map(|_| {
            let env = s.stamp(ping());
            burst.extend(hut_proto::codec::encode_frame(&env).unwrap());
            env.id
        })
        .collect();
    a_stdin.write_all(&burst).unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert!(daemon.try_wait().unwrap().is_none(), "the daemon is still running");

    // Before the takeover: macOS refuses socket options once the peer has
    // shut the socket down.
    a_stdout.set_read_timeout(Some(WAIT)).unwrap();

    let mut b = connect(&p);
    resync_and_check(&mut b, &mut s, &pings, Duration::from_secs(20));
    ping_ok(&mut b, &mut s);

    // A was closed: whatever the daemon had squeezed into its socket, then EOF.
    let mut buf = vec![0u8; 64 * 1024];
    let closed = loop {
        match a_stdout.read(&mut buf) {
            Ok(0) => break true,
            Ok(_) => continue,
            Err(_) => break false,
        }
    };
    assert!(closed, "the displaced connection's stdout is closed");
    drop(a_stderr);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Half a connection (stdin, then nothing) while a client is attached is not
/// a takeover: the attached client keeps being served.
#[test]
fn a_half_made_connection_does_not_displace_the_attached_client() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    let orphan = UnixStream::connect(&p.stdin_socket).unwrap();
    // Past the daemon's wait for the other two sockets.
    std::thread::sleep(Duration::from_secs(6));
    ping_ok(&mut link, &mut s);
    drop(orphan);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

// ---------------------------------------------------------------------------
// Pairing a proxy's three connections (#10)
// ---------------------------------------------------------------------------

/// An orphan connection (a proxy that died between its connects, a late
/// stderr) is never handed to a later proxy: two `--reconnect` proxies a
/// second apart, the reconnect loop that used to cross-wire, both get a
/// working session. The orphan is kept alive throughout, as a half-dead
/// proxy's would be.
fn back_to_back_reconnects_survive_an_orphan(socket: &str) {
    let home = Home::new();
    let mut c = Client::connect(&home, "ws");
    let daemon = home.daemon_pid("ws");
    c.send(ping());
    c.settle(Duration::from_millis(200));

    let orphan = socket_with(&home.state_dir("ws").join(socket), &hut_server::pair::new_token());
    c.kill_proxy();
    for round in 0..2 {
        if round == 1 {
            std::thread::sleep(Duration::from_secs(1));
        }
        c.reconnect(&home, "ws");
        let id = c.send(ping());
        let reply = c.wait_reply(id, WAIT);
        assert!(matches!(reply.payload, Some(Payload::Ack(_))), "round {round}: {reply:?}");
        assert!(c.gaps.is_empty(), "round {round}: holes in the ids: {:?}", c.gaps);
    }
    assert_eq!(home.daemon_pid("ws"), daemon, "the same daemon throughout");
    drop(orphan);
}

#[test]
fn an_orphan_stdin_is_not_paired_with_later_proxies() {
    back_to_back_reconnects_survive_an_orphan("stdin.sock");
}

#[test]
fn an_orphan_stderr_is_not_paired_with_later_proxies() {
    back_to_back_reconnects_survive_an_orphan("stderr.sock");
}

/// Two proxies whose connects interleave: each gets its own three
/// streams, whichever order they arrive in. Arrival-order pairing would
/// give A's stdin B's stdout.
#[test]
fn interleaved_proxies_each_get_their_own_streams() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    let (ta, tb) = (hut_server::pair::new_token(), hut_server::pair::new_token());
    let [inp, out, err] = p.sockets();

    // A is whole first and served; B, which started connecting later, is
    // whole next and takes over.
    let a_in = socket_with(inp, &ta);
    let b_in = socket_with(inp, &tb);
    let b_out = socket_with(out, &tb);
    let a_out = socket_with(out, &ta);
    let a_err = socket_with(err, &ta);
    let mut a = Link::new(a_in, a_out, a_err);
    let mut s = Session::new();
    handshake(&mut a, &mut s);
    assert!(a.wait_side_contains("client connected", WAIT), "A's log stream is A's: {:?}", a.side_text());

    let b_err = socket_with(err, &tb);
    let mut b = Link::new(b_in, b_out, b_err);
    let flush = s.flush_request(100);
    b.send(&flush);
    let ack = b.expect("Ack to B's flush, on B's stdout");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(s.accept(&ack));
    ping_ok(&mut b, &mut s);
    assert!(b.wait_side_contains("client connected", WAIT), "B's log stream is B's: {:?}", b.side_text());
    assert!(a.frames_eof(WAIT), "A was displaced, and saw none of B's replies");

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Connects that interleave before the daemon looks: only the newest proxy
/// (the one that started connecting last, B here, though A's last connect
/// comes after B's) is served, on its own streams; the older one is closed
/// unserved.
#[test]
fn of_two_proxies_already_waiting_the_newest_is_served_on_its_own_streams() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut first = connect(&p);
    let mut s = Session::new();
    handshake(&mut first, &mut s);

    // Whether the daemon looks before A is whole or after, B wins: an older
    // proxy that completes later must not displace a newer one.
    let (ta, tb) = (hut_server::pair::new_token(), hut_server::pair::new_token());
    let [inp, out, err] = p.sockets();
    let a_in = socket_with(inp, &ta);
    let b_in = socket_with(inp, &tb);
    let b_out = socket_with(out, &tb);
    let a_out = socket_with(out, &ta);
    let b_err = socket_with(err, &tb);
    let a_err = socket_with(err, &ta);
    let mut a = Link::new(a_in, a_out, a_err);
    let mut b = Link::new(b_in, b_out, b_err);

    let flush = s.flush_request(100);
    b.send(&flush);
    let ack = b.expect("Ack to B's flush, on B's stdout");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(s.accept(&ack));
    ping_ok(&mut b, &mut s);
    assert!(a.frames_eof(WAIT), "A is closed without a frame");
    assert!(first.frames_eof(WAIT), "the first client was displaced");
    ping_ok(&mut b, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}
