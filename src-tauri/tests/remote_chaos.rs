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
//! - #56, Mac + iPad on one daemon: two apps (two homes, two client ids)
//!   share the host account's daemon and a pane in a shell holder. One
//!   drops and rejoins again and again while the other types; the daemon
//!   is killed -9 under both; Restart server on one replaces the shared
//!   daemon while the other recovers; and two app versions run two daemons
//!   that reach the same holders (version skew). Either app's tab shows
//!   every line the shell printed exactly once. The rename: a host an
//!   older app set up holds only a `hut-server-*` binary whose daemon owns a
//!   live shell; a new app installs `conch-server-*`, prunes the old binary
//!   and takes the shell over without losing a line. The server crate's own
//!   tests/two_clients.rs runs the same stories without docker.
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

use base64::Engine as _;
use serde_json::{json, Value};

use support::daemon::{Daemon, WsClient};
use support::install::{binary_name, enabled, q, serial, Fixture};
use support::route::{
    app, call, clear_server_fault, conn, cut_link, daemons, drain_events, holder_pid, holders, named, pane_app_with,
    proxies, proxy_client, reset_servers, restore_link, server_logs, set_server_fault, spawn_pane, type_in,
    wait_state,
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
        // No shell a pane case opened outlives it.
        self.fx.exec_as("root", "pkill -9 -f '(hut|conch)-serve[r][^ ]* hold ' || true");
        // Nor the other version's install (`OtherVersion::install`).
        self.fx.exec_as("hut", "rm -f ~/.hutsonlabs/term.hut/server/hut-server-stable-0.0.1");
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

// --- #56: Mac + iPad on one daemon ---------------------------------------------------------

/// Two apps (each its own home, so its own client id) on the fixture's one
/// account: the "Mac" and the "iPad". Both run the same build, so both name
/// the same daemon (#54).
fn mac_and_ipad(fx: &Fixture, case: &str) -> (Daemon, Daemon) {
    let env = [("HUT_REMOTE_HEARTBEAT_MS", "1000")];
    (pane_app_with(&format!("chaos-{case}-mac"), fx, &env), pane_app_with(&format!("chaos-{case}-ipad"), fx, &env))
}

/// Open a session for `c`'s app, and return the `--client` of the proxy it
/// added on the host (the one not in `before`).
fn connect_client(fx: &Fixture, c: &mut WsClient, before: &[String]) -> String {
    call(c, "fs_list", json!({ "path": fx.home() })).expect("a session");
    let ids: Vec<String> = proxies(fx).iter().filter_map(|(_, a)| proxy_client(a)).collect();
    ids.into_iter().find(|id| !before.contains(id)).unwrap_or_else(|| panic!("no new proxy: {:?}", proxies(fx)))
}

/// Type `echo m-$((1000+k))` into `term`: the tab shows `m-<1000+k>` only
/// as the command's output, never in the typed line it echoes.
fn type_marker(c: &mut WsClient, term: &str, k: usize) {
    type_in(c, term, &format!("echo m-$((1000+{k}))\n"));
}

fn marker(k: usize) -> String {
    format!("m-{}", 1000 + k)
}

/// What one tab has painted since its pane opened, read as it arrives.
struct Tab {
    who: &'static str,
    term: &'static str,
    seen: String,
}

impl Tab {
    fn new(who: &'static str, term: &'static str) -> Tab {
        Tab { who, term, seen: String::new() }
    }

    /// Read on until the tab shows marker `k`.
    fn until(&mut self, c: &mut WsClient, k: usize) {
        self.until_text(c, &marker(k));
    }

    /// Read on until the tab shows `want`.
    fn until_text(&mut self, c: &mut WsClient, want: &str) {
        let deadline = Instant::now() + Duration::from_secs(40);
        while !self.seen.contains(want) && Instant::now() < deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            self.seen.push_str(&c.painted_until(self.term, want, left.min(Duration::from_secs(5))));
        }
        assert!(self.seen.contains(want), "{}: never painted {want}: {:?}", self.who, self.seen);
    }

    /// Every marker in `ks` painted exactly once: nothing lost, nothing
    /// painted twice.
    fn assert_each_once(&mut self, c: &mut WsClient, ks: std::ops::Range<usize>) {
        self.assert_once(c, ks.map(marker));
    }

    /// Each of `wants` painted exactly once.
    fn assert_once(&mut self, c: &mut WsClient, wants: impl IntoIterator<Item = String>) {
        self.seen.push_str(&c.painted_until(self.term, "\u{0}never", Duration::from_secs(2)));
        for want in wants {
            let n = self.seen.matches(&want).count();
            assert_eq!(n, 1, "{}: {want} painted {n} times: {:?}", self.who, self.seen);
        }
    }
}

