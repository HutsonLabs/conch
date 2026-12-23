//! `conch-server hold`: the shell holder (docs/hut-server-next.html, "Inside a
//! holder"), driven over holder protocol v1 (`hut_proto::hold`) as a client
//! would drive it. Every test's name starts with `hold_`, so
//! `cargo test -p conch-server hold` runs them all.
//!
//! Each test spawns real holders from the built binary into a holders dir of
//! its own under /tmp (short, so socket paths fit). A `Held` kills its
//! holder and the shell's process group on drop, so a failing test never
//! leaves a holder running on the machine.

use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use hut_proto::hold::{read_frame, write_frame, Info, Reply, Request, HOLD_PROTO};
use conch_server::holders::{spawn_with, HolderRecord, HoldersDir, SpawnOpts};

const BIN: &str = env!("CARGO_BIN_EXE_conch-server");

/// Generous bound for anything that should take milliseconds.
const WAIT: Duration = Duration::from_secs(5);

struct Scratch {
    _tmp: tempfile::TempDir,
    dir: HoldersDir,
    cwd: PathBuf,
}

fn scratch() -> Scratch {
    let tmp = tempfile::Builder::new().prefix("hh").tempdir_in("/tmp").unwrap();
    let dir = HoldersDir::at(tmp.path().join("holders"));
    let cwd = tmp.path().join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    Scratch { _tmp: tmp, dir, cwd }
}

/// A live holder; dropping it kills the holder and its shell, unless it is
/// already gone (so a reused pid is never hit).
struct Held {
    rec: HolderRecord,
    dir: HoldersDir,
}

impl Drop for Held {
    fn drop(&mut self) {
        if self.dir.lookup(&self.rec.pane).ok().flatten().is_some_and(|r| r.pid == self.rec.pid) {
            unsafe {
                libc::kill(-(self.rec.shell_pid as i32), libc::SIGKILL);
                libc::kill(self.rec.pid as i32, libc::SIGKILL);
            }
        }
    }
}

fn opts(s: &Scratch, pane: &str, script: &str) -> SpawnOpts {
    SpawnOpts {
        pane: pane.into(),
        cwd: s.cwd.clone(),
        env: vec![],
        argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
        cols: 80,
        rows: 24,
        buffer: None,
        linger: Some(Duration::from_secs(1)),
        shell_integration: false,
    }
}

fn hold(s: &Scratch, o: SpawnOpts) -> Held {
    Held { rec: spawn_with(BIN.as_ref(), &s.dir, &o).expect("holder starts"), dir: s.dir.clone() }
}

fn alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// A client connection: replies arrive on a reader thread, so a wedged
/// holder fails the test instead of hanging it.
struct Client {
    stream: UnixStream,
    rx: Receiver<Reply>,
}

