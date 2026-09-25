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
// never be observed half-done. The daemon writes it (a new pairing), `th`
// subcommands write it, and `last_seen` is touched on every connection, so a
// plain truncate-and-write would eventually be interrupted and leave a
// truncated JSON file — which reads back as "no pairings", i.e. silently
// revoking every peer. Hence temp file plus `rename`, which is atomic within a
// directory on every filesystem we run on: a reader sees either the old file
// or the new one.
//
// The *file* is the working set and the in-memory copy is a cache of it. That
// ordering matters: handles to this store are short-lived and plentiful (every
// command path loads its own), so a mutation applied to a handle's possibly
// stale snapshot and then saved whole would silently revert whatever another
// handle — or another process; `th` subcommands write this file too — had
// committed in between. A dropped pairing is a silently revoked (or worse, a
// silently still-trusted) peer, so lost updates are not acceptable here the
// way they might be for preferences. Every mutation therefore takes an
// exclusive flock on `.peer.lock` in the same directory, re-reads the file,
// applies itself to what is actually there, and writes back — temp file plus
// rename as before, so a reader without the lock still never sees a partial
// document. The lock file is shared with the offers table's writers, which
// serializes a pairing commit against an offer answer as well.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const FILE_NAME: &str = "pairings.json";
const VERSION: u64 = 1;

/// The one lock file for everything in the peer directory. One lock rather
/// than one per document because `th peer approve` mutates the offers table
/// and the pairings list as two steps of a single decision, and two locks
/// would only add an ordering to get wrong.
const LOCK_FILE: &str = ".peer.lock";

/// An exclusive inter-process lock on a peer-state directory, released on
/// drop. flock rather than the temp-name trick because the failure this
/// guards against is not a torn file (rename already prevents that) but a
/// lost update: two processes both reading, both deciding, and the second
/// rename erasing the first decision. flock also excludes two handles within
/// one process — each `open` is its own file description — which is what makes
/// every short-lived `PairingStore` handle safe against every other.
pub(crate) struct DirLock(#[allow(dead_code)] std::fs::File);

/// Block until this process holds the directory's write lock. Writers at
/// human speed hold it for one read-modify-write, so waiting (rather than
/// erroring, as try_lock would) is the behavior that makes concurrent
/// `th peer` invocations simply serialize instead of flaking.
pub(crate) fn lock_dir(dir: &Path) -> Result<DirLock, String> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = dir.join(LOCK_FILE);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    file.lock().map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(DirLock(file))
}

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
    /// The last address this device was reached at, recorded at pairing time.
    ///
    /// Location, not identity — a laptop moves, and mDNS is the authority
    /// whenever it has an answer. This is what makes a device on a tailnet or
    /// a VPN reachable at all, since multicast does not travel there and the
    /// discovery map will never hold it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
}

/// Where to reach a peer's RPC listener from a recorded address: a bare host
/// means the default port, and a `host:port` (or `[v6]:port`) says otherwise.
/// A bare IPv6 literal's colons are not a port. A suffix that doesn't parse
/// as a port is left on the host, so the address fails to resolve instead of
/// quietly meaning something else. `None` for an empty address.
pub fn rpc_endpoint(address: &str) -> Option<(String, u16)> {
    let addr = address.trim();
    if addr.is_empty() {
        return None;
    }
    let default = crate::web::PEER_PORT;
    if let Some(rest) = addr.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = match tail.strip_prefix(':') {
                Some(p) => p.parse::<u16>().ok()?,
                None => default,
            };
            return Some((host.to_string(), port));
        }
    }
    Some(match addr.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => match p.parse::<u16>() {
            Ok(n) => (h.to_string(), n),
            Err(_) => (addr.to_string(), default),
        },
        _ => (addr.to_string(), default),
    })
}

