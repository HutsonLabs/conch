//! An SSH workspace's watches, language servers and git status service
//! served by hut-server, as the app's own events (docs/plans/remote-server.md,
//! Phase 6 on the client side: T6.1, T6.2, rehydration from T5.6, and §4
//! "Keep a way in").
//!
//! The app (`th web`, `support::daemon`) routes every SSH command whose cap
//! table route is `fs`, `search`, `git`, `watch`, `lsp` or `agents` through
//! the workspace's hut-server session, including git's pushers
//! (`git_status_watch`/`unwatch`/`poke`, `watch_worktrees`), and the
//! conn-less `fs_unwatch`/`fs_watch_files` to the host their client's watch
//! lives on. What the server pushes (`fs://changed`, `lsp://diagnostics`,
//! `git://status`, …) reaches every web client under the same name with the
//! same payload the local arm would emit. The session records what it asked
//! the daemon to hold open (watches, status watches, open LSP documents with
//! their latest text) and gives it all back to a daemon that restarted,
//! reporting the count in `remote://restarted`; a plain reconnect finds the
//! daemon still holding everything and replays nothing.
//!
//! SSH terminals are the exception, exactly as in Zed: `pty_spawn` keeps
//! its own SSH channel and tmux, so a terminal opens while hut-server is
//! down or not even installed.
//!
//! Two carriers:
//! - `server_mem`: the app runs the local `hut-server` over `MemTransport`
//!   (`HUT_REMOTE_MEM_SERVER`) in a home of its own; no docker needed, but
//!   it boots the app like every suite that does.
//! - SSH: the sshd fixture in its own scope (`events`), with the real
//!   cross-built `hut-server` installed from the fixture's asset server.
//!   The oracle reaches the host with `docker exec`.
//!
//! Gated behind `HUT_SSH_IT=1`; the SSH cases run one at a time.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_events
//! ```

mod support;

use std::path::{Path, PathBuf};
use std::sync::{MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::daemon::{Daemon, DaemonOpts, WsClient};
use support::install::{enabled, q, serial, Fixture};
use support::route::{app, call, conn, daemons, drain_events, hellos, named, proxies, reset_servers, wait_state};

// --- shared ---------------------------------------------------------------------

/// The stub language server's messages in `log` ("<pid> <method>" lines):
/// how many were `method`, and the pids that got them.
fn stub_calls(log: &str, method: &str) -> Vec<u32> {
    log.lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(_, m)| *m == method)
        .filter_map(|(pid, _)| pid.parse().ok())
        .collect()
}

/// The stub's diagnostic for a "TODO" at `line`:`ch`.
fn todo_at(line: u64, ch: u64) -> Value {
    json!({
        "range": { "start": { "line": line, "character": ch }, "end": { "line": line, "character": ch + 4 } },
        "severity": 2, "source": "hut-stub-lsp", "message": format!("TODO at {line}:{ch}"),
    })
}

/// An `lsp_hover` request's args, the live buffer included.
fn hover_args(root: &str, path: &str, text: &str, cmd: &[String], line: u32, character: u32) -> Value {
    json!({
        "root": root, "path": path, "langId": "rust", "cmd": cmd,
        "line": line, "character": character, "text": text,
    })
}

/// Whether an `fs://changed` payload is for `root` and names `dir`.
fn names_dir(p: &Value, root: &str, dir: &str) -> bool {
    p["root"] == root && p["dirs"].as_array().is_some_and(|d| d.iter().any(|x| x == dir))
}

/// Wait for an `fs://changed` for `root` naming `dir`.
fn wait_change(c: &mut WsClient, root: &str, dir: &str, timeout: Duration) -> Option<Value> {
    c.wait_event(timeout, |n, p| n == "fs://changed" && names_dir(p, root, dir)).map(|(_, p)| p)
}