/// The iPad's proxy is killed five times while the Mac types into the pane
/// they share; each time the iPad reconnects to the same daemon with
/// `--reconnect`. Both tabs show every line exactly once, and the Mac's
/// session is never disturbed.
#[test]
fn two_apps_one_drops_and_rejoins_while_the_other_types() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let (mac_app, ipad_app) = mac_and_ipad(fx, "rejoin");
    let (mut mac, mut ipad) = (mac_app.client(), ipad_app.client());
    let mac_id = connect_client(fx, &mut mac, &[]);
    let ipad_id = connect_client(fx, &mut ipad, std::slice::from_ref(&mac_id));
    let daemon = daemons(fx);
    assert_eq!(daemon.len(), 1, "the iPad joined the Mac's daemon: {daemon:?}");
    let mut ipad_obs = ipad_app.client();
    let mut mac_obs = mac_app.client();

    let pane = "hut_chaosit_sh_shared";
    let (mut on_mac, mut on_ipad) = (Tab::new("mac", "t-mac"), Tab::new("ipad", "t-ipad"));
    spawn_pane(&mut mac, fx, on_mac.term, pane);
    spawn_pane(&mut ipad, fx, on_ipad.term, pane);
    let holder = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));

    let mut k = 0;
    for _ in 0..5 {
        type_marker(&mut mac, on_mac.term, k);
        k += 1;
        // `[ ]` keeps the pattern from matching the `sh -c` running pkill.
        fx.exec_as("root", &format!("pkill -9 -f '[ ]--client {ipad_id}' || true"));
        type_marker(&mut mac, on_mac.term, k);
        k += 1;
        assert!(
            wait_state(&mut ipad_obs, &conn(), "connected", Duration::from_secs(40)).is_some(),
            "the iPad reconnected"
        );
        on_mac.until(&mut mac, k - 1);
        on_ipad.until(&mut ipad, k - 1);
    }
    on_mac.assert_each_once(&mut mac, 0..k);
    on_ipad.assert_each_once(&mut ipad, 0..k);

    assert_eq!(daemons(fx), daemon, "the same daemon throughout");
    assert_eq!(holder_pid(fx, pane), Some(holder), "the same holder throughout");
    let px: Vec<String> = proxies(fx).iter().filter_map(|(_, a)| proxy_client(a)).collect();
    assert!(px.contains(&mac_id) && px.contains(&ipad_id), "both are attached: {px:?}");
    let events = drain_events(&mut mac_obs, Duration::from_secs(1));
    assert!(
        named(&events, "remote://state").iter().all(|s| s["state"] == "connected"),
        "the Mac never noticed: {events:?}"
    );
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
}

