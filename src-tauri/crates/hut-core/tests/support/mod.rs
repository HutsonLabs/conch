//! Shared fixtures for the hut-core suites: throwaway directories, the
//! conformance suite's seeded repo, an isolated `$HOME`, and an event
//! recorder for the components that push (watch, lsp, pty).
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
use std::sync::{Arc, Condvar, Mutex, Once};
use std::time::{Duration, Instant};

use hut_core::EventSink;
use serde_json::Value;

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

/// The repo root of term.hut (for the seed script and the fixture stubs).
pub fn repo_root() -> PathBuf {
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

/// An `EventSink` that keeps every event, so a test can wait for one.
#[derive(Default)]
pub struct Recorder {
    events: Mutex<Vec<(String, Value)>>,
    arrived: Condvar,
}

impl Recorder {
    pub fn new() -> Arc<Recorder> {
        Arc::new(Recorder::default())
    }

    /// A sink feeding this recorder.
    pub fn sink(self: &Arc<Self>) -> Arc<dyn EventSink> {
        let me = self.clone();
        Arc::new(move |event: &str, payload: Value| {
            me.events.lock().unwrap().push((event.to_string(), payload));
            me.arrived.notify_all();
        })
    }

    /// Every event so far, in arrival order.
    pub fn all(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    /// The payloads of every `event` so far, in arrival order.
    pub fn named(&self, event: &str) -> Vec<Value> {
        self.all().into_iter().filter(|(e, _)| e == event).map(|(_, p)| p).collect()
    }

    /// The first `event` payload (already recorded or arriving within
    /// `timeout`) that `pred` accepts.
    pub fn wait_for(
        &self,
        event: &str,
        timeout: Duration,
        pred: impl Fn(&Value) -> bool,
    ) -> Option<Value> {
        let deadline = Instant::now() + timeout;
        let mut g = self.events.lock().unwrap();
        loop {
            if let Some((_, p)) = g.iter().find(|(e, p)| e == event && pred(p)) {
                return Some(p.clone());
            }
            let left = deadline.checked_duration_since(Instant::now())?;
            g = self.arrived.wait_timeout(g, left).unwrap().0;
        }
    }

    /// Forget everything recorded so far.
    pub fn clear(&self) {
        self.events.lock().unwrap().clear();
    }
}

/// Poll `f` every 50 ms until it's true or `timeout` passes.
pub fn eventually(timeout: Duration, f: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if f() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Is `pid` a running process? A zombie (exited, not yet reaped by its
/// parent) counts as gone.
pub fn alive(pid: u32) -> bool {
    if unsafe { libc::kill(pid as i32, 0) } != 0 {
        return false;
    }
    let out = Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output();
    match out {
        Ok(o) => {
            let stat = String::from_utf8_lossy(&o.stdout);
            let stat = stat.trim();
            !stat.is_empty() && !stat.starts_with('Z')
        }
        Err(_) => true,
    }
}

/// Write an executable script at `path`.
pub fn script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}
