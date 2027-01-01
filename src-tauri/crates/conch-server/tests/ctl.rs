//! #59: agents on the host drive term.hut panes (docs/hut-server-next.html
//! §7): `th split/send/read/wait`, run as `conch-server th …`, against real
//! holders in the test home. Every test's name starts with `ctl_`, so
//! `cargo test -p conch-server --test ctl` runs them all.
//!
//! - With no daemon, `th` talks to the holders (and the layout files)
//!   directly; with one, through its `ctl.sock`, so a split (a new panel
//!   beside the caller's) reaches every attached client as `layout.changed`.
//! - The calling pane is `HUT_PANE` unless `--pane` names one.
//! - A peer of another uid is refused. No test can connect as another user
//!   without root, so that one runs the daemon's server in-process with the
//!   peer-uid seam saying "another uid"; the real lookup is checked to
//!   report our own uid.
//!
//! A `Holders` guard kills every holder (and its shell's group) left in the
//! home's holders dir, and `Home` kills the daemons, so a failing test
//! leaves no process behind.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::time::{Duration, Instant};

use hut_core::layout::{Changed, Dir, Leaf, Node, Op};
use conch_server::ctl;
use conch_server::holders::{self, HoldersDir, SpawnOpts};
use serde_json::json;

use support::*;

const PROJECT: &str = "/home/u/term.hut";
const CALLER: &str = "hut_abcd_sh_caller1";

/// Kills every holder left in the home's holders dir on drop.
struct Holders(HoldersDir);

impl Holders {
    fn of(home: &Home) -> Holders {
        Holders(HoldersDir::at(home.data_dir().join("holders")))
    }

    /// Start `pane`'s holder running `/bin/sh -c script` in `home`.
    fn spawn(&self, home: &Home, pane: &str, script: &str) {
        let opts = SpawnOpts {
            pane: pane.into(),
            cwd: home.path().to_path_buf(),
            env: vec![("HOME".into(), home.path().to_string_lossy().into_owned())],
            argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: None,
            shell_integration: false,
        };
        holders::spawn_with(std::path::Path::new(BIN), &self.0, &opts).expect("a holder");
    }

    fn live(&self) -> Vec<String> {
        self.0.list().unwrap_or_default().into_iter().map(|r| r.pane).collect()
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

/// `conch-server th <args>` in `home`, as pane `caller` (none: no HUT_PANE).
fn th(home: &Home, caller: Option<&str>, args: &[&str]) -> Command {
    let mut cmd = home.command();
    cmd.arg("th").args(args);
    no_pane_env(&mut cmd);
    if let Some(p) = caller {
        cmd.env("HUT_PANE", p);
    }
    cmd
}

/// Every variable the pane CLI takes its pane from, unset: the test runner
/// may itself be in a Conch pane.
fn no_pane_env(cmd: &mut Command) {
    for v in ["HUT_PANE", "CONCH_PANE_ID", "TERMHUT_PANE_ID", "TERM_HUT_PANE_ID"] {
        cmd.env_remove(v);
    }
}

fn run(mut cmd: Command) -> Output {
    cmd.output().expect("run conch-server th")
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).into_owned()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

/// `th read` of `pane` until it shows `needle`.
fn shows(home: &Home, pane: &str, needle: &str) -> bool {
    let mut last = String::new();
    let ok = wait_until(WAIT, || {
        last = stdout(&run(th(home, Some(pane), &["read"])));
        last.contains(needle)
    });
    if !ok {
        eprintln!("pane {pane} never showed {needle:?}; last read:\n{last}");
    }
    ok
}

#[test]
fn ctl_read_prints_the_calling_panes_screen() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "echo hello-read; exec sleep 30");
    assert!(shows(&home, CALLER, "hello-read"));

    // --pane overrides HUT_PANE; --scrollback reaches above the screen.
    h.spawn(&home, "hut_sh_other1", "i=0; while [ $i -lt 40 ]; do echo line-$i; i=$((i+1)); done; exec sleep 30");
    let mut screen = String::new();
    wait_until(WAIT, || {
        screen = stdout(&run(th(&home, Some(CALLER), &["read", "--pane", "hut_sh_other1"])));
        screen.contains("line-39")
    });
    assert!(screen.contains("line-39") && !screen.contains("line-2\n"), "the screen alone:\n{screen}");
    let more = stdout(&run(th(&home, Some(CALLER), &["read", "--pane", "hut_sh_other1", "--scrollback", "100"])));
    assert!(more.contains("line-0\n") && more.contains("line-39"), "with scrollback:\n{more}");
}

