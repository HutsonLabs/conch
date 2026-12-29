//! Conch's Claude Code mods on a server's host (src/claude_mods.rs,
//! hut_core::claude_mods): a daemon that starts on a host with `claude`
//! registers the marketplace it carries and installs the mods that start
//! on; a mod the user turned off stays off across a server restart and a
//! version change; Settings › Claude mods lists and switches them over the
//! session (`claude_mods_list` / `claude_mods_set`, the `agents` cap).
//!
//! `claude` is hut-core's fake (tests/fake_claude.sh): it answers `claude
//! plugin …` as Claude Code does and keeps its state under
//! `$HOME/.fake-claude`, every call in `calls.log` there.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use support::*;

const FAKE_CLAUDE: &str = include_str!("../../hut-core/tests/fake_claude.sh");

/// Long enough for the daemon's login-shell read and a few fake `claude`s.
const SYNCED: Duration = Duration::from_secs(60);

/// The checkout's catalog: the mods the binary carries.
fn catalog() -> Vec<(String, bool)> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../claude-mods/catalog.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    v.as_array().unwrap().iter().map(|m| (m["name"].as_str().unwrap().to_string(), m["defaultEnabled"] == true)).collect()
}

struct Host {
    home: Home,
}

impl Host {
    /// A home whose login PATH has the fake `claude`, the start-up sync on.
    fn with_claude() -> Host {
        let mut home = Home::new();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, FAKE_CLAUDE).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The mods need kit on the host.
        let kit = home.path().join(".config/devkit");
        std::fs::create_dir_all(&kit).unwrap();
        std::fs::write(kit.join("installed.json"), r#"{"profiles": ["generic"]}"#).unwrap();
        home.set_env("PATH", format!("{}:/usr/bin:/bin", bin.display()));
        home.unset_env("CONCH_SERVER_CLAUDE_MODS");
        Host { home }
    }

    fn fake(&self) -> PathBuf {
        self.home.path().join(".fake-claude")
    }

    fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.fake().join("calls.log")).unwrap_or_default().lines().map(str::to_string).collect()
    }

    fn enabled(&self, name: &str) -> Option<bool> {
        std::fs::read_to_string(self.fake().join("inst").join(name)).ok().map(|t| t.trim() == "true")
    }

    fn state_path(&self) -> PathBuf {
        self.home.path().join(".conch/claude-mods.json")
    }

    fn state(&self) -> Value {
        std::fs::read_to_string(self.state_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
    }

    /// Start a daemon directly (`run`), as a fresh start on the host is.
    fn start(&self, name: &str) -> std::process::Child {
        self.home.spawn_run(&self.home.run_paths(name))
    }

    /// Wait for the start-up sync to run its `plugin list` for the `n`th time.
    fn wait_listed(&self, n: usize) {
        let listed = || self.calls().iter().filter(|c| *c == "plugin list --json").count() >= n;
        assert!(wait_until(SYNCED, listed), "sync #{n} never listed the plugins: {:?}", self.calls());
    }
}

