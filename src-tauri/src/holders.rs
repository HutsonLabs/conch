//! Local panes held by shell holders: the pane seam's (panes.rs) backend on
//! this machine (#42), and since #52 the only one.
//!
//! A holder (`conch-server hold`, conch_server::hold) owns one shell's PTY,
//! numbers and keeps its output, keeps its screen, and serves holder
//! protocol v1 on a socket in the holders dir until the shell exits. It is
//! in its own session, so it outlives the app; the app attaches to it rather
//! than running it:
//!
//! * The holder runs from a copy outside the app, made on the first holder
//!   spawn of a launch, so an update that replaces the app never pulls the
//!   file out from under a live shell (a replaced copy keeps its inode).
//!   Holders are their shells' TCC responsible process (the trampoline
//!   below), so what macOS grants (Full Disk Access, Local Network) is
//!   granted to the holder, and the copy's identity has to survive updates:
//!   - A macOS release bundles `Contents/Helpers/hold` (scripts/release.sh):
//!     conch-server, whose `hold` is this app's, Developer ID-signed with the
//!     fixed identifier (release.sh's `HOLD_ID`). It is copied as it is to
//!     `~/.term-hut/bin/hold`, one path for every version, and TCC knows it
//!     by identifier and team, so a grant made once outlives every update.
//!   - Anywhere else (a dev build, Linux) it is this app's own binary in
//!     `hold` mode (lib.rs run, the way `osc-tap` and `hook` are), copied to
//!     `~/.term-hut/bin/hold-<version>`. On macOS that copy is re-signed ad
//!     hoc (resign_copy): outside the bundle the release signature is
//!     invalid and the kernel kills it. An ad-hoc identity is the build's
//!     hash, so grants to it last one build; a dev build never touches the
//!     release's `hold`.
//!
//!   It starts through the `__disclaim` trampoline (disclaim.rs), so
//!   the shell's privacy prompts name the tool, not term.hut; under Flatpak
//!   through `flatpak-spawn --host` (hostspawn.rs), with no `--watch-bus`:
//!   the holder must outlive the sandbox that started it.
//! * Attaching is in-process: no PTY of ours, no client process. The app
//!   connects to the holder's socket ([`Attachment`]) and turns its replies
//!   into the same `pty://output/<term_id>` bytes a PTY reader emits, so the
//!   page cannot tell the backends apart. A tab's xterm is reset on every
//!   spawn (terminals.js spawn), so a spawn attaches from the holder's
//!   `Snapshot`, which paints the screen as it is now, and then from the
//!   snapshot's seq on. A connection lost while the tab lives (a holder hangs
//!   up a reader too far behind) is re-attached from the last seq painted, a
//!   `Gap` falling back to a Snapshot repaint.
//! * Size: the most recent client sets it (#55, ui/src/resizePolicy.js).
//!   Attaching sizes the holder to the tab, as tmux's `window-size latest`
//!   did; after that only the page's pty_resize does: a re-attach after a
//!   lost connection doesn't. Holder v1 says nothing when another client
//!   (another app's attachment, the term cap, `conch-server attach`) resizes
//!   it, so after output the attachment asks its `Info`
//!   (`hut_proto::term::SizeWatch`); the size, when it is news, and each of
//!   our own resizes go to the page as `pty://size/<term_id>`.
//! * Program status (OSC 7501, #61): the holder keeps the pane's records in
//!   its record (conch_server::hold), written before the output that changed
//!   them. The attachment reads the record when it starts and whenever an
//!   `Info` it asked after output comes back, and tells the page
//!   (`pty://status/<term_id>`) when the records differ from what it last
//!   told.
//! * Shell integration (OSC 133/7) is the plain shell's (shells::plain_launch),
//!   handed to the holder as the shell's argv and environment.
//! * Discovery is the holders dir (conch_server::holders): an app restart lists
//!   the live holders, the page keeps the panes whose ids it saved, and each
//!   re-attaches with an ordinary pty_spawn. A holder does not know which
//!   project its pane is in, so the app keeps that beside it, one small file
//!   per pane under `~/.term-hut/panes/`.
//!
//! * A pane made before the upgrade to holders, still in the old server, is
//!   legacy (legacy_tmux.rs): listing carries those beside the holders, and
//!   a pane with no holder but a legacy window is attached and stopped
//!   there. A pane with neither gets a holder.
//!
//! Remote panes are remote::holders' (#43): the same holders on an SSH
//! host, started and attached over the workspace's own SSH connection.

use std::ffi::OsString;
use std::io;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use hut_proto::hold::{read_frame, write_frame, HoldError, Reply, Request, HOLD_PROTO};
use hut_proto::install::prune_unused;
use hut_proto::program_status::StatusRecord;
use hut_proto::term::{Ask, SizeWatch};
use conch_server::holders::{HolderRecord, HoldersDir, SpawnOpts, EXIT_PANE_HELD};
use hut_core::pane_io::{OrderedWriter, INPUT_LIMITS};

use crate::panes::{session_row, LocalAttach, LocalPane, PaneBackend, PaneSession, RemoteAttach, RemotePane};
use crate::ssh::{SshConn, SshManager};
use crate::PtyGrid;

/// argv[1] that makes this binary a holder (lib.rs run).
pub const SUBCOMMAND: &str = "hold";

/// How long a new holder has to come up.
const SPAWN_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a holder has to answer `Hello`.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

/// The largest `Write` frame: a paste is cut into these.
const WRITE_CHUNK: usize = 64 * 1024;

/// Tries at re-attaching a connection that was lost while the tab lives.
const REATTACH_TRIES: u32 = 3;

/// Between the SIGHUP that stops a pane and the SIGKILL for a shell that
/// ignored it.
const KILL_GRACE: Duration = Duration::from_secs(3);

/// Painted before a Snapshot's screen: out of the alternate screen, then a
/// full erase, which the page's session panes (scrollOnEraseInDisplay)
/// scroll into the scrollback rather than lose. Whatever was above (the Tier-1 preamble on a restart, the old
/// screen after a gap) stays readable there.
const REPAINT: &[u8] = b"\x1b[?1049l\x1b[H\x1b[2J";

// --- Hold mode ---------------------------------------------------------------

/// `term-hut hold …`: conch-server's `hold` flags, which
/// conch_server::holders::SpawnOpts::args writes.
#[derive(clap::Parser)]
#[command(name = "hold", no_binary_name = true)]
struct HoldCli {
    #[arg(long)]
    pane: String,
    #[arg(long)]
    cwd: PathBuf,
    #[arg(long = "env", value_parser = parse_env)]
    env: Vec<(OsString, OsString)>,
    #[arg(long, default_value_t = 80)]
    cols: u16,
    #[arg(long, default_value_t = 24)]
    rows: u16,
    #[arg(long, default_value_t = conch_server::hold::DEFAULT_BUFFER)]
    buffer: usize,
    #[arg(long, default_value_t = conch_server::hold::DEFAULT_LINGER.as_millis() as u64)]
    linger_ms: u64,
    #[arg(long)]
    dir: Option<PathBuf>,
    #[arg(long)]
    shell_integration: bool,
    #[arg(last = true)]
    argv: Vec<OsString>,
}

/// `K=V` for `--env`.
fn parse_env(s: &str) -> Result<(OsString, OsString), String> {
    match s.split_once('=') {
        Some((k, v)) if !k.is_empty() => Ok((k.into(), v.into())),
        _ => Err(format!("expected K=V, got {s:?}")),
    }
}

/// Run as a holder: `args` are what follows `hold`. Returns the process
/// exit code (conch_server::hold::run's: 0, `EXIT_PANE_HELD`, or 1).
pub fn hold_main(args: Vec<OsString>) -> i32 {
    use clap::Parser;
    let cli = match HoldCli::try_parse_from(args) {
        Ok(c) => c,
        Err(e) => {
            let _ = e.print();
            return 64;
        }
    };
    let code = conch_server::hold::run(conch_server::hold::HoldArgs {
        pane: cli.pane,
        cwd: cli.cwd,
        env: cli.env,
        argv: cli.argv,
        cols: cli.cols,
        rows: cli.rows,
        buffer: cli.buffer,
        linger: Duration::from_millis(cli.linger_ms),
        dir: cli.dir,
        shell_integration: cli.shell_integration,
    });
    if code == ExitCode::SUCCESS {
        0
    } else if code == ExitCode::from(EXIT_PANE_HELD) {
        EXIT_PANE_HELD.into()
    } else {
        1
    }
}

// --- Starting a holder -------------------------------------------------------

/// Where this version's holders run from when they are the app's own
/// binary (no bundled helper).
fn hold_bin(home: &Path) -> PathBuf {
    hut_core::app_dir::under(home).join("bin").join(format!("hold-{}", env!("CARGO_PKG_VERSION")))
}

/// Where the bundled, Developer ID-signed holder is installed: one path for
/// every version, so the grants TCC keeps for it stay put.
fn signed_hold_bin(home: &Path) -> PathBuf {
    conch_server::holders::signed_hold_bin(home)
}

/// The signed holder a macOS release bundles beside the app's executable
/// (`Contents/MacOS/term-hut` → `Contents/Helpers/hold`), if there is one.
fn bundled_hold(exe: &Path) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let helper = exe.parent()?.parent()?.join("Helpers/hold");
    helper.is_file().then_some(helper)
}

/// Copy the signed `helper` to `dest` as it is (its signature is its
/// identity) unless `dest` already holds the same bytes. Through a temporary
/// name and a rename, as install_hold_bin.
fn install_signed_hold(helper: &Path, dest: &Path) -> io::Result<()> {
    if same_contents(helper, dest) {
        return Ok(());
    }
    place_copy(helper, dest, |_| Ok(()))
}

/// Whether `a` and `b` are both there and byte for byte the same.
fn same_contents(a: &Path, b: &Path) -> bool {
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(ma), Ok(mb)) if ma.len() == mb.len() => {}
        _ => return false,
    }
    matches!((std::fs::read(a), std::fs::read(b)), (Ok(x), Ok(y)) if x == y)
}

/// Copy `exe` to `dest` unless this version's copy is already there.
/// Through a temporary name and a rename, so a holder already running from
/// `dest` keeps its file. A copy made from a different-sized `exe` (a
/// rebuilt dev binary of the same version) is replaced the same way.
fn install_hold_bin(exe: &Path, dest: &Path) -> io::Result<()> {
    install_hold_bin_with(exe, dest, resign_copy)
}

/// install_hold_bin, with `resign` run on the copy before it is renamed
/// into place.
fn install_hold_bin_with(exe: &Path, dest: &Path, resign: impl Fn(&Path) -> io::Result<()>) -> io::Result<()> {
    let want = std::fs::metadata(exe)?.len();
    if copied_from(dest) == Some(want) {
        return Ok(());
    }
    place_copy(exe, dest, |tmp| {
        resign(tmp)?;
        mark_copied_from(tmp, want)
    })
}

