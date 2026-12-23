//! Harness for the suites that drive an SSH workspace through conch-server end
//! to end: `remote_route.rs` (D3.2/D4.1 routing and the session manager),
//! `remote_chaos.rs` (T5.1–T5.4) and `remote_perf.rs` (the Phase 4 perf
//! gate).
//!
//! Each suite gets its own sshd fixture scope and container, because it
//! kills daemons, cuts the link with `iptables` or adds `tc netem` latency,
//! and none of that may reach another suite's host. The app under test is a
//! headless `th web` (`support::daemon`) whose `~/.ssh` knows the fixture as
//! [`ALIAS`], and whose release wiring (`support::install`) installs the
//! real, cross-built `conch-server` from the fixture's asset server, exactly as
//! a first connect to a user's host does.
//!
//! The oracle reaches the host with `docker exec` ([`Fixture::exec_as`]),
//! never through sshd, so it keeps working while a case has the ssh port cut
//! off.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::daemon::{Daemon, DaemonOpts, WsClient};
use super::install::{q, Fixture};

/// The ssh alias the app knows the fixture by.
pub const ALIAS: &str = "hut-route";

/// An alias whose host refuses every connection (port 1 on loopback).
pub const DEAD_ALIAS: &str = "hut-route-dead";

/// The `conn` of the fixture's workspace.
pub fn conn() -> Value {
    json!({ "host": ALIAS })
}

/// The `conn` of the unreachable workspace.
pub fn dead_conn() -> Value {
    json!({ "host": DEAD_ALIAS })
}

/// A `th web` whose `~/.ssh` knows `fx` as [`ALIAS`] (and [`DEAD_ALIAS`]),
/// installing conch-server from the fixture's asset server, plus `env`.
pub fn app(name: &str, fx: &Fixture, env: &[(&str, &str)]) -> Daemon {
    let mut opts = DaemonOpts {
        env: vec![
            ("CONCH_SERVER_RELEASE_BASE".into(), fx.remote_base()),
            ("CONCH_SERVER_RELEASE_BASE_LOCAL".into(), fx.local_base()),
            ("CONCH_SERVER_MANIFEST".into(), fx.release.manifest.to_string_lossy().into_owned()),
        ],
        ..Default::default()
    };
    opts.env.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
    Daemon::start(name, opts, |home| {
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::write(
            ssh.join("config"),
            format!(
                "Host {ALIAS}\n  HostName {}\n  Port {}\n  User {}\n  IdentityFile {}\n\n\
                 Host {DEAD_ALIAS}\n  HostName 127.0.0.1\n  Port 1\n  User hut\n  IdentityFile {}\n",
                fx.var("HUT_SSH_IT_HOST"),
                fx.var("HUT_SSH_IT_PORT"),
                fx.var("HUT_SSH_IT_USER"),
                fx.var("HUT_SSH_IT_KEY"),
                fx.var("HUT_SSH_IT_KEY"),
            ),
        )
        .unwrap();
        std::fs::copy(fx.var("HUT_SSH_IT_KNOWN_HOSTS"), ssh.join("known_hosts")).unwrap();
    })
}

/// Invoke `cmd` with `args` plus the fixture's `conn`.
pub fn call(c: &mut WsClient, cmd: &str, mut args: Value) -> Result<Value, String> {
    args["conn"] = conn();
    c.call(cmd, args)
}

/// Every event that arrives within `within`, oldest first, including those
/// the client buffered while it waited for replies.
pub fn drain_events(c: &mut WsClient, within: Duration) -> Vec<(String, Value)> {
    let deadline = Instant::now() + within;
    let mut out = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match c.wait_event(left, |_, _| true) {
            Some(e) => out.push(e),
            None => return out,
        }
        if left.is_zero() {
            return out;
        }
    }
}

/// The payloads of `name` events among `events`.
pub fn named(events: &[(String, Value)], name: &str) -> Vec<Value> {
    events.iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
}

/// Wait up to `timeout` for a `remote://state` event for `conn` reporting
/// `state`; the payload.
pub fn wait_state(c: &mut WsClient, conn: &Value, state: &str, timeout: Duration) -> Option<Value> {
    c.wait_event(timeout, |n, p| n == "remote://state" && &p["conn"] == conn && p["state"] == state)
        .map(|(_, p)| p)
}

// --- the host ---------------------------------------------------------------

/// `ps` lines of conch-server processes on the host: `(pid, args)`. A shell
/// still wrapping one (`sh -c '<binary> proxy ...'`) is not a process of its
/// own.
pub fn server_procs(fx: &Fixture) -> Vec<(u32, String)> {
    fx.exec_as("root", "ps -eo pid=,args= | grep -E '(hut|conch)-serve[r]' || true")
        .lines()
        .filter_map(|l| {
            let (pid, args) = l.trim().split_once(' ')?;
            Some((pid.parse().ok()?, args.trim().to_string()))
        })
        .filter(|(_, args)| !["sh ", "bash ", "/bin/sh ", "/bin/bash ", "-"].iter().any(|s| args.starts_with(s)))
        .collect()
}

/// The running `conch-server proxy` processes.
pub fn proxies(fx: &Fixture) -> Vec<(u32, String)> {
    server_procs(fx).into_iter().filter(|(_, a)| a.contains(" proxy --identifier ")).collect()
}

