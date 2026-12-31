// `conch-server devices add|list|revoke` (CD6, #75; docs/plans/conch-direct.html
// §3 D1 and §5). The devices admitted to this account live in
// `authorized_devices` in the data dir (`paths::data_dir`), one line per device
// in hut-proto's format (`authorized_devices`). This module reads and writes that
// file. It does not listen on anything and admits nobody: admission is CD10/CD11.
//
// The file is written atomically: a temp file in the same dir, mode 0600, fsync,
// rename over the old file, then fsync of the dir. It is refused on load unless
// it is mode 0600 (no group or other bits), so a loosened file is never trusted.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use hut_proto::admission::AdmitMethod;
use hut_proto::authorized_devices::{AuthorizedDevices, Device, DevicesError};
use hut_proto::keys::{Fingerprint, PublicKey};

use crate::paths::{self, PathEnv};

/// The file's name in the data dir.
pub const FILE_NAME: &str = "authorized_devices";

/// Why a devices operation failed. Messages name the file and the device's
/// fingerprint, never any secret (a public key is not one, and none is held here).
#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Format(DevicesError),
    /// The file is readable by group or other: refused, not repaired.
    Insecure {
        path: PathBuf,
        mode: u32,
    },
    AlreadyAdmitted(String),
    NotAdmitted(String),
    BadLabel(&'static str),
    BadMethod(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Io(e) => write!(f, "{e}"),
            Error::Format(e) => write!(f, "{e}"),
            Error::Insecure { path, mode } => write!(
                f,
                "{} is mode {mode:04o}; it must be 0600 (chmod 600 it) — refusing to load",
                path.display()
            ),
            Error::AlreadyAdmitted(fp) => write!(f, "device {fp} is already admitted"),
            Error::NotAdmitted(fp) => write!(f, "no admitted device has fingerprint {fp}"),
            Error::BadLabel(why) => write!(f, "label {why}"),
            Error::BadMethod(m) => write!(f, "unknown method {m:?}: expected KEY or PASSWORD"),
        }
    }
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}

/// The path of `authorized_devices` under `data`.
pub fn path(data: &Path) -> PathBuf {
    data.join(FILE_NAME)
}

/// The admitted devices, in file order. A missing file is an empty list.
pub fn load(data: &Path) -> Result<AuthorizedDevices, Error> {
    let file_path = path(data);
    let mut file = match File::open(&file_path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(AuthorizedDevices::default()),
        Err(e) => return Err(e.into()),
    };
    let mode = file.metadata()?.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(Error::Insecure {
            path: file_path,
            mode,
        });
    }
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    AuthorizedDevices::parse(&text).map_err(Error::Format)
}

/// Replace the file with `devices`, atomically.
pub fn save(data: &Path, devices: &AuthorizedDevices) -> Result<(), Error> {
    let text = devices.to_text().map_err(Error::Format)?;
    write_atomic(data, FILE_NAME, text.as_bytes(), |_| Ok(()))?;
    Ok(())
}

/// Admit `key` with `how` and `label`, stamped `added_at` (unix seconds).
/// Fails if the key is already admitted.
pub fn add(
    data: &Path,
    key: PublicKey,
    how: AdmitMethod,
    label: &str,
    added_at: u64,
) -> Result<Device, Error> {
    let label = check_label(label)?;
    let mut all = load(data)?;
    if all.devices.iter().any(|d| d.key == key) {
        return Err(Error::AlreadyAdmitted(key.fingerprint().to_string()));
    }
    let device = Device {
        key,
        added_at,
        how,
        label,
    };
    all.devices.push(device.clone());
    save(data, &all)?;
    Ok(device)
}

/// The admitted devices, in file order.
pub fn list(data: &Path) -> Result<Vec<Device>, Error> {
    Ok(load(data)?.devices)
}

/// Revoke the one device whose key has `fingerprint`, and return it. Fails if
/// no admitted device has that fingerprint; every other device is left as it was.
pub fn revoke(data: &Path, fingerprint: &Fingerprint) -> Result<Device, Error> {
    let mut all = load(data)?;
    let matches: Vec<usize> = all
        .devices
        .iter()
        .enumerate()
        .filter(|(_, d)| d.key.fingerprint() == *fingerprint)
        .map(|(i, _)| i)
        .collect();
    let [index] = matches.as_slice() else {
        return Err(Error::NotAdmitted(fingerprint.to_string()));
    };
    let removed = all.devices.remove(*index);
    save(data, &all)?;
    Ok(removed)
}