/// Copy `src` to a temporary name beside `dest`, unquarantine it, run
/// `prepare` on it, and rename it over `dest`. A holder already running
/// from `dest` keeps its file.
fn place_copy(src: &Path, dest: &Path, prepare: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
    let parent = dest.parent().ok_or_else(|| io::Error::other("no bin dir"))?;
    std::fs::create_dir_all(parent)?;
    let name = dest.file_name().unwrap_or_default().to_string_lossy();
    let tmp = parent.join(format!(".{name}.{}", std::process::id()));
    let done = std::fs::copy(src, &tmp).and_then(|_| {
        // A copy of a downloaded app keeps its quarantine flag, and a
        // quarantined binary exec'd outside its bundle is Gatekeeper's to
        // stop.
        #[cfg(target_os = "macos")]
        if let Ok(c) = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(tmp.as_os_str())) {
            unsafe { libc::removexattr(c.as_ptr(), c"com.apple.quarantine".as_ptr(), 0) };
        }
        prepare(&tmp)?;
        std::fs::rename(&tmp, dest)
    });
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

/// The xattr naming the size of the `exe` a macOS copy was made from: the
/// re-signed copy's own size is not the app's.
#[cfg(target_os = "macos")]
const COPIED_FROM: &std::ffi::CStr = c"com.hutsonlabs.conch.copied-from-len";

/// Its name through 26.12.15: still read, so a current copy that release
/// made isn't copied again.
#[cfg(target_os = "macos")]
const LEGACY_COPIED_FROM: &std::ffi::CStr = c"com.hutsonlabs.termhut.copied-from-len";

/// The size of the binary `dest` was copied from, if it is there: on macOS
/// its COPIED_FROM mark (a copy without one, made before the re-sign, is
/// never current), elsewhere its own size.
fn copied_from(dest: &Path) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let c = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(dest.as_os_str())).ok()?;
        let read = |name: &std::ffi::CStr| -> Option<u64> {
            let mut buf = [0u8; 32];
            let n = unsafe { libc::getxattr(c.as_ptr(), name.as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
            let n = usize::try_from(n).ok()?;
            std::str::from_utf8(&buf[..n]).ok()?.parse().ok()
        };
        read(COPIED_FROM).or_else(|| read(LEGACY_COPIED_FROM))
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::fs::metadata(dest).ok().map(|m| m.len())
    }
}

/// Mark `copy` as made from a binary of `len` bytes (copied_from).
fn mark_copied_from(copy: &Path, len: u64) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let c = std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(copy.as_os_str()))
            .map_err(io::Error::other)?;
        let v = len.to_string();
        let r = unsafe { libc::setxattr(c.as_ptr(), COPIED_FROM.as_ptr(), v.as_ptr().cast(), v.len(), 0, 0) };
        if r != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (copy, len);
    Ok(())
}