/// The running `conch-server run` daemons.
pub fn daemons(fx: &Fixture) -> Vec<(u32, String)> {
    server_procs(fx).into_iter().filter(|(_, a)| a.contains(" run ")).collect()
}

/// Kill every conch-server process and remove its state and logs, so a case
/// starts from a host no app has connected to (the installed binary stays).
pub fn reset_servers(fx: &Fixture) {
    fx.exec_as("root", "pkill -9 -f '(hut|conch)-serve[r]' || true; sleep 0.2");
    fx.exec_as(
        "hut",
        "rm -rf ~/.local/share/term-hut/server_state ~/.local/share/term-hut/logs /tmp/hut-1000 ~/.ssh/environment",
    );
}

/// Everything the daemons logged (`server-<id>.log`, wherever the state dir
/// fallback put it).
pub fn server_logs(fx: &Fixture) -> String {
    fx.exec_as("hut", "find ~/.local/share/term-hut /tmp -name 'server-*.log' -exec cat {} + 2>/dev/null || true")
}

/// How many handshakes the daemons have seen: one per session a client
/// opened (the daemon logs `client hello` on each `Hello`).
pub fn hellos(fx: &Fixture) -> usize {
    server_logs(fx).matches("client hello").count()
}

/// Drop every packet to and from sshd inside the container: the link goes
/// silent, as for a laptop that lost its network, without closing anything.
pub fn cut_link(fx: &Fixture) {
    fx.exec_as(
        "root",
        "iptables -I INPUT -p tcp --dport 22 -j DROP && iptables -I OUTPUT -p tcp --sport 22 -j DROP",
    );
}

/// Undo [`cut_link`]. Idempotent.
pub fn restore_link(fx: &Fixture) {
    fx.exec_as(
        "root",
        "while iptables -D INPUT -p tcp --dport 22 -j DROP 2>/dev/null; do :; done; \
         while iptables -D OUTPUT -p tcp --sport 22 -j DROP 2>/dev/null; do :; done",
    );
}

/// Add `ms` of latency to everything the container sends (so `ms` of round
/// trip to sshd).
pub fn add_latency(fx: &Fixture, ms: u32) {
    fx.exec_as("root", &format!("tc qdisc replace dev eth0 root netem delay {ms}ms"));
}

/// Undo [`add_latency`]. Idempotent.
pub fn clear_latency(fx: &Fixture) {
    fx.exec_as("root", "tc qdisc del dev eth0 root 2>/dev/null || true");
}

/// Make every daemon started from now on (by a fresh proxy) run with
/// `CONCH_SERVER_FAULT=<spec>`, through sshd's `PermitUserEnvironment`.
pub fn set_server_fault(fx: &Fixture, spec: &str) {
    fx.exec_as("hut", &format!("mkdir -p ~/.ssh && printf 'CONCH_SERVER_FAULT=%s\\n' {} > ~/.ssh/environment", q(spec)));
}

/// Undo [`set_server_fault`].
pub fn clear_server_fault(fx: &Fixture) {
    fx.exec_as("hut", "rm -f ~/.ssh/environment");
}

// --- panes in shell holders (Route::SshTerminal) ------------------------------

/// A `th web` that serves persistent shells as the webview gets them
/// (`HUT_TEST_SERVED_PANES`), plus `env`.
pub fn pane_app(name: &str, fx: &Fixture) -> Daemon {
    pane_app_with(name, fx, &[])
}

/// [`pane_app`] with more environment.
pub fn pane_app_with(name: &str, fx: &Fixture, env: &[(&str, &str)]) -> Daemon {
    let mut all = vec![("HUT_TEST_SERVED_PANES", "1")];
    all.extend_from_slice(env);
    app(name, fx, &all)
}

/// Open (or re-open) terminal `term` on pane `pane` of the fixture host.
pub fn spawn_pane(c: &mut WsClient, fx: &Fixture, term: &str, pane: &str) -> u64 {
    let gen = call(
        c,
        "pty_spawn",
        json!({ "termId": term, "cwd": fx.home(), "cols": 80, "rows": 24, "session": pane, "project": "proj" }),
    )
    .unwrap_or_else(|e| panic!("pty_spawn {pane}: {e}"));
    gen.as_u64().expect("a generation")
}

pub fn type_in(c: &mut WsClient, term: &str, text: &str) {
    call(c, "pty_write", json!({ "termId": term, "data": text })).expect("pty_write");
}

/// The host's live holders, `(pane, pid)`.
pub fn holders(fx: &Fixture) -> Vec<(String, u64)> {
    let out = fx.exec_as("hut", &format!("{} holders --json", q(&fx.default_binary())));
    let recs: Vec<Value> = serde_json::from_str(out.trim()).unwrap_or_else(|e| panic!("{e}: {out}"));
    recs.iter().map(|r| (r["pane"].as_str().unwrap_or_default().to_string(), r["pid"].as_u64().unwrap_or(0))).collect()
}

pub fn holder_pid(fx: &Fixture, pane: &str) -> Option<u64> {
    holders(fx).into_iter().find(|(p, _)| p == pane).map(|(_, pid)| pid)
}

/// The `--client` of a `conch-server proxy` command line (16 hex digits).
pub fn proxy_client(args: &str) -> Option<String> {
    let mut words = args.split_whitespace();
    words.by_ref().find(|w| *w == "--client")?;
    words.next().map(str::to_string)
}
