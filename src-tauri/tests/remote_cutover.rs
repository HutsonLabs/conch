//! The Phase 8 cut-over, end to end (docs/plans/remote-server.md, T8.1).
//!
//! The legacy SSH workspace path is deleted, and with it the switch that
//! kept it:
//!
//! - `HUT_REMOTE_LEGACY=1` changes nothing. An app started with it still runs
//!   an SSH workspace's commands on the workspace's hut-server session.
//! - An SSH workspace's `agents_list` (what ⌘⇧Y review reads) is answered by
//!   the host's hut-server, from the host's own agent dir.
//!
//! The paired-device cases went with device pairing (owner decision
//! 2026-09-26); tests/no_peer.rs pins what is left of it (nothing).
//!
//! - Holder panes ride the workspace's session once it advertises `term`
//!   (#48): a host's panes share its one hut-proto channel instead of an
//!   SSH channel each, and a pane opened before the session was up moves
//!   onto it, resuming where its tab is.
//!
//! `server_mem` runs the local `hut-server` over `MemTransport`
//! (`HUT_REMOTE_MEM_SERVER`), so it needs no docker; the holder pane case
//! needs the docker sshd fixture (its own scope, `cutover`). All are gated
//! behind `HUT_SSH_IT=1` with the other suites that boot the app, and run
//! one at a time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_cutover
//! ```

mod support;

use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::json;

use support::daemon::{Daemon, DaemonOpts, WsClient};
use support::install::{enabled, q, Fixture};
use support::route::{app, call, daemons, proxies, reset_servers};

/// Held for a whole case: each starts its own daemons.
fn serial() -> MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

/// The legacy switch, as a daemon's environment.
fn legacy_switches() -> Vec<(String, String)> {
    vec![("HUT_REMOTE_LEGACY".into(), "1".into())]
}

/// The ssh alias the mem app's workspace uses. It names no real host, so
/// the legacy SFTP arms could never have served it.
const MEM_ALIAS: &str = "hut-cutover-mem";

/// `HUT_REMOTE_LEGACY=1` no longer keeps the SSH arms: an SSH workspace's
/// listing runs on its hut-server session, which is `connected`.
#[test]
fn server_mem_the_legacy_switch_changes_nothing() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let mut env = mem_env();
    env.extend(legacy_switches());
    let app = Daemon::start("cutover-mem", DaemonOpts { env, ..Default::default() }, |home| {
        std::fs::create_dir_all(home.join("remote/work")).unwrap();
        std::fs::write(home.join("remote/work/a.txt"), "hello\n").unwrap();
    });
    let conn = json!({ "host": MEM_ALIAS });
    let work = std::fs::canonicalize(app.home.join("remote/work")).unwrap().to_string_lossy().into_owned();
    let mut c = app.client();

    let listing = c.call("fs_list", json!({ "path": work, "conn": conn })).expect("served by hut-server");
    assert!(listing["entries"].as_array().is_some_and(|e| e.iter().any(|x| x["name"] == "a.txt")), "{listing}");
    let state = c.call("remote_state", json!({ "conn": conn })).expect("remote_state");
    assert_eq!(state["state"], "connected", "the workspace's hut-server session: {state}");
}

/// The daemon environment that runs an SSH workspace's hut-server over
/// `MemTransport`, in `{home}/remote`.
fn mem_env() -> Vec<(String, String)> {
    vec![
        ("HUT_REMOTE_MEM_SERVER".to_string(), support::server::server_bin().to_string_lossy().into_owned()),
        ("HUT_REMOTE_MEM_HOME".to_string(), "{home}/remote".to_string()),
    ]
}

/// A finished agent in `home`'s agent dir, labelled so the listing's merged
/// meta can be told from the app machine's.
fn finished_agent(home: &Path, id: &str) {
    let dir = home.join(".term-hut/agents").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("meta.jsonl"), "{\"runtime\":\"generic\",\"label\":\"on the host\"}\n").unwrap();
    std::fs::write(dir.join("out.ndjson"), "all done\n").unwrap();
    std::fs::write(dir.join("exit_code"), "0\n").unwrap();
}

