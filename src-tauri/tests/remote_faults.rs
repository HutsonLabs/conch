//! The failure matrix over a real SSH link (docs/plans/remote-server.md,
//! "Failure matrix (the test spec)" and the Phase 8 cut-over gate).
//!
//! Most rows of §2 and §3 are covered where their feature was built
//! (remote_install.rs, remote_route.rs, remote_chaos.rs, remote_events.rs);
//! tests/failure_matrix.rs indexes every row to its tests over `server/Ssh`
//! and `server/Peer`. This suite holds the SSH cases no other suite had:
//!
//! - a `$HOME` too long for the daemon's socket paths (the fixture's
//!   `--long-home`, about 200 characters): the state dir moves to the short
//!   `/tmp/hut-<uid>`, owner-only, and the workspace connects;
//! - a daemon that panics on every `fs_list` (`HUT_SERVER_FAULT`, through
//!   sshd's `PermitUserEnvironment`): each panic is a crash the client
//!   restarts from, and the third within 5 minutes trips the breaker, which
//!   ends the workspace `disconnected` with one `Bug` carrying the panic
//!   text.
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
use std::time::Duration;

use serde_json::{json, Value};

use support::install::{enabled, serial, Fixture};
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
