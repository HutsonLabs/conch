//! #56: Mac + iPad on one daemon, under chaos (docs/hut-server-next.html,
//! "Mac and iPad on one daemon"). The local half of the two-client suite:
//! remote_chaos.rs runs the same stories through two real apps over SSH on
//! the docker fixture; these run on any machine, macOS included, with a real
//! daemon, real proxies and real holders.
//!
//! - One client drops and rejoins, again and again, while the other types.
//! - The daemon is killed -9 with both attached, mid-stream: the holder
//!   keeps the shell's output, a fresh daemon comes up (the first client's
//!   fresh connect starts it, the second's joins it), and both resume.
//! - Version skew: two app versions name two daemons (another identifier,
//!   another installed binary), and both reach the same holders, since the
//!   holders dir is the account's, not a version's.
//!
//! Each client reads a pane the way the app does (src/remote/term.rs
//! `take_output`): output it has already painted (a seq below where it
//! is) is dropped, as one client's attach may replay the pane to all, and a
//! hole is a loss. The assertion is the exact byte stream on each client:
//! nothing lost, nothing painted twice, and no hole in either session's
//! message ids.

mod support;

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use hut_proto::term::Output;
use conch_server::holders::HoldersDir;
use serde_json::{json, Value};

use support::*;

const MAC: &str = "aa";
const IPAD: &str = "bb";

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

/// A shell that echoes nothing typed (`stty -echo`) and answers each line
/// `l` with `got:l`, so what a pane shows is exactly known. `burst` prints
/// 200 numbered lines instead, and then touches `burst-done`.
const SHELL: &str = "stty -echo; echo ready; while read l; do \
                     if [ \"$l\" = burst ]; then i=0; while [ $i -lt 200 ]; do echo b$i; i=$((i+1)); done; : > burst-done; \
                     else echo \"got:$l\"; fi; done";

fn spawn_args(pane: &str, cwd: &Path) -> Value {
    json!({ "pane": pane, "cwd": cwd, "argv": ["/bin/sh", "-c", SHELL], "cols": 80, "rows": 24 })
}

fn type_line(c: &mut Client, pane: &str, line: &str) {
    let bytes = base64::engine::general_purpose::STANDARD.encode(format!("{line}\n"));
    c.ok("term.write", json!({ "pane": pane, "bytes": bytes }));
}

/// What one client has painted of a pane, kept as the app keeps it.
struct Painted {
    who: &'static str,
    pane: String,
    /// The seq of the next byte to paint.
    next: u64,
    bytes: Vec<u8>,
    /// Outputs dropped whole as already painted: another client's attach
    /// replayed them (allowed; the app drops them too).
    replayed: usize,
}

impl Painted {
    fn new(who: &'static str, pane: &str) -> Painted {
        Painted { who, pane: pane.into(), next: 0, bytes: Vec::new(), replayed: 0 }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    fn paint(&mut self, out: Output) {
        let end = out.seq + out.bytes.len() as u64;
        if end <= self.next {
            self.replayed += 1;
            return;
        }
        assert!(
            out.seq <= self.next,
            "{}: a hole in {}'s output, {}..{} never arrived (painted so far: {:?})",
            self.who,
            self.pane,
            self.next,
            out.seq,
            self.text()
        );
        self.bytes.extend_from_slice(&out.bytes[(self.next - out.seq) as usize..]);
        self.next = end;
    }

    /// Paint the outputs `c` has kept.
    fn take(&mut self, c: &mut Client) {
        let pane = self.pane.clone();
        for e in c.take_events(|e| e.name == "term.output" && e.payload["pane"] == pane.as_str()) {
            self.paint(serde_json::from_value(e.payload).expect("a term.output payload"));
        }
    }

    /// Paint until the pane shows `needle`.
    fn until(&mut self, c: &mut Client, needle: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        self.take(c);
        while !self.text().contains(needle) {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let pane = self.pane.clone();
            let Some(e) = c.wait_event(left, |e| e.name == "term.output" && e.payload["pane"] == pane.as_str()) else {
                panic!("{}: no {needle:?} within 10 s; painted {:?}", self.who, self.text());
            };
            self.paint(serde_json::from_value(e.payload).expect("a term.output payload"));
        }
    }

    /// Wait out the stragglers, then the whole stream must be `want`.
    fn assert_exactly(&mut self, c: &mut Client, want: &str) {
        c.settle(Duration::from_millis(300));
        self.take(c);
        assert_eq!(self.text(), want, "{}: painted {} (replays dropped: {})", self.who, self.pane, self.replayed);
        assert!(c.gaps.is_empty(), "{}: holes in the session's ids: {:?}", self.who, c.gaps);
    }
}

fn got(lines: impl IntoIterator<Item = usize>) -> String {
    lines.into_iter().map(|i| format!("got:l{i}\r\n")).collect()
}

/// The iPad's proxy is killed eight times while the Mac types, and each
/// time it comes back with `--reconnect` and the app's re-attach from where
/// its screen is. Neither client loses or doubles a byte, the Mac is never
/// disturbed, and it is the same daemon and the same holder throughout.
#[test]
fn one_client_drops_and_rejoins_repeatedly_while_the_other_types() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let daemon = home.daemon_pid("ws");
    let mut ipad = Client::connect_as(&home, "ws", IPAD, 1);
    assert_eq!(home.daemon_pid("ws"), daemon, "the iPad joined the Mac's daemon");

