// The pairings list: which peers this machine has agreed to trust, and the
// fingerprints it will pin for them.
//
// `~/.term.hut/peer/pairings.json`, 0600, shaped like every other persisted
// document in the app — `{"version":1,"pairings":[…]}` — so the file can grow
// fields without a migration.
//
// Two properties matter more than the schema. First, this file is the sole
// authority on who we trust: `tls.rs` builds its pin set from
// `fingerprints()`, so removing an entry here is what actually revokes access,
// with no separate revocation channel to keep in sync. Second, writes must
// never be observed half-done. The daemon writes it (a new pairing), `hut`
// subcommands write it, and `last_seen` is touched on every connection, so a
// plain truncate-and-write would eventually be interrupted and leave a
// truncated JSON file — which reads back as "no pairings", i.e. silently
// revoking every peer. Hence temp file plus `rename`, which is atomic within a
// directory on every filesystem we run on: a reader sees either the old file
// or the new one.
//
// The in-memory copy is the working set and disk is a mirror of it; every
// mutation saves before returning, so a caller that gets `Ok` knows the change
// survived. Concurrency within the process is a `Mutex`; concurrency between
// processes is last-writer-wins on the rename, which is acceptable because
// pairings change at human speed and `last_seen` is advisory.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const FILE_NAME: &str = "pairings.json";
const VERSION: u64 = 1;

/// One trusted peer.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Pairing {
    /// Stable local handle, quoted by the UI and by `conn: {"kind":"peer","id":…}`.
    pub id: String,
    /// What the user calls that machine; free-form, changeable, never trusted.
    pub display_name: String,
    /// The pinned SPKI fingerprint, normalised lowercase hex. This is the only
    /// security-bearing field.
    pub fingerprint: String,
    /// Unix seconds.
    pub paired_at: u64,
    pub last_seen: u64,
    /// The SSH anchor this pairing was bootstrapped over, kept so we can fall
    /// back to SSH when the peer's daemon is a version we cannot speak to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_anchor_id: Option<String>,
}

impl Pairing {
    /// A new pairing, stamped now. `id` is derived from the fingerprint rather
    /// than randomly so re-pairing the same machine reuses the same handle and
    /// the UI does not accumulate ghosts.
    pub fn new(display_name: &str, fingerprint: &str, ssh_anchor_id: Option<String>) -> Self {
        let fingerprint = super::identity::normalize_fingerprint(fingerprint);
        let now = now_secs();
        Self {
            id: format!("peer-{}", &fingerprint[..fingerprint.len().min(16)]),
            display_name: display_name.to_string(),
            fingerprint,
            paired_at: now,
            last_seen: now,
            ssh_anchor_id,
        }
    }
}

#[derive(Serialize, Deserialize, Default)]
struct Doc {
    #[serde(default)]
    version: u64,
    #[serde(default)]
    pairings: Vec<Pairing>,
}

/// The loaded store. Cheap to read, saves on every mutation.
#[derive(Debug)]
pub struct PairingStore {
    path: PathBuf,
    inner: Mutex<Vec<Pairing>>,
}

pub fn pairings_path() -> Result<PathBuf, String> {
    Ok(super::identity::peer_dir()?.join(FILE_NAME))
}

impl PairingStore {
    /// Load from the standard location, creating nothing. A missing file is an
    /// empty store, not an error — first run is the common case.
    pub fn load() -> Result<Self, String> {
        Self::load_from(pairings_path()?)
    }

