//! #53: one daemon serves many clients (docs/hut-server-next.html, "Mac and
//! iPad on one daemon"). Each client id (the proxy's `--client`, carried in
//! its opener) has its own replay buffer, and "the newest connection wins"
//! holds per client id: a half-open SSH from the same Mac is still evicted,
//! another device is not. Pushed events fan out to every client; a reply
//! goes only to the client that asked.
//!
//! A client that stops reading must not hold up the others, nor grow the
//! daemon without limit: once more than the backlog limit of events waits
//! to be written to it, it is dropped as fallen behind, and resyncs later
//! with the loss reported in its `Ack` (a pane's output then recovers
//! through its seq, `hut_proto::term`'s gap rule).
//!
//! The clients here connect to `conch-server run`'s sockets directly, so a
//! stalled one is simply one whose stdout socket the test never reads.

mod support;

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::Payload;
use hut_proto::replay::ReplayBuffer;
use hut_proto::Envelope;
use conch_server::holders::HoldersDir;
use serde_json::json;

use support::*;

const A: u64 = 0xaa;
const B: u64 = 0xbb;

/// Write `count` pings for client `s` on `stdin` in one go, and return
/// their ids. Nothing reads the replies.
fn ping_burst(stdin: &mut UnixStream, s: &mut Session, count: usize) -> Vec<u32> {
    let mut burst = Vec::new();
    let ids = (0..count)
        .map(|_| {
            let env = s.stamp(ping());
            burst.extend(encode_frame(&env).unwrap());
            env.id
        })
        .collect();
    stdin.write_all(&burst).unwrap();
    ids
}

/// Read frames from `stdout` until `done` says so, EOF, or `timeout`.
fn read_frames(stdout: &mut UnixStream, timeout: Duration, mut done: impl FnMut(&Envelope) -> bool) -> (Vec<Envelope>, bool) {
    // Fails once the daemon has shut the socket down (macOS); its earlier
    // timeout then stands.
    let _ = stdout.set_read_timeout(Some(Duration::from_millis(100)));
    let mut decoder = FrameDecoder::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut got = Vec::new();
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match stdout.read(&mut buf) {
            Ok(0) => return (got, true),
            Ok(n) => decoder.push(&buf[..n]),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
            Err(_) => return (got, true),
        }
        while let Ok(Some(env)) = decoder.next_frame() {
            let stop = done(&env);
            got.push(env);
            if stop {
                return (got, false);
            }
        }
    }
    (got, false)
}

/// Two clients attached; one stops reading with thousands of replies owed
/// to it. The other is answered as promptly as ever, and the stalled one is
/// neither displaced nor shortchanged: once it reads again every reply is
/// there.
#[test]
fn a_stalled_client_does_not_hold_up_another() {
    const BURST: usize = 20_000;
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);

    let [mut a_stdin, mut a_stdout, _a_stderr] = connect_raw_as(&p, A, 1);
    // Set before anything could shut it down (macOS refuses options then).
    a_stdout.set_read_timeout(Some(WAIT)).unwrap();
    let mut a = Session { replay: ReplayBuffer::new(BURST + 16) };
    let pings = ping_burst(&mut a_stdin, &mut a, BURST);
    // A's replies fill its socket, and the daemon's writes to it block.
    std::thread::sleep(Duration::from_millis(500));

    let mut b = connect_as(&p, B, 1);
    let mut bs = Session::new();
    handshake(&mut b, &mut bs);
    for _ in 0..10 {
        let started = Instant::now();
        ping_ok(&mut b, &mut bs);
        assert!(started.elapsed() < Duration::from_secs(1), "B waited {:?} for a ping behind A's stall", started.elapsed());
        std::thread::sleep(Duration::from_millis(100));
    }

    // A reads again: every reply, nothing cut short.
    let last = *pings.last().unwrap();
    let (got, eof) = read_frames(&mut a_stdout, Duration::from_secs(20), |env| env.responding_to == Some(last));
    let answered: std::collections::BTreeSet<u32> = got.iter().filter_map(|e| e.responding_to).collect();
    assert!(!eof, "A was not dropped while it stalled");
    assert_eq!(answered.len(), BURST, "{} of {BURST} pings answered on A's connection", answered.len());
    ping_ok(&mut b, &mut bs);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// A watch one client starts pushes to both; the reply to the request goes
