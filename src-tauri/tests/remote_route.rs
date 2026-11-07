//! An SSH workspace served by hut-server, end to end
//! (docs/plans/remote-server.md, T3.2, C4.1/D4.1).
//!
//! The app (`th web`, `support::daemon`) is pointed at an sshd fixture host
//! and sent the same invoke frames the frontend sends. Its first `fs`,
//! `search` or `git` command for the host must:
//! - install the real `hut-server` (cross-built, served by the fixture's
//!   release-asset server) with `src/remote/install.rs`;
//! - open ONE exec channel on the pooled SSH connection running
//!   `<binary> proxy --identifier <workspace>` (`SshTransport`);
//! - hand the command to that session's `RemoteClient`, as every later
//!   command for the host is handed, however many race to be first.
//!
//! The session reports itself with the app contract the UI builds against
//! (src/remote/session.rs): `remote://state`, `remote://incident` and
//! `remote://restarted` events, and the `remote_state` / `remote_remedy`
//! commands. A proxy that dies is replaced with `proxy --reconnect` on the
//! same daemon; a daemon that dies (the proxy exits 90,
//! `hut_proto::proxy_exit`) is replaced by a fresh one, reported once.
//!
//! What proves a command went through the server rather than the legacy
//! SFTP/exec arms: the daemon's handshake log (`client hello`, one per
//! session), a host with no sftp subsystem on which every `fs` command still
//! works, and 24 reads in flight at once, past the `MaxSessions` limit of 10
//! that one exec channel per legacy command runs into.
//!
//! Panes held by shell holders on the host (`terminal.backend = "holder"`,
//! #43, src/remote/holders.rs) are the other route: `pty_spawn` with a pane
//! id keeps its own SSH channel (`Route::SshTerminal`), which runs
//! `hut-server attach` (installing hut-server and starting the pane's
//! `hut-server hold` over exec channels first) instead of a tmux client. The
//! pane survives a dropped connection, an app restart and the daemon being
//! killed (it never needs the daemon), a plain `ssh -t host hut-server
//! attach <pane>` joins the same shell (#45), and a pane made in tmux before
//! the setting changed stays in tmux.
//! A browser never gets persistent shells, so these cases start the app with
//! `HUT_TEST_SERVED_PANES=1`, under which `th web` serves them as the
//! webview gets them.
//!
//! Gated behind `HUT_SSH_IT=1`, in its own fixture scope (`route`), because
//! the cases kill hut-server processes on the host. They run one at a time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_route
//! ```

mod support;

use std::sync::{Arc, Barrier, MutexGuard, OnceLock};
use std::time::Duration;

use hut_proto::caps::{command_caps, Cap, RequestClass, Route};
use hut_proto::ConnectStatus;
use serde_json::{json, Value};

use support::daemon::{Daemon, WsClient};
use support::install::{assert_zed_order, enabled, q, serial, Fixture, SETTING_DIR};
use support::route::{
    app, call, conn, daemons, dead_conn, drain_events, hellos, named, proxies, reset_servers, wait_state,
};

const SCOPE: &str = "route";

/// The route suite's host.
fn fixture() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-route", &[]))
}

/// A host with no sftp subsystem: every legacy `fs` arm fails on it.
fn no_sftp() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-route-no-sftp", &["--no-sftp"]))
}

/// One case at a time, on a host with no hut-server running, and a fresh
/// app with no session yet.
fn start(fx: &Fixture, name: &str) -> (MutexGuard<'static, ()>, Daemon) {
    let guard = serial();
    reset_servers(fx);
    (guard, app(name, fx, &[]))
}

fn repo(fx: &Fixture) -> String {
    format!("{}/repo", fx.home())
}

/// The `remote://state` payloads for `conn` among `events`.
fn states_for(events: &[(String, Value)], conn: &Value) -> Vec<Value> {
    named(events, "remote://state").into_iter().filter(|s| &s["conn"] == conn).collect()
}

// --- the first command -------------------------------------------------------------