fn check_label(label: &str) -> Result<String, Error> {
    let label = label.trim();
    if label.is_empty() {
        return Err(Error::BadLabel("is empty"));
    }
    if label.contains(['\n', '\r']) {
        return Err(Error::BadLabel("holds a line break"));
    }
    Ok(label.to_string())
}

/// Write `bytes` to `dir/name` atomically. The temp file is created `create_new`
/// with mode 0600 in `dir`, written, fsynced, then `before_rename` runs (a seam
/// for tests to simulate a failure), then it is renamed over the target and the
/// dir is fsynced. On any failure the temp file is removed and the target is left
/// as it was.
fn write_atomic(
    dir: &Path,
    name: &str,
    bytes: &[u8],
    before_rename: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let target = dir.join(name);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{name}.tmp-{}-{nanos}", std::process::id()));
    let result = write_tmp_then_rename(&tmp, &target, dir, bytes, before_rename);
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn write_tmp_then_rename(
    tmp: &Path,
    target: &Path,
    dir: &Path,
    bytes: &[u8],
    before_rename: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    before_rename(tmp)?;
    fs::rename(tmp, target)?;
    File::open(dir)?.sync_all()
}

/// What `devices` was asked to do.
pub enum Command {
    Add {
        key: String,
        label: Option<String>,
        how: String,
    },
    List {
        json: bool,
    },
    Revoke {
        fingerprint: String,
    },
}

/// Run `conch-server devices …` against the account's data dir.
pub fn cli(cmd: Command) -> ExitCode {
    let data = paths::data_dir(&PathEnv::from_process());
    let result = match cmd {
        Command::Add { key, label, how } => add_cli(&data, &key, label.as_deref(), &how),
        Command::List { json } => list_cli(&data, json),
        Command::Revoke { fingerprint } => revoke_cli(&data, &fingerprint),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("conch-server: devices: {e}");
            ExitCode::FAILURE
        }
    }
}

pub(crate) fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn add_cli(data: &Path, key: &str, label: Option<&str>, how: &str) -> Result<(), Error> {
    let key: PublicKey = key.parse().map_err(|e| {
        Error::Format(DevicesError {
            line: 0,
            reason: format!("public key: {e}"),
        })
    })?;
    let how = AdmitMethod::from_name(&how.to_ascii_lowercase())
        .ok_or_else(|| Error::BadMethod(how.to_string()))?;
    let label = label
        .map(str::to_string)
        .unwrap_or_else(|| "device".to_string());
    let device = add(data, key, how, &label, now_secs())?;
    println!(
        "admitted {} ({}) as {:?}",
        device.key.fingerprint(),
        device.how.name(),
        device.label
    );
    Ok(())
}

fn list_cli(data: &Path, json: bool) -> Result<(), Error> {
    let devices = list(data)?;
    if json {
        let items: Vec<serde_json::Value> = devices
            .iter()
            .map(|d| {
                serde_json::json!({
                    "key": d.key.to_string(),
                    "fingerprint": d.key.fingerprint().to_string(),
                    "added_at": d.added_at,
                    "how": d.how.name(),
                    "label": d.label,
                })
            })
            .collect();
        println!("{}", serde_json::json!({ "devices": items }));
    } else {
        for d in &devices {
            println!(
                "{} {} {} {}",
                d.key.fingerprint(),
                d.how.name(),
                d.added_at,
                d.label
            );
        }
    }
    Ok(())
}

