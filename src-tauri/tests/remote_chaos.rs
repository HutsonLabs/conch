//! Chaos over a real SSH link (docs/plans/remote-server.md, Phase 5: T5.1,
//! T5.2, T5.3, T5.4; test layer 5).
//!
//! An SSH workspace served by hut-server (see remote_route.rs) loses its
//! link or its daemon while requests are in flight:
//! - T5.1/T5.3: the ssh port goes silent for 30 s (`iptables DROP` inside
//!   the fixture, so nothing is closed, as when a laptop loses its network).
//!   The heartbeat notices, the chip says `reconnecting`, requests made
//!   meanwhile are queued, and when the link is back the client reconnects
//!   with `--reconnect`, flushes, and every request resolves exactly once:
//!   a create or rename run twice would answer `exists:` or "source no
//!   longer exists".
//! - T5.2/T5.3: a cut that outlasts the 3 reconnect attempts leaves the
//!   workspace `disconnected` with ONE incident, however many requests were
//!   waiting, and the background retry reconnects on its own once the link
//!   returns. The app takes the test hooks of src/remote/session.rs
//!   (`HUT_REMOTE_HEARTBEAT_MS`, `HUT_REMOTE_RECONNECT_TIMEOUT_MS`,
//!   `HUT_REMOTE_BACKGROUND_RETRY_MS`) so this takes seconds, not minutes.
//! - T5.4: the daemon is killed while a rename and a write it never
//!   answered are in flight (it hangs on the rename, via `HUT_SERVER_FAULT`
//!   delivered through sshd's `PermitUserEnvironment`). A fresh daemon
//!   replaces it; the mutations are verified on the host, never resent
//!   blindly, and never applied twice; the read is retried transparently.
//!
//! Gated behind `HUT_SSH_IT=1`, in its own fixture scope (`chaos`). The
//! cases run one at a time, and a guard restores the link and clears the
//! fault even when a case fails.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_chaos
//! ```

mod support;

use std::sync::{MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::daemon::Daemon;
use support::install::{enabled, q, serial, Fixture};
use support::route::{
    app, call, clear_server_fault, conn, cut_link, daemons, drain_events, named, reset_servers, restore_link,
    server_logs, set_server_fault, wait_state,
};

fn fixture() -> &'static Fixture {
    static FX: OnceLock<Fixture> = OnceLock::new();
    FX.get_or_init(|| Fixture::up_in("chaos", "hut-chaos", &[]))
}

/// Holds the suite's lock, and puts the host back (link up, no injected
/// fault) however the case ends.
struct Case {
    fx: &'static Fixture,
    _serial: MutexGuard<'static, ()>,
}

impl Case {
    fn start() -> Case {
        let guard = serial();
        let fx = fixture();
        restore_link(fx);
        reset_servers(fx);
        Case { fx, _serial: guard }
    }

    /// A fresh scratch dir on the host with `files` (name, contents).
    fn scratch(&self, name: &str, files: &[(&str, &str)]) -> String {
        let dir = format!("{}/work/chaos/{name}", self.fx.home());
        let mut script = format!("rm -rf {d} && mkdir -p {d}", d = q(&dir));
        for (f, text) in files {
            script.push_str(&format!(" && printf '%s' {} > {}", q(text), q(&format!("{dir}/{f}"))));
        }
        self.fx.exec_as("hut", &script);
        dir
    }

    fn cat(&self, path: &str) -> Option<String> {
        let out = self.fx.exec_as("hut", &format!("cat {} 2>/dev/null || printf '<missing>'", q(path)));
        (out != "<missing>").then_some(out)
    }
}

impl Drop for Case {
    fn drop(&mut self) {
        restore_link(self.fx);
        clear_server_fault(self.fx);
    }
}

/// Run `cmd` on its own client and thread, so several can be in flight.
fn spawn_call(app: &Daemon, cmd: &'static str, args: Value) -> JoinHandle<Result<Value, String>> {
    let mut c = app.client();
    std::thread::spawn(move || call(&mut c, cmd, args))
}

// --- T5.1 / T5.3: a 30 s cut ---------------------------------------------------------

