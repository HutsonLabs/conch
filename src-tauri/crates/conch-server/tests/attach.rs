//! `conch-server attach`: the stdio bridge to a holder, and `conch-server
//! holders`. Every test's name starts with `attach_`, so
//! `cargo test -p conch-server --test attach` runs them all.
//!
//! The bridge core (`conch_server::attach::bridge`) is driven against the
//! scripted fake holder (`hut_proto::hold::fake`) with a socket pair as its
//! stdin and a channel as its stdout, so no TTY is involved. The `real_`
//! tests run the built binary against real holders; like tests/hold.rs, a
//! `Held` or `Child` guard kills what it started on drop, so a failing test
//! never leaves a process running.

use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

use hut_proto::attach::{seq_mark, AttachExit};
use hut_proto::hold::fake::{serve, FakeHolder, Served, Step};
use hut_proto::hold::{read_frame, write_frame, Info, Reply, Request};
use conch_server::attach::{bridge, BridgeOpts, Ended};
use conch_server::holders::{spawn_with, HolderRecord, HoldersDir, SpawnOpts};

const BIN: &str = env!("CARGO_BIN_EXE_conch-server");

/// Generous bound for anything that should take milliseconds.
const WAIT: Duration = Duration::from_secs(5);

fn scratch() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("ha").tempdir_in("/tmp").unwrap()
}

fn info() -> Info {
    Info { pid: 1, shell_pid: 2, version: "test".into(), cwd: "/".into(), cols: 80, rows: 24, started: 0, exited: None }
}

/// stdout as a channel of written chunks.
struct ChanWriter(Sender<Vec<u8>>);

impl Write for ChanWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _ = self.0.send(buf.to_vec());
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A bridge running on its own thread: `keys` is its stdin, `out` its
/// stdout, `resize` its resize source, `ended` how it ended.
struct Running {
    keys: UnixStream,
    out: Receiver<Vec<u8>>,
    resize: Sender<(u16, u16)>,
    ended: Receiver<Ended>,
    seen: Vec<u8>,
}

fn run_bridge(socket: &std::path::Path, opts: BridgeOpts) -> Running {
    let holder = UnixStream::connect(socket).expect("connect to the holder");
    let (keys, stdin) = UnixStream::pair().unwrap();
    let (out_tx, out) = channel();
    let (resize, resizes) = channel();
    let (end_tx, ended) = channel();
    std::thread::spawn(move || {
        let mut w = ChanWriter(out_tx);
        let _ = end_tx.send(bridge(holder, stdin, &mut w, resizes, &opts));
    });
    Running { keys, out, resize, ended, seen: Vec::new() }
}

impl Running {
    fn type_keys(&mut self, bytes: &[u8]) {
        self.keys.write_all(bytes).unwrap();
    }

    /// stdout so far once it contains `needle`.
    fn stdout_until(&mut self, needle: &[u8]) -> Vec<u8> {
        let deadline = Instant::now() + WAIT;
        while !self.seen.windows(needle.len()).any(|w| w == needle) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.out.recv_timeout(left) {
                Ok(b) => self.seen.extend(b),
                Err(_) => panic!(
                    "no {:?} on stdout; got {:?}",
                    String::from_utf8_lossy(needle),
                    String::from_utf8_lossy(&self.seen)
                ),
            }
        }
        self.seen.clone()
    }

    fn end(&mut self) -> Ended {
        let e = self.ended.recv_timeout(WAIT).expect("bridge ends");
        self.seen.extend(self.out.try_iter().flatten());
        e
    }
}

fn opts() -> BridgeOpts {
    BridgeOpts { from_seq: None, escape: None, seq_marks: false, size: None }
}

fn sock(tmp: &tempfile::TempDir) -> PathBuf {
    tmp.path().join("p.sock")
}

