// Wake and network-change hooks for the SSH workspaces' sessions
// (docs/plans/remote-server.md §2 "Sleep, Wi-Fi changes" and D5.2).
//
// A laptop that sleeps with a workspace open wakes with its link gone. Left
// alone, the session waits out its background backoff (up to 5 min) before
// trying again; Zed retries as soon as the machine is back, and so do we:
//
// - `NSWorkspaceDidWakeNotification` calls `Sessions::on_wake` (macOS);
// - a change to the machine's interfaces or addresses (joining another
//   Wi-Fi network, a cable plugged in, a VPN coming up) calls
//   `Sessions::on_network_change`. The kernel announces every such change:
//   on macOS on the routing socket (PF_ROUTE), on Linux on rtnetlink's
//   link and address groups. A change arrives as a burst of messages, so it
//   is acted on once the burst goes quiet, or 3 s after it started however
//   busy the socket stays (#11): a VPN's route churn or ARP/ND noise every
//   few hundred ms used to keep the callback from ever firing. Only
//   interface and address messages count, or extend the wait. On iOS the
//   Network framework's path monitor (NWPathMonitor) is the announcer,
//   settled the same way, and only a path that can carry traffic retries.
//
// A socket that fails (ENOBUFS after a burst, anything else) is reopened in
// a loop with a growing delay, never given up on for the life of the app.
//
// Linux has no sleep observer here (logind's PrepareForSleep would need
// D-Bus): a resume brings its address changes, which the netlink watch sees,
// and a workspace that is down retries on the client's own background timer
// anyway, a failed first connect included.
//
// Both reset every session's reconnect budget and background backoff, and
// retry a disconnected one now (`RemoteClient::on_wake`). A session that is
// connected has its link pinged.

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

/// The kernel socket watch both platforms share: read change messages,
/// settle each burst, call back, and reopen the socket when it fails. iOS
/// has no routing socket to read, but settles its path updates (`paths`
/// below) the same way.
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "ios"))]
mod watch {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use std::io::Read;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    use std::os::fd::AsRawFd;
    use std::time::{Duration, Instant};

    /// How long the socket must be free of change messages before a burst
    /// counts as one change.
    pub const SETTLE: Duration = Duration::from_millis(750);

    /// The longest a burst is waited out: the callback fires this long
    /// after its first change at the latest, however busy the socket stays.
    pub const SETTLE_CAP: Duration = Duration::from_secs(3);

    /// The first wait before reopening a socket that failed, doubling to
    /// `REOPEN_MAX`.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    const REOPEN_DELAY: Duration = Duration::from_secs(1);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    const REOPEN_MAX: Duration = Duration::from_secs(60);

    /// Where routing messages come from.
    pub trait Source {
        /// The next message into `buf`: its length, or `None` if `timeout`
        /// passed first (`None` waits for as long as it takes).
        fn next(&mut self, buf: &mut [u8], timeout: Option<Duration>) -> std::io::Result<Option<usize>>;
    }

    /// A kernel socket, read with `poll(2)` for the timeout.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub struct Socket(pub std::fs::File);

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    impl Source for Socket {
        fn next(&mut self, buf: &mut [u8], timeout: Option<Duration>) -> std::io::Result<Option<usize>> {
            if let Some(timeout) = timeout {
                let mut poll = libc::pollfd { fd: self.0.as_raw_fd(), events: libc::POLLIN, revents: 0 };
                let ms = timeout.as_millis().clamp(1, libc::c_int::MAX as u128) as libc::c_int;
                // SAFETY: one valid pollfd for the socket this thread owns.
                match unsafe { libc::poll(&mut poll, 1, ms) } {
                    0 => return Ok(None),
                    n if n < 0 => {
                        let e = std::io::Error::last_os_error();
                        return if e.kind() == std::io::ErrorKind::Interrupted { Ok(None) } else { Err(e) };
                    }
                    _ => {}
                }
            }
            self.0.read(buf).map(Some)
        }
    }

