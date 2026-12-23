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
// Matching a proxy's three connections (#10)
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

    let orphan = socket_with(&home.state_dir("ws").join(socket), &conch_server::opener::new_token());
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
fn an_orphan_stdin_is_not_matched_with_later_proxies() {
    back_to_back_reconnects_survive_an_orphan("stdin.sock");
}

#[test]
fn an_orphan_stderr_is_not_matched_with_later_proxies() {
    back_to_back_reconnects_survive_an_orphan("stderr.sock");
}

/// Two proxies whose connects interleave: each gets its own three
/// streams, whichever order they arrive in. Arrival-order matching would
/// give A's stdin B's stdout.
#[test]
fn interleaved_proxies_each_get_their_own_streams() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    let (ta, tb) = (conch_server::opener::new_token(), conch_server::opener::new_token());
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
    let (ta, tb) = (conch_server::opener::new_token(), conch_server::opener::new_token());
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

// ---------------------------------------------------------------------------
// Attempt generations (#15)
// ---------------------------------------------------------------------------

/// A stdin connection to watch for a refusal: its read timeout is set at
/// once, since macOS refuses socket options once the peer has shut the
/// socket down.
fn watched(stdin: UnixStream) -> UnixStream {
    stdin.set_read_timeout(Some(WAIT)).unwrap();
    stdin
}

/// What a refused connection's stdin socket carries: `opener::SUPERSEDED`,
/// then EOF.
fn refused(stdin: &mut UnixStream) -> bool {
    let mut got = Vec::new();
    let mut buf = [0u8; 16];
    loop {
        match stdin.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => got.extend_from_slice(&buf[..n]),
            Err(_) => return false,
        }
    }
    got == [conch_server::opener::SUPERSEDED]
}

/// The race #15 is about: the client gave up on an attempt (its connect
/// timed out) and the next one got through, then the abandoned attempt's
/// proxy started late on the host. Arriving last, it used to take over as
/// "newest"; its lower generation now has it refused, with its own exit
/// code, and the live link never notices.
#[test]
fn a_late_proxy_of_an_older_attempt_is_refused_and_the_live_one_kept() {
    let home = Home::new();
    let mut s = Session::new();
    let mut fresh = Proxy::spawn_generation(&home, "ws", false, Some(1));
    handshake(&mut fresh.link, &mut s);
    let daemon = home.daemon_pid("ws");

    // Attempt 3 takes over from the fresh connect's link (a higher
    // generation wins, as the newest always has).
    let mut live = Proxy::spawn_generation(&home, "ws", true, Some(3));
    let flush = s.flush_request(100);
    live.link.send(&flush);
    let ack = live.link.expect("Ack to attempt 3's flush");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(s.accept(&ack));
    ping_ok(&mut live.link, &mut s);
    assert_eq!(fresh.exit_code(WAIT), Some(ProxyExit::Forwarding.code()), "attempt 1 was displaced");

    // Attempt 2, abandoned by the client, starts its proxy only now.
    let mut stale = Proxy::spawn_generation(&home, "ws", true, Some(2));
    let code = stale.exit_code(WAIT);
    assert_eq!(code, Some(ProxyExit::Superseded.code()), "stderr: {}", stale.link.side_text());
    assert!(stale.link.wait_side_contains("newer connection attempt", WAIT), "{}", stale.link.side_text());
    assert!(stale.link.frames_eof(WAIT), "the stale proxy relayed nothing");

    // The live link carries on, on the same daemon, never displaced.
    ping_ok(&mut live.link, &mut s);
    std::thread::sleep(Duration::from_millis(300));
    assert!(live.child.try_wait().unwrap().is_none(), "the live proxy is still running");
    assert_eq!(home.daemon_pid("ws"), daemon);
    ping_ok(&mut live.link, &mut s);
}

