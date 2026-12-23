//! A local pane held by a shell holder (`terminal.backend = "holder"`, #42),
//! across a real quit and relaunch of the app (#45).
//!
//! src/holders.rs proves the parts in-process (a holder this test binary
//! runs, an `Attachment` dropped and opened again). This drives the real
//! app instead: `th web` (`support::daemon`) with `HUT_TEST_SERVED_PANES=1`,
//! so it serves `pty_spawn`'s pane as the webview gets it. The first
//! launch copies its own binary to `~/.term-hut/bin/hold-<version>` and
//! starts the pane's holder from there; the app then quits (the process
//! ends, its home stays) and starts again on the same home, where an
//! ordinary `pty_spawn` of the same pane finds the holder in the holders
//! dir and paints its screen back.
//!
//! Runs everywhere, no fixture needed:
//!
//! ```sh
//! cargo test --test local_holders
//! ```

// The holders and conch_server are desktop-only (Cargo.toml).
#![cfg(not(any(target_os = "android", target_os = "ios")))]

mod support;

use std::path::Path;
use std::time::Duration;

use conch_server::holders::{HolderRecord, HoldersDir};
use conch_server::paths::PathEnv;
use serde_json::json;

use support::daemon::{Daemon, DaemonOpts, WsClient};

fn opts() -> DaemonOpts {
    DaemonOpts { env: vec![("HUT_TEST_SERVED_PANES".into(), "1".into())], ..Default::default() }
}

/// The holders dir the app resolves for `home` (its `$HOME`; the daemon
/// gets no XDG variables).
fn holders_dir(home: &Path) -> HoldersDir {
    HoldersDir::resolve_on_host(&PathEnv {
        home: home.into(),
        xdg_data_home: None,
        xdg_runtime_dir: None,
        uid: unsafe { libc::getuid() },
    })
}