#[test]
fn ctl_needs_a_pane_and_a_live_holder() {
    let home = Home::new();
    let _h = Holders::of(&home);
    let o = run(th(&home, None, &["read"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_USAGE), "{}", stderr(&o));
    assert!(stderr(&o).contains("HUT_PANE"), "{}", stderr(&o));
    let o = run(th(&home, Some("hut_sh_nobody"), &["read"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_NOT_FOUND), "{}", stderr(&o));
}

#[test]
fn ctl_send_types_into_a_pane() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec /bin/sh");
    let o = run(th(&home, Some(CALLER), &["send", "--enter", "echo sent-$((40+2))"]));
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(shows(&home, CALLER, "sent-42"));
}

#[test]
fn ctl_wait_matches_times_out_and_sees_the_shell_go() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "sleep 0.5; echo done-7; exec sleep 30");
    let o = run(th(&home, Some(CALLER), &["wait", "--for", r"done-\d", "--timeout", "10"]));
    assert_eq!(o.status.code(), Some(0), "{}", stderr(&o));
    assert_eq!(stdout(&o).trim(), "done-7");

    let start = Instant::now();
    let o = run(th(&home, Some(CALLER), &["wait", "--for", "never-shown", "--timeout", "0.3"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_TIMED_OUT), "{}", stderr(&o));
    assert!(start.elapsed() < Duration::from_secs(4));

    let o = run(th(&home, Some(CALLER), &["wait", "--for", "(", "--timeout", "1"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_USAGE), "a bad regex: {}", stderr(&o));

    // The shell exits before the text shows: the holder goes.
    h.spawn(&home, "hut_sh_short1", "sleep 0.3; exit 0");
    let o = run(th(&home, Some("hut_sh_short1"), &["wait", "--for", "never-shown", "--timeout", "20"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_HOLDER_GONE), "{}", stderr(&o));
}

/// The layout files of `home`.
fn layouts(home: &Home) -> hut_core::layout::Store {
    hut_core::layout::Store::new(home.data_dir().join("layouts"))
}

/// Put CALLER in a tab of PROJECT's layout (panel p1, after a pane of its
/// own), and its project file beside it as a remote host keeps it.
fn lay_out_caller(home: &Home, c: Option<&mut Client>) {
    match c {
        Some(c) => {
            c.ok("layout.open", json!({ "project": PROJECT, "leaf": { "pane": "hut_abcd_sh_other1" } }));
            c.ok("layout.open", json!({ "project": PROJECT, "leaf": { "pane": CALLER } }));
        }
        None => {
            for leaf in ["hut_abcd_sh_other1", CALLER] {
                let op: Op = serde_json::from_value(json!({ "op": "open", "leaf": { "pane": leaf } })).unwrap();
                layouts(home).apply(PROJECT, op).unwrap();
            }
        }
    }
    let panes = home.path().join(".term-hut/panes");
    std::fs::create_dir_all(&panes).unwrap();
    std::fs::write(panes.join(format!("{CALLER}.project")), "term-hut").unwrap();
}

fn new_pane_of(o: &Output) -> String {
    let id = stdout(o).trim().to_string();
    assert!(id.starts_with("hut_abcd_sh_") && id != CALLER, "a new holder id of the caller's install: {id:?}");
    id
}

#[test]
fn ctl_split_through_the_daemon_reaches_every_client() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    let mut mac = Client::connect_as(&home, "ws", "aa", 1);
    let mut ipad = Client::connect_as(&home, "ws", "bb", 1);
    lay_out_caller(&home, Some(&mut mac));

    // The daemon listens on ctl.sock: ours alone.
    let ctl_dir = home.data_dir().join("ctl");
    let mut socks = Vec::new();
    wait_until(WAIT, || {
        socks = std::fs::read_dir(&ctl_dir).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        !socks.is_empty()
    });
    assert_eq!(socks.len(), 1, "{socks:?}");
    assert!(is_socket(&socks[0]));
    assert_eq!(mode(&socks[0]) & 0o777, 0o600);
    assert_eq!(mode(&ctl_dir) & 0o777, 0o700);

    let o = run(th(&home, Some(CALLER), &["split", "--", "echo", "split-ran"]));
    assert!(o.status.success(), "{}", stderr(&o));
    let pane = new_pane_of(&o);
    assert!(h.live().contains(&pane), "the new pane has a holder");
    assert!(shows(&home, &pane, "split-ran"));
    let project = std::fs::read_to_string(home.path().join(format!(".term-hut/panes/{pane}.project"))).unwrap();
    assert_eq!(project, "term-hut", "the new pane is listed under the caller's project");

    for c in [&mut mac, &mut ipad] {
        c.settle(Duration::from_millis(300));
        let pushed: Vec<Changed> = c
            .take_events(|e| e.name == "layout.changed")
            .into_iter()
            .map(|e| serde_json::from_value(e.payload).unwrap())
            .collect();
        let open = pushed.iter().flat_map(|c| &c.ops).find_map(|ch| match &ch.op {
            Op::Open(o) if o.leaf == Leaf::Pane(pane.clone()) => Some(o.clone()),
            _ => None,
        });
        let open = open.unwrap_or_else(|| panic!("no layout.changed for {pane}: {pushed:?}"));
        assert_eq!(open.beside.as_deref(), Some("p1"), "beside the caller's panel");
        assert_eq!((open.dir, open.panel.as_deref()), (Dir::Row, Some("p2")));
    }
    let doc = layouts(&home).load(PROJECT).unwrap();
    assert_eq!(doc.panels().len(), 2);
    assert_eq!(doc.panel_of(CALLER), Some("p1"));
    assert_eq!(doc.panel_of(&pane), Some("p2"), "the new pane has a panel of its own");
    assert_eq!(doc.leaves(), vec!["hut_abcd_sh_other1", CALLER, pane.as_str()]);
}

#[test]
fn ctl_split_without_a_daemon_writes_the_layout() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    lay_out_caller(&home, None);
    let o = run(th(&home, Some(CALLER), &["split", "--dir", "col"]));
    assert!(o.status.success(), "{}", stderr(&o));
    let pane = new_pane_of(&o);
    assert!(h.live().contains(&pane));
    let doc = layouts(&home).load(PROJECT).unwrap();
    assert_eq!(doc.leaves(), vec!["hut_abcd_sh_other1", CALLER, pane.as_str()]);
    // Below the caller's panel.
    let Some(Node::Split(root)) = &doc.root else { panic!("{doc:?}") };
    assert_eq!(root.dir, Dir::Col);
    assert_eq!(doc.panel_of(&pane), Some("p2"));
}

