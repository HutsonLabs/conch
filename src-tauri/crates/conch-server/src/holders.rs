// Where shell holders (`conch-server hold`, see `hold`) live, and how anyone
// else finds, lists, reaps and starts them without speaking to a daemon.
//
// Holders outlive the daemon and the release that started them, so their
// dir belongs to no daemon version: `<data>/holders/` (`<data>` as in
// `paths`), never under `server_state/<id>/`. Each holder has two files
// there, named from its pane id:
// - `<name>.sock`, 0600, where it speaks holder protocol v1;
// - `<name>.lock`, a `pid_file` lock it holds for its whole life, so "live"
//   means "holds the lock", exactly as for the daemon. After the pid line it
//   holds a JSON `HolderRecord` (pane, pid, shell pid, version, cwd, argv,
//   start time, attached clients, last output), so `holders` listings and prune (which must skip any
//   version a live holder runs from) need no connection.
//
// As in `paths`, a data dir whose socket paths would be too long, or which
// sits on a network filesystem, moves to `$XDG_RUNTIME_DIR/hut/.holders` or
// `/tmp/hut-<uid>/.holders`. The leading `.` keeps it from ever meeting a
// daemon's state dir in the same root (identifiers' leading dots are
// escaped). The choice is made once per host, not per pane: a pane id too
// long for the budget is shortened like an identifier, so every holder of
// one user is in one dir and a lister reads one place.

use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::paths::{self, PathEnv, MAX_SOCKET_PATH_LEN};
use crate::pid_file;

/// Bytes a holder's file name (`<name>.sock`) may take; with the dir it must
/// fit `MAX_SOCKET_PATH_LEN`. Leaves `~/Library/Application Support/
/// term-hut/holders/` room on a typical macOS home.
const NAME_BUDGET: usize = 40;

/// What a shortened pane name keeps of the encoded id before its hash.
const SHORT_PANE_PREFIX: usize = 16;

/// How long `lookup` waits for a holder that holds its lock to finish
/// writing its record (it does so right after starting the shell).
const RECORD_WAIT: Duration = Duration::from_millis(500);

/// How long `spawn` waits for a new holder to be ready.
const SPAWN_TIMEOUT: Duration = Duration::from_secs(5);

// The record and the "already held" exit code are hut_proto::holders', so an
// app without this crate (the phone's) reads a host's listing the same way.
pub use hut_proto::holders::{HolderRecord, EXIT_PANE_HELD};

/// The holders dir in use on this host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HoldersDir {
    pub dir: PathBuf,
    /// The shared fallback root (`$XDG_RUNTIME_DIR/hut` or `/tmp/hut-<uid>`)
    /// the dir moved into, which `prepare` must vet; `None` otherwise.
    pub fallback_root: Option<PathBuf>,
}


/// The name of the program in the foreground of `shell_pid`'s terminal:
/// the leader of the terminal's foreground process group, which is the
/// shell itself at its prompt. None where the OS won't say (no such
/// process, no terminal, another user's).
#[cfg(target_os = "macos")]
pub fn foreground(shell_pid: u32) -> Option<String> {
    fn bsdinfo(pid: u32) -> Option<libc::proc_bsdinfo> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let got = unsafe {
            libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        (got == size).then_some(info)
    }
    let tpgid = bsdinfo(shell_pid)?.e_tpgid;
    if tpgid == 0 {
        return None;
    }
    let fg = bsdinfo(tpgid)?;
    // pbi_name is the longer name; pbi_comm the 16-byte one.
    let name = if fg.pbi_name[0] != 0 { &fg.pbi_name[..] } else { &fg.pbi_comm[..] };
    let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) };
    Some(name.to_string_lossy().into_owned()).filter(|n| !n.is_empty())
}