fn stop(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn a_server_registers_the_mods_with_its_hosts_claude_and_a_disable_survives_restarts_and_upgrades() {
    let host = Host::with_claude();
    let cat = catalog();
    assert!(cat.len() >= 9, "{cat:?}");
    let on: Vec<&str> = cat.iter().filter(|(_, d)| *d).map(|(n, _)| n.as_str()).collect();
    let off: Vec<&str> = cat.iter().filter(|(_, d)| !*d).map(|(n, _)| n.as_str()).collect();
    assert!(!on.is_empty(), "some mod starts on");

    // First start: the marketplace copied to ~/.conch/claude-mods, added
    // there, and each default-on mod installed.
    let d = host.start("first");
    let seen_all = || host.state()["seen"].as_array().is_some_and(|s| s.len() == cat.len());
    assert!(wait_until(SYNCED, seen_all), "the sync recorded every mod: {} / {:?}", host.state(), host.calls());
    stop(d);
    let dir = host.home.path().join(".conch/claude-mods");
    assert!(dir.join(".claude-plugin/marketplace.json").is_file(), "copied from the binary");
    assert!(dir.join("catalog.json").is_file());
    assert_eq!(std::fs::read_to_string(host.fake().join("mk")).unwrap(), dir.display().to_string(), "added at the stable dir");
    for n in &on {
        assert_eq!(host.enabled(n), Some(true), "{n} installed");
    }
    for n in &off {
        assert_eq!(host.enabled(n), None, "{n} starts off");
    }
    assert_eq!(host.state()["version"], env!("CARGO_PKG_VERSION"));

    // Settings › Claude mods, over a session: list, then turn one off.
    let victim = on[0];
    let mut client = Client::connect(&host.home, "ws");
    let st = client.ok("claude_mods_list", json!({}));
    assert_eq!(st["claude"]["installed"], true, "{st}");
    assert_eq!(st["claude"]["version"], "2.1.353");
    assert_eq!(st["mods"].as_array().unwrap().len(), cat.len());
    let row = |st: &Value, n: &str| st["mods"].as_array().unwrap().iter().find(|m| m["name"] == n).cloned().unwrap();
    assert_eq!(row(&st, victim)["enabled"], true);
    let st = client.ok("claude_mods_set", json!({ "name": victim, "enabled": false }));
    assert_eq!(row(&st, victim)["enabled"], false, "{st}");
    assert_eq!(st["error"], Value::Null);
    assert_eq!(st["reload"], true);
    let bad = client.ok("claude_mods_set", json!({ "name": "--help", "enabled": true }));
    assert!(bad["error"].as_str().unwrap_or_default().contains("no Claude mod"), "{bad}");
    assert_eq!(host.enabled(victim), Some(false));
    drop(client);
    // Wait for the session's own daemon (whose start-up sync ran too) to go
    // quiet, then stop it: what follows counts that daemon's calls.
    let pid = host.home.daemon_pid("ws");
    kill_if_conch_server(pid);
    assert!(wait_dead(pid, WAIT));

    // A restart: the sync only looks; the disable stands.
    let before = host.calls().iter().filter(|c| *c == "plugin list --json").count();
    let d = host.start("restart");
    host.wait_listed(before + 1);
    stop(d);
    assert_eq!(host.enabled(victim), Some(false), "a restart never re-enables: {:?}", host.calls());
    assert!(!host.calls().iter().any(|c| c.contains(&format!("enable {victim}@conch")) && !c.contains("disable")), "{:?}", host.calls());

    // A version change: the state says an older server copied the mods; a
    // newer one copies again and refreshes the marketplace, and the disable
    // still stands.
    let mut st = host.state();
    st["version"] = json!("1.0.0");
    std::fs::write(host.state_path(), serde_json::to_string(&st).unwrap()).unwrap();
    std::fs::write(dir.join("stale"), "from the old copy").unwrap();
    let before = host.calls().iter().filter(|c| *c == "plugin list --json").count();
    let d = host.start("upgrade");
    host.wait_listed(before + 1);
    stop(d);
    assert!(host.calls().contains(&"plugin marketplace update conch --json".to_string()), "{:?}", host.calls());
    assert!(!dir.join("stale").exists(), "copied afresh");
    assert_eq!(host.state()["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(host.enabled(victim), Some(false), "an upgrade never re-enables");
    let installs = host.calls().iter().filter(|c| c.starts_with(&format!("plugin install {victim}@conch"))).count();
    assert_eq!(installs, 1, "installed once, on first sight: {:?}", host.calls());
}

#[test]
fn without_claude_the_server_leaves_the_host_alone() {
    let mut home = Home::new();
    home.set_env("PATH", "/usr/bin:/bin");
    home.unset_env("CONCH_SERVER_CLAUDE_MODS");
    // The installers' system paths are searched whatever PATH says; a host
    // with Claude Code there has one, and this is not that host.
    if ["/usr/local/bin/claude", "/opt/homebrew/bin/claude"].iter().any(|p| Path::new(p).is_file()) {
        eprintln!("skipped: this host has a system-wide claude");
        return;
    }
    let mut client = Client::connect(&home, "ws");
    let st = client.ok("claude_mods_list", json!({}));
    assert_eq!(st["claude"]["installed"], false, "{st}");
    assert!(st["mods"].as_array().unwrap().len() >= 9, "the catalog still shows, from the binary: {st}");
    assert_eq!(st["bundled"], true);
    let st = client.ok("claude_mods_set", json!({ "name": "conch-status-bridge", "enabled": true }));
    assert_eq!(st["error"], "Claude Code isn't installed");
    std::thread::sleep(Duration::from_millis(500));
    assert!(!home.path().join(".conch/claude-mods").exists(), "nothing copied without claude");
    assert!(!home.path().join(".conch/claude-mods.json").exists());
}