impl Client {
    fn connect(rec: &HolderRecord) -> Client {
        let mut stream = UnixStream::connect(&rec.socket).expect("connect");
        let mut reader = stream.try_clone().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            while let Ok(Some(r)) = read_frame::<Reply>(&mut reader) {
                if tx.send(r).is_err() {
                    break;
                }
            }
        });
        write_frame(&mut stream, &Request::Hello { proto: HOLD_PROTO }).unwrap();
        let mut c = Client { stream, rx };
        assert_eq!(c.next(), Some(Reply::Hello { proto: 1 }));
        c
    }

    fn send(&mut self, req: Request) {
        write_frame(&mut self.stream, &req).unwrap();
    }

    fn next(&mut self) -> Option<Reply> {
        self.rx.recv_timeout(WAIT).ok()
    }

    /// Outputs (checked contiguous from wherever they start) until the
    /// collected bytes contain `needle`; returns every Output's `(seq, len)`
    /// and the bytes.
    fn output_until(&mut self, needle: &str) -> (Vec<(u64, usize)>, String) {
        let deadline = Instant::now() + WAIT;
        let mut frames = Vec::new();
        let mut text = Vec::new();
        while !String::from_utf8_lossy(&text).contains(needle) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(Reply::Output { seq, bytes }) => {
                    frames.push((seq, bytes.len()));
                    text.extend(bytes);
                }
                Ok(other) => panic!("unexpected {other:?} waiting for {needle:?}"),
                Err(_) => panic!("no {needle:?} within {WAIT:?}; got {:?}", String::from_utf8_lossy(&text)),
            }
        }
        (frames, String::from_utf8_lossy(&text).into_owned())
    }

    fn info(&mut self) -> Info {
        self.send(Request::Info);
        loop {
            match self.next() {
                Some(Reply::Info(i)) => return i,
                Some(Reply::Output { .. }) => {}
                other => panic!("expected Info, got {other:?}"),
            }
        }
    }

    fn snapshot(&mut self) -> (u16, u16, Vec<u8>, Vec<u8>, u64) {
        self.send(Request::Snapshot);
        loop {
            match self.next() {
                Some(Reply::Snapshot { cols, rows, screen_vt, tail, seq }) => {
                    return (cols, rows, screen_vt, tail, seq)
                }
                Some(Reply::Output { .. }) => {}
                other => panic!("expected Snapshot, got {other:?}"),
            }
        }
    }
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn hold_output_gets_monotonically_increasing_seq() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "printf a; sleep 0.1; printf bb; sleep 0.1; printf ccc; exec sleep 30"));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    let (frames, text) = c.output_until("abbccc");
    assert_eq!(text, "abbccc");
    let mut next = 0;
    for (seq, len) in frames {
        assert_eq!(seq, next, "each Output starts where the last one ended");
        next = seq + len as u64;
    }
}

#[test]
fn hold_attach_from_seq_replays_exactly() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "printf 0123456789; read x; printf LIVE; exec sleep 30"));
    let mut first = Client::connect(&h.rec);
    first.send(Request::Attach { from_seq: 0 });
    first.output_until("9");

    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 4 });
    assert_eq!(c.next(), Some(Reply::Output { seq: 4, bytes: b"456789".to_vec() }));
    // Nothing more until the shell prints again, then it is pushed live.
    assert!(c.rx.recv_timeout(Duration::from_millis(200)).is_err());
    c.send(Request::Write { bytes: b"\n".to_vec() });
    let (frames, text) = c.output_until("LIVE");
    assert_eq!(frames[0].0, 10, "live output continues at the end of the replay");
    assert!(text.ends_with("LIVE"));

    // A reattach from the end replays nothing.
    let mut end = Client::connect(&h.rec);
    let total = 10 + text.len() as u64;
    end.send(Request::Attach { from_seq: total });
    assert!(end.rx.recv_timeout(Duration::from_millis(200)).is_err());
}

#[test]
fn hold_seq_that_fell_out_returns_gap_then_live_output() {
    let s = scratch();
    let mut o = opts(&s, "p1", "printf 0123456789abcdefghijklmnopqrstuv; read x; printf LIVE; exec sleep 30");
    o.buffer = Some(16);
    let h = hold(&s, o);
    let mut c = Client::connect(&h.rec);
    // Wait until all 32 bytes are in (a snapshot's seq says how far it got).
    wait_for("32 bytes of output", || {
        let mut probe = Client::connect(&h.rec);
        probe.snapshot().4 >= 32
    });
    c.send(Request::Attach { from_seq: 3 });
    assert_eq!(c.next(), Some(Reply::Gap { from: 3, to: 16 }));
    assert_eq!(c.next(), Some(Reply::Output { seq: 16, bytes: b"ghijklmnopqrstuv".to_vec() }));
    c.send(Request::Write { bytes: b"\n".to_vec() });
    let (frames, text) = c.output_until("LIVE");
    assert_eq!(frames[0].0, 32);
    assert!(text.ends_with("LIVE"));
}

