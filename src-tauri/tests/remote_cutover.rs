//! The Phase 8 cut-over, end to end (docs/plans/remote-server.md, T8.1).
//!
//! The legacy SSH workspace path is deleted, and with it the switch that
//! kept it:
//!
//! - `HUT_REMOTE_LEGACY=1` changes nothing. An app started with it still runs
//!   an SSH workspace's commands on the workspace's hut-server session.
//! - The fleet listing asks an SSH host's hut-server for its agents
//!   (`agents_list` with each agent's dir snapshot), and derives each agent's
//!   state from the snapshot as it does for this machine's. An SSH host is
//!   asked only if its session is already connected.
//! - The housekeeping sweep of an SSH repo runs on the host's hut-server.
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

use serde_json::{json, Value};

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

/// The heartbeat the agents below record, far from any file's mtime, so a
/// `lastHeartbeat` equal to it came from the snapshot.
const HEARTBEAT: u64 = 1_700_000_123;

/// Two finished generic agents in `home`'s agent dir: `ag_fleetfail`
/// exited 3 with a last stderr line, `ag_fleetdone` exited 0 with a last
/// stdout line. Without their snapshots the fleet could only call them
/// "exited".
fn finished_agents(home: &Path) {
    for (id, code, out, err) in [
        ("ag_fleetfail", "3", "{\"step\":1}\n", "warming up\nboom: it broke\n"),
        ("ag_fleetdone", "0", "starting\nall done\n", ""),
    ] {
        let dir = home.join(".term-hut/agents").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("meta.jsonl"), "{\"runtime\":\"generic\",\"label\":\"fleet\"}\n").unwrap();
        std::fs::write(dir.join("out.ndjson"), out).unwrap();
        std::fs::write(dir.join("err.log"), err).unwrap();
        std::fs::write(dir.join("heartbeat"), format!("{HEARTBEAT}\n")).unwrap();
        std::fs::write(dir.join("exit_code"), format!("{code}\n")).unwrap();
    }
}

/// The fleet's `hosts` row of kind `kind`, if it has one.
fn fleet_host(fleet: &Value, kind: &str) -> Option<Value> {
    fleet["hosts"].as_array()?.iter().find(|h| h["kind"] == kind).cloned()
}

/// The fleet's entry for agent `id`.
fn fleet_agent(fleet: &Value, id: &str) -> Value {
    fleet["agents"]
        .as_array()
        .and_then(|all| all.iter().find(|a| a["id"] == id))
        .cloned()
        .unwrap_or_else(|| panic!("no fleet entry for {id}: {fleet}"))
}

/// The states `finished_agents` must derive to on a remote host tagged
/// `host`, from their snapshots: the failed one's error line and exit, the
/// finished one's summary, and both heartbeats.
fn assert_derived_from_snapshots(fleet: &Value, host: &str) {
    let fail = fleet_agent(fleet, "ag_fleetfail");
    assert_eq!(fail["host"], host, "{fail}");
    assert_eq!(fail["state"], "error", "{fail}");
    assert_eq!(fail["stateDetail"]["message"], "boom: it broke", "the last stderr line: {fail}");
    assert_eq!(fail["lastHeartbeat"], HEARTBEAT, "the heartbeat file's: {fail}");
    assert_eq!(fail["processGone"], true, "{fail}");
    let done = fleet_agent(fleet, "ag_fleetdone");
    assert_eq!(done["state"], "finished", "exit code 0: {done}");
    assert_eq!(done["stateDetail"]["summary"], "all done", "the last stdout line: {done}");
    assert_eq!(done["lastHeartbeat"], HEARTBEAT, "{done}");
}