    mac.ok("term.spawn", spawn_args("p1", &work));
    let holder = holders.pid("p1").expect("a holder");
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let (mut on_mac, mut on_ipad) = (Painted::new("mac", "p1"), Painted::new("ipad", "p1"));
    on_mac.until(&mut mac, "ready\r\n");
    // Typing waits for `ready`: the shell's `stty -echo` has run by then.
    on_ipad.until(&mut ipad, "ready\r\n");

    let mut n = 0;
    for round in 0..8u64 {
        for _ in 0..3 {
            type_line(&mut mac, "p1", &format!("l{n}"));
            n += 1;
        }
        // Gone mid-stream: some of this round's output is in flight to it.
        ipad.kill_proxy();
        for _ in 0..3 {
            type_line(&mut mac, "p1", &format!("l{n}"));
            n += 1;
        }
        on_mac.until(&mut mac, &format!("got:l{}\r\n", n - 1));

        ipad.reconnect_as(&home, "ws", IPAD, round + 2);
        on_ipad.take(&mut ipad);
        ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": on_ipad.next }));
        on_ipad.until(&mut ipad, &format!("got:l{}\r\n", n - 1));
    }

    let want = format!("ready\r\n{}", got(0..n));
    on_mac.assert_exactly(&mut mac, &want);
    on_ipad.assert_exactly(&mut ipad, &want);
    assert!(mac.proxy.child.try_wait().unwrap().is_none(), "the Mac's proxy was never displaced");
    assert_eq!(home.daemon_pid("ws"), daemon, "one daemon throughout");
    assert_eq!(holders.pid("p1"), Some(holder), "one holder throughout");
}

/// kill -9 of the daemon both clients are on, while the pane is printing.
/// The holder keeps every byte; the Mac's fresh connect starts a new
/// daemon, the iPad's joins it, each re-attaches from where its screen
/// is, and both end with exactly the shell's output.
#[test]
fn a_daemon_killed_under_two_clients_loses_and_doubles_nothing_for_either() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let mut ipad = Client::connect_as(&home, "ws", IPAD, 1);
    let daemon = home.daemon_pid("ws");

    mac.ok("term.spawn", spawn_args("p1", &work));
    let holder = holders.pid("p1").expect("a holder");
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let (mut on_mac, mut on_ipad) = (Painted::new("mac", "p1"), Painted::new("ipad", "p1"));
    // Typing waits for `ready`: the shell's `stty -echo` has run by then.
    on_mac.until(&mut mac, "ready\r\n");
    on_ipad.until(&mut ipad, "ready\r\n");
    for i in 0..5 {
        type_line(&mut mac, "p1", &format!("l{i}"));
    }
    on_mac.until(&mut mac, "got:l4\r\n");
    on_ipad.until(&mut ipad, "got:l4\r\n");

    // The daemon dies as the burst starts; the shell prints it to nobody.
    type_line(&mut mac, "p1", "burst");
    signal(daemon, libc::SIGKILL);
    assert!(wait_dead(daemon, WAIT));
    assert!(wait_until(WAIT, || work.join("burst-done").exists()), "the shell went on printing");
    assert_eq!(holders.pid("p1"), Some(holder), "the holder outlived the daemon");
    // What each got before the kill is all it keeps of the old session.
    on_mac.take(&mut mac);
    on_ipad.take(&mut ipad);
    drop((mac, ipad));

    // Their `--reconnect`s find no daemon, so both connect afresh: the
    // first starts one, the second joins it.
    let mut mac = Client::connect_as(&home, "ws", MAC, 2);
    let fresh = home.daemon_pid("ws");
    assert_ne!(fresh, daemon);
    let mut ipad = Client::connect_as(&home, "ws", IPAD, 2);
    assert_eq!(home.daemon_pid("ws"), fresh, "the iPad joined the Mac's new daemon");
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": on_mac.next }));
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": on_ipad.next }));
    for i in 5..10 {
        type_line(&mut mac, "p1", &format!("l{i}"));
    }
    on_mac.until(&mut mac, "got:l9\r\n");
    on_ipad.until(&mut ipad, "got:l9\r\n");

    let burst: String = (0..200).map(|i| format!("b{i}\r\n")).collect();
    let want = format!("ready\r\n{}{burst}{}", got(0..5), got(5..10));
    on_mac.assert_exactly(&mut mac, &want);
    on_ipad.assert_exactly(&mut ipad, &want);
    assert_eq!(holders.pid("p1"), Some(holder), "the same holder throughout");
}

