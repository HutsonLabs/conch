//! The `term` capability (#47): the daemon reaches each pane's holder
//! (`conch-server hold`) and multiplexes it over the one hut-proto session
//! (`hut_proto::term` has the shapes). Every test's name starts with
//! `term_`, so `cargo test -p conch-server --test term` runs them all.
//!
//! These run a real daemon through a real proxy, and the holders it spawns
//! are real too: `term.spawn` starts them from the daemon's own binary into
//! the test home's holders dir. A `Holders` guard kills whatever is left
//! there (holder and shell process group) on drop, and `Home` kills the
//! daemons, so a failing test leaves no process behind.

mod support;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine as _;
use hut_proto::term::Output;
use conch_server::holders::HoldersDir;
use serde_json::{json, Value};

use support::*;

/// Kills every holder left in `dir` (and its shell's process group) on drop.
struct Holders(HoldersDir);

impl Holders {
    fn of(home: &Home) -> Holders {
        Holders(HoldersDir::at(home.data_dir().join("holders")))
    }

    fn pid(&self, pane: &str) -> Option<u32> {
        self.0.lookup(pane).ok().flatten().map(|r| r.pid)
    }
}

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

/// `term.spawn` args for a pane running `/bin/sh -c script` in `cwd`.
fn spawn_args(pane: &str, cwd: &Path, script: &str) -> Value {
    json!({ "pane": pane, "cwd": cwd, "argv": ["/bin/sh", "-c", script], "cols": 80, "rows": 24 })
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn output_of(e: &Pushed) -> Output {
    serde_json::from_value(e.payload.clone()).expect("a term.output payload")
}

/// A pane's output as it arrives: every `term.output` checked to start
/// where the last one ended (from `next`), its bytes appended.
struct Stream {
    pane: String,
    next: u64,
    bytes: Vec<u8>,
}

impl Stream {
    fn new(pane: &str, from: u64) -> Stream {
        Stream { pane: pane.into(), next: from, bytes: Vec::new() }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    /// Take what output has arrived, after a `settle`.
    fn take_kept(&mut self, c: &mut Client) {
        let pane = self.pane.clone();
        for e in c.take_events(|e| e.name == "term.output" && e.payload["pane"] == pane.as_str()) {
            let out = output_of(&e);
            assert_eq!(out.seq, self.next, "output continues where it left off (no loss, no duplicate)");
            self.next += out.bytes.len() as u64;
            self.bytes.extend_from_slice(&out.bytes);
        }
    }

    /// Take `term.output` events until the bytes contain `needle`.
    fn until(&mut self, c: &mut Client, needle: &str) {
        let deadline = Instant::now() + WAIT;
        while !self.text().contains(needle) {
            let left = deadline.saturating_duration_since(Instant::now());
            let pane = self.pane.clone();
            let Some(e) = c.wait_event(left, |e| e.name == "term.output" && e.payload["pane"] == pane.as_str()) else {
                panic!("no {needle:?} from {} within {WAIT:?}; got {:?}", self.pane, self.text());
            };
            let out = output_of(&e);
            assert_eq!(out.seq, self.next, "output continues where it left off (no loss, no duplicate)");
            self.next += out.bytes.len() as u64;
            self.bytes.extend_from_slice(&out.bytes);
        }
    }
}

/// Wait for `path` to exist.
fn wait_file(path: &Path) {
    assert!(wait_until(WAIT, || path.exists()), "{} never appeared", path.display());
}

#[test]
fn term_is_advertised_and_served() {
    let home = Home::new();
    let mut s = Session::new();
    let mut proxy = Proxy::spawn(&home, "ws", false);
    let hello = handshake(&mut proxy.link, &mut s);
    assert!(hello.caps.contains(&"term".to_string()), "Hello advertises term: {:?}", hello.caps);
    for row in hut_proto::caps::term_requests() {
        conch_server::handlers::check(row.name).unwrap_or_else(|e| panic!("{} is served: {e:?}", row.name));
    }
    // The app's own terminal commands are still nobody's here.
    for cmd in ["pty_spawn", "pty_write"] {
        let e = conch_server::handlers::check(cmd).expect_err(cmd);
        assert!(e.detail.contains("unknown command"), "{cmd}: {}", e.detail);
    }
}

#[test]
fn term_spawn_attach_write_resize_snapshot_and_kill_a_real_holder() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect(&home, "ws");

    let script = "echo ready; while read l; do echo \"got:$l\"; done";
    assert_eq!(c.ok("term.spawn", spawn_args("p1", &work, script)), json!({}));
    let held = holders.pid("p1").expect("term.spawn left a live holder in the holders dir");
    // A second spawn of the same pane finds it held, which is as good.
    assert_eq!(c.ok("term.spawn", spawn_args("p1", &work, script)), json!({}));
    assert_eq!(holders.pid("p1"), Some(held), "the pane keeps its holder");

    assert_eq!(c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 })), json!({}));
    let mut out = Stream::new("p1", 0);
    out.until(&mut c, "ready");

    assert_eq!(c.ok("term.write", json!({ "pane": "p1", "bytes": b64(b"hi\n") })), json!({}));
    out.until(&mut c, "got:hi");

    assert_eq!(c.ok("term.resize", json!({ "pane": "p1", "cols": 100, "rows": 30 })), json!({}));
    c.settle(Duration::from_millis(200));
    out.take_kept(&mut c);
    let snap: hut_proto::term::Snapshot =
        serde_json::from_value(c.ok("term.snapshot", json!({ "pane": "p1" }))).expect("a Snapshot");
    assert_eq!((snap.cols, snap.rows), (100, 30));
    assert_eq!(snap.seq, out.next, "live output continues at the snapshot's seq");
    let mut screen = vt100::Parser::new(snap.rows.try_into().unwrap(), snap.cols.try_into().unwrap(), 0);
    screen.process(&snap.screen_vt);
    assert!(screen.screen().contents().contains("got:hi"), "{:?}", screen.screen().contents());
    assert!(String::from_utf8_lossy(&snap.tail).contains("got:hi"), "no max_tail: the whole tail");

    // `max_tail` caps the tail at its last bytes (0: none); the screen and
    // seq are the same.
    let snapshot = |c: &mut Client, max_tail: u64| -> hut_proto::term::Snapshot {
        serde_json::from_value(c.ok("term.snapshot", json!({ "pane": "p1", "max_tail": max_tail }))).expect("a Snapshot")
    };
    let bare = snapshot(&mut c, 0);
    assert!(bare.tail.is_empty(), "max_tail 0 sends no tail: {:?}", bare.tail);
    assert_eq!((bare.screen_vt.as_slice(), bare.seq), (snap.screen_vt.as_slice(), snap.seq));
    let short = snapshot(&mut c, 4);
    assert_eq!(short.tail, snap.tail[snap.tail.len() - 4..], "the last 4 bytes");
    assert_eq!(snapshot(&mut c, 1 << 30).tail, snap.tail, "a cap above the tail keeps it whole");

    assert_eq!(c.ok("term.kill", json!({ "pane": "p1" })), json!({}));
    let exited = c.wait_event(WAIT, |e| e.name == "term.exited").expect("term.exited after term.kill");
    assert_eq!(exited.payload, json!({ "pane": "p1", "status": 128 + libc::SIGHUP }));
    assert!(wait_until(Duration::from_secs(10), || holders.pid("p1").is_none()), "the holder goes once its shell has");

    // A pane with no holder says so.
    let e = c.err("term.snapshot", json!({ "pane": "p1" }));
    assert!(e.message.contains("gone:"), "{e:?}");
    let e = c.err("term.attach", json!({ "pane": "nope", "from_seq": 0 }));
    assert!(e.message.contains("gone:"), "{e:?}");
}

