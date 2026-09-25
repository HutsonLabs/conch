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
    let mut env = vec![
        ("HUT_REMOTE_MEM_SERVER".to_string(), support::server::server_bin().to_string_lossy().into_owned()),
        ("HUT_REMOTE_MEM_HOME".to_string(), "{home}/remote".to_string()),
    ];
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