/// only to the client that sent it.
#[test]
fn events_fan_out_to_every_client_and_replies_go_to_their_sender() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let root = std::fs::canonicalize(home.scratch("tree")).unwrap();

    let (mut a, mut as_) = (connect_as(&p, A, 1), Session::new());
    handshake(&mut a, &mut as_);
    let (mut b, mut bs) = (connect_as(&p, B, 1), Session::new());
    handshake(&mut b, &mut bs);

    call(&mut a, &mut as_, "fs_watch", json!({ "path": root })).expect("fs_watch");
    std::thread::sleep(Duration::from_millis(300));
    std::fs::write(root.join("touched"), "x").unwrap();

    let changed = |link: &mut Link| -> (bool, Vec<Envelope>) {
        let deadline = Instant::now() + WAIT;
        let mut others = Vec::new();
        while Instant::now() < deadline {
            let Some(env) = link.recv(Duration::from_millis(50)) else { continue };
            match &env.payload {
                Some(Payload::Event(e)) if e.name == "fs://changed" => return (true, others),
                _ => others.push(env),
            }
        }
        (false, others)
    };
    let (a_saw, _) = changed(&mut a);
    assert!(a_saw, "the client that asked gets the event");
    let (b_saw, b_other) = changed(&mut b);
    assert!(b_saw, "so does the other client");
    let stray: Vec<_> = b_other.iter().filter(|e| e.responding_to.is_some()).collect();
    assert!(stray.is_empty(), "B got replies meant for A: {stray:?}");
    ping_ok(&mut a, &mut as_);
    ping_ok(&mut b, &mut bs);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// The same client reconnects (a half-open SSH from the same Mac): its old
/// connection is closed and it resumes from its own replay buffer, which
/// holds its replies and none of the other client's. The other client is
/// not displaced.
#[test]
fn a_reconnect_replaces_only_its_own_clients_connection_and_replays_its_own_buffer() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);

    let (mut a1, mut a) = (connect_as(&p, A, 1), Session::new());
    handshake(&mut a1, &mut a);
    let (mut b, mut bs) = (connect_as(&p, B, 1), Session::new());
    handshake(&mut b, &mut bs);
    ping_ok(&mut b, &mut bs);

    // Answered on A's first connection, but lost with it.
    let pings: Vec<u32> = (0..3)
        .map(|_| {
            let env = a.stamp(ping());
            a1.send(&env);
            a1.expect("Ack (lost with the old link)");
            env.id
        })
        .collect();
    // B is busy meanwhile; none of it belongs in A's buffer.
    ping_ok(&mut b, &mut bs);

    let mut a2 = connect_as(&p, A, 2);
    let flush = a.flush_request(pings.last().unwrap() + 1);
    a2.send(&flush);
    let ack = a2.expect("Ack to the flush");
    assert_eq!(ack.responding_to, Some(flush.id));
    assert!(matches!(&ack.payload, Some(Payload::Ack(x)) if x.lost_events == 0), "{ack:?}");
    assert!(a.accept(&ack));
    let resends: Vec<u8> = a.replay.flush().iter().flat_map(|e| encode_frame(e).unwrap()).collect();
    a2.send_raw(&resends);
    let mut replies: BTreeMap<u32, usize> = BTreeMap::new();
    for env in a2.drain(Duration::from_millis(500)) {
        assert!(a.accept(&env) || env.id <= a.replay.max_received(), "{env:?}");
        if let Some(to) = env.responding_to {
            *replies.entry(to).or_default() += 1;
        }
    }
    let want: BTreeMap<u32, usize> = pings.iter().map(|p| (*p, 1)).collect();
    assert_eq!(replies, want, "A's replay is its three pings' answers, once each, and nothing of B's");
    ping_ok(&mut a2, &mut a);

    assert!(a1.frames_eof(WAIT), "A's old connection was closed");
    ping_ok(&mut b, &mut bs);
    assert!(!b.frames_eof(Duration::from_millis(200)), "B was not displaced");
    ping_ok(&mut b, &mut bs);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

