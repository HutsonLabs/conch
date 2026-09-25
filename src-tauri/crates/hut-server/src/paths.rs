// Where a daemon's files live, per identifier (Zed's `ServerPaths`).
//
// The state dir is `<data>/server_state/<id>/` holding `server.pid` and the
// three sockets, and the log is `<logs>/server-<id>.log`, where `<data>` is
// `~/Library/Application Support/term-hut` on macOS and
// `$XDG_DATA_HOME/term-hut` (default `~/.local/share/term-hut`) elsewhere, and
// `<logs>` is `~/Library/Logs/term-hut` on macOS and `<data>/logs` elsewhere —
// Zed's `data_dir`/`logs_dir` split.
//
// Unix socket paths are limited (104 bytes on macOS, 108 on Linux), so a long
// `$HOME` would make `bind` fail. When the longest socket path would exceed
// `MAX_SOCKET_PATH_LEN`, the state dir moves to `$XDG_RUNTIME_DIR/hut/<id>/`
// or, failing that, `/tmp/hut-<uid>/<id>/`. Those roots are shared places, so
// `prepare` creates them 0700 and refuses one that is a symlink or not owned
// by us. The identifier is encoded into a single path component, so an
// identifier like `peer/workspace` (Phase 7) or `..` can never escape the
// state root.

use std::path::PathBuf;

/// Longest socket path we will bind; leaves headroom under macOS's 104.
pub const MAX_SOCKET_PATH_LEN: usize = 100;

/// The parts of the environment path planning depends on, captured once so
/// `ServerPaths::resolve` is pure.
#[derive(Debug, Clone)]
pub struct PathEnv {
    pub home: PathBuf,
    pub xdg_data_home: Option<PathBuf>,
    pub xdg_runtime_dir: Option<PathBuf>,
    pub uid: u32,
}

impl PathEnv {
    /// The current process's `$HOME`, XDG variables, and uid.
    pub fn from_process() -> Self {
        todo!("C2.x: capture path env")
    }
}

/// Every file a daemon for one identifier uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerPaths {
    pub state_dir: PathBuf,
    pub pid_file: PathBuf,
    pub stdin_socket: PathBuf,
    pub stdout_socket: PathBuf,
    pub stderr_socket: PathBuf,
    pub log_file: PathBuf,
}

impl ServerPaths {
    /// Plan the paths for `identifier` without touching the filesystem.
    pub fn resolve(env: &PathEnv, identifier: &str) -> Self {
        let _ = (env, identifier);
        todo!("C2.x: resolve server paths")
    }

    /// Create the state and log dirs (0700), checking ownership of a shared
    /// fallback root.
    pub fn prepare(&self) -> std::io::Result<()> {
        todo!("C2.10: prepare state dir")
    }
}

/// `<data>`: the per-user term-hut data dir (see the module comment).
pub fn data_dir(env: &PathEnv) -> PathBuf {
    let _ = env;
    todo!("C2.x: data dir")
}

/// `<logs>`: where `server-<id>.log` lives (see the module comment).
pub fn logs_dir(env: &PathEnv) -> PathBuf {
    let _ = env;
    todo!("C2.x: logs dir")
}