#[test]
fn hold_snapshot_after_alt_screen_app_draws_and_exits() {
    let s = scratch();
    let script = r#"printf 'PRIMARY\r\n'; printf '\033[?1049h\033[HALTSCREEN'; read x; printf '\033[?1049l'; printf 'BACK\r\n'; exec sleep 30"#;
    let h = hold(&s, opts(&s, "p1", script));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    let (_, mut seen) = c.output_until("ALTSCREEN");

    let paint = |vt: &[u8]| {
        let mut p = vt100::Parser::new(24.try_into().unwrap(), 80.try_into().unwrap(), 0);
        p.process(vt);
        (p.screen().alternate_screen(), p.screen().contents())
    };

    let (cols, rows, vt, _, _) = c.snapshot();
    assert_eq!((cols, rows), (80, 24));
    let (alt, text) = paint(&vt);
    assert!(alt, "the snapshot puts a fresh terminal on the alt screen");
    assert!(text.contains("ALTSCREEN") && !text.contains("PRIMARY"), "{text:?}");

    c.send(Request::Write { bytes: b"\n".to_vec() });
    seen += &c.output_until("BACK").1;
    let (_, _, vt, tail, seq) = c.snapshot();
    let (alt, text) = paint(&vt);
    assert!(!alt);
    assert!(text.contains("PRIMARY") && text.contains("BACK") && !text.contains("ALTSCREEN"), "{text:?}");
    assert_eq!(seq, seen.len() as u64, "the snapshot is as of everything printed");
    assert_eq!(tail, seen.as_bytes(), "tail is the raw output that ended at seq");
}

#[test]
fn hold_survives_its_client_disconnecting() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "printf hi; exec sleep 30"));
    {
        let mut c = Client::connect(&h.rec);
        c.send(Request::Attach { from_seq: 0 });
        c.output_until("hi");
        let _ = c.stream.shutdown(std::net::Shutdown::Both);
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(alive(h.rec.pid) && alive(h.rec.shell_pid));
    let mut c = Client::connect(&h.rec);
    let info = c.info();
    assert_eq!((info.pid, info.shell_pid, info.exited), (h.rec.pid, h.rec.shell_pid, None));
    c.send(Request::Attach { from_seq: 0 });
    assert_eq!(c.next(), Some(Reply::Output { seq: 0, bytes: b"hi".to_vec() }));
}

#[test]
fn hold_exits_with_the_shell_and_cleans_up() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "read x; exit 7"));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    c.send(Request::Write { bytes: b"\n".to_vec() });
    let deadline = Instant::now() + WAIT;
    loop {
        match c.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Reply::Exited { status }) => {
                assert_eq!(status, 7);
                break;
            }
            Ok(Reply::Output { .. }) => {}
            other => panic!("expected Exited, got {other:?}"),
        }
    }
    // Exactly one Exited, then the holder hangs up.
    assert!(matches!(c.rx.recv_timeout(WAIT), Err(std::sync::mpsc::RecvTimeoutError::Disconnected)));
    wait_for("the holder to exit", || !alive(h.rec.pid));
    assert!(!h.rec.socket.exists(), "socket removed");
    assert!(!s.dir.lock_file("p1").exists(), "lock removed");
    assert!(s.dir.lookup("p1").unwrap().is_none());
}

#[test]
fn hold_exit_status_is_128_plus_the_signal() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "printf up; exec sleep 30"));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    c.output_until("up");
    c.send(Request::Signal { sig: libc::SIGKILL });
    let deadline = Instant::now() + WAIT;
    loop {
        match c.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Reply::Exited { status }) => {
                assert_eq!(status, 128 + libc::SIGKILL);
                break;
            }
            Ok(Reply::Output { .. }) => {}
            other => panic!("expected Exited, got {other:?}"),
        }
    }
    // A reader arriving during the linger still learns how it ended.
    let mut late = Client::connect(&h.rec);
    assert_eq!(late.info().exited, Some(128 + libc::SIGKILL));
    wait_for("the holder to exit", || !alive(h.rec.pid));
}

#[test]
fn hold_two_holders_never_share_a_socket() {
    let s = scratch();
    let a = hold(&s, opts(&s, "p1", "exec sleep 30"));
    let err = spawn_with(BIN.as_ref(), &s.dir, &opts(&s, "p1", "exec sleep 30")).expect_err("second p1 refused");
    assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists, "{err}");
    let mut c = Client::connect(&a.rec);
    assert_eq!(c.info().pid, a.rec.pid, "p1's socket still belongs to the first holder");

    let b = hold(&s, opts(&s, "p2", "exec sleep 30"));
    assert_ne!(a.rec.socket, b.rec.socket);
    assert_eq!(Client::connect(&b.rec).info().pid, b.rec.pid);
}

