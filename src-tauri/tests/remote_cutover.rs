//! The Phase 8 cut-over, end to end (docs/plans/remote-server.md, T8.1).
//!
//! The legacy SSH workspace path and peer `dispatch/1` forwarding are
//! deleted, and with them the switches that kept them:
//!
//! - `HUT_REMOTE_LEGACY=1` and `HUT_PEER_LEGACY=1` change nothing. An app
//!   started with them still runs an SSH workspace's commands, and a paired
//!   device's, on the workspace's hut-server session.
//! - A command hut-server doesn't serve, sent at a paired device, is refused
//!   here. It used to be forwarded whole and run by the device.
//! - What the frontend asks a paired device beyond the file, search, git,
//!   lsp, pty and agents commands (its workspace document, a folder typed
//!   for it, which language servers it has) is still answered by the
//!   device, now through its hut-server: the same answer the device gives
//!   itself.
//! - The fleet listing asks an SSH host's and a paired device's hut-server
//!   for their agents (`agents_list` with each agent's dir snapshot), and
//!   derives each agent's state from the snapshot as it does for this
//!   machine's. An SSH host is asked only if its session is already
//!   connected; a paired device's session is opened for the listing if it
//!   has none (bounded by the fleet's per-host deadline).
//! - Only the app that serves paired clients publishes its workspace
//!   document for hut-server, so another instance under the same home
//!   can't overwrite the copy a paired client mirrors.
//!
//! `server_mem` runs the local `hut-server` over `MemTransport`
//! (`HUT_REMOTE_MEM_SERVER`), so it needs no docker; the peer cases start a
//! pair of daemons (`support::peer`). All are gated behind `HUT_SSH_IT=1`
//! with the other suites that boot the app, and run one at a time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_cutover
//! ```

mod support;

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use support::assets::{host_release, AssetServer};
use support::daemon::{Daemon, DaemonOpts, WsClient};
use support::install::enabled;
use support::peer::{PairOpts, PeerPair};

/// Held for a whole case: each starts its own daemons.
fn serial() -> MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

/// Both legacy switches, as a daemon's environment.
fn legacy_switches() -> Vec<(String, String)> {
    vec![("HUT_REMOTE_LEGACY".into(), "1".into()), ("HUT_PEER_LEGACY".into(), "1".into())]
}

/// A hut-server pair whose device installs from `assets`, with `tweak`
/// applied to the options first.
fn pair(name: &str, assets: &AssetServer, tweak: impl FnOnce(&mut PairOpts)) -> PeerPair {
    let mut opts = PairOpts::server(host_release(), &assets.base());
    tweak(&mut opts);
    PeerPair::start_with(name, opts)
}

fn at(pair: &PeerPair, c: &mut WsClient, cmd: &str, mut args: Value) -> Result<Value, String> {
    args["conn"] = pair.conn();
    c.call(cmd, args)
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

/// `HUT_PEER_LEGACY=1` on both daemons no longer keeps `dispatch/1`: a
/// paired device's workspace runs on the client's hut-server there.
#[test]
fn server_peer_the_legacy_switch_changes_nothing() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let assets = AssetServer::with(host_release());
    let pair = pair("cutover-peer-switch", &assets, |opts| {
        opts.local_env.extend(legacy_switches());
        opts.remote_env.extend(legacy_switches());
    });
    let home = pair.remote.home.to_string_lossy().into_owned();
    let mut c = pair.client();

    let listing = at(&pair, &mut c, "fs_list", json!({ "path": home })).expect("served by the device's hut-server");
    assert!(listing["entries"].is_array(), "{listing}");
    let state = at(&pair, &mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "connected", "the device's hut-server session: {state}");
    let installed = pair.remote.home.join(".hut_server").join(host_release().binary_name());
    assert!(installed.is_file(), "the client's hut-server was installed on the device");
}

/// A command hut-server doesn't serve is refused for a paired device, not
/// forwarded over `dispatch/1` and run there, and not run here either.
#[test]
fn server_peer_a_command_its_server_does_not_serve_is_refused() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let assets = AssetServer::with(host_release());
    let pair = pair("cutover-peer-refused", &assets, |_| {});
    let mut c = pair.client();
    at(&pair, &mut c, "fs_list", json!({ "path": pair.remote.home.to_string_lossy() })).expect("warm session");

    let refused = at(&pair, &mut c, "cli_status", json!({}));
    assert!(refused.is_err(), "cli_status at a paired device ran somewhere: {refused:?}");
}