/// Wait until the fake holder has handled a request matching `pred`.
fn wait_for(served: &Served, pred: impl Fn(&Request) -> bool) {
    let deadline = Instant::now() + WAIT;
    while !served.received().iter().any(&pred) {
        assert!(Instant::now() < deadline, "the holder never got the request");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn is_attach(r: &Request) -> bool {
    matches!(r, Request::Attach { .. })
}

#[test]
fn attach_paints_the_snapshot_then_streams_live_output_and_input() {
    let tmp = scratch();
    let holder = FakeHolder::new(info()).with_output(b"old").with_screen(b"<screen>");
    let served = serve(
        sock(&tmp),
        holder,
        vec![
            Step::await_request(is_attach),
            Step::Output(b"live".to_vec()),
            Step::await_request(|r| *r == Request::Write { bytes: b"hi".to_vec() }),
            Step::Exit(7),
        ],
    )
    .unwrap();
    let mut b = run_bridge(served.path(), opts());
    assert_eq!(b.stdout_until(b"live"), b"<screen>live");
    b.type_keys(b"hi");
    assert_eq!(b.end(), Ended::Exited(7));
    assert_eq!(Ended::Exited(7).exit(), AttachExit::Exited);
    assert_eq!(b.seen, b"<screen>live", "only pane bytes on stdout");
    let got = served.received();
    assert_eq!(
        &got[..3],
        &[Request::Hello { proto: 1 }, Request::Snapshot, Request::Attach { from_seq: 3 }],
        "a fresh attach paints the screen and goes live from its seq"
    );
    served.finish();
}

#[test]
fn attach_from_seq_replays_exactly_without_a_snapshot() {
    let tmp = scratch();
    let holder = FakeHolder::new(info()).with_output(b"abcdef").with_screen(b"<screen>");
    let served =
        serve(sock(&tmp), holder, vec![Step::await_request(is_attach), Step::Output(b"g".to_vec()), Step::Exit(0)])
            .unwrap();
    let mut b = run_bridge(served.path(), BridgeOpts { from_seq: Some(2), seq_marks: true, ..opts() });
    assert_eq!(b.end(), Ended::Exited(0));
    assert_eq!(b.seen, b"cdefg", "contiguous from the asked seq: no mark, no screen");
    assert!(!served.received().contains(&Request::Snapshot));
    served.finish();
}

#[test]
fn attach_from_seq_past_a_gap_repaints_from_a_snapshot() {
    let tmp = scratch();
    // Keeps 4 bytes: seq 0..4 has fallen out, "efgh" is 4..8.
    let holder = FakeHolder::new(info()).with_capacity(4).with_output(b"abcdefgh").with_screen(b"<screen>");
    let served = serve(
        sock(&tmp),
        holder,
        vec![Step::await_request(|r| *r == Request::Snapshot), Step::Output(b"z".to_vec()), Step::Exit(0)],
    )
    .unwrap();
    let mut b = run_bridge(served.path(), BridgeOpts { from_seq: Some(1), seq_marks: true, ..opts() });
    assert_eq!(b.end(), Ended::Exited(0));
    // The terminal showed the pane before the gap: its modes are undone
    // first.
    let mut want = hut_proto::term::REPAINT.to_vec();
    want.extend(b"<screen>");
    want.extend(seq_mark(8));
    want.extend(b"z");
    assert_eq!(b.seen, want, "the replay after the gap is replaced by the screen, marked at its seq");
    served.finish();
}

#[test]
fn attach_sends_its_size_then_every_resize() {
    let tmp = scratch();
    let served = serve(
        sock(&tmp),
        FakeHolder::new(info()),
        vec![Step::await_request(|r| *r == Request::Resize { cols: 120, rows: 40 }), Step::Exit(0)],
    )
    .unwrap();
    let mut b = run_bridge(served.path(), BridgeOpts { size: Some((100, 30)), ..opts() });
    // Resizes only go out once the holder has greeted us; wait for that.
    wait_for(&served, |r| *r == Request::Resize { cols: 100, rows: 30 });
    b.resize.send((120, 40)).unwrap();
    assert_eq!(b.end(), Ended::Exited(0));
    let got = served.received();
    assert_eq!(&got[..2], &[Request::Hello { proto: 1 }, Request::Resize { cols: 100, rows: 30 }]);
    served.finish();
}

#[test]
fn attach_detach_key_only_after_a_newline_and_never_without_one() {
    let tmp = scratch();
    let served = serve(sock(&tmp), FakeHolder::new(info()), vec![]).unwrap();
    let mut b = run_bridge(served.path(), BridgeOpts { escape: Some(b'~'), ..opts() });
    b.type_keys(b"a~.b~~");
    b.type_keys(b"\r~");
    b.type_keys(b".ignored");
    assert_eq!(b.end(), Ended::DetachKey);
    assert_eq!(Ended::DetachKey.exit(), AttachExit::Detached);
    wait_for(&served, |r| matches!(r, Request::Write { bytes } if bytes.ends_with(b"\r")));
    let typed: Vec<u8> = served
        .received()
        .into_iter()
        .filter_map(|r| match r {
            Request::Write { bytes } => Some(bytes),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(typed, b"a~.b~~\r", "mid-line `~.` is typed through; `\\r~.` detaches");
}

#[test]
fn attach_without_an_escape_char_passes_everything() {
    let tmp = scratch();
    let served = serve(
        sock(&tmp),
        FakeHolder::new(info()),
        vec![Step::await_request(|r| *r == Request::Write { bytes: b"\r~.x".to_vec() }), Step::Exit(0)],
    )
    .unwrap();
    let mut b = run_bridge(served.path(), opts());
    // `Exited` only reaches an attached client.
    wait_for(&served, is_attach);
    b.type_keys(b"\r~.x");
    assert_eq!(b.end(), Ended::Exited(0));
    served.finish();
}

#[test]
fn attach_stdin_closing_detaches_and_leaves_the_holder() {
    let tmp = scratch();
    let served = serve(sock(&tmp), FakeHolder::new(info()), vec![Step::await_request(is_attach)]).unwrap();
    let mut b = run_bridge(served.path(), opts());
    wait_for(&served, is_attach);
    b.keys.shutdown(std::net::Shutdown::Write).unwrap();
    assert_eq!(b.end(), Ended::InputClosed);
    assert_eq!(Ended::InputClosed.exit(), AttachExit::Detached);
    served.finish();
}

#[test]
fn attach_holder_hanging_up_without_exited_is_holder_gone() {
    let tmp = scratch();
    let served: Served = serve(sock(&tmp), FakeHolder::new(info()), vec![]).unwrap();
    let mut b = run_bridge(served.path(), opts());
    wait_for(&served, is_attach);
    drop(served);
    let e = b.end();
    assert!(matches!(e, Ended::HolderGone(_)), "{e:?}");
    assert_eq!(e.exit(), AttachExit::HolderGone);
}

#[test]
fn attach_refuses_a_holder_answering_a_version_it_does_not_speak() {
    let tmp = scratch();
    let listener = UnixListener::bind(sock(&tmp)).unwrap();
    std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let _ = read_frame::<Request>(&mut s);
        let _ = write_frame(&mut s, &Reply::Hello { proto: 2 });
        let mut rest = Vec::new();
        let _ = s.read_to_end(&mut rest);
    });
    let mut b = run_bridge(&sock(&tmp), opts());
    let e = b.end();
    assert!(matches!(e, Ended::Mismatch(_)), "{e:?}");
    assert_eq!(e.exit(), AttachExit::ProtocolMismatch);
}

// ---- The real holder, through the built binary. ----

/// A live holder; dropping it kills the holder and its shell.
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

fn hold(dir: &HoldersDir, cwd: &std::path::Path, pane: &str, script: &str) -> Held {
    let o = SpawnOpts {
        pane: pane.into(),
        cwd: cwd.into(),
        env: vec![],
        argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
        cols: 80,
        rows: 24,
        buffer: None,
        linger: Some(Duration::from_secs(1)),
        shell_integration: false,
    };
    Held { rec: spawn_with(BIN.as_ref(), dir, &o).expect("holder starts"), dir: dir.clone() }
}

/// A running `conch-server attach`, killed on drop; its stdout arrives on a
/// thread.
struct Attach {
    child: std::process::Child,
    out: Receiver<Vec<u8>>,
    seen: Vec<u8>,
}

impl Drop for Attach {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn attach(dir: &HoldersDir, args: &[&str]) -> Attach {
    let mut child = Command::new(BIN)
        .arg("attach")
        .arg("--dir")
        .arg(&dir.dir)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (tx, out) = channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    Attach { child, out, seen: Vec::new() }
}

impl Attach {
    fn stdout_until(&mut self, needle: &str) -> String {
        let deadline = Instant::now() + WAIT;
        while !String::from_utf8_lossy(&self.seen).contains(needle) {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.out.recv_timeout(left) {
                Ok(b) => self.seen.extend(b),
                Err(_) => panic!("no {needle:?}; got {:?}", String::from_utf8_lossy(&self.seen)),
            }
        }
        String::from_utf8_lossy(&self.seen).into_owned()
    }

    fn type_keys(&mut self, bytes: &[u8]) {
        self.child.stdin.as_mut().unwrap().write_all(bytes).unwrap();
    }

    fn exit_code(&mut self) -> i32 {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(s) = self.child.try_wait().unwrap() {
                return s.code().expect("exited, not signalled");
            }
            assert!(Instant::now() < deadline, "attach did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

fn holders_dir(tmp: &tempfile::TempDir) -> (HoldersDir, PathBuf) {
    let cwd = tmp.path().join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    (HoldersDir::at(tmp.path().join("holders")), cwd)
}

#[test]
fn attach_real_holder_bytes_both_ways_and_exit_on_shell_exit() {
    let tmp = scratch();
    let (dir, cwd) = holders_dir(&tmp);
    let h = hold(&dir, &cwd, "p1", "printf 'ready\\n'; read line; printf 'got:%s\\n' \"$line\"; exit 3");
    let mut a = attach(&dir, &["p1"]);
    a.stdout_until("ready");
    a.type_keys(b"hello\n");
    a.stdout_until("got:hello");
    assert_eq!(a.exit_code(), AttachExit::Exited.code());
    drop(h);
}

#[test]
fn attach_real_from_seq_replays_the_holders_bytes_verbatim() {
    let tmp = scratch();
    let (dir, cwd) = holders_dir(&tmp);
    let h = hold(&dir, &cwd, "p2", "printf 'abcdef'; exec sleep 30");
    // Wait until the holder has the output, through a first attach.
    let mut first = attach(&dir, &["p2"]);
    first.stdout_until("abcdef");
    drop(first);
    let mut a = attach(&dir, &["p2", "--from-seq", "2"]);
    assert_eq!(a.stdout_until("cdef"), "cdef");
    drop(a);
    drop(h);
}

#[test]
fn attach_real_missing_pane_is_not_found() {
    let tmp = scratch();
    let (dir, _) = holders_dir(&tmp);
    let mut a = attach(&dir, &["nope"]);
    assert_eq!(a.exit_code(), AttachExit::NotFound.code());
    assert!(a.seen.is_empty() && a.out.recv_timeout(WAIT).is_err(), "nothing on stdout");
}

#[test]
fn attach_real_holders_lists_attached_clients() {
    let tmp = scratch();
    let (dir, cwd) = holders_dir(&tmp);
    let h = hold(&dir, &cwd, "p3", "printf 'up'; exec sleep 30");
    let attached = |want: u32| {
        let deadline = Instant::now() + WAIT;
        loop {
            let out = Command::new(BIN).arg("holders").arg("--json").arg("--dir").arg(&dir.dir).output().unwrap();
            assert!(out.status.success());
            let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
            let list = v.as_array().unwrap();
            assert_eq!(list.len(), 1);
            let r = &list[0];
            assert_eq!(r["pane"], "p3");
            assert_eq!(r["pid"], h.rec.pid);
            assert_eq!(r["version"], env!("CARGO_PKG_VERSION"));
            assert_eq!(r["cmd"][0], "/bin/sh");
            for k in ["shell_pid", "cwd", "started"] {
                assert!(!r[k].is_null(), "{k} listed");
            }
            if r["attached"] == want {
                return;
            }
            assert!(Instant::now() < deadline, "attached never {want}: {r}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    attached(0);
    let mut a = attach(&dir, &["p3"]);
    a.stdout_until("up");
    attached(1);
    let mut b = attach(&dir, &["p3"]);
    b.stdout_until("up");
    attached(2);
    drop(a.child.stdin.take());
    assert_eq!(a.exit_code(), AttachExit::Detached.code());
    attached(1);
    drop(b);
    attached(0);

    let table = Command::new(BIN).arg("holders").arg("--dir").arg(&dir.dir).output().unwrap();
    let text = String::from_utf8_lossy(&table.stdout);
    assert!(text.lines().next().unwrap().starts_with("PANE"), "{text}");
    assert!(text.lines().nth(1).unwrap().starts_with("p3 "), "{text}");
    drop(h);
}

#[test]
fn attach_real_holders_lists_last_output_and_the_foreground_program() {
    let tmp = scratch();
    let (dir, cwd) = holders_dir(&tmp);
    let h = hold(&dir, &cwd, "p4", "printf 'up'; exec sleep 30");
    let mut a = attach(&dir, &["p4"]);
    a.stdout_until("up");
    let deadline = Instant::now() + WAIT;
    loop {
        let out = Command::new(BIN).arg("holders").arg("--json").arg("--dir").arg(&dir.dir).output().unwrap();
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        let r = &v.as_array().unwrap()[0];
        // When the shell last printed, to the holder's step: never before
        // the holder started.
        let activity = r["activity"].as_u64().expect("activity listed");
        assert!(activity >= h.rec.started, "{r}");
        // The terminal's foreground process group, as a
        // listing shows it: here the shell exec'd sleep.
        if r["foreground"] == "sleep" {
            break;
        }
        assert!(Instant::now() < deadline, "foreground never sleep: {r}");
        std::thread::sleep(Duration::from_millis(20));
    }
    drop(a);
    drop(h);
}

/// `conch-server holders --screen <pane>`: the pane's screen as plain text
/// (hut_core::screen), read without attaching, resizing or writing — the
/// pane's own client count and size stay as they were.
#[test]
fn holders_screen_prints_the_panes_screen_as_text() {
    let tmp = scratch();
    let (dir, cwd) = holders_dir(&tmp);
    let h = hold(&dir, &cwd, "p5", "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do printf 'row %s\\n' $i; done; printf '\\033[1m? Do you want to proceed?\\033[0m'; exec sleep 30");
    let screen = |args: &[&str]| {
        Command::new(BIN).arg("holders").arg("--dir").arg(&dir.dir).arg("--screen").arg("p5").args(args).output().unwrap()
    };
    let deadline = Instant::now() + WAIT;
    let out = loop {
        let out = screen(&[]);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let text = String::from_utf8(out.stdout).unwrap();
        if text.contains("proceed?") {
            break text;
        }
        assert!(Instant::now() < deadline, "the screen never showed the ask: {text:?}");
        std::thread::sleep(Duration::from_millis(20));
    };
    // 24 rows: rows 8..30 and the ask, no escapes, no history.
    assert_eq!(out.lines().next(), Some("row 8"), "{out}");
    assert_eq!(out.trim_end().lines().last(), Some("? Do you want to proceed?"));
    assert!(!out.contains('\x1b'));
    // With history, the rows above it too, as far as asked.
    let more = String::from_utf8(screen(&["--history", "3"]).stdout).unwrap();
    assert_eq!(more.lines().take(4).collect::<Vec<_>>(), ["row 5", "row 6", "row 7", "row 8"]);
    let rec = dir.lookup("p5").unwrap().unwrap();
    assert_eq!(rec.attached, 0, "reading the screen attaches nothing");
    // A pane with no holder: attach's not-found status, nothing printed.
    let none = Command::new(BIN).arg("holders").arg("--dir").arg(&dir.dir).arg("--screen").arg("nope").output().unwrap();
    assert_eq!(none.status.code(), Some(AttachExit::NotFound.code()));
    assert!(none.stdout.is_empty());
    drop(h);
}