#[test]
fn the_first_command_installs_the_server_and_starts_one_proxy() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-first");
    let mut obs = app.client();
    let mut c = app.client();

    let listing = call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("fs_list over hut-server");
    assert!(listing["entries"].as_array().is_some_and(|e| !e.is_empty()), "{listing}");

    assert!(fx.exists(&fx.default_binary()), "the first command installed {}", fx.default_binary());
    let px = proxies(fx);
    assert_eq!(px.len(), 1, "one proxy: {px:?}");
    assert!(px[0].1.starts_with(&fx.default_binary()), "the proxy is the installed binary: {px:?}");
    assert!(px[0].1.contains(" proxy --identifier "), "{px:?}");
    assert!(!px[0].1.contains("--reconnect"), "a first connect is fresh: {px:?}");
    assert_eq!(daemons(fx).len(), 1, "one daemon: {:?}", daemons(fx));
    assert_eq!(hellos(fx), 1, "one handshake");

    // The chip saw connecting (through Zed's stages, in order) and then
    // connected, all for this anchor.
    let states = states_for(&drain_events(&mut obs, Duration::from_secs(2)), &conn());
    assert_eq!(states.first().map(|s| s["state"].clone()), Some(json!("connecting")), "{states:?}");
    assert_eq!(states.last().map(|s| s["state"].clone()), Some(json!("connected")), "{states:?}");
    let stages: Vec<ConnectStatus> = states
        .iter()
        .filter(|s| s["state"] == "connecting" && !s["status"].is_null())
        .map(|s| serde_json::from_value(s["status"].clone()).expect("status is a ConnectStatus"))
        .collect();
    assert_zed_order(&stages);
    for stage in [ConnectStatus::Connecting, ConnectStatus::StartingProxy, ConnectStatus::Handshaking] {
        assert!(stages.contains(&stage), "{stage:?} was reported: {stages:?}");
    }

    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "connected", "{state}");
    assert_eq!(state["conn"], conn(), "{state}");
}

/// T3.2: five commands fired at once at a workspace with no session (a
/// window restoring its panes) open one session, not five. Each extra fresh
/// proxy would kill the daemon the previous one started.
#[test]
fn five_concurrent_first_commands_open_one_session() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-five");
    let mut obs = app.client();

    let barrier = Arc::new(Barrier::new(5));
    let threads: Vec<_> = (0..5)
        .map(|_| {
            let mut c = app.client();
            let barrier = barrier.clone();
            let path = repo(fx);
            std::thread::spawn(move || {
                barrier.wait();
                call(&mut c, "fs_list", json!({ "path": path }))
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap().expect("every first command is served");
    }

    assert_eq!(hellos(fx), 1, "one handshake for five first commands");
    assert_eq!(proxies(fx).len(), 1, "{:?}", proxies(fx));
    let states = states_for(&drain_events(&mut obs, Duration::from_secs(2)), &conn());
    assert_eq!(states.iter().filter(|s| s["state"] == "connected").count(), 1, "{states:?}");
}

// --- losing the proxy or the daemon ------------------------------------------------

/// A proxy that dies (its ssh channel dropped, the process killed) is
/// replaced with `proxy --reconnect`, which attaches to the same daemon: no
/// new handshake, no "server restarted".
#[test]
fn a_killed_proxy_resumes_the_same_daemon_with_reconnect() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-proxy");
    let mut c = app.client();
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).unwrap();
    let before = daemons(fx);
    assert_eq!(before.len(), 1);
    let mut obs = app.client();

    // `[ ]` keeps the pattern from matching the `sh -c` running this pkill.
    fx.exec_as("root", "pkill -9 -f '[ ]proxy --identifier '");
    assert!(wait_state(&mut obs, &conn(), "reconnecting", Duration::from_secs(20)).is_some(), "the chip says reconnecting");
    assert!(wait_state(&mut obs, &conn(), "connected", Duration::from_secs(40)).is_some(), "and recovers");

    call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("served after the reconnect");
    assert_eq!(daemons(fx), before, "the same daemon serves the workspace");
    let px = proxies(fx);
    assert_eq!(px.len(), 1, "{px:?}");
    assert!(px[0].1.split_whitespace().any(|a| a == "--reconnect"), "the new proxy attached with --reconnect: {px:?}");
    assert_eq!(hellos(fx), 1, "a resumed session needs no new handshake");
    let events = drain_events(&mut obs, Duration::from_secs(2));
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
    assert!(named(&events, "remote://incident").is_empty(), "a recovered link is no incident: {events:?}");
}