fn revoke_cli(data: &Path, fingerprint: &str) -> Result<(), Error> {
    let fp: Fingerprint = fingerprint.parse().map_err(|e| {
        Error::Format(DevicesError {
            line: 0,
            reason: format!("fingerprint: {e}"),
        })
    })?;
    let removed = revoke(data, &fp)?;
    println!(
        "revoked {} ({:?})",
        removed.key.fingerprint(),
        removed.label
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::keys::Algorithm;

    fn key(n: u8) -> PublicKey {
        PublicKey::new(Algorithm::Ed25519, vec![n; 32]).unwrap()
    }

    fn mode(p: &Path) -> u32 {
        fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    fn tmp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect()
    }

    #[test]
    fn add_then_list_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        assert!(
            list(dir.path()).unwrap().is_empty(),
            "no file means no devices"
        );

        let a = add(
            dir.path(),
            key(1),
            AdmitMethod::Key,
            "  laptop, the one  ",
            100,
        )
        .unwrap();
        let b = add(dir.path(), key(2), AdmitMethod::Password, "ipad", 200).unwrap();
        assert_eq!(
            a.label, "laptop, the one",
            "label is trimmed and keeps inner spaces"
        );

        let listed = list(dir.path()).unwrap();
        assert_eq!(listed, vec![a, b]);
        assert_eq!(mode(&path(dir.path())), 0o600, "the file is created 0600");
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn adding_the_same_key_twice_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), key(1), AdmitMethod::Key, "a", 1).unwrap();
        assert!(matches!(
            add(dir.path(), key(1), AdmitMethod::Key, "again", 2),
            Err(Error::AlreadyAdmitted(_))
        ));
        assert_eq!(list(dir.path()).unwrap().len(), 1);
    }

    #[test]
    fn bad_labels_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            add(dir.path(), key(1), AdmitMethod::Key, "   ", 1),
            Err(Error::BadLabel(_))
        ));
        assert!(matches!(
            add(dir.path(), key(1), AdmitMethod::Key, "a\nb", 1),
            Err(Error::BadLabel(_))
        ));
        assert!(!path(dir.path()).exists(), "a refused add writes nothing");
    }

    #[test]
    fn revoke_removes_exactly_one() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), key(1), AdmitMethod::Key, "one", 1).unwrap();
        add(dir.path(), key(2), AdmitMethod::Key, "two", 2).unwrap();
        add(dir.path(), key(3), AdmitMethod::Password, "three", 3).unwrap();

        let gone = revoke(dir.path(), &key(2).fingerprint()).unwrap();
        assert_eq!(gone.label, "two");
        let left: Vec<String> = list(dir.path())
            .unwrap()
            .into_iter()
            .map(|d| d.label)
            .collect();
        assert_eq!(left, ["one", "three"]);
        assert_eq!(mode(&path(dir.path())), 0o600);
    }

    #[test]
    fn revoke_of_an_unknown_fingerprint_is_an_error_and_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), key(1), AdmitMethod::Key, "one", 1).unwrap();
        let before = fs::read(path(dir.path())).unwrap();

        let unknown = key(9).fingerprint();
        assert!(matches!(
            revoke(dir.path(), &unknown),
            Err(Error::NotAdmitted(_))
        ));
        assert_eq!(fs::read(path(dir.path())).unwrap(), before);
    }

    #[test]
    fn revoke_with_no_file_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            revoke(dir.path(), &key(1).fingerprint()),
            Err(Error::NotAdmitted(_))
        ));
        assert!(!path(dir.path()).exists());
    }

    #[test]
    fn a_failed_atomic_write_leaves_the_old_file_and_no_partial() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), key(1), AdmitMethod::Key, "one", 1).unwrap();
        let before = fs::read(path(dir.path())).unwrap();

        // Fail after the temp file is written and synced, before the rename.
        let result = write_atomic(dir.path(), FILE_NAME, b"# new\n", |_| {
            Err(io::Error::other("simulated crash"))
        });
        assert!(result.is_err());
        assert_eq!(
            fs::read(path(dir.path())).unwrap(),
            before,
            "the old file is untouched"
        );
        assert!(
            tmp_leftovers(dir.path()).is_empty(),
            "the temp file is removed"
        );
    }

    #[test]
    fn a_failed_first_write_leaves_no_file_at_all() {
        let dir = tempfile::tempdir().unwrap();
        let result = write_atomic(dir.path(), FILE_NAME, b"x\n", |_| {
            Err(io::Error::other("simulated"))
        });
        assert!(result.is_err());
        assert!(
            !path(dir.path()).exists(),
            "no partial authorized_devices appears"
        );
        assert!(tmp_leftovers(dir.path()).is_empty());
    }

    #[test]
    fn a_group_or_world_readable_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), key(1), AdmitMethod::Key, "one", 1).unwrap();
        for bad in [0o644, 0o640, 0o604] {
            fs::set_permissions(path(dir.path()), fs::Permissions::from_mode(bad)).unwrap();
            assert!(
                matches!(load(dir.path()), Err(Error::Insecure { .. })),
                "mode {bad:o} must be refused"
            );
            assert!(matches!(list(dir.path()), Err(Error::Insecure { .. })));
            assert!(matches!(
                revoke(dir.path(), &key(1).fingerprint()),
                Err(Error::Insecure { .. })
            ));
        }
        // Refused, not repaired: the mode is left as the person set it.
        assert_eq!(mode(&path(dir.path())), 0o604);
    }
}