#[test]
fn term_kill_escalates_to_sigkill_for_a_shell_that_ignores_sighup() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect(&home, "ws");
    let script = "trap '' HUP; echo ready; while :; do sleep 0.05; done";
    c.ok("term.spawn", spawn_args("p1", &work, script));
    c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    Stream::new("p1", 0).until(&mut c, "ready");

    let killed = Instant::now();
    c.ok("term.kill", json!({ "pane": "p1" }));
    let exited = c.wait_event(Duration::from_secs(10), |e| e.name == "term.exited").expect("term.exited");
    assert!(killed.elapsed() >= Duration::from_secs(2), "SIGHUP was ignored, so only the SIGKILL ended it");
    assert_eq!(exited.payload["status"], json!(128 + libc::SIGKILL));
    assert!(wait_until(Duration::from_secs(10), || holders.pid("p1").is_none()));
}

/// The acceptance case: kill -9 the daemon mid-stream. The holder lives
/// on (it is no child of the daemon's session), and the shell keeps
/// printing into it while no daemon exists; a new daemon finds the holder
/// in the holders dir and resumes the pane from the client's last seq, and
/// the bytes across both daemons are exactly the shell's output.
#[test]
fn term_daemon_killed_mid_stream_leaves_holders_and_a_new_daemon_resumes_exactly() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let go: PathBuf = work.join("go");
    let printed = work.join("printed");
    let script = "i=0; while [ $i -lt 100 ]; do echo n$i; i=$((i+1)); done; \
                  while [ ! -e go ]; do sleep 0.02; done; \
                  while [ $i -lt 300 ]; do echo n$i; i=$((i+1)); done; echo END; : > printed; \
                  while :; do sleep 1; done";
    let expected: String = (0..300).map(|i| format!("n{i}\r\n")).chain(["END\r\n".to_string()]).collect();

    let mut a = Client::connect(&home, "ws");
    a.ok("term.spawn", spawn_args("p1", &work, script));
    let holder = holders.pid("p1").expect("a holder");
    a.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let mut out = Stream::new("p1", 0);
    out.until(&mut a, "n99\r\n");
    a.settle(Duration::from_millis(200));
    out.take_kept(&mut a);

    let daemon = home.daemon_pid("ws");
    signal(daemon, libc::SIGKILL);
    assert!(wait_dead(daemon, WAIT), "the daemon dies");
    drop(a);
    assert!(pid_alive(holder), "killing the daemon leaves the holder running");

    // The shell prints the rest with no daemon to read it.
    std::fs::write(&go, "").unwrap();
    wait_file(&printed);

    let mut b = Client::connect(&home, "ws");
    assert_ne!(home.daemon_pid("ws"), daemon, "a new daemon");
    b.ok("term.attach", json!({ "pane": "p1", "from_seq": out.next }));
    out.until(&mut b, "END\r\n");
    b.settle(Duration::from_millis(300));
    assert!(b.take_events(|e| e.name == "term.output").is_empty(), "nothing after END: no duplicate");
    assert_eq!(out.text(), expected);
    assert_eq!(holders.pid("p1"), Some(holder), "the same holder throughout");
}

