// Where a daemon's files live, per identifier (Zed's `ServerPaths`).
//
// The state dir is `<data>/server_state/<id>/` holding `server.pid` and the
// three sockets, and the log is `<logs>/server-<id>.log`, where `<data>` is
// `~/Library/Application Support/term-hut` on macOS and
// `$XDG_DATA_HOME/term-hut` (default `~/.local/share/term-hut`) elsewhere, and
// `<logs>` is `~/Library/Logs/Conch` on macOS and `<data>/logs` elsewhere —
// Zed's `data_dir`/`logs_dir` split. (Releases through 26.12.15 logged to
// `~/Library/Logs/term-hut`, left as it is; a log has no reader to keep.)
//
// Unix socket paths are limited (104 bytes on macOS, 108 on Linux), so a long
// `$HOME` would make `bind` fail, and a data dir on a network filesystem (an
// NFS `$HOME`, or an `$XDG_DATA_HOME` on one) can't hold sockets or the pid
// file's lock reliably. In either case the state dir
// moves to `$XDG_RUNTIME_DIR/hut/<id>/` or, failing that,
// `/tmp/hut-<uid>/<id>/`. Those roots are shared places, so `prepare` creates
// them 0700 and refuses one that is a symlink or not owned by us. The
// identifier is encoded into a single path component, so an identifier like
// `peer/workspace` (Phase 7) or `..` can never escape the state root. An
// identifier whose encoding would not fit even under `/tmp/hut-<uid>` (a deep
// Phase 7 workspace path) is shortened to a readable prefix plus a hash of
// the whole identifier, so it still gets a daemon rather than one that can't
// bind.

use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// Longest socket path we will bind; leaves headroom under macOS's 104.
pub const MAX_SOCKET_PATH_LEN: usize = 100;

/// The longest of the three socket names (`stderr.sock` is as long).
const LONGEST_SOCKET: &str = "stdout.sock";

/// How much of an over-long encoded identifier a shortened name keeps, for
/// whoever lists the state root; the hash after it is what tells names apart.
const SHORT_NAME_PREFIX: usize = 32;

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
    /// The current process's `$HOME`, XDG variables, and uid. XDG variables
    /// that are empty or relative are ignored, as the XDG spec requires.
    pub fn from_process() -> Self {
        let xdg = |name| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
        Self {
            home: std::env::home_dir().unwrap_or_else(|| PathBuf::from("/")),
            xdg_data_home: xdg("XDG_DATA_HOME"),
            xdg_runtime_dir: xdg("XDG_RUNTIME_DIR"),
            uid: unsafe { libc::getuid() },
        }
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
    /// The shared fallback root (`$XDG_RUNTIME_DIR/hut` or `/tmp/hut-<uid>`)
    /// the state dir moved into, which `prepare` must vet; `None` for the
    /// default location under `<data>`.
    pub fallback_root: Option<PathBuf>,
}

impl ServerPaths {
    /// Plan the paths for `identifier` without touching the filesystem,
    /// taking the data dir to be local.
    pub fn resolve(env: &PathEnv, identifier: &str) -> Self {
        Self::resolve_with(env, identifier, false)
    }

    /// `resolve`, plus the one check that needs the filesystem: a data dir on
    /// a network filesystem also moves the state dir to the short path.
    pub fn resolve_on_host(env: &PathEnv, identifier: &str) -> Self {
        Self::resolve_with(env, identifier, is_network_fs(&nearest_existing(&data_dir(env))))
    }

    /// Plan the paths with the network-filesystem check's answer given, so
    /// the fallback can be planned (and tested) without a network mount.
    pub fn resolve_with(env: &PathEnv, identifier: &str, data_on_network_fs: bool) -> Self {
        let fits = |dir: &Path| dir.join(LONGEST_SOCKET).as_os_str().len() <= MAX_SOCKET_PATH_LEN;
        let tmp_root = PathBuf::from(format!("/tmp/hut-{}", env.uid));
        let mut name = encode_identifier(identifier);
        if !fits(&tmp_root.join(&name)) {
            name = shorten(&name, identifier, SHORT_NAME_PREFIX);
        }

        let default = data_dir(env).join("server_state").join(&name);
        let (state_dir, fallback_root) = if !data_on_network_fs && fits(&default) {
            (default, None)
        } else {
            let runtime = env.xdg_runtime_dir.as_ref().map(|r| r.join("hut")).filter(|root| fits(&root.join(&name)));
            let root = runtime.unwrap_or(tmp_root);
            (root.join(&name), Some(root))
        };
        Self {
            pid_file: state_dir.join("server.pid"),
            stdin_socket: state_dir.join("stdin.sock"),
            stdout_socket: state_dir.join("stdout.sock"),
            stderr_socket: state_dir.join("stderr.sock"),
            log_file: logs_dir(env).join(format!("server-{name}.log")),
            state_dir,
            fallback_root,
        }
    }