/// A daemon that dies takes its session with it: `proxy --reconnect` finds
/// no daemon and exits 90, the client starts a fresh one, and the user sees
/// one `remote://restarted`.
#[test]
fn a_killed_daemon_is_restarted_and_reported_once() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-daemon");
    let mut c = app.client();
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).unwrap();
    let before = daemons(fx);
    assert_eq!(before.len(), 1);
    let mut obs = app.client();

    fx.exec_as("root", &format!("kill -9 {}", before[0].0));
    let (_, restarted) = obs
        .wait_event(Duration::from_secs(40), |n, p| n == "remote://restarted" && p["conn"] == conn())
        .expect("remote://restarted");
    assert_eq!(restarted, json!({ "conn": conn(), "rehydrated": 0 }));

    call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("served by the fresh daemon");
    let after = daemons(fx);
    assert_eq!(after.len(), 1, "{after:?}");
    assert_ne!(after[0].0, before[0].0, "a fresh daemon");
    assert_eq!(hellos(fx), 2, "the fresh daemon got its own handshake");
    let more = drain_events(&mut obs, Duration::from_secs(2));
    assert!(named(&more, "remote://restarted").is_empty(), "reported once: {more:?}");
}

// --- when the host can't be reached --------------------------------------------------

/// Commands for a host that refuses connections fail together, as one
/// incident with its stage, and the chip shows why. Retry makes a new
/// attempt; failing again is the same incident, not a second message.
#[test]
fn an_unreachable_host_is_one_incident() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-dead");
    let mut obs = app.client();

    let threads: Vec<_> = (0..5)
        .map(|_| {
            let mut c = app.client();
            std::thread::spawn(move || c.call("fs_list", json!({ "path": "/tmp", "conn": dead_conn() })))
        })
        .collect();
    let errors: Vec<String> = threads.into_iter().map(|t| t.join().unwrap().expect_err("the host is down")).collect();
    assert!(errors.iter().all(|e| !e.is_empty()), "{errors:?}");

    let events = drain_events(&mut obs, Duration::from_secs(3));
    let incidents: Vec<Value> =
        named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == dead_conn()).collect();
    assert_eq!(incidents.len(), 1, "one incident for five commands: {incidents:?}");
    assert_eq!(incidents[0]["error"]["stage"], "connect", "{incidents:?}");
    assert_eq!(incidents[0]["error"]["kind"], "transient", "{incidents:?}");

    let mut c = app.client();
    let state = c.call("remote_state", json!({ "conn": dead_conn() })).expect("remote_state");
    assert_eq!(state["state"], "disconnected", "{state}");
    // The same failure the incident named. Not the whole error: a transient
    // first-connect failure keeps retrying in the background (#11), so by now
    // `tried` may list that round's attempts too.
    for field in ["stage", "kind", "remedy", "detail"] {
        assert_eq!(state["error"][field], incidents[0]["error"][field], "{field}: {state}");
    }

    c.call("remote_remedy", json!({ "conn": dead_conn(), "remedy": "Retry" })).expect("Retry");
    assert!(wait_state(&mut obs, &dead_conn(), "connecting", Duration::from_secs(10)).is_some(), "Retry tries again");
    assert!(wait_state(&mut obs, &dead_conn(), "disconnected", Duration::from_secs(90)).is_some());
    let more = drain_events(&mut obs, Duration::from_secs(2));
    assert!(
        named(&more, "remote://incident").iter().all(|i| i["conn"] != dead_conn()),
        "the same incident, not a second message: {more:?}"
    );
}

// --- remedies ---------------------------------------------------------------------------

#[test]
fn remedies_answer_the_server_log_and_the_diagnostics() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-remedy");
    let mut c = app.client();
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).unwrap();

    let log = call(&mut c, "remote_remedy", json!({ "remedy": "ShowServerLog" })).expect("ShowServerLog");
    assert!(log.as_str().is_some_and(|l| l.contains("client hello")), "the daemon's log: {log}");

    let diag = call(&mut c, "remote_remedy", json!({ "remedy": "CopyDiagnostics" })).expect("CopyDiagnostics");
    let text = diag.as_str().unwrap_or_else(|| panic!("diagnostics are text: {diag}"));
    for check in ["connect", "install", "handshake", "read"] {
        assert!(text.contains(check), "the doctor report names {check}: {text}");
    }

    assert!(call(&mut c, "remote_remedy", json!({ "remedy": "MakeItWork" })).is_err(), "not a remedy");
}

// --- what goes through the session ------------------------------------------------------