/// The daemon both apps are on is killed -9 while the pane they share is
/// printing. The pane never needed it (its holder keeps the shell, and each
/// tab carries on over its own channel from where it is), both apps come
/// back on one fresh daemon (the first fresh connect starts it, the second
/// joins), and both tabs show every line exactly once.
#[test]
fn two_apps_on_a_killed_daemon_lose_and_double_nothing() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let (mac_app, ipad_app) = mac_and_ipad(fx, "kill");
    let (mut mac, mut ipad) = (mac_app.client(), ipad_app.client());
    let mac_id = connect_client(fx, &mut mac, &[]);
    connect_client(fx, &mut ipad, &[mac_id]);
    let before = daemons(fx);
    assert_eq!(before.len(), 1, "{before:?}");
    let (mut mac_obs, mut ipad_obs) = (mac_app.client(), ipad_app.client());

    let pane = "hut_chaosit_sh_killed";
    let (mut on_mac, mut on_ipad) = (Tab::new("mac", "t-mac"), Tab::new("ipad", "t-ipad"));
    spawn_pane(&mut mac, fx, on_mac.term, pane);
    spawn_pane(&mut ipad, fx, on_ipad.term, pane);
    let holder = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));
    for k in 0..5 {
        type_marker(&mut mac, on_mac.term, k);
    }
    on_mac.until(&mut mac, 4);
    on_ipad.until(&mut ipad, 4);

    // 100 lines over a few seconds; the daemon dies once they have begun.
    // (Nothing is typed while it is dying: a keystroke whose fate is
    // unknown is never sent twice, so it may be dropped, by design.)
    let burst = |i: usize| format!("b-{}", 1000 + i);
    type_in(&mut mac, on_mac.term, "i=0; while [ $i -lt 100 ]; do echo b-$((1000+i)); i=$((i+1)); sleep 0.03; done\n");
    on_mac.until_text(&mut mac, &burst(0));
    fx.exec_as("root", &format!("kill -9 {}", before[0].0));
    on_mac.until_text(&mut mac, &burst(99));
    on_ipad.until_text(&mut ipad, &burst(99));
    for (who, obs) in [("mac", &mut mac_obs), ("ipad", &mut ipad_obs)] {
        assert!(
            obs.wait_event(Duration::from_secs(40), |n, p| n == "remote://restarted" && p["conn"] == conn()).is_some(),
            "{who}: remote://restarted"
        );
        assert!(wait_state(obs, &conn(), "connected", Duration::from_secs(40)).is_some(), "{who} reconnected");
    }
    call(&mut mac, "fs_list", json!({ "path": fx.home() })).expect("the Mac is served");
    call(&mut ipad, "fs_list", json!({ "path": fx.home() })).expect("the iPad is served");
    let after = daemons(fx);
    assert_eq!(after.len(), 1, "both on one fresh daemon: {after:?}");
    assert_ne!(after[0].0, before[0].0, "a fresh daemon");

    for k in 5..10 {
        type_marker(&mut mac, on_mac.term, k);
    }
    on_mac.until(&mut mac, 9);
    on_ipad.until(&mut ipad, 9);
    for tab in [(&mut on_mac, &mut mac), (&mut on_ipad, &mut ipad)] {
        tab.0.assert_once(tab.1, (0..10).map(marker).chain((0..100).map(burst)));
    }
    assert_eq!(holder_pid(fx, pane), Some(holder), "the same holder throughout");
}

/// Restart server on the Mac replaces the daemon the iPad shares
/// (`proxy --replace`), where a fresh connect would have joined it. The
/// pane's holder keeps the shell, the iPad's resume is refused by the new
/// daemon and it starts a fresh session there, joining it, and both tabs
/// show every line exactly once.
#[test]
fn restart_server_on_one_app_replaces_the_shared_daemon_and_the_other_recovers() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let (mac_app, ipad_app) = mac_and_ipad(fx, "restart");
    let (mut mac, mut ipad) = (mac_app.client(), ipad_app.client());
    let mac_id = connect_client(fx, &mut mac, &[]);
    let ipad_id = connect_client(fx, &mut ipad, std::slice::from_ref(&mac_id));
    let before = daemons(fx);
    assert_eq!(before.len(), 1, "{before:?}");
    let mut ipad_obs = ipad_app.client();

    let pane = "hut_chaosit_sh_restart";
    let (mut on_mac, mut on_ipad) = (Tab::new("mac", "t-mac"), Tab::new("ipad", "t-ipad"));
    spawn_pane(&mut mac, fx, on_mac.term, pane);
    spawn_pane(&mut ipad, fx, on_ipad.term, pane);
    let holder = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));
    for k in 0..3 {
        type_marker(&mut mac, on_mac.term, k);
    }
    on_mac.until(&mut mac, 2);
    on_ipad.until(&mut ipad, 2);

    call(&mut mac, "remote_remedy", json!({ "remedy": "RestartServer" })).expect("Restart server");
    call(&mut mac, "fs_list", json!({ "path": fx.home() })).expect("the Mac is served by the new daemon");
    let after = daemons(fx);
    assert_eq!(after.len(), 1, "{after:?}");
    assert_ne!(after[0].0, before[0].0, "Restart server replaced the shared daemon");
    assert!(
        ipad_obs.wait_event(Duration::from_secs(40), |n, p| n == "remote://restarted" && p["conn"] == conn()).is_some(),
        "the iPad's session started again on the new daemon"
    );
    call(&mut ipad, "fs_list", json!({ "path": fx.home() })).expect("the iPad is served");
    assert_eq!(daemons(fx), after, "the iPad joined the new daemon, it didn't replace it");
    let px: Vec<String> = proxies(fx).iter().filter_map(|(_, a)| proxy_client(a)).collect();
    assert!(px.contains(&mac_id) && px.contains(&ipad_id), "both are attached: {px:?}");

    for k in 3..8 {
        type_marker(&mut ipad, on_ipad.term, k);
    }
    on_mac.until(&mut mac, 7);
    on_ipad.until(&mut ipad, 7);
    on_mac.assert_each_once(&mut mac, 0..8);
    on_ipad.assert_each_once(&mut ipad, 0..8);
    assert_eq!(holder_pid(fx, pane), Some(holder), "the shell outlived the restart");
}