/// The floor is the highest generation accepted, not only the one attached
/// now: an older attempt that arrives while nothing is attached (the live
/// link just dropped, the next attempt not there yet) is refused all the
/// same, and the client's next attempt is served.
#[test]
fn an_older_attempt_is_refused_while_nobody_is_attached() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    let [inp, out, err] = p.sockets();
    let mut s = Session::new();

    let t5 = conch_server::opener::new_token();
    let mut five = Link::new(
        socket_with_generation(inp, &t5, 5),
        socket_with_generation(out, &t5, 5),
        socket_with_generation(err, &t5, 5),
    );
    handshake(&mut five, &mut s);
    five.close_writer();
    assert!(five.frames_eof(WAIT), "the daemon let attempt 5 go");

    let t4 = conch_server::opener::new_token();
    let mut four_in = watched(socket_with_generation(inp, &t4, 4));
    let _four_out = socket_with_generation(out, &t4, 4);
    let _four_err = socket_with_generation(err, &t4, 4);
    assert!(refused(&mut four_in), "attempt 4 is told it was superseded, then closed");

    // The same generation again (equal ranks by arrival) is served.
    let t5b = conch_server::opener::new_token();
    let mut again = Link::new(
        socket_with_generation(inp, &t5b, 5),
        socket_with_generation(out, &t5b, 5),
        socket_with_generation(err, &t5b, 5),
    );
    let flush = s.flush_request(100);
    again.send(&flush);
    let ack = again.expect("Ack to the flush");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(s.accept(&ack));
    ping_ok(&mut again, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// The generation outranks arrival: a proxy that started connecting after
/// another but carries a lower generation is refused, where by arrival
/// alone it would have taken over.
#[test]
fn a_lower_generation_loses_though_it_started_connecting_later() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    let [inp, out, err] = p.sockets();
    let (hi, lo) = (conch_server::opener::new_token(), conch_server::opener::new_token());

    let hi_in = socket_with_generation(inp, &hi, 9);
    let mut lo_in = watched(socket_with_generation(inp, &lo, 8));
    let hi_out = socket_with_generation(out, &hi, 9);
    let hi_err = socket_with_generation(err, &hi, 9);
    let mut link = Link::new(hi_in, hi_out, hi_err);
    let mut s = Session::new();
    handshake(&mut link, &mut s);
    let lo_out = socket_with_generation(out, &lo, 8);
    let lo_err = socket_with_generation(err, &lo, 8);
    assert!(refused(&mut lo_in), "the lower generation is refused");
    drop((lo_out, lo_err));
    ping_ok(&mut link, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

// ---------------------------------------------------------------------------
// A late fresh connect of an older attempt (#15)
// ---------------------------------------------------------------------------

/// The client `aa`'s fresh connect (attempt 1), then its resume (attempt 3)
/// live on the same daemon: what a late fresh proxy finds.
fn live_on_attempt_3(home: &Home) -> (Session, Proxy, u32) {
    let mut s = Session::new();
    let mut fresh = Proxy::spawn_attempt(home, "ws", false, Some(1), Some("aa"));
    handshake(&mut fresh.link, &mut s);
    let daemon = home.daemon_pid("ws");
    let mut live = Proxy::spawn_attempt(home, "ws", true, Some(3), Some("aa"));
    let flush = s.flush_request(100);
    live.link.send(&flush);
    let ack = live.link.expect("Ack to attempt 3's flush");
    assert!(s.accept(&ack));
    ping_ok(&mut live.link, &mut s);
    assert_eq!(fresh.exit_code(WAIT), Some(ProxyExit::Forwarding.code()), "attempt 1 was displaced");
    (s, live, daemon)
}

/// A fresh connect the client abandoned (attempt 2) whose proxy starts after
/// attempt 3 is live: it would kill the daemon, and the session with it.
/// The daemon's record says attempt 3 of this client is newer, so the stray
/// leaves it alone and exits 95.
#[test]
fn a_late_fresh_proxy_of_an_older_attempt_leaves_the_daemon_alone() {
    let home = Home::new();
    let (mut s, mut live, daemon) = live_on_attempt_3(&home);

    let mut stale = Proxy::spawn_attempt(&home, "ws", false, Some(2), Some("aa"));
    assert_eq!(stale.exit_code(WAIT), Some(ProxyExit::Superseded.code()), "stderr: {}", stale.link.side_text());
    assert!(stale.link.wait_side_contains("left it running", WAIT), "{}", stale.link.side_text());

    assert!(pid_alive(daemon), "the daemon was not killed");
    assert_eq!(home.daemon_pid("ws"), daemon);
    ping_ok(&mut live.link, &mut s);
    assert!(live.child.try_wait().unwrap().is_none(), "the live proxy is still running");
}

/// Another client's fresh connect (an iPad, or a restarted app with a new
/// id) attaches to the daemon whatever its generation (#54): nobody is
/// locked out by a record, and nobody's session is killed by another's.
#[test]
fn a_fresh_proxy_of_another_client_attaches_to_the_daemon() {
    let home = Home::new();
    let (mut s, mut live, daemon) = live_on_attempt_3(&home);

    let mut other = Proxy::spawn_attempt(&home, "ws", false, Some(1), Some("bb"));
    let mut s2 = Session::new();
    handshake(&mut other.link, &mut s2);
    assert_eq!(home.daemon_pid("ws"), daemon, "the same daemon");
    assert!(pid_alive(daemon));
    ping_ok(&mut other.link, &mut s2);
    ping_ok(&mut live.link, &mut s);
    assert!(live.child.try_wait().unwrap().is_none(), "the live proxy is still running");
}

/// The same client's fresh connect at the recorded generation or above (a
/// Restart server, the fresh-session fallback) replaces the daemon.
#[test]
fn a_fresh_proxy_of_an_equal_or_newer_attempt_still_replaces_the_daemon() {
    for generation in [3, 4] {
        let home = Home::new();
        let (_s, mut live, daemon) = live_on_attempt_3(&home);

        let mut fresh = Proxy::spawn_attempt(&home, "ws", false, Some(generation), Some("aa"));
        let mut s2 = Session::new();
        handshake(&mut fresh.link, &mut s2);
        assert!(wait_dead(daemon, WAIT), "generation {generation}: the old daemon was replaced");
        assert_ne!(home.daemon_pid("ws"), daemon);
        assert_eq!(live.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
        ping_ok(&mut fresh.link, &mut s2);
    }
}
