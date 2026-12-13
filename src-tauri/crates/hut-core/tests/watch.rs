//! hut-core watch (plan Phase 6, T6.1): the tree and open-file watchers,
//! on real temp dirs with the real notify backend.
//!
//! The expectations are the app's (main.rs TreeWatch and its
//! tree_watch_registry_tests), plus what the server path adds:
//!
//! - a change is reported within 1 s (T6.1);
//! - a burst is coalesced into a handful of payloads, not one per file;
//! - excluded names (.git, .jj, node_modules, .DS_Store) never reach a payload,
//!   while gitignored paths still do: the tree lists them, dimmed, so the
//!   app's watcher reports them too;
//! - registrations are per client and independent.
//!
//! Each test waits a moment after registering before it writes: the
//! FSEvents stream starts asynchronously, and a write before it is live is
//! simply not seen (the app's own tests do the same).

mod support;

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use hut_core::watch::Watches;
use hut_core::CoreError;
use serde_json::Value;

use support::{Recorder, TempDir};

const SETTLE: Duration = Duration::from_millis(300);
const WAIT: Duration = Duration::from_secs(5);

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn watches() -> (Watches, Arc<Recorder>) {
    let rec = Recorder::new();
    (Watches::new(rec.sink()), rec)
}

/// The `dirs` of one fs://changed payload.
fn dirs(p: &Value) -> Vec<String> {
    p["dirs"].as_array().unwrap().iter().map(|d| d.as_str().unwrap().to_string()).collect()
}

/// Every fs://changed payload for `root` so far.
fn changed_for(rec: &Recorder, root: &str) -> Vec<Value> {
    rec.named("fs://changed").into_iter().filter(|p| p["root"] == root).collect()
}

/// Wait for an fs://changed payload for `root` whose dirs include `dir`.
fn saw_dir(rec: &Recorder, root: &str, dir: &str, timeout: Duration) -> bool {
    rec.wait_for("fs://changed", timeout, |p| p["root"] == root && dirs(p).iter().any(|d| d == dir))
        .is_some()
}

/// Wait for an fs://file-changed payload naming `path`.
fn saw_file(rec: &Recorder, path: &str, timeout: Duration) -> bool {
    rec.wait_for("fs://file-changed", timeout, |p| {
        p["paths"].as_array().is_some_and(|a| a.iter().any(|v| v == path))
    })
    .is_some()
}

// --- the tree -----------------------------------------------------------------

/// A write under the root is reported within 1 s as { root, dirs }, with
/// the changed file's parent in `dirs`, sorted, deduplicated and all under
/// the root.
#[test]
fn a_change_is_reported_within_a_second() {
    let t = TempDir::new("watch-touch");
    std::fs::create_dir_all(t.join("src")).unwrap();
    let (w, rec) = watches();
    w.watch_tree("c1", &s(t.path())).unwrap();
    std::thread::sleep(SETTLE);

    let wrote = Instant::now();
    std::fs::write(t.join("src/a.txt"), "x").unwrap();
    assert!(
        saw_dir(&rec, &s(t.path()), &s(&t.join("src")), Duration::from_secs(1)),
        "no fs://changed for src/ within 1 s: {:?}",
        rec.all()
    );
    assert!(wrote.elapsed() < Duration::from_secs(1));

    for p in changed_for(&rec, &s(t.path())) {
        let d = dirs(&p);
        let mut sorted = d.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(d, sorted, "dirs must be sorted and deduplicated: {p}");
        assert!(d.iter().all(|x| x.starts_with(&s(t.path()))), "a dir outside the root: {p}");
        assert_eq!(p.as_object().unwrap().len(), 2, "payload is exactly {{ root, dirs }}: {p}");
    }
}