/// Terminal output is an event like any other: while no client is
/// attached, past the event budget the oldest goes and the resync's `Ack`
/// counts it. The client sees the hole as a jump in `seq`, and since the
/// holder still has those bytes, attaching from the hole gets them back.
#[test]
fn term_output_past_the_event_budget_while_detached_is_trimmed_and_the_holder_still_has_it() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_EVENT_BUDGET", (64 * 1024).to_string());
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let printed = work.join("printed");
    // ~400 KB once `go` appears: far past the 64 KiB budget.
    let script = "echo waiting; while [ ! -e go ]; do sleep 0.02; done; \
                  i=0; while [ $i -lt 4000 ]; do echo \"line $i ..........................................................................................\"; i=$((i+1)); done; \
                  echo END; : > printed; while :; do sleep 1; done";

    let mut c = Client::connect(&home, "ws");
    c.ok("term.spawn", spawn_args("p1", &work, script));
    c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let mut out = Stream::new("p1", 0);
    out.until(&mut c, "waiting\r\n");
    c.settle(Duration::from_millis(200));
    out.take_kept(&mut c);

    c.kill_proxy();
    std::fs::write(work.join("go"), "").unwrap();
    wait_file(&printed);
    // The daemon takes what was pushed into the buffer every 100 ms.
    std::thread::sleep(Duration::from_millis(500));
    let ack = c.reconnect(&home, "ws");
    assert!(ack.lost_events > 0, "the budget dropped terminal output");
    c.settle(Duration::from_millis(300));

    let outputs: Vec<Output> = c.take_events(|e| e.name == "term.output").iter().map(output_of).collect();
    let first = outputs.first().expect("the newest output is kept");
    assert!(first.seq > out.next, "a jump in seq is the gap the budget left ({} > {})", first.seq, out.next);
    let mut kept = Stream::new("p1", first.seq);
    for o in &outputs {
        assert_eq!(o.seq, kept.next, "what is kept is contiguous: only the oldest went");
        kept.next += o.bytes.len() as u64;
        kept.bytes.extend_from_slice(&o.bytes);
    }
    assert!(kept.text().ends_with("END\r\n"), "the newest output survives the trim");
    let (hole_from, hole_to) = (out.next, first.seq);

    // The holder still has the hole's bytes.
    c.ok("term.attach", json!({ "pane": "p1", "from_seq": hole_from }));
    let mut again = Stream::new("p1", hole_from);
    again.until(&mut c, "END\r\n");
    assert!(again.next > hole_to);
    assert!(again.text().starts_with("line 0 "), "{:?}", &again.text()[..40]);
    drop(holders);
}

