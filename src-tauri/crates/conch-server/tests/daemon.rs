//! T2.x: `conch-server run`, the daemon, driven directly over its three sockets
//! (docs/plans/remote-server.md, Phase 2).
//!
//! Zed parity rows (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::subcommands` — `run --log-file --pid-file --stdin-socket
//!   --stdout-socket --stderr-socket` (proxy.rs covers `proxy`, version.rs `version`)
//! - `zed_parity::logs`        — "rotated; the log stream is sent to the client
//!   over the stderr socket"
//! - `zed_parity::daemon_idle` — "exits after 10 min with no connection"
//!
//! Plan T2.x/T2.10 extras here: the daemon answers Hello, Ping, and
//! FlushBufferedMessages now (command handling comes in Phase 4); a second
//! daemon for the same files is refused; a stale pid file and orphan sockets
//! don't block a new daemon; `HUT_SERVER_FAULT` panics are written to the log
//! and streamed on the stderr socket.

mod support;

use std::os::unix::net::UnixListener;
use std::time::{Duration, Instant};

use hut_proto::envelope::Payload;
use hut_proto::hello::PROTO_VERSION;
use support::*;

mod zed_parity {
    use super::*;

    #[test]
    fn subcommands() {
        let home = Home::new();
        let p = home.run_paths("s");
        let mut daemon = home.spawn_run(&p);

        let mut link = connect(&p);
        for s in p.sockets() {
            assert!(is_socket(s), "{} is a bound socket", s.display());
        }
        assert_eq!(read_pid(&p.pid_file), Some(daemon.id()), "pid file holds the daemon's pid");

        let mut s = Session::new();
        let hello = handshake(&mut link, &mut s);
        assert_eq!(hello.proto, PROTO_VERSION);
        assert_eq!(hello.build, env!("CARGO_PKG_VERSION"), "exact-version rule: the build is the package version");

        drop(link);
        let _ = daemon.kill();
        let _ = daemon.wait();
    }

    #[test]
    fn logs() {
        let home = Home::new();
        let p = home.run_paths("s");
        let mut daemon = home.spawn_run(&p);
        let mut link = connect(&p);
        handshake(&mut link, &mut Session::new());

        let line = link
            .first_side_line(WAIT)
            .unwrap_or_else(|| panic!("no log line streamed on the stderr socket; got {:?}", link.side_text()));
        let log = std::fs::read_to_string(&p.log_file).expect("log file written at --log-file");
        assert!(log.contains(&line), "the streamed line {line:?} is a line of the log file:\n{log}");

        drop(link);
        let _ = daemon.kill();
        let _ = daemon.wait();
    }

    #[test]
    fn daemon_idle() {
        assert_eq!(conch_server::IDLE_TIMEOUT, Duration::from_secs(600));
        assert_eq!(conch_server::IDLE_ENV, "CONCH_SERVER_IDLE_MS");

        let mut home = Home::new();
        home.set_env("CONCH_SERVER_IDLE_MS", "300");
        let p = home.run_paths("s");
        let start = Instant::now();
        let mut daemon = home.spawn_run(&p);
        assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon came up");
        if start.elapsed() < Duration::from_millis(250) {
            assert!(daemon.try_wait().unwrap().is_none(), "not idle yet at {:?}", start.elapsed());
        }
        let status = wait_child(&mut daemon, WAIT).expect("daemon exits once idle");
        assert!(status.success(), "an idle exit is a clean exit: {status:?}");
        assert!(start.elapsed() >= Duration::from_millis(300), "exited before the idle timeout");
    }
    /// The name releases through 26.12.15 read, `HUT_SERVER_IDLE_MS`, still
    /// works when the new one is unset (`hut_proto::server_env`): a host's
    /// environment set up for an older server keeps its effect.
    #[test]
    fn daemon_idle_under_the_legacy_name() {
        let mut home = Home::new();
        home.unset_env("CONCH_SERVER_IDLE_MS");
        home.set_env("HUT_SERVER_IDLE_MS", "300");
        let p = home.run_paths("s");
        let start = Instant::now();
        let mut daemon = home.spawn_run(&p);
        let status = wait_child(&mut daemon, WAIT).expect("daemon exits once idle under the legacy name");
        assert!(status.success(), "{status:?}");
        assert!(start.elapsed() >= Duration::from_millis(300), "exited before the idle timeout");
    }