/// An SSH workspace's agents come from its hut-server: `agents_list` with
/// the workspace's conn lists the host's agent dir, not this machine's.
#[test]
fn server_mem_agents_list_on_an_ssh_workspace_reads_the_hosts_agents() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let app = Daemon::start("cutover-agents-mem", DaemonOpts { env: mem_env(), ..Default::default() }, |home| {
        std::fs::create_dir_all(home.join("remote/work")).unwrap();
        finished_agent(&home.join("remote"), "ag_onhost1");
    });
    let conn = json!({ "host": MEM_ALIAS });
    let mut c = app.client();
    let rows = c.call("agents_list", json!({ "conn": conn })).expect("agents_list");
    let row = rows
        .as_array()
        .and_then(|all| all.iter().find(|a| a["id"] == "ag_onhost1"))
        .cloned()
        .unwrap_or_else(|| panic!("the host's agent wasn't listed: {rows}"));
    assert_eq!(row["meta"]["label"], "on the host", "{row}");
    let local = c.call("agents_list", json!({})).expect("agents_list here");
    assert!(
        !local.as_array().is_some_and(|all| all.iter().any(|a| a["id"] == "ag_onhost1")),
        "this machine's listing has the host's agent: {local}"
    );
}

// --- holder panes on the term cap (#48) ------------------------------------------

/// A host for the holder pane case.
fn fixture() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in("cutover", "hut-cutover", &[]))
}

/// Ends every holder on the host however the case ends.
struct ClearHolders<'a>(&'a Fixture);

impl Drop for ClearHolders<'_> {
    fn drop(&mut self) {
        self.0.exec_as("root", "pkill -9 -f '[h]ut-server hold' || true");
    }
}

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

/// The host's `hut-server attach` runs: one per pane on its own channel.
fn attaches(fx: &Fixture) -> usize {
    let out = fx.exec_as("hut", &format!("pgrep -f {} || true", q("[h]ut-server[^ ]* attach ")));
    out.lines().filter(|l| !l.trim().is_empty()).count()
}

fn wait_for(what: &str, within: Duration, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + within;
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A holder pane opened before the workspace has a session rides its own
/// channel (hut-server attach); once the session is up with `term` it moves
/// onto it, the channel goes, and nothing on the tab is repeated. A second
/// pane opened then needs no channel at all: the host's panes share the
/// session's.
#[test]
fn holder_panes_move_onto_the_term_cap_and_share_it() {
    if !enabled("remote_cutover") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearHolders(fx);
    let app = app("cutover-term-cap", fx, &[("HUT_TEST_SERVED_PANES", "1")]);
    let mut c = app.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");

    // No session yet: the pane's own channel.
    let (p1, t1) = ("hut_cutoverit_sh_one", "t-cutover-one");
    spawn_holder_pane(&mut c, fx, t1, p1);
    type_in(&mut c, t1, "echo first-$((1+1))\n");
    let mut seen1 = c.painted_until(t1, "first-2\r\n", Duration::from_secs(20));
    assert!(seen1.contains("first-2\r\n"), "{seen1:?}");
    assert_eq!(attaches(fx), 1, "its own channel");
    assert!(daemons(fx).is_empty(), "no session was made for a pane: {:?}", daemons(fx));

    // The session comes up (a command needs it): the pane moves onto it.
    call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("fs_list");
    wait_for("the pane's channel to go", Duration::from_secs(30), || attaches(fx) == 0);
    type_in(&mut c, t1, "echo second-$((2+2))\n");
    seen1 += &c.painted_until(t1, "second-4\r\n", Duration::from_secs(20));
    assert!(seen1.contains("second-4\r\n"), "typing works on the cap: {seen1:?}");
    assert_eq!(seen1.matches("first-2\r\n").count(), 1, "resumed, not replayed: {seen1:?}");

    // A second pane: on the cap from the start.
    let (p2, t2) = ("hut_cutoverit_sh_two", "t-cutover-two");
    spawn_holder_pane(&mut c, fx, t2, p2);
    type_in(&mut c, t2, "echo other-$((3+3))\n");
    let seen2 = c.painted_until(t2, "other-6\r\n", Duration::from_secs(20));
    assert!(seen2.contains("other-6\r\n"), "{seen2:?}");
    assert_eq!(attaches(fx), 0, "two panes, no channel of their own");
    assert_eq!(proxies(fx).len(), 1, "one session for the host: {:?}", proxies(fx));
    assert!(!seen1.contains("other-6") && !seen2.contains("second-4"), "each tab its own pane's bytes");
}
