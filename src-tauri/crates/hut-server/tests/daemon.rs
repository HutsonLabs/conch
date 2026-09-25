//! T2.x: `hut-server run`, the daemon, driven directly over its three sockets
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
        assert_eq!(hut_server::IDLE_TIMEOUT, Duration::from_secs(600));
        assert_eq!(hut_server::IDLE_ENV, "HUT_SERVER_IDLE_MS");

        let mut home = Home::new();
        home.set_env("HUT_SERVER_IDLE_MS", "300");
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
    home.set_env("HUT_SERVER_IDLE_MS", "300");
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

    let mut daemon = home.spawn_run(&p);
    assert!(
        wait_until(WAIT, || read_pid(&p.pid_file) == Some(daemon.id())),
        "the new daemon records its pid; daemon exited: {:?}",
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
    let old = vec![b'x'; hut_server::log::LOG_MAX_BYTES as usize];
    std::fs::write(&p.log_file, &old).unwrap();

    let mut daemon = home.spawn_run(&p);
    let mut link = connect(&p);
    handshake(&mut link, &mut Session::new());

    let rotated = p.dir.join("server.1.log");
    assert_eq!(std::fs::read(&rotated).expect("server.1.log"), old, "the old log moved aside intact");
    assert!(wait_until(WAIT, || std::fs::metadata(&p.log_file).map(|m| m.len() > 0).unwrap_or(false)));
    let active = std::fs::read(&p.log_file).unwrap();
    assert!((active.len() as u64) < hut_server::log::LOG_MAX_BYTES);
    assert!(!active.starts_with(b"xxxx"), "the active log starts fresh");

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// T2.10: a panic before the sockets exist can't be streamed to anyone, but
/// it must be in the log for "Show server log" and the crash-loop breaker.
#[test]
fn a_panic_at_startup_is_written_to_the_log() {
    let mut home = Home::new();
    home.set_env("HUT_SERVER_FAULT", "panic@startup");
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);

    let status = wait_child(&mut daemon, WAIT).expect("the daemon dies");
    assert!(!status.success(), "{status:?}");
    let log = std::fs::read_to_string(&p.log_file).unwrap_or_default();
    assert!(log.contains("panicked") && log.contains("startup"), "panic text in the log:\n{log}");
}

/// T2.10: a panic while serving goes to the log and down the stderr socket
/// (Zed's own hook can't stream it; ours must, so the client can show the
/// panic text), and it takes the daemon down: a panic is a crash, which is
/// what the crash-loop breaker counts.
#[test]
fn a_panic_while_serving_is_logged_streamed_and_fatal() {
    let mut home = Home::new();
    home.set_env("HUT_SERVER_FAULT", "panic@fs_read");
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
    home.set_env("HUT_SERVER_FAULT", "panic@fs_write");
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