/// A flood while attached arrives whole and in order. (A holder hangs up a
/// reader that falls behind, and the daemon then reattaches where it
/// stopped; whether a flood here gets that far depends on the machine, so
/// term.rs's unit tests force the hangup with a fake holder.)
#[test]
fn term_a_flood_while_attached_arrives_whole() {
    let home = Home::new();
    let _holders = Holders::of(&home);
    let work = home.scratch("work");
    let script = "read go; i=0; while [ $i -lt 10000 ]; do echo \"flood $i ..................................................................................\"; i=$((i+1)); done; \
                  echo END; while :; do sleep 1; done";
    // Compared without carriage returns: the tty's output processing adds
    // the odd one of its own on a long line, and seq continuity, checked
    // per event, is the point here.
    let expected: String = (0..10000)
        .map(|i| format!("flood {i} ..................................................................................\n"))
        .chain(["END\n".to_string()])
        .collect();
    let mut c = Client::connect(&home, "ws");
    c.ok("term.spawn", spawn_args("p1", &work, script));
    c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    c.ok("term.write", json!({ "pane": "p1", "bytes": b64(b"go\n") }));
    let mut out = Stream::new("p1", 0);
    out.until(&mut c, "END\r\n");
    // The PTY echoes the typed line first.
    let text = out.text().replace('\r', "");
    let got = text.strip_prefix("go\n").unwrap_or(&text);
    let at = got.bytes().zip(expected.bytes()).position(|(a, b)| a != b).unwrap_or(got.len().min(expected.len()));
    assert!(
        got == expected,
        "differs at byte {at} of {} (expected {}): {:?} vs {:?}",
        got.len(),
        expected.len(),
        &got[at.saturating_sub(40)..(at + 40).min(got.len())],
        &expected[at.saturating_sub(40)..(at + 40).min(expected.len())]
    );
}

fn resized_of(e: &Pushed) -> (u16, u16) {
    let r: hut_proto::term::Resized = serde_json::from_value(e.payload.clone()).expect("a term.resized payload");
    (r.cols, r.rows)
}