/// Args for every `fs` command the cap table routes, on a scratch dir of the
/// host, with a local file for `fs_copy_in` (whose `src` is on this machine).
fn fs_cases(fx: &Fixture, dir: &str, local: &str) -> Vec<(&'static str, Value)> {
    fx.sh(&format!(
        "rm -rf {d} && mkdir -p {d}/sub && printf 'text\\n' > {d}/a.txt && printf 'gone\\n' > {d}/trash.txt",
        d = support::install::q(dir)
    ));
    vec![
        ("fs_list", json!({ "path": dir })),
        ("fs_read_text", json!({ "path": format!("{dir}/a.txt") })),
        ("fs_read_bytes", json!({ "path": format!("{dir}/a.txt") })),
        ("fs_read_head", json!({ "path": format!("{dir}/a.txt"), "max": 2 })),
        ("fs_write_text", json!({ "path": format!("{dir}/a.txt"), "contents": "saved\n" })),
        ("fs_create", json!({ "path": format!("{dir}/made.txt"), "isDir": false })),
        ("fs_rename", json!({ "from": format!("{dir}/made.txt"), "to": format!("{dir}/sub/moved.txt"), "overwrite": false, "keepBoth": false })),
        ("fs_trash", json!({ "path": format!("{dir}/trash.txt") })),
        ("fs_copy_in", json!({ "src": local, "destDir": dir, "overwrite": false, "keepBoth": false })),
        ("ssh_realpath", json!({ "path": format!("{dir}/sub/..") })),
        ("history_list", json!({ "path": format!("{dir}/a.txt") })),
        ("history_record", json!({ "path": format!("{dir}/a.txt"), "contents": "restored\n", "from": 1 })),
        ("history_read", json!({ "hash": hut_core::fs::content_hash(b"restored\n") })),
    ]
}

/// Every `fs` command works on a host with no sftp subsystem, which no
/// legacy `fs` arm survives.
#[test]
fn every_fs_command_is_served_without_sftp() {
    if !enabled("remote_route") {
        return;
    }
    let fx = no_sftp();
    let (_serial, app) = start(fx, "route-nosftp");
    let mut c = app.client();
    let dir = format!("{}/work/route-nosftp", fx.home());
    let local = format!("/tmp/hut-route-drop-{}.txt", std::process::id());
    std::fs::write(&local, "dropped\n").unwrap();

    let cases = fs_cases(fx, &dir, &local);
    let mut routed: Vec<&str> = command_caps()
        .iter()
        .filter(|c| c.route == Route::Cap(Cap::Fs))
        .map(|c| c.name)
        .collect();
    let mut covered: Vec<&str> = cases.iter().map(|(cmd, _)| *cmd).collect();
    routed.sort_unstable();
    covered.sort_unstable();
    assert_eq!(covered, routed, "a case for every fs command");

    let mut failed = Vec::new();
    for (cmd, args) in cases {
        if let Err(e) = call(&mut c, cmd, args.clone()) {
            failed.push(format!("{cmd} {args}: {e}"));
        }
    }
    let _ = std::fs::remove_file(&local);
    assert!(failed.is_empty(), "fs commands not served without sftp:\n{}", failed.join("\n"));
    assert_eq!(fx.sh(&format!("cat {}/a.txt", support::install::q(&dir))), "saved\n");
    assert_eq!(fx.sh(&format!("cat {}/hut-route-drop-{}.txt", support::install::q(&dir), std::process::id())), "dropped\n");
}

/// Args for every `search` and `git` read on the seeded repo.
fn read_cases(fx: &Fixture) -> Vec<(&'static str, Value)> {
    let r = repo(fx);
    let head = fx.sh(&format!("git -C {} rev-parse HEAD", support::install::q(&r))).trim().to_string();
    vec![
        ("content_search", json!({ "root": r, "query": "needle", "isRegex": false, "caseSensitive": false, "wholeWord": false })),
        ("fs_search", json!({ "root": r, "query": "main" })),
        ("git_status", json!({ "path": r })),
        ("git_diff_stat", json!({ "path": r })),
        ("git_file_diff", json!({ "path": r, "file": "README.md", "staged": false })),
        ("git_review_base", json!({ "path": r })),
        ("git_gutter_diff", json!({ "path": r, "file": "README.md" })),
        ("git_blame_line", json!({ "path": r, "file": "alpha.txt", "line": 1 })),
        ("git_log", json!({ "path": r, "limit": 10, "skip": 0 })),
        ("git_show", json!({ "path": r, "hash": head })),
        ("git_branches", json!({ "path": r })),
        ("git_stash_list", json!({ "path": r })),
        ("git_submodule_status", json!({ "path": r })),
        ("git_check_lfs", json!({ "path": r, "file": "alpha.txt" })),
        ("list_worktrees", json!({ "repoPath": r })),
    ]
}

