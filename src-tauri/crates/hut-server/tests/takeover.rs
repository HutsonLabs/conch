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
    let mut a_stdin = UnixStream::connect(&p.stdin_socket).unwrap();
    let mut a_stdout = UnixStream::connect(&p.stdout_socket).unwrap();
    let a_stderr = UnixStream::connect(&p.stderr_socket).unwrap();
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