/// Every client is told the pane's size (#55): its own `term.resize` at
/// once, and one another client made straight at the holder (the app's
/// local attachment) from the holder's `Info`, asked after the output that
/// follows a resize. The other client is a second connection to the real
/// holder, which serves many at once; the fake holder hangs up all but the
/// newest, so it can't stand in for this.
#[test]
fn term_every_client_hears_the_panes_new_size() {
    use hut_proto::hold::{read_frame, write_frame, Reply, Request, HOLD_PROTO};

    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect(&home, "ws");
    let resized = |e: &Pushed| e.name == "term.resized" && e.payload["pane"] == "p1";

    let script = "echo ready; while read l; do echo \"got:$l\"; done";
    assert_eq!(c.ok("term.spawn", spawn_args("p1", &work, script)), json!({}));
    assert_eq!(c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 })), json!({}));
    let mut out = Stream::new("p1", 0);
    out.until(&mut c, "ready");
    // The first output asks the holder its size, which is news.
    let first = c.wait_event(WAIT, resized).expect("term.resized for the pane's first size");
    assert_eq!(resized_of(&first), (80, 24));

    assert_eq!(c.ok("term.resize", json!({ "pane": "p1", "cols": 100, "rows": 30 })), json!({}));
    let own = c.wait_event(WAIT, resized).expect("term.resized for our own resize");
    assert_eq!(resized_of(&own), (100, 30));

    // Another client, straight at the holder: it resizes, then types, and
    // the shell's output after the resize gets the daemon to ask.
    let rec = holders.0.lookup("p1").unwrap().expect("p1's holder");
    let mut other = std::os::unix::net::UnixStream::connect(&rec.socket).unwrap();
    write_frame(&mut other, &Request::Hello { proto: HOLD_PROTO }).unwrap();
    assert!(matches!(read_frame::<Reply>(&mut other).unwrap(), Some(Reply::Hello { .. })));
    write_frame(&mut other, &Request::Resize { cols: 120, rows: 40 }).unwrap();
    write_frame(&mut other, &Request::Write { bytes: b"after\n".to_vec() }).unwrap();
    out.until(&mut c, "got:after");
    let theirs = c.wait_event(WAIT, resized).expect("term.resized for the other client's size");
    assert_eq!(resized_of(&theirs), (120, 40));
    c.settle(Duration::from_millis(200));
    assert!(c.take_events(resized).is_empty(), "no other size was reported");
    drop(other);
}

/// OSC 7501 (#61): a pane that prints `state=blocked` has every client told
/// (`term.status`, from the holder's record), and a client attaching later
/// hears it at once; `done` outlives the prompt after it.
#[test]
fn term_a_panes_program_status_reaches_every_client() {
    use hut_proto::program_status::State;
    use hut_proto::term::Status;

    let home = Home::new();
    let _holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect_as(&home, "ws", "aa", 1);
    let status = |e: &Pushed| e.name == "term.status" && e.payload["pane"] == "p1";
    let states = |e: &Pushed| -> Vec<State> {
        let s: Status = serde_json::from_value(e.payload.clone()).expect("a term.status payload");
        s.records.iter().map(|r| r.state).collect()
    };

    let script = "echo ready; read l; printf '\\033]7501;state=blocked:kind=question\\007asked\\n'; \
                  read l; printf '\\033]7501;state=done\\007\\033]133;A\\007$ '; exec sleep 30";
    assert_eq!(c.ok("term.spawn", spawn_args("p1", &work, script)), json!({}));
    assert_eq!(c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 })), json!({}));
    let mut out = Stream::new("p1", 0);
    out.until(&mut c, "ready");
    assert_eq!(c.ok("term.write", json!({ "pane": "p1", "bytes": b64(b"\n") })), json!({}));
    out.until(&mut c, "asked");
    let blocked = c.wait_event(WAIT, status).expect("term.status for blocked");
    assert_eq!(states(&blocked), [State::Blocked]);

    // A second client arrives, from where the stream is (a replay would
    // come to both): it hears the status without new output.
    let mut late = Client::connect_as(&home, "ws", "bb", 1);
    assert_eq!(late.ok("term.attach", json!({ "pane": "p1", "from_seq": out.next })), json!({}));
    let heard = late.wait_event(WAIT, status).expect("term.status on attach");
    assert_eq!(states(&heard), [State::Blocked]);

    assert_eq!(c.ok("term.write", json!({ "pane": "p1", "bytes": b64(b"\n") })), json!({}));
    out.until(&mut c, "$ ");
    let done = c.wait_event(WAIT, |e| status(e) && states(e) != [State::Blocked]).expect("term.status for done");
    assert_eq!(states(&done), [State::Done], "done survives the prompt");
}