impl Pairing {
    /// A new pairing, stamped now. `id` is derived from the fingerprint rather
    /// than randomly so re-pairing the same machine reuses the same handle and
    /// the UI does not accumulate ghosts.
    pub fn new(display_name: &str, fingerprint: &str, address: Option<String>) -> Self {
        let fingerprint = super::identity::normalize_fingerprint(fingerprint);
        let now = now_secs();
        Self {
            id: format!("peer-{}", &fingerprint[..fingerprint.len().min(16)]),
            display_name: display_name.to_string(),
            fingerprint,
            paired_at: now,
            last_seen: now,
            address,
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
        let pairings = read_list(&path)?;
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
        self.mutate(move |list| {
            list.retain(|p| p.fingerprint != pairing.fingerprint && p.id != pairing.id);
            list.push(pairing);
        })
    }

    /// Revoke by id. `Ok(false)` means there was nothing to remove.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        self.mutate(|list| {
            let before = list.len();
            list.retain(|p| p.id != id);
            list.len() != before
        })
    }

    /// Record that we just heard from a peer. Silently does nothing for an
    /// unknown fingerprint — this runs on every connection and must never be
    /// a way to create trust.
    pub fn touch(&self, fingerprint: &str) -> Result<(), String> {
        let want = super::identity::normalize_fingerprint(fingerprint);
        self.mutate(move |list| {
            if let Some(p) = list.iter_mut().find(|p| p.fingerprint == want) {
                p.last_seen = now_secs();
            }
        })
    }

    /// Every mutation goes through here: take the directory lock, re-read the
    /// file, apply the change to what is actually there, persist, and only
    /// then refresh this handle's cache. Applying to the fresh read — never to
    /// `self.inner` — is the whole point: this handle may have been loaded
    /// before another handle (or another process) committed, and a
    /// write-through of the stale snapshot would silently undo that commit.
    /// An unchanged list skips the write, so a touch for an unknown peer or a
    /// remove of a missing id costs a read and no churn.
    fn mutate<R>(&self, apply: impl FnOnce(&mut Vec<Pairing>) -> R) -> Result<R, String> {
        let dir = self.path.parent().ok_or("pairings path has no parent")?;
        let _held = lock_dir(dir)?;
        let mut list = read_list(&self.path)?;
        let before = list.clone();
        let result = apply(&mut list);
        if list != before {
            let doc = Doc { version: VERSION, pairings: list.clone() };
            let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            write_private_atomic(&self.path, text.as_bytes())?;
        }
        *self.lock()? = list;
        Ok(result)
    }
}

/// The file's pairings, or empty when it does not exist yet — first run is the
/// common case, so a missing file is a state, not an error.
fn read_list(path: &Path) -> Result<Vec<Pairing>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let doc: Doc =
                serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
            Ok(doc.pairings)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("{}: {e}", path.display())),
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
        std::fs::rename(&tmp, path)?;
        // And durability of the *name*: the rename lives in the directory, so
        // until the directory itself is synced a power cut can quietly revert
        // to the old file — a pairing the user watched succeed, gone at next
        // boot. Old-or-new is still guaranteed either way; this closes the
        // "watched it succeed" half.
        std::fs::File::open(dir)?.sync_all()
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