// --- version skew -----------------------------------------------------------------------------

/// The iPad on another app version. Every app this suite starts is the one
/// build under test, which names one daemon, so the other version's client
/// stands in here: what it does on the host is what that app would do. Its
/// version is installed beside this one's (`~/.hutsonlabs/term.hut/server/hut-server-stable-
/// <other>`, a copy of the binary, since only one release is cross-built:
/// what matters is a second installed binary and a second identifier, and
/// holder protocol v1 is the same in every version), and it runs that
/// binary's `proxy` under an identifier of its own over the system ssh,
/// speaking hut-proto itself.
struct OtherVersion {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    frames: std::sync::mpsc::Receiver<hut_proto::Envelope>,
    replay: hut_proto::replay::ReplayBuffer,
    /// Each pane's output as it is painted, the way the app paints it.
    painted: Vec<u8>,
    next: u64,
}

impl OtherVersion {
    /// The other version's binary on the host: this one's, installed again
    /// under another version's name.
    fn install(fx: &Fixture) -> String {
        let other = format!("{}/.hutsonlabs/term.hut/server/hut-server-stable-0.0.1", fx.home());
        fx.exec_as("hut", &format!("cp {} {o} && chmod 755 {o}", q(&fx.default_binary()), o = q(&other)));
        other
    }

    fn start(fx: &Fixture, bin: &str, identifier: &str) -> OtherVersion {
        use std::io::Read;
        use std::process::Stdio;
        let script = format!("{} proxy --identifier {} --generation 1 --client 00000000000000bb", q(bin), q(identifier));
        let mut child = fx
            .ssh_command(&[], &script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("ssh the other version's proxy");
        let stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let (tx, frames) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut dec = hut_proto::codec::FrameDecoder::new();
            let mut buf = [0u8; 8192];
            while let Ok(n @ 1..) = stdout.read(&mut buf) {
                dec.push(&buf[..n]);
                while let Ok(Some(env)) = dec.next_frame() {
                    if tx.send(env).is_err() {
                        return;
                    }
                }
            }
        });
        let mut me = OtherVersion {
            child,
            stdin,
            frames,
            replay: hut_proto::replay::ReplayBuffer::new(1024),
            painted: Vec::new(),
            next: 0,
        };
        let hello = me.send(hut_proto::envelope::Payload::Hello(hut_proto::hello::Hello {
            proto: hut_proto::hello::PROTO_VERSION,
            build: "0.0.1".into(),
            ..Default::default()
        }));
        let reply = me.reply(hello);
        assert!(matches!(reply.payload, Some(hut_proto::envelope::Payload::Hello(_))), "{reply:?}");
        me
    }

    fn send(&mut self, payload: hut_proto::envelope::Payload) -> u32 {
        use std::io::Write;
        let env = self.replay.send(hut_proto::Envelope { payload: Some(payload), ..Default::default() }).expect("room");
        self.stdin.write_all(&hut_proto::codec::encode_frame(&env).unwrap()).expect("write to the proxy");
        self.stdin.flush().unwrap();
        env.id
    }

    /// The next reply or `None` by `deadline`, painting the output that
    /// arrives first: dropped where already painted, a hole a loss.
    fn pump(&mut self, deadline: Instant) -> Option<hut_proto::Envelope> {
        use hut_proto::envelope::Payload;
        loop {
            let env = self.frames.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok()?;
            if self.replay.receive(&env) != hut_proto::replay::Receipt::Deliver {
                continue;
            }
            let Some(Payload::Event(e)) = &env.payload else { return Some(env) };
            if e.name != "term.output" {
                assert_ne!(e.name, "term.gap", "the other version lost output: {:?}", String::from_utf8_lossy(&e.payload));
                continue;
            }
            let out: hut_proto::term::Output = serde_json::from_slice(&e.payload).expect("term.output");
            let end = out.seq + out.bytes.len() as u64;
            if end <= self.next {
                continue;
            }
            assert!(out.seq <= self.next, "the other version: a hole at {}..{}", self.next, out.seq);
            self.painted.extend_from_slice(&out.bytes[(self.next - out.seq) as usize..]);
            self.next = end;
        }
    }

    fn reply(&mut self, to: u32) -> hut_proto::Envelope {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            match self.pump(deadline) {
                Some(env) if env.responding_to == Some(to) => return env,
                Some(_) => continue,
                None => panic!("the other version's daemon never answered message {to}"),
            }
        }
    }

    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String> {
        use hut_proto::envelope::{Payload, Request};
        let id = self.send(Payload::Request(Request { cmd: cmd.into(), args: serde_json::to_vec(&args).unwrap() }));
        match self.reply(id).payload {
            Some(Payload::Response(r)) => Ok(serde_json::from_slice(&r.result).unwrap_or(Value::Null)),
            Some(Payload::Error(e)) => Err(e.message),
            other => panic!("{cmd}: {other:?}"),
        }
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.painted).into_owned()
    }

    /// Read on until the pane shows marker `k`.
    fn until(&mut self, k: usize) {
        let deadline = Instant::now() + Duration::from_secs(40);
        while !self.text().contains(&marker(k)) {
            assert!(Instant::now() < deadline, "the other version never painted {}: {:?}", marker(k), self.text());
            let _ = self.pump(Instant::now() + Duration::from_millis(200));
        }
    }
}