/// `term.spawn{shell_integration}` (#13): the login shell (`$SHELL`, no
/// argv) starts with the OSC 133 marks a local one gets, its scripts under
/// the host's HOME; a spawn that doesn't ask gets the plain shell.
#[test]
fn term_spawn_with_shell_integration_marks_the_login_shells_prompts() {
    let Some(bash) = ["/bin/bash", "/usr/bin/bash"].into_iter().find(|p| Path::new(p).is_file()) else { return };
    let mut home = Home::new();
    home.set_env("SHELL", bash);
    home.set_env("BASH_SILENCE_DEPRECATION_WARNING", "1");
    std::fs::write(home.path().join(".bash_profile"), "PS1='bash$ '\necho rc-ran-$((40+2))\n").unwrap();
    let _holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect(&home, "ws");

    let args = |pane: &str, on: bool| json!({ "pane": pane, "cwd": work, "shell_integration": on });
    c.ok("term.spawn", args("p1", true));
    c.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let mut on = Stream::new("p1", 0);
    on.until(&mut c, "\x1b]133;B\x07");
    assert!(on.text().contains("rc-ran-42"), "{:?}", on.text());
    c.ok("term.write", json!({ "pane": "p1", "bytes": b64(b"false\n") }));
    on.until(&mut c, "\x1b]133;D;1\x07");
    assert!(hut_core::shell_integration::dir(home.path()).join("bash/term-hut.bash").is_file());

    c.ok("term.spawn", args("p2", false));
    c.ok("term.attach", json!({ "pane": "p2", "from_seq": 0 }));
    let mut off = Stream::new("p2", 0);
    off.until(&mut c, "rc-ran-42");
    c.ok("term.write", json!({ "pane": "p2", "bytes": b64(b"echo done-$((1+1))\n") }));
    off.until(&mut c, "done-2");
    assert!(!off.text().contains("\x1b]133;"), "{:?}", off.text());
}

/// What an app with no SSH to the host lists its panes by (This Mac): the
/// app's live panes with their projects, kept where the SSH path keeps them.
#[test]
fn term_list_names_the_apps_panes_and_their_projects() {
    let home = Home::new();
    let _holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut c = Client::connect(&home, "ws");
    assert_eq!(c.ok("term.list", json!({})), json!({ "panes": [] }));

    let mut args = spawn_args("hut_a", &work, "while read l; do :; done");
    args["project"] = json!("conch");
    c.ok("term.spawn", args);
    // Not the app's (its name can't be a project file's): never listed.
    c.ok("term.spawn", spawn_args("p1", &work, "while read l; do :; done"));
    let list: hut_proto::term::List = serde_json::from_value(c.ok("term.list", json!({}))).unwrap();
    let panes: Vec<_> = list.panes.iter().map(|p| (p.holder.pane.as_str(), p.project.as_deref())).collect();
    assert_eq!(panes, [("hut_a", Some("conch"))]);

    for (pane, project) in [("hut_b", "../x"), ("../hut_b", "conch"), ("p2", "conch")] {
        let mut args = spawn_args(pane, &work, "true");
        args["project"] = json!(project);
        c.err("term.spawn", args);
    }
    c.ok("term.kill", json!({ "pane": "hut_a" }));
    assert!(wait_until(Duration::from_secs(10), || c.ok("term.list", json!({})) == json!({ "panes": [] })));
}