/// Advisory "we just heard from this peer", for the connect paths on both
/// ends of the link. Best-effort by design: `last_seen` is display data, and
/// a connection that is already up and authenticated must not be failed — or
/// even delayed into a caller's error path — because a bookkeeping write
/// could not happen.
pub fn touch(fingerprint: &str) {
    if let Ok(store) = PairingStore::load() {
        let _ = store.touch(fingerprint);
    }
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

    /// The lost-update race the directory lock exists for: many short-lived
    /// handles committing at once, each of which loaded before the others
    /// wrote. Without the lock this is last-writer-wins on the rename and most
    /// of these pairings silently vanish — which, for a trust store, is a
    /// silent revocation.
    #[test]
    fn concurrent_handles_do_not_lose_each_others_writes() {
        let path = tmp_path("race-add");
        let threads: Vec<_> = (0..8u32)
            .map(|i| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let store = PairingStore::load_from(path).expect("load");
                    // Distinct in the first 16 chars: the id is derived from
                    // the fingerprint's prefix, and colliding ids would make
                    // add() *replace* — a different behavior than the lost
                    // update this test exists to catch.
                    let fp = format!("{:x}", i).repeat(64);
                    store.add(sample(&format!("machine-{i}"), &fp)).expect("add");
                })
            })
            .collect();
        for t in threads {
            t.join().expect("join");
        }
        let list = PairingStore::load_from(path.clone()).expect("reload").list().expect("list");
        assert_eq!(list.len(), 8, "every racing add must survive every other");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    /// The single-writer variant of the same defect: a handle loaded before
    /// another handle's commit must apply its mutation to the file's current
    /// truth, not to its own stale snapshot — a `last_seen` stamp is never a
    /// license to revert someone's fresh pairing.
    #[test]
    fn a_touch_through_a_stale_handle_does_not_revert_a_fresh_pairing() {
        let path = tmp_path("race-touch");
        let mut a = sample("laptop", &"aa".repeat(32));
        a.last_seen = 0;
        PairingStore::load_from(path.clone()).expect("load").add(a.clone()).expect("add a");

        // Loaded now: this handle's snapshot predates b.
        let stale = PairingStore::load_from(path.clone()).expect("stale handle");
        let b = sample("desktop", &"bb".repeat(32));
        PairingStore::load_from(path.clone()).expect("fresh handle").add(b.clone()).expect("add b");

        stale.touch(&a.fingerprint).expect("touch through the stale handle");

        let list = PairingStore::load_from(path.clone()).expect("reload").list().expect("list");
        assert_eq!(list.len(), 2, "the stale handle's write must not drop the fresh pairing");
        let touched = list.iter().find(|p| p.fingerprint == a.fingerprint).expect("a survives");
        assert!(touched.last_seen > 0, "and the touch itself landed");
        assert!(list.iter().any(|p| p.fingerprint == b.fingerprint), "b survives");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    /// Two lock holders can never overlap, in-process included: each `open`
    /// of the lock file is its own file description, so flock excludes the
    /// second handle even inside one process — which is exactly the shape of
    /// every store handle in the daemon.
    #[test]
    fn the_directory_lock_excludes_a_second_holder() {
        let path = tmp_path("lock-excl");
        let dir = path.parent().expect("parent").to_path_buf();
        let held = lock_dir(&dir).expect("first lock");
        let (tx, rx) = std::sync::mpsc::channel();
        let contender = {
            let dir = dir.clone();
            std::thread::spawn(move || {
                let _second = lock_dir(&dir).expect("second lock, after release");
                tx.send(()).expect("send");
            })
        };
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(150)).is_err(),
            "the second holder must block while the first is held"
        );
        drop(held);
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .expect("releasing the first lock admits the second");
        contender.join().expect("join");
        let _ = std::fs::remove_dir_all(dir);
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

    #[test]
    fn a_recorded_address_names_the_rpc_endpoint() {
        let default = crate::web::PEER_PORT;
        assert_eq!(rpc_endpoint("10.0.0.7"), Some(("10.0.0.7".into(), default)));
        assert_eq!(rpc_endpoint(" mini.local "), Some(("mini.local".into(), default)));
        assert_eq!(rpc_endpoint("127.0.0.1:24001"), Some(("127.0.0.1".into(), 24001)));
        assert_eq!(rpc_endpoint("fe80::1"), Some(("fe80::1".into(), default)), "a bare v6 literal");
        assert_eq!(rpc_endpoint("[fe80::1]:24001"), Some(("fe80::1".into(), 24001)));
        assert_eq!(rpc_endpoint("[fe80::1]"), Some(("fe80::1".into(), default)));
        assert_eq!(rpc_endpoint(""), None);
        assert_eq!(rpc_endpoint("   "), None);
    }

    #[test]
    fn a_suffix_that_is_not_a_port_stays_on_the_host() {
        // So the address fails to resolve, rather than quietly meaning the
        // host on the default port.
        let default = crate::web::PEER_PORT;
        assert_eq!(rpc_endpoint("127.0.0.1:notaport"), Some(("127.0.0.1:notaport".into(), default)));
        assert_eq!(rpc_endpoint("[fe80::1]:x"), None);
    }
}