/// 24 search and git reads in flight at once all succeed: they share the
/// session's one channel. Legacy opens a channel per command and sshd
/// refuses those past `MaxSessions` (10).
#[test]
fn search_and_git_reads_share_one_channel() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-reads");
    let mut c = app.client();
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).unwrap();

    let cases = read_cases(fx);
    let mut routed: Vec<&str> = command_caps()
        .iter()
        .filter(|c| matches!(c.route, Route::Cap(Cap::Search | Cap::Git)) && c.class == RequestClass::Read)
        .map(|c| c.name)
        .collect();
    let mut covered: Vec<&str> = cases.iter().map(|(cmd, _)| *cmd).collect();
    routed.sort_unstable();
    covered.sort_unstable();
    assert_eq!(covered, routed, "a case for every search and git read");

    let barrier = Arc::new(Barrier::new(24));
    let threads: Vec<_> = (0..24)
        .map(|i| {
            let (cmd, args) = cases[i % cases.len()].clone();
            let mut c: WsClient = app.client();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                call(&mut c, cmd, args.clone()).map_err(|e| format!("{cmd} {args}: {e}"))
            })
        })
        .collect();
    let failed: Vec<String> = threads.into_iter().filter_map(|t| t.join().unwrap().err()).collect();
    assert!(failed.is_empty(), "{} of 24 reads failed:\n{}", failed.len(), failed.join("\n"));
    assert_eq!(hellos(fx), 1, "all on the one session");
}

// --- the window's remote settings --------------------------------------------------------

/// A host whose `$HOME` is mounted `noexec`: neither `~/.hut_server` nor the
/// `$XDG_DATA_HOME` dir can run the binary.
fn noexec() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-route-noexec", &["--noexec-home"]))
}

/// The window sends its `remote.*` settings with `remote_settings`. On a
/// `noexec` host the first connect asks for `remote.server_dir`; once the
/// window sends it, Retry installs there and the workspace connects.
#[test]
fn the_server_dir_setting_from_the_window_steers_the_install() {
    if !enabled("remote_route") {
        return;
    }
    let fx = noexec();
    let (_serial, app) = start(fx, "route-server-dir");
    fx.reset();
    let mut obs = app.client();
    let mut c = app.client();

    let e = call(&mut c, "fs_list", json!({ "path": fx.home() })).expect_err("nowhere to install");
    assert!(e.contains("remote.server_dir"), "the error names the setting: {e}");
    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["error"]["remedy"], "set_server_directory", "{state}");

    c.call("remote_settings", json!({ "serverDir": SETTING_DIR })).expect("remote_settings");
    call(&mut c, "remote_remedy", json!({ "remedy": "Retry" })).expect("Retry");
    assert!(wait_state(&mut obs, &conn(), "connected", Duration::from_secs(90)).is_some(), "Retry used the setting");

    call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("served from the setting's dir");
    let px = proxies(fx);
    assert_eq!(px.len(), 1, "{px:?}");
    assert!(px[0].1.starts_with(&fx.setting_binary()), "the proxy runs from remote.server_dir: {px:?}");
}

/// A host of its own for the upload case: the suite's earlier apps live
/// until the test process exits, and their sessions on [`fixture`] would
/// install there again (by host download) once its binary is removed.
fn upload_host() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-route-upload", &[]))
}

/// `remote.upload_binary_over_ssh` from the window: the first connect
/// downloads on this machine and uploads, even though the host has curl.
#[test]
fn the_upload_setting_from_the_window_skips_the_host_download() {
    if !enabled("remote_route") {
        return;
    }
    let fx = upload_host();
    let (_serial, app) = start(fx, "route-upload");
    fx.reset();
    let mut c = app.client();

    c.call("remote_settings", json!({ "uploadBinaryOverSsh": true })).expect("remote_settings");
    call(&mut c, "fs_list", json!({ "path": fx.home() })).expect("installed by upload");
    // The asset log is shared with the namespace's other hosts, so only this
    // host's absence and some download elsewhere are certain.
    let (remote, local) = fx.split_log();
    assert!(remote.is_empty(), "the host downloaded: {remote:?}");
    assert!(!local.is_empty(), "nothing was downloaded to upload");
    assert!(fx.exists(&fx.default_binary()));
}

// --- a binary that vanished from the host -----------------------------------------------

