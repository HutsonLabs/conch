//! The device key (docs/plans/conch-direct.html §3 D1, issue #76): an Ed25519
//! keypair that identifies this app install to a conch-server. It is created
//! on first use and reused after that. Only the public key leaves this module,
//! as a `hut_proto::keys::PublicKey` (text form `ed25519:<base64>`), or a
//! `hut_client::direct::DeviceKey` that signs a link's handshake with it.
//!
//! Where the 32-byte seed lives:
//! - macOS and iOS: a generic-password Keychain item, `ThisDeviceOnly`, so it
//!   never syncs through iCloud and does not move to another device in a
//!   backup. Ed25519 is not a Secure Enclave algorithm (the Enclave does P-256
//!   only), so the key is a software key, and the Keychain is the protection.
//! - Everywhere else (Linux): a file under the config dir, `conch/device_key`,
//!   created with mode 0600.
//!
//! The seed goes in and out of the store only inside this module. Nothing
//! here logs it or returns it.

use std::path::PathBuf;
use std::sync::Mutex;

use ed25519_dalek::SigningKey;
use hut_proto::keys::{Algorithm, PublicKey};

const SEED_LEN: usize = 32;

/// Serializes first-use creation, so two commands racing on a fresh install
/// make one key, not two.
static CREATE_LOCK: Mutex<()> = Mutex::new(());

/// Where the device key's seed is kept.
pub trait SeedStore {
    /// The stored seed, or `None` when no key has been made yet.
    fn load(&self) -> Result<Option<[u8; SEED_LEN]>, String>;
    /// Store a new seed. Called only after `load` returned `None`.
    fn save_new(&self, seed: &[u8; SEED_LEN]) -> Result<(), String>;
}

/// Return this install's device public key, creating the key on first use.
#[tauri::command]
pub fn device_key_public() -> Result<PublicKey, String> {
    let store = default_store()?;
    ensure(store.as_ref())
}

/// This install's key for signing a direct link's handshake
/// (remote::this_mac), created on first use. It can sign and say its public
/// half; the seed can't be read back out of it.
pub(crate) fn link_key() -> Result<hut_client::direct::DeviceKey, String> {
    let store = default_store()?;
    Ok(hut_client::direct::DeviceKey::from_seed(ensure_seed(store.as_ref())?))
}

/// The public key in `store`, created and saved first if the store is empty.
pub fn ensure(store: &dyn SeedStore) -> Result<PublicKey, String> {
    public_of(&ensure_seed(store)?)
}

fn ensure_seed(store: &dyn SeedStore) -> Result<[u8; SEED_LEN], String> {
    let _guard = CREATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let seed = match store.load()? {
        Some(seed) => seed,
        None => {
            let mut seed = [0u8; SEED_LEN];
            rand::fill(&mut seed[..]);
            store.save_new(&seed)?;
            seed
        }
    };
    Ok(seed)
}

/// The public key for a seed. Ed25519 derives it deterministically.
fn public_of(seed: &[u8; SEED_LEN]) -> Result<PublicKey, String> {
    let public = SigningKey::from_bytes(seed).verifying_key().to_bytes();
    PublicKey::new(Algorithm::Ed25519, public.to_vec()).map_err(|e| format!("device key: {e}"))
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn default_store() -> Result<Box<dyn SeedStore>, String> {
    Ok(Box::new(KeychainStore))
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn default_store() -> Result<Box<dyn SeedStore>, String> {
    Ok(Box::new(FileStore { path: file_path()? }))
}

/// The Keychain item: service and account name the seed, nothing else.
#[cfg(any(target_os = "macos", target_os = "ios"))]
struct KeychainStore;

#[cfg(any(target_os = "macos", target_os = "ios"))]
const KEYCHAIN_SERVICE: &str = "com.hutsonlabs.termhut.device-key";
#[cfg(any(target_os = "macos", target_os = "ios"))]
const KEYCHAIN_ACCOUNT: &str = "ed25519";
/// errSecItemNotFound.
#[cfg(any(target_os = "macos", target_os = "ios"))]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[cfg(any(target_os = "macos", target_os = "ios"))]
impl SeedStore for KeychainStore {
    fn load(&self) -> Result<Option<[u8; SEED_LEN]>, String> {
        use security_framework::passwords::{generic_password, PasswordOptions};
        let opts = PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        match generic_password(opts) {
            Ok(bytes) => seed_from(&bytes).map(Some),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(format!("device key: Keychain read failed ({e})")),
        }
    }

    fn save_new(&self, seed: &[u8; SEED_LEN]) -> Result<(), String> {
        use security_framework::access_control::{ProtectionMode, SecAccessControl};
        use security_framework::passwords::{set_generic_password_options, PasswordOptions};
        let acl = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly),
            0,
        )
        .map_err(|e| format!("device key: access control failed ({e})"))?;
        let mut opts = PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        opts.set_access_control(acl);
        set_generic_password_options(seed, opts)
            .map_err(|e| format!("device key: Keychain write failed ({e})"))
    }
}