/// The frontend's own questions for a paired device (anchors.js,
/// lsp.js) are answered by the device through its hut-server, exactly as
/// the device answers them for itself.
#[test]
fn server_peer_the_devices_document_folders_and_probes_still_answer() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let assets = AssetServer::with(host_release());
    let pair = pair("cutover-peer-ui", &assets, |_| {});
    let home = pair.remote.home.to_string_lossy().into_owned();
    let mut device = pair.remote.client();
    device
        .call("anchors_apply", json!({ "ops": [{ "op": "upsert", "anchor": { "id": "cutover-anchor", "path": home } }] }))
        .expect("remote: anchors_apply");
    let mut c = pair.client();

    for (cmd, args) in [
        ("anchors_load", json!({})),
        ("resolve_local_dir", json!({ "path": "~" })),
        ("nav_probe", json!({ "names": ["sh", "hut-no-such-binary"] })),
    ] {
        let own = device.call(cmd, args.clone()).unwrap_or_else(|e| panic!("remote: {cmd}: {e}"));
        let asked = at(&pair, &mut c, cmd, args).unwrap_or_else(|e| panic!("{cmd} at the device: {e}"));
        assert_eq!(asked, own, "{cmd}: the device's own answer");
    }
    let state = at(&pair, &mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "connected", "answered through the device's hut-server session: {state}");
}

/// "Add folder on <device>" (anchors.js addPeerFolder) changes the device's
/// own workspace list, which lives in the device's app: the client's
/// `anchors_apply` with the device's conn runs there and answers with the
/// device's document, the device itself sees the folder, and this machine's
/// list is untouched. A folder the device doesn't have is refused with the
/// device's own reason, and nothing is added anywhere.
#[test]
fn server_peer_a_folder_added_on_the_device_lands_in_its_own_list() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let assets = AssetServer::with(host_release());
    let pair = pair("cutover-peer-add", &assets, |opts| {
        opts.remote_setup = Some(Box::new(|home| std::fs::create_dir_all(home.join("work/added")).unwrap()));
    });
    let folder = pair.remote.home.join("work/added").to_string_lossy().into_owned();
    let mut c = pair.client();
    let mut device = pair.remote.client();
    let has = |doc: &Value, path: &str| {
        doc["anchors"].as_array().is_some_and(|all| all.iter().any(|a| a["path"] == path))
    };

    let upsert = |id: &str, path: &str| json!({ "ops": [{ "op": "upsert", "anchor": { "id": id, "path": path } }] });
    let doc = at(&pair, &mut c, "anchors_apply", upsert("cutover-added", &folder))
        .expect("anchors_apply at the device");
    assert!(has(&doc, &folder), "the answer is the device's document with the folder: {doc}");
    let own = device.call("anchors_load", json!({})).expect("remote: anchors_load");
    assert!(has(&own, &folder), "the device's own list has the folder: {own}");
    assert_eq!(doc["rev"], own["rev"], "the answer is the device's current document: {doc} vs {own}");
    let mine = c.call("anchors_load", json!({})).expect("local: anchors_load");
    assert!(!has(&mine, &folder), "this machine's list is untouched: {mine}");

    let missing = pair.remote.home.join("work/no-such-folder").to_string_lossy().into_owned();
    let err = at(&pair, &mut c, "anchors_apply", upsert("cutover-missing", &missing))
        .expect_err("a folder the device doesn't have");
    assert!(!err.contains("can't run on a paired device"), "refused by the device, not here: {err}");
    let own = device.call("anchors_load", json!({})).expect("remote: anchors_load");
    assert!(!has(&own, &missing), "nothing was added on the device: {own}");
    let mine = c.call("anchors_load", json!({})).expect("local: anchors_load");
    assert!(!has(&mine, &missing), "nor here: {mine}");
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
    assert_derived_from_snapshots(&fleet, &format!("ssh {MEM_ALIAS}"));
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

/// An SSH host has no workspace document to mirror: `anchors_load` there
/// is an error, never an empty list the UI would take for a host with no
/// workspaces.
#[test]
fn server_mem_anchors_load_on_an_ssh_host_is_an_error() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let app = Daemon::start("cutover-anchors-ssh", DaemonOpts { env: mem_env(), ..Default::default() }, |home| {
        std::fs::create_dir_all(home.join("remote")).unwrap();
    });
    let mut c = app.client();
    let got = c.call("anchors_load", json!({ "conn": { "host": MEM_ALIAS } }));
    let err = got.expect_err("anchors_load on an SSH host answered");
    assert!(err.contains("published"), "the server's reason: {err}");
}