/// As on macOS, from `/proc`: the stat line's `tpgid` (the 8th field, the
/// 6th after the parenthesised name), then that process's `comm`.
#[cfg(not(target_os = "macos"))]
pub fn foreground(shell_pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let after = &stat[stat.rfind(')')? + 1..];
    let tpgid: i64 = after.split_whitespace().nth(5)?.parse().ok()?;
    if tpgid <= 0 {
        return None;
    }
    let comm = std::fs::read_to_string(format!("/proc/{tpgid}/comm")).ok()?;
    Some(comm.trim_end().to_string()).filter(|n| !n.is_empty())
}

/// `pid`'s parent, where the OS says (macOS: proc_pidinfo; elsewhere /proc).
pub fn parent_of(pid: u32) -> Option<u32> {
    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let got = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
        (got == size).then_some(info.pbi_ppid)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        stat[stat.rfind(')')? + 1..].split_whitespace().nth(1)?.parse().ok()
    }
}

/// `pid` and every process above it, up to (not including) pid 1: whose
/// descendant a process is. A process started by a pane's shell has that
/// shell here; one that only inherited the pane's id in its environment (a
/// daemon a pane started, a background job) does not.
pub fn ancestry(pid: u32) -> Vec<u32> {
    let mut out = vec![pid];
    let mut at = pid;
    while let Some(up) = parent_of(at).filter(|p| *p > 1 && !out.contains(p)) {
        out.push(up);
        at = up;
        if out.len() > 256 {
            break;
        }
    }
    out
}