/// The verified binary is removed from the host (another client's disk-full
/// cleanup, the user) and its daemon dies. Starting the cached path now
/// fails (exit 127); that must not repeat until the app restarts: the next
/// attempt installs again.
#[test]
fn a_binary_removed_from_the_host_is_installed_again() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "route-vanished");
    let mut c = app.client();
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).unwrap();
    let mut obs = app.client();

    fx.exec_as("root", &format!("rm -f {}", q(&fx.default_binary())));
    fx.exec_as("root", "pkill -9 -f '[h]ut-server' || true");

    // The client's own recovery may get there by itself; if it gives up,
    // Retry must.
    let settled = obs
        .wait_event(Duration::from_secs(60), |n, p| {
            n == "remote://state" && p["conn"] == conn() && (p["state"] == "connected" || p["state"] == "disconnected")
        })
        .map(|(_, p)| p);
    if settled.as_ref().is_some_and(|p| p["state"] == "disconnected") {
        call(&mut c, "remote_remedy", json!({ "remedy": "Retry" })).expect("Retry");
        assert!(
            wait_state(&mut obs, &conn(), "connected", Duration::from_secs(90)).is_some(),
            "Retry installs the binary again"
        );
    } else {
        assert!(settled.is_some(), "the session never settled");
    }

    call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("served by a reinstalled binary");
    assert!(fx.exists(&fx.default_binary()), "installed again at {}", fx.default_binary());
}

// --- panes in shell holders (Route::SshTerminal, #43) -------------------------------------

/// A `th web` that serves persistent shells as the webview gets them.
fn pane_app(fx: &Fixture, name: &str) -> Daemon {
    app(name, fx, &[("HUT_TEST_SERVED_PANES", "1")])
}

/// Open (or re-open) terminal `term` on pane `pane` of the fixture host.
fn spawn_pane(c: &mut WsClient, fx: &Fixture, term: &str, pane: &str) -> u64 {
    let gen = call(
        c,
        "pty_spawn",
        json!({ "termId": term, "cwd": fx.home(), "cols": 80, "rows": 24, "session": pane, "project": "proj" }),
    )
    .unwrap_or_else(|e| panic!("pty_spawn {pane}: {e}"));
    gen.as_u64().expect("a generation")
}

fn type_in(c: &mut WsClient, term: &str, text: &str) {
    call(c, "pty_write", json!({ "termId": term, "data": text })).expect("pty_write");
}

/// The host's live holders, `(pane, pid)`.
fn holders(fx: &Fixture) -> Vec<(String, u64)> {
    let out = fx.exec_as("hut", &format!("{} holders --json", q(&fx.default_binary())));
    let recs: Vec<Value> = serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
    recs.iter().map(|r| (r["pane"].as_str().unwrap_or_default().to_string(), r["pid"].as_u64().unwrap_or(0))).collect()
}

fn holder_pid(fx: &Fixture, pane: &str) -> Option<u64> {
    holders(fx).into_iter().find(|(p, _)| p == pane).map(|(_, pid)| pid)
}

/// The panes (`@hut`) of the host's `tmux -L hut` windows.
fn tmux_panes(fx: &Fixture) -> Vec<String> {
    // `list-windows -a` lists a window once per session it is linked into,
    // and every attached client has its own session in the project's group:
    // one window per id, as hut-core's pty tests count them.
    let mut rows: Vec<String> = fx
        .exec_as("hut", "tmux -L hut list-windows -a -F '#{window_id} #{@hut}' 2>/dev/null || true")
        .lines()
        .map(str::to_string)
        .collect();
    rows.sort();
    rows.dedup();
    rows.iter().filter_map(|r| r.split_once(' ').map(|(_, hut)| hut.to_string())).collect()
}

/// Ends every holder and tmux pane on the host however the case ends: no
/// shell outlives it.
struct ClearPanes<'a>(&'a Fixture);
impl Drop for ClearPanes<'_> {
    fn drop(&mut self) {
        self.0.exec_as(
            "root",
            "pkill -9 -f '[h]ut-server hold' || true; pkill -9 -u hut -f '[t]mux' || true",
        );
    }
}