    pub fn load_from(path: PathBuf) -> Result<Self, String> {
        let pairings = match std::fs::read_to_string(&path) {
            Ok(text) => {
                let doc: Doc = serde_json::from_str(&text)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                doc.pairings
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Ok(Self { path, inner: Mutex::new(pairings) })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Vec<Pairing>>, String> {
        self.inner.lock().map_err(|_| "pairing store lock poisoned".to_string())
    }

    pub fn list(&self) -> Result<Vec<Pairing>, String> {
        Ok(self.lock()?.clone())
    }

    /// Everything `tls.rs` should pin. Deliberately the whole list: a peer we
    /// trust is a peer we accept a connection from, in either direction.
    pub fn fingerprints(&self) -> Result<Vec<String>, String> {
        Ok(self.lock()?.iter().map(|p| p.fingerprint.clone()).collect())
    }

    pub fn find(&self, id: &str) -> Result<Option<Pairing>, String> {
        Ok(self.lock()?.iter().find(|p| p.id == id).cloned())
    }

    /// The lookup the TLS layer needs: turn "who just connected" into "which
    /// pairing is that". Normalises so a caller can pass a fingerprint in any
    /// of the forms it might have arrived in.
    pub fn find_by_fingerprint(&self, fingerprint: &str) -> Result<Option<Pairing>, String> {
        let want = super::identity::normalize_fingerprint(fingerprint);
        Ok(self.lock()?.iter().find(|p| p.fingerprint == want).cloned())
    }

    /// Insert, or replace an existing pairing for the same fingerprint. Keyed
    /// on fingerprint rather than id because the fingerprint is the identity —
    /// re-pairing a machine must not leave the old entry pinned alongside.
    pub fn add(&self, pairing: Pairing) -> Result<(), String> {
        {
            let mut list = self.lock()?;
            list.retain(|p| p.fingerprint != pairing.fingerprint && p.id != pairing.id);
            list.push(pairing);
        }
        self.save()
    }

    /// Revoke by id. `Ok(false)` means there was nothing to remove.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        let removed = {
            let mut list = self.lock()?;
            let before = list.len();
            list.retain(|p| p.id != id);
            list.len() != before
        };
        if removed {
            self.save()?;
        }
        Ok(removed)
    }

    /// Record that we just heard from a peer. Silently does nothing for an
    /// unknown fingerprint — this runs on every connection and must never be
    /// a way to create trust.
    pub fn touch(&self, fingerprint: &str) -> Result<(), String> {
        let want = super::identity::normalize_fingerprint(fingerprint);
        let hit = {
            let mut list = self.lock()?;
            match list.iter_mut().find(|p| p.fingerprint == want) {
                Some(p) => {
                    p.last_seen = now_secs();
                    true
                }
                None => false,
            }
        };
        if hit {
            self.save()?;
        }
        Ok(())
    }

    /// Serialise and replace the file atomically. The temp name carries the pid
    /// so two processes saving at once cannot corrupt each other's staging
    /// file; whichever renames last wins, and neither ever exposes a partial
    /// document.
    pub fn save(&self) -> Result<(), String> {
        let doc = Doc { version: VERSION, pairings: self.lock()?.clone() };
        let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        write_private_atomic(&self.path, text.as_bytes())
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Write `bytes` to `path` as an all-or-nothing replacement, owner-only. The
/// staging file is created 0600 so the contents are never briefly world
/// readable, and it is removed on any failure so a full disk does not leave
/// litter next to the real file.
fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let dir = path.parent().ok_or("pairings path has no parent")?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or(FILE_NAME),
        std::process::id()
    ));

    let write = || -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        f.write_all(bytes)?;
        // Durability before visibility: without the sync, a crash can leave the
        // renamed-into-place file with the right name and zero bytes.
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    };

    write().map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

// Read-only shorthands for callers that want one lookup and no store handle —
// the connection paths in `route.rs` and `web/mod.rs`, which run per inbound
// frame and would otherwise open the store just to drop it again. Both swallow
// a load failure into `None`: an unreadable pairings file means we trust
// nobody, which is the safe direction for an authorization check, and the
// error is already reported by the paths that write it.

/// Look up a pairing by pinned fingerprint. Accepts any fingerprint spelling —
/// `find_by_fingerprint` normalizes both sides before comparing.
pub fn by_fingerprint(fingerprint: &str) -> Option<Pairing> {
    PairingStore::load().ok()?.find_by_fingerprint(fingerprint).ok()?
}

