// Durable whole-file replacement for small state files (anchors.json, the
// workspace document, panel layouts).
//
// `write` puts the bytes in a temp file with a name no other writer can
// share (pid + a process-wide counter), flushes it to the disk
// (`sync_all`, which is `F_FULLFSYNC` on Apple platforms), renames it over
// the target and then flushes the directory so the rename itself survives a
// power loss. A reader, or a crash at any point, sees the old file or the
// new one, never half of either; and two writers can never rename each
// other's half-written temp file into place.
//
// `write_keeping_backup` does the same, but first makes `<name>.bak` the
// file being replaced (a hard link, so no copy and no window where neither
// exists). The caller's load path falls back to the `.bak` when the main
// file turns out empty or unparsable.

use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

/// `path` with `.bak` appended to its whole file name (`anchors.json` →
/// `anchors.json.bak`).
pub fn backup_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".bak");
    path.with_file_name(name)
}

/// A temp name beside `path` that no other writer (thread or process) uses.
fn temp_beside(path: &Path, tag: &str) -> PathBuf {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!(".{name}.{tag}-{}-{seq}", std::process::id()))
}

/// Flush the directory holding `path`, so a rename into it is on disk.
/// Best effort: some filesystems refuse to sync a directory handle.
fn sync_dir(path: &Path) {
    let dir = match path.parent() {
        Some(d) if !d.as_os_str().is_empty() => d,
        _ => Path::new("."),
    };
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
}

/// Replace `path` with `bytes` durably (see the module comment). `mode` is
/// the new file's permission bits (0o644 when None).
pub fn write(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let tmp = temp_beside(path, "tmp");
    let res = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode.unwrap_or(0o644))
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res?;
    sync_dir(path);
    Ok(())
}

/// Like [`write`], but the file being replaced becomes `<name>.bak` first.
/// An empty current file is not worth keeping and leaves the old `.bak`
/// alone; a missing one means there is nothing to back up yet.
pub fn write_keeping_backup(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let keep = std::fs::metadata(path).map(|m| m.is_file() && m.len() > 0).unwrap_or(false);
    if keep {
        let staged = temp_beside(path, "bak");
        // A hard link costs nothing and the bytes were flushed when they
        // were written; a filesystem without links gets a copy instead.
        let linked = std::fs::hard_link(path, &staged)
            .or_else(|_| std::fs::copy(path, &staged).and_then(|_| std::fs::File::open(&staged)?.sync_all()));
        match linked.and_then(|_| std::fs::rename(&staged, backup_path(path))) {
            Ok(()) => {}
            Err(_) => {
                // A missing backup never blocks the save itself.
                let _ = std::fs::remove_file(&staged);
            }
        }
    }
    write(path, bytes, mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hut-atomic-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect()
    }

    #[test]
    fn write_replaces_the_file_and_leaves_no_temp_behind() {
        let d = scratch("write");
        let p = d.join("state.json");
        write(&p, b"one", None).unwrap();
        write(&p, b"two", None).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
        assert!(!backup_path(&p).exists(), "plain write keeps no backup");
    }

    #[test]
    fn backup_holds_the_previous_contents() {
        let d = scratch("backup");
        let p = d.join("anchors.json");
        write_keeping_backup(&p, b"first", None).unwrap();
        assert!(!backup_path(&p).exists(), "nothing to back up on the first save");
        write_keeping_backup(&p, b"second", None).unwrap();
        assert_eq!(std::fs::read(backup_path(&p)).unwrap(), b"first");
        write_keeping_backup(&p, b"third", None).unwrap();
        assert_eq!(std::fs::read(backup_path(&p)).unwrap(), b"second");
        assert_eq!(std::fs::read(&p).unwrap(), b"third");
        assert_eq!(backup_path(&p), d.join("anchors.json.bak"));
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
    }

    #[test]
    fn an_empty_file_never_replaces_a_good_backup() {
        let d = scratch("empty");
        let p = d.join("anchors.json");
        write_keeping_backup(&p, b"good", None).unwrap();
        write_keeping_backup(&p, b"newer", None).unwrap();
        std::fs::write(&p, b"").unwrap(); // the power-loss shape
        write_keeping_backup(&p, b"next", None).unwrap();
        assert_eq!(std::fs::read(backup_path(&p)).unwrap(), b"good");
    }

    #[test]
    fn concurrent_writers_never_share_a_temp_file() {
        let d = scratch("race");
        let p = d.join("doc.json");
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let p = p.clone();
                std::thread::spawn(move || {
                    for _ in 0..25 {
                        write(&p, format!("writer {i}").as_bytes(), None).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.starts_with("writer "), "{text:?}");
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
    }

    #[test]
    fn a_failed_write_cleans_its_temp_file() {
        let d = scratch("fail");
        let p = d.join("target");
        std::fs::create_dir(&p).unwrap();
        std::fs::write(p.join("x"), b"x").unwrap(); // a non-empty dir can't be renamed over
        assert!(write(&p, b"bytes", None).is_err());
        assert!(leftovers(&d).is_empty(), "{:?}", leftovers(&d));
    }
}
