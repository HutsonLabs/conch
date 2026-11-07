//! Prune's holder scan (`hut_proto::install::LIVE_HOLDERS_SCRIPT`) against a
//! real `hut-server hold` (#41): the lock file the holder writes is the one
//! the scan reads, so prune keeps the version it runs from. A `Held` guard
//! kills the holder and its shell on drop, so a failing test never leaves a
//! process running.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use hut_proto::install::{prune_unused, LiveHolders, LIVE_HOLDERS_SCRIPT};
use hut_server::holders::{spawn_with, HolderRecord, HoldersDir, SpawnOpts};

const BIN: &str = env!("CARGO_BIN_EXE_hut-server");

/// A live holder; dropping it kills the holder and its shell.
struct Held(HolderRecord);

impl Drop for Held {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-(self.0.shell_pid as i32), libc::SIGKILL);
            libc::kill(self.0.pid as i32, libc::SIGKILL);
        }
    }
}

fn scan(home: &Path, runtime: &Path) -> LiveHolders {
    let out = Command::new("sh")
        .args(["-c", LIVE_HOLDERS_SCRIPT])
        .env("HOME", home)
        .env_remove("XDG_DATA_HOME")
        .env("XDG_RUNTIME_DIR", runtime)
        .output()
        .unwrap();
    assert!(out.status.success(), "scan failed: {}", String::from_utf8_lossy(&out.stderr));
    LiveHolders::parse(&String::from_utf8_lossy(&out.stdout))
}

#[test]
fn prune_keeps_the_version_a_real_holder_runs_from() {
    let tmp = tempfile::Builder::new().prefix("hp").tempdir_in("/tmp").unwrap();
    // The runtime fallback dir, so the holder's lock is somewhere the scan
    // reads and the test's scratch HOME needs no long path.
    let dir = HoldersDir::at(tmp.path().join("hut/.holders"));
    dir.prepare().unwrap();
    let opts = SpawnOpts {
        pane: "prune-p1".into(),
        cwd: tmp.path().into(),
        env: vec![],
        argv: vec!["/bin/sh".into(), "-c".into(), "sleep 30".into()],
        cols: 80,
        rows: 24,
        buffer: None,
        linger: Some(Duration::from_millis(100)),
    };
    let held = Held(spawn_with(BIN.as_ref(), &dir, &opts).expect("holder starts"));
    let version = held.0.version.clone();
    assert_eq!(version, env!("CARGO_PKG_VERSION"));

    let live = scan(&tmp.path().join("home"), tmp.path());
    assert!(live.by_version.get(&version).is_some_and(|n| *n >= 1), "the holder wasn't found: {live:?}");
    assert_eq!(live.unknown, 0);

    // The holder's version is old here: two newer ones are installed, and
    // one older still that nothing runs.
    let (current, previous, unused) = ("99.0.1", "99.0.0", "0.0.1");
    let name = |v: &str| format!("hut-server-stable-{v}");
    let installed = vec![name(current), name(previous), name(&version), name(unused)];
    assert_eq!(prune_unused(&installed, "hut-server-stable-", current, Some(&live)), vec![name(unused)]);

    drop(held);
}