    /// Create the state and log dirs (0700), checking ownership of a shared
    /// fallback root.
    pub fn prepare(&self) -> std::io::Result<()> {
        match &self.fallback_root {
            None => {
                if let Some(parent) = self.state_dir.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                private_dir(&self.state_dir)?;
            }
            Some(root) => {
                // Only the root is created here, never its parent: the parent
                // is `/tmp` or the runtime dir the session manager made.
                private_dir(root)?;
                private_dir(&self.state_dir)?;
            }
        }
        if let Some(logs) = self.log_file.parent() {
            std::fs::create_dir_all(logs)?;
        }
        Ok(())
    }
}

/// Make `dir` exist as a real directory owned by us with mode 0700: create
/// it so, or vet and tighten an existing one. A symlink or another user's
/// directory is refused, never followed or used.
pub(crate) fn private_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let meta = std::fs::symlink_metadata(dir)?;
    let refuse = |why: &str| Err(std::io::Error::other(format!("{}: {why}", dir.display())));
    if meta.file_type().is_symlink() {
        return refuse("is a symlink");
    }
    if !meta.is_dir() {
        return refuse("is not a directory");
    }
    if meta.uid() != unsafe { libc::getuid() } {
        return refuse("is owned by another user");
    }
    // Also undoes the umask on a directory we just created.
    if meta.mode() & 0o777 != 0o700 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Encode an identifier as one path component. Letters, digits, `-`, `_`
/// and `.` are kept, so plain identifiers are used verbatim like Zed's;
/// every other byte (including `%` and `/`) becomes `%XX`. A leading `.` is
/// escaped too, so `.` and `..` can't name the directory itself or its
/// parent, and the empty identifier becomes a lone `%`, which no escape
/// produces. The encoding is injective: distinct identifiers never share a
/// daemon.
pub(crate) fn encode_identifier(identifier: &str) -> String {
    if identifier.is_empty() {
        return "%".into();
    }
    let mut out = String::with_capacity(identifier.len());
    for (i, b) in identifier.bytes().enumerate() {
        let keep = b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || (b == b'.' && i > 0);
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The name for an identifier whose encoding `encoded` is too long for any
/// socket path: its first `prefix` bytes (`SHORT_NAME_PREFIX` for a daemon), then `%h` and a 64-bit
/// FNV-1a hash of the whole identifier in hex. `encode_identifier` never
/// writes `%h` (its escapes are `%` and two uppercase hex digits), so a
/// shortened name can't collide with a plain one, and two shortened ones
/// only on a hash collision. FNV-1a because the name must be the same from
/// every build that looks for this daemon, which std's hasher doesn't promise.
pub(crate) fn shorten(encoded: &str, identifier: &str, prefix: usize) -> String {
    let hash = identifier
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    // The encoding is ASCII, so any byte offset is a char boundary.
    format!("{}%h{hash:016x}", &encoded[..encoded.len().min(prefix)])
}

/// `<data>`: the per-user term-hut data dir (see the module comment).
pub fn data_dir(env: &PathEnv) -> PathBuf {
    if cfg!(target_os = "macos") {
        env.home.join("Library/Application Support/term-hut")
    } else {
        env.xdg_data_home.clone().unwrap_or_else(|| env.home.join(".local/share")).join("term-hut")
    }
}

/// `<logs>`: where `server-<id>.log` lives (see the module comment).
pub fn logs_dir(env: &PathEnv) -> PathBuf {
    if cfg!(target_os = "macos") {
        env.home.join("Library/Logs/Conch")
    } else {
        data_dir(env).join("logs")
    }
}

/// `path`, or its closest ancestor that exists: the data dir may not have
/// been created yet, and it will be created on whatever filesystem that
/// ancestor is on.
pub(crate) fn nearest_existing(path: &Path) -> PathBuf {
    path.ancestors().find(|p| p.exists()).unwrap_or(Path::new("/")).to_path_buf()
}

/// Whether `path` is on NFS or SMB, where Unix sockets and `flock` can't be
/// trusted. Unknown (the path is missing, statfs fails) counts as local.
pub(crate) fn is_network_fs(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c_path.as_ptr(), &mut st) } != 0 {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let name = unsafe { std::ffi::CStr::from_ptr(st.f_fstypename.as_ptr()) };
        matches!(name.to_bytes(), b"nfs" | b"smbfs" | b"afpfs" | b"webdav")
    }
    #[cfg(not(target_os = "macos"))]
    {
        // NFS, SMB, CIFS, SMB2 superblock magics (statfs(2)).
        const NETWORK: [i64; 4] = [0x6969, 0x517B, 0xFF53_4D42, 0xFE53_4D42];
        NETWORK.contains(&(st.f_type as i64))
    }
}