/// The seed file: `<config dir>/device_key`, raw 32 bytes, mode 0600.
#[cfg(any(test, not(any(target_os = "macos", target_os = "ios"))))]
struct FileStore {
    path: PathBuf,
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "ios"))))]
impl SeedStore for FileStore {
    fn load(&self) -> Result<Option<[u8; SEED_LEN]>, String> {
        match std::fs::read(&self.path) {
            Ok(bytes) => seed_from(&bytes).map(Some),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("device key: cannot read {}: {e}", self.path.display())),
        }
    }

    fn save_new(&self, seed: &[u8; SEED_LEN]) -> Result<(), String> {
        use std::io::Write;
        let fail = |what: &str, e: std::io::Error| format!("device key: {what} {}: {e}", self.path.display());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| fail("cannot create", e))?;
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&self.path).map_err(|e| fail("cannot create", e))?;
        file.write_all(seed).and_then(|()| file.sync_all()).map_err(|e| fail("cannot write", e))
    }
}

#[cfg_attr(any(target_os = "macos", target_os = "ios"), allow(dead_code))]
fn file_path() -> Result<PathBuf, String> {
    let config = crate::config::config_path().ok_or("device key: no config directory (HOME unset)")?;
    let dir = config.parent().ok_or("device key: config path has no directory")?;
    Ok(dir.join("device_key"))
}

fn seed_from(bytes: &[u8]) -> Result<[u8; SEED_LEN], String> {
    <[u8; SEED_LEN]>::try_from(bytes).map_err(|_| "device key: stored seed is not 32 bytes".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// An in-memory store that counts how often a seed is written.
    #[derive(Default)]
    struct MemStore {
        seed: RefCell<Option<[u8; SEED_LEN]>>,
        writes: RefCell<u32>,
    }

    impl SeedStore for MemStore {
        fn load(&self) -> Result<Option<[u8; SEED_LEN]>, String> {
            Ok(*self.seed.borrow())
        }
        fn save_new(&self, seed: &[u8; SEED_LEN]) -> Result<(), String> {
            *self.writes.borrow_mut() += 1;
            *self.seed.borrow_mut() = Some(*seed);
            Ok(())
        }
    }

    /// A fresh directory for one test's file store.
    fn temp_store(name: &str) -> (PathBuf, FileStore) {
        let dir = std::env::temp_dir().join(format!("conch-device-key-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("device_key");
        (dir, FileStore { path })
    }

    #[test]
    fn device_key_is_created_once_and_reused() {
        let store = MemStore::default();
        let first = ensure(&store).expect("first use creates a key");
        let second = ensure(&store).expect("second use reuses it");
        assert_eq!(first, second, "the same key comes back");
        assert_eq!(*store.writes.borrow(), 1, "the seed is written exactly once");
    }

    #[test]
    fn device_key_file_is_created_once_and_reused() {
        let (dir, store) = temp_store("reuse");
        let first = ensure(&store).expect("first use creates the file");
        let second = ensure(&store).expect("second use reads the file");
        assert_eq!(first, second);
        assert_eq!(std::fs::read(&store.path).unwrap().len(), SEED_LEN);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn linux_device_key_file_is_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, store) = temp_store("mode");
        ensure(&store).expect("creates the file");
        let mode = std::fs::metadata(&store.path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "the seed file is readable by its owner only");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn device_public_key_parses_via_hut_proto() {
        let store = MemStore::default();
        let key = ensure(&store).expect("creates a key");
        assert_eq!(key.algorithm(), Algorithm::Ed25519);
        assert_eq!(key.bytes().len(), 32);
        let text = key.to_string();
        assert!(text.starts_with("ed25519:"), "text form is ed25519:<base64>, got {text}");
        let parsed: PublicKey = text.parse().expect("hut-proto parses the public key text");
        assert_eq!(parsed, key);
        assert!(key.fingerprint().to_string().starts_with("ed25519:SHA256:"));
    }

    #[test]
    fn a_seed_that_is_not_32_bytes_is_refused() {
        let (dir, store) = temp_store("short");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&store.path, b"too short").unwrap();
        let err = ensure(&store).expect_err("a short seed is not a key");
        assert!(err.contains("not 32 bytes"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