/// Kills the pane's holder and shell however the case ends, beside the
/// daemon wrapper's own sweep: no shell outlives the test.
struct Reap(HoldersDir, &'static str);
impl Drop for Reap {
    fn drop(&mut self) {
        if let Ok(Some(r)) = self.0.lookup(self.1) {
            unsafe {
                libc::killpg(r.shell_pid as libc::pid_t, libc::SIGKILL);
                libc::kill(r.pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

fn spawn_pane(c: &mut WsClient, cwd: &Path, term: &str, pane: &str) {
    c.call(
        "pty_spawn",
        json!({ "termId": term, "cwd": cwd, "cols": 80, "rows": 24, "session": pane, "project": "proj" }),
    )
    .unwrap_or_else(|e| panic!("pty_spawn {pane}: {e}"));
}

fn type_in(c: &mut WsClient, term: &str, text: &str) {
    c.call("pty_write", json!({ "termId": term, "data": text })).expect("pty_write");
}

fn holder(dir: &HoldersDir, pane: &str) -> Option<HolderRecord> {
    dir.lookup(pane).expect("holders dir")
}

fn alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[test]
fn a_local_holder_pane_survives_the_app_quitting_and_comes_back_on_relaunch() {
    let (pane, term) = ("hut_localit_sh_held", "t-local-held");
    let app = Daemon::start("lhold", opts(), |_| {});
    let home = app.home.clone();
    let dir = holders_dir(&home);
    let _reap = Reap(dir.clone(), pane);
    let mut c = app.client();

    // First launch: the pane's holder is started from the copied binary.
    spawn_pane(&mut c, &home, term, pane);
    type_in(&mut c, term, "echo held-$((6*7))\n");
    let seen = c.painted_until(term, "held-42", Duration::from_secs(20));
    assert!(seen.contains("held-42"), "the pane ran the command: {seen:?}\n{}", app.log());
    let rec = holder(&dir, pane).unwrap_or_else(|| panic!("a holder for {pane} in {}", dir.dir.display()));
    assert!(alive(rec.pid) && alive(rec.shell_pid));
    let bins: Vec<String> = std::fs::read_dir(home.join(".term-hut/bin"))
        .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    assert!(bins.iter().any(|b| b.starts_with("hold-")), "run from a copy of the app: {bins:?}");

    // Quit. The app process is gone; the shell is not.
    drop(c);
    let app = app.relaunch(opts());
    assert!(alive(rec.pid), "the holder outlived the app");
    assert!(alive(rec.shell_pid), "the shell outlived the app");

    // Relaunch: the same pane id re-attaches to the same holder, its
    // screen painted from the holder's snapshot, and it is live.
    let mut c = app.client();
    spawn_pane(&mut c, &home, term, pane);
    let seen = c.painted_until(term, "held-42", Duration::from_secs(20));
    assert!(seen.contains("held-42"), "the screen came back: {seen:?}\n{}", app.log());
    assert_eq!(holder(&dir, pane).map(|r| r.pid), Some(rec.pid), "the same holder, not a new one");
    type_in(&mut c, term, "echo again-$((1+1))\n");
    let seen = c.painted_until(term, "again-2", Duration::from_secs(20));
    assert!(seen.contains("again-2"), "live after the relaunch: {seen:?}");
}

/// A pane that shows a background Claude session (`claude agents`) hears that
/// session's mods in place of its own, and its card's buttons reach them;
/// back at the list it hears its own again.
#[test]
fn a_pane_that_shows_a_background_session_hears_its_mods() {
    use serde_json::Value;
    let (pane, term, guard) = ("hut_localit_sh_jobs", "t-local-jobs", "conch-collision-guard");
    let app = Daemon::start("ljobs", opts(), |_| {});
    let home = app.home.clone();
    let dir = holders_dir(&home);
    let _reap = Reap(dir.clone(), pane);
    let mut c = app.client();
    spawn_pane(&mut c, &home, term, pane);
    let bin = env!("CARGO_BIN_EXE_conch");
    // The pane's own session, and a background one under its job.
    let hold = |f: &str, more: &str| {
        format!("mkfifo {f}.in; '{bin}' mod link {guard} {more} <{f}.in >{f}.out 2>{f}.err & exec {}>{f}.in; echo '{{\"report\":{{\"of\":\"{f}\"}}}}' >{f}.in; ", if more.is_empty() { 8 } else { 9 })
    };
    type_in(&mut c, term, &format!("{}{}echo li''nked\n", hold("own", ""), hold("bg", "--job d7fe4c93")));
    c.painted_until(term, "linked", Duration::from_secs(20));
    let event = format!("pty://mods/{term}");
    let set = |c: &mut WsClient, job: Value, of: &str| {
        let want = |p: &Value| p["job"] == job && p["mods"].as_array().is_some_and(|m| m.len() == 1 && m[0]["of"] == of);
        c.wait_event(Duration::from_secs(10), |e, p| e == event && want(p)).unwrap_or_else(|| panic!("no pty://mods of {of}"));
    };
    set(&mut c, Value::Null, "own");
    assert!(c.call("claude_mods_viewing", json!({ "termId": term, "job": "../../x" })).is_err());
    assert_eq!(c.call("claude_mods_viewing", json!({ "termId": "t-none", "job": "d7fe4c93" })).unwrap(), false);
    assert_eq!(c.call("claude_mods_viewing", json!({ "termId": term, "job": "d7fe4c93" })).unwrap(), true);
    set(&mut c, json!("d7fe4c93"), "bg");
    c.call("claude_mod_action", json!({ "termId": term, "mod": guard, "action": "allow", "target": null })).unwrap();
    let read = |f: &str| std::fs::read_to_string(home.join(f)).unwrap_or_default();
    let until = std::time::Instant::now() + Duration::from_secs(5);
    while !read("bg.out").contains(r#""action":"allow""#) {
        assert!(std::time::Instant::now() < until, "the button never came: {:?} {:?}", read("bg.out"), read("bg.err"));
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!read("own.out").contains("allow"));
    c.call("claude_mods_viewing", json!({ "termId": term, "job": null })).unwrap();
    set(&mut c, Value::Null, "own");
}

/// What a pane's Claude Code mods report reaches the page as `pty://mods`, a
/// card's button reaches the mod, and the mod leaves the terminal only while
/// a page draws its card: over the app's own watcher and `th web`'s socket.
#[test]
fn a_panes_mods_reach_the_page_and_its_buttons_reach_them() {
    use serde_json::Value;
    use std::io::Write;
    let (pane, term, guard) = ("hut_localit_sh_mods", "t-local-mods", "conch-collision-guard");
    let app = Daemon::start("lmods", opts(), |_| {});
    let home = app.home.clone();
    let dir = holders_dir(&home);
    let _reap = Reap(dir.clone(), pane);
    let mut c = app.client();
    spawn_pane(&mut c, &home, term, pane);
    // As a mod runs it: the app's own `conch`, a child of the pane's shell.
    let bin = env!("CARGO_BIN_EXE_conch");
    type_in(&mut c, term, &format!("mkfifo in; '{bin}' mod link {guard} <in >out 2>err & exec 9>in; echo li''nked\n"));
    c.painted_until(term, "linked", Duration::from_secs(20));

    let mut input = std::fs::OpenOptions::new().write(true).open(home.join("in")).expect("the link's input");
    let mut say = |v: Value| writeln!(input, "{}", json!({ "report": v })).unwrap();
    let out = || std::fs::read_to_string(home.join("out")).unwrap_or_default();
    let told = |want: &str, within: u64| {
        let until = std::time::Instant::now() + Duration::from_secs(within);
        while out().lines().last() != Some(want) {
            assert!(std::time::Instant::now() < until, "never told {want}: {:?} {:?}", out(), std::fs::read_to_string(home.join("err")));
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let event = format!("pty://mods/{term}");
    let set = |c: &mut WsClient, n: usize| {
        c.wait_event(Duration::from_secs(10), |e, p| e == event && p["mods"].as_array().is_some_and(|m| m.len() == n))
            .unwrap_or_else(|| panic!("no pty://mods of {n}"))
            .1
    };
    told(r#"{"shown":false}"#, 10);
    say(json!({ "pending": { "path": "src/a.rs", "by": "another", "mins": 4 } }));
    let p = set(&mut c, 1);
    assert_eq!(p["mods"][0]["id"], guard);
    assert_eq!(p["mods"][0]["pending"]["path"], "src/a.rs");
    assert!(p["gen"].as_u64().is_some() && p["now"].as_u64().unwrap() > 1_600_000_000_000);
    told(r#"{"shown":false}"#, 1);

    c.call("claude_mods_shown", json!({ "termId": term, "mods": [guard] })).unwrap();
    told(r#"{"shown":true}"#, 5);
    c.call("claude_mod_action", json!({ "termId": term, "mod": guard, "action": "allow", "target": null })).unwrap();
    told(r#"{"act":{"action":"allow","target":null}}"#, 5);
    assert!(c.call("claude_mod_action", json!({ "termId": term, "mod": "conch-detach", "action": "x", "target": null })).is_err());

    // The browser goes: the terminal has the mod again at once, though the
    // tab's shell is kept for the page to come back to.
    drop(c);
    told(r#"{"shown":false}"#, 5);
}
