//! Temp homes and the real `conch-server` binary for `MemTransport` tests.
//!
//! `MemTransport` runs `conch-server proxy` as a child process (see
//! `hut_client::mem` for why the daemon can't run in-process), so these
//! tests need the binary. Cargo only exposes `CARGO_BIN_EXE_*` to the
//! package that owns the binary, so `server_bin` builds it with the same
//! cargo, profile, and target dir as this test and returns its path.
//!
//! Homes live under `/tmp` (macOS's `$TMPDIR` is long enough to push socket
//! paths past the daemon's fallback threshold). Dropping a `MemHome` kills
//! the daemon its pid file names, so a failing test leaks nothing; the
//! daemon's idle timeout is also cut to 20 s as a second line.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use hut_client::MemTransport;
use conch_server::paths::{PathEnv, ServerPaths};

use super::faulty::DaemonControl;

/// Idle timeout for test daemons, so a leaked one dies on its own.
pub const TEST_IDLE_MS: &str = "20000";

/// The `conch-server` binary, built once per test process.
pub fn server_bin() -> PathBuf {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        // <target>/<profile>/deps/<test-binary>
        let exe = std::env::current_exe().expect("current_exe");
        let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>").to_path_buf();
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let mut cmd = Command::new(cargo);
        cmd.args(["build", "--quiet", "-p", "conch-server", "--bin", "conch-server"])
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .env("CARGO_TARGET_DIR", profile_dir.parent().expect("target dir"));
        if profile_dir.file_name().is_some_and(|n| n == "release") {
            cmd.arg("--release");
        }
        let status = cmd.status().expect("run cargo build -p conch-server");
        assert!(status.success(), "building conch-server failed");
        let bin = profile_dir.join("conch-server");
        assert!(bin.exists(), "no conch-server at {}", bin.display());
        bin
    })
    .clone()
}

/// An isolated `$HOME` for one test's daemons.
pub struct MemHome {
    dir: tempfile::TempDir,
}

impl MemHome {
    pub fn new() -> Self {
        Self { dir: tempfile::Builder::new().prefix("hc").tempdir_in("/tmp").expect("temp home") }
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    /// A `MemTransport` for `identifier` in this home.
    pub fn transport(&self, identifier: &str) -> MemTransport {
        MemTransport::new(server_bin(), self.path().to_path_buf(), identifier)
            .with_env("CONCH_SERVER_IDLE_MS", TEST_IDLE_MS)
    }

    /// Where the daemon for `identifier` keeps its pid file.
    pub fn pid_file(&self, identifier: &str) -> PathBuf {
        let env = PathEnv { home: self.path().to_path_buf(), xdg_data_home: None, xdg_runtime_dir: None, uid: unsafe { libc::getuid() } };
        ServerPaths::resolve_on_host(&env, identifier).pid_file
    }

    /// The pid of the daemon for `identifier`, if its pid file names one.
    pub fn daemon_pid(&self, identifier: &str) -> Option<i32> {
        std::fs::read_to_string(self.pid_file(identifier)).ok()?.trim().parse().ok()
    }
}

impl Drop for MemHome {
    fn drop(&mut self) {
        for pid_file in find_named(self.path(), "server.pid") {
            if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|p| p.trim().parse::<i32>().ok()) {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
    }
}

fn find_named(root: &Path, name: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() => stack.push(path),
                Ok(_) if entry.file_name() == name => found.push(path),
                _ => {}
            }
        }
    }
    found
}

/// A `MemTransport` whose daemon a `FaultyTransport` can kill with -9.
pub struct MemDaemon {
    pub transport: MemTransport,
    pub pid_file: PathBuf,
}

impl MemDaemon {
    pub fn new(home: &MemHome, identifier: &str) -> Self {
        Self { transport: home.transport(identifier), pid_file: home.pid_file(identifier) }
    }
}

impl DaemonControl for MemDaemon {
    fn kill_daemon(&self) {
        let pid: i32 = std::fs::read_to_string(&self.pid_file)
            .expect("the daemon's pid file")
            .trim()
            .parse()
            .expect("a pid");
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
}

impl hut_client::Transport for MemDaemon {
    fn connect(
        &self,
        reconnect: bool,
        status: hut_client::StatusSink,
    ) -> hut_client::transport::BoxFuture<'_, Result<hut_client::Connection, hut_proto::RemoteError>> {
        self.transport.connect(reconnect, status)
    }

    fn connect_attempt(
        &self,
        attempt: hut_client::Attempt,
        status: hut_client::StatusSink,
    ) -> hut_client::transport::BoxFuture<'_, Result<hut_client::Connection, hut_proto::RemoteError>> {
        self.transport.connect_attempt(attempt, status)
    }
}
