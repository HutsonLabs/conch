// watch: file-system change events for the tree and the open editor files
// (plan, "Capabilities": `watch`), moved out of main.rs's TreeWatch so the
// local app and hut-server run one watcher.
//
// Two feeds, as in the app:
//
// - `fs://changed` { root, dirs }: a client's tree root, watched
//   recursively. `dirs` are the parent directories of the changed paths,
//   sorted and deduplicated, so the sidebar re-lists only those. Anything
//   under an `fs::EXCLUDED` name (.git, node_modules, .DS_Store) is dropped
//   before it reaches a payload, exactly as the listings drop it. Gitignored
//   paths are still reported: the tree shows them, dimmed.
// - `fs://file-changed` { paths }: a client's open editor files, reported
//   by the path each was registered under (not its canonical form), with
//   their parent directories watched so an atomic replace (write a temp
//   file, rename it over) is seen.
//
// What is new here is coalescing: a burst of changes (a checkout, a build)
// becomes one payload per root per short window instead of one per
// file-system event, because over a remote link every payload is a frame.
//
// Registrations are per client and independent: one client's watch, unwatch
// or departure never touches another's.

use std::sync::Arc;

use crate::{CoreError, EventSink};

/// Every client's tree and file watchers, emitting to one sink.
pub struct Watches {
    _sink: Arc<dyn EventSink>,
}

impl Watches {
    /// No watchers yet; everything registered later emits to `sink`.
    pub fn new(sink: Arc<dyn EventSink>) -> Watches {
        let _ = sink;
        todo!("watch: Watches::new")
    }

    /// Watch `root` recursively for `client`, replacing that client's
    /// previous tree root. A root that doesn't exist is `NotFound`.
    pub fn watch_tree(&self, client: &str, root: &str) -> Result<(), CoreError> {
        let _ = (client, root);
        todo!("watch: watch_tree")
    }

    /// Stop `client`'s tree watcher. Other clients' are untouched.
    pub fn unwatch_tree(&self, client: &str) {
        let _ = client;
        todo!("watch: unwatch_tree")
    }

    /// Watch `client`'s open editor files, replacing its previous set. An
    /// empty set drops the file watcher. Never touches the tree watcher.
    pub fn watch_files(&self, client: &str, paths: Vec<String>) -> Result<(), CoreError> {
        let _ = (client, paths);
        todo!("watch: watch_files")
    }

    /// `client` is gone: drop its tree and file watchers.
    pub fn release_client(&self, client: &str) {
        let _ = client;
        todo!("watch: release_client")
    }
}
