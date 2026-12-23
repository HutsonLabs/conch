//! A panic under a shared lock fails one request, not every later one (#13).
//!
//! conch-server catches a handler's panic, but the services behind the
//! handlers live as long as the daemon. With `.lock().unwrap()` a panic
//! while one of their mutexes was held poisoned it, and every later request
//! that touched it panicked in turn until the daemon was replaced. The git
//! status registry is one such lock, and it calls out while held: a second
//! subscriber's `watch` re-sends the latest snapshot to the sink under it.

mod support;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_core::git_watch::Statuses;
use hut_core::EventSink;
use serde_json::Value;
use support::{eventually, sh, TempDir};

/// Records `git://status` roots, and panics on one while armed.
#[derive(Default)]
struct Sink {
    seen: Mutex<Vec<String>>,
    panic_next: AtomicBool,
}

impl EventSink for Sink {
    fn emit(&self, event: &str, payload: Value) {
        if event != "git://status" {
            return;
        }
        if self.panic_next.swap(false, Ordering::SeqCst) {
            panic!("a sink that panics mid-emit");
        }
        let root = payload["root"].as_str().unwrap_or_default().to_string();
        self.seen.lock().unwrap_or_else(|p| p.into_inner()).push(root);
    }
}

impl Sink {
    fn count(&self) -> usize {
        self.seen.lock().unwrap_or_else(|p| p.into_inner()).len()
    }
}

#[test]
fn a_panic_under_the_git_status_registry_lock_leaves_it_usable() {
    let tmp = TempDir::new("poison");
    sh(tmp.path(), "git init -q . && echo a > a && git add a && git commit -qm init");
    let root = tmp.path().to_string_lossy().into_owned();
    let sink = Arc::new(Sink::default());
    let statuses = Statuses::new(sink.clone());

    statuses.watch("one", &root);
    assert!(eventually(Duration::from_secs(10), || sink.count() >= 1), "the first snapshot");

    // A second subscriber is sent the snapshot under the registry lock; the
    // sink panics there, as a buggy handler would, and the lock is poisoned.
    sink.panic_next.store(true, Ordering::SeqCst);
    let panicked = catch_unwind(AssertUnwindSafe(|| statuses.watch("two", &root)));
    assert!(panicked.is_err(), "the sink panicked under the lock");

    // The next requests go through: no PoisonError panic on every call.
    let before = sink.count();
    let next = catch_unwind(AssertUnwindSafe(|| {
        statuses.watch("three", &root);
        statuses.poke(&root);
        statuses.unwatch("two", &root);
    }));
    assert!(next.is_ok(), "a later request must not panic on the poisoned lock");
    assert!(sink.count() > before, "and the third subscriber got its snapshot");
    statuses.unwatch("one", &root);
    statuses.unwatch("three", &root);
}
