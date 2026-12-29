//! T6.1: conch-server serves `watch`, and the git status service pushes
//! (docs/plans/remote-server.md, Phase 6).
//!
//! Driven through a real `conch-server proxy` and its daemon, in an isolated
//! temp `$HOME`. Every push arrives as an `Event` envelope carrying the
//! app's event name and JSON payload, exactly what the local app emits, so
//! the client can hand it to the frontend unchanged:
//! - `fs_watch { path }` → `fs://changed { root, dirs }` (hut-core's tree
//!   watcher, coalesced); `fs_unwatch {}` stops it;
//! - `fs_watch_files { paths }` → `fs://file-changed { paths }`;
//! - `git_status_watch { root }` → `git://status { root, snapshot }` at once,
//!   then on change; `git_status_poke { root }` asks for a fresh tick;
//!   `git_status_unwatch { root }` stops it;
//! - `watch_worktrees { anchorId, repoPath }` → `worktree://changed
//!   { anchorId, repoPath, worktrees }`, the app's name for that push.
//!
//! What is pinned (T6.1 plus the plan's rehydration rule, §3):
//! - a touch under a watched root is an `fs://changed` within 1 s;
//! - a 200-file burst is a few events, not hundreds of frames;
//! - watches live in the daemon, so they survive a proxy kill -9 and a
//!   `--reconnect`, and a change made while no client was attached is
//!   replayed after the flush;
//! - a restarted daemon has no watches; the client's intent replay is just
//!   the same subscribe sent again, and it works;
//! - failures: a missing root is an error, and an unwatch stops the pushes.
//!
//! Several subscribers share one daemon: the laptop's GUI webview and its
//! browser tabs all reach a host through one connection, so each names
//! itself with an optional `clientId` on `fs_watch`, `fs_unwatch`,
//! `fs_watch_files`, `git_status_watch` and `git_status_unwatch` (absent, it
//! is one default subscriber). Registrations are per subscriber, as in the
//! app's web dispatch: one subscriber's open files or unwatch never touch
//! another's, and a shared root stops only when the last one lets go.

mod support;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::*;

/// Time for a fresh watcher to arm before the first change (FSEvents on
/// macOS starts delivering a little after the call returns).
const SETTLE: Duration = Duration::from_millis(300);

fn s(p: &Path) -> String {
    p.to_str().unwrap().to_string()
}

/// A home with a daemon and a connected client, and a fresh directory tree
/// to watch.
struct Fx {
    home: Home,
    client: Client,
    root: PathBuf,
}