/// A paired device's agents reach the fleet from its hut-server, derived
/// from their snapshots, even before any workspace on it is open: the
/// listing opens the device's session for itself, bounded by the fleet's
/// per-host deadline. A device that can't be reached is listed the way an
/// offline host is (not ok, with why, and no agents), and the next listing
/// once it is back asks it again.
#[test]
fn server_peer_the_fleet_opens_a_devices_session_to_list_its_agents() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    let assets = AssetServer::with(host_release());
    let pair = pair("cutover-fleet-peer", &assets, |opts| {
        opts.remote_setup = Some(Box::new(|home| finished_agents(home)));
    });
    let mut c = pair.client();

    // The device's recorded address, pointed at a port nothing listens on.
    let pairings = pair.local.home.join(".term.hut/peer/pairings.json");
    let recorded = std::fs::read_to_string(&pairings).unwrap();
    let doc: Value = serde_json::from_str(&recorded).unwrap();
    let address = doc["pairings"][0]["address"].as_str().expect("a recorded address").to_string();
    let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().to_string();
    std::fs::write(&pairings, recorded.replace(&address, &dead)).unwrap();

    let asked = std::time::Instant::now();
    let fleet = c.call("fleet_list", json!({})).expect("fleet_list");
    assert!(asked.elapsed() < std::time::Duration::from_secs(15), "an offline device held up the fleet");
    let device = fleet_host(&fleet, "peer").unwrap_or_else(|| panic!("the paired device is listed: {fleet}"));
    assert_eq!(device["ok"], false, "an unreachable device answered: {device}");
    assert!(device["error"].as_str().is_some_and(|e| !e.is_empty()), "no reason given: {device}");
    assert!(
        !fleet["agents"].as_array().unwrap().iter().any(|a| a["hostKind"] == "peer"),
        "agents from a device never reached: {fleet}"
    );

    std::fs::write(&pairings, recorded).unwrap();
    let fleet = c.call("fleet_list", json!({})).expect("fleet_list");
    let device = fleet_host(&fleet, "peer").unwrap();
    assert_eq!(device["ok"], true, "the device was not asked once back: {device}");
    let tag = device["tag"].as_str().unwrap().to_string();
    assert_derived_from_snapshots(&fleet, &tag);
}

/// Only the app that serves paired clients publishes its workspace
/// document: an instance with pairing on whose peer port is taken (another
/// term.hut under the same home already serves) leaves the published copy
/// alone, and one that serves publishes every change.
#[test]
fn only_the_app_serving_peers_publishes_its_workspace_document() {
    if !enabled("remote_cutover") {
        return;
    }
    let _serial = serial();
    // Pairing on from launch (`peer::gate`), so each app tries its peer port.
    let pairing_on = |home: &Path| {
        std::fs::create_dir_all(home.join(".term.hut/peer")).unwrap();
        std::fs::write(home.join(".term.hut/peer/enabled"), "on\n").unwrap();
    };
    let published = |home: &Path| home.join(".term-hut/server/anchors.json");
    let upsert = |home: &Path| {
        let path = home.to_string_lossy().into_owned();
        json!({ "ops": [{ "op": "upsert", "anchor": { "id": "published-anchor", "path": path } }] })
    };

    let taken = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
    let port = taken.local_addr().unwrap().port().to_string();
    let env = vec![("HUT_PEER_PORT".to_string(), port), ("HUT_PEER_MDNS".to_string(), "0".to_string())];
    let second = Daemon::start("cutover-publish-taken", DaemonOpts { env, ..Default::default() }, pairing_on);
    second.client().call("anchors_apply", upsert(&second.home)).expect("anchors_apply");
    assert!(!published(&second.home).exists(), "an app not serving peers published its document");
    drop(second);

    let free = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap().local_addr().unwrap().port().to_string();
    let env = vec![("HUT_PEER_PORT".to_string(), free), ("HUT_PEER_MDNS".to_string(), "0".to_string())];
    let serving = Daemon::start("cutover-publish-serving", DaemonOpts { env, ..Default::default() }, pairing_on);
    let doc = serving.client().call("anchors_apply", upsert(&serving.home)).expect("anchors_apply");
    let copy: Value = serde_json::from_str(&std::fs::read_to_string(published(&serving.home)).expect("published"))
        .unwrap();
    assert_eq!(copy["rev"], doc["rev"], "the serving app's current document: {copy}");
    drop(taken);
}