impl Drop for OtherVersion {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The conch rename on a live host: an app from before it (26.12.15 and
/// earlier) installed `hut-server-stable-<old>`, and that binary's daemon
/// holds a shell with work in it. A new app connects: it installs
/// `conch-server-stable-<this>` beside it, prunes the old binary (the
/// daemon and holder running from it keep running from the deleted file),
/// and opens the same pane on the same holder. Nothing typed before the
/// upgrade is lost, the old client keeps seeing every line, and the new
/// app's tab shows each line once.
#[test]
fn a_new_app_takes_a_shell_over_from_a_legacy_hut_server_daemon() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let dir = format!("{}/.hutsonlabs/term.hut/server", fx.home());

    // The release binary on the host, then a host as the old app left it:
    // only `hut-server-*`, no daemon of this version.
    {
        let warm = pane_app_with("chaos-legacy-warm", fx, &[]);
        let mut c = warm.client();
        connect_client(fx, &mut c, &[]);
    }
    reset_servers(fx);
    let legacy = OtherVersion::install(fx);
    fx.exec_as("hut", &format!("rm -f {}", q(&fx.default_binary())));
    assert_eq!(fx.ls(&dir), ["hut-server-stable-0.0.1".to_string()]);

    // The old app's daemon, and the shell it opened, with work in it.
    let mut old = OtherVersion::start(fx, &legacy, "legacy-old");
    let pane = "hut_chaosit_sh_legacy";
    let spawn = json!({ "pane": pane, "cwd": fx.home(), "argv": ["/bin/sh"], "cols": 80, "rows": 24 });
    old.call("term.spawn", spawn).expect("term.spawn on the legacy daemon");
    let snap = old.call("term.snapshot", json!({ "pane": pane })).expect("term.snapshot");
    old.next = snap["seq"].as_u64().expect("a snapshot seq");
    old.call("term.attach", json!({ "pane": pane, "from_seq": old.next })).expect("term.attach");
    let line = base64::engine::general_purpose::STANDARD.encode("echo m-$((1000+0))\n");
    old.call("term.write", json!({ "pane": pane, "bytes": line })).expect("term.write");
    old.until(0);
    let holder = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));
    let old_daemon = daemons(fx);
    assert!(old_daemon.iter().any(|(_, a)| a.contains("hut-server-stable-0.0.1 ")), "{old_daemon:?}");

    // The new app: installs under the new name, prunes the legacy binary.
    let app = pane_app_with("chaos-legacy-new", fx, &[("HUT_REMOTE_HEARTBEAT_MS", "1000")]);
    let mut c = app.client();
    connect_client(fx, &mut c, &[]);
    assert_eq!(fx.ls(&dir), [binary_name(fx.release)], "conch-server installed, hut-server pruned");
    let both = daemons(fx);
    assert_eq!(both.len(), 2, "the legacy daemon runs on from its deleted binary: {both:?}");
    assert!(both.iter().any(|(_, a)| a.contains(&binary_name(fx.release))), "{both:?}");

    // The same shell, on the same holder: what was typed before is there.
    let mut tab = Tab::new("new", "t-legacy");
    spawn_pane(&mut c, fx, tab.term, pane);
    assert_eq!(holder_pid(fx, pane), Some(holder), "the shell was not replaced");
    tab.until(&mut c, 0);
    for k in 1..5 {
        if k % 2 == 1 {
            type_marker(&mut c, tab.term, k);
        } else {
            let line = base64::engine::general_purpose::STANDARD.encode(format!("echo m-$((1000+{k}))\n"));
            old.call("term.write", json!({ "pane": pane, "bytes": line })).expect("term.write");
        }
        tab.until(&mut c, k);
        old.until(k);
    }
    tab.assert_each_once(&mut c, 0..5);
    let _ = old.pump(Instant::now() + Duration::from_secs(1));
    for k in 0..5 {
        assert_eq!(old.text().matches(&marker(k)).count(), 1, "the old client: {} {:?}", marker(k), old.text());
    }
    assert_eq!(holder_pid(fx, pane), Some(holder), "the same holder throughout");
}