/// Whether one of `ancestors` (process command lines, nearest first) is a
/// `hut-server run` daemon: the process was started by hut-server, not by
/// the app's legacy SSH or local arms.
fn under_daemon(ancestors: &[String]) -> bool {
    ancestors.iter().any(|a| a.contains("hut-server") && a.contains(" run "))
}

// --- server_mem -------------------------------------------------------------------

/// The ssh alias the mem app's workspace uses. It names no real host: every
/// SSH conn's session runs the local `hut-server`.
const MEM_ALIAS: &str = "hut-events-mem";

fn mem_conn() -> Value {
    json!({ "host": MEM_ALIAS })
}

/// A fresh app whose SSH workspaces are served by the local `hut-server`
/// in `<home>/remote`, with that directory made.
fn mem_app(name: &str) -> (Daemon, PathBuf) {
    let opts = DaemonOpts {
        env: vec![
            ("HUT_REMOTE_MEM_SERVER".into(), support::server::server_bin().to_string_lossy().into_owned()),
            ("HUT_REMOTE_MEM_HOME".into(), "{home}/remote".into()),
        ],
        ..Default::default()
    };
    let app = Daemon::start(name, opts, |home| std::fs::create_dir_all(home.join("remote")).unwrap());
    let remote = std::fs::canonicalize(app.home.join("remote")).unwrap();
    (app, remote)
}

fn mem_call(c: &mut WsClient, cmd: &str, mut args: Value) -> Result<Value, String> {
    args["conn"] = mem_conn();
    c.call(cmd, args)
}

