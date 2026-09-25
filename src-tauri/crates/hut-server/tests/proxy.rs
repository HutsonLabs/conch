//! T2.x / T2.10: `hut-server proxy`, the per-connection bridge, driven the
//! way a transport drives it: frames on its stdin/stdout, logs on its stderr,
//! and a meaningful exit code (docs/plans/remote-server.md, Phase 2).
//!
//! Zed parity rows (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::state_dir`           — `server_state/<identifier>/{server.pid,
//!   stdin.sock,stdout.sock,stderr.sock}` under the term-hut data dir
//! - `zed_parity::logs`                — `logs/server-<id>.log`, streamed to the
//!   client (here: through the proxy's stderr)
//! - `zed_parity::proxy_fresh_connect` — kills any existing daemon, removes its
//!   sockets, spawns a new one with stdio null, waits for the sockets
//! - `zed_parity::proxy_reconnect`     — attaches to the running daemon; exits
//!   with "server not running" (90) when there is none
//!
//! Plan T2.x/T2.10 extras: the daemon is detached (own session, no inherited
//! stdio) and outlives the proxy; stale pid cleanup; the 10 s socket wait;
//! the short state dir fallback for long socket paths (0700, owner-checked);
//! a daemon panic reaches the proxy's stderr and exits 90; identifiers can't
//! escape the state root.
//!
//! One deliberate deviation from Zed is pinned here and needs the
//! coordinator's sign-off: Zed kills whatever process a leftover pid file
//! names; after pid reuse that can be an unrelated process. A fresh connect
//! must only ever kill a hut-server daemon for this identifier.

mod support;

use std::os::unix::net::UnixListener;
use std::process::Command;
use std::time::{Duration, Instant};

use hut_proto::envelope::Payload;
use hut_proto::proxy_exit::ProxyExit;
use support::*;

mod zed_parity {
    use super::*;

    #[test]
    fn state_dir() {
        let home = Home::new();
        let mut proxy = Proxy::spawn(&home, "ws-1", false);
        handshake(&mut proxy.link, &mut Session::new());

        let dir = home.state_dir("ws-1");
        assert_eq!(mode(&dir), 0o700, "{} is private", dir.display());
        for name in ["stdin.sock", "stdout.sock", "stderr.sock"] {
            let sock = dir.join(name);
            assert!(is_socket(&sock), "{name} bound in {}", dir.display());
            // The plan's "three sockets at 0700": private in themselves, not
            // only through the directory (`run` accepts any socket paths).
            assert_eq!(mode(&sock), 0o700, "{} is private", sock.display());
        }
        let pid = home.daemon_pid("ws-1");
        assert!(pid_alive(pid));
        assert_ne!(pid, proxy.pid(), "the daemon is its own process");
    }

    #[test]
    fn logs() {
        let home = Home::new();
        let mut proxy = Proxy::spawn(&home, "ws-1", false);
        handshake(&mut proxy.link, &mut Session::new());

        let line = proxy
            .link
            .first_side_line(WAIT)
            .unwrap_or_else(|| panic!("no daemon log line on the proxy's stderr: {:?}", proxy.link.side_text()));
        let log = std::fs::read_to_string(home.log_file("ws-1")).expect("logs/server-ws-1.log");
        assert!(log.contains(&line), "{line:?} relayed from the daemon's log:\n{log}");
    }

    #[test]
    fn proxy_fresh_connect() {
        let home = Home::new();
        let mut first = Proxy::spawn(&home, "ws", false);
        handshake(&mut first.link, &mut Session::new());
        let old = home.daemon_pid("ws");

        // The client going away ends the proxy, not the daemon.
        first.link.close_writer();
        first.wait(WAIT).expect("the proxy exits when its stdin closes");
        assert!(pid_alive(old), "the daemon outlives its proxy");

        let mut second = Proxy::spawn(&home, "ws", false);
        let mut s = Session::new();
        handshake(&mut second.link, &mut s);
        assert!(wait_dead(old, WAIT), "a fresh connect kills the old daemon");
        let new = home.daemon_pid("ws");
        assert_ne!(new, old, "and starts another");
        assert!(pid_alive(new));
        ping_ok(&mut second.link, &mut s);
    }