    /// Both set: the new name wins.
    #[test]
    fn daemon_idle_prefers_the_new_name() {
        let mut home = Home::new();
        home.set_env("CONCH_SERVER_IDLE_MS", "300");
        home.set_env("HUT_SERVER_IDLE_MS", "600000");
        let p = home.run_paths("s");
        let mut daemon = home.spawn_run(&p);
        let status = wait_child(&mut daemon, WAIT).expect("the new name's 300 ms, not the legacy 10 min");
        assert!(status.success(), "{status:?}");
    }
}

#[test]
fn ping_is_acked_and_every_envelope_piggybacks_our_watermark() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    for _ in 0..3 {
        let ping = s.stamp(ping());
        link.send(&ping);
        let ack = link.expect("Ack");
        assert!(s.accept(&ack));
        assert_eq!(ack.responding_to, Some(ping.id));
        assert!(matches!(ack.payload, Some(Payload::Ack(_))));
        assert_eq!(ack.ack_id, Some(ping.id), "ack_id = max_received on every send (Zed's piggybacked ack)");
    }

    let _ = daemon.kill();
    let _ = daemon.wait();
}

#[test]
fn flush_buffered_messages_is_answered_with_ack() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    // Everything the server sent so far is acknowledged, so the only reply
    // is the Ack.
    let flush = s.flush_request(2);
    link.send(&flush);
    let ack = link.expect("Ack to FlushBufferedMessages");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(matches!(ack.payload, Some(Payload::Ack(_))), "got {:?}", ack.payload);
    assert!(link.drain(Duration::from_millis(300)).is_empty(), "nothing unacked to resend");

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// #6: the flush's `Ack` comes before the resend, not behind it (where a
/// large reply on a slow link would hold it past the client's wait), and
/// it is in the sequence: the Ack and the resend that follows run on from
/// the client's ack with no hole, the way hut-client checks every id.
#[test]
fn the_flush_ack_comes_before_the_resend_and_the_ids_run_on() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    // Three answers lost with the old link.
    let pings: Vec<u32> = (0..3)
        .map(|_| {
            let ping = s.stamp(ping());
            link.send(&ping);
            link.expect("Ack (lost with the old link)");
            ping.id
        })
        .collect();

    let mut link = connect(&p);
    let flush = s.flush_request(pings[2] + 1);
    link.send(&flush);
    let ack = link.expect("Ack to the flush");
    assert_eq!(ack.responding_to, Some(flush.id), "the Ack is first: {ack:?}");
    assert!(matches!(ack.payload, Some(Payload::Ack(_))), "{ack:?}");
    assert_eq!(ack.id, s.replay.max_received() + 1, "the Ack runs on from our ack");
    assert!(s.accept(&ack));
    for to in pings {
        let resent = link.expect("a resent answer");
        assert_eq!(resent.id, s.replay.max_received() + 1, "no hole after the Ack");
        assert_eq!(resent.responding_to, Some(to));
        assert!(s.accept(&resent));
    }
    ping_ok(&mut link, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Command handling lands in Phase 4; until then (and afterwards, for names
/// it doesn't know) a request gets an `Error` reply rather than silence.
#[test]
fn an_unknown_request_gets_an_error_reply() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    let req = s.stamp(request("no_such_command"));
    link.send(&req);
    let reply = link.expect("reply to an unknown command");
    assert_eq!(reply.responding_to, Some(req.id));
    match reply.payload {
        Some(Payload::Error(e)) => assert!(e.message.contains("no_such_command"), "{:?}", e.message),
        other => panic!("expected Error, got {other:?}"),
    }
    ping_ok(&mut link, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// The idle timer only runs while nobody is connected, and restarts when the
/// connection goes away.
#[test]
fn a_connected_daemon_does_not_idle_out_and_a_disconnected_one_does() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_IDLE_MS", "300");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    std::thread::sleep(Duration::from_millis(1200));
    assert!(daemon.try_wait().unwrap().is_none(), "exited with a client connected");
    ping_ok(&mut link, &mut s);

    drop(link);
    let status = wait_child(&mut daemon, WAIT).expect("idles out after the client leaves");
    assert!(status.success(), "{status:?}");
}

/// #14: a connection that sends nothing for three heartbeat intervals is
/// dropped (a half-open SSH session with nothing to push would otherwise be
/// served forever), and the idle timer starts then.
#[test]
fn a_silent_connection_is_dropped_and_the_idle_timer_starts() {
    assert_eq!(conch_server::SILENCE_LIMIT, 3 * hut_proto::heartbeat::HEARTBEAT_INTERVAL);
    assert_eq!(conch_server::SILENCE_ENV, "CONCH_SERVER_SILENCE_MS");

    let mut home = Home::new();
    home.set_env("CONCH_SERVER_SILENCE_MS", "1000");
    home.set_env("CONCH_SERVER_IDLE_MS", "1500");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);
    let quiet_from = Instant::now();

    // The sockets stay open, but nothing more is sent.
    assert!(link.frames_eof(Duration::from_secs(4)), "the silent connection is dropped");
    let dropped = quiet_from.elapsed();
    assert!(dropped >= Duration::from_millis(900), "dropped after {dropped:?}, before the silence limit");
    assert!(link.wait_side_contains("nothing from the client", WAIT), "and says why: {:?}", link.side_text());

    let status = wait_child(&mut daemon, WAIT).expect("idles out once the silent client is dropped");
    assert!(status.success(), "{status:?}");
    let exited = quiet_from.elapsed();
    assert!(exited >= Duration::from_millis(2300), "exited after {exited:?}, before silence + idle");
}

/// #19.1: an accept that fails for want of descriptors (EMFILE) is not the
/// end of the daemon, which used to exit on any accept error, taking the
/// session with it: it backs off, logs once, and serves the next client as
/// soon as descriptors are free again. Here the limit is pinned low, soft
/// and hard alike, so the daemon can't raise its way out, and flooded.
#[test]
fn running_out_of_descriptors_does_not_end_the_daemon() {
    use std::os::unix::process::CommandExt;

    let home = Home::new();
    let p = home.run_paths("s");
    let mut cmd = home.run_command(&p);
    unsafe {
        cmd.pre_exec(|| {
            let rl = libc::rlimit { rlim_cur: 64, rlim_max: 64 };
            if libc::setrlimit(libc::RLIMIT_NOFILE, &rl) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut daemon = cmd.spawn().unwrap();
    assert!(wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))), "daemon sockets never appeared");
    std::thread::sleep(Duration::from_millis(500));

    // More connections than it has descriptors left; none says who it is.
    let flood: Vec<_> = (0..100).map(|_| std::os::unix::net::UnixStream::connect(&p.stdin_socket).unwrap()).collect();
    let log_has = |needle: &str| std::fs::read_to_string(&p.log_file).is_ok_and(|l| l.contains(needle));
    assert!(wait_until(WAIT, || log_has("accepting a connection failed")), "no EMFILE logged:\n{}", tail(&p.log_file));
    std::thread::sleep(Duration::from_millis(500));
    assert!(daemon.try_wait().unwrap().is_none(), "the daemon exited; log:\n{}", tail(&p.log_file));
    let failures = std::fs::read_to_string(&p.log_file).unwrap().matches("accepting a connection failed").count();
    assert_eq!(failures, 1, "logged once, not every retry:\n{}", tail(&p.log_file));

    drop(flood);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);
    ping_ok(&mut link, &mut s);
    assert!(log_has("accepting connections works again"), "the recovery is logged:\n{}", tail(&p.log_file));

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// A client that keeps talking (a ping every interval, as the heartbeat
/// does) is never dropped for silence, and neither is one sending a frame
/// so slowly that no whole frame arrives within the limit: any byte counts.
#[test]
fn a_talking_client_is_not_dropped_for_silence() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_SILENCE_MS", "1000");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    for _ in 0..6 {
        std::thread::sleep(Duration::from_millis(400));
        ping_ok(&mut link, &mut s);
    }

    // One Ping, trickled out a byte every 400 ms: 2.4 s or more with no
    // whole frame.
    let ping = s.stamp(ping());
    let frame = hut_proto::codec::encode_frame(&ping).unwrap();
    assert!(frame.len() >= 6, "a frame long enough to trickle");
    for byte in &frame {
        link.send_raw(std::slice::from_ref(byte));
        std::thread::sleep(Duration::from_millis(400));
    }
    let reply = link.expect("the Ack to the trickled Ping");
    assert_eq!(reply.responding_to, Some(ping.id));
    assert!(daemon.try_wait().unwrap().is_none());

    let _ = daemon.kill();
    let _ = daemon.wait();
}