/// Two hundred files written across four directories in one burst arrive
/// as a few payloads whose dirs, together, name all four. One payload per
/// file-system event would be hundreds of frames over a remote link.
#[test]
fn a_burst_is_coalesced() {
    let t = TempDir::new("watch-burst");
    let subs = ["a", "b", "c", "d"];
    for d in subs {
        std::fs::create_dir_all(t.join(d)).unwrap();
    }
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    std::thread::sleep(SETTLE);

    for i in 0..200 {
        std::fs::write(t.join(&format!("{}/f{i}.txt", subs[i % 4])), "x").unwrap();
    }
    for d in subs {
        assert!(saw_dir(&rec, &root, &s(&t.join(d)), WAIT), "no event for {d}/: {:?}", rec.all());
    }
    // Let any trailing window flush before counting.
    std::thread::sleep(Duration::from_secs(1));

    let payloads = changed_for(&rec, &root);
    let seen: BTreeSet<String> = payloads.iter().flat_map(dirs).collect();
    for d in subs {
        assert!(seen.contains(&s(&t.join(d))), "{d}/ missing from the union: {seen:?}");
    }
    assert!(
        payloads.len() <= 5,
        "a 200-file burst produced {} fs://changed payloads; it must be coalesced",
        payloads.len()
    );
}

/// Changes under .git, .jj, node_modules or to a .DS_Store never reach a
/// payload: the same exclusion the listings apply.
#[test]
fn excluded_names_never_reach_a_payload() {
    let t = TempDir::new("watch-excluded");
    for d in [".git", ".jj/repo/op_heads/heads", "node_modules/pkg", "src", "other"] {
        std::fs::create_dir_all(t.join(d)).unwrap();
    }
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(t.join(".git/index"), "x").unwrap();
    std::fs::write(t.join(".jj/repo/op_heads/heads/x"), "x").unwrap();
    std::fs::write(t.join("node_modules/pkg/index.js"), "x").unwrap();
    std::fs::write(t.join("node_modules/top.js"), "x").unwrap();
    std::fs::write(t.join("src/.DS_Store"), "x").unwrap();
    // A sentinel after the excluded writes: once it arrives, anything the
    // excluded writes were going to produce has arrived too.
    std::thread::sleep(Duration::from_millis(200));
    std::fs::write(t.join("other/sentinel.txt"), "x").unwrap();
    assert!(saw_dir(&rec, &root, &s(&t.join("other")), WAIT), "sentinel not seen: {:?}", rec.all());
    std::thread::sleep(Duration::from_millis(500));

    for p in changed_for(&rec, &root) {
        for d in dirs(&p) {
            let rel = d.strip_prefix(&root).unwrap_or(&d);
            assert!(
                !rel.split('/').any(|c| c == ".git" || c == ".jj" || c == "node_modules"),
                "an excluded dir reached a payload: {p}"
            );
        }
        // src/ would only appear as the parent of src/.DS_Store.
        assert!(!dirs(&p).contains(&s(&t.join("src"))), "a .DS_Store change reached a payload: {p}");
    }
}

/// A gitignored file is still reported: the tree shows ignored entries.
#[test]
fn gitignored_paths_are_still_reported() {
    let t = TempDir::new("watch-ignored");
    std::fs::create_dir_all(t.join("logs")).unwrap();
    std::fs::write(t.join(".gitignore"), "*.log\nlogs/\n").unwrap();
    support::sh(t.path(), "git init -q .");
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(t.join("logs/build.log"), "x").unwrap();
    assert!(
        saw_dir(&rec, &root, &s(&t.join("logs")), WAIT),
        "a gitignored path must still be reported: {:?}",
        rec.all()
    );
}

/// After unwatch, the root's changes stop.
#[test]
fn unwatch_stops_the_events() {
    let t = TempDir::new("watch-unwatch");
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    std::thread::sleep(SETTLE);
    w.unwatch_tree("c1");
    std::thread::sleep(SETTLE);
    rec.clear();

    std::fs::write(t.join("after.txt"), "x").unwrap();
    std::thread::sleep(Duration::from_millis(1500));
    assert!(changed_for(&rec, &root).is_empty(), "events after unwatch: {:?}", rec.all());
}

