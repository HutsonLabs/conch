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
//! `server_mem` runs the local `hut-server` over `MemTransport`
//! (`HUT_REMOTE_MEM_SERVER`), so it needs no docker. All are gated behind
//! `HUT_SSH_IT=1` with the other suites that boot the app, and run one at a
//! time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_cutover
//! ```

mod support;

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde_json::json;

use support::daemon::{Daemon, DaemonOpts};
use support::install::enabled;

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
