//! The failure matrix over a real SSH link (docs/plans/remote-server.md,
//! "Failure matrix (the test spec)" and the Phase 8 cut-over gate).
//!
//! Most rows of §2 and §3 are covered where their feature was built
//! (remote_install.rs, remote_route.rs, remote_chaos.rs, remote_events.rs);
//! tests/failure_matrix.rs indexes every row to its tests over `server/Ssh`.
//! This suite holds the SSH cases no other suite had:
//!
//! - a `$HOME` too long for the daemon's socket paths (the fixture's
//!   `--long-home`, about 200 characters): the state dir moves to the short
//!   `/tmp/hut-<uid>`, owner-only, and the workspace connects;
//! - a daemon that panics on every `fs_list` (`HUT_SERVER_FAULT`, through
//!   sshd's `PermitUserEnvironment`): each panic is a crash the client
//!   restarts from, and the third within 5 minutes trips the breaker, which
//!   ends the workspace `disconnected` with one `Bug` carrying the panic
//!   text;
//! - a holder pane riding the `term` cap (#48) whose daemon is killed
//!   mid-typing: the pane moves to its own `hut-server attach` channel with
//!   no keystroke lost or doubled, and back to the cap once a daemon is.
//!
//! Gated behind `HUT_SSH_IT=1`, in its own fixture scope (`faults`), because
//! the cases kill hut-server processes and plant faults on the host. They
//! run one at a time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_faults
//! ```

mod support;

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::daemon::WsClient;
use support::install::{enabled, q, serial, Fixture};
use support::route::{
    app, call, clear_server_fault, conn, daemons, drain_events, named, reset_servers, set_server_fault,
};

const SCOPE: &str = "faults";

/// A plain host.
fn fixture() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-faults", &[]))
}

/// A host whose `$HOME` is about 200 characters long.
fn long_home() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-faults-long-home", &["--long-home"]))
}

/// Clears a planted fault and every daemon however the case ends.
struct Faulted<'a>(&'a Fixture);

impl Drop for Faulted<'_> {
    fn drop(&mut self) {
        clear_server_fault(self.0);
        reset_servers(self.0);
    }
}

/// §2 "Socket path too long (>~100 bytes) or `$HOME` on NFS": the daemon's
/// state dir moves to `/tmp/hut-<uid>` (0700), its three sockets are
/// there, nothing binds under the long home, and the workspace works.
#[test]
fn a_long_home_runs_the_daemon_from_the_short_state_dir() {
    if !enabled("remote_faults") {
        return;
    }
    let fx = long_home();
    let _serial = serial();
    reset_servers(fx);
    assert!(fx.home().len() > 150, "the fixture's home is long: {}", fx.home());
    let app = app("faults-long-home", fx, &[]);
    let mut c = app.client();

    let listing = call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("fs_list from a long home");
    assert!(listing["entries"].is_array(), "{listing}");
    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "connected", "{state}");
    assert_eq!(daemons(fx).len(), 1, "{:?}", daemons(fx));

    let root = "/tmp/hut-$(id -u)";
    assert_eq!(fx.exec_as("hut", &format!("stat -c %a {root}")).trim(), "700", "the short root is owner-only");
    let sockets = fx.exec_as("hut", &format!("cd {root} && find . -name '*.sock' | sort"));
    for sock in ["stdin.sock", "stdout.sock", "stderr.sock"] {
        assert!(sockets.lines().any(|l| l.ends_with(&format!("/{sock}"))), "{sock} under {root}: {sockets:?}");
    }
    let under_home = fx.exec_as("hut", "find ~ -name '*.sock' 2>/dev/null || true");
    assert!(under_home.trim().is_empty(), "sockets under the long home: {under_home:?}");
}

/// §2 "Daemon crash (panic)", the crash-loop breaker: 3 crashes in 5 min
/// stop the restarts, and the workspace is `disconnected` with ONE `Bug` at
/// `Session` that carries the panic text from the server log and offers
/// that log.
#[test]
fn a_crash_loop_trips_the_breaker_with_the_panic_text() {
    if !enabled("remote_faults") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _faulted = Faulted(fx);
    set_server_fault(fx, "panic@fs_list");
    let app = app("faults-crash-loop", fx, &[]);
    let mut obs = app.client();
    let mut c = app.client();

    let err = call(&mut c, "fs_list", json!({ "path": fx.home() })).expect_err("a daemon that panics on every fs_list answered");
    assert!(!err.is_empty());

    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "disconnected", "{state}");
    let e = &state["error"];
    assert_eq!(
        (e["stage"].as_str(), e["kind"].as_str(), e["remedy"].as_str()),
        (Some("session"), Some("bug"), Some("show_server_log")),
        "{state}"
    );
    assert!(e["detail"].as_str().unwrap_or_default().contains("injected fault: panic@fs_list"), "{state}");

    let events = drain_events(&mut obs, Duration::from_secs(2));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == conn()).collect();
    assert_eq!(incidents.len(), 1, "one incident for the crash loop: {incidents:?}");
    assert_eq!(incidents[0]["error"], state["error"]);
    std::thread::sleep(Duration::from_secs(2));
    assert!(daemons(fx).is_empty(), "a tripped breaker starts no more daemons: {:?}", daemons(fx));
}