#[test]
fn a_30s_link_cut_resolves_every_request_exactly_once() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    // Zed's constants, except a quicker heartbeat so the cut is noticed well
    // inside its 30 s.
    let app = app("chaos-cut", fx, &[("HUT_REMOTE_HEARTBEAT_MS", "1000")]);
    let mut c = app.client();
    let dir = case.scratch("cut", &[("r.txt", "read me\n"), ("a.txt", "rename me\n")]);
    call(&mut c, "fs_list", json!({ "path": dir })).expect("warm session");
    let daemon = daemons(fx);
    let mut obs = app.client();

    cut_link(fx);
    let cut_at = Instant::now();
    // In flight on the dead link, before the heartbeat has noticed.
    let read = spawn_call(&app, "fs_read_text", json!({ "path": format!("{dir}/r.txt") }));
    let create = spawn_call(&app, "fs_create", json!({ "path": format!("{dir}/new.txt"), "isDir": false }));
    assert!(wait_state(&mut obs, &conn(), "reconnecting", Duration::from_secs(20)).is_some(), "the heartbeat noticed");
    // Made while reconnecting: queued, not failed.
    let rename = spawn_call(
        &app,
        "fs_rename",
        json!({ "from": format!("{dir}/a.txt"), "to": format!("{dir}/b.txt"), "overwrite": false, "keepBoth": false }),
    );
    let write = spawn_call(&app, "fs_write_text", json!({ "path": format!("{dir}/r.txt"), "contents": "after the cut\n" }));
    let listing = spawn_call(&app, "fs_list", json!({ "path": dir }));

    std::thread::sleep(Duration::from_secs(30).saturating_sub(cut_at.elapsed()));
    restore_link(fx);

    assert_eq!(read.join().unwrap(), Ok(json!("read me\n")), "the read resolves once, with the old text");
    assert_eq!(create.join().unwrap(), Ok(Value::Null), "created once (twice would be exists:)");
    assert_eq!(
        rename.join().unwrap(),
        Ok(json!({ "path": format!("{dir}/b.txt") })),
        "renamed once (twice would be 'source no longer exists')"
    );
    assert_eq!(write.join().unwrap(), Ok(Value::Null));
    assert!(listing.join().unwrap().is_ok());
    assert_eq!(case.cat(&format!("{dir}/r.txt")).as_deref(), Some("after the cut\n"));
    assert_eq!(case.cat(&format!("{dir}/new.txt")).as_deref(), Some(""));
    assert_eq!(case.cat(&format!("{dir}/a.txt")), None);
    assert_eq!(case.cat(&format!("{dir}/b.txt")).as_deref(), Some("rename me\n"));

    assert!(wait_state(&mut obs, &conn(), "connected", Duration::from_secs(60)).is_some(), "reconnected");
    assert_eq!(daemons(fx), daemon, "the same daemon: a resync, not a restart");
    let events = drain_events(&mut obs, Duration::from_secs(2));
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
    assert!(named(&events, "remote://incident").is_empty(), "a link that came back is no incident: {events:?}");
}

// --- T5.2 / T5.3: past the reconnect attempts --------------------------------------------

#[test]
fn a_long_cut_is_one_incident_and_the_background_retry_reconnects() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let app = app(
        "chaos-long",
        fx,
        &[
            ("HUT_REMOTE_HEARTBEAT_MS", "500"),
            ("HUT_REMOTE_RECONNECT_TIMEOUT_MS", "2000"),
            ("HUT_REMOTE_BACKGROUND_RETRY_MS", "3000"),
        ],
    );
    let mut c = app.client();
    let dir = case.scratch("long", &[("r.txt", "read me\n")]);
    call(&mut c, "fs_list", json!({ "path": dir })).expect("warm session");
    let mut obs = app.client();

    cut_link(fx);
    let waiting: Vec<_> = [
        ("fs_list", json!({ "path": dir })),
        ("fs_read_text", json!({ "path": format!("{dir}/r.txt") })),
        ("git_status", json!({ "path": dir })),
    ]
    .into_iter()
    .map(|(cmd, args)| spawn_call(&app, cmd, args))
    .collect();

    let down = wait_state(&mut obs, &conn(), "disconnected", Duration::from_secs(60))
        .expect("3 failed attempts end disconnected");
    assert_eq!(down["error"]["kind"], "transient", "{down}");
    for w in waiting {
        assert!(w.join().unwrap().is_err(), "a request waiting on the lost link fails when it is disconnected");
    }
    // A new request fails at once, with the open incident.
    let asked = Instant::now();
    assert!(call(&mut c, "fs_list", json!({ "path": dir })).is_err());
    assert!(asked.elapsed() < Duration::from_secs(5), "failed fast, not after another round");

    let events = drain_events(&mut obs, Duration::from_secs(1));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == conn()).collect();
    assert_eq!(incidents.len(), 1, "one incident for every waiting request: {incidents:?}");
    assert_eq!(incidents[0]["error"], down["error"]);

    // The link comes back; nobody presses anything.
    restore_link(fx);
    assert!(
        wait_state(&mut obs, &conn(), "connected", Duration::from_secs(60)).is_some(),
        "the background retry reconnects on its own"
    );
    assert_eq!(call(&mut c, "fs_read_text", json!({ "path": format!("{dir}/r.txt") })), Ok(json!("read me\n")));
    let more = drain_events(&mut obs, Duration::from_secs(1));
    assert!(named(&more, "remote://incident").is_empty(), "{more:?}");
}

