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

mod support;

use std::path::Path;
use std::time::Duration;

use hut_server::holders::{HolderRecord, HoldersDir};
use hut_server::paths::PathEnv;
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
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");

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
    c.call("terminal_backend", json!({ "backend": "holder" })).expect("terminal_backend");
    spawn_pane(&mut c, &home, term, pane);
    let seen = c.painted_until(term, "held-42", Duration::from_secs(20));
    assert!(seen.contains("held-42"), "the screen came back: {seen:?}\n{}", app.log());
    assert_eq!(holder(&dir, pane).map(|r| r.pid), Some(rec.pid), "the same holder, not a new one");
    type_in(&mut c, term, "echo again-$((1+1))\n");
    let seen = c.painted_until(term, "again-2", Duration::from_secs(20));
    assert!(seen.contains("again-2"), "live after the relaunch: {seen:?}");
}