// --- a holder pane on the term cap (#48) -----------------------------------------

/// Ends every holder on the host however the case ends: no shell outlives
/// it.
struct ClearHolders<'a>(&'a Fixture);

impl Drop for ClearHolders<'_> {
    fn drop(&mut self) {
        self.0.exec_as("root", "pkill -9 -f '[h]ut-server hold' || true");
    }
}

/// Open terminal `term` on holder pane `pane`.
fn spawn_holder_pane(c: &mut WsClient, fx: &Fixture, term: &str, pane: &str) {
    call(
        c,
        "pty_spawn",
        json!({ "termId": term, "cwd": fx.home(), "cols": 80, "rows": 24, "session": pane, "project": "proj" }),
    )
    .unwrap_or_else(|e| panic!("pty_spawn {pane}: {e}"));
}

fn type_in(c: &mut WsClient, term: &str, text: &str) {
    call(c, "pty_write", json!({ "termId": term, "data": text })).expect("pty_write");
}

/// How many `hut-server attach` runs the host has for `pane`: a pane on
/// its own channel has one, a pane on the term cap none.
fn attaches(fx: &Fixture, pane: &str) -> usize {
    let out = fx.exec_as("hut", &format!("pgrep -f {} || true", q(&format!("[a]ttach {pane}"))));
    out.lines().filter(|l| !l.trim().is_empty()).count()
}

fn wait_for(what: &str, within: Duration, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + within;
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The issue's acceptance: a holder pane on the term cap, its daemon
/// killed mid-typing. The keys typed after the kill reach the shell over
/// the pane's own channel, every one once; the pane keeps working; and once
/// a daemon serves the workspace again the pane is back on the cap, its
/// channel gone, without a repaint or a repeat.
#[test]
fn a_holder_pane_loses_no_keystroke_when_the_daemon_dies_mid_typing() {
    if !enabled("remote_faults") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearHolders(fx);
    let app = app("faults-term-cap", fx, &[("HUT_TEST_SERVED_PANES", "1")]);
    let mut c = app.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("a session, with term");
    let (pane, term) = ("hut_faultsit_sh_cap1", "t-faults-cap");
    spawn_holder_pane(&mut c, fx, term, pane);
    let mut seen = String::new();

    // On the cap: no channel of its own.
    type_in(&mut c, term, "echo cap-$((1+1))\n");
    seen += &c.painted_until(term, "cap-2\r\n", Duration::from_secs(20));
    assert!(seen.contains("cap-2\r\n"), "the pane ran the command over the cap: {seen:?}");
    assert_eq!(attaches(fx, pane), 0, "a pane on the term cap has no attach of its own");

    // Half a command, then the daemon dies, then the rest.
    type_in(&mut c, term, "echo ab");
    seen += &c.painted_until(term, "echo ab", Duration::from_secs(20));
    let before = daemons(fx);
    assert_eq!(before.len(), 1, "{before:?}");
    fx.exec_as("root", &format!("kill -9 {}", before[0].0));
    for key in ["c", "d", "-", "$((6*7))", "\n"] {
        type_in(&mut c, term, key);
    }
    seen += &c.painted_until(term, "abcd-42\r\n", Duration::from_secs(30));
    assert!(seen.contains("abcd-42\r\n"), "every key after the kill reached the shell: {seen:?}");
    assert_eq!(seen.matches("abcd-42\r\n").count(), 1, "and only once: {seen:?}");
    type_in(&mut c, term, "echo still-$((2*22))\n");
    seen += &c.painted_until(term, "still-44\r\n", Duration::from_secs(20));
    assert!(seen.contains("still-44\r\n"), "the pane keeps working: {seen:?}");

    // A daemon again (the client's own restart, or this command's): the
    // pane goes back to the cap and its channel goes.
    call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("served by a new daemon");
    wait_for("the pane's channel to go", Duration::from_secs(30), || attaches(fx, pane) == 0);
    type_in(&mut c, term, "echo back-$((2+3))\n");
    seen += &c.painted_until(term, "back-5\r\n", Duration::from_secs(20));
    assert!(seen.contains("back-5\r\n"), "typing works back on the cap: {seen:?}");
    for line in ["cap-2\r\n", "abcd-42\r\n", "still-44\r\n", "back-5\r\n"] {
        assert_eq!(seen.matches(line).count(), 1, "{line:?} once, never replayed by a switch: {seen:?}");
    }
    assert!(!seen.contains("\x1b]7707;"), "no seq mark reaches the tab: {seen:?}");
    assert!(
        c.wait_event(Duration::from_millis(500), |n, _| n == format!("pty://exit/{term}")).is_none(),
        "the terminal never ended"
    );
}