#[test]
fn ctl_split_refuses_a_pane_in_no_layout() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    let o = run(th(&home, Some(CALLER), &["split"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_FAILED), "{}", stderr(&o));
    assert!(stderr(&o).contains("no project's layout"), "{}", stderr(&o));
    assert_eq!(h.live(), vec![CALLER.to_string()], "nothing was started");

    // Named, the project gets the pane in its first panel (a new one, in
    // an empty layout).
    let o = run(th(&home, Some(CALLER), &["split", "--project", PROJECT]));
    assert!(o.status.success(), "{}", stderr(&o));
    let pane = new_pane_of(&o);
    let doc = layouts(&home).load(PROJECT).unwrap();
    assert_eq!(doc.leaves(), vec![pane.as_str()]);
    assert_eq!(doc.panel_of(&pane), Some("p1"));
}

#[test]
fn ctl_refuses_a_peer_of_another_uid() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "echo hello-uid; exec sleep 30");
    let dir = HoldersDir::at(home.data_dir().join("holders"));
    let me = unsafe { libc::geteuid() };

    // The real lookup: a socket pair's peer is us.
    let (a, _b) = UnixStream::pair().unwrap();
    assert_eq!(ctl::client_uid(&a).unwrap(), me);

    let sock: PathBuf = home.scratch("ctl").join("t.sock");
    let ctl = std::sync::Arc::new(ctl::Ctl::direct(dir.clone(), home.path().to_path_buf()));
    ctl::listen_at(&sock, ctl.clone(), |_| Ok(unsafe { libc::geteuid() } + 1)).unwrap();
    assert_eq!(std::fs::metadata(&sock).unwrap().permissions().mode() & 0o777, 0o600);
    let err = ctl::request(&sock, ctl::READ, &json!({ "pane": CALLER })).unwrap_err();
    assert_eq!(err.exit, ctl::EXIT_FAILED);
    assert!(err.msg.contains("uid"), "{}", err.msg);

    // The same server with the real lookup answers.
    let ok_sock = home.scratch("ctl").join("u.sock");
    ctl::listen_at(&ok_sock, ctl, ctl::client_uid).unwrap();
    let mut text = String::new();
    wait_until(WAIT, || {
        text = ctl::request(&ok_sock, ctl::READ, &json!({ "pane": CALLER }))
            .map(|v| v["text"].as_str().unwrap_or_default().to_string())
            .unwrap_or_default();
        text.contains("hello-uid")
    });
    assert!(text.contains("hello-uid"), "{text}");
}

