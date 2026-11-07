//! Prune never removes a `hut-server` version a live holder runs from (#41).
//! `cargo test -p hut-proto --test prune_holders` runs them all.
//!
//! The planner (`prune_unused`) and the scan's parser (`LiveHolders::parse`)
//! are pure; the `scan_` tests run `LIVE_HOLDERS_SCRIPT` under `sh` against a
//! scratch `$HOME` whose lock files name this test process (alive, so a
//! "live holder" that needs no process of its own) or a reaped child (dead).

use std::path::{Path, PathBuf};
use std::process::Command;

use hut_proto::install::{prune_candidates, prune_unused, Channel, LiveHolders, LIVE_HOLDERS_SCRIPT};

const STABLE: &str = "hut-server-stable-";

fn names(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// N = 26.11.5 current; N-1 previous; N-2 and N-3 old.
fn installed() -> Vec<String> {
    names(&[
        "hut-server-stable-26.11.5",
        "hut-server-stable-26.11.4",
        "hut-server-stable-26.11.3",
        "hut-server-stable-26.11.2",
        "hut-server-nightly-26.11.1",
        "notes.txt",
    ])
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn prune_keeps_a_live_holders_version_and_removes_an_unused_one() {
    let live = LiveHolders::from_versions(["26.11.3"]);
    let got = prune_unused(&installed(), STABLE, "26.11.5", Some(&live));
    assert_eq!(got, vec!["hut-server-stable-26.11.2"]);
}

#[test]
fn prune_with_no_live_holders_is_current_plus_previous() {
    let got = sorted(prune_unused(&installed(), STABLE, "26.11.5", Some(&LiveHolders::default())));
    assert_eq!(got, vec!["hut-server-stable-26.11.2", "hut-server-stable-26.11.3"]);
    assert_eq!(got, sorted(prune_candidates(&installed(), Channel::Stable, "26.11.5")));
}

#[test]
fn prune_deletes_nothing_when_holders_are_unknown() {
    assert!(prune_unused(&installed(), STABLE, "26.11.5", None).is_empty());
    let mut live = LiveHolders::from_versions(["26.11.3"]);
    live.unknown = 1;
    assert!(prune_unused(&installed(), STABLE, "26.11.5", Some(&live)).is_empty());
}

#[test]
fn prune_works_for_local_hold_copies_by_prefix() {
    let local = names(&["hold-26.11.5", "hold-26.11.4", "hold-26.11.3", "hold-26.11.2", "hold-26.11.2.tmp"]);
    let live = LiveHolders::from_versions(["26.11.2"]);
    assert_eq!(prune_unused(&local, "hold-", "26.11.5", Some(&live)), vec!["hold-26.11.3"]);
}

#[test]
fn parse_reads_versions_from_records_and_falls_back_to_argv() {
    let rec = |pid: u32, v: &str| format!(r#"{{"pane":"p","pid":{pid},"shell_pid":9,"version":"{v}","cwd":"/","cmd":[],"started":0}}"#);
    let scan = [
        // A record that matches its lock's pid.
        format!("100\t{}\t/home/u/.hut_server/hut-server-stable-26.11.3 hold --pane p1", rec(100, "26.11.3")),
        format!("101\t{}\t/x/hut-server-stable-26.11.3 hold --pane p2", rec(101, "26.11.3")),
        // Mid-rewrite: no record yet, so the binary it runs from says.
        "102\t\t/home/u/.hut_server/hut-server-nightly-26.11.4 hold --pane p3".to_string(),
        // A local copy.
        "103\t{\"garbled\t/Users/u/.term-hut/bin/hold-26.10.9 hold --pane p4".to_string(),
        // The lock's pid now belongs to something else: not a holder.
        "104\t\t/usr/bin/vim notes.txt".to_string(),
        // A holder whose binary has no version in its name: unknown.
        "105\t\t/opt/hut-server hold --pane p5".to_string(),
        // `ps` printed nothing: unknown.
        "106\t\t".to_string(),
        String::new(),
    ]
    .join("\n");
    let live = LiveHolders::parse(&scan);
    let by: Vec<(&str, u32)> = live.by_version.iter().map(|(v, n)| (v.as_str(), *n)).collect();
    assert_eq!(by, vec![("26.10.9", 1), ("26.11.3", 2), ("26.11.4", 1)]);
    assert_eq!(live.unknown, 2);
}

// ---- the host script, run for real ----

struct Scratch(PathBuf);

impl Scratch {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("hut-prune-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The holders dir `hut_server::holders::holders_dir` picks under `home`.
fn data_holders(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/term-hut/holders")
    } else {
        home.join(".local/share/term-hut/holders")
    }
}

fn write_lock(dir: &Path, pane: &str, pid: u32, version: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let rec = format!(
        r#"{{"pane":"{pane}","pid":{pid},"shell_pid":1,"version":"{version}","cwd":"/","cmd":["sh"],"started":0,"attached":0}}"#
    );
    std::fs::write(dir.join(format!("{pane}.lock")), format!("{pid}\n{rec}")).unwrap();
}

/// A pid nothing runs as: a child that has exited and been reaped.
fn dead_pid() -> u32 {
    let mut child = Command::new("true").spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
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

/// Versions no real holder on this machine runs (the scan also reads the
/// host-wide `/tmp/hut-<uid>/.holders`).
fn test_installed() -> Vec<String> {
    names(&["hut-server-stable-1.0.5", "hut-server-stable-1.0.4", "hut-server-stable-1.0.3", "hut-server-stable-1.0.2"])
}

#[test]
fn scan_keeps_a_live_holders_version_and_the_disk_full_prune_still_frees_space() {
    let s = Scratch::new("live");
    let home = s.0.join("home");
    let runtime = s.0.join("run");
    // A live holder on N-2 in the default dir; a dead one (its lock left
    // behind) on N-3 in the runtime fallback.
    write_lock(&data_holders(&home), "p1", std::process::id(), "1.0.3");
    write_lock(&runtime.join("hut/.holders"), "p2", dead_pid(), "1.0.2");

    let live = scan(&home, &runtime);
    assert_eq!(live.by_version.get("1.0.3"), Some(&1));
    assert!(!live.by_version.contains_key("1.0.2"), "a dead holder counted as live");
    // The disk-full prune: N-3 goes, N-2 stays.
    assert_eq!(prune_unused(&test_installed(), STABLE, "1.0.5", Some(&live)), vec!["hut-server-stable-1.0.2"]);
}

#[test]
fn scan_with_no_holders_dir_succeeds() {
    let s = Scratch::new("none");
    let live = scan(&s.0.join("home"), &s.0.join("run"));
    assert!(live.by_version.keys().all(|v| !v.starts_with("1.0.")));
}
