// rlimit: the open-files ceiling, raised once at startup by every
// long-lived process (the app and conch-server).
//
// macOS starts GUI apps and launchd jobs at a soft limit of 256 open files.
// Every pty, language server pipe, git child, socket and watch takes
// descriptors, so a handful of open projects runs the app out ("too many
// open files") with no recovery short of closing them. The hard limit is
// normally unlimited; only the soft one needs raising.

/// Raise the soft limit on open files toward the hard one. macOS refuses a
/// soft limit past `kern.maxfilesperproc` even when the hard one is
/// unlimited, so smaller steps are tried after it. Best effort: a refusal
/// leaves the limit as it was.
#[cfg(unix)]
pub fn raise_fd_limit() {
    let mut rl = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl) } != 0 {
        return;
    }
    for target in [rl.rlim_max, 1 << 20, 1 << 16, 10240] {
        if target <= rl.rlim_cur || target > rl.rlim_max {
            continue;
        }
        let raised = libc::rlimit { rlim_cur: target, rlim_max: rl.rlim_max };
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raised) } == 0 {
            return;
        }
    }
}

#[cfg(not(unix))]
pub fn raise_fd_limit() {}

#[cfg(all(test, unix))]
mod tests {
    #[test]
    fn raises_soft_limit_to_at_least_10240_when_allowed() {
        let mut rl = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut rl) }, 0);
        super::raise_fd_limit();
        let mut after = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut after) }, 0);
        assert!(after.rlim_cur >= rl.rlim_cur);
        if rl.rlim_max >= 10240 {
            assert!(after.rlim_cur >= 10240, "soft limit stayed at {}", after.rlim_cur);
        }
    }
}