    #[test]
    fn proxy_reconnect() {
        let home = Home::new();

        // Nothing running: a distinct exit code, and nothing started.
        let mut lonely = Proxy::spawn(&home, "ws", true);
        assert_eq!(lonely.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
        assert!(read_pid(&home.pid_file("ws")).is_none(), "--reconnect never spawns a daemon");
        assert!(!is_socket(&home.state_dir("ws").join("stdin.sock")));

        // Running: attach to the same daemon, session intact.
        let mut first = Proxy::spawn(&home, "ws", false);
        let mut s = Session::new();
        handshake(&mut first.link, &mut s);
        let pid = home.daemon_pid("ws");
        first.kill9();

        let mut again = Proxy::spawn(&home, "ws", true);
        let flush = s.flush_request(1000);
        again.link.send(&flush);
        let ack = again.link.expect("Ack to FlushBufferedMessages");
        assert_eq!(ack.responding_to, Some(flush.id));
        assert!(matches!(ack.payload, Some(Payload::Ack(_))));
        assert!(s.accept(&ack));
        ping_ok(&mut again.link, &mut s);
        assert_eq!(home.daemon_pid("ws"), pid, "reconnect reuses the daemon");
    }
}

/// Spawned "stdio null" and in its own session (setsid), so the daemon holds
/// none of the proxy's pipes and no SIGHUP from a closing SSH channel
/// reaches it.
#[test]
fn the_daemon_is_detached_from_the_proxy() {
    let home = Home::new();
    let mut proxy = Proxy::spawn(&home, "ws", false);
    handshake(&mut proxy.link, &mut Session::new());
    let daemon = home.daemon_pid("ws");

    let sid = unsafe { libc::getsid(daemon as i32) };
    assert_eq!(sid, daemon as i32, "the daemon leads its own session");
    assert_ne!(sid, unsafe { libc::getsid(proxy.pid() as i32) });

    proxy.link.close_writer();
    proxy.wait(WAIT).expect("proxy exits");
    assert!(proxy.link.frames_eof(WAIT), "the proxy's stdout closes: the daemon didn't inherit it");
    assert!(proxy.link.side_eof(WAIT), "the proxy's stderr closes: the daemon didn't inherit it");
    assert!(pid_alive(daemon));
}

#[test]
fn closing_stdin_ends_the_proxy_without_claiming_the_server_died() {
    let home = Home::new();
    let mut proxy = Proxy::spawn(&home, "ws", false);
    handshake(&mut proxy.link, &mut Session::new());
    proxy.link.close_writer();
    let code = proxy.exit_code(WAIT);
    assert_ne!(code, Some(ProxyExit::ServerNotRunning.code()), "the daemon is still running");
    assert!(pid_alive(home.daemon_pid("ws")));
}

/// Zed's `check_pid_file`: a pid file naming a dead process is removed, and
/// `--reconnect` reports "not running".
#[test]
fn reconnect_with_a_stale_pid_file_reports_not_running_and_cleans_up() {
    let home = Home::new();
    std::fs::create_dir_all(home.state_dir("ws")).unwrap();
    std::fs::write(home.pid_file("ws"), dead_pid().to_string()).unwrap();

    let mut proxy = Proxy::spawn(&home, "ws", true);
    assert_eq!(proxy.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
    assert!(!home.pid_file("ws").exists(), "the stale pid file is removed");
}

#[test]
fn a_fresh_connect_cleans_up_a_stale_pid_file_and_orphan_sockets() {
    let home = Home::new();
    let dir = home.state_dir("ws");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(home.pid_file("ws"), dead_pid().to_string()).unwrap();
    for name in ["stdin.sock", "stdout.sock", "stderr.sock"] {
        drop(UnixListener::bind(dir.join(name)).unwrap());
    }

    let mut proxy = Proxy::spawn(&home, "ws", false);
    let mut s = Session::new();
    handshake(&mut proxy.link, &mut s);
    ping_ok(&mut proxy.link, &mut s);
    assert!(pid_alive(home.daemon_pid("ws")));
}

/// Deviation from Zed (see the module comment): after pid reuse, a leftover
/// pid file can name some other program. Neither mode may treat it as the
/// daemon, and a fresh connect must not kill it.
#[test]
fn a_pid_file_naming_an_unrelated_process_is_not_the_daemon() {
    let home = Home::new();
    let mut bystander = Command::new("sleep").arg("30").spawn().unwrap();
    std::fs::create_dir_all(home.state_dir("ws")).unwrap();
    std::fs::write(home.pid_file("ws"), bystander.id().to_string()).unwrap();

    let mut reconnect = Proxy::spawn(&home, "ws", true);
    assert_eq!(reconnect.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
    assert!(bystander.try_wait().unwrap().is_none(), "--reconnect left the bystander alone");

    let mut fresh = Proxy::spawn(&home, "ws", false);
    let mut s = Session::new();
    handshake(&mut fresh.link, &mut s);
    assert!(bystander.try_wait().unwrap().is_none(), "a fresh connect must not kill an unrelated process");
    assert_ne!(home.daemon_pid("ws"), bystander.id());

    let _ = bystander.kill();
    let _ = bystander.wait();
}

/// Zed polls for the sockets every 20 ms and gives up after 10 s.
#[test]
fn a_daemon_that_never_binds_times_out_after_ten_seconds() {
    assert_eq!(hut_server::proxy::SOCKET_POLL_INTERVAL, Duration::from_millis(20));
    assert_eq!(hut_server::proxy::SOCKET_WAIT_TIMEOUT, Duration::from_secs(10));

    let mut home = Home::new();
    home.set_env("HUT_SERVER_FAULT", "hang@startup");
    let start = Instant::now();
    let mut proxy = Proxy::spawn(&home, "ws", false);
    let code = proxy.exit_code(Duration::from_secs(20));
    let took = start.elapsed();
    assert_eq!(code, Some(ProxyExit::SpawnTimeout.code()), "stderr: {}", proxy.link.side_text());
    assert!(took >= Duration::from_secs(10), "gave up after {took:?}, before the 10 s wait");
    assert!(took < Duration::from_secs(13), "took {took:?}");
}

/// T2.10: the daemon dying under a connected proxy (here an injected panic)
/// surfaces as Zed's "server not running" exit, with the panic text on the
/// proxy's stderr for the client to show.
#[test]
fn a_daemon_panic_reaches_the_client_and_the_proxy_exits_not_running() {
    let mut home = Home::new();
    home.set_env("HUT_SERVER_FAULT", "panic@fs_read");
    let mut proxy = Proxy::spawn(&home, "ws", false);
    let mut s = Session::new();
    handshake(&mut proxy.link, &mut s);
    let daemon = home.daemon_pid("ws");

    proxy.link.send(&s.stamp(request("fs_read")));
    assert_eq!(proxy.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
    let stderr = proxy.link.side_text();
    assert!(stderr.contains("panicked") && stderr.contains("fs_read"), "panic text relayed: {stderr:?}");
    assert!(wait_dead(daemon, WAIT));
    let log = std::fs::read_to_string(home.log_file("ws")).unwrap();
    assert!(log.contains("panicked"), "and logged:\n{log}");
}

/// T2.10 / §2 "Socket path too long": a home deep enough that
/// `<data>/server_state/<id>/stdout.sock` can't be bound moves the state dir
/// to `$XDG_RUNTIME_DIR/hut/<id>/`, private, and reconnect finds it again.
#[test]
fn a_long_home_moves_the_state_dir_to_xdg_runtime_dir() {
    let mut home = Home::long();
    let runtime = home.scratch("rt");
    home.set_env("XDG_RUNTIME_DIR", &runtime);
    home.also_sweep(&runtime);
    assert!(home.state_dir("ws").join("stdout.sock").as_os_str().len() > 100, "the home is long enough");

    let mut first = Proxy::spawn(&home, "ws", false);
    let mut s = Session::new();
    handshake(&mut first.link, &mut s);

    let short = runtime.join("hut").join("ws");
    assert_eq!(mode(&runtime.join("hut")), 0o700);
    assert_eq!(mode(&short), 0o700);
    for name in ["stdin.sock", "stdout.sock", "stderr.sock"] {
        let sock = short.join(name);
        assert!(is_socket(&sock), "{} bound", sock.display());
        assert!(sock.as_os_str().len() <= hut_server::paths::MAX_SOCKET_PATH_LEN);
    }
    let pid = read_pid(&short.join("server.pid")).expect("pid file beside the sockets");
    assert!(!home.state_dir("ws").join("stdout.sock").exists());
    assert!(home.log_file("ws").exists(), "the log isn't a socket and stays in the logs dir");

    first.kill9();
    let mut again = Proxy::spawn(&home, "ws", true);
    again.link.send(&s.flush_request(1000));
    assert!(matches!(again.link.expect("Ack").payload, Some(Payload::Ack(_))));
    ping_ok(&mut again.link, &mut s);
    assert_eq!(read_pid(&short.join("server.pid")), Some(pid), "reconnect found the moved daemon");
}

/// The fallback roots are shared places; one we don't own outright is
/// refused rather than used. A symlink is the testable case without root.
#[test]
fn a_symlinked_fallback_root_is_refused() {
    let mut home = Home::long();
    let runtime = home.scratch("rt");
    let elsewhere = home.scratch("elsewhere");
    std::os::unix::fs::symlink(&elsewhere, runtime.join("hut")).unwrap();
    home.set_env("XDG_RUNTIME_DIR", &runtime);
    home.also_sweep(&runtime);

    let mut proxy = Proxy::spawn(&home, "ws", false);
    assert_eq!(proxy.exit_code(WAIT), Some(ProxyExit::StateDir.code()), "stderr: {}", proxy.link.side_text());
    assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0, "nothing created through the link");
}

/// A fallback root we own but left loose is tightened to 0700 before use.
#[test]
fn a_loose_fallback_root_is_made_private() {
    use std::os::unix::fs::PermissionsExt;
    let mut home = Home::long();
    let runtime = home.scratch("rt");
    let root = runtime.join("hut");
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o777)).unwrap();
    home.set_env("XDG_RUNTIME_DIR", &runtime);
    home.also_sweep(&runtime);

    let mut proxy = Proxy::spawn(&home, "ws", false);
    handshake(&mut proxy.link, &mut Session::new());
    assert_eq!(mode(&root), 0o700);
}

/// Peer identifiers look like `<peer>/<workspace>` (Phase 7); none may create
/// anything outside the state root or put the log outside the logs dir.
#[test]
fn identifiers_stay_inside_the_state_root() {
    for id in ["peer/ws", "../../evil", ".."] {
        let home = Home::new();
        let mut proxy = Proxy::spawn(&home, id, false);
        let mut s = Session::new();
        handshake(&mut proxy.link, &mut s);

        let children: Vec<_> = std::fs::read_dir(home.state_root()).unwrap().flatten().map(|e| e.path()).collect();
        assert_eq!(children.len(), 1, "{id:?}: one state dir, got {children:?}");
        assert!(children[0].join("server.pid").exists(), "{id:?}: the state dir is a direct child");
        let logs: Vec<_> = std::fs::read_dir(home.logs_dir()).unwrap().flatten().map(|e| e.path()).collect();
        assert!(
            logs.iter().any(|l| l.is_file() && l.file_name().unwrap().to_string_lossy().starts_with("server-")),
            "{id:?}: the log is a file directly in the logs dir: {logs:?}"
        );
        let stray: Vec<_> = walk(home.path()).into_iter().filter(|p| p.ends_with("evil")).collect();
        assert!(stray.is_empty(), "{id:?}: escaped the state root: {stray:?}");

        // Reconnect resolves the same encoded dir.
        proxy.kill9();
        let mut again = Proxy::spawn(&home, id, true);
        again.link.send(&s.flush_request(1000));
        assert!(matches!(again.link.expect("Ack").payload, Some(Payload::Ack(_))), "{id:?}");
    }
}

fn walk(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                stack.push(e.path());
            }
            out.push(e.path());
        }
    }
    out
}

