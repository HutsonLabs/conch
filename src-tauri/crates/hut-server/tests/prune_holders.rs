//! Against a real `hut-server hold` (#41): the lock file the holder writes is
//! the one `th remote doctor`'s scan (`hut_proto::install::LIVE_HOLDERS_SCRIPT`)
//! reads, and prune deleting the binary a holder runs from leaves the holder
//! running, which is what lets prune keep only the latest version. A `Held` guard
//! kills the holder and its shell on drop, so a failing test never leaves a
//! process running.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use hut_proto::install::{prune_unused, LiveHolders, LIVE_HOLDERS_SCRIPT};
use hut_server::holders::{spawn_with, HolderRecord, HoldersDir, SpawnOpts};

const BIN: &str = env!("CARGO_BIN_EXE_conch-server");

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
fn a_holder_outlives_the_prune_of_the_binary_it_runs_from() {
    let tmp = tempfile::Builder::new().prefix("hp").tempdir_in("/tmp").unwrap();
    // The runtime fallback dir, so the holder's lock is somewhere the scan
    // reads and the test's scratch HOME needs no long path.
    let dir = HoldersDir::at(tmp.path().join("hut/.holders"));
    dir.prepare().unwrap();
    // The holder runs from an installed copy, old here: a newer one is
    // installed beside it.
    let server = tmp.path().join("server");
    std::fs::create_dir_all(&server).unwrap();
    let version = env!("CARGO_PKG_VERSION");
    let name = |v: &str| format!("hut-server-stable-{v}");
    let old = server.join(name(version));
    std::fs::copy(BIN, &old).unwrap();
    let opts = SpawnOpts {
        pane: "prune-p1".into(),
        cwd: tmp.path().into(),
        env: vec![],
        argv: vec!["/bin/sh".into(), "-c".into(), "sleep 30".into()],
        cols: 80,
        rows: 24,
        buffer: None,
        linger: Some(Duration::from_millis(100)),
        shell_integration: false,
    };
    let held = Held(spawn_with(&old, &dir, &opts).expect("holder starts"));
    assert_eq!(held.0.version, version);

    let live = scan(&tmp.path().join("home"), tmp.path());
    assert!(live.by_version.get(version).is_some_and(|n| *n >= 1), "the holder wasn't found: {live:?}");

    let current = "99.0.1";
    let installed = vec![name(current), name(version)];
    let gone = prune_unused(&installed, "hut-server-stable-", current);
    assert_eq!(gone, vec![name(version)]);
    std::fs::remove_file(&old).unwrap();

    // Its binary gone, the holder still runs and still serves its socket.
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(unsafe { libc::kill(held.0.pid as i32, 0) }, 0, "the holder died with its binary");
    assert!(std::os::unix::net::UnixStream::connect(&held.0.socket).is_ok(), "the holder stopped listening");

    drop(held);
}