/// Copy this build's conch-server to `dir/<name>`: another version's install,
/// a binary of its own (`~/.hutsonlabs/conch/server/hut-server-stable-<version>`).
fn install_copy(dir: &Path, name: &str) -> PathBuf {
    let bin = dir.join(name);
    std::fs::copy(BIN, &bin).expect("copy conch-server");
    bin
}

/// Version skew: the Mac runs one app version, the iPad another, so they
/// name two daemons (two identifiers, two installed binaries) on the one
/// host account. A pane the Mac opens is reached by the iPad's daemon
/// through the shared holders dir: both see every byte either types, once;
/// and killing one version's daemon leaves the other's client typing on.
#[test]
fn two_versions_run_two_daemons_that_share_the_holders() {
    let home = Home::new();
    let holders = Holders::of(&home);
    let work = home.scratch("work");
    let other = install_copy(&home.scratch("bin"), "hut-server-stable-0.0.1");

    let mut mac = Client::connect_as(&home, "ws-new", MAC, 1);
    let mut cmd = home.command_of(&other);
    cmd.args(["proxy", "--identifier", "ws-old", "--generation", "1", "--client", IPAD]);
    let mut ipad = Client::over(Proxy::from_command(cmd));
    let (new, old) = (home.daemon_pid("ws-new"), home.daemon_pid("ws-old"));
    assert_ne!(new, old, "two versions, two daemons");
    assert!(pid_alive(new) && pid_alive(old));

    mac.ok("term.spawn", spawn_args("p1", &work));
    let holder = holders.pid("p1").expect("a holder");
    // The other version's spawn finds it held: the holders dir is shared.
    ipad.ok("term.spawn", spawn_args("p1", &work));
    assert_eq!(holders.pid("p1"), Some(holder), "one holder, not one per version");
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    ipad.ok("term.attach", json!({ "pane": "p1", "from_seq": 0 }));
    let (mut on_mac, mut on_ipad) = (Painted::new("mac", "p1"), Painted::new("ipad", "p1"));
    on_mac.until(&mut mac, "ready\r\n");
    on_ipad.until(&mut ipad, "ready\r\n");
    for i in 0..10 {
        // Each in turn, waiting for the answer, so the shell reads them in
        // this order.
        let (c, p) = if i % 2 == 0 { (&mut mac, &mut on_mac) } else { (&mut ipad, &mut on_ipad) };
        type_line(c, "p1", &format!("l{i}"));
        p.until(c, &format!("got:l{i}\r\n"));
    }
    on_mac.until(&mut mac, "got:l9\r\n");
    on_ipad.until(&mut ipad, "got:l9\r\n");

    // This version's daemon dies; the other's client types on, and the
    // Mac, back on a fresh daemon of its own version, catches up.
    signal(new, libc::SIGKILL);
    assert!(wait_dead(new, WAIT));
    on_mac.take(&mut mac);
    drop(mac);
    for i in 10..15 {
        type_line(&mut ipad, "p1", &format!("l{i}"));
    }
    on_ipad.until(&mut ipad, "got:l14\r\n");
    assert!(pid_alive(old), "the other version's daemon is untouched");
    let mut mac = Client::connect_as(&home, "ws-new", MAC, 2);
    mac.ok("term.attach", json!({ "pane": "p1", "from_seq": on_mac.next }));
    on_mac.until(&mut mac, "got:l14\r\n");

    let want = format!("ready\r\n{}", got(0..15));
    on_mac.assert_exactly(&mut mac, &want);
    on_ipad.assert_exactly(&mut ipad, &want);
    assert_eq!(holders.pid("p1"), Some(holder));
}

/// Both clients come back at once to a daemon that has just started (as
/// after a crash): the iPad's fresh connect, made the moment the Mac's
/// handshake is answered, must find the Mac in the daemon's record and
/// join, never replace the daemon under it. (The record was written a
/// moment after the session started answering, so a quick second client
/// could read the new daemon's empty record and kill it.)
#[test]
fn a_fresh_connect_right_behind_anothers_handshake_joins_its_new_daemon() {
    for round in 0..40 {
        let home = Home::new();
        let mac = Client::connect_as(&home, "ws", MAC, 1);
        let daemon = home.daemon_pid("ws");
        let ipad = Client::connect_as(&home, "ws", IPAD, 1);
        assert_eq!(home.daemon_pid("ws"), daemon, "round {round}: the iPad replaced the Mac's new daemon");
        assert!(pid_alive(daemon));
        drop((mac, ipad));
    }
}