/// Look up a pairing by its stable local id — the `id` in
/// `conn: {"kind":"peer","id":…}`.
pub fn get(id: &str) -> Option<Pairing> {
    PairingStore::load().ok()?.find(id).ok()?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_path(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("termhut-pairings-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        dir.join(FILE_NAME)
    }

    fn sample(name: &str, fp: &str) -> Pairing {
        Pairing::new(name, fp, Some("anchor-1".into()))
    }

    #[test]
    fn missing_file_loads_as_empty() {
        let path = tmp_path("missing");
        let store = PairingStore::load_from(path).expect("load");
        assert!(store.list().expect("list").is_empty());
    }

    #[test]
    fn round_trips_through_disk() {
        let path = tmp_path("roundtrip");
        let store = PairingStore::load_from(path.clone()).expect("load");
        let a = sample("laptop", &"aa".repeat(32));
        let b = sample("desktop", &"bb".repeat(32));
        store.add(a.clone()).expect("add a");
        store.add(b.clone()).expect("add b");

        let reloaded = PairingStore::load_from(path.clone()).expect("reload");
        let mut got = reloaded.list().expect("list");
        got.sort_by(|x, y| x.id.cmp(&y.id));
        let mut want = vec![a, b];
        want.sort_by(|x, y| x.id.cmp(&y.id));
        assert_eq!(got, want);
        assert_eq!(reloaded.fingerprints().expect("fps").len(), 2);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn lookup_by_fingerprint_normalises() {
        let path = tmp_path("lookup");
        let store = PairingStore::load_from(path.clone()).expect("load");
        store.add(sample("laptop", &"ab".repeat(32))).expect("add");
        let pretty = "AB:".repeat(31) + "AB";
        assert!(store.find_by_fingerprint(&pretty).expect("lookup").is_some());
        assert!(store.find_by_fingerprint(&"cd".repeat(32)).expect("lookup").is_none());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn re_pairing_the_same_machine_replaces_rather_than_duplicates() {
        let path = tmp_path("replace");
        let store = PairingStore::load_from(path.clone()).expect("load");
        let fp = "ef".repeat(32);
        store.add(sample("old name", &fp)).expect("add");
        store.add(sample("new name", &fp)).expect("re-add");
        let list = store.list().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].display_name, "new name");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn remove_revokes_and_reports_whether_it_did() {
        let path = tmp_path("remove");
        let store = PairingStore::load_from(path.clone()).expect("load");
        let p = sample("laptop", &"12".repeat(32));
        store.add(p.clone()).expect("add");
        assert!(store.remove(&p.id).expect("remove"));
        assert!(!store.remove(&p.id).expect("remove again"));
        assert!(PairingStore::load_from(path.clone()).expect("reload").fingerprints().expect("fps").is_empty());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn touch_updates_known_peers_only() {
        let path = tmp_path("touch");
        let store = PairingStore::load_from(path.clone()).expect("load");
        let mut p = sample("laptop", &"34".repeat(32));
        p.last_seen = 0;
        store.add(p.clone()).expect("add");
        store.touch(&p.fingerprint).expect("touch");
        store.touch(&"99".repeat(32)).expect("touch unknown");
        let list = store.list().expect("list");
        assert_eq!(list.len(), 1, "touching an unknown peer must not add it");
        assert!(list[0].last_seen > 0);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn the_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let path = tmp_path("perms");
        let store = PairingStore::load_from(path.clone()).expect("load");
        store.add(sample("laptop", &"56".repeat(32))).expect("add");
        let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn a_save_leaves_no_temp_file_behind() {
        let path = tmp_path("clean");
        let store = PairingStore::load_from(path.clone()).expect("load");
        store.add(sample("laptop", &"78".repeat(32))).expect("add");
        let dir = path.parent().expect("parent");
        let stray: Vec<_> = std::fs::read_dir(dir)
            .expect("readdir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(stray.is_empty(), "left behind {stray:?}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