/// This machine's command lines from `pid` up to init.
fn local_ancestors(pid: u32) -> Vec<String> {
    let ps = |field: &str, pid: u32| {
        let out = std::process::Command::new("ps").args(["-o", &format!("{field}="), "-p", &pid.to_string()]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    let mut out = Vec::new();
    let mut p = pid;
    while p > 1 && out.len() < 32 {
        out.push(ps("command", p));
        p = match ps("ppid", p).parse() {
            Ok(pp) => pp,
            Err(_) => break,
        };
    }
    out
}

/// The stub language server launched through `env`, so it logs to `log`.
fn local_stub(log: &Path) -> Vec<String> {
    let stub = support::install::repo_root().join("docker/sshd-test/stub-lsp.py");
    vec![
        "env".into(),
        format!("HUT_STUB_LSP_LOG={}", log.display()),
        "python3".into(),
        stub.to_string_lossy().into_owned(),
    ]
}

/// T6.1 through the app: a tree watch on an SSH workspace is the server's,
/// and a file created on the host is the web client's `fs://changed` within
/// a second, with hut-core's payload. The conn-less `fs_unwatch` from the
/// same client reaches the host the watch lives on and stops it.
#[test]
fn server_mem_a_host_change_is_the_apps_fs_event_and_unwatch_follows_the_watch() {
    if !enabled("remote_events") {
        return;
    }
    let (app, remote) = mem_app("events-mem-watch");
    let mut c = app.client();
    let root = remote.join("tree");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    let root_s = root.to_string_lossy().into_owned();
    mem_call(&mut c, "fs_watch", json!({ "path": root_s })).expect("fs_watch");
    std::thread::sleep(Duration::from_millis(300));

    let touched = Instant::now();
    std::fs::write(root.join("sub/new.txt"), "x").unwrap();
    let sub = root.join("sub").to_string_lossy().into_owned();
    let got = wait_change(&mut c, &root_s, &sub, Duration::from_secs(5));
    let p = got.unwrap_or_else(|| panic!("no fs://changed for {sub}; app log:\n{}", app.log()));
    assert!(touched.elapsed() < Duration::from_secs(1), "{:?} after the touch", touched.elapsed());
    let keys: Vec<&String> = p.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["dirs", "root"], "hut-core's payload verbatim: {p}");

    // No conn: it goes where this client's watch is, and the watch stops.
    c.call("fs_unwatch", json!({})).expect("fs_unwatch");
    std::thread::sleep(Duration::from_millis(300));
    drain_events(&mut c, Duration::from_millis(300));
    std::fs::create_dir_all(root.join("after")).unwrap();
    std::fs::write(root.join("after/x"), "x").unwrap();
    let after = root.join("after").to_string_lossy().into_owned();
    assert!(wait_change(&mut c, &root_s, &after, Duration::from_secs(2)).is_none(), "the watch was stopped on the host");
}

/// Language servers for an SSH workspace are the daemon's: the stub runs
/// under `hut-server run`, and its diagnostics reach the web client as
/// `lsp://diagnostics` exactly as the local arm emits them. The git status
/// service is the daemon's too: its snapshot arrives as `git://status`.
#[test]
fn server_mem_lsp_and_git_status_are_served_and_their_events_arrive() {
    if !enabled("remote_events") {
        return;
    }
    let (app, remote) = mem_app("events-mem-lsp");
    let mut c = app.client();
    let repo = remote.join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    let ok = std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success();
    assert!(ok, "git init");
    let (repo_s, log) = (repo.to_string_lossy().into_owned(), remote.join("stub.log"));
    let path = repo.join("src/main.rs").to_string_lossy().into_owned();

    let text = "fn main() {\n    // TODO: one\n}\n";
    let h = mem_call(&mut c, "lsp_hover", hover_args(&repo_s, &path, text, &local_stub(&log), 0, 0));
    h.unwrap_or_else(|e| panic!("lsp_hover: {e}; app log:\n{}", app.log()));
    let want = json!({ "path": path, "diagnostics": [todo_at(1, 7)] });
    let got = c.wait_event(Duration::from_secs(10), |n, p| n == "lsp://diagnostics" && p == &want);
    assert!(got.is_some(), "no lsp://diagnostics {want}");
    let log_text = std::fs::read_to_string(&log).unwrap_or_default();
    let pids = stub_calls(&log_text, "initialize");
    assert_eq!(pids.len(), 1, "{log_text}");
    let ancestors = local_ancestors(pids[0]);
    assert!(under_daemon(&ancestors), "the language server is the daemon's: {ancestors:?}");

    mem_call(&mut c, "git_status_watch", json!({ "root": repo_s })).expect("git_status_watch");
    std::fs::write(repo.join("untracked.txt"), "x").unwrap();
    mem_call(&mut c, "git_status_poke", json!({ "root": repo_s })).expect("git_status_poke");
    let got = c.wait_event(Duration::from_secs(10), |n, p| n == "git://status" && p["root"] == repo_s.as_str());
    let (_, p) = got.expect("git://status for the repo");
    assert!(p.get("snapshot").is_some(), "{p}");
    mem_call(&mut c, "git_status_unwatch", json!({ "root": repo_s })).expect("git_status_unwatch");

    let state = mem_call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "connected", "{state}");
}

/// A browser tab's tree that moves from an SSH workspace to this machine
/// has left the host: the app watches the new tree itself, and lets go of
/// the tree the tab had on the host, so the host stops pushing its changes.
/// (It used to move to a paired device; pairing is gone, and this machine is
/// the only other place a tree can go.)
#[test]
fn server_mem_a_tree_that_moves_to_this_machine_is_unwatched_on_the_host() {
    if !enabled("remote_events") {
        return;
    }
    let (app, remote) = mem_app("events-mem-to-local");
    let mut c = app.client();
    let root = remote.join("tree");
    std::fs::create_dir_all(root.join("sub")).unwrap();
    let root_s = root.to_string_lossy().into_owned();
    mem_call(&mut c, "fs_watch", json!({ "path": root_s })).expect("fs_watch");
    std::thread::sleep(Duration::from_millis(300));
    std::fs::write(root.join("sub/before.txt"), "x").unwrap();
    let sub = root.join("sub").to_string_lossy().into_owned();
    assert!(wait_change(&mut c, &root_s, &sub, Duration::from_secs(5)).is_some(), "the watch is live");

    let here = app.home.join("here");
    std::fs::create_dir_all(&here).unwrap();
    c.call("fs_watch", json!({ "path": here.to_string_lossy(), "conn": null })).expect("fs_watch here");
    std::thread::sleep(Duration::from_millis(500));
    drain_events(&mut c, Duration::from_millis(300));
    std::fs::create_dir_all(root.join("after")).unwrap();
    std::fs::write(root.join("after/x"), "x").unwrap();
    let after = root.join("after").to_string_lossy().into_owned();
    assert!(wait_change(&mut c, &root_s, &after, Duration::from_secs(2)).is_none(), "the host still watches the tree");
}