// --- `th` on the host: the link and PATH (#59b) ------------------------------------

/// `~/.conch/bin/th` in `home`.
fn th_link(home: &Home) -> PathBuf {
    hut_core::app_dir::under(home.path()).join(ctl::TH_LINK)
}

/// `~/.conch/bin/th <args>` in `home`, as pane `caller`.
fn linked_th(home: &Home, caller: Option<&str>, args: &[&str]) -> Command {
    let mut cmd = home.command_of(&th_link(home));
    cmd.args(args);
    no_pane_env(&mut cmd);
    if let Some(p) = caller {
        cmd.env("HUT_PANE", p);
    }
    cmd
}

/// Wait until the link points at `bin`.
fn links_to(home: &Home, bin: &std::path::Path) -> bool {
    let mut last = None;
    let ok = wait_until(WAIT, || {
        last = std::fs::read_link(th_link(home)).ok();
        last.as_deref() == Some(bin)
    });
    if !ok {
        eprintln!("th links to {last:?}, not {}", bin.display());
    }
    ok
}

#[test]
fn ctl_the_daemon_links_th_and_th_works_through_the_link() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "echo hello-link; exec sleep 30");
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    assert!(links_to(&home, std::path::Path::new(BIN)));
    let mut last = String::new();
    let ok = wait_until(WAIT, || {
        let o = run(linked_th(&home, Some(CALLER), &["read"]));
        last = format!("{}{}", stdout(&o), stderr(&o));
        last.contains("hello-link")
    });
    assert!(ok, "th read through the link: {last}");
}

/// Since 27.1 the pane CLI is `conch` as well: the daemon links it beside
/// `th`, and the verbs answer under either name — as a link's argv[0], and
/// as `conch-server conch …` / `conch-server th …`.
#[test]
fn ctl_the_daemon_links_conch_beside_th_and_both_work() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "echo hello-conch; exec sleep 30");
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    assert!(links_to(&home, std::path::Path::new(BIN)));
    let conch = hut_core::app_dir::under(home.path()).join(ctl::CONCH_LINK);
    assert!(
        wait_until(WAIT, || std::fs::read_link(&conch).ok().as_deref() == Some(std::path::Path::new(BIN))),
        "no {}",
        conch.display()
    );
    let mut via_link = home.command_of(&conch);
    via_link.arg("read").env("HUT_PANE", CALLER);
    let mut via_server = home.command();
    via_server.args(["conch", "read"]).env("HUT_PANE", CALLER);
    for (what, mut cmd) in [("conch link", via_link), ("conch-server conch", via_server), ("th link", linked_th(&home, Some(CALLER), &["read"]))] {
        let mut last = String::new();
        let ok = wait_until(WAIT, || {
            let o = cmd.output().expect("run the pane CLI");
            last = format!("{}{}", stdout(&o), stderr(&o));
            last.contains("hello-conch")
        });
        assert!(ok, "{what} read: {last}");
    }
    let mut help = home.command_of(&conch);
    help.arg("--help");
    let o = run(help);
    assert!(stdout(&o).contains("Usage: conch"), "{}", stdout(&o));
}