#[test]
fn a_second_daemon_for_the_same_files_is_refused() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut first = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    let mut second = home.spawn_run(&p);
    let status = wait_child(&mut second, WAIT).expect("the second daemon exits");
    assert!(!status.success(), "the second daemon reports failure: {status:?}");

    assert_eq!(read_pid(&p.pid_file), Some(first.id()), "the pid file still names the first daemon");
    for sock in p.sockets() {
        assert!(is_socket(sock), "{} left in place", sock.display());
    }
    ping_ok(&mut link, &mut s);

    // And the first daemon still accepts connections on those sockets.
    drop(link);
    let mut again = connect(&p);
    again.send(&s.flush_request(s.replay.max_received() + 100));
    assert!(matches!(again.expect("Ack").payload, Some(Payload::Ack(_))));

    let _ = first.kill();
    let _ = first.wait();
}

/// Which socket file is at `path`, if any: its inode, and its change time
/// so a freed inode number used again still reads as a new file.
fn socket_id(path: &std::path::Path) -> Option<(u64, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::symlink_metadata(path).ok().filter(|_| is_socket(path)).map(|m| (m.ino(), m.ctime(), m.ctime_nsec()))
}

/// A daemon that died without cleaning up (kill -9, host crash) leaves its
/// pid file and socket files behind; the next `run` must not trip on them.
#[test]
fn a_stale_pid_file_and_orphan_sockets_do_not_block_a_new_daemon() {
    let home = Home::new();
    let p = home.run_paths("s");
    std::fs::write(&p.pid_file, dead_pid().to_string()).unwrap();
    for sock in p.sockets() {
        drop(UnixListener::bind(sock).unwrap());
        assert!(is_socket(sock));
    }
    let orphans = p.sockets().map(socket_id);

    let mut daemon = home.spawn_run(&p);
    assert!(
        wait_until(WAIT, || read_pid(&p.pid_file) == Some(daemon.id())),
        "the new daemon records its pid; daemon exited: {:?}",
        daemon.try_wait()
    );
    // The daemon writes its pid as it locks, before it removes the orphans
    // and binds its own (`daemon::run`), so a socket at each path isn't
    // ready yet: `connect` would take an orphan for the daemon's. The
    // proxy never sees orphans here, as it removes them before starting a
    // daemon (`proxy::spawn_daemon`); this test starts one itself.
    assert!(
        wait_until(WAIT, || p.sockets().map(socket_id).iter().zip(&orphans).all(|(now, was)| now.is_some() && now != was)),
        "the new daemon binds its own sockets in the orphans' place; daemon exited: {:?}",
        daemon.try_wait()
    );
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);
    ping_ok(&mut link, &mut s);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Zed rotates a log that is already at the limit when the server opens it.
