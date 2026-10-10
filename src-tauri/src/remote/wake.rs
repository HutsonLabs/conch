// Wake and network-change hooks for the SSH workspaces' sessions
// (docs/plans/remote-server.md §2 "Sleep, Wi-Fi changes" and D5.2).
//
// A laptop that sleeps with a workspace open wakes with its link gone. Left
// alone, the session waits out its background backoff (up to 5 min) before
// trying again; Zed retries as soon as the machine is back, and so do we:
//
// - `NSWorkspaceDidWakeNotification` calls `Sessions::on_wake`;
// - a change to the machine's interfaces or addresses (joining another
//   Wi-Fi network, a cable plugged in, a VPN coming up) calls
//   `Sessions::on_network_change`. The kernel's routing socket (PF_ROUTE)
//   announces every such change; a change arrives as a burst of messages,
//   so it is acted on once the burst goes quiet.
//
// Both reset every session's reconnect budget and background backoff, and
// retry a disconnected one now (`RemoteClient::on_wake`). A session that is
// connected is left alone.

use tauri::Manager;

use super::session::Sessions;

/// Start both observers for `app`'s sessions, for the life of the app.
/// Called once, on the main thread, after `Sessions` is managed.
pub fn observe(app: &tauri::AppHandle) {
    let woke = app.clone();
    platform::on_wake(move || {
        if let Some(sessions) = woke.try_state::<Sessions>() {
            sessions.on_wake();
        }
    });
    let changed = app.clone();
    platform::on_network_change(move || {
        if let Some(sessions) = changed.try_state::<Sessions>() {
            sessions.on_network_change();
        }
    });
}

#[cfg(target_os = "macos")]
mod platform {
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::ptr::NonNull;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
    use objc2_foundation::NSNotification;

    /// How long the routing socket must be quiet before a burst of messages
    /// counts as one change.
    const SETTLE: Duration = Duration::from_millis(750);

    /// Call `f` on the main thread each time the Mac wakes from sleep.
    pub fn on_wake(f: impl Fn() + Send + Sync + 'static) {
        let block = RcBlock::new(move |_: NonNull<NSNotification>| f());
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        // SAFETY: the name is AppKit's constant; no object filter and no
        // queue, so the block runs on the thread that posts the
        // notification (the main thread); the block only captures
        // `Send + Sync` state.
        let observer = unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(NSWorkspaceDidWakeNotification), None, None, &block)
        };
        // Observed for the life of the app: the token is never removed.
        std::mem::forget(observer);
    }

    /// Call `f` on a background thread after each change to the machine's
    /// interfaces or addresses.
    pub fn on_network_change(f: impl Fn() + Send + 'static) {
        // SAFETY: plain socket(2); the fd is owned by the `File` below.
        let fd = unsafe { libc::socket(libc::PF_ROUTE, libc::SOCK_RAW, libc::AF_UNSPEC) };
        if fd < 0 {
            eprintln!("[remote] no routing socket, network changes won't retry: {}", std::io::Error::last_os_error());
            return;
        }
        // SAFETY: `fd` is a fresh socket nobody else owns.
        let mut socket = unsafe { std::fs::File::from_raw_fd(fd) };
        let spawned = std::thread::Builder::new().name("hut-net-change".into()).spawn(move || {
            let mut buf = [0u8; 2048];
            loop {
                match socket.read(&mut buf) {
                    Ok(n) if is_change(&buf[..n]) => {
                        settle(&mut socket, &mut buf);
                        f();
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        eprintln!("[remote] routing socket closed, network changes won't retry: {e}");
                        return;
                    }
                }
            }
        });
        if let Err(e) = spawned {
            eprintln!("[remote] can't watch network changes: {e}");
        }
    }

    /// A routing message about an interface or its addresses (the rest are
    /// route-table churn). The type is the fourth byte of `rt_msghdr`.
    fn is_change(msg: &[u8]) -> bool {
        msg.get(3).is_some_and(|&t| {
            let t = libc::c_int::from(t);
            t == libc::RTM_NEWADDR || t == libc::RTM_DELADDR || t == libc::RTM_IFINFO
        })
    }

    /// Read and drop messages until the socket has been quiet for `SETTLE`.
    fn settle(socket: &mut std::fs::File, buf: &mut [u8]) {
        let mut poll = libc::pollfd { fd: socket.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: one valid pollfd for the socket this thread owns.
        while unsafe { libc::poll(&mut poll, 1, SETTLE.as_millis() as libc::c_int) } > 0 {
            if socket.read(buf).is_err() {
                return;
            }
        }
    }
}

/// Elsewhere there is no sleep notification or routing socket to watch;
/// sessions recover on their own timers.
#[cfg(not(target_os = "macos"))]
mod platform {
    pub fn on_wake(_: impl Fn() + Send + Sync + 'static) {}
    pub fn on_network_change(_: impl Fn() + Send + 'static) {}
}

/// The app came back to the foreground (iOS/Android `WindowEvent::Resumed`).
/// A suspended app's sockets are gone by the time it resumes, so this is a
/// phone's wake: every session retries now rather than on its backoff
/// (docs/mobile.md, "Foreground = wake"), and the page hears
/// `app://resumed` so it can re-attach terminals whose channels died while
/// suspended.
#[cfg_attr(desktop, allow(dead_code))]
pub fn on_foreground(app: &tauri::AppHandle) {
    use tauri::Emitter;
    if let Some(sessions) = app.try_state::<Sessions>() {
        sessions.on_wake();
    }
    let _ = app.emit("app://resumed", ());
}