#[test]
fn ctl_the_th_link_follows_the_daemon_binary() {
    let home = Home::new();
    // A link left at a binary since pruned.
    let link = th_link(&home);
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(home.path().join(".hutsonlabs/term.hut/server/hut-server-stable-0.0.1"), &link).unwrap();
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    assert!(links_to(&home, std::path::Path::new(BIN)), "re-pointed at the running daemon's binary");

    // A newer version's daemon starts: the link follows it.
    let other = home.scratch("bin").join("conch-server-stable-999999.0.0");
    std::fs::copy(BIN, &other).unwrap();
    let p = home.run_paths("other");
    let mut cmd = home.command_of(&other);
    cmd.arg("run")
        .arg("--log-file")
        .arg(&p.log_file)
        .arg("--pid-file")
        .arg(&p.pid_file)
        .arg("--stdin-socket")
        .arg(&p.stdin_socket)
        .arg("--stdout-socket")
        .arg(&p.stdout_socket)
        .arg("--stderr-socket")
        .arg(&p.stderr_socket)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut child = cmd.spawn().unwrap();
    let ok = links_to(&home, &other);
    unsafe { libc::kill(child.id() as i32, libc::SIGKILL) };
    let _ = child.wait();
    assert!(ok, "re-pointed at the newer daemon's binary");
}

/// A client on an older release starts its own daemon, which takes the links
/// at every start (releases through 261222.847 do): the newer daemon running
/// takes them back, or the host's panes keep a CLI without `mod link`.
#[test]
fn ctl_a_running_daemon_takes_the_links_back_from_an_older_version() {
    let home = Home::new();
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    let bin = std::path::Path::new(BIN);
    assert!(links_to(&home, bin));
    let old = home.scratch("bin").join("conch-server-stable-1.0.0");
    std::fs::copy(BIN, &old).unwrap();
    let conch = hut_core::app_dir::under(home.path()).join(ctl::CONCH_LINK);
    for link in [th_link(&home), conch.clone()] {
        hut_core::app_dir::swap_link(&link, &old).unwrap();
    }
    assert!(links_to(&home, bin), "th stayed at the older version");
    assert!(wait_until(WAIT, || std::fs::read_link(&conch).ok().as_deref() == Some(bin)), "conch stayed at the older version");
}

#[test]
fn ctl_a_daemon_leaves_a_working_link_to_a_newer_version() {
    let home = Home::new();
    let newer = home.scratch("bin").join("conch-server-stable-999999.0.0");
    std::fs::copy(BIN, &newer).unwrap();
    let link = th_link(&home);
    hut_core::app_dir::swap_link(&link, &newer).unwrap();
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    // Past the start's own linking (before its ctl socket) and a look after it.
    let ctl_dir = home.data_dir().join("ctl");
    assert!(wait_until(WAIT, || std::fs::read_dir(&ctl_dir).is_ok_and(|mut d| d.next().is_some())));
    std::thread::sleep(std::time::Duration::from_secs(4));
    assert_eq!(std::fs::read_link(&link).unwrap(), newer);
}

#[test]
fn ctl_th_help_lists_only_the_pane_verbs() {
    let home = Home::new();
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    assert!(links_to(&home, std::path::Path::new(BIN)));
    for cmd in [th(&home, None, &["--help"]), linked_th(&home, None, &["--help"])] {
        let o = run(cmd);
        assert!(o.status.success(), "{}", stderr(&o));
        let help = stdout(&o);
        for verb in ["split", "send", "read", "wait", "status", "panes", "api"] {
            assert!(help.contains(&format!("  {verb} ")), "{verb} missing:\n{help}");
        }
        for app in ["web", "sessions", "install-cli", "remote", "agent", "mod", "hold", "proxy", "attach", "run"] {
            assert!(!help.contains(&format!("  {app} ")), "{app} listed:\n{help}");
        }
    }
}

#[test]
fn ctl_holder_shells_have_th_on_path() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "echo \"P=$PATH\"; exec sleep 30");
    let want = format!("P={}:", home.path().join(".conch/bin").display());
    assert!(shows(&home, CALLER, &want));
}

/// Every name `th api list --json` printed, and where it got them.
fn api_list(home: &Home) -> (String, Vec<String>) {
    let o = run(th(home, None, &["api", "list", "--json"]));
    assert!(o.status.success(), "{}", stderr(&o));
    let v: serde_json::Value = serde_json::from_str(&stdout(&o)).expect("JSON");
    let names = v["methods"].as_array().unwrap().iter().map(|m| m["name"].as_str().unwrap().to_string()).collect();
    (v["source"].as_str().unwrap().to_string(), names)
}

/// Every cap table row, its companions and events, and the ctl verbs.
fn every_row() -> Vec<String> {
    use hut_proto::caps::*;
    let mut want: Vec<&str> = vec![ctl::SPLIT, ctl::SEND, ctl::READ, ctl::WAIT];
    want.extend(command_caps().iter().chain(term_requests()).chain(layout_requests()).chain(mods_requests()).chain(update_requests()).map(|c| c.name));
    want.extend(COMPANIONS);
    want.extend(TERM_EVENTS);
    want.extend(LAYOUT_EVENTS);
    want.extend(MODS_EVENTS);
    want.into_iter().map(String::from).collect()
}

