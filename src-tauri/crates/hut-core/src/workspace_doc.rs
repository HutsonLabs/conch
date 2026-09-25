// The workspace document a term.hut app on this host publishes for its
// hut-server (docs/plans/remote-server.md, Phase 8).
//
// A paired client mirrors the device's workspaces: it asks the device for its
// workspace document (`anchors_load`) and follows its `anchors://changed`.
// The document belongs to the device's app, which keeps it in memory with a
// revision and a store epoch, so hut-server can't rebuild it from the
// app's own file. Instead the app writes a copy of exactly what it answers
// itself here every time it changes, and hut-server serves that copy: the
// client gets the answer the device would have given.
//
// An SSH host runs no app, so it has no copy, and asking one is an error
// rather than an empty document: an empty one would read as "this host has
// no workspaces" to a mirror.

use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

use crate::CoreError;

/// Where the copy lives, under `$HOME`.
pub const PUBLISHED: &str = ".term-hut/server/anchors.json";

/// The copy's path for `home`.
pub fn path(home: &Path) -> PathBuf {
    home.join(PUBLISHED)
}

/// Replace the copy with `doc`, atomically (a temp file renamed into place,
/// so a reader never sees half of one) and owner-only, like the document it
/// copies. Each call writes a temp file of its own, so calls that overlap
/// never write into each other's; the last rename wins.
pub fn publish(home: &Path, doc: &Value) -> Result<(), CoreError> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    use std::io::Write as _;
    let dest = path(home);
    if let Some(dir) = dest.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = dest.with_extension(format!("json.{}.{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let bytes = serde_json::to_vec(doc).map_err(|e| CoreError::Io(e.to_string()))?;
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(&bytes))
        .and_then(|()| std::fs::rename(&tmp, &dest));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(written?)
}

/// The copy the app on this host last published.
pub fn published(home: &Path) -> Result<Value, CoreError> {
    let text = match std::fs::read_to_string(path(home)) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(CoreError::NotFound("no term.hut app on this host has published its workspaces".into()))
        }
        Err(e) => return Err(e.into()),
    };
    serde_json::from_str(&text).map_err(|e| CoreError::Io(format!("the published workspace document is unreadable: {e}")))
}