// --- SSH -----------------------------------------------------------------------------

const SCOPE: &str = "events";

/// The events suite's host.
fn fixture() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in(SCOPE, "hut-events", &[]))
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

/// The stub language server on the host, logging to `log` there.
fn host_stub(log: &str) -> Vec<String> {
    vec!["env".into(), format!("HUT_STUB_LSP_LOG={log}"), "hut-stub-lsp".into()]
}

/// The host's command lines from `pid` up to init, read from `/proc`.
fn host_ancestors(fx: &Fixture, pid: u32) -> Vec<String> {
    let script = format!(
        "p={pid}; n=0; while [ \"$p\" -gt 1 ] && [ $n -lt 32 ]; do \
         tr '\\0' ' ' < /proc/$p/cmdline; echo; p=$(awk '{{print $4}}' /proc/$p/stat); n=$((n+1)); done"
    );
    fx.exec_as("root", &script).lines().map(str::to_string).collect()
}

fn host_log(fx: &Fixture, path: &str) -> String {
    fx.exec_as("hut", &format!("cat {} 2>/dev/null || true", q(path)))
}

/// T6.1: a `touch` on the host is the app's `fs://changed` within a second,
/// and the watch survives a proxy that was killed and replaced with
/// `--reconnect`.
#[test]
fn ssh_a_touch_on_the_host_is_the_apps_fs_event_and_survives_a_reconnect() {
    if !enabled("remote_events") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "events-watch");
    let mut c = app.client();
    let root = repo(fx);
    fx.exec_as("hut", &format!("rm -rf {r}/evt && mkdir -p {r}/evt", r = q(&root)));
    call(&mut c, "fs_watch", json!({ "path": root })).expect("fs_watch");
    std::thread::sleep(Duration::from_millis(500));

    let evt = format!("{root}/evt");
    let touched = Instant::now();
    fx.exec_as("hut", &format!("touch {}/one", q(&evt)));
    let got = wait_change(&mut c, &root, &evt, Duration::from_secs(5));
    assert!(got.is_some(), "no fs://changed for {evt}; app log:\n{}", app.log());
    assert!(touched.elapsed() < Duration::from_secs(1), "{:?} after the touch", touched.elapsed());

    let daemon = daemons(fx);
    fx.exec_as("root", "pkill -9 -f '[ ]proxy --identifier '");
    assert!(wait_state(&mut c, &conn(), "reconnecting", Duration::from_secs(20)).is_some());
    assert!(wait_state(&mut c, &conn(), "connected", Duration::from_secs(40)).is_some());
    assert_eq!(daemons(fx), daemon, "the same daemon, still watching");
    drain_events(&mut c, Duration::from_millis(300));

    let touched = Instant::now();
    fx.exec_as("hut", &format!("touch {}/two", q(&evt)));
    assert!(wait_change(&mut c, &root, &evt, Duration::from_secs(5)).is_some(), "the watch survived the reconnect");
    assert!(touched.elapsed() < Duration::from_secs(1), "{:?} after the touch", touched.elapsed());
    let events = drain_events(&mut c, Duration::from_secs(1));
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
}