#[test]
fn ctl_api_lists_every_row_from_the_daemon_or_the_table() {
    let home = Home::new();
    // No daemon: this th's own table, saying so.
    let (source, names) = api_list(&home);
    assert_eq!(source, "static");
    for row in every_row() {
        assert!(names.contains(&row), "{row} not listed");
    }
    let text = stdout(&run(th(&home, None, &["api", "list"])));
    assert!(text.lines().next().unwrap().contains("no daemon"), "{text}");
    assert!(text.contains("term.output") && text.contains("event"), "{text}");

    // A daemon: its own list, over ctl.sock.
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    let ctl_dir = home.data_dir().join("ctl");
    wait_until(WAIT, || std::fs::read_dir(&ctl_dir).is_ok_and(|mut d| d.next().is_some()));
    let (source, names) = api_list(&home);
    assert_eq!(source, "daemon");
    for row in every_row() {
        assert!(names.contains(&row), "{row} not listed by the daemon");
    }
    let text = stdout(&run(th(&home, None, &["api", "list"])));
    assert!(text.lines().next().unwrap().contains("daemon"), "{text}");
}

#[test]
fn ctl_api_describe_shows_a_method_or_refuses_an_unknown_one() {
    let home = Home::new();
    let o = run(th(&home, None, &["api", "describe", "pane.split"]));
    assert!(o.status.success(), "{}", stderr(&o));
    let text = stdout(&o);
    assert!(text.starts_with("pane.split\n"), "{text}");
    assert!(text.contains("ctl.sock") && text.contains("mutation") && text.contains("\"pane\""), "{text}");
    let o = run(th(&home, None, &["api", "describe", "layout.changed", "--json"]));
    let v: serde_json::Value = serde_json::from_str(&stdout(&o)).expect("JSON");
    assert_eq!(v["kind"], "event");
    let o = run(th(&home, None, &["api", "describe", "no_such_thing"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_USAGE));
    assert!(stderr(&o).contains("no_such_thing"), "{}", stderr(&o));
}

// --- `conch status` and `conch panes` (pane.status, pane.list) ---------------

/// CALLER's program status records, as its holder keeps them.
fn status_of(h: &Holders, pane: &str) -> Vec<hut_proto::program_status::StatusRecord> {
    h.0.lookup(pane).ok().flatten().map(|r| r.status).unwrap_or_default()
}

#[test]
fn ctl_status_sets_and_clears_the_panes_program_status() {
    use hut_proto::program_status::{Kind, State};
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    // A title with a newline and a bell: one line, the bell dropped.
    let o = run(th(
        &home,
        Some(CALLER),
        &["status", "blocked", "--kind", "permission", "--title", "Claude\nCode\u{7}", "--msg", "Allow Bash: cargo test?"],
    ));
    assert!(o.status.success(), "{}", stderr(&o));
    let recs = status_of(&h, CALLER);
    assert_eq!(recs.len(), 1, "{recs:?}");
    assert_eq!((recs[0].state, recs[0].kind), (State::Blocked, Some(Kind::Permission)));
    assert_eq!(recs[0].title.as_deref(), Some("Claude Code"));
    assert_eq!(recs[0].msg.as_deref(), Some("Allow Bash: cargo test?"));

    // Through the daemon too, and `clear` clears it.
    let _c = Client::connect_as(&home, "ws", "aa", 1);
    let o = run(th(&home, Some(CALLER), &["status", "working", "--title", "Claude"]));
    assert!(o.status.success(), "{}", stderr(&o));
    assert_eq!(status_of(&h, CALLER).last().map(|r| r.state), Some(State::Working));
    let o = run(th(&home, Some(CALLER), &["status", "clear"]));
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(status_of(&h, CALLER).is_empty(), "{:?}", status_of(&h, CALLER));
}

#[test]
fn ctl_status_refuses_what_osc_7501_cant_say() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    let long = "x".repeat(300);
    for args in [
        vec!["status", "working", "--kind", "permission"],
        vec!["status", "working", "--title", long.as_str()],
        vec!["status", "sleeping"],
    ] {
        let o = run(th(&home, Some(CALLER), &args));
        assert_eq!(o.status.code(), Some(ctl::EXIT_USAGE), "{args:?}: {}", stderr(&o));
    }
    assert!(status_of(&h, CALLER).is_empty(), "nothing was written");
    let o = run(th(&home, None, &["status", "done"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_USAGE), "{}", stderr(&o));
    assert!(stderr(&o).contains("CONCH_PANE_ID"), "{}", stderr(&o));
    let o = run(th(&home, Some("hut_sh_nobody"), &["status", "done"]));
    assert_eq!(o.status.code(), Some(ctl::EXIT_NOT_FOUND), "{}", stderr(&o));
}

/// In the app's panes the shell has the app's pane key (`CONCH_PANE_ID`,
/// `sh_…`), not the holder's id: the verbs map it to the holder whose id
/// ends in it.
#[test]
fn ctl_status_finds_the_holder_by_the_apps_pane_key() {
    use hut_proto::program_status::State;
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    for var in ["CONCH_PANE_ID", "TERMHUT_PANE_ID", "TERM_HUT_PANE_ID"] {
        let mut cmd = th(&home, None, &["status", "done", "--title", var]);
        cmd.env(var, "sh_caller1");
        let o = run(cmd);
        assert!(o.status.success(), "{var}: {}", stderr(&o));
        let recs = status_of(&h, CALLER);
        assert_eq!(recs.last().map(|r| (r.state, r.title.clone())), Some((State::Done, Some(var.to_string()))), "{var}");
    }
}

#[test]
fn ctl_panes_lists_every_holder() {
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, CALLER, "exec sleep 30");
    h.spawn(&home, "hut_sh_other1", "exec sleep 30");
    let o = run(th(&home, None, &["status", "working", "--title", "Claude", "--pane", CALLER]));
    assert!(o.status.success(), "{}", stderr(&o));
    let o = run(th(&home, None, &["panes", "--json"]));
    assert!(o.status.success(), "{}", stderr(&o));
    let v: serde_json::Value = serde_json::from_str(&stdout(&o)).unwrap();
    let rows = v.as_array().unwrap();
    let ids: Vec<&str> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
    assert!(ids.contains(&CALLER) && ids.contains(&"hut_sh_other1"), "{v}");
    let caller = rows.iter().find(|r| r["id"] == CALLER).unwrap();
    assert_eq!(caller["title"], "Claude", "the status title: {caller}");
    for r in rows {
        for k in ["title", "cwd", "command"] {
            assert!(r[k].is_string(), "{k} in {r}");
        }
    }
    let table = stdout(&run(th(&home, None, &["panes"])));
    assert!(table.starts_with("ID ") && table.contains(CALLER) && table.contains("hut_sh_other1"), "{table}");
}