#[test]
fn hold_reaps_a_stale_socket_and_lock_on_start() {
    let s = scratch();
    s.dir.prepare().unwrap();
    // A dead holder's leftovers: a socket nobody listens on, an unlocked lock.
    drop(UnixListener::bind(s.dir.socket("p1")).unwrap());
    std::fs::write(s.dir.lock_file("p1"), "999999\n").unwrap();
    drop(UnixListener::bind(s.dir.socket("ghost")).unwrap());
    std::fs::write(s.dir.lock_file("ghost"), "999998\n").unwrap();

    let h = hold(&s, opts(&s, "p1", "exec sleep 30"));
    assert_eq!(Client::connect(&h.rec).info().pid, h.rec.pid);
    assert!(!s.dir.socket("ghost").exists() && !s.dir.lock_file("ghost").exists());
    let mode = std::fs::metadata(&h.rec.socket).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
}

#[test]
fn hold_serves_several_connections_and_the_newest_resize_wins() {
    let s = scratch();
    let h = hold(&s, opts(&s, "p1", "read x; printf 'go %s' \"$(stty size)\"; exec sleep 30"));
    let mut a = Client::connect(&h.rec);
    let mut b = Client::connect(&h.rec);
    a.send(Request::Attach { from_seq: 0 });
    b.send(Request::Attach { from_seq: 0 });
    a.send(Request::Resize { cols: 100, rows: 30 });
    assert_eq!(a.info().cols, 100);
    b.send(Request::Resize { cols: 120, rows: 40 });
    let info = b.info();
    assert_eq!((info.cols, info.rows), (120, 40));
    a.send(Request::Write { bytes: b"\n".to_vec() });
    assert!(a.output_until("go 40 120").1.contains("go 40 120"));
    assert!(b.output_until("go 40 120").1.contains("go 40 120"));
    assert_eq!(b.snapshot().0, 120);
}