/// T6.2 at the app level: a document opened with the stub language server
/// on the host, then the proxy killed with `-9`. The session reconnects
/// with `--reconnect` to the same daemon, the stub's `initialize` count is
/// still 1 (the language server stayed warm, and nothing was replayed into
/// it), and hover answers within a second. The language server is the
/// daemon's child, not a legacy exec channel's.
#[test]
fn ssh_a_killed_proxy_keeps_the_language_server_warm() {
    if !enabled("remote_events") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "events-lsp");
    let mut c = app.client();
    let log = "/tmp/hut-events-t62.log";
    fx.exec_as("hut", &format!("rm -f {log}"));
    let (root, cmd) = (repo(fx), host_stub(log));
    let path = format!("{root}/src/t62.rs");
    let text = "fn main() {\n    let needle = 1; // TODO\n}\n";

    let h = call(&mut c, "lsp_hover", hover_args(&root, &path, text, &cmd, 1, 9)).expect("lsp_hover");
    assert_eq!(h["contents"]["value"], "`needle`", "{h}");
    let want = json!({ "path": path, "diagnostics": [todo_at(1, 23)] });
    assert!(
        c.wait_event(Duration::from_secs(10), |n, p| n == "lsp://diagnostics" && p == &want).is_some(),
        "no lsp://diagnostics {want}"
    );
    let first = host_log(fx, log);
    let pids = stub_calls(&first, "initialize");
    assert_eq!(pids.len(), 1, "{first}");
    let ancestors = host_ancestors(fx, pids[0]);
    assert!(under_daemon(&ancestors), "the language server is the daemon's: {ancestors:?}");
    let opened = stub_calls(&first, "textDocument/didOpen").len();
    let daemon = daemons(fx);

    fx.exec_as("root", "pkill -9 -f '[ ]proxy --identifier '");
    assert!(wait_state(&mut c, &conn(), "reconnecting", Duration::from_secs(20)).is_some(), "the chip says reconnecting");
    assert!(wait_state(&mut c, &conn(), "connected", Duration::from_secs(40)).is_some(), "and recovers");
    let px = proxies(fx);
    assert_eq!(px.len(), 1, "{px:?}");
    assert!(px[0].1.split_whitespace().any(|a| a == "--reconnect"), "resumed with --reconnect: {px:?}");
    assert_eq!(daemons(fx), daemon, "the same daemon");

    let asked = Instant::now();
    let h = call(&mut c, "lsp_hover", hover_args(&root, &path, text, &cmd, 1, 9)).expect("hover after the reconnect");
    assert!(asked.elapsed() < Duration::from_secs(1), "hover took {:?}", asked.elapsed());
    assert_eq!(h["contents"]["value"], "`needle`", "{h}");
    let after = host_log(fx, log);
    assert_eq!(stub_calls(&after, "initialize").len(), 1, "initialize once: {after}");
    assert_eq!(stub_calls(&after, "textDocument/didOpen").len(), opened, "a plain reconnect replays nothing: {after}");
    assert_eq!(hellos(fx), 1, "no new handshake");
    let events = drain_events(&mut c, Duration::from_secs(1));
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
}