/// `conch` run by a pane's own shell: `th --holders-dir <dir> <args>`, its
/// stdout to `out` and its exit status to `out.status`, then the shell sleeps.
fn from_the_pane(home: &Home, out: &std::path::Path, args: &str) -> String {
    let dir = home.data_dir().join("holders").to_string_lossy().into_owned();
    format!(
        "'{BIN}' th --holders-dir '{dir}' {args} > '{o}.tmp' 2>&1; echo $? > '{o}.status'; mv '{o}.tmp' '{o}'; exec sleep 30",
        o = out.display()
    )
}

/// The Claude mods ask which pane they really run in: `pid` and `tty` on
/// every row, and `here` on the one whose shell is an ancestor of `conch`.
/// A process that only inherited a pane id (the test runner here, a daemon
/// or a background job in life) is in none.
#[test]
fn ctl_panes_says_which_pane_the_caller_runs_in() {
    let home = Home::new();
    let h = Holders::of(&home);
    let out = home.scratch("here").join("panes.json");
    h.spawn(&home, "hut_sh_other1", "exec sleep 30");
    h.spawn(&home, CALLER, &from_the_pane(&home, &out, "panes --json"));
    assert!(wait_until(WAIT, || out.exists()), "the pane's conch never wrote {}", out.display());
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    let rows = v.as_array().unwrap();
    let me = rows.iter().find(|r| r["id"] == CALLER).unwrap();
    let other = rows.iter().find(|r| r["id"] == "hut_sh_other1").unwrap();
    assert_eq!(me["here"], true, "{v}");
    assert!(other.get("here").is_none(), "{v}");
    for r in rows {
        assert!(r["pid"].as_u64().is_some_and(|p| p > 1), "pid in {r}");
        assert!(r["tty"].is_null() || r["tty"].as_str().is_some_and(|t| t.starts_with("/dev/")), "tty in {r}");
    }
    let o = run(th(&home, Some(CALLER), &["panes", "--json"]));
    assert!(o.status.success(), "{}", stderr(&o));
    assert!(!stdout(&o).contains("\"here\""), "the test runner runs in no pane: {}", stdout(&o));
}