/// A client re-rooting (watching a second root) drops its first root.
#[test]
fn a_second_watch_replaces_the_clients_first_root() {
    let a = TempDir::new("watch-reroot-a");
    let b = TempDir::new("watch-reroot-b");
    let (w, rec) = watches();
    w.watch_tree("c1", &s(a.path())).unwrap();
    w.watch_tree("c1", &s(b.path())).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(a.join("old.txt"), "x").unwrap();
    std::fs::write(b.join("new.txt"), "x").unwrap();
    assert!(saw_dir(&rec, &s(b.path()), &s(b.path()), WAIT), "the new root is not watched");
    std::thread::sleep(Duration::from_millis(500));
    assert!(
        changed_for(&rec, &s(a.path())).is_empty(),
        "the replaced root still reports: {:?}",
        rec.all()
    );
}

/// One client's unwatch and another's departure leave a third client's
/// watch receiving (the app's per-client registry).
#[test]
fn clients_are_independent() {
    let a = TempDir::new("watch-clients-a");
    let b = TempDir::new("watch-clients-b");
    let c = TempDir::new("watch-clients-c");
    let (w, rec) = watches();
    w.watch_tree("stay", &s(a.path())).unwrap();
    w.watch_tree("unwatched", &s(b.path())).unwrap();
    w.watch_tree("gone", &s(c.path())).unwrap();
    w.unwatch_tree("unwatched");
    w.release_client("gone");
    std::thread::sleep(SETTLE);

    std::fs::write(a.join("a.txt"), "x").unwrap();
    std::fs::write(b.join("b.txt"), "x").unwrap();
    std::fs::write(c.join("c.txt"), "x").unwrap();
    assert!(saw_dir(&rec, &s(a.path()), &s(a.path()), WAIT), "the remaining client lost its watch");
    std::thread::sleep(Duration::from_millis(500));
    assert!(changed_for(&rec, &s(b.path())).is_empty(), "an unwatched root reports");
    assert!(changed_for(&rec, &s(c.path())).is_empty(), "a released client's root reports");
}

/// Two clients on the same root both keep it: one leaving doesn't stop the
/// other's events.
#[test]
fn two_clients_on_one_root_keep_it_until_both_leave() {
    let t = TempDir::new("watch-shared");
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    w.watch_tree("c2", &root).unwrap();
    w.release_client("c1");
    std::thread::sleep(SETTLE);

    std::fs::write(t.join("x.txt"), "x").unwrap();
    assert!(saw_dir(&rec, &root, &root, WAIT), "c2's watch went with c1: {:?}", rec.all());
}

/// A root that doesn't exist is NotFound, not a silent no-op.
#[test]
fn watching_a_missing_root_is_not_found() {
    let t = TempDir::new("watch-missing");
    let (w, _rec) = watches();
    let e = w.watch_tree("c1", &s(&t.join("nope"))).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
}

// --- the local history ------------------------------------------------------

/// With a history, a file written under the root is recorded as an
/// external version; one under an excluded name, or a gitignored one, is
/// not, and a plain read records nothing.
#[test]
fn a_tree_watch_with_history_records_written_files() {
    let t = TempDir::new("watch-history");
    let root = t.join("w");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("node_modules")).unwrap();
    std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
    let h = hut_core::history::History::at(t.join("hist"), None);
    let rec = Recorder::new();
    let w = Watches::new(rec.sink()).with_history(Some(h.clone()));
    w.watch_tree("c1", &s(&root)).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    std::fs::write(root.join("x.log"), "noise\n").unwrap();
    std::fs::write(root.join("node_modules/m.js"), "x").unwrap();
    let a = s(&root.join("a.txt"));
    let end = Instant::now() + WAIT;
    while h.list(&a).is_empty() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    let listed = h.list(&a);
    assert_eq!(listed.len(), 1, "{listed:?}");
    assert_eq!(listed[0].origin, hut_core::history::Origin::External);
    assert_eq!(h.read(&listed[0].hash).unwrap(), "one\n");
    std::thread::sleep(Duration::from_millis(700));
    assert!(h.list(&s(&root.join("x.log"))).is_empty());
    assert!(h.list(&s(&root.join("node_modules/m.js"))).is_empty());
    // Reading it back (the capture's own read included) adds nothing.
    let _ = std::fs::read_to_string(root.join("a.txt")).unwrap();
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(h.list(&a).len(), 1);
}

// --- open files ---------------------------------------------------------------