/// End to end: an identifier far too long for any socket path (a deep
/// Phase 7 workspace path) still gets a working daemon, and reconnect finds
/// the same one.
#[test]
fn a_very_long_identifier_still_gets_a_daemon() {
    let id = format!("peer/Users/u/{}", "deep/".repeat(40));
    let mut home = Home::new();
    // Even shortened, the name is too long for the data dir under a temp
    // home; keep the fallback inside the test's tree, not the real /tmp.
    let runtime = home.scratch("rt");
    home.set_env("XDG_RUNTIME_DIR", &runtime);
    home.also_sweep(&runtime);

    let mut proxy = Proxy::spawn(&home, &id, false);
    let mut s = Session::new();
    handshake(&mut proxy.link, &mut s);
    let dirs: Vec<_> = std::fs::read_dir(runtime.join("hut")).unwrap().flatten().map(|e| e.path()).collect();
    assert_eq!(dirs.len(), 1, "{dirs:?}");
    assert!(dirs[0].join("stdout.sock").as_os_str().len() <= hut_server::paths::MAX_SOCKET_PATH_LEN);
    proxy.kill9();

    let mut again = Proxy::spawn(&home, &id, true);
    again.link.send(&s.flush_request(1000));
    assert!(matches!(again.link.expect("Ack").payload, Some(Payload::Ack(_))), "{}", again.link.side_text());
}