#[test]
fn an_oversized_log_is_rotated_when_the_daemon_starts() {
    let home = Home::new();
    let p = home.run_paths("s");
    let old = vec![b'x'; conch_server::log::LOG_MAX_BYTES as usize];
    std::fs::write(&p.log_file, &old).unwrap();

    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    handshake(&mut link, &mut Session::new());

    let rotated = p.dir.join("server.1.log");
    assert_eq!(std::fs::read(&rotated).expect("server.1.log"), old, "the old log moved aside intact");
    assert!(wait_until(WAIT, || std::fs::metadata(&p.log_file).map(|m| m.len() > 0).unwrap_or(false)));
    let active = std::fs::read(&p.log_file).unwrap();
    assert!((active.len() as u64) < conch_server::log::LOG_MAX_BYTES);
    assert!(!active.starts_with(b"xxxx"), "the active log starts fresh");

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// T2.10: a panic before the sockets exist can't be streamed to anyone, but
/// it must be in the log for "Show server log" and the crash-loop breaker.
#[test]
fn a_panic_at_startup_is_written_to_the_log() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_FAULT", "panic@startup");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);

    let status = wait_child(&mut daemon, WAIT).expect("the daemon dies");
    assert!(!status.success(), "{status:?}");
    let log = std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(log.contains("panicked") && log.contains("startup"), "panic text in the log:\n{log}");
}

/// T2.10: a panic while serving goes to the log and down the stderr socket
/// (Zed's own hook can't stream it; ours must, so the client can show the
/// panic text), and it takes the daemon down: a panic on the main loop
/// (where `panic@<cmd>` fires) is a crash, which is what the crash-loop
/// breaker counts. One inside a command's handler is contained instead
/// (handlers.rs).
#[test]
fn a_panic_while_serving_is_logged_streamed_and_fatal() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_FAULT", "panic@fs_read");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);
    ping_ok(&mut link, &mut s);

    link.send(&s.stamp(request("fs_read")));
    assert!(
        link.wait_side_contains("panicked", WAIT) && link.side_text().contains("fs_read"),
        "panic streamed on the stderr socket; got {:?}",
        link.side_text()
    );
    let status = wait_child(&mut daemon, WAIT).expect("a panic is fatal to the daemon");
    assert!(!status.success(), "{status:?}");
    let log = std::fs::read_to_string(&p.log_file).unwrap();
    assert!(log.contains("panicked") && log.contains("fs_read"), "panic text in the log:\n{log}");
}