    /// After a first change: read and drop messages until no change has
    /// come for `settle`, or `cap` has passed since the first. Messages that
    /// aren't changes are read but don't extend the wait.
    pub fn settle(
        src: &mut impl Source,
        buf: &mut [u8],
        is_change: fn(&[u8]) -> bool,
        settle: Duration,
        cap: Duration,
    ) -> std::io::Result<()> {
        let first = Instant::now();
        let mut last_change = first;
        loop {
            let until = (last_change + settle).min(first + cap);
            let now = Instant::now();
            if now >= until {
                return Ok(());
            }
            match src.next(buf, Some(until - now)) {
                Ok(Some(n)) if is_change(&buf[..n]) => last_change = Instant::now(),
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }

    /// Whether a read error means messages were lost (the kernel's buffer
    /// overflowed): some of them may have been changes.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn lost_messages(e: &std::io::Error) -> bool {
        e.raw_os_error() == Some(libc::ENOBUFS)
    }

    /// On a thread of its own: `f` after each settled burst of changes on
    /// the socket `open` makes, reopening it whenever it fails.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn spawn<S: Source + 'static>(
        name: &'static str,
        open: impl Fn() -> std::io::Result<S> + Send + 'static,
        is_change: fn(&[u8]) -> bool,
        f: impl Fn() + Send + 'static,
    ) {
        let spawned = std::thread::Builder::new().name("hut-net-change".into()).spawn(move || {
            let mut buf = vec![0u8; 16 * 1024];
            let mut delay = REOPEN_DELAY;
            loop {
                match open() {
                    Ok(mut src) => {
                        delay = REOPEN_DELAY;
                        loop {
                            let changed = match src.next(&mut buf, None) {
                                Ok(Some(n)) => is_change(&buf[..n]),
                                Ok(None) => false,
                                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => false,
                                Err(e) if lost_messages(&e) => {
                                    tracing::warn!(socket = name, "routing messages were lost: taking it for a network change");
                                    true
                                }
                                Err(e) => {
                                    tracing::warn!(socket = name, error = %e, "the routing socket failed: reopening it");
                                    break;
                                }
                            };
                            if !changed {
                                continue;
                            }
                            let settled = settle(&mut src, &mut buf, is_change, SETTLE, SETTLE_CAP);
                            tracing::info!(socket = name, "network change: retrying the remote workspaces");
                            f();
                            if let Err(e) = settled {
                                if !lost_messages(&e) {
                                    tracing::warn!(socket = name, error = %e, "the routing socket failed: reopening it");
                                    break;
                                }
                            }
                        }
                    }
                    Err(e) => tracing::warn!(socket = name, error = %e, retry_s = delay.as_secs(), "can't open the routing socket"),
                }
                std::thread::sleep(delay);
                delay = (delay * 2).min(REOPEN_MAX);
            }
        });
        if let Err(e) = spawned {
            tracing::error!(error = %e, "can't watch network changes: a new network won't retry the remote workspaces at once");
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// A socket that never goes quiet: a message every `every`, every
        /// one of them a change when `changes` is set.
        struct Chatty {
            every: Duration,
            changes: bool,
        }

        impl Source for Chatty {
            fn next(&mut self, buf: &mut [u8], timeout: Option<Duration>) -> std::io::Result<Option<usize>> {
                if timeout.is_some_and(|t| t < self.every) {
                    std::thread::sleep(timeout.unwrap());
                    return Ok(None);
                }
                std::thread::sleep(self.every);
                buf[0] = u8::from(self.changes);
                Ok(Some(1))
            }
        }

        fn change(msg: &[u8]) -> bool {
            msg[0] == 1
        }

        /// #11: a constant stream of change messages can't hold the
        /// callback back past the cap.
        #[test]
        fn a_constant_stream_of_changes_settles_by_the_cap() {
            let mut src = Chatty { every: Duration::from_millis(20), changes: true };
            let started = Instant::now();
            settle(&mut src, &mut [0u8; 8], change, Duration::from_millis(200), Duration::from_millis(600)).unwrap();
            let took = started.elapsed();
            assert!(took >= Duration::from_millis(550) && took < Duration::from_millis(900), "{took:?}");
        }

        /// Route churn (messages that aren't interface or address changes)
        /// is read but doesn't extend the wait: the burst settles as soon
        /// as its changes go quiet.
        #[test]
        fn messages_that_are_not_changes_do_not_extend_the_wait() {
            let mut src = Chatty { every: Duration::from_millis(20), changes: false };
            let started = Instant::now();
            settle(&mut src, &mut [0u8; 8], change, Duration::from_millis(200), Duration::from_secs(5)).unwrap();
            let took = started.elapsed();
            assert!(took >= Duration::from_millis(180) && took < Duration::from_millis(500), "{took:?}");
        }

        #[test]
        fn the_shipped_cap_fires_within_three_seconds() {
            assert!(SETTLE < SETTLE_CAP && SETTLE_CAP <= Duration::from_secs(3));
        }
    }
}

/// iOS's network path updates (`NWPathMonitor`, `platform` below), settled
/// like the routing socket's messages: each update is a change, the burst
/// is acted on once it goes quiet (or at the cap), and only if the path it
/// ends on is usable. Plain Rust over a channel, so it is tested on the
/// desktop too.
#[cfg(any(target_os = "ios", all(test, any(target_os = "macos", target_os = "linux"))))]
mod paths {
    use std::sync::mpsc::{Receiver, RecvTimeoutError};
    use std::time::Duration;