/// Rehydration over SSH: with a tree watch, a git status watch and one open
/// document (edited once since it was opened), the daemon is killed with
/// `-9`. The fresh daemon is given back all three, reported as
/// `remote://restarted {conn, rehydrated: 3}`; the language server starts
/// again with the document's latest text, whose diagnostics arrive without
/// the editor asking, and the watch fires again.
#[test]
fn ssh_a_restarted_daemon_is_given_back_the_watches_and_documents() {
    if !enabled("remote_events") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "events-rehydrate");
    let mut c = app.client();
    let log = "/tmp/hut-events-rehydrate.log";
    fx.exec_as("hut", &format!("rm -f {log}"));
    let (root, cmd) = (repo(fx), host_stub(log));
    fx.exec_as("hut", &format!("rm -rf {r}/evt && mkdir -p {r}/evt", r = q(&root)));
    let path = format!("{root}/src/rehydrate.rs");

    call(&mut c, "fs_watch", json!({ "path": root })).expect("fs_watch");
    call(&mut c, "git_status_watch", json!({ "root": root })).expect("git_status_watch");
    call(&mut c, "lsp_hover", hover_args(&root, &path, "// TODO one\n", &cmd, 0, 0)).expect("hover v1");
    let latest = "// TODO one\n// TODO two\n";
    call(&mut c, "lsp_hover", hover_args(&root, &path, latest, &cmd, 0, 0)).expect("hover v2");
    let before = daemons(fx);
    assert_eq!(before.len(), 1, "{before:?}");
    drain_events(&mut c, Duration::from_millis(500));

    fx.exec_as("root", &format!("kill -9 {}", before[0].0));
    let (_, restarted) = c
        .wait_event(Duration::from_secs(40), |n, p| n == "remote://restarted" && p["conn"] == conn())
        .expect("remote://restarted");
    assert_eq!(restarted, json!({ "conn": conn(), "rehydrated": 3 }));

    let want = json!({ "path": path, "diagnostics": [todo_at(0, 3), todo_at(1, 3)] });
    assert!(
        c.wait_event(Duration::from_secs(15), |n, p| n == "lsp://diagnostics" && p == &want).is_some(),
        "the reopened document's diagnostics {want}"
    );
    let log_text = host_log(fx, log);
    assert_eq!(stub_calls(&log_text, "initialize").len(), 2, "one language server per daemon: {log_text}");
    assert!(
        c.wait_event(Duration::from_secs(15), |n, p| n == "git://status" && p["root"] == root.as_str()).is_some(),
        "the status watch reports again"
    );
    std::thread::sleep(Duration::from_millis(500));
    let evt = format!("{root}/evt");
    fx.exec_as("hut", &format!("touch {}/after", q(&evt)));
    assert!(wait_change(&mut c, &root, &evt, Duration::from_secs(5)).is_some(), "the watch fires again");
}

/// Plan §4, "Keep a way in": an SSH terminal is its own SSH channel and
/// tmux, not the server's. With no hut-server installed or running on the
/// host, a terminal still opens and runs, and opening it installs and
/// starts nothing.
#[test]
fn ssh_a_terminal_opens_while_the_server_is_down() {
    if !enabled("remote_events") {
        return;
    }
    let fx = fixture();
    let (_serial, app) = start(fx, "events-pty");
    fx.exec_as("hut", "rm -rf ~/.hut_server");
    assert!(!fx.exists(&fx.default_binary()));
    let mut c = app.client();

    let term = "t-events-1";
    call(&mut c, "pty_spawn", json!({ "termId": term, "cwd": fx.home(), "cols": 80, "rows": 24 })).expect("pty_spawn");
    call(&mut c, "pty_write", json!({ "termId": term, "data": "echo hut-$((6*7))\n" })).expect("pty_write");
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut seen = String::new();
    let event = format!("pty://output/{term}");
    while !seen.contains("hut-42") && Instant::now() < deadline {
        let left = deadline.saturating_duration_since(Instant::now());
        let Some((_, p)) = c.wait_event(left, |n, _| n == event) else { break };
        let bytes: Vec<u8> =
            p["bytes"].as_array().map(|a| a.iter().filter_map(|b| b.as_u64().map(|b| b as u8)).collect()).unwrap_or_default();
        seen.push_str(&String::from_utf8_lossy(&bytes));
    }
    assert!(seen.contains("hut-42"), "the shell ran the command: {seen:?}");

    assert!(proxies(fx).is_empty(), "a terminal starts no hut-server: {:?}", proxies(fx));
    assert!(daemons(fx).is_empty(), "{:?}", daemons(fx));
    assert!(!fx.exists(&fx.default_binary()), "a terminal installs nothing");
    let state = call(&mut c, "remote_state", json!({})).expect("remote_state");
    assert_eq!(state["state"], "idle", "no session was opened: {state}");
    call(&mut c, "pty_kill", json!({ "termId": term })).expect("pty_kill");
}