/// Re-sign a copy of the app's binary ad hoc, keeping its entitlements and
/// hardened runtime. A release's signature binds the bundle's Info.plist;
/// outside the bundle there is none, AMFI calls the signature invalid and
/// the kernel SIGKILLs the copy at exec, so every holder "exited before it
/// was ready". An ad-hoc signature binds nothing outside the file. Nothing
/// to do off macOS.
fn resign_copy(copy: &Path) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--preserve-metadata=entitlements,flags"])
            .arg(copy)
            .stdin(Stdio::null())
            .output()?;
        if !out.status.success() {
            return Err(io::Error::other(format!(
                "codesign: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = copy;
    Ok(())
}

/// This launch's hold binary: the bundled signed holder installed to its
/// one path, or else this binary's copy for this version; installed on the
/// first holder spawn. If that fails (a read-only home) it is the file it
/// would have copied, which still works until the app is next updated.
fn hold_exe() -> Result<PathBuf, String> {
    static EXE: std::sync::OnceLock<Result<PathBuf, String>> = std::sync::OnceLock::new();
    // At every spawn: an older daemon may have taken the link since.
    if let (Some(home), Ok(exe)) = (std::env::var_os("HOME"), tauri::utils::platform::current_exe()) {
        link_conch_cli(Path::new(&home), &exe);
    }
    EXE.get_or_init(|| {
        // Tauri's path rather than std's (shells::local_tap says why).
        let exe = tauri::utils::platform::current_exe().map_err(|e| e.to_string())?;
        let helper = bundled_hold(&exe);
        let src = helper.clone().unwrap_or_else(|| exe.clone());
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return Ok(src);
        };
        let (dest, installed) = match &helper {
            Some(h) => {
                let dest = signed_hold_bin(&home);
                let r = install_signed_hold(h, &dest);
                (dest, r)
            }
            None => {
                let dest = hold_bin(&home);
                let r = install_hold_bin(&exe, &dest);
                (dest, r)
            }
        };
        // Then the older versioned copies, by the rule every install shares
        // (hut_proto::install::prune_unused). Never fatal.
        if let Some(bin) = dest.parent() {
            match prune_hold_bins(bin) {
                Ok(gone) if !gone.is_empty() => tracing::info!(?gone, "holders: pruned old hold binaries"),
                Ok(_) => {}
                Err(e) => tracing::warn!(bin = %bin.display(), "holders: could not prune old hold binaries: {e}"),
            }
        }
        match installed {
            Ok(()) => Ok(dest),
            Err(e) => {
                tracing::warn!(dest = %dest.display(), src = %src.display(), "holders: could not install the hold binary ({e}); running it in place");
                Ok(src)
            }
        }
    })
    .clone()
}

/// Make sure a shell in one of this app's panes can run `conch` (the Claude
/// mods need it: `conch panes`, `conch mod link`, claude-mods/shared/
/// sidebar.ts): holders put `~/.conch/bin` first on the shell's PATH, and
/// on a host conch-server runs on, its daemon keeps `bin/conch` and `bin/th`
/// there pointing at itself (conch_server::ctl::link_th). A Mac with the app
/// alone had neither, so its panes had no `conch` unless the person ran
/// `conch install-cli`, and the mods' cards never showed. The app's binary
/// answers those verbs the same (cli.rs: conch_server::ctl::is_verb), so the
/// link points at it when there is none, or the one there leads nowhere or
/// to an older version's server (conch_server::ctl::link_stale); a working link
/// of the same or a newer version is left to its daemon.
fn link_conch_cli(home: &Path, exe: &Path) {
    // One at a time: panes open together, and swap_link stages by pid.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let dir = hut_core::app_dir::under(home);
    for link in [conch_server::ctl::CONCH_LINK, conch_server::ctl::TH_LINK] {
        let path = dir.join(link);
        if let Some(why) = conch_server::ctl::link_stale(&path) {
            match hut_core::app_dir::swap_link(&path, exe) {
                Ok(()) => tracing::info!(link = %path.display(), exe = %exe.display(), "holders: linked the conch CLI ({why})"),
                Err(e) => tracing::warn!(link = %path.display(), "holders: could not link the conch CLI: {e}"),
            }
        }
    }
}

/// Delete the `hold-<version>` copies in `bin` older than this version
/// (hut_proto::install::prune_unused): only the latest stays, and holders
/// still running from an old copy keep running from the deleted file. A
/// release's holders run from `hold`, which this never touches. Returns the
/// names deleted.
fn prune_hold_bins(bin: &Path) -> io::Result<Vec<String>> {
    let entries: Vec<String> = std::fs::read_dir(bin)?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let gone = prune_unused(&entries, "hold-", env!("CARGO_PKG_VERSION"));
    for name in &gone {
        std::fs::remove_file(bin.join(name))?;
    }
    Ok(gone)
}

/// The command that starts a holder: `hold_bin` with `args` (SpawnOpts::args),
/// through the disclaim trampoline when there is one, or on the host under
/// Flatpak. stdio is null: the holder speaks only on its socket.
fn hold_command(hold_bin: &Path, trampoline: Option<&Path>, args: &[String], on_host: bool) -> Command {
    let mut cmd = match trampoline {
        // The host can't run a trampoline from inside the sandbox, and has
        // no TCC to disclaim from.
        Some(t) if !on_host => {
            let mut c = Command::new(t);
            c.arg(crate::disclaim::ARG).arg(hold_bin);
            c
        }
        _ => Command::new(hold_bin),
    };
    cmd.args(args);
    if on_host {
        // Not watched: the holder outlives the flatpak-spawn that started
        // it, which dies with the sandbox.
        cmd = crate::hostspawn::host_wrap(cmd, false);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd
}

/// Run `cmd` (hold_command) and wait until `pane`'s holder in `dir` is up:
/// it holds its lock, has written its record and is listening. A holder
/// that lost the race to another (`EXIT_PANE_HELD`, a second window
/// spawning the same pane) is as good: the winner is the pane's holder. Not
/// matched by pid, which under Flatpak is flatpak-spawn's.
fn spawn_holder(mut cmd: Command, dir: &HoldersDir, pane: &str) -> io::Result<HolderRecord> {
    let mut child = cmd.spawn()?;
    let deadline = Instant::now() + SPAWN_TIMEOUT;
    let result = loop {
        if let Ok(Some(rec)) = dir.lookup(pane) {
            if rec.socket.exists() {
                break Ok(rec);
            }
        }
        if let Some(status) = child.try_wait()? {
            if status.code() == Some(EXIT_PANE_HELD.into()) {
                if let Some(rec) = dir.lookup(pane)? {
                    break Ok(rec);
                }
            }
            break Err(io::Error::other(format!("the holder for {pane} exited before it was ready ({status})")));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("the holder for {pane} was not ready within {SPAWN_TIMEOUT:?}"),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // Reaped by us while we live; after that it is launchd's (or init's).
    std::thread::spawn(move || child.wait());
    result
}

/// What a new pane's holder starts: the login shell, integrated as a plain
/// shell is (shells::plain_launch), in `cwd` or HOME, with what it needs
/// from us.
fn spawn_opts(pane: &LocalPane<'_>, launch: hut_core::shell_integration::Launch) -> SpawnOpts {
    let cwd = pane
        .cwd
        .filter(|c| !c.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/"));
    let mut env = vec![("SHELL".to_string(), pane.shell.to_string())];
    env.extend(pane.inherit.iter().cloned());
    env.extend(launch.env);
    let mut argv = vec![pane.shell.to_string()];
    argv.extend(launch.args);
    SpawnOpts {
        pane: pane.session.to_string(),
        cwd,
        env,
        argv,
        cols: pane.size.cols.max(1),
        rows: pane.size.rows.max(1),
        buffer: None,
        linger: None,
        shell_integration: false,
    }
}

// --- Which project a pane is in ----------------------------------------------

/// `~/.conch/panes`: one `<pane>.json` per holder pane, `{"project": …}`.
fn panes_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| hut_core::app_dir::under(Path::new(&h)).join("panes"))
}

fn save_project(base: &Path, pane: &str, project: &str) -> io::Result<()> {
    std::fs::create_dir_all(base)?;
    let json = serde_json::json!({ "project": project }).to_string();
    let path = base.join(format!("{pane}.json"));
    if std::fs::read_to_string(&path).is_ok_and(|s| s == json) {
        return Ok(());
    }
    std::fs::write(path, json)
}

fn load_project(base: &Path, pane: &str) -> Option<String> {
    let text = std::fs::read_to_string(base.join(format!("{pane}.json"))).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("project")?.as_str().map(str::to_string)
}

/// Remove the files of panes with no live holder.
fn prune_projects(base: &Path, live: &[HolderRecord]) {
    let Ok(entries) = std::fs::read_dir(base) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if let Some(pane) = name.strip_suffix(".json") {
            if !live.iter().any(|r| r.pane == pane) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

// --- Listing and stopping -----------------------------------------------------

/// The live holders of our panes (the `hut_` namespace) in `dir`.
fn our_holders(dir: &HoldersDir) -> Result<Vec<HolderRecord>, String> {
    let all = dir.list().map_err(|e| e.to_string())?;
    Ok(all.into_iter().filter(|r| crate::shells::check_session(&r.pane).is_ok()).collect())
}

/// The holders in `dir` as rows, each with the project kept for it under
/// `panes_base`.
fn holder_rows(dir: &HoldersDir, panes_base: Option<&Path>, on_host: bool) -> Result<Vec<PaneSession>, String> {
    Ok(our_holders(dir)?
        .iter()
        .map(|r| session_row(r, panes_base.and_then(|b| load_project(b, &r.pane)), on_host))
        .collect())
}

/// Stop the panes among `sessions` that this machine's holders hold.
fn kill_held(sessions: &[String]) -> Result<(), String> {
    kill_in(&conch_server::holders::holders_dir(), panes_dir().as_deref(), sessions)
}

/// Send `sig` to a holder's shell over its socket.
fn signal(socket: &Path, sig: i32) -> io::Result<()> {
    let mut s = UnixStream::connect(socket)?;
    hello(&mut s)?;
    write_frame(&mut s, &Request::Signal { sig })
}

/// Stop `sessions`' holders in `dir`: SIGHUP their shells, and SIGKILL any
/// that is still there after KILL_GRACE. Names outside our namespace, and
/// panes with no holder, are skipped.
fn kill_in(dir: &HoldersDir, panes_base: Option<&Path>, sessions: &[String]) -> Result<(), String> {
    for name in sessions.iter().filter(|n| crate::shells::check_session(n).is_ok()) {
        if let Some(base) = panes_base {
            let _ = std::fs::remove_file(base.join(format!("{name}.json")));
        }
        let Ok(Some(rec)) = dir.lookup(name) else { continue };
        if signal(&rec.socket, libc::SIGHUP).is_err() {
            continue;
        }
        let (dir, name) = (dir.clone(), name.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + KILL_GRACE;
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
                match dir.lookup(&name) {
                    Ok(Some(r)) if r.pid == rec.pid => {}
                    _ => return,
                }
            }
            let _ = signal(&rec.socket, libc::SIGKILL);
        });
    }
    Ok(())
}

// --- After an update ------------------------------------------------------------

/// How long after launch the sweep waits, so the panes of every window the
/// app reopens have reattached first: a holder a tab is about to show must
/// not read as detached.
const STALE_SWEEP_DELAY: Duration = Duration::from_secs(90);

/// The shells a holder's foreground can name while it sits at its prompt
/// (shellSessions.js's SHELLS, the same idle rule the Shell sessions panel uses).
const SHELLS: &[&str] = &["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "pwsh", "elvish", "xonsh"];

/// After an update, the previous version's holders keep their shells
/// running, as they should, but the ones nobody shows and that are only
/// sitting at a prompt are dead weight: an old binary per shell, forever.
/// Shortly after launch, stop those. A shell that is running something
/// (an agent, a build, an editor) or is open in a tab is left alone,
/// whatever version holds it.
pub(crate) fn sweep_stale_after_update() {
    std::thread::spawn(|| {
        std::thread::sleep(STALE_SWEEP_DELAY);
        let dir = conch_server::holders::holders_dir();
        let Ok(recs) = our_holders(&dir) else { return };
        let stale = stale_holders(&recs, env!("CARGO_PKG_VERSION"));
        if !stale.is_empty() {
            eprintln!("holders: stopping {} idle holder(s) from older versions: {}", stale.len(), stale.join(", "));
            let _ = kill_in(&dir, panes_dir().as_deref(), &stale);
        }
    });
}

/// Move the app dir `~/.term-hut` to `~/.conch` (hut_core::app_dir::migrate)
/// unless a holder runs on this machine: its shell runs from the dir's `bin/`
/// and has it on its PATH. A holders dir that can't be read counts as one
/// running. Until a launch finds none, everything keeps using `~/.term-hut`.
pub(crate) fn move_app_dir() {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else { return };
    let live = conch_server::holders::holders_dir().list().map_or(true, |recs| !recs.is_empty());
    match hut_core::app_dir::migrate(&home, live) {
        hut_core::app_dir::Migration::Moved => tracing::info!("moved ~/.term-hut to ~/.conch"),
        hut_core::app_dir::Migration::HolderLive => tracing::info!("~/.term-hut stays the app dir while holders run"),
        hut_core::app_dir::Migration::Failed => tracing::warn!("could not move ~/.term-hut to ~/.conch"),
        _ => {}
    }
}

/// The panes among `recs` held by a version older than `current`, with no
/// client attached and a shell at its prompt in the foreground.
fn stale_holders(recs: &[HolderRecord], current: &str) -> Vec<String> {
    let Some(current) = numeric_version(current) else { return Vec::new() };
    recs.iter()
        .filter(|r| r.attached == 0)
        .filter(|r| numeric_version(&r.version).is_some_and(|v| v < current))
        .filter(|r| r.foreground.as_deref().is_some_and(at_prompt))
        .map(|r| r.pane.clone())
        .collect()
}

fn at_prompt(foreground: &str) -> bool {
    let name = foreground.trim_start_matches('-').rsplit('/').next().unwrap_or("");
    SHELLS.contains(&name)
}

/// `26.11.15` → `[26, 11, 15]`; None unless every part is a number.
fn numeric_version(v: &str) -> Option<Vec<u64>> {
    v.split('.').map(|p| p.parse().ok()).collect()
}

// --- Reading a screen -----------------------------------------------------------

/// `pane`'s screen as text, and `history` lines above it, from its holder's
/// Snapshot (conch_server::attach::screen: Hello and a Snapshot, nothing that
/// attaches, sizes or writes), or None when no holder here has it.
pub(crate) fn capture(pane: &str, history: u32) -> Result<Option<String>, String> {
    capture_in(&conch_server::holders::holders_dir(), pane, history)
}

fn capture_in(dir: &HoldersDir, pane: &str, history: u32) -> Result<Option<String>, String> {
    crate::shells::check_session(pane)?;
    if dir.lookup(pane).map_err(|e| e.to_string())?.is_none() {
        return Ok(None);
    }
    match conch_server::attach::screen(dir, pane, history) {
        Ok(text) => Ok(Some(text)),
        Err(conch_server::attach::Ended::NotFound(_)) => Ok(None),
        Err(e) => Err(format!("reading the screen of {pane}: {e:?}")),
    }
}

// --- Attaching ----------------------------------------------------------------

/// Say `Hello` and wait for the holder's.
fn hello(s: &mut UnixStream) -> io::Result<()> {
    s.set_read_timeout(Some(HELLO_TIMEOUT))?;
    write_frame(s, &Request::Hello { proto: HOLD_PROTO })?;
    match read_frame::<Reply>(s)? {
        Some(Reply::Hello { .. }) => {}
        other => return Err(io::Error::other(format!("the holder did not say hello ({other:?})"))),
    }
    s.set_read_timeout(None)
}

/// One connection's replies, turned into the bytes the tab paints and the
/// requests that follow from them. Pure: the socket loop is Attachment's.
#[derive(Debug)]
struct Painter {
    /// Everything before this output offset is painted (or covered by a
    /// painted Snapshot).
    seq: u64,
    /// Waiting for a Snapshot: from a fresh attach (`then_attach`, not yet
    /// attached) or after a Gap (attached; output until the Snapshot is
    /// covered by it and dropped).
    want_snapshot: Option<bool>,
}

/// What one reply comes to.
#[derive(Debug, Default, PartialEq, Eq)]
struct Turn {
    paint: Vec<u8>,
    send: Option<Request>,
    exited: Option<i32>,
}

impl Painter {
    /// A connection for an empty screen (`from` None: the screen comes from a
    /// Snapshot) or for one painted up to `from`.
    fn new(from: Option<u64>) -> Self {
        match from {
            None => Painter { seq: 0, want_snapshot: Some(true) },
            Some(seq) => Painter { seq, want_snapshot: None },
        }
    }

    /// The requests a new connection opens with, after Hello and Resize.
    fn opening(&self) -> Request {
        match self.want_snapshot {
            Some(_) => Request::Snapshot,
            None => Request::Attach { from_seq: self.seq },
        }
    }

    fn on(&mut self, reply: Reply) -> Turn {
        let mut turn = Turn::default();
        match reply {
            Reply::Snapshot { screen_vt, seq, .. } => {
                let Some(then_attach) = self.want_snapshot.take() else { return turn };
                turn.paint.extend_from_slice(REPAINT);
                turn.paint.extend_from_slice(&screen_vt);
                self.seq = seq;
                if then_attach {
                    turn.send = Some(Request::Attach { from_seq: seq });
                }
            }
            // The bytes from where we were are gone: repaint the screen.
            Reply::Gap { .. } if self.want_snapshot.is_none() => {
                self.want_snapshot = Some(false);
                turn.send = Some(Request::Snapshot);
            }
            Reply::Output { seq, bytes } if self.want_snapshot.is_none() => {
                let end = seq + bytes.len() as u64;
                if end > self.seq {
                    // Skip what an overlapping replay repeats; a hole (which
                    // v1 reports as a Gap first) is painted over.
                    let skip = self.seq.saturating_sub(seq) as usize;
                    turn.paint.extend_from_slice(&bytes[skip..]);
                    self.seq = end;
                }
            }
            Reply::Exited { status } => turn.exited = Some(status),
            _ => {}
        }
        turn
    }
}

/// A local pane attached over its holder's socket: what pty_write and
/// pty_resize reach (PaneIo::Holder), and the reader that emits its output.
pub(crate) struct Attachment {
    pane: String,
    dir: HoldersDir,
    /// The holder attached to: a re-attach must find the same one, or the
    /// seqs it has painted mean nothing.
    holder_pid: u32,
    /// The shell's pid, when it is ours to ask about (not under Flatpak).
    pub shell_pid: Option<u32>,
    /// The current connection, which the reader reads its own clone of. Its
    /// lock is only ever held to swap or shut it, or to clone it for one
    /// frame, never across a write: every frame goes out through `out`.
    conn: Arc<Mutex<UnixStream>>,
    /// Every frame sent on the connection (input, resizes, the reader's
    /// asks), in order, from a thread of its own: a holder that stops
    /// reading its socket parks that thread, never a tokio worker in
    /// pty_write / pty_resize, nor the reader, nor a detach.
    out: OrderedWriter<Request>,
    size: Mutex<(u16, u16)>,
    /// What is known of the holder's size, and who hears of it.
    sizes: Mutex<SizeWatch>,
    on_size: Mutex<Option<SizeFn>>,
    /// The program status last told, and who hears of it.
    status: Mutex<Vec<StatusRecord>>,
    on_status: Mutex<Option<StatusFn>>,
    /// A resize the lost connection may not have delivered: the re-attach
    /// sends it.
    resize_owed: Arc<AtomicBool>,
    seq: AtomicU64,
    detached: AtomicBool,
    /// The tab's watch of what the pane's Claude Code mods report.
    mods: Mutex<Option<LocalMods>>,
    /// The first connection's read half and state, until `start`.
    first: Mutex<Option<(UnixStream, Painter)>>,
}

/// Told the holder's size, `(cols, rows)`.
type SizeFn = Arc<dyn Fn(u16, u16) + Send + Sync>;

/// Told what a pane's Claude Code mods report: this machine's clock (Unix
/// ms), the background session they are of if the pane shows one, and the
/// whole set.
type ModsFn = Arc<dyn Fn(u64, Option<&str>, &[serde_json::Value]) + Send + Sync>;

/// A tab's watch of one pane's mods.
struct LocalMods {
    hub: Arc<ModsHub>,
    client: String,
    /// The background session the pane shows, whose mods are watched instead
    /// (hut_proto::mods::job_pane), and the mods the page draws.
    job: Option<String>,
    shows: Option<Vec<String>>,
}

/// A tab that watches: what (a pane, or a job), its client name, and how it
/// is told.
struct ModsTab {
    of: String,
    client: String,
    tell: ModsFn,
}

/// One holders dir's watcher (conch_server::mods), and the tabs it tells.
struct ModsHub {
    watcher: Arc<conch_server::mods::Watcher>,
    tabs: Arc<Mutex<Vec<ModsTab>>>,
}

/// `dir`'s hub: this machine's panes are all in one dir, so in the app there
/// is one, and one thread looking however many tabs are open.
fn mods_hub(dir: &HoldersDir) -> Arc<ModsHub> {
    static HUBS: Mutex<Vec<(PathBuf, Arc<ModsHub>)>> = Mutex::new(Vec::new());
    let mut hubs = lock(&HUBS);
    if let Some((_, hub)) = hubs.iter().find(|(d, _)| *d == dir.dir) {
        return hub.clone();
    }
    let tabs: Arc<Mutex<Vec<ModsTab>>> = Arc::default();
    let told = tabs.clone();
    let watcher = conch_server::mods::Watcher::new(dir.clone(), move |c| {
        let tells: Vec<ModsFn> = lock(&told).iter().filter(|t| t.of == c.pane).map(|t| t.tell.clone()).collect();
        let job = c.pane.strip_prefix("job:");
        tells.iter().for_each(|f| f(c.now, job, &c.mods));
    });
    let hub = Arc::new(ModsHub { watcher, tabs });
    hubs.push((dir.dir.clone(), hub.clone()));
    hub
}

/// Told the pane's program status records.
type StatusFn = Arc<dyn Fn(&[StatusRecord]) + Send + Sync>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Connect to `socket` for a screen painted up to `from` (None: empty):
/// Hello, Resize to `size` if given, then Attach or Snapshot.
fn open(socket: &Path, size: Option<(u16, u16)>, from: Option<u64>) -> io::Result<(UnixStream, UnixStream, Painter)> {
    let mut s = UnixStream::connect(socket)?;
    hello(&mut s)?;
    if let Some((cols, rows)) = size {
        write_frame(&mut s, &Request::Resize { cols, rows })?;
    }
    let painter = Painter::new(from);
    write_frame(&mut s, &painter.opening())?;
    let reader = s.try_clone()?;
    Ok((s, reader, painter))
}

impl Attachment {
    /// Attach to `rec`'s holder for an empty screen of `size`. Nothing is
    /// read until `start`.
    pub(crate) fn open(dir: HoldersDir, rec: &HolderRecord, size: (u16, u16), own_pids: bool) -> io::Result<Arc<Self>> {
        let (conn, reader, painter) = open(&rec.socket, Some(size), None)?;
        let mut sizes = SizeWatch::default();
        sizes.resized(size.0, size.1);
        let conn = Arc::new(Mutex::new(conn));
        let resize_owed = Arc::new(AtomicBool::new(false));
        let out = {
            let (conn, owed) = (conn.clone(), resize_owed.clone());
            OrderedWriter::spawn(INPUT_LIMITS, move |req: Request| {
                let mut s = lock(&conn).try_clone()?;
                let sent = write_frame(&mut s, &req);
                if matches!(req, Request::Resize { .. }) {
                    owed.store(sent.is_err(), Ordering::SeqCst);
                }
                sent
            })
        };
        Ok(Arc::new(Attachment {
            pane: rec.pane.clone(),
            dir,
            holder_pid: rec.pid,
            shell_pid: own_pids.then_some(rec.shell_pid),
            conn,
            out,
            size: Mutex::new(size),
            sizes: Mutex::new(sizes),
            on_size: Mutex::new(None),
            status: Mutex::new(Vec::new()),
            on_status: Mutex::new(None),
            resize_owed,
            seq: AtomicU64::new(0),
            detached: AtomicBool::new(false),
            mods: Mutex::new(None),
            first: Mutex::new(Some((reader, painter))),
        }))
    }

    /// Who hears the pane's program status: told what it is now, if it has
    /// any, and then whenever it changes. Before `start`.
    pub(crate) fn on_status(&self, tell: impl Fn(&[StatusRecord]) + Send + Sync + 'static) {
        *lock(&self.on_status) = Some(Arc::new(tell));
        self.check_status();
    }

    /// Who hears what the pane's Claude Code mods report: the set as it
    /// stands, and then whenever it changes, until the tab lets go.
    pub(crate) fn on_mods(&self, tell: impl Fn(u64, Option<&str>, &[serde_json::Value]) + Send + Sync + 'static) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let client = format!("tab-{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let hub = mods_hub(&self.dir);
        lock(&hub.tabs).push(ModsTab { of: self.pane.clone(), client: client.clone(), tell: Arc::new(tell) });
        *lock(&self.mods) = Some(LocalMods { hub, client, job: None, shows: None });
        self.mods_shown(None);
    }

    /// Say which mods the page draws a card for (None: it doesn't know).
    pub(crate) fn mods_shown(&self, shows: Option<Vec<String>>) {
        if let Some(m) = &mut *lock(&self.mods) {
            m.shows = shows;
            self.watch_mods(m, false, false);
        }
    }

    /// The pane shows background session `job` (None: none, its own): that
    /// session's mods are heard in place of the pane's.
    pub(crate) fn mods_viewing(&self, job: Option<String>) {
        if let Some(m) = &mut *lock(&self.mods) {
            // The page dropped its reports before it said so: the set again.
            if m.job == job {
                return self.watch_mods(m, true, false);
            }
            self.watch_mods(m, false, true);
            m.job = job;
            let of = self.mods_of(m);
            lock(&m.hub.tabs).iter_mut().filter(|t| t.client == m.client).for_each(|t| t.of.clone_from(&of));
            self.watch_mods(m, true, false);
        }
    }

    /// What tab `m` watches: the job the pane shows, else the pane.
    fn mods_of(&self, m: &LocalMods) -> String {
        m.job.as_deref().and_then(hut_proto::mods::job_pane).unwrap_or_else(|| self.pane.clone())
    }

    fn watch_mods(&self, m: &LocalMods, fresh: bool, gone: bool) {
        let shows = m.shows.clone();
        let watch = hut_proto::mods::Watch { pane: self.mods_of(m), client: m.client.clone(), shows, fresh, gone };
        m.hub.watcher.watch(watch, None);
    }

    /// A card's button, to its mod.
    pub(crate) fn mods_act(&self, module: String, action: String, target: Option<String>) -> Result<(), String> {
        let (hub, pane) = lock(&self.mods).as_ref().map(|m| (m.hub.clone(), self.mods_of(m))).ok_or("the pane is gone")?;
        hub.watcher.act(&hut_proto::mods::Act { pane, module, action, target })
    }

    /// Read the pane's program status off the holder's record and tell it
    /// if it changed. A record that can't be read now waits for the next
    /// look.
    fn check_status(&self) {
        let Ok(Some(rec)) = self.dir.lookup(&self.pane) else { return };
        if rec.pid != self.holder_pid {
            return;
        }
        {
            let mut known = lock(&self.status);
            if *known == rec.status {
                return;
            }
            *known = rec.status.clone();
        }
        let tell = lock(&self.on_status).clone();
        if let Some(tell) = tell {
            tell(&rec.status);
        }
    }

    /// Read on a thread of its own: `output` gets the bytes to paint,
    /// `size` the holder's size whenever it changes (our resizes and
    /// another client's), and `exit` runs once when the shell has exited,
    /// the holder is gone, or the attachment was detached. Once only.
    pub(crate) fn start(
        self: &Arc<Self>,
        output: impl Fn(&[u8]) + Send + 'static,
        size: impl Fn(u16, u16) + Send + Sync + 'static,
        exit: impl FnOnce() + Send + 'static,
    ) {
        let Some((mut reader, mut painter)) = lock(&self.first).take() else { return };
        *lock(&self.on_size) = Some(Arc::new(size));
        let me = self.clone();
        std::thread::spawn(move || {
            loop {
                if me.pump(&mut reader, &mut painter, &output) {
                    break;
                }
                match me.reattach() {
                    Some((r, p)) => (reader, painter) = (r, p),
                    None => break,
                }
            }
            exit();
        });
    }

    /// Read one connection until it ends. True when the pane is done (its
    /// shell exited); false when the connection was lost.
    fn pump(self: &Arc<Self>, reader: &mut UnixStream, painter: &mut Painter, output: &impl Fn(&[u8])) -> bool {
        loop {
            let reply = match read_frame::<Reply>(reader) {
                Ok(Some(r)) => r,
                // A later version's frame kind: skip it.
                Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => continue,
                Ok(None) | Err(_) => return false,
            };
            let reply = match reply {
                Reply::Info(info) => {
                    let news = lock(&self.sizes).on_info(info.cols, info.rows);
                    if let Some((cols, rows)) = news {
                        self.tell_size(cols, rows);
                    }
                    // Asked after output: the record has what it changed.
                    self.check_status();
                    continue;
                }
                // Output may follow another client's resize: ask.
                Reply::Output { .. } => {
                    let ask = lock(&self.sizes).on_output(Instant::now());
                    self.ask_size(ask);
                    reply
                }
                reply => reply,
            };
            let turn = painter.on(reply);
            self.seq.store(painter.seq, Ordering::SeqCst);
            if !turn.paint.is_empty() {
                output(&turn.paint);
            }
            if let Some(req) = turn.send {
                // Queued behind any input: a connection that dies first is
                // seen here as the read ending, and reattached.
                if !self.out.push_control(req, |_| false) {
                    return false;
                }
            }
            if turn.exited.is_some() {
                return true;
            }
        }
    }

    /// A new connection to the same holder after a lost one, from the last
    /// seq painted. None once detached, or when the holder is gone.
    fn reattach(&self) -> Option<(UnixStream, Painter)> {
        for attempt in 0..REATTACH_TRIES {
            if self.detached.load(Ordering::SeqCst) {
                return None;
            }
            let rec = match self.dir.lookup(&self.pane) {
                Ok(Some(rec)) if rec.pid == self.holder_pid => rec,
                _ => return None,
            };
            // Not sized again: another client may have the pane since.
            let size = self.resize_owed.load(Ordering::SeqCst).then(|| *lock(&self.size));
            if let Ok((conn, reader, painter)) = open(&rec.socket, size, Some(self.seq.load(Ordering::SeqCst))) {
                self.resize_owed.store(false, Ordering::SeqCst);
                *lock(&self.conn) = conn;
                // A detach that ran meanwhile shut the old connection, not
                // this one.
                if self.detached.load(Ordering::SeqCst) {
                    let _ = lock(&self.conn).shutdown(std::net::Shutdown::Both);
                    return None;
                }
                return Some((reader, painter));
            }
            std::thread::sleep(Duration::from_millis(100 * u64::from(attempt + 1)));
        }
        None
    }

    /// The last output offset painted.
    #[cfg(test)]
    fn seq(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }

    /// Queue input, in `Write` frames of at most WRITE_CHUNK. Never waits:
    /// refused (all of it) once the holder has stopped taking input.
    pub(crate) fn write(&self, data: &[u8]) -> Result<(), String> {
        let frames = data
            .chunks(WRITE_CHUNK)
            .map(|c| (Request::Write { bytes: c.to_vec() }, c.len()))
            .collect();
        self.out.try_push(frames).map_err(|e| e.to_string())
    }

    /// v1 has no pixel size: cells only. Queued behind the input before it
    /// (a resize not yet sent is replaced), and owed to the next connection
    /// until it is sent.
    pub(crate) fn resize(&self, size: PtyGrid) -> Result<(), String> {
        let (cols, rows) = (size.cols.max(1), size.rows.max(1));
        *lock(&self.size) = (cols, rows);
        self.resize_owed.store(true, Ordering::SeqCst);
        let queued = self.out.push_control(Request::Resize { cols, rows }, |r| matches!(r, Request::Resize { .. }));
        if lock(&self.sizes).resized(cols, rows) {
            self.tell_size(cols, rows);
        }
        if queued { Ok(()) } else { Err("the terminal is closed".into()) }
    }

    /// Ask the holder its `Info`, now or after the wait. The answer comes
    /// to the reader (`pump`).
    fn ask_size(self: &Arc<Self>, ask: Ask) {
        match ask {
            Ask::Now => {
                self.out.push_control(Request::Info, |r| matches!(r, Request::Info));
            }
            Ask::After(wait) => {
                let me = self.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(wait);
                    if !me.detached.load(Ordering::SeqCst) {
                        lock(&me.sizes).ask(Instant::now());
                        me.out.push_control(Request::Info, |r| matches!(r, Request::Info));
                    }
                });
            }
            Ask::No => {}
        }
    }

    fn tell_size(&self, cols: u16, rows: u16) {
        let tell = lock(&self.on_size).clone();
        if let Some(tell) = tell {
            tell(cols, rows);
        }
    }

    /// Let go of the pane, leaving its shell running: the tab closed, was
    /// replaced, or its window reloaded. The reader ends and reports exit.
    pub(crate) fn detach(&self) {
        self.detached.store(true, Ordering::SeqCst);
        if let Some(m) = lock(&self.mods).take() {
            lock(&m.hub.tabs).retain(|t| t.client != m.client);
            self.watch_mods(&m, false, true);
        }
        self.out.close();
        let _ = lock(&self.conn).shutdown(std::net::Shutdown::Both);
    }
}

// --- The backend ----------------------------------------------------------------

/// Holders as a [`PaneBackend`]: new panes in holders, here and on a host
/// (remote::holders); a legacy pane stays where it is until it ends.
pub struct HolderPanes;

impl PaneBackend for HolderPanes {
    /// The pane's holder, started first if it has none, attached for an
    /// empty screen.
    fn local_attach(&self, pane: &LocalPane<'_>) -> Result<LocalAttach, String> {
        // The boundary where a page's string names a socket and an argv.
        crate::shells::check_session(pane.session)?;
        crate::shells::check_project(pane.project)?;
        let on_host = crate::hostspawn::sessions_run_on_host();
        let dir = conch_server::holders::holders_dir();
        dir.prepare().map_err(|e| format!("holders dir {}: {e}", dir.dir.display()))?;
        let rec = match dir.lookup(pane.session).map_err(|e| e.to_string())? {
            Some(rec) => rec,
            None => {
                // A legacy pane, from before holders: shown where it is.
                if let Some(cmd) = crate::legacy_tmux::local_attach(pane)? {
                    return Ok(LocalAttach::Pty(cmd));
                }
                let opts = spawn_opts(pane, crate::shells::plain_launch(pane.shell));
                let trampoline = crate::disclaim::trampoline();
                let cmd = hold_command(&hold_exe()?, trampoline.as_deref(), &opts.args(&dir), on_host);
                spawn_holder(cmd, &dir, pane.session).map_err(|e| e.to_string())?
            }
        };
        if let Some(base) = panes_dir() {
            if let Err(e) = save_project(&base, pane.session, pane.project) {
                tracing::warn!(pane = pane.session, "holders: could not record the pane's project: {e}");
            }
        }
        let size = (pane.size.cols.max(1), pane.size.rows.max(1));
        let att = Attachment::open(dir, &rec, size, !on_host)
            .map_err(|e| format!("attaching to the holder of {}: {e}", pane.session))?;
        Ok(LocalAttach::Holder(att))
    }

    fn remote_attach(&self, ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String> {
        crate::remote::holders::remote_attach(ssh, conn, pane)
    }

    /// The holders, then the legacy panes.
    fn list_raw(&self) -> Result<String, String> {
        let recs = our_holders(&conch_server::holders::holders_dir())?;
        let base = panes_dir();
        if let Some(base) = &base {
            prune_projects(base, &recs);
        }
        let project = |pane: &str| base.as_deref().and_then(|b| load_project(b, pane));
        let mut out: String =
            recs.iter().map(|r| crate::panes::list_line(r, project(&r.pane).as_deref()) + "\n").collect();
        out.push_str(&crate::legacy_tmux::list_raw());
        Ok(out)
    }

    fn list(&self) -> Result<Vec<PaneSession>, String> {
        let on_host = crate::hostspawn::sessions_run_on_host();
        let mut rows = holder_rows(&conch_server::holders::holders_dir(), panes_dir().as_deref(), on_host)?;
        rows.extend(crate::legacy_tmux::list());
        Ok(rows)
    }

    /// Each pane where it is held: its holder, or the legacy server.
    fn kill(&self, sessions: &[String]) -> Result<(), String> {
        kill_held(sessions)?;
        crate::legacy_tmux::kill(sessions)
    }

    fn list_remote(&self, ssh: &SshManager, conn: &SshConn) -> Result<String, String> {
        crate::remote::holders::list_remote(ssh, conn)
    }

    fn kill_remote(&self, ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String> {
        crate::remote::holders::kill_remote(ssh, conn, sessions)
    }
}

#[cfg(test)]
mod tests {
    use hut_core::sync::LockExt;
    use super::*;
    use crate::panes::list_line;
    use hut_proto::hold::fake::FakeHolder;
    use hut_proto::hold::Info;
    use std::sync::mpsc;

    // --- The conch CLI link ---

    #[test]
    fn panes_get_a_conch_when_the_host_has_none_and_a_working_one_is_kept() {
        let h = tempfile::tempdir().unwrap();
        let app = h.path().join("Conch.app/Contents/MacOS/term-hut");
        std::fs::create_dir_all(app.parent().unwrap()).unwrap();
        std::fs::write(&app, "app").unwrap();
        let dir = hut_core::app_dir::under(h.path());
        let conch = dir.join(conch_server::ctl::CONCH_LINK);
        // None there (an app-only Mac): linked, and th with it.
        link_conch_cli(h.path(), &app);
        assert_eq!(std::fs::read_link(&conch).unwrap(), app);
        assert_eq!(std::fs::read_link(dir.join(conch_server::ctl::TH_LINK)).unwrap(), app);
        // A daemon's working link stays the daemon's.
        let daemon = h.path().join("conch-server");
        std::fs::write(&daemon, "srv").unwrap();
        hut_core::app_dir::swap_link(&conch, &daemon).unwrap();
        link_conch_cli(h.path(), &app);
        assert_eq!(std::fs::read_link(&conch).unwrap(), daemon);
        // So does one of the app's own version, or a newer one.
        let server = |v: &str| {
            let p = h.path().join(format!("conch-server-stable-{v}"));
            std::fs::write(&p, "srv").unwrap();
            p
        };
        for v in [env!("CARGO_PKG_VERSION"), "999999.0.0"] {
            let daemon = server(v);
            hut_core::app_dir::swap_link(&conch, &daemon).unwrap();
            link_conch_cli(h.path(), &app);
            assert_eq!(std::fs::read_link(&conch).unwrap(), daemon);
        }
        // An older version's doesn't, though it works.
        hut_core::app_dir::swap_link(&conch, &server("261220.2222.249")).unwrap();
        link_conch_cli(h.path(), &app);
        assert_eq!(std::fs::read_link(&conch).unwrap(), app);
        // One that leads nowhere (that daemon's binary pruned): the app's again.
        hut_core::app_dir::swap_link(&conch, &daemon).unwrap();
        std::fs::remove_file(&daemon).unwrap();
        link_conch_cli(h.path(), &app);
        assert_eq!(std::fs::read_link(&conch).unwrap(), app);
    }

    // --- Painter, against the fake holder's state machine ---

    /// Run a painter's conversation with `fake` until it settles: every
    /// request it sends is answered and every answer fed back. Returns the
    /// bytes painted.
    fn converse(fake: &mut FakeHolder, painter: &mut Painter, first: Request) -> Vec<u8> {
        let mut painted = Vec::new();
        let mut queue = vec![first];
        while let Some(req) = queue.pop() {
            for reply in fake.handle(&req).expect("fake accepts") {
                let turn = painter.on(reply);
                painted.extend(turn.paint);
                queue.extend(turn.send);
            }
        }
        painted
    }

    fn fake() -> FakeHolder {
        let mut f = FakeHolder::new(Info { cols: 80, rows: 24, ..Info::default() });
        f.handle(&Request::Hello { proto: HOLD_PROTO }).unwrap();
        f
    }

    #[test]
    fn a_fresh_attach_paints_the_snapshot_then_follows_from_its_seq() {
        let mut f = fake().with_screen(b"SCREEN").with_output(b"old output");
        let mut p = Painter::new(None);
        assert_eq!(p.opening(), Request::Snapshot);
        let painted = converse(&mut f, &mut p, Request::Snapshot);
        assert_eq!(painted, [REPAINT, b"SCREEN"].concat());
        assert_eq!(p.seq, 10);
        // Attached from the snapshot's seq: nothing replayed twice.
        assert_eq!(f.received().last(), Some(&Request::Attach { from_seq: 10 }));
        let live = f.output(b"new");
        let painted: Vec<u8> = live.into_iter().flat_map(|r| p.on(r).paint).collect();
        assert_eq!(painted, b"new");
        assert_eq!(p.seq, 13);
    }

    #[test]
    fn a_reattach_replays_from_the_last_seq_painted() {
        let mut f = fake().with_output(b"0123456789");
        let mut p = Painter::new(Some(4));
        assert_eq!(p.opening(), Request::Attach { from_seq: 4 });
        let first = p.opening();
        assert_eq!(converse(&mut f, &mut p, first), b"456789");
        assert_eq!(p.seq, 10);
    }

    #[test]
    fn a_gap_falls_back_to_a_snapshot() {
        let mut f = fake().with_capacity(4).with_screen(b"SCREEN").with_output(b"0123456789");
        let mut p = Painter::new(Some(2));
        // Gap [2, 6), then output from 6 which the snapshot covers, then the
        // snapshot: only the repaint is painted.
        let first = p.opening();
        let painted = converse(&mut f, &mut p, first);
        assert_eq!(painted, [REPAINT, b"SCREEN"].concat());
        assert_eq!(p.seq, 10);
        // Already attached: no second Attach.
        assert_eq!(f.received().iter().filter(|r| matches!(r, Request::Attach { .. })).count(), 1);
        let live: Vec<u8> = f.output(b"x").into_iter().flat_map(|r| p.on(r).paint).collect();
        assert_eq!(live, b"x");
    }

    #[test]
    fn overlapping_output_is_painted_once() {
        let mut p = Painter::new(Some(5));
        assert_eq!(p.on(Reply::Output { seq: 0, bytes: b"01234".to_vec() }).paint, b"");
        assert_eq!(p.on(Reply::Output { seq: 3, bytes: b"3456".to_vec() }).paint, b"56");
        assert_eq!(p.seq, 7);
        assert_eq!(p.on(Reply::Exited { status: 3 }).exited, Some(3));
    }

    // --- Hold mode, spawning and the Flatpak / disclaim argv ---

    fn args_of(cmd: &Command) -> Vec<String> {
        std::iter::once(cmd.get_program())
            .chain(cmd.get_args())
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn hold_starts_through_the_disclaim_trampoline() {
        let args = vec!["hold".to_string(), "--pane".into(), "hut_x".into()];
        let cmd = hold_command(Path::new("/h/.term-hut/bin/hold-1"), Some(Path::new("/App/term-hut")), &args, false);
        assert_eq!(args_of(&cmd), ["/App/term-hut", "__disclaim", "/h/.term-hut/bin/hold-1", "hold", "--pane", "hut_x"]);
        let plain = hold_command(Path::new("/h/hold-1"), None, &args, false);
        assert_eq!(args_of(&plain), ["/h/hold-1", "hold", "--pane", "hut_x"]);
    }

    #[test]
    fn under_flatpak_hold_runs_on_the_host_unwatched_and_undisclaimed() {
        let args = vec!["hold".to_string(), "--pane".into(), "hut_x".into(), "--".into(), "/bin/zsh".into()];
        let cmd = hold_command(Path::new("/h/.term-hut/bin/hold-1"), Some(Path::new("/app/bin/term-hut")), &args, true);
        assert_eq!(
            args_of(&cmd),
            ["/usr/bin/flatpak-spawn", "--host", "--", "/h/.term-hut/bin/hold-1", "hold", "--pane", "hut_x", "--", "/bin/zsh"]
        );
    }

    #[test]
    fn a_new_pane_gets_the_integrated_login_shell_and_our_environment() {
        let inherit = vec![("LANG".to_string(), "en_US.UTF-8".to_string())];
        let pane = LocalPane {
            session: "hut_sh_a",
            project: "proj",
            cwd: Some("/work"),
            shell: "/bin/zsh",
            inherit: &inherit,
            size: PtyGrid::new(100, 30, None, None),
        };
        let launch = hut_core::shell_integration::Launch {
            args: vec!["-l".into()],
            env: vec![("ZDOTDIR".into(), "/h/.term-hut/si/zsh".into())],
        };
        let opts = spawn_opts(&pane, launch);
        assert_eq!(opts.pane, "hut_sh_a");
        assert_eq!(opts.cwd, PathBuf::from("/work"));
        assert_eq!(opts.argv, ["/bin/zsh", "-l"]);
        assert_eq!((opts.cols, opts.rows), (100, 30));
        for want in [("SHELL", "/bin/zsh"), ("LANG", "en_US.UTF-8"), ("ZDOTDIR", "/h/.term-hut/si/zsh")] {
            assert!(opts.env.iter().any(|(k, v)| k == want.0 && v == want.1), "{want:?} in {:?}", opts.env);
        }
    }

    #[test]
    fn hold_mode_parses_what_spawn_opts_write() {
        use clap::Parser;
        let opts = SpawnOpts {
            pane: "hut_p".into(),
            cwd: "/w".into(),
            env: vec![("A".into(), "1=2".into())],
            argv: vec!["/bin/sh".into(), "-l".into()],
            cols: 90,
            rows: 20,
            buffer: Some(1000),
            linger: Some(Duration::from_millis(50)),
            shell_integration: false,
        };
        let args = opts.args(&HoldersDir::at("/d"));
        assert_eq!(args[0], SUBCOMMAND);
        let cli = HoldCli::try_parse_from(args[1..].iter().map(OsString::from)).unwrap();
        assert_eq!(cli.pane, "hut_p");
        assert_eq!(cli.env, vec![(OsString::from("A"), OsString::from("1=2"))]);
        assert_eq!((cli.cols, cli.rows, cli.buffer, cli.linger_ms), (90, 20, 1000, 50));
        assert_eq!(cli.dir, Some(PathBuf::from("/d")));
        assert_eq!(cli.argv, vec![OsString::from("/bin/sh"), OsString::from("-l")]);
    }

    #[test]
    fn the_hold_binary_is_copied_once_and_replaced_by_rename() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("term-hut");
        std::fs::write(&exe, b"binary v1").unwrap();
        let dest = hold_bin(tmp.path());
        assert!(dest.ends_with(format!(".conch/bin/hold-{}", env!("CARGO_PKG_VERSION"))));
        let install = |exe: &Path, dest: &Path| install_hold_bin_with(exe, dest, |_| Ok(()));
        install(&exe, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"binary v1");
        // A live holder's file: the same inode stays readable after a
        // replacement.
        let held = std::fs::File::open(&dest).unwrap();
        std::fs::write(&exe, b"binary v1 rebuilt").unwrap();
        install(&exe, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"binary v1 rebuilt");
        let mut old = String::new();
        io::Read::read_to_string(&mut &held, &mut old).unwrap();
        assert_eq!(old, "binary v1");
        // Present and the same: left alone.
        let before = std::fs::metadata(&dest).unwrap().modified().unwrap();
        install(&exe, &dest).unwrap();
        assert_eq!(std::fs::metadata(&dest).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn the_signed_hold_is_copied_as_it_is_to_one_path() {
        let tmp = tempfile::tempdir().unwrap();
        let helper = tmp.path().join("hold-src");
        std::fs::write(&helper, b"signed v1").unwrap();
        let dest = signed_hold_bin(tmp.path());
        assert!(dest.ends_with(".conch/bin/hold"));
        install_signed_hold(&helper, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"signed v1");
        // The same bytes: left alone.
        let before = std::fs::metadata(&dest).unwrap().modified().unwrap();
        install_signed_hold(&helper, &dest).unwrap();
        assert_eq!(std::fs::metadata(&dest).unwrap().modified().unwrap(), before);
        // An update of the same size: replaced by rename, a live holder's
        // inode kept.
        let held = std::fs::File::open(&dest).unwrap();
        std::fs::write(&helper, b"signed v2").unwrap();
        install_signed_hold(&helper, &dest).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"signed v2");
        let mut old = String::new();
        io::Read::read_to_string(&mut &held, &mut old).unwrap();
        assert_eq!(old, "signed v1");
    }

    #[test]
    fn the_bundled_hold_is_found_beside_the_executable() {
        // Conch.app, or term.hut.app for an install updated in place from
        // before the rename: found by where the executable is, not by name.
        for app in ["Conch.app", "term.hut.app"] {
            let tmp = tempfile::tempdir().unwrap();
            let contents = tmp.path().join(app).join("Contents");
            std::fs::create_dir_all(contents.join("MacOS")).unwrap();
            let exe = contents.join("MacOS/term-hut");
            std::fs::write(&exe, b"app").unwrap();
            assert_eq!(bundled_hold(&exe), None);
            std::fs::create_dir_all(contents.join("Helpers")).unwrap();
            std::fs::write(contents.join("Helpers/hold"), b"hold").unwrap();
            let want = cfg!(target_os = "macos").then(|| contents.join("Helpers/hold"));
            assert_eq!(bundled_hold(&exe), want, "{app}");
        }
    }

    /// A copy made before copies were re-signed has no mark, and is
    /// replaced even though it is the app's size.
    #[cfg(target_os = "macos")]
    #[test]
    fn an_unmarked_copy_is_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("term-hut");
        std::fs::write(&exe, b"binary v1").unwrap();
        let dest = tmp.path().join("hold-1");
        std::fs::copy(&exe, &dest).unwrap();
        assert_eq!(copied_from(&dest), None);
        install_hold_bin_with(&exe, &dest, |_| Ok(())).unwrap();
        assert_eq!(copied_from(&dest), Some(9));
    }

    /// A copy marked under the 26.12.15 name still counts as current (it is
    /// not copied again); a new mark is written under the new name.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_copy_marked_under_the_old_name_is_read_and_new_marks_use_the_new() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("hold-1");
        std::fs::write(&dest, b"x").unwrap();
        let c = std::ffi::CString::new(dest.to_str().unwrap()).unwrap();
        let get = |name: &std::ffi::CStr| {
            let mut buf = [0u8; 32];
            let n = unsafe { libc::getxattr(c.as_ptr(), name.as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
            usize::try_from(n).ok().map(|n| String::from_utf8_lossy(&buf[..n]).into_owned())
        };
        let r = unsafe { libc::setxattr(c.as_ptr(), LEGACY_COPIED_FROM.as_ptr(), b"42".as_ptr().cast(), 2, 0, 0) };
        assert_eq!(r, 0);
        assert_eq!(copied_from(&dest), Some(42));
        mark_copied_from(&dest, 7).unwrap();
        assert_eq!(get(COPIED_FROM).as_deref(), Some("7"));
        assert_eq!(copied_from(&dest), Some(7), "the new name wins");
    }

    /// The re-signed copy of a real binary (this test's own) still runs.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_resigned_copy_runs() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        let dest = tmp.path().join("hold-1");
        install_hold_bin(&exe, &dest).unwrap();
        let ok = Command::new(&dest).arg("--list").stdout(Stdio::null()).status().unwrap();
        assert!(ok.success());
    }

    #[test]
    fn a_holder_lists_as_a_window_line_the_page_parses() {
        let rec = HolderRecord {
            pane: "hut_sh_a".into(),
            pid: 42,
            shell_pid: 43,
            version: "1".into(),
            cwd: "/w/x".into(),
            cmd: vec![],
            started: 0,
            attached: 1,
            activity: 0,
            status: vec![],
            foreground: None,
            socket: PathBuf::new(),
        };
        assert_eq!(list_line(&rec, Some("proj")), "@h42\thut_sh_a\tproj\t0\t\t/w/x");
        let row = session_row(&rec, Some("proj".into()), false);
        assert_eq!((row.window.as_str(), row.session.as_str(), row.pid), ("@h42", "hut_sh_a", Some(43)));
        assert_eq!(row.clients, 1);
        // A record that keeps no last output, and a listing that could not
        // say the foreground program: neither is made up.
        assert_eq!((row.activity, row.command), (None, None));
        assert_eq!(session_row(&rec, None, true).pid, None);

        // The foreground program is the window line's command field (which
        // a host's rows are read from) and the row's command, as tmux's
        // pane_current_command is: what decides "at a prompt" (idle).
        let rec = HolderRecord { activity: 1_700_000_123_456, foreground: Some("zsh".into()), ..rec };
        assert_eq!(list_line(&rec, Some("proj")), "@h42\thut_sh_a\tproj\t0\tzsh\t/w/x");
        let row = session_row(&rec, Some("proj".into()), false);
        assert_eq!(row.command.as_deref(), Some("zsh"));
        // Last output in Unix seconds, as tmux's window_activity.
        assert_eq!(row.activity, Some(1_700_000_123));
    }

    #[test]
    fn a_panes_project_is_kept_beside_it_and_pruned_with_it() {
        let tmp = tempfile::tempdir().unwrap();
        save_project(tmp.path(), "hut_a", "p1").unwrap();
        save_project(tmp.path(), "hut_b", "p2").unwrap();
        assert_eq!(load_project(tmp.path(), "hut_a").as_deref(), Some("p1"));
        let live = HolderRecord {
            pane: "hut_b".into(),
            pid: 1,
            shell_pid: 1,
            version: String::new(),
            cwd: String::new(),
            cmd: vec![],
            started: 0,
            attached: 1,
            activity: 0,
            status: vec![],
            foreground: None,
            socket: PathBuf::new(),
        };
        prune_projects(tmp.path(), &[live]);
        assert_eq!(load_project(tmp.path(), "hut_a"), None);
        assert_eq!(load_project(tmp.path(), "hut_b").as_deref(), Some("p2"));
    }

    #[test]
    fn old_hold_binaries_go_by_the_shared_prune_rule() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path();
        let cur = env!("CARGO_PKG_VERSION");
        // Newer than this build whatever its version (release versions are
        // dated, `261220.1605.231`, so no fixed literal stays newer).
        let (major, rest) = cur.split_once('.').unwrap();
        let newer = format!("hold-{}.{rest}", major.parse::<u64>().unwrap() + 1);
        for name in ["hold", "hold-1.0.0", "hold-1.0.1", "hut-tap", &newer, &format!("hold-{cur}")] {
            std::fs::write(bin.join(name), b"x").unwrap();
        }
        let mut gone = prune_hold_bins(bin).unwrap();
        gone.sort();
        assert_eq!(gone, ["hold-1.0.0", "hold-1.0.1"]);
        let mut left: Vec<String> =
            std::fs::read_dir(bin).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        let mut want = vec!["hold".to_string(), "hut-tap".into(), newer.clone(), format!("hold-{cur}")];
        want.sort();
        assert_eq!(left, want);
    }

    // --- A real holder: this test binary, re-run as one ---

    /// Not a test of its own: when the tests below re-run this binary with
    /// HUT_TEST_HOLD set, this is the holder's body (lib.rs run's `hold`
    /// dispatch, minus the app).
    #[test]
    fn hold_entry() {
        let Some(raw) = std::env::var("HUT_TEST_HOLD").ok() else { return };
        let args: Vec<String> = serde_json::from_str(&raw).unwrap();
        std::process::exit(hold_main(args.into_iter().map(OsString::from).collect()));
    }

    fn test_hold_command(args: &[String]) -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["holders::tests::hold_entry", "--exact", "--nocapture", "--test-threads=1", "-q"])
            .env("HUT_TEST_HOLD", serde_json::to_string(&args[1..]).unwrap())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    /// Kills a test's holder and its shell however the test ends.
    struct Reap(Vec<HolderRecord>);
    impl Drop for Reap {
        fn drop(&mut self) {
            for r in &self.0 {
                unsafe {
                    libc::killpg(r.shell_pid as libc::pid_t, libc::SIGKILL);
                    libc::kill(r.pid as libc::pid_t, libc::SIGKILL);
                }
            }
        }
    }

    /// Wait until `f` is true, up to 10 s.
    fn until(what: &str, f: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !f() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Attach and collect what the tab would paint; the channel says when
    /// the reader ended.
    fn attach(dir: &HoldersDir, rec: &HolderRecord) -> (Arc<Attachment>, Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>) {
        attach_sized(dir, rec, (80, 24), |_, _| {})
    }

    fn attach_sized(
        dir: &HoldersDir,
        rec: &HolderRecord,
        size: (u16, u16),
        on_size: impl Fn(u16, u16) + Send + Sync + 'static,
    ) -> (Arc<Attachment>, Arc<Mutex<Vec<u8>>>, mpsc::Receiver<()>) {
        let att = Attachment::open(dir.clone(), rec, size, true).unwrap();
        let painted = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = mpsc::channel();
        let sink = painted.clone();
        att.start(move |b| sink.lock_unpoisoned().extend_from_slice(b), on_size, move || {
            let _ = tx.send(());
        });
        (att, painted, rx)
    }

    fn screen_of(bytes: &[u8]) -> String {
        let mut vt = vt100::Parser::new(24.try_into().unwrap(), 80.try_into().unwrap(), 0);
        vt.process(bytes);
        vt.screen().contents()
    }

    /// OSC 7501 (#61): a pane that prints `state=blocked` is heard as such
    /// by its tab (the attachment reads the holder's record after output),
    /// and its `done` survives the prompt that follows; a second attachment,
    /// like a relaunch, is told the status the pane has at once.
    #[test]
    fn a_panes_program_status_reaches_its_tab() {
        use hut_proto::program_status::State;
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let opts = SpawnOpts {
            pane: "hut_status".into(),
            cwd: tmp.path().into(),
            env: vec![("PS1".into(), "$ ".into())],
            argv: vec!["/bin/sh".into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_status").unwrap();
        let _reap = Reap(vec![rec.clone()]);
        let heard: Arc<Mutex<Vec<Vec<State>>>> = Arc::default();
        let last = |h: &Mutex<Vec<Vec<State>>>| h.lock_unpoisoned().last().cloned();

        let att = Attachment::open(dir.clone(), &rec, (80, 24), true).unwrap();
        let sink = heard.clone();
        att.on_status(move |r| sink.lock_unpoisoned().push(r.iter().map(|r| r.state).collect()));
        att.start(|_| {}, |_, _| {}, || {});
        assert!(heard.lock_unpoisoned().is_empty(), "nothing to tell yet");
        att.write(b"printf '\\033]7501;state=blocked:kind=permission\\007'\n").unwrap();
        until("blocked", || last(&heard) == Some(vec![State::Blocked]));
        att.write(b"printf '\\033]7501;state=done\\007\\033]133;A\\007'\n").unwrap();
        until("done", || last(&heard) == Some(vec![State::Done]));
        att.write(b"echo after\n").unwrap();
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(last(&heard), Some(vec![State::Done]), "done survives the prompt");

        let again = Attachment::open(dir.clone(), &rec, (80, 24), true).unwrap();
        let told: Arc<Mutex<Vec<Vec<State>>>> = Arc::default();
        let sink = told.clone();
        again.on_status(move |r| sink.lock_unpoisoned().push(r.iter().map(|r| r.state).collect()));
        assert_eq!(last(&told), Some(vec![State::Done]));
        att.detach();
        again.detach();
    }

    #[test]
    fn a_shell_survives_its_attachment_and_comes_back_with_its_screen() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let opts = SpawnOpts {
            pane: "hut_survive".into(),
            cwd: tmp.path().into(),
            env: vec![("PS1".into(), "$ ".into())],
            argv: vec!["/bin/sh".into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_survive").unwrap();
        let mut reap = Reap(vec![rec.clone()]);

        // First launch: attach, type, see it.
        let (att, painted, ended) = attach(&dir, &rec);
        att.write(b"echo survived-$((40+2))\n").unwrap();
        until("the echo", || screen_of(&painted.lock_unpoisoned()).contains("survived-42"));
        let seq = att.seq();
        assert!(seq > 0);

        // Quit: the attachment goes, the shell stays.
        att.detach();
        ended.recv_timeout(Duration::from_secs(5)).expect("the reader ends on detach");
        drop(att);

        // Relaunch: rediscover the pane from the holders dir and re-attach
        // for an empty screen, which comes back from the holder's Snapshot.
        let listed = our_holders(&dir).unwrap();
        assert_eq!(listed.iter().map(|r| (r.pane.as_str(), r.pid)).collect::<Vec<_>>(), [("hut_survive", rec.pid)]);
        assert!(list_line(&listed[0], None).starts_with(&format!("@h{}\thut_survive\t", rec.pid)));
        let (att, painted, ended) = attach(&dir, &listed[0]);
        until("the old screen", || screen_of(&painted.lock_unpoisoned()).contains("survived-42"));
        assert!(att.seq() >= seq);
        // And it is live.
        att.write(b"echo again-$((1+1))\n").unwrap();
        until("live output", || screen_of(&painted.lock_unpoisoned()).contains("again-2"));

        // A connection the holder drops (as it does a reader too far
        // behind) is re-attached from the last seq, without a repaint.
        let before = painted.lock_unpoisoned().len();
        let _ = lock(&att.conn).shutdown(std::net::Shutdown::Both);
        std::thread::sleep(Duration::from_millis(300));
        att.write(b"echo third-$((1+2))\n").unwrap();
        until("output after a re-attach", || screen_of(&painted.lock_unpoisoned()).contains("third-3"));
        let after = painted.lock_unpoisoned()[before..].to_vec();
        assert!(!after.windows(REPAINT.len()).any(|w| w == REPAINT), "re-attached from its seq, not repainted");

        // Stopping the pane ends the shell, the holder and the attachment.
        kill_in(&dir, None, &["hut_survive".into()]).unwrap();
        ended.recv_timeout(Duration::from_secs(5)).expect("the reader ends with the shell");
        until("the holder to leave", || dir.lookup("hut_survive").ok().flatten().is_none());
        assert!(our_holders(&dir).unwrap().is_empty());
        until("the holder to exit", || unsafe { libc::kill(rec.pid as libc::pid_t, 0) } != 0);
        reap.0.clear();
    }

    /// A pane whose program never reads its stdin: input, resizes and the
    /// reader's own asks only queue, so pty_write and pty_resize answer at
    /// once however much is pasted (no tokio worker parks on the socket),
    /// what can't be queued is refused rather than waited on, and output
    /// keeps flowing.
    #[test]
    fn input_a_pane_isnt_reading_never_blocks_its_callers() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let opts = SpawnOpts {
            pane: "hut_deaf".into(),
            cwd: tmp.path().into(),
            env: vec![],
            argv: vec!["/bin/sh".into(), "-c".into(), "stty raw -echo; printf ready; sleep 1; printf later-mark; exec sleep 60".into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_deaf").unwrap();
        let _reap = Reap(vec![rec.clone()]);
        let (att, painted, _ended) = attach(&dir, &rec);
        until("ready", || String::from_utf8_lossy(&painted.lock_unpoisoned()).contains("ready"));

        let quick = |what: &str, f: &dyn Fn() -> Result<(), String>| {
            let t = Instant::now();
            let r = f();
            assert!(t.elapsed() < Duration::from_millis(500), "{what} waited {:?}", t.elapsed());
            r
        };
        // More than the holder's input queue and every socket buffer hold.
        let paste = vec![b'x'; 6 * 1024 * 1024];
        assert_eq!(quick("a big paste", &|| att.write(&paste)), Ok(()), "an idle pane takes any one paste");
        // Behind it: refused at once, or taken, but never waited on.
        for _ in 0..3 {
            let _ = quick("more input", &|| att.write(&paste));
            assert_eq!(quick("a resize", &|| att.resize(PtyGrid::new(100, 30, None, None))), Ok(()));
        }
        until("output after the paste", || String::from_utf8_lossy(&painted.lock_unpoisoned()).contains("later-mark"));
        att.detach();
    }

    #[test]
    fn a_holders_row_says_its_foreground_program_and_last_output() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let opts = SpawnOpts {
            pane: "hut_idle".into(),
            cwd: tmp.path().into(),
            env: vec![("PS1".into(), "$ ".into())],
            argv: vec!["/bin/sh".into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_idle").unwrap();
        let mut reap = Reap(vec![rec.clone()]);
        let base = tmp.path().join("panes");
        save_project(&base, "hut_idle", "proj").unwrap();
        let row = |want: &dyn Fn(&PaneSession) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let rows = holder_rows(&dir, Some(&base), false).unwrap();
                assert_eq!(rows.len(), 1);
                if want(&rows[0]) {
                    return rows[0].clone();
                }
                assert!(Instant::now() < deadline, "row never as wanted: {:?}", rows[0]);
                std::thread::sleep(Duration::from_millis(20));
            }
        };

        // At its prompt: the shell is the foreground program, so the panel
        // can call it idle; and it says when it last printed. Read once the
        // prompt is on screen: before that the name may still be a
        // launcher's (macOS's /bin/sh is `sh` until it execs bash).
        let (att, painted, ended) = attach(&dir, &rec);
        until("the prompt", || screen_of(&painted.lock_unpoisoned()).contains("$ "));
        let at_prompt = row(&|r| r.command.is_some());
        assert_eq!((at_prompt.session.as_str(), at_prompt.project.as_str()), ("hut_idle", "proj"));
        let shell = at_prompt.command.clone().unwrap();
        assert!(["sh", "bash", "dash", "zsh"].contains(&shell.as_str()), "{shell}");
        assert!(at_prompt.activity.is_some_and(|a| a >= rec.started / 1000));
        assert_eq!(at_prompt.pid, Some(rec.shell_pid));

        // Running something: that program, so it is not idle.
        att.write(b"sleep 30\n").unwrap();
        row(&|r| r.command.as_deref() == Some("sleep"));
        // And back at the prompt once it ends (^C, so no sleep outlives the
        // test).
        att.write(b"\x03").unwrap();
        row(&|r| r.command.as_deref() == Some(shell.as_str()));

        kill_in(&dir, None, &["hut_idle".into()]).unwrap();
        ended.recv_timeout(Duration::from_secs(5)).expect("the reader ends with the shell");
        until("the holder to exit", || unsafe { libc::kill(rec.pid as libc::pid_t, 0) } != 0);
        reap.0.clear();
    }

    /// The Shell sessions list reads an agent's screen through the holder: its
    /// text, nothing that attaches, sizes or writes; a pane no holder here
    /// has is None (a legacy pane's, or none).
    #[test]
    fn a_holders_screen_is_read_as_text_without_attaching() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let opts = SpawnOpts {
            pane: "hut_screen".into(),
            cwd: tmp.path().into(),
            env: vec![("PS1".into(), "$ ".into())],
            argv: vec!["/bin/sh".into(), "-c".into(), "printf 'row-1\\nDo you want to proceed?\\n'; exec sleep 30".into()],
            cols: 60,
            rows: 10,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_screen").unwrap();
        let mut reap = Reap(vec![rec.clone()]);
        let read = || capture_in(&dir, "hut_screen", 0).unwrap().unwrap_or_default();
        until("the screen", || read().contains("proceed?"));
        assert_eq!(read(), "row-1\nDo you want to proceed?");
        assert_eq!(dir.lookup("hut_screen").unwrap().unwrap().attached, 0);
        assert_eq!(capture_in(&dir, "hut_none", 0).unwrap(), None);
        assert!(capture_in(&dir, "../x", 0).is_err());
        kill_in(&dir, None, &["hut_screen".into()]).unwrap();
        until("the holder to exit", || unsafe { libc::kill(rec.pid as libc::pid_t, 0) } != 0);
        reap.0.clear();
    }

    /// The newest SIGWINCH count and `stty size` the test shell printed
    /// (`W<n> <rows> <cols>` per SIGWINCH).
    fn winches(painted: &Mutex<Vec<u8>>) -> (u32, String) {
        let text = String::from_utf8_lossy(&painted.lock_unpoisoned()).into_owned();
        text.split(['\r', '\n'])
            .filter_map(|l| l.rfind('W').map(|i| &l[i + 1..]))
            .filter_map(|l| l.split_once(' ').and_then(|(n, size)| Some((n.parse().ok()?, size.trim().to_string()))))
            .max_by_key(|(n, _)| *n)
            .unwrap_or_default()
    }

    /// One client of a pane, as the page drives it (ui/src/resizePolicy.js):
    /// it sizes the pane while it drives, stops when the holder is reported
    /// at a size not its own, and takes it back when used.
    struct Client {
        att: Arc<Attachment>,
        painted: Arc<Mutex<Vec<u8>>>,
        mine: (u16, u16),
        passive: Arc<AtomicBool>,
        _ended: mpsc::Receiver<()>,
    }

    impl Client {
        fn attach(dir: &HoldersDir, rec: &HolderRecord, mine: (u16, u16)) -> Client {
            let passive = Arc::new(AtomicBool::new(false));
            let p = passive.clone();
            let (att, painted, ended) =
                attach_sized(dir, rec, mine, move |c, r| p.store((c, r) != mine, Ordering::SeqCst));
            Client { att, painted, mine, passive, _ended: ended }
        }

        /// Focused or typed into.
        fn used(&self) {
            if self.passive.load(Ordering::SeqCst) {
                self.passive.store(false, Ordering::SeqCst);
                self.att.resize(PtyGrid::new(self.mine.0, self.mine.1, None, None)).unwrap();
            }
        }

        fn passive(&self) -> bool {
            self.passive.load(Ordering::SeqCst)
        }
    }

    /// Two clients on one real holder, the focus going back and forth
    /// (#55): each switch resizes the holder exactly once, to the size of
    /// the client switched to; the other hears of it and stops sizing it;
    /// and once the switching stops, so do the resizes.
    #[test]
    fn switching_focus_between_two_clients_resizes_the_holder_once_per_switch() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let script = r#"trap 'n=$((n+1)); echo "W$n $(stty size)"' WINCH; echo ready; while :; do sleep 0.05; done"#;
        let opts = SpawnOpts {
            pane: "hut_latest".into(),
            cwd: tmp.path().into(),
            env: vec![],
            argv: vec!["/bin/sh".into(), "-c".into(), script.into()],
            cols: 80,
            rows: 24,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: false,
        };
        let rec = spawn_holder(test_hold_command(&opts.args(&dir)), &dir, "hut_latest").unwrap();
        let mut reap = Reap(vec![rec.clone()]);

        // Attaching is using: each client sizes the pane as it arrives (the
        // first at the size the pane has, once its SIGWINCH trap is set).
        let a = Client::attach(&dir, &rec, (80, 24));
        until("the trap", || String::from_utf8_lossy(&a.painted.lock_unpoisoned()).contains("ready"));
        let b = Client::attach(&dir, &rec, (90, 20));
        until("b's size", || winches(&b.painted) == (1, "20 90".into()));
        until("a to hear of b's size", || a.passive());
        assert!(!b.passive());

        let mut want = 1;
        for (to, from) in [(&a, &b), (&b, &a), (&a, &b), (&b, &a)] {
            to.used();
            to.used(); // already driving: nothing more
            want += 1;
            let size = format!("{} {}", to.mine.1, to.mine.0);
            until("the switch's one resize", || winches(&to.painted) == (want, size.clone()));
            until("the other client to hear of it", || from.passive());
            assert!(!to.passive());
            // Typing on where it is changes nothing.
            to.used();
        }

        // No storm: with nobody switching, nobody resizes.
        std::thread::sleep(Duration::from_millis(800));
        assert_eq!(winches(&a.painted).0, want);
        assert_eq!(winches(&b.painted).0, want);

        kill_in(&dir, None, &["hut_latest".into()]).unwrap();
        until("the holder to exit", || unsafe { libc::kill(rec.pid as libc::pid_t, 0) } != 0);
        reap.0.clear();
    }

    #[test]
    fn stale_holders_are_old_detached_and_at_a_prompt() {
        let base = |pane: &str, version: &str, attached: u32, fg: Option<&str>| {
            let mut r: HolderRecord = serde_json::from_value(serde_json::json!({
                "pane": pane, "pid": 1, "shell_pid": 2, "version": version, "cwd": "/",
                "cmd": ["/bin/zsh", "-l"], "started": 0, "socket": "/nonexistent.sock",
            }))
            .unwrap();
            r.attached = attached;
            r.foreground = fg.map(str::to_string);
            r
        };
        let recs = vec![
            base("old_idle", "26.11.14", 0, Some("-zsh")),
            base("old_attached", "26.11.14", 1, Some("zsh")),
            base("old_busy", "26.11.14", 0, Some("claude")),
            base("old_unknown", "26.11.14", 0, None),
            base("current_idle", "26.11.15", 0, Some("zsh")),
            base("newer_idle", "26.12.1", 0, Some("bash")),
        ];
        assert_eq!(stale_holders(&recs, "26.11.15"), vec!["old_idle".to_string()]);
        assert!(stale_holders(&recs, "dev").is_empty());
    }
}