impl Fx {
    fn new() -> Self {
        let home = Home::new();
        let client = Client::connect(&home, "ws");
        let root = std::fs::canonicalize(home.scratch("tree")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        Self { home, client, root }
    }

    /// A seeded git repo (the conformance suite's) in a fresh directory.
    fn repo(&self, name: &str) -> PathBuf {
        let repo = std::fs::canonicalize(self.home.scratch(name)).unwrap().join("repo");
        seed_repo(&repo);
        sh(&repo, "git config user.name t && git config user.email t@hut.test");
        repo
    }
}

fn dirs(e: &Pushed) -> Vec<String> {
    e.payload["dirs"].as_array().map(|a| a.iter().filter_map(|d| d.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// An `fs://changed` for `root` naming `dir`.
fn changed(root: &Path, dir: &Path) -> impl Fn(&Pushed) -> bool {
    let (root, dir) = (s(root), s(dir));
    move |e| e.name == "fs://changed" && e.payload["root"] == root.as_str() && dirs(e).contains(&dir)
}

fn any_changed(e: &Pushed) -> bool {
    e.name == "fs://changed"
}

// ---------------------------------------------------------------------------
// fs_watch
// ---------------------------------------------------------------------------

/// T6.1: a remote touch is an `fs://changed` within 1 s, whose payload is
/// exactly hut-core's `{ root, dirs }`.
#[test]
fn a_touch_is_an_fs_changed_event_within_a_second() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    assert_eq!(fx.client.ok("fs_watch", json!({ "path": s(&root) })), Value::Null);
    std::thread::sleep(SETTLE);

    let touched = Instant::now();
    std::fs::write(root.join("src/a.txt"), "x").unwrap();
    let e = fx
        .client
        .wait_event(Duration::from_secs(1), changed(&root, &root.join("src")))
        .unwrap_or_else(|| panic!("no fs://changed for src/ within 1 s; got {:?}", fx.client.events));
    assert!(e.at.duration_since(touched) < Duration::from_secs(1));
    assert_eq!(e.payload.as_object().unwrap().len(), 2, "payload is exactly {{ root, dirs }}: {}", e.payload);
    let d = dirs(&e);
    let mut sorted = d.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(d, sorted, "dirs sorted and deduplicated");
    assert!(fx.client.gaps.is_empty(), "holes in the server's ids: {:?}", fx.client.gaps);
}

/// A 200-file burst over four directories is a handful of events whose
/// dirs, together, name all four: one frame per file-system event would
/// swamp a remote link.
#[test]
fn a_burst_is_coalesced() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    let subs = ["a", "b", "c", "d"];
    for d in subs {
        std::fs::create_dir_all(root.join(d)).unwrap();
    }
    fx.client.ok("fs_watch", json!({ "path": s(&root) }));
    std::thread::sleep(SETTLE);
    for i in 0..200 {
        std::fs::write(root.join(format!("{}/f{i}.txt", subs[i % 4])), "x").unwrap();
    }
    std::thread::sleep(Duration::from_millis(1500));
    fx.client.settle(Duration::from_millis(500));
    let got = fx.client.take_events(any_changed);
    let seen: Vec<String> = got.iter().flat_map(dirs).collect();
    for d in subs {
        assert!(seen.contains(&s(&root.join(d))), "{d}/ missing from the union: {seen:?}");
    }
    assert!(!got.is_empty() && got.len() <= 5, "a 200-file burst produced {} fs://changed events", got.len());
}

/// `fs_unwatch` stops the pushes.
#[test]
fn unwatch_stops_the_events() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    fx.client.ok("fs_watch", json!({ "path": s(&root) }));
    std::thread::sleep(SETTLE);
    std::fs::write(root.join("src/a.txt"), "x").unwrap();
    assert!(fx.client.wait_event(Duration::from_secs(1), any_changed).is_some(), "the watch never fired");

    assert_eq!(fx.client.ok("fs_unwatch", json!({})), Value::Null);
    fx.client.settle(Duration::from_millis(700));
    fx.client.forget();
    std::fs::write(root.join("src/b.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_millis(1500), any_changed).is_none(),
        "fs://changed after fs_unwatch: {:?}",
        fx.client.events
    );
}

/// A second `fs_watch` replaces the first root, as in the app (one tree per
/// client).
#[test]
fn a_second_watch_replaces_the_first_root() {
    let mut fx = Fx::new();
    let first = fx.root.clone();
    let second = std::fs::canonicalize(fx.home.scratch("tree2")).unwrap();
    fx.client.ok("fs_watch", json!({ "path": s(&first) }));
    fx.client.ok("fs_watch", json!({ "path": s(&second) }));
    std::thread::sleep(SETTLE);
    std::fs::write(first.join("src/a.txt"), "x").unwrap();
    std::fs::write(second.join("b.txt"), "x").unwrap();
    assert!(fx.client.wait_event(Duration::from_secs(1), changed(&second, &second)).is_some(), "the new root never fired");
    fx.client.settle(Duration::from_millis(500));
    let stale = fx.client.take_events(|e| e.name == "fs://changed" && e.payload["root"] == s(&first).as_str());
    assert!(stale.is_empty(), "the replaced root still reports: {stale:?}");
}

/// Failure path: a root that doesn't exist is an error at stage `Command`,
/// and the session carries on.
#[test]
fn watching_a_missing_root_is_an_error() {
    let mut fx = Fx::new();
    let missing = fx.root.join("no/such/dir");
    let e = fx.client.err("fs_watch", json!({ "path": s(&missing) }));
    let r = e.remote().expect("a RemoteError");
    assert_eq!(r.stage, hut_proto::Stage::Command);
    assert_ne!(r.kind, hut_proto::Kind::Unsupported, "{e:?}");
    // Still usable.
    fx.client.ok("fs_watch", json!({ "path": s(&fx.root) }));
}

/// `fs_watch_files` reports an open file by the path it was registered
/// under.
#[test]
fn an_open_file_change_is_an_fs_file_changed_event() {
    let mut fx = Fx::new();
    let file = fx.root.join("src/open.rs");
    std::fs::write(&file, "a").unwrap();
    assert_eq!(fx.client.ok("fs_watch_files", json!({ "paths": [s(&file)] })), Value::Null);
    std::thread::sleep(SETTLE);
    std::fs::write(&file, "b").unwrap();
    let want = s(&file);
    let e = fx
        .client
        .wait_event(Duration::from_secs(1), |e| {
            e.name == "fs://file-changed" && e.payload["paths"].as_array().is_some_and(|p| p.iter().any(|x| x == want.as_str()))
        })
        .unwrap_or_else(|| panic!("no fs://file-changed within 1 s: {:?}", fx.client.events));
    assert_eq!(e.payload, json!({ "paths": [want] }));
}

// ---------------------------------------------------------------------------
// Reconnect and restart
// ---------------------------------------------------------------------------

/// T6.1 "watches survive a reconnect": the watch lives in the daemon. A
/// change made while the proxy is dead is replayed after the flush, and
/// later changes arrive without subscribing again.
#[test]
fn a_watch_survives_a_proxy_kill_and_reconnect() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    fx.client.ok("fs_watch", json!({ "path": s(&root) }));
    std::thread::sleep(SETTLE);
    let daemon = fx.home.daemon_pid("ws");

    fx.client.kill_proxy();
    // A write into a directory the watch already covers: a file inside a
    // directory created while away is only seen on macOS — Linux's inotify
    // reports the new directory against its parent, and its contents only
    // once a watch on it exists.
    std::fs::write(root.join("src/while-away.txt"), "x").unwrap();
    std::thread::sleep(Duration::from_millis(1000));

    let ack = fx.client.reconnect(&fx.home, "ws");
    assert_eq!(ack.lost_events, 0, "nothing overflowed");
    assert_eq!(fx.home.daemon_pid("ws"), daemon, "same daemon");
    assert!(
        fx.client.wait_event(Duration::from_secs(1), changed(&root, &root.join("src"))).is_some(),
        "the change made while detached was not replayed: {:?}",
        fx.client.events
    );

    fx.client.forget();
    std::fs::write(root.join("src/after.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_secs(1), changed(&root, &root.join("src"))).is_some(),
        "the watch did not survive the reconnect: {:?}",
        fx.client.events
    );
    assert!(fx.client.gaps.is_empty(), "holes in the server's ids: {:?}", fx.client.gaps);
}

/// A daemon that died takes its watches with it; the client's rehydration
/// (plan §3) is nothing but the same `fs_watch` sent to the new daemon.
#[test]
fn after_a_daemon_restart_the_resent_subscribe_watches_again() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    fx.client.ok("fs_watch", json!({ "path": s(&root) }));
    let daemon = fx.home.daemon_pid("ws");
    fx.client.kill_proxy();
    signal(daemon, libc::SIGKILL);
    assert!(wait_dead(daemon, WAIT));

    // A fresh connect starts a fresh daemon with a fresh session.
    fx.client = Client::connect(&fx.home, "ws");
    assert_ne!(fx.home.daemon_pid("ws"), daemon);
    std::thread::sleep(SETTLE);
    std::fs::write(root.join("src/unwatched.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_millis(800), any_changed).is_none(),
        "a fresh daemon has no watches until asked"
    );

    fx.client.ok("fs_watch", json!({ "path": s(&root) }));
    std::thread::sleep(SETTLE);
    std::fs::write(root.join("src/rewatched.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_secs(1), changed(&root, &root.join("src"))).is_some(),
        "the re-sent subscribe did not watch: {:?}",
        fx.client.events
    );
}

// ---------------------------------------------------------------------------
// The git status service
// ---------------------------------------------------------------------------

fn git_status_for(root: &Path) -> impl Fn(&Pushed) -> bool {
    let root = s(root);
    move |e| e.name == "git://status" && e.payload["root"] == root.as_str()
}

/// `git_status_watch` pushes a snapshot at once, in the app's shape:
/// `{ root, snapshot: { branch, dirty, entries, stats, … } }`.
#[test]
fn git_status_watch_pushes_a_snapshot_at_once() {
    let mut fx = Fx::new();
    let repo = fx.repo("g1");
    assert_eq!(fx.client.ok("git_status_watch", json!({ "root": s(&repo) })), Value::Null);
    let e = fx
        .client
        .wait_event(WAIT, git_status_for(&repo))
        .unwrap_or_else(|| panic!("no git://status after git_status_watch: {:?}", fx.client.events));
    let snap = &e.payload["snapshot"];
    assert_eq!(snap["branch"], "main", "{snap}");
    for key in ["branch", "detached", "upstream", "ahead", "behind", "dirty", "op", "error", "entries", "stats", "vcs", "access", "jjOp"] {
        assert!(snap.get(key).is_some(), "snapshot without `{key}`: {snap}");
    }
    assert_eq!((&snap["vcs"], &snap["access"]), (&json!("git"), &json!("read-only")), "{snap}");
}

/// An app from before the Changes panel still sends its `vcs` setting:
/// ignored, and a `.jj` repo never turns back into a git one.
#[test]
fn an_older_apps_vcs_setting_is_ignored() {
    let mut fx = Fx::new();
    let repo = fx.repo("gjj");
    std::fs::create_dir_all(repo.join(".jj")).unwrap();
    fx.client.ok("git_status_watch", json!({ "root": s(&repo), "vcs": "git" }));
    let e = fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the first snapshot");
    let access = e.payload["snapshot"]["access"].as_str().unwrap_or("").to_string();
    assert!(access == "jj" || access == "needs-jj", "{}", e.payload);
}

/// A change followed by `git_status_poke` (the terminal's command-finished
/// hook) pushes a new snapshot promptly, well inside the 5 s poll.
#[test]
fn a_poke_after_a_change_pushes_the_new_snapshot() {
    let mut fx = Fx::new();
    let repo = fx.repo("g2");
    fx.client.ok("git_status_watch", json!({ "root": s(&repo) }));
    let first = fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the first snapshot");
    let was_dirty = first.payload["snapshot"]["dirty"].as_bool().unwrap();

    std::fs::write(repo.join("poked-new-file.txt"), "x").unwrap();
    let poked = Instant::now();
    assert_eq!(fx.client.ok("git_status_poke", json!({ "root": s(&repo) })), Value::Null);
    let e = fx
        .client
        .wait_event(Duration::from_secs(2), |e| {
            git_status_for(&repo)(e) && e.payload["snapshot"].to_string().contains("poked-new-file.txt")
        })
        .unwrap_or_else(|| panic!("no new git://status within 2 s of the poke: {:?}", fx.client.events));
    assert!(e.at.duration_since(poked) < Duration::from_secs(2));
    assert!(e.payload["snapshot"]["dirty"].as_bool().unwrap() || was_dirty);
}

/// Unchanged state is not pushed again: a poke with nothing new is silent.
#[test]
fn a_poke_with_nothing_changed_pushes_nothing() {
    let mut fx = Fx::new();
    let repo = fx.repo("g3");
    fx.client.ok("git_status_watch", json!({ "root": s(&repo) }));
    fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the first snapshot");
    fx.client.ok("git_status_poke", json!({ "root": s(&repo) }));
    assert!(
        fx.client.wait_event(Duration::from_millis(1200), git_status_for(&repo)).is_none(),
        "an unchanged snapshot was pushed again"
    );
}

/// `git_status_unwatch` stops the pushes.
#[test]
fn git_status_unwatch_stops_the_pushes() {
    let mut fx = Fx::new();
    let repo = fx.repo("g4");
    fx.client.ok("git_status_watch", json!({ "root": s(&repo) }));
    fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the first snapshot");
    assert_eq!(fx.client.ok("git_status_unwatch", json!({ "root": s(&repo) })), Value::Null);
    std::fs::write(repo.join("after-unwatch.txt"), "x").unwrap();
    fx.client.ok("git_status_poke", json!({ "root": s(&repo) }));
    assert!(
        fx.client.wait_event(Duration::from_millis(1500), git_status_for(&repo)).is_none(),
        "git://status after git_status_unwatch: {:?}",
        fx.client.events
    );
}

/// Failure path: watching a directory that isn't a repo still answers
/// (the snapshot carries git's error), rather than failing the command or
/// pushing nothing.
#[test]
fn git_status_watch_of_a_non_repo_pushes_the_error() {
    let mut fx = Fx::new();
    let plain = fx.root.clone();
    fx.client.ok("git_status_watch", json!({ "root": s(&plain) }));
    let e = fx.client.wait_event(WAIT, git_status_for(&plain)).expect("a git://status for a non-repo");
    assert!(e.payload["snapshot"]["error"].is_string(), "{}", e.payload);
}

/// `watch_worktrees` pushes the app's `worktree://changed` with the repo's
/// Claude worktrees, and again when one is added.
#[test]
fn watch_worktrees_pushes_worktree_changes() {
    let mut fx = Fx::new();
    let repo = fx.repo("w1");
    assert_eq!(fx.client.ok("watch_worktrees", json!({ "anchorId": "a1", "repoPath": s(&repo) })), Value::Null);
    std::thread::sleep(SETTLE);
    sh(&repo, "mkdir -p .claude/worktrees && git worktree add -q .claude/worktrees/wt-one -b wt-one");
    let e = fx
        .client
        .wait_event(Duration::from_secs(3), |e| e.name == "worktree://changed" && e.payload.to_string().contains("wt-one"))
        .unwrap_or_else(|| panic!("no worktree://changed naming wt-one: {:?}", fx.client.events));
    assert_eq!(e.payload["anchorId"], "a1");
    assert_eq!(e.payload["repoPath"], s(&repo).as_str());
    assert!(e.payload["worktrees"].is_array(), "{}", e.payload);
}

// ---------------------------------------------------------------------------
// Several subscribers on one connection
// ---------------------------------------------------------------------------

/// Two subscribers on one tree root: one unwatching leaves the other's
/// `fs://changed` flowing.
#[test]
fn one_subscribers_unwatch_leaves_anothers_tree_watch() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    fx.client.ok("fs_watch", json!({ "path": s(&root), "clientId": "tab-a" }));
    fx.client.ok("fs_watch", json!({ "path": s(&root), "clientId": "tab-b" }));
    assert_eq!(fx.client.ok("fs_unwatch", json!({ "clientId": "tab-b" })), Value::Null);
    std::thread::sleep(SETTLE);
    std::fs::write(root.join("src/still.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_secs(1), changed(&root, &root.join("src"))).is_some(),
        "tab-b's unwatch stopped tab-a's tree watch: {:?}",
        fx.client.events
    );

    // The last subscriber letting go stops it.
    fx.client.ok("fs_unwatch", json!({ "clientId": "tab-a" }));
    fx.client.settle(Duration::from_millis(700));
    fx.client.forget();
    std::fs::write(root.join("src/after.txt"), "x").unwrap();
    assert!(
        fx.client.wait_event(Duration::from_millis(1500), any_changed).is_none(),
        "fs://changed after every subscriber unwatched: {:?}",
        fx.client.events
    );
}

/// Each subscriber's open files are its own: a second subscriber's
/// `fs_watch_files` doesn't replace the first one's set.
#[test]
fn each_subscriber_has_its_own_open_files() {
    let mut fx = Fx::new();
    let (fa, fb) = (fx.root.join("src/a.rs"), fx.root.join("src/b.rs"));
    std::fs::write(&fa, "a").unwrap();
    std::fs::write(&fb, "b").unwrap();
    fx.client.ok("fs_watch_files", json!({ "paths": [s(&fa)], "clientId": "tab-a" }));
    fx.client.ok("fs_watch_files", json!({ "paths": [s(&fb)], "clientId": "tab-b" }));
    std::thread::sleep(SETTLE);
    std::fs::write(&fa, "a2").unwrap();
    let want = s(&fa);
    assert!(
        fx.client
            .wait_event(Duration::from_secs(1), |e| {
                e.name == "fs://file-changed"
                    && e.payload["paths"].as_array().is_some_and(|p| p.iter().any(|x| x == want.as_str()))
            })
            .is_some(),
        "tab-b's open files replaced tab-a's: {:?}",
        fx.client.events
    );
}

/// Two subscribers on one repo: one `git_status_unwatch` leaves the other's
/// `git://status` flowing, and the last one stops it.
#[test]
fn one_subscribers_git_status_unwatch_leaves_anothers() {
    let mut fx = Fx::new();
    let repo = fx.repo("g5");
    fx.client.ok("git_status_watch", json!({ "root": s(&repo), "clientId": "tab-a" }));
    fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the first snapshot");
    fx.client.ok("git_status_watch", json!({ "root": s(&repo), "clientId": "tab-b" }));
    fx.client.wait_event(WAIT, git_status_for(&repo)).expect("the second subscriber's first snapshot");
    assert_eq!(fx.client.ok("git_status_unwatch", json!({ "root": s(&repo), "clientId": "tab-b" })), Value::Null);

    std::fs::write(repo.join("for-tab-a.txt"), "x").unwrap();
    fx.client.ok("git_status_poke", json!({ "root": s(&repo) }));
    assert!(
        fx.client
            .wait_event(Duration::from_secs(2), |e| {
                git_status_for(&repo)(e) && e.payload["snapshot"].to_string().contains("for-tab-a.txt")
            })
            .is_some(),
        "tab-b's unwatch stopped tab-a's git://status: {:?}",
        fx.client.events
    );

    fx.client.ok("git_status_unwatch", json!({ "root": s(&repo), "clientId": "tab-a" }));
    fx.client.forget();
    std::fs::write(repo.join("after-both.txt"), "x").unwrap();
    fx.client.ok("git_status_poke", json!({ "root": s(&repo) }));
    assert!(
        fx.client.wait_event(Duration::from_millis(1500), git_status_for(&repo)).is_none(),
        "git://status after every subscriber unwatched: {:?}",
        fx.client.events
    );
}