/// Version skew: the Mac on this version, the iPad on another. Two
/// identifiers, two installed binaries, two daemons on the one account,
/// and both reach the pane the Mac opened through the shared holders dir.
/// Each sees every line typed on either side exactly once, and killing
/// this version's daemon leaves the other version's client typing on.
#[test]
fn two_app_versions_run_two_daemons_that_share_the_holders() {
    if !enabled("remote_chaos") {
        return;
    }
    let case = Case::start();
    let fx = case.fx;
    let mac_app = pane_app_with("chaos-skew-mac", fx, &[("HUT_REMOTE_HEARTBEAT_MS", "1000")]);
    let mut mac = mac_app.client();
    connect_client(fx, &mut mac, &[]);
    let pane = "hut_chaosit_sh_skew";
    let mut on_mac = Tab::new("mac", "t-mac");
    spawn_pane(&mut mac, fx, on_mac.term, pane);
    let holder = holder_pid(fx, pane).unwrap_or_else(|| panic!("a holder for {pane}: {:?}", holders(fx)));

    let bin = OtherVersion::install(fx);
    let mut ipad = OtherVersion::start(fx, &bin, "skew-other");
    let both = daemons(fx);
    assert_eq!(both.len(), 2, "one daemon per version: {both:?}");
    assert!(both.iter().any(|(_, a)| a.contains("hut-server-stable-0.0.1 ")), "{both:?}");
    // The other version's spawn finds the pane held: one holder, shared.
    let spawn = json!({ "pane": pane, "cwd": fx.home(), "argv": ["/bin/sh"], "cols": 80, "rows": 24 });
    ipad.call("term.spawn", spawn).expect("term.spawn");
    assert_eq!(holder_pid(fx, pane), Some(holder), "not a holder per version");
    let snap = ipad.call("term.snapshot", json!({ "pane": pane })).expect("term.snapshot");
    ipad.next = snap["seq"].as_u64().expect("a snapshot seq");
    ipad.call("term.attach", json!({ "pane": pane, "from_seq": ipad.next })).expect("term.attach");

    // Typed on each side in turn.
    for k in 0..6 {
        if k % 2 == 0 {
            type_marker(&mut mac, on_mac.term, k);
        } else {
            let line = base64::engine::general_purpose::STANDARD.encode(format!("echo m-$((1000+{k}))\n"));
            ipad.call("term.write", json!({ "pane": pane, "bytes": line })).expect("term.write");
        }
        on_mac.until(&mut mac, k);
        ipad.until(k);
    }

    // This version's daemon dies; the other version's goes on.
    let ours = both.iter().find(|(_, a)| !a.contains("hut-server-stable-0.0.1 ")).unwrap().0;
    fx.exec_as("root", &format!("kill -9 {ours}"));
    for k in 6..9 {
        let line = base64::engine::general_purpose::STANDARD.encode(format!("echo m-$((1000+{k}))\n"));
        ipad.call("term.write", json!({ "pane": pane, "bytes": line })).expect("term.write");
        ipad.until(k);
    }
    on_mac.until(&mut mac, 8);

    on_mac.assert_each_once(&mut mac, 0..9);
    let _ = ipad.pump(Instant::now() + Duration::from_secs(1));
    for k in 0..9 {
        assert_eq!(ipad.text().matches(&marker(k)).count(), 1, "the other version: {} {:?}", marker(k), ipad.text());
    }
    assert_eq!(holder_pid(fx, pane), Some(holder), "the same holder throughout");
}