/// A holder pane opens with the daemon never started, survives its SSH
/// connection dropping and the app restarting, and comes back with its
/// screen each time.
#[test]
fn a_holder_pane_survives_a_dropped_connection_and_an_app_restart() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearPanes(fx);
    let pane = "hut_routeit_sh_held1";
    let term = "t-route-held";
    let app1 = pane_app(fx, "route-held-1");
    let mut c = app1.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");

    // First open: hut-server is installed, the pane's holder started, the
    // channel attached to it.
    spawn_pane(&mut c, fx, term, pane);
    type_in(&mut c, term, "echo held-$((6*7))\n");
    let seen = c.painted_until(term, "held-42", Duration::from_secs(20));
    assert!(seen.contains("held-42"), "the pane ran the command: {seen:?}");
    assert!(!seen.contains("\x1b]7707;"), "attach's seq marks never reach the tab: {seen:?}");
    let pid = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));
    assert!(!tmux_panes(fx).iter().any(|p| p == pane), "not a tmux window");
    // No daemon: a holder pane needs only its own channel.
    assert!(daemons(fx).is_empty(), "{:?}", daemons(fx));
    assert!(proxies(fx).is_empty(), "{:?}", proxies(fx));
    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "idle", "no session was opened: {state}");

    // The SSH connection drops (sshd's side of it is killed): the terminal
    // ends, the shell does not.
    fx.exec_as("root", "pkill -9 -f '[s]shd(-session)?: hut' || true");
    assert!(
        c.wait_event(Duration::from_secs(30), |n, _| n == format!("pty://exit/{term}")).is_some(),
        "the terminal saw its channel go"
    );
    assert_eq!(holder_pid(fx, pane), Some(pid), "the holder outlived the connection");

    // Reconnect: the same pane, its screen back, live.
    spawn_pane(&mut c, fx, term, pane);
    let seen = c.painted_until(term, "held-42", Duration::from_secs(20));
    assert!(seen.contains("held-42"), "the screen came back: {seen:?}");
    type_in(&mut c, term, "echo again-$((1+1))\n");
    assert!(c.painted_until(term, "again-2", Duration::from_secs(20)).contains("again-2"));

    // The app quits and starts again (a home of its own: nothing kept on
    // this side): the pane is found on the host and re-attached.
    drop(c);
    drop(app1);
    let app2 = pane_app(fx, "route-held-2");
    let mut c = app2.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    spawn_pane(&mut c, fx, term, pane);
    let seen = c.painted_until(term, "again-2", Duration::from_secs(30));
    assert!(seen.contains("again-2"), "the pane outlived the app: {seen:?}");
    assert_eq!(holder_pid(fx, pane), Some(pid), "the same holder");
    type_in(&mut c, term, "echo third-$((1+2))\n");
    assert!(c.painted_until(term, "third-3", Duration::from_secs(20)).contains("third-3"));
    assert!(daemons(fx).is_empty(), "still no daemon: {:?}", daemons(fx));
}

/// With the daemon running and then killed, a holder pane keeps working:
/// its channel never went through the daemon.
#[test]
fn a_holder_pane_keeps_working_when_the_daemon_dies() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearPanes(fx);
    let app = pane_app(fx, "route-held-daemon");
    let mut c = app.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("a session first");
    let before = daemons(fx);
    assert_eq!(before.len(), 1, "{before:?}");

    let (pane, term) = ("hut_routeit_sh_held2", "t-route-held2");
    spawn_pane(&mut c, fx, term, pane);
    let pid = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));
    fx.exec_as("root", &format!("kill -9 {}", before[0].0));
    type_in(&mut c, term, "echo alive-$((2*21))\n");
    let seen = c.painted_until(term, "alive-42", Duration::from_secs(20));
    assert!(seen.contains("alive-42"), "typing works with the daemon gone: {seen:?}");
    assert_eq!(holder_pid(fx, pane), Some(pid), "the holder outlived the daemon");

    // The next command brings a daemon back; the pane is untouched by it.
    call(&mut c, "fs_list", json!({ "path": repo(fx) })).expect("served by a new daemon");
    type_in(&mut c, term, "echo still-$((2*22))\n");
    let seen = c.painted_until(term, "still-44", Duration::from_secs(20));
    assert!(seen.contains("still-44"), "the same tab, still live: {seen:?}");
    assert_eq!(holder_pid(fx, pane), Some(pid), "the same holder");
}