#[test]
fn hold_runs_the_shell_with_its_pane_env_and_cwd_and_is_listed() {
    let s = scratch();
    let mut o = opts(&s, "p7", "printf '%s|%s|%s' \"$HUT_PANE\" \"$FOO\" \"$(pwd -P)\"; exec sleep 30");
    o.env = vec![("FOO".into(), "bar".into())];
    let h = hold(&s, o);
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    let cwd = s.cwd.canonicalize().unwrap();
    let want = format!("p7|bar|{}", cwd.display());
    assert!(c.output_until(&want).1.contains(&want));

    let listed = s.dir.list().unwrap();
    assert_eq!(listed.len(), 1);
    let r = &listed[0];
    assert_eq!((r.pane.as_str(), r.pid, r.shell_pid), ("p7", h.rec.pid, h.rec.shell_pid));
    assert_eq!(r.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(r.cmd[0], "/bin/sh");
    assert!(r.started > 0);
    let info = c.info();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(PathBuf::from(&info.cwd).canonicalize().unwrap(), cwd);
}

/// OSC 7501 (#61): a pane that prints `state=blocked` has it in its holder's
/// record, readable without connecting, and the bytes still reach the client
/// exactly as printed.
#[test]
fn hold_keeps_a_panes_program_status_in_its_record() {
    use hut_proto::program_status::{Kind, State};
    let s = scratch();
    // "Apply?" in base64.
    let report = "\x1b]7501;state=blocked:kind=permission:app=tf:msg=QXBwbHk/\x1b\\";
    let script = "read go; printf '\\033]7501;state=blocked:kind=permission:app=tf:msg=QXBwbHk/\\033\\\\after'; exec sleep 30";
    let h = hold(&s, opts(&s, "p1", script));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    assert!(s.dir.lookup("p1").unwrap().unwrap().status.is_empty());
    c.send(Request::Write { bytes: b"\n".to_vec() });
    let (_, text) = c.output_until("after");
    assert!(text.contains(report), "the report passes through untouched: {text:?}");

    let rec = s.dir.lookup("p1").unwrap().unwrap();
    assert_eq!(rec.status.len(), 1);
    let st = &rec.status[0];
    assert_eq!((st.state, st.kind, st.app.as_deref(), st.msg.as_deref()), (State::Blocked, Some(Kind::Permission), Some("tf"), Some("Apply?")));
}

/// `done` survives the shell prompt (OSC 133 `A`) that follows the program;
/// `working` doesn't.
#[test]
fn hold_done_survives_the_shell_prompt() {
    use hut_proto::program_status::State;
    let s = scratch();
    let script = "printf '\\033]7501;state=done:app=brew\\007\\033]7501;state=working:id=w\\007\\033]133;A\\007$ '; exec sleep 30";
    let h = hold(&s, opts(&s, "p1", script));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    c.output_until("$ ");
    let states = || -> Vec<(Option<String>, State)> {
        s.dir.lookup("p1").unwrap().unwrap().status.into_iter().map(|r| (r.id, r.state)).collect()
    };
    // The record is written before the output goes out, but the three may
    // come in more than one read.
    wait_for("done alone after the prompt", || states() == [(None, State::Done)]);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(states(), [(None, State::Done)]);
}

/// Feature detection: the holder answers `OSC 7501 ; ?` on the shell's input.
#[test]
fn hold_answers_the_program_status_query() {
    let s = scratch();
    // The reply comes in on stdin; `od` shows it as text once it has 8 bytes.
    let script = "stty raw -echo; printf '\\033]7501;?\\033\\\\'; head -c 8 | od -An -c; exec sleep 30";
    let h = hold(&s, opts(&s, "p1", script));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    c.output_until("033   ]   7   5   0   1   ;   ?");
}

/// A holder started by something that ignores SIGINT (a script's
/// background job, say) still gives its shell default signal handling, as
/// a terminal must: else ^C reaches nothing the shell runs. The ignore is
/// set with `trap '' INT` and survives the `exec` into the holder.
#[test]
fn hold_gives_the_shell_default_signals_whatever_its_starter_ignored() {
    let s = scratch();
    let o = opts(&s, "p1", "printf up; read x; kill -INT $$; exit 7");
    let mut starter = std::process::Command::new("/bin/sh")
        .args(["-c", "trap '' INT; exec \"$0\" \"$@\"", BIN])
        .args(o.args(&s.dir))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut rec = None;
    wait_for("the holder", || {
        rec = s.dir.lookup("p1").ok().flatten().filter(|r| r.socket.exists());
        rec.is_some()
    });
    let h = Held { rec: rec.unwrap(), dir: s.dir.clone() };
    std::thread::spawn(move || starter.wait());
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    c.output_until("up");
    c.send(Request::Write { bytes: b"go\n".to_vec() });
    let deadline = Instant::now() + WAIT;
    loop {
        match c.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Reply::Exited { status }) => {
                assert_eq!(status, 128 + libc::SIGINT, "the shell's SIGINT is not ignored");
                break;
            }
            Ok(Reply::Output { .. }) => {}
            other => panic!("expected Exited, got {other:?}"),
        }
    }
}

/// A program that stops reading its stdin while input is pending, then
/// asks the program status query and prints on: the holder still drains
/// its output (the query's reply queues behind the input, never written
/// from the reader) and still answers the connection's other requests.
/// Before, the reply waited on the input lock a blocked write held and the
/// pane wedged for good.
#[test]
fn hold_input_a_program_isnt_reading_never_wedges_its_output() {
    let s = scratch();
    let script = "stty raw -echo; sleep 1; printf '\\033]7501;?\\033\\\\'; sleep 0.5; echo after-query; exec sleep 30";
    let h = hold(&s, opts(&s, "p1", script));
    let mut c = Client::connect(&h.rec);
    c.send(Request::Attach { from_seq: 0 });
    // Far more than a PTY's input queue holds, sent off this thread so a
    // holder that stopped reading its socket can't hang the test itself.
    let mut w = c.stream.try_clone().unwrap();
    std::thread::spawn(move || {
        for _ in 0..8 {
            if write_frame(&mut w, &Request::Write { bytes: vec![b'x'; 64 * 1024] }).is_err() {
                break;
            }
        }
    });
    c.output_until("after-query");
    // The connection still answers.
    assert_eq!(c.info().cols, 80);
}