    use super::watch::{self, Source};

    /// Path updates as a `watch::Source`: each one a one-byte message, and
    /// whether the latest was a usable path.
    struct Updates {
        rx: Receiver<bool>,
        up: bool,
    }

    impl Source for Updates {
        fn next(&mut self, _: &mut [u8], timeout: Option<Duration>) -> std::io::Result<Option<usize>> {
            let got = match timeout {
                Some(t) => self.rx.recv_timeout(t),
                None => self.rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match got {
                Ok(up) => {
                    self.up = up;
                    Ok(Some(1))
                }
                Err(RecvTimeoutError::Timeout) => Ok(None),
                Err(RecvTimeoutError::Disconnected) => Err(std::io::ErrorKind::BrokenPipe.into()),
            }
        }
    }

    /// Read path updates (`true`: the path is usable) until the sender goes
    /// away, calling `f` after each settled burst that ends on a usable
    /// path. The monitor's first update is the path as it stands when it
    /// starts, not a change: it is dropped.
    pub fn follow(rx: Receiver<bool>, settle: Duration, cap: Duration, f: impl Fn()) {
        let mut src = Updates { rx, up: false };
        let mut buf = [0u8; 1];
        if src.next(&mut buf, None).is_err() {
            return;
        }
        loop {
            if src.next(&mut buf, None).is_err() {
                return;
            }
            let settled = watch::settle(&mut src, &mut buf, |_| true, settle, cap);
            if src.up {
                tracing::info!("network path changed: retrying the remote workspaces");
                f();
            } else {
                tracing::info!("network path lost: waiting for the next one");
            }
            if settled.is_err() {
                return;
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        const SETTLE: Duration = Duration::from_millis(100);
        const CAP: Duration = Duration::from_millis(400);

        /// `follow` on a thread; its callbacks arrive on the returned channel.
        fn start() -> (mpsc::Sender<bool>, mpsc::Receiver<Instant>) {
            let (tx, rx) = mpsc::channel();
            let (called_tx, called) = mpsc::channel();
            std::thread::spawn(move || {
                super::follow(rx, SETTLE, CAP, move || {
                    let _ = called_tx.send(Instant::now());
                })
            });
            (tx, called)
        }

        #[test]
        fn the_first_update_is_the_current_path_not_a_change() {
            let (tx, called) = start();
            tx.send(true).unwrap();
            assert!(called.recv_timeout(Duration::from_millis(400)).is_err());
        }

        #[test]
        fn a_burst_of_updates_calls_back_once_after_it_settles() {
            let (tx, called) = start();
            tx.send(true).unwrap();
            let sent = Instant::now();
            for _ in 0..4 {
                tx.send(true).unwrap();
                std::thread::sleep(Duration::from_millis(20));
            }
            let at = called.recv_timeout(Duration::from_secs(2)).expect("a callback");
            assert!(at - sent >= SETTLE, "fired before the burst settled");
            assert!(called.recv_timeout(Duration::from_millis(300)).is_err(), "one burst, one callback");
        }

        #[test]
        fn a_burst_that_ends_offline_does_not_call_back_and_the_next_usable_one_does() {
            let (tx, called) = start();
            tx.send(true).unwrap();
            tx.send(true).unwrap();
            tx.send(false).unwrap();
            assert!(called.recv_timeout(Duration::from_millis(400)).is_err(), "no retry with no network");
            tx.send(true).unwrap();
            assert!(called.recv_timeout(Duration::from_secs(2)).is_ok(), "back online: a retry");
        }

        #[test]
        fn a_constant_stream_of_updates_settles_by_the_cap() {
            let (tx, called) = start();
            tx.send(true).unwrap();
            let sent = Instant::now();
            let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let flood = {
                let stop = stop.clone();
                std::thread::spawn(move || {
                    while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                        if tx.send(true).is_err() {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                })
            };
            let at = called.recv_timeout(Duration::from_secs(2)).expect("a callback despite the flood");
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = flood.join();
            assert!(at - sent < CAP + Duration::from_millis(300), "{:?}", at - sent);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::os::fd::FromRawFd;
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
    use objc2_foundation::NSNotification;

    use super::watch;

    /// Call `f` on the main thread each time the Mac wakes from sleep.
    pub fn on_wake(f: impl Fn() + Send + Sync + 'static) {
        let block = RcBlock::new(move |_: NonNull<NSNotification>| {
            tracing::info!("the Mac woke from sleep");
            f()
        });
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
        watch::spawn("PF_ROUTE", open, is_change, f);
    }

    fn open() -> std::io::Result<watch::Socket> {
        // SAFETY: plain socket(2); the fd is owned by the `File` below.
        let fd = unsafe { libc::socket(libc::PF_ROUTE, libc::SOCK_RAW, libc::AF_UNSPEC) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `fd` is a fresh socket nobody else owns.
        Ok(watch::Socket(unsafe { std::fs::File::from_raw_fd(fd) }))
    }

    /// A routing message about an interface or its addresses (the rest are
    /// route-table churn). The type is the fourth byte of `rt_msghdr`.
    fn is_change(msg: &[u8]) -> bool {
        msg.get(3).is_some_and(|&t| {
            let t = libc::c_int::from(t);
            t == libc::RTM_NEWADDR || t == libc::RTM_DELADDR || t == libc::RTM_IFINFO
        })
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::os::fd::FromRawFd;

    use super::watch;

    /// No sleep notification without D-Bus (see the module comment).
    pub fn on_wake(_: impl Fn() + Send + Sync + 'static) {}

    /// Call `f` on a background thread after each change to the machine's
    /// links or addresses (rtnetlink's link and address groups).
    pub fn on_network_change(f: impl Fn() + Send + 'static) {
        watch::spawn("rtnetlink", open, is_change, f);
    }

    fn open() -> std::io::Result<watch::Socket> {
        // SAFETY: plain socket(2); the fd is owned by the `File` below,
        // also on the bind error path.
        let fd = unsafe { libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, libc::NETLINK_ROUTE) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `fd` is a fresh socket nobody else owns.
        let socket = unsafe { std::fs::File::from_raw_fd(fd) };
        // SAFETY: an all-zero sockaddr_nl is valid; the fields set below
        // are the family and the multicast groups.
        let mut addr: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        addr.nl_groups = (libc::RTMGRP_LINK | libc::RTMGRP_IPV4_IFADDR | libc::RTMGRP_IPV6_IFADDR) as u32;
        // SAFETY: `addr` is a sockaddr_nl of the size passed.
        let bound = unsafe {
            libc::bind(
                fd,
                std::ptr::addr_of!(addr).cast::<libc::sockaddr>(),
                std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
            )
        };
        if bound < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(watch::Socket(socket))
    }

    /// A datagram holding a link or address message: each `nlmsghdr` is a
    /// u32 length and a u16 type, in host order, 4-byte aligned.
    fn is_change(msg: &[u8]) -> bool {
        let mut at = 0;
        while at + 6 <= msg.len() {
            let len = u32::from_ne_bytes([msg[at], msg[at + 1], msg[at + 2], msg[at + 3]]) as usize;
            let kind = u16::from_ne_bytes([msg[at + 4], msg[at + 5]]);
            if matches!(kind, libc::RTM_NEWLINK | libc::RTM_DELLINK | libc::RTM_NEWADDR | libc::RTM_DELADDR) {
                return true;
            }
            if len < 16 {
                return false;
            }
            at += (len + 3) & !3;
        }
        false
    }

    #[cfg(test)]
    mod tests {
        use std::process::Command;
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        /// The interface the test makes and removes.
        const DUMMY: &str = "hutnl0";

        /// `ip` with `args`; whether it worked (its stderr is shown if not).
        fn ip(args: &[&str]) -> bool {
            match Command::new("ip").args(args).output() {
                Ok(out) if out.status.success() => true,
                Ok(out) => {
                    eprintln!("ip {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim());
                    false
                }
                Err(e) => {
                    eprintln!("ip {}: {e}", args.join(" "));
                    false
                }
            }
        }

        /// Wait up to `within` for a callback; how long it took.
        fn called(rx: &mpsc::Receiver<Instant>, within: Duration) -> Option<Duration> {
            let start = Instant::now();
            rx.recv_timeout(within).ok().map(|_| start.elapsed())
        }

        /// The real rtnetlink observer, end to end: an address added on an
        /// interface, then the interface removed, each call back within 5 s
        /// (the burst settles in at most 3). It changes the machine's
        /// interfaces, so it needs root (or CAP_NET_ADMIN) and runs only with
        /// `HUT_NETLINK_IT=1`, e.g. in a container started with
        /// `--cap-add NET_ADMIN`; otherwise it passes without doing anything.
        #[test]
        fn netlink_address_and_link_changes_call_back() {
            if std::env::var("HUT_NETLINK_IT").as_deref() != Ok("1") {
                eprintln!("skipped: set HUT_NETLINK_IT=1 (needs CAP_NET_ADMIN) to run it");
                return;
            }
            let (tx, rx) = mpsc::channel();
            super::on_network_change(move || {
                let _ = tx.send(Instant::now());
            });
            // The thread opens and binds its socket; give it a moment.
            std::thread::sleep(Duration::from_millis(300));
            assert!(rx.try_recv().is_err(), "a callback with nothing changed");

            // A dummy interface when the kernel has the module, else an
            // address on the loopback: either is an RTM_NEWADDR.
            let _ = ip(&["link", "del", DUMMY]);
            let (dev, addr) = if ip(&["link", "add", DUMMY, "type", "dummy"]) {
                assert!(ip(&["link", "set", DUMMY, "up"]));
                (DUMMY, "10.213.7.1/24")
            } else {
                eprintln!("no dummy interfaces here: using an address on lo");
                ("lo", "127.213.7.1/8")
            };
            // Whatever the link's creation set off settles first, so the
            // address is a change of its own.
            let _ = called(&rx, Duration::from_secs(5));
            while rx.try_recv().is_ok() {}

            assert!(ip(&["addr", "add", addr, "dev", dev]), "adding {addr} on {dev}");
            let took = called(&rx, Duration::from_secs(5));
            eprintln!("address added: callback after {took:?}");
            assert!(took.is_some(), "no callback within 5 s of adding {addr} on {dev}");

            std::thread::sleep(Duration::from_millis(100));
            while rx.try_recv().is_ok() {}
            let removed = if dev == DUMMY { ip(&["link", "del", DUMMY]) } else { ip(&["addr", "del", addr, "dev", dev]) };
            assert!(removed, "removing it");
            let took = called(&rx, Duration::from_secs(5));
            eprintln!("removed: callback after {took:?}");
            assert!(took.is_some(), "no callback within 5 s of removing it");
        }

        /// The parser on hand-made datagrams: a link or address message in
        /// any position counts; a route message alone, or a truncated
        /// header, doesn't.
        #[test]
        fn is_change_reads_every_message_in_a_datagram() {
            fn msg(kind: u16, len: u32) -> Vec<u8> {
                let mut m = Vec::new();
                m.extend_from_slice(&len.to_ne_bytes());
                m.extend_from_slice(&kind.to_ne_bytes());
                m.resize(len as usize, 0);
                m
            }
            assert!(super::is_change(&msg(libc::RTM_NEWADDR, 16)));
            assert!(!super::is_change(&msg(libc::RTM_NEWROUTE, 16)));
            let mut two = msg(libc::RTM_NEWROUTE, 20);
            two.extend(msg(libc::RTM_DELLINK, 16));
            assert!(super::is_change(&two), "the second message is a link change");
            assert!(!super::is_change(&[0u8; 4]));
        }
    }
}

/// iOS: no sleep notification (`on_foreground` below is a phone's wake) and
/// no routing socket, but the Network framework's path monitor announces
/// every change of route out — Wi-Fi to cellular, another Wi-Fi network, a
/// VPN — while the app is in front. Without it a dropped link was only
/// noticed by the session's heartbeat, 15–30 s later.
#[cfg(target_os = "ios")]
mod platform {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;

    use block2::RcBlock;
    use objc2::runtime::AnyObject;

    use super::{paths, watch};

    /// `nw_path_status_satisfied`: the path can carry traffic.
    const SATISFIED: i32 = 1;

    #[link(name = "Network", kind = "framework")]
    extern "C" {
        fn nw_path_monitor_create() -> *mut AnyObject;
        fn nw_path_monitor_set_update_handler(monitor: *mut AnyObject, handler: &block2::Block<dyn Fn(*mut AnyObject)>);
        fn nw_path_monitor_set_queue(monitor: *mut AnyObject, queue: *mut c_void);
        fn nw_path_monitor_start(monitor: *mut AnyObject);
        fn nw_path_get_status(path: *mut AnyObject) -> i32;
    }

    // libdispatch, part of libSystem.
    extern "C" {
        fn dispatch_queue_create(label: *const std::ffi::c_char, attr: *const c_void) -> *mut c_void;
    }

    pub fn on_wake(_: impl Fn() + Send + Sync + 'static) {}

    /// Call `f` on a background thread after each settled change of the
    /// network path that leaves one usable.
    pub fn on_network_change(f: impl Fn() + Send + 'static) {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let (tx, rx) = mpsc::channel::<bool>();
        let spawned = std::thread::Builder::new()
            .name("hut-net-change".into())
            .spawn(move || paths::follow(rx, watch::SETTLE, watch::SETTLE_CAP, f));
        if let Err(e) = spawned {
            tracing::error!(error = %e, "can't watch network changes: a new network won't retry the remote workspaces at once");
            return;
        }
        let handler = RcBlock::new(move |path: *mut AnyObject| {
            // SAFETY: the monitor hands its handler a live nw_path_t.
            let up = !path.is_null() && unsafe { nw_path_get_status(path) } == SATISFIED;
            let _ = tx.send(up);
        });
        // SAFETY: plain Network framework and libdispatch calls. The monitor
        // copies the handler block and retains the queue; both, and the
        // monitor, live for the rest of the app (never cancelled or
        // released). A NULL attr makes a serial queue, so the handler never
        // runs twice at once.
        unsafe {
            let monitor = nw_path_monitor_create();
            if monitor.is_null() {
                tracing::warn!("no network path monitor: a new network won't retry the remote workspaces at once");
                return;
            }
            let queue = dispatch_queue_create(c"com.hutsonlabs.termhut.netpath".as_ptr(), std::ptr::null());
            nw_path_monitor_set_update_handler(monitor, &handler);
            nw_path_monitor_set_queue(monitor, queue);
            nw_path_monitor_start(monitor);
        }
    }
}

/// Elsewhere (Android: `on_foreground` below is its wake) there is no sleep
/// notification or routing socket to watch; sessions recover on their own
/// timers.
#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "ios")))]
mod platform {
    pub fn on_wake(_: impl Fn() + Send + Sync + 'static) {}
    pub fn on_network_change(_: impl Fn() + Send + 'static) {}
}

/// A window gained (`focused`) or lost focus: the app is in front while any
/// of its windows has it, and its sessions' heartbeats give up on a silent
/// link sooner there (#14, `RemoteClient::set_foreground`). Focus moving
/// between two of our windows arrives as a loss then a gain; the loss reads
/// the windows' focus as it stands, so at worst the app is "behind" for the
/// instant between the two, which costs nothing.
pub fn on_focus_changed(app: &tauri::AppHandle, focused: bool) {
    let Some(sessions) = app.try_state::<Sessions>() else { return };
    let front = focused || app.webview_windows().values().any(|w| w.is_focused().unwrap_or(false));
    sessions.set_foreground(front);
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
