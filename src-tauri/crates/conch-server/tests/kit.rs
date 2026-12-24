//! kit on a server's host (src/kit.rs): a daemon that starts where kit is installed has it
//! refreshed; where it isn't, nothing runs; `conch-server kit …` runs it.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Duration;

use support::*;

fn host() -> (Home, PathBuf) {
    let mut home = Home::new();
    let kit = home.path().join("fake-kit");
    std::fs::write(&kit, "#!/bin/sh\necho \"$*\" >> \"$HOME/calls\"\necho \"ran $*\"\n").unwrap();
    std::fs::set_permissions(&kit, std::fs::Permissions::from_mode(0o755)).unwrap();
    home.set_env("CONCH_KIT", &kit);
    home.set_env("PATH", "/usr/bin:/bin");
    let calls = home.path().join("calls");
    (home, calls)
}

fn stop(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn a_starting_daemon_refreshes_an_installed_kit() {
    let (home, calls) = host();
    let dir = home.path().join(".config/devkit");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("installed.json"), r#"{"profiles": ["generic"]}"#).unwrap();
    let d = home.spawn_run(&home.run_paths("first"));
    let ran = || std::fs::read_to_string(&calls).is_ok_and(|t| t == "install --refresh\n");
    assert!(wait_until(Duration::from_secs(60), ran), "{:?}", std::fs::read_to_string(&calls));
    stop(d);
}

#[test]
fn a_host_without_kit_is_left_alone() {
    let (home, calls) = host();
    let _client = Client::connect(&home, "ws");
    std::thread::sleep(Duration::from_millis(500));
    assert!(!calls.exists());
}

#[test]
fn the_kit_verb_runs_it() {
    let (home, calls) = host();
    let out = home.command().args(["kit", "install", "--profile", "generic"]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "ran install --profile generic\n");
    assert_eq!(std::fs::read_to_string(&calls).unwrap(), "install --profile generic\n");
}