/// Kills every holder left in `dir` (and its shell's process group) on drop.
struct Holders(HoldersDir);

impl Drop for Holders {
    fn drop(&mut self) {
        for rec in self.0.list().unwrap_or_default() {
            unsafe {
                libc::kill(-(rec.shell_pid as i32), libc::SIGKILL);
                libc::kill(rec.pid as i32, libc::SIGKILL);
            }
        }
    }
}

/// A pane's output fans out to both clients. One has stopped reading: once
/// more than the backlog limit waits for it, it is dropped well before the
/// stall limit (the daemon doesn't hold its output), the other gets every
/// byte, and the dropped one's resync reports what it lost.
#[test]
fn a_client_that_falls_behind_is_dropped_and_told_what_it_lost() {
    const BACKLOG: usize = 256 * 1024;
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_EVENT_BUDGET", (64 * 1024).to_string());
    home.set_env("CONCH_SERVER_BACKLOG_BYTES", BACKLOG.to_string());
    let _holders = Holders(HoldersDir::at(home.data_dir().join("holders")));
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);

    // A says one thing and then reads nothing.
    let [mut a_stdin, mut a_stdout, _a_stderr] = connect_raw_as(&p, A, 1);
    a_stdout.set_read_timeout(Some(WAIT)).unwrap();
    let mut a = Session::new();
    ping_burst(&mut a_stdin, &mut a, 1);

    let (mut b, mut bs) = (connect_as(&p, B, 1), Session::new());
    handshake(&mut b, &mut bs);
    let cwd = home.scratch("cwd");
    // 4 MB of output, then a marker, then the shell waits.
    let script = "head -c 4000000 /dev/zero | tr '\\0' x; echo; echo FLOOD-END; sleep 60";
    let spawn = json!({ "pane": "p1", "cwd": cwd, "argv": ["/bin/sh", "-c", script], "cols": 80, "rows": 24 });
    call(&mut b, &mut bs, "term.spawn", spawn).expect("term.spawn");
    let started = Instant::now();
    call(&mut b, &mut bs, "term.attach", json!({ "pane": "p1", "from_seq": 0 })).expect("term.attach");

    // B gets the whole stream, in order.
    let mut next = 0u64;
    let mut tail = String::new();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !tail.contains("FLOOD-END") {
        assert!(Instant::now() < deadline, "B never saw the end of the flood ({next} bytes)");
        let Some(env) = b.recv(Duration::from_millis(100)) else { continue };
        bs.accept(&env);
        let Some(Payload::Event(e)) = &env.payload else { continue };
        if e.name != "term.output" {
            continue;
        }
        let out: hut_proto::term::Output = serde_json::from_slice(&e.payload).unwrap();
        assert_eq!(out.seq, next, "B's output continues where it left off");
        next += out.bytes.len() as u64;
        tail = String::from_utf8_lossy(&out.bytes).into_owned();
    }
    ping_ok(&mut b, &mut bs);

    // A was dropped for falling behind, not for the stall limit.
    let (_, eof) = read_frames(&mut a_stdout, WAIT, |_| false);
    assert!(eof, "A was dropped");
    assert!(started.elapsed() < conch_server::STALL_LIMIT, "dropped after {:?}, as a stall", started.elapsed());
    assert!(log_contains(&p.log_file, "fell behind"), "{}", std::fs::read_to_string(&p.log_file).unwrap_or_default());

    // A resyncs: the Ack reports the events it lost, and B is still served.
    let mut a2 = connect_as(&p, A, 2);
    let flush = a.flush_request(100);
    a2.send(&flush);
    let ack = a2.expect("Ack to A's flush");
    assert_eq!(ack.responding_to, Some(flush.id));
    match &ack.payload {
        Some(Payload::Ack(x)) => assert!(x.lost_events > 0, "the loss is reported: {x:?}"),
        other => panic!("expected Ack, got {other:?}"),
    }
    ping_ok(&mut b, &mut bs);

    let _ = daemon.kill();
    let _ = daemon.wait();
}

fn log_contains(path: &Path, needle: &str) -> bool {
    wait_until(WAIT, || std::fs::read_to_string(path).is_ok_and(|t| t.contains(needle)))
}
