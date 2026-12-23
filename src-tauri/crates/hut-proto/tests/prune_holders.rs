//! Prune keeps only the latest `conch-server` version (under either name) (and any newer one), and
//! `th remote doctor`'s holder scan (#41).
//! `cargo test -p hut-proto --test prune_holders` runs them all.
//!
//! The planner (`prune_unused`) and the scan's parser (`LiveHolders::parse`)
//! are pure; the `scan_` tests run `LIVE_HOLDERS_SCRIPT` under `sh` against a
//! scratch `$HOME` whose lock files name this test process (alive, so a
//! "live holder" that needs no process of its own) or a reaped child (dead).

use std::path::{Path, PathBuf};
use std::process::Command;

use hut_proto::install::{prune_candidates, prune_unused, Channel, LiveHolders, LIVE_HOLDERS_SCRIPT};

const STABLE: &str = "conch-server-stable-";

fn names(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// N = 26.11.5 current; N-1 previous; N-2 and N-3 old.
fn installed() -> Vec<String> {
    names(&[
        "conch-server-stable-26.11.5",
        "conch-server-stable-26.11.4",
        "conch-server-stable-26.11.3",
        "conch-server-stable-26.11.2",
        "conch-server-nightly-26.11.1",
        "notes.txt",
    ])
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn prune_removes_every_older_version_of_the_channel() {
    let got = sorted(prune_unused(&installed(), STABLE, "26.11.5"));
    assert_eq!(got, vec!["conch-server-stable-26.11.2", "conch-server-stable-26.11.3", "conch-server-stable-26.11.4"]);
    assert_eq!(got, sorted(prune_candidates(&installed(), Channel::Stable, "26.11.5")));
}

#[test]
fn prune_never_removes_a_newer_version() {
    // An older client on a shared host leaves the newer client's binary.
    let got = sorted(prune_unused(&installed(), STABLE, "26.11.3"));
    assert_eq!(got, vec!["conch-server-stable-26.11.2"]);
}

/// A host upgraded across the rename holds both names: every older version
/// goes under either, the current one stays under both (the legacy copy may
/// be what a live daemon runs from), and a newer one stays whatever its name.
#[test]
fn prune_covers_the_legacy_name_too() {
    let mixed = names(&[
        "conch-server-stable-26.12.16",
        "hut-server-stable-26.12.16",
        "hut-server-stable-26.12.15",
        "hut-server-stable-26.11.2",
        "hut-server-stable-26.12.20",
        "hut-server-nightly-26.11.1",
        "hut-server-stable-26.12.15-download-41-0.gz",
        "notes.txt",
    ]);
    let got = sorted(prune_candidates(&mixed, Channel::Stable, "26.12.16"));
    assert_eq!(got, vec!["hut-server-stable-26.11.2", "hut-server-stable-26.12.15"]);
    let got = sorted(prune_candidates(&mixed, Channel::Nightly, "26.12.16"));
    assert_eq!(got, vec!["hut-server-nightly-26.11.1"]);
}

#[test]
fn prune_works_for_local_hold_copies_by_prefix() {
    let local = names(&["hold", "hold-26.11.5", "hold-26.11.4", "hold-26.11.3", "hold-26.11.2.tmp"]);
    assert_eq!(sorted(prune_unused(&local, "hold-", "26.11.5")), vec!["hold-26.11.3", "hold-26.11.4"]);
}

#[test]
fn parse_reads_versions_from_records_and_falls_back_to_argv() {
    let rec = |pid: u32, v: &str| format!(r#"{{"pane":"p","pid":{pid},"shell_pid":9,"version":"{v}","cwd":"/","cmd":[],"started":0}}"#);
    let scan = [
        // A record that matches its lock's pid.
        format!("100\t{}\t/home/u/.hutsonlabs/term.hut/server/hut-server-stable-26.11.3 hold --pane p1", rec(100, "26.11.3")),
        format!("101\t{}\t/x/hut-server-stable-26.11.3 hold --pane p2", rec(101, "26.11.3")),
        // A new-named binary, mid-rewrite.
        "107\t\t/home/u/.hutsonlabs/term.hut/server/conch-server-stable-26.12.16 hold --pane p7".to_string(),
        // Mid-rewrite: no record yet, so the binary it runs from says.
        "102\t\t/home/u/.hutsonlabs/term.hut/server/hut-server-nightly-26.11.4 hold --pane p3".to_string(),
        // A local copy.
        "103\t{\"garbled\t/Users/u/.term-hut/bin/hold-26.10.9 hold --pane p4".to_string(),
        // The lock's pid now belongs to something else: not a holder.
        "104\t\t/usr/bin/vim notes.txt".to_string(),
        // A holder whose binary has no version in its name: unknown.
        "105\t\t/opt/conch-server hold --pane p5".to_string(),
        // `ps` printed nothing: unknown.
        "106\t\t".to_string(),
        String::new(),
    ]
    .join("\n");
    let live = LiveHolders::parse(&scan);
    let by: Vec<(&str, u32)> = live.by_version.iter().map(|(v, n)| (v.as_str(), *n)).collect();
    assert_eq!(by, vec![("26.10.9", 1), ("26.11.3", 2), ("26.11.4", 1), ("26.12.16", 1)]);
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

/// The holders dir `conch_server::holders::holders_dir` picks under `home`.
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
#[test]
fn scan_counts_live_holders_by_version_and_skips_dead_ones() {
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
}

#[test]
fn scan_with_no_holders_dir_succeeds() {
    let s = Scratch::new("none");
    let live = scan(&s.0.join("home"), &s.0.join("run"));
    assert!(live.by_version.keys().all(|v| !v.starts_with("1.0.")));
}