/// A fault aimed at one command leaves the others alone.
#[test]
fn a_fault_for_another_command_does_not_fire() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_FAULT", "panic@fs_write");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    let mut s = Session::new();
    handshake(&mut link, &mut s);

    let req = s.stamp(request("fs_read"));
    link.send(&req);
    assert_eq!(link.expect("reply").responding_to, Some(req.id));
    ping_ok(&mut link, &mut s);
    assert!(daemon.try_wait().unwrap().is_none());

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Zed's replay buffer is unbounded: a connected client that is slow to ack
/// (here it never acks, as a burst of server output between two heartbeats
/// would look) must not make the daemon throw its session away. 5000 is more
/// than any fixed count the daemon could reasonably pick for "gone too long".
#[test]
fn a_connected_client_slow_to_ack_does_not_overflow_the_daemon() {
    use hut_proto::Envelope;

    const BURST: u32 = 5000;
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);

    // Every Ping carries ack_id 0: none of the daemon's replies is acked.
    let mut burst = Vec::new();
    for id in 1..=BURST {
        let ping = Envelope { id, responding_to: None, ack_id: Some(0), payload: Some(ping()) };
        burst.extend(hut_proto::codec::encode_frame(&ping).unwrap());
    }
    link.send_raw(&burst);
    let mut answered = 0;
    while answered < BURST {
        let reply = link.recv(WAIT).unwrap_or_else(|| {
            panic!("only {answered} of {BURST} Pings answered; daemon: {:?}; log:\n{}", daemon.try_wait(), tail(&p.log_file))
        });
        assert_eq!(reply.responding_to, Some(answered + 1));
        answered += 1;
    }
    assert!(daemon.try_wait().unwrap().is_none(), "the daemon survived; log:\n{}", tail(&p.log_file));

    // And the session is intact: acking everything now works as normal.
    let last = Envelope { id: BURST + 1, responding_to: None, ack_id: Some(BURST), payload: Some(ping()) };
    link.send(&last);
    assert_eq!(link.expect("Ack to the last Ping").responding_to, Some(BURST + 1));

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Zed's `MultiWrite` queues records while no client is connected and hands
/// them to the next one, so the client sees what the daemon logged while it
/// was away: here the startup lines, logged before anyone connected.
#[test]
fn records_logged_before_the_first_connection_reach_the_first_client() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    handshake(&mut link, &mut Session::new());

    assert!(
        link.wait_side_contains("starting", WAIT),
        "the startup record arrives on the stderr socket; got {:?}",
        link.side_text()
    );
    let text = link.side_text();
    let starting = text.find("starting").unwrap();
    let connected = text.find("client connected").expect("the live record follows");
    assert!(starting < connected, "the backlog comes before live records: {text:?}");

    drop(link);
    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// The same across a reconnect: a warning logged while the client was away
/// (a half-made connection the daemon dropped) arrives on the next one.
#[test]
fn records_logged_while_disconnected_reach_the_next_client() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    handshake(&mut link, &mut Session::new());
    drop(link);

    // Only stdin: the daemon gives up on the other two after its pair wait
    // and logs a warning with nobody connected.
    let orphan = socket_with(&p.stdin_socket, &conch_server::opener::new_token());
    let warned = wait_until(Duration::from_secs(10), || {
        std::fs::read_to_string(&p.log_file).is_ok_and(|l| l.contains("stdin but not stdout"))
    });
    assert!(warned, "the half connection is logged; log:\n{}", tail(&p.log_file));
    drop(orphan);

    let again = connect(&p);
    assert!(
        again.wait_side_contains("stdin but not stdout", WAIT),
        "the warning logged while disconnected reaches the next client; got {:?}",
        again.side_text()
    );

    drop(again);
    let _ = daemon.kill();
    let _ = daemon.wait();
}

fn tail(log: &std::path::Path) -> String {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<_> = text.lines().collect();
    lines[lines.len().saturating_sub(20)..].join("\n")
}