// --- T5.4: the daemon dies with mutations unanswered ---------------------------------------

#[test]
fn a_killed_daemon_never_applies_an_unanswered_mutation_twice() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    // The daemon this app starts hangs on its first fs_rename, before
    // running it.
    set_server_fault(fx, "hang@fs_rename");
    let app = app("chaos-kill", fx, &[("HUT_REMOTE_HEARTBEAT_MS", "1000")]);
    let mut c = app.client();
    let dir = case.scratch("kill", &[("a.txt", "rename me\n"), ("w.txt", "old\n"), ("r.txt", "read me\n")]);
    call(&mut c, "fs_list", json!({ "path": dir })).expect("warm session");
    let before = daemons(fx);
    assert_eq!(before.len(), 1);
    let mut obs = app.client();

    let rename = spawn_call(
        &app,
        "fs_rename",
        json!({ "from": format!("{dir}/a.txt"), "to": format!("{dir}/b.txt"), "overwrite": false, "keepBoth": false }),
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    while !server_logs(fx).contains("injected fault: hang@fs_rename") {
        assert!(Instant::now() < deadline, "the daemon never reached the rename");
        std::thread::sleep(Duration::from_millis(100));
    }
    let write = spawn_call(&app, "fs_write_text", json!({ "path": format!("{dir}/w.txt"), "contents": "new\n" }));
    let read = spawn_call(&app, "fs_read_text", json!({ "path": format!("{dir}/r.txt") }));
    std::thread::sleep(Duration::from_millis(500));

    // The next daemon runs clean; this one dies with all three unanswered.
    clear_server_fault(fx);
    fx.exec_as("root", &format!("kill -9 {}", before[0].0));

    // The read is simply retried.
    assert_eq!(read.join().unwrap(), Ok(json!("read me\n")));
    // The rename never ran (the daemon hung before it): verified as not
    // done, reported, and not resent behind the user's back.
    let renamed = rename.join().unwrap();
    assert!(renamed.is_err(), "an unverified rename that didn't happen is reported, got {renamed:?}");
    assert_eq!(case.cat(&format!("{dir}/a.txt")).as_deref(), Some("rename me\n"), "never resent blindly");
    assert_eq!(case.cat(&format!("{dir}/b.txt")), None);
    // The write may or may not have reached disk; the answer must say which.
    // It carries no baseHash, so nothing proves it never ran: a save killed
    // partway leaves the file anywhere from empty to half written (plan §3),
    // and the only honest answers are "done" or "unverified", never "not
    // done".
    let wrote = write.join().unwrap();
    let on_disk = case.cat(&format!("{dir}/w.txt"));
    match &wrote {
        Ok(Value::Null) => assert_eq!(on_disk.as_deref(), Some("new\n"), "reported done, so it is on disk"),
        Err(e) => assert!(
            e.contains("unverified") && !e.contains("not done"),
            "a save without a base hash that can't be confirmed is reported as unverified: {e:?} (on disk: {on_disk:?})"
        ),
        other => panic!("fs_write_text answered {other:?}"),
    }

    let (_, restarted) = obs
        .wait_event(Duration::from_secs(30), |n, p| n == "remote://restarted" && p["conn"] == conn())
        .expect("remote://restarted");
    assert_eq!(restarted["rehydrated"], 0);
    let after = daemons(fx);
    assert_eq!(after.len(), 1);
    assert_ne!(after[0].0, before[0].0, "a fresh daemon");

    // Retrying the rename by hand now works, exactly once.
    let again = call(
        &mut c,
        "fs_rename",
        json!({ "from": format!("{dir}/a.txt"), "to": format!("{dir}/b.txt"), "overwrite": false, "keepBoth": false }),
    );
    assert_eq!(again, Ok(json!({ "path": format!("{dir}/b.txt") })));
}