/// `status --here` sets the status only for the pane the caller runs in: a
/// pane id inherited through the environment is refused (exit 2) and the
/// pane's status is left as it was.
#[test]
fn ctl_status_here_refuses_an_inherited_pane_id() {
    use hut_proto::program_status::State;
    let home = Home::new();
    let h = Holders::of(&home);
    h.spawn(&home, "hut_sh_other1", "exec sleep 30");
    let o = run(th(&home, Some("hut_sh_other1"), &["status", "working", "--here", "--title", "Not mine"]));
    assert_eq!(o.status.code(), Some(2), "{}", stderr(&o));
    assert!(stderr(&o).contains("does not run in pane"), "{}", stderr(&o));
    assert!(status_of(&h, "hut_sh_other1").is_empty());

    let out = home.scratch("here").join("status.out");
    h.spawn(&home, CALLER, &from_the_pane(&home, &out, &format!("status done --here --pane {CALLER} --title Mine")));
    assert!(wait_until(WAIT, || out.exists()), "the pane's conch never ran");
    let code = std::fs::read_to_string(out.with_extension("out.status")).unwrap_or_default();
    assert_eq!(code.trim(), "0", "{}", std::fs::read_to_string(&out).unwrap_or_default());
    assert_eq!(status_of(&h, CALLER).last().map(|r| (r.state, r.title.clone())), Some((State::Done, Some("Mine".into()))));
}

/// `conch agent run` (hidden from the help, which lists the pane verbs) spawns
/// a detached agent through hut_core::agents with `claude` from PATH, hands
/// it the opening prompt and prints the app CLI's report; `--resume` reaches
/// claude's argv. The stub claude records its argv and echoes its input.
#[test]
fn ctl_agent_run_spawns_a_detached_agent() {
    let home = Home::new();
    let bin = home.scratch("bin");
    let claude = bin.join("claude");
    std::fs::write(&claude, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$AGDIR/argv\"\nexec /bin/cat\n").unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    let work = home.scratch("work");
    let mut cmd = th(&home, None, &["agent", "run", "--cwd", work.to_str().unwrap(), "--label", "detached", "--resume", "sess-1", "--prompt", "carry on"]);
    cmd.env("PATH", format!("{}:/usr/bin:/bin", bin.display()));
    let o = run(cmd);
    assert!(o.status.success(), "{}", stderr(&o));
    let report = stdout(&o);
    let first = report.lines().next().unwrap_or_default();
    let id = first.split(" · ").next().unwrap_or_default().to_string();
    assert!(id.starts_with("ag_") && first.contains(" · spawned · pid "), "{report}");
    assert!(first.ends_with(&format!("/agents/{id}/")), "{report}");
    let pid: i32 = first.split(" · pid ").nth(1).and_then(|r| r.split(' ').next()).and_then(|p| p.parse().ok()).unwrap();
    let dir = hut_core::app_dir::under(home.path()).join("agents").join(&id);
    let got = wait_until(WAIT, || std::fs::read_to_string(dir.join("out.ndjson")).is_ok_and(|s| s.contains("carry on")));
    let argv = std::fs::read_to_string(dir.join("argv")).unwrap_or_default();
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    unsafe { libc::kill(pid, libc::SIGKILL) };
    assert!(got, "the prompt never reached the agent");
    assert!(argv.contains("--resume\nsess-1\n"), "{argv}");
    let meta = std::fs::read_to_string(dir.join("meta.jsonl")).unwrap();
    assert!(meta.contains("\"label\":\"detached\""), "{meta}");

    // A missing cwd fails before anything starts, as the app's CLI does.
    let o = run(th(&home, None, &["agent", "run", "--cwd", "/no/such/dir", "--prompt", "x"]));
    assert_eq!(o.status.code(), Some(1));
    assert!(stderr(&o).contains("--cwd /no/such/dir"), "{}", stderr(&o));
}
