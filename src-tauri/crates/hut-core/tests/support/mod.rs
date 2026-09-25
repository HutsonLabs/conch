//! Shared fixtures for the hut-core suites: throwaway directories, the
//! conformance suite's seeded repo, and an isolated `$HOME`.
//!
//! The seeded repo is built by the very script the sshd fixture uses
//! (docker/sshd-test/seed-repo.sh), so every expectation ported from
//! tests/remote_conformance.rs holds here byte for byte.
//!
//! `isolate()` points `$HOME` and `$XDG_CONFIG_HOME` at an empty temp dir
//! before anything reads them. git's global config and the global excludes
//! file (which the gitignore matchers load once per process) then come from
//! nowhere, so the user's own ignore rules can't change what a listing or a
//! search returns, and nothing a test does can reach the real home.

#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Once;

/// A directory removed on drop.
pub struct TempDir(PathBuf);

impl TempDir {
    /// A fresh, empty directory, canonicalized (macOS's temp dir is behind
    /// the /var → /private/var link) so paths compare exactly.
    pub fn new(tag: &str) -> TempDir {
        isolate();
        static N: AtomicU32 = AtomicU32::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .subsec_nanos();
        let dir = std::env::temp_dir()
            .join(format!("hut-core-{tag}-{}-{n}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(std::fs::canonicalize(&dir).unwrap())
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    pub fn join(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Point `$HOME` and `$XDG_CONFIG_HOME` at an empty directory, once per
/// test process, before any git or gitignore code runs.
pub fn isolate() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let home = std::env::temp_dir().join(format!("hut-core-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".config")).unwrap();
        std::env::set_var("HOME", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
}

/// The repo root of term.hut (for the seed script).
fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

/// A temp dir holding the conformance suite's seeded repo at `<tmp>/repo`.
pub struct Seeded {
    pub tmp: TempDir,
    pub repo: PathBuf,
}

/// Seed the conformance repo (docker/sshd-test/seed-repo.sh) into a fresh
/// temp dir.
pub fn seeded() -> Seeded {
    let tmp = TempDir::new("seed");
    let repo = tmp.join("repo");
    let out = Command::new("/bin/sh")
        .arg(repo_root().join("docker/sshd-test/seed-repo.sh"))
        .arg(&repo)
        .output()
        .expect("run seed-repo.sh");
    assert!(
        out.status.success(),
        "seed-repo.sh failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    Seeded { tmp, repo }
}

/// Run a shell snippet in `dir`, panicking on failure.
pub fn sh(dir: &Path, script: &str) -> String {
    let out = Command::new("/bin/sh")
        .args(["-c", script])
        .current_dir(dir)
        .env("TZ", "UTC")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@hut.test")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@hut.test")
        .output()
        .expect("spawn sh");
    assert!(
        out.status.success(),
        "sh failed: {script}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// Lowercase hex SHA-256, computed here rather than by hut-core.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Run `f` on its own thread and return its result, panicking if it hasn't
/// finished within ten seconds. For calls that must not block (an open(2)
/// of a named pipe with no writer blocks forever): the test then fails
/// instead of hanging, and the stuck thread dies with the test process.
pub fn within<T: Send + 'static>(what: &str, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .unwrap_or_else(|_| panic!("{what} blocked for 10 s"))
}