/// A registered file's change is reported by the path it was registered
/// under; an unregistered sibling in the same directory is not.
#[test]
fn file_watch_reports_registered_files_only() {
    let t = TempDir::new("watch-files");
    let open = t.join("open.txt");
    let sibling = t.join("other.txt");
    std::fs::write(&open, "v1").unwrap();
    std::fs::write(&sibling, "v1").unwrap();
    let (w, rec) = watches();
    w.watch_files("c1", vec![s(&open)]).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(&sibling, "v2").unwrap();
    std::fs::write(&open, "v2").unwrap();
    assert!(saw_file(&rec, &s(&open), WAIT), "no fs://file-changed for the open file: {:?}", rec.all());
    std::thread::sleep(Duration::from_millis(500));
    for p in rec.named("fs://file-changed") {
        assert!(
            !p["paths"].as_array().unwrap().iter().any(|v| *v == s(&sibling)),
            "an unregistered sibling was reported: {p}"
        );
        assert_eq!(p.as_object().unwrap().len(), 1, "payload is exactly {{ paths }}: {p}");
    }
}

/// The path reported is the one registered, even when the backend reports
/// the canonical form (a file reached through a symlinked directory).
#[test]
fn file_watch_reports_the_registered_spelling() {
    let t = TempDir::new("watch-files-link");
    std::fs::create_dir_all(t.join("real")).unwrap();
    std::os::unix::fs::symlink(t.join("real"), t.join("link")).unwrap();
    std::fs::write(t.join("real/f.txt"), "v1").unwrap();
    let registered = s(&t.join("link/f.txt"));
    let (w, rec) = watches();
    w.watch_files("c1", vec![registered.clone()]).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(t.join("real/f.txt"), "v2").unwrap();
    assert!(saw_file(&rec, &registered, WAIT), "not reported as registered: {:?}", rec.all());
}

/// An atomic replace (write a temp file, rename it over) is seen: what git
/// and most editors do.
#[test]
fn file_watch_sees_an_atomic_replace() {
    let t = TempDir::new("watch-files-atomic");
    let open = t.join("open.txt");
    std::fs::write(&open, "v1").unwrap();
    let (w, rec) = watches();
    w.watch_files("c1", vec![s(&open)]).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(t.join(".open.txt.tmp"), "v2").unwrap();
    std::fs::rename(t.join(".open.txt.tmp"), &open).unwrap();
    assert!(saw_file(&rec, &s(&open), WAIT), "atomic replace not seen: {:?}", rec.all());
}

/// An empty set drops the file watcher; the same client's tree watcher is
/// separate and survives both a file-set change and the drop.
#[test]
fn file_sets_and_the_tree_are_separate() {
    let t = TempDir::new("watch-files-tree");
    std::fs::create_dir_all(t.join("src")).unwrap();
    let open = t.join("src/open.txt");
    std::fs::write(&open, "v1").unwrap();
    let (w, rec) = watches();
    let root = s(t.path());
    w.watch_tree("c1", &root).unwrap();
    w.watch_files("c1", vec![s(&open)]).unwrap();
    w.watch_files("c1", vec![]).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(&open, "v2").unwrap();
    assert!(
        saw_dir(&rec, &root, &s(&t.join("src")), WAIT),
        "the tree watcher went with the file set: {:?}",
        rec.all()
    );
    std::thread::sleep(Duration::from_millis(500));
    assert!(rec.named("fs://file-changed").is_empty(), "a dropped file set still reports");
}

/// A file whose directory is gone doesn't sink the registration of the
/// others.
#[test]
fn a_vanished_parent_doesnt_sink_the_other_files() {
    let t = TempDir::new("watch-files-gone");
    let open = t.join("open.txt");
    std::fs::write(&open, "v1").unwrap();
    let (w, rec) = watches();
    w.watch_files("c1", vec![s(&t.join("gone/x.txt")), s(&open)]).unwrap();
    std::thread::sleep(SETTLE);

    std::fs::write(&open, "v2").unwrap();
    assert!(saw_file(&rec, &s(&open), WAIT), "the live file lost its watch: {:?}", rec.all());
}