/// The terminal `shell_pid` is in (its controlling terminal, the pane's
/// PTY): where a write shows as the pane's own output, as a program in it
/// printing (`conch status`'s OSC 7501). Only while `shell_pid` is still
/// `holder_pid`'s child: a shell that exited (a lingering holder) and a pid
/// since reused by some other process's are no pane's, and their terminal
/// is never written. None where the OS won't say.
#[cfg(target_os = "macos")]
pub fn tty_of(shell_pid: u32, holder_pid: u32) -> Option<PathBuf> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let got = unsafe { libc::proc_pidinfo(shell_pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
    if got != size || info.pbi_ppid != holder_pid || info.e_tdev == u32::MAX || info.e_tdev == 0 {
        return None;
    }
    // devname answers from a static buffer.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let name = unsafe { libc::devname(info.e_tdev as libc::dev_t, libc::S_IFCHR) };
    if name.is_null() {
        return None;
    }
    let name = unsafe { std::ffi::CStr::from_ptr(name) }.to_string_lossy().into_owned();
    (!name.is_empty() && !name.starts_with('?')).then(|| PathBuf::from("/dev").join(name))
}

/// As on macOS, from `/proc`: the shell's own tty fds, else its stat
/// line's `tty_nr` (the 7th field, the 5th after the parenthesised name)
/// for a Unix 98 pty (majors 136–143).
#[cfg(not(target_os = "macos"))]
pub fn tty_of(shell_pid: u32, holder_pid: u32) -> Option<PathBuf> {
    let stat = std::fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let after = &stat[stat.rfind(')')? + 1..];
    // After the name: state, ppid, pgrp, session, tty_nr.
    let ppid: u32 = after.split_whitespace().nth(1)?.parse().ok()?;
    if ppid != holder_pid {
        return None;
    }
    for fd in 0..3 {
        if let Ok(p) = std::fs::read_link(format!("/proc/{shell_pid}/fd/{fd}")) {
            let s = p.to_string_lossy();
            if s.starts_with("/dev/pts/") || s.starts_with("/dev/tty") {
                return Some(p);
            }
        }
    }
    let tty: u64 = after.split_whitespace().nth(4)?.parse().ok()?;
    let major = (tty >> 8) & 0xfff;
    let minor = (tty & 0xff) | ((tty >> 12) & 0xfff00);
    (136..=143).contains(&major).then(|| PathBuf::from(format!("/dev/pts/{}", (major - 136) * 256 + minor)))
}

/// The holders dir for this process's environment.
pub fn holders_dir() -> HoldersDir {
    HoldersDir::resolve_on_host(&PathEnv::from_process())
}

impl HoldersDir {
    /// A holders dir at an explicit path (tests, and `hold --dir`).
    pub fn at(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into(), fallback_root: None }
    }

    /// `resolve_with`, asking the filesystem whether the data dir is on a
    /// network mount.
    pub fn resolve_on_host(env: &PathEnv) -> Self {
        let data = paths::data_dir(env);
        Self::resolve_with(env, paths::is_network_fs(&paths::nearest_existing(&data)))
    }

    /// Plan the dir without touching the filesystem (see the module comment).
    pub fn resolve_with(env: &PathEnv, data_on_network_fs: bool) -> Self {
        let fits = |dir: &Path| dir.as_os_str().len() + 1 + NAME_BUDGET <= MAX_SOCKET_PATH_LEN;
        let default = paths::data_dir(env).join("holders");
        if !data_on_network_fs && fits(&default) {
            return Self { dir: default, fallback_root: None };
        }
        let runtime = env.xdg_runtime_dir.as_ref().map(|r| r.join("hut")).filter(|root| fits(&root.join(".holders")));
        let root = runtime.unwrap_or_else(|| PathBuf::from(format!("/tmp/hut-{}", env.uid)));
        Self { dir: root.join(".holders"), fallback_root: Some(root) }
    }

    /// Create the dir (0700), vetting a shared fallback root.
    pub fn prepare(&self) -> std::io::Result<()> {
        match &self.fallback_root {
            None => {
                if let Some(parent) = self.dir.parent() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            Some(root) => paths::private_dir(root)?,
        }
        paths::private_dir(&self.dir)
    }

    /// Where project layouts live (`hut_core::layout::Store`): beside the
    /// holders, so they too belong to no daemon version, `layouts` next to
    /// `holders` and `.layouts` next to a fallback's `.holders`.
    pub fn layouts_dir(&self) -> PathBuf {
        self.beside("layouts")
    }

    /// Where the panes' Claude Code mods listen (`mods`), beside the holders
    /// likewise. Never longer than the holders' own path, so its sockets fit.
    pub fn mods_dir(&self) -> PathBuf {
        self.beside("mods")
    }

    fn beside(&self, name: &str) -> PathBuf {
        let hidden = self.dir.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'));
        self.dir.with_file_name(if hidden { format!(".{name}") } else { name.to_string() })
    }

    /// Create [`HoldersDir::layouts_dir`] (0700), vetting a shared fallback
    /// root as [`HoldersDir::prepare`] does.
    pub fn prepare_layouts(&self) -> std::io::Result<PathBuf> {
        self.prepare_beside(self.layouts_dir())
    }

    /// Create [`HoldersDir::mods_dir`], as [`HoldersDir::prepare_layouts`]
    /// does its own.
    pub fn prepare_mods(&self) -> std::io::Result<PathBuf> {
        self.prepare_beside(self.mods_dir())
    }

    fn prepare_beside(&self, dir: PathBuf) -> std::io::Result<PathBuf> {
        match &self.fallback_root {
            None => {
                if let Some(parent) = dir.parent() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            Some(root) => paths::private_dir(root)?,
        }
        paths::private_dir(&dir)?;
        Ok(dir)
    }

    /// The socket of `pane`'s holder.
    pub fn socket(&self, pane: &str) -> PathBuf {
        self.dir.join(format!("{}.sock", file_name(pane)))
    }

    /// The lock (pid + record) file of `pane`'s holder.
    pub fn lock_file(&self, pane: &str) -> PathBuf {
        self.dir.join(format!("{}.lock", file_name(pane)))
    }

    /// The live holder for `pane`, if any.
    pub fn lookup(&self, pane: &str) -> std::io::Result<Option<HolderRecord>> {
        self.read_lock(&self.lock_file(pane))
    }

    /// Every live holder in the dir. One whose record can't be read (it is
    /// mid-start, or not ours) is left out rather than failing the list.
    pub fn list(&self) -> std::io::Result<Vec<HolderRecord>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "lock") {
                if let Ok(Some(mut rec)) = self.read_lock(&path) {
                    rec.foreground = foreground(rec.shell_pid);
                    out.push(rec);
                }
            }
        }
        out.sort_by(|a, b| a.started.cmp(&b.started).then_with(|| a.pane.cmp(&b.pane)));
        Ok(out)
    }

    /// Remove dead holders' files: every lock nobody holds (taken first, so
    /// a holder starting for that pane waits rather than losing its new
    /// socket) and its socket, and every socket with no lock beside it that
    /// nothing answers on. Returns how many holders' files went.
    pub fn reap_stale(&self) -> std::io::Result<usize> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        let mut reaped = 0;
        for entry in entries.flatten() {
            let path = entry.path();
            match path.extension().and_then(|e| e.to_str()) {
                Some("lock") => {
                    let Ok(file) = OpenOptions::new().read(true).open(&path) else {
                        continue;
                    };
                    if pid_file::flock(&file, libc::LOCK_EX | libc::LOCK_NB) && pid_file::same_file(&file, &path) {
                        let _ = std::fs::remove_file(path.with_extension("sock"));
                        let _ = std::fs::remove_file(&path);
                        reaped += 1;
                    }
                }
                Some("sock") if !path.with_extension("lock").exists() && UnixStream::connect(&path).is_err() => {
                    let _ = std::fs::remove_file(&path);
                    reaped += 1;
                }
                _ => {}
            }
        }
        Ok(reaped)
    }

    fn read_lock(&self, lock: &Path) -> std::io::Result<Option<HolderRecord>> {
        let Some(pid) = pid_file::holder(lock)? else {
            return Ok(None);
        };
        let deadline = Instant::now() + RECORD_WAIT;
        loop {
            let mut text = String::new();
            File::open(lock)?.read_to_string(&mut text)?;
            let rec = text.split_once('\n').and_then(|(_, json)| serde_json::from_str::<HolderRecord>(json).ok());
            if let Some(mut rec) = rec.filter(|r| r.pid == pid) {
                rec.socket = self.socket(&rec.pane);
                return Ok(Some(rec));
            }
            if Instant::now() >= deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("{} is held by {pid} but has no holder record", lock.display()),
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// A pane id as a file name: encoded like a daemon identifier, and
/// shortened (prefix + hash) past `NAME_BUDGET`.
fn file_name(pane: &str) -> String {
    let name = paths::encode_identifier(pane);
    if name.len() + ".sock".len() <= NAME_BUDGET {
        name
    } else {
        paths::shorten(&name, pane, SHORT_PANE_PREFIX)
    }
}

/// What to start a holder with.
#[derive(Debug, Clone)]
pub struct SpawnOpts {
    pub pane: String,
    pub cwd: PathBuf,
    /// Extra environment for the shell, over the spawner's own.
    pub env: Vec<(String, String)>,
    /// The shell's argv; empty means `$SHELL` (or `/bin/sh`).
    pub argv: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    /// Output buffer bytes; `None` is the holder's default.
    pub buffer: Option<usize>,
    /// How long the holder stays after its shell exits; `None` is the
    /// default.
    pub linger: Option<Duration>,
    /// Integrate the login shell `argv` names (`hold --shell-integration`,
    /// `hold::integrate`): what a remote pane gets with the app's
    /// `shellIntegration` setting on.
    pub shell_integration: bool,
}

impl SpawnOpts {
    /// The `hold` arguments these options make, `--dir` included.
    pub fn args(&self, dir: &HoldersDir) -> Vec<String> {
        let mut a = vec![
            "hold".into(),
            "--pane".into(),
            self.pane.clone(),
            "--cwd".into(),
            self.cwd.to_string_lossy().into_owned(),
            "--cols".into(),
            self.cols.to_string(),
            "--rows".into(),
            self.rows.to_string(),
            "--dir".into(),
            dir.dir.to_string_lossy().into_owned(),
        ];
        for (k, v) in &self.env {
            a.push("--env".into());
            a.push(format!("{k}={v}"));
        }
        if let Some(b) = self.buffer {
            a.extend(["--buffer".into(), b.to_string()]);
        }
        if let Some(l) = self.linger {
            a.extend(["--linger-ms".into(), l.as_millis().to_string()]);
        }
        if self.shell_integration {
            a.push("--shell-integration".into());
        }
        a.push("--".into());
        a.extend(self.argv.iter().cloned());
        a
    }
}

/// Start a holder for `opts` in `dir` from this server (term.rs, ctl.rs):
/// from [`hold_exe`], through the [`crate::disclaim`] trampoline on a Mac.
/// `fallback` is the binary to hold with when there is no signed holder,
/// this one when None.
pub fn spawn(dir: &HoldersDir, opts: &SpawnOpts, fallback: Option<PathBuf>) -> std::io::Result<HolderRecord> {
    let me = std::env::current_exe();
    let fallback = match fallback {
        Some(f) => f,
        None => me.as_ref().map_err(|e| std::io::Error::new(e.kind(), e.to_string()))?.clone(),
    };
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from);
    let exe = hold_exe(home.as_deref(), &fallback);
    match me {
        Ok(me) if cfg!(target_os = "macos") => {
            let mut cmd = Command::new(me);
            cmd.arg(crate::disclaim::ARG).arg(&exe).args(opts.args(dir));
            match spawn_cmd(cmd, dir, opts) {
                // This server's binary was pruned from under it: start the
                // holder undisclaimed rather than not at all.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => spawn_with(&exe, dir, opts),
                r => r,
            }
        }
        _ => spawn_with(&exe, dir, opts),
    }
}

/// Where Conch on a Mac installs its Developer ID-signed holder
/// (the app's holders.rs `signed_hold_bin`): one path for every version.
pub fn signed_hold_bin(home: &Path) -> PathBuf {
    hut_core::app_dir::under(home).join("bin/hold")
}

/// The binary to start holders from: on a Mac, the app's signed holder
/// when it is there and is this server's version — the identity macOS
/// keeps Local Network and Full Disk Access grants for, which this
/// server's ad-hoc signed binary never keeps (disclaim.rs) — and
/// `fallback` otherwise.
pub fn hold_exe(home: Option<&Path>, fallback: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        if let Some(signed) = home.map(signed_hold_bin) {
            if signed.is_file() && reports_version(&signed, env!("CARGO_PKG_VERSION")) {
                return signed;
            }
        }
    }
    fallback.to_path_buf()
}