/// `ssh -t host hut-server attach <pane>`, from a plain terminal with no
/// term.hut in it, joins the shell the app's tab is on: it paints the
/// screen, what either side types the other sees, and detaching with `~.`
/// leaves the shell (and the tab) running.
#[test]
fn a_plain_ssh_attach_joins_the_apps_holder_pane() {
    use std::io::{Read, Write};
    use std::sync::Mutex;

    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearPanes(fx);
    let app = pane_app(fx, "route-held-ssh");
    let mut c = app.client();
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    let (pane, term) = ("hut_routeit_sh_shared", "t-route-shared");
    spawn_pane(&mut c, fx, term, pane);
    type_in(&mut c, term, "echo fromapp-$((3*5))\n");
    assert!(c.painted_until(term, "fromapp-15", Duration::from_secs(20)).contains("fromapp-15"));
    let pid = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));

    // A terminal on the host (-tt) arms attach's detach key; ssh's own
    // escape is off (-e none) so `~.` reaches attach, as it would through
    // a human's ssh only after `~~.`.
    let mut ssh = fx
        .ssh_command(&["-tt", "-e", "none"], &format!("{} attach {}", q(&fx.default_binary()), q(pane)))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn ssh");
    let mut stdin = ssh.stdin.take().unwrap();
    let out = Arc::new(Mutex::new(Vec::new()));
    let reader = {
        let (out, mut stdout) = (out.clone(), ssh.stdout.take().unwrap());
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n @ 1..) = stdout.read(&mut buf) {
                out.lock().unwrap().extend_from_slice(&buf[..n]);
            }
        })
    };
    let ssh_saw = |want: &str| {
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        loop {
            let seen = String::from_utf8_lossy(&out.lock().unwrap()).into_owned();
            if seen.contains(want) || std::time::Instant::now() > deadline {
                return seen;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };

    // The screen as the app left it.
    let seen = ssh_saw("fromapp-15");
    assert!(seen.contains("fromapp-15"), "attach painted the pane's screen: {seen:?}");
    assert!(!seen.contains("\x1b]7707;"), "no seq marks without --seq-marks: {seen:?}");

    // ssh types, the tab sees it; the tab types, ssh sees it.
    stdin.write_all(b"echo fromssh-$((6*7))\n").unwrap();
    let painted = c.painted_until(term, "fromssh-42", Duration::from_secs(20));
    assert!(painted.contains("fromssh-42"), "the tab is on the same shell: {painted:?}");
    type_in(&mut c, term, "echo fromtab-$((9*9))\n");
    let seen = ssh_saw("fromtab-81");
    assert!(seen.contains("fromtab-81"), "ssh is on the same shell: {seen:?}");
    assert_eq!(holder_pid(fx, pane), Some(pid), "one holder, two clients");

    // `~.` after a newline detaches: attach exits 1, the shell stays.
    stdin.write_all(b"~.").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(st) = ssh.try_wait().unwrap() {
            break st;
        }
        if std::time::Instant::now() > deadline {
            let _ = ssh.kill();
            panic!("~. did not detach: {:?}", String::from_utf8_lossy(&out.lock().unwrap()));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let _ = reader.join();
    let mut err = String::new();
    let _ = ssh.stderr.take().unwrap().read_to_string(&mut err);
    assert_eq!(status.code(), Some(1), "detached, not ended: {err}");
    assert_eq!(holder_pid(fx, pane), Some(pid), "the shell outlived the detach");
    type_in(&mut c, term, "echo after-$((5*5))\n");
    let painted = c.painted_until(term, "after-25", Duration::from_secs(20));
    assert!(painted.contains("after-25"), "the tab is still live: {painted:?}");
}

/// A pane made in tmux keeps tmux once the backend becomes "holder"; a new
/// pane is a holder.
#[test]
fn a_tmux_pane_keeps_tmux_after_the_backend_changes() {
    if !enabled("remote_route") {
        return;
    }
    let fx = fixture();
    let _serial = serial();
    reset_servers(fx);
    let _clear = ClearPanes(fx);
    let app = pane_app(fx, "route-held-tmux");
    let mut c = app.client();
    c.call("terminal_backend", json!({ "backend": "tmux" })).expect("terminal_backend");

    let (old, term) = ("hut_routeit_sh_intmux", "t-route-tmux");
    spawn_pane(&mut c, fx, term, old);
    type_in(&mut c, term, "echo intmux-$((3*3))\n");
    assert!(c.painted_until(term, "intmux-9", Duration::from_secs(20)).contains("intmux-9"));
    assert!(tmux_panes(fx).iter().any(|p| p == old), "a tmux window: {:?}", tmux_panes(fx));

    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    spawn_pane(&mut c, fx, term, old);
    type_in(&mut c, term, "echo still-$((4*4))\n");
    assert!(c.painted_until(term, "still-16", Duration::from_secs(20)).contains("still-16"));
    assert!(holder_pid(fx, old).is_none(), "no holder for a tmux pane: {:?}", holders(fx));
    assert_eq!(tmux_panes(fx).iter().filter(|p| *p == old).count(), 1, "the same window: {:?}", tmux_panes(fx));

    let (new, term2) = ("hut_routeit_sh_fresh", "t-route-fresh");
    spawn_pane(&mut c, fx, term2, new);
    type_in(&mut c, term2, "echo fresh-$((5*5))\n");
    assert!(c.painted_until(term2, "fresh-25", Duration::from_secs(20)).contains("fresh-25"));
    assert!(holder_pid(fx, new).is_some(), "a new pane is a holder: {:?}", holders(fx));
    assert!(!tmux_panes(fx).iter().any(|p| p == new));
}
