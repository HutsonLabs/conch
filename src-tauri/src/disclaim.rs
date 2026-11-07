//! TCC responsibility disclaiming for spawned sessions (macOS).
//!
//! Every child of this process inherits it as the TCC "responsible process":
//! privacy prompts triggered by anything the user runs in a pane — `docker`
//! and its credential helper walking Docker Desktop's group container, a tool
//! listing ~/Desktop — are attributed to term.hut, and the grant (or denial)
//! lands on the terminal rather than on the tool. That attribution is what
//! made Docker Desktop users pulling from ECR see a macOS prompt storm that
//! Terminal.app users never see: the helper touches the protected container
//! once per registry round-trip, each access re-asks against the daemon's
//! identity, and Terminal.app only stays quiet because it already holds the
//! grant on most dev machines.
//!
//! The fix is the one iTerm2 ships: launch each session through a trampoline
//! that re-execs the real command via `posix_spawn` with `POSIX_SPAWN_SETEXEC`
//! plus the (private, dlsym-resolved) `responsibility_spawnattrs_setdisclaim`,
//! making the session its own responsible process. Prompts then name the tool
//! actually doing the access, and the grant sticks to that tool's stable code
//! signature instead of ours. SETEXEC replaces the trampoline image in place,
//! so the pid, process group, controlling tty, cwd, and environment the pty
//! layer set up are all preserved — the rest of the session machinery
//! (shell_pid, hangup escalation, foreground-group SIGHUP) never notices.

#[cfg(desktop)]
use portable_pty::CommandBuilder;
use std::ffi::OsStr;

/// argv[1] sentinel for the trampoline re-invocation. Two leading
/// underscores keep it out of anyone's way; cli::parse never sees it because
/// main() dispatches the trampoline first.
pub const ARG: &str = "__disclaim";

/// A CommandBuilder for a session running `prog`, routed through the
/// disclaim trampoline when possible. Callers append `prog`'s arguments as
/// usual — CommandBuilder appends, so they land after `prog` in the
/// trampoline's argv. Falls back to running `prog` directly when the current
/// executable can't be resolved (the session then simply stays attributed to
/// the daemon, which is the old behavior).
#[cfg(desktop)]
pub fn session_command(prog: &OsStr) -> CommandBuilder {
    #[cfg(target_os = "macos")]
    if let Ok(exe) = std::env::current_exe() {
        let mut cmd = CommandBuilder::new(exe);
        cmd.args([OsStr::new(ARG), prog]);
        return cmd;
    }
    CommandBuilder::new(prog)
}

/// The trampoline to start a `std::process::Command` through, for callers
/// that build their own (holders.rs): this binary on macOS, None elsewhere.
pub fn trampoline() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    return std::env::current_exe().ok();
    #[cfg(not(target_os = "macos"))]
    None
}

/// Trampoline entry: when invoked as `term-hut __disclaim <prog> [args…]`,
/// exec `<prog>` disclaimed and never return. Must run before any other
/// argv handling (cli::parse would read `__disclaim` as a file to open) and
/// before anything heavyweight — this path runs on every pane spawn.
pub fn maybe_exec_trampoline() {
    let mut args = std::env::args_os();
    let _exe = args.next();
    if args.next().as_deref() != Some(OsStr::new(ARG)) {
        return;
    }
    let argv: Vec<_> = args.collect();
    if argv.is_empty() {
        eprintln!("term.hut: {ARG}: missing command");
        std::process::exit(127);
    }
    let err = imp::exec_disclaimed(&argv);
    eprintln!("term.hut: exec {}: {err}", argv[0].to_string_lossy());
    std::process::exit(127);
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{CString, OsString};
    use std::os::unix::ffi::OsStrExt;

    /// Exec `argv` in place of this process, self-responsible for TCC.
    /// Returns only on failure.
    pub fn exec_disclaimed(argv: &[OsString]) -> std::io::Error {
        let c_argv: Vec<CString> = match argv
            .iter()
            .map(|a| CString::new(a.as_bytes()))
            .collect::<Result<_, _>>()
        {
            Ok(v) => v,
            Err(_) => return std::io::Error::from(std::io::ErrorKind::InvalidInput),
        };
        let mut argv_ptrs: Vec<*mut libc::c_char> =
            c_argv.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        argv_ptrs.push(std::ptr::null_mut());

        unsafe {
            let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
            if libc::posix_spawnattr_init(&mut attr) == 0 {
                // SETEXEC: replace this image rather than fork — posix_spawn
                // becomes an exec that can carry spawn attributes.
                libc::posix_spawnattr_setflags(&mut attr, libc::POSIX_SPAWN_SETEXEC as libc::c_short);
                // Private libSystem API (the one iTerm2 uses). Resolved via
                // dlsym so a macOS that removes it degrades to an attributed
                // exec instead of a broken terminal.
                let sym = libc::dlsym(
                    libc::RTLD_DEFAULT,
                    c"responsibility_spawnattrs_setdisclaim".as_ptr(),
                );
                if !sym.is_null() {
                    let setdisclaim: unsafe extern "C" fn(
                        *mut libc::posix_spawnattr_t,
                        libc::c_int,
                    ) -> libc::c_int = std::mem::transmute(sym);
                    setdisclaim(&mut attr, 1);
                }
                let mut pid: libc::pid_t = 0;
                // posix_spawnp resolves via PATH like execvp. On success this
                // does not return.
                libc::posix_spawnp(
                    &mut pid,
                    argv_ptrs[0],
                    std::ptr::null(),
                    &attr,
                    argv_ptrs.as_ptr(),
                    *libc::_NSGetEnviron(),
                );
                libc::posix_spawnattr_destroy(&mut attr);
            }
            // Spawn-with-disclaim failed (attr init, ENOENT for a PATH-less
            // prog, …): a plain exec still gives the user their shell, just
            // attributed to the daemon as before.
            libc::execvp(argv_ptrs[0], argv_ptrs.as_ptr() as *const *const libc::c_char);
        }
        std::io::Error::last_os_error()
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use std::ffi::OsString;
    use std::os::unix::process::CommandExt;

    /// Non-macOS: no TCC, nothing to disclaim — session_command never routes
    /// through the trampoline here, but keep the subcommand honest for anyone
    /// invoking it by hand.
    pub fn exec_disclaimed(argv: &[OsString]) -> std::io::Error {
        std::process::Command::new(&argv[0]).args(&argv[1..]).exec()
    }
}