/// Whether `exe version` prints `want`.
fn reports_version(exe: &Path, want: &str) -> bool {
    Command::new(exe)
        .arg("version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == want)
}

/// Start `exe hold …` detached (stdio null; the holder makes its own
/// session) and wait until it holds its lock, has written its record and
/// is listening. The child is reaped on a thread of ours, so a holder that
/// exits while we live leaves no zombie. A pane that already has a live
/// holder is `AlreadyExists`.
pub fn spawn_with(exe: &Path, dir: &HoldersDir, opts: &SpawnOpts) -> std::io::Result<HolderRecord> {
    let mut cmd = Command::new(exe);
    cmd.args(opts.args(dir));
    spawn_cmd(cmd, dir, opts)
}

/// spawn_with for a prepared `cmd` that ends up as the holder in the same
/// pid (a direct `hold`, or the disclaim trampoline that execs one).
fn spawn_cmd(mut cmd: Command, dir: &HoldersDir, opts: &SpawnOpts) -> std::io::Result<HolderRecord> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let pid = child.id();
    let deadline = Instant::now() + SPAWN_TIMEOUT;
    let result = loop {
        if let Ok(Some(rec)) = dir.lookup(&opts.pane) {
            if rec.pid == pid && rec.socket.exists() {
                break Ok(rec);
            }
        }
        if let Some(status) = child.try_wait()? {
            break Err(if status.code() == Some(EXIT_PANE_HELD.into()) {
                std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!("pane {} already has a holder", opts.pane),
                )
            } else {
                std::io::Error::other(format!("holder for {} exited before it was ready ({status})", opts.pane))
            });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("holder for {} not ready within {SPAWN_TIMEOUT:?}", opts.pane),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    std::thread::spawn(move || child.wait());
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holders_start_from_the_signed_hold_only_when_it_is_this_version() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let fallback = Path::new("/usr/bin/false");
        // No signed hold: the fallback.
        assert_eq!(hold_exe(Some(home.path()), fallback), fallback);
        let signed = signed_hold_bin(home.path());
        std::fs::create_dir_all(signed.parent().unwrap()).unwrap();
        let write = |version: &str| {
            std::fs::write(&signed, format!("#!/bin/sh\necho {version}\n")).unwrap();
            std::fs::set_permissions(&signed, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // Another version's hold: the fallback.
        write("0.0.1");
        assert_eq!(hold_exe(Some(home.path()), fallback), fallback);
        // This version's: the signed hold on a Mac, never elsewhere.
        write(env!("CARGO_PKG_VERSION"));
        let want = if cfg!(target_os = "macos") { signed.clone() } else { fallback.to_path_buf() };
        assert_eq!(hold_exe(Some(home.path()), fallback), want);
        assert_eq!(hold_exe(None, fallback), fallback);
    }

    fn env(home: &str) -> PathEnv {
        PathEnv { home: home.into(), xdg_data_home: None, xdg_runtime_dir: None, uid: 501 }
    }

    #[test]
    fn holders_dir_is_beside_server_state_not_under_it() {
        let d = HoldersDir::resolve_with(&env("/home/u"), false);
        assert_eq!(d.dir, paths::data_dir(&env("/home/u")).join("holders"));
        assert_eq!(d.fallback_root, None);
    }

    #[test]
    fn holders_dir_falls_back_for_long_homes_and_network_fs() {
        let long = format!("/home/{}", "h".repeat(80));
        let d = HoldersDir::resolve_with(&env(&long), false);
        assert_eq!(d.dir, PathBuf::from("/tmp/hut-501/.holders"));
        let mut e = env("/home/u");
        e.xdg_runtime_dir = Some("/run/user/501".into());
        let d = HoldersDir::resolve_with(&e, true);
        assert_eq!(d.dir, PathBuf::from("/run/user/501/hut/.holders"));
        assert_eq!(d.fallback_root, Some(PathBuf::from("/run/user/501/hut")));
    }

    #[test]
    fn layouts_sit_beside_the_holders_wherever_they_are() {
        let d = HoldersDir::resolve_with(&env("/home/u"), false);
        assert_eq!(d.layouts_dir(), paths::data_dir(&env("/home/u")).join("layouts"));
        let long = format!("/home/{}", "h".repeat(80));
        let d = HoldersDir::resolve_with(&env(&long), false);
        assert_eq!(d.layouts_dir(), PathBuf::from("/tmp/hut-501/.layouts"));
    }

    #[test]
    fn holders_file_names_fit_and_stay_distinct() {
        let d = HoldersDir::at("/x");
        assert_eq!(d.socket("p1"), PathBuf::from("/x/p1.sock"));
        assert_eq!(d.socket("a/b"), PathBuf::from("/x/a%2Fb.sock"));
        let long_a = "p".repeat(60) + "a";
        let long_b = "p".repeat(60) + "b";
        let (a, b) = (file_name(&long_a), file_name(&long_b));
        assert!(a.len() + 5 <= NAME_BUDGET && b.len() + 5 <= NAME_BUDGET);
        assert_ne!(a, b);
    }
}
