//! TCC responsibility disclaiming for the holders this server starts
//! (macOS), the app's src/disclaim.rs trampoline in conch-server.
//!
//! A holder is its shell's TCC responsible process, so what macOS grants a
//! shell (Local Network, Full Disk Access) is decided against the holder's
//! code identity. The daemon's own binary is an ad-hoc, linker-signed
//! `hut-server-<channel>-<version>`: no team, a new identity every update,
//! and Local Network quietly refused to every shell under it, so `ssh` to a
//! LAN host fails with "No route to host" or "Undefined error: 0". The app
//! installs a Developer ID-signed holder at `~/.conch/bin/hold` that
//! keeps its grants across updates (holders::hold_exe); this trampoline
//! starts it self-responsible, so the grant is that holder's and not the
//! daemon's.

use std::ffi::OsStr;

/// argv[1] sentinel for the trampoline re-invocation, as the app's.
pub const ARG: &str = "__disclaim";

/// Trampoline entry: when invoked as `conch-server __disclaim <prog> [args…]`,
/// exec `<prog>` disclaimed and never return. Must run before clap sees
/// argv.
pub fn maybe_exec_trampoline() {
    let mut args = std::env::args_os();
    let _exe = args.next();
    if args.next().as_deref() != Some(OsStr::new(ARG)) {
        return;
    }
    let argv: Vec<_> = args.collect();
    if argv.is_empty() {
        eprintln!("conch-server: {ARG}: missing command");
        std::process::exit(127);
    }
    let err = imp::exec_disclaimed(&argv);
    eprintln!("conch-server: exec {}: {err}", argv[0].to_string_lossy());
    std::process::exit(127);
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{CString, OsString};
    use std::os::unix::ffi::OsStrExt;

    /// Exec `argv` in place of this process, self-responsible for TCC.
    /// Returns only on failure.
    pub fn exec_disclaimed(argv: &[OsString]) -> std::io::Error {
        let c_argv: Vec<CString> = match argv.iter().map(|a| CString::new(a.as_bytes())).collect::<Result<_, _>>() {
            Ok(v) => v,
            Err(_) => return std::io::Error::from(std::io::ErrorKind::InvalidInput),
        };
        let mut argv_ptrs: Vec<*mut libc::c_char> = c_argv.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        argv_ptrs.push(std::ptr::null_mut());
        unsafe {
            let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
            if libc::posix_spawnattr_init(&mut attr) == 0 {
                // SETEXEC: replace this image (same pid) rather than fork.
                libc::posix_spawnattr_setflags(&mut attr, libc::POSIX_SPAWN_SETEXEC as libc::c_short);
                // Private libSystem API, resolved at run time so a macOS
                // without it degrades to an attributed exec.
                let sym = libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr());
                if !sym.is_null() {
                    let setdisclaim: unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int =
                        std::mem::transmute(sym);
                    setdisclaim(&mut attr, 1);
                }
                let mut pid: libc::pid_t = 0;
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
            libc::execvp(argv_ptrs[0], argv_ptrs.as_ptr() as *const *const libc::c_char);
        }
        std::io::Error::last_os_error()
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use std::ffi::OsString;
    use std::os::unix::process::CommandExt;

    /// Elsewhere there is nothing to disclaim: a plain exec.
    pub fn exec_disclaimed(argv: &[OsString]) -> std::io::Error {
        std::process::Command::new(&argv[0]).args(&argv[1..]).exec()
    }
}