/// An SSH host's agents reach the fleet from its hut-server, with states
/// derived from their dir snapshots, once its workspace session is
/// connected; before that the host isn't asked, and asking the fleet
/// starts no session.
#[test]
fn server_mem_the_fleet_lists_a_connected_hosts_agents_from_their_snapshots() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let app = Daemon::start("cutover-fleet-mem", DaemonOpts { env: mem_env(), ..Default::default() }, |home| {
        std::fs::create_dir_all(home.join("remote/work")).unwrap();
        finished_agents(&home.join("remote"));
    });
    let conn = json!({ "host": MEM_ALIAS });
    let work = std::fs::canonicalize(app.home.join("remote/work")).unwrap().to_string_lossy().into_owned();
    let mut c = app.client();
    let anchor = json!({ "id": "fleet-mem", "path": work, "connection": conn });
    c.call("anchors_apply", json!({ "ops": [{ "op": "upsert", "anchor": anchor }] })).expect("anchors_apply");

    let fleet = c.call("fleet_list", json!({})).expect("fleet_list");
    assert_eq!(fleet_host(&fleet, "ssh"), None, "a host with no session is not asked: {fleet}");
    let state = c.call("remote_state", json!({ "conn": conn })).expect("remote_state");
    assert_eq!(state["state"], "idle", "the fleet started a session: {state}");

    c.call("fs_list", json!({ "path": work, "conn": conn })).expect("open the workspace");
    let fleet = c.call("fleet_list", json!({})).expect("fleet_list");
    let host = fleet_host(&fleet, "ssh").unwrap_or_else(|| panic!("the connected host was not asked: {fleet}"));
    assert_eq!(host["ok"], true, "{host}");
    assert_derived_from_snapshots(&fleet, &format!("remote {MEM_ALIAS}"));
}

/// Run `script` in `dir` with a fixed git identity; panics on failure.
fn sh(dir: &Path, script: &str) {
    let out = std::process::Command::new("/bin/sh")
        .args(["-c", script])
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@hut.test")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@hut.test")
        .output()
        .expect("spawn sh");
    assert!(out.status.success(), "sh failed: {script}\n{}", String::from_utf8_lossy(&out.stderr));
}

/// The housekeeping sweep of a repo on an SSH host runs on the host's
/// hut-server, not over exec channels: the mem host's alias names no real
/// host, so only its session can reach the repo. The scan tags its rows
/// with the target's host label, and removal refuses a dirty worktree and
/// removes a safe one with its branch.
#[test]
fn server_mem_the_sweep_of_an_ssh_repo_runs_on_its_hut_server() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let app = Daemon::start("cutover-sweep-mem", DaemonOpts { env: mem_env(), ..Default::default() }, |home| {
        let repo = home.join("remote/repo");
        std::fs::create_dir_all(&repo).unwrap();
        sh(
            &repo,
            "git init -q -b main . && echo a > a.txt && git add a.txt && git commit -qm a && \
             git worktree add -q .claude/worktrees/safe -b claude/safe && \
             git worktree add -q .claude/worktrees/dirty -b claude/dirty && \
             echo wip > .claude/worktrees/dirty/wip.txt",
        );
    });
    let conn = json!({ "host": MEM_ALIAS });
    let repo = std::fs::canonicalize(app.home.join("remote/repo")).unwrap();
    let repo_s = repo.to_string_lossy().into_owned();
    let wt = |name: &str| repo.join(".claude/worktrees").join(name).to_string_lossy().into_owned();
    let mut c = app.client();

    let target = json!({ "repo": repo_s, "host": "mem box", "conn": conn });
    let scan = c.call("housekeep_scan", json!({ "targets": [target] })).expect("housekeep_scan");
    assert_eq!(scan["errors"], json!([]), "{scan}");
    let rows = scan["rows"].as_array().unwrap();
    let find = |b: &str| rows.iter().find(|r| r["branch"] == b).cloned().unwrap_or_else(|| panic!("no {b} row: {scan}"));
    let safe = find("claude/safe");
    assert_eq!((safe["host"].clone(), safe["safe"].clone(), safe["path"].clone()), (json!("mem box"), json!(true), json!(wt("safe"))));
    let dirty = find("claude/dirty");
    assert_eq!((dirty["dirty"].clone(), dirty["safe"].clone()), (json!(true), json!(false)), "{dirty}");

    let item = |name: &str| json!({ "kind": "wt", "repo": repo_s, "path": wt(name), "branch": format!("claude/{name}"), "conn": conn });
    let removed = c.call("housekeep_remove", json!({ "items": [item("dirty"), item("safe")] })).expect("housekeep_remove");
    assert_eq!(removed[0]["ok"], false, "{removed}");
    assert!(removed[0]["error"].as_str().is_some_and(|e| e.contains("refusing")), "{removed}");
    assert_eq!((removed[1]["ok"].clone(), removed[1]["branchDeleted"].clone()), (json!(true), json!(true)), "{removed}");
    assert!(Path::new(&wt("dirty")).join("wip.txt").exists(), "the dirty worktree was touched");
    assert!(!Path::new(&wt("safe")).exists(), "the safe worktree is still there");
}
