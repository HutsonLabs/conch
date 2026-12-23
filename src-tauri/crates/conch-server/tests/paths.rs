//! T2.x / T2.10: where a daemon's files live, planned purely from the
//! environment (`conch_server::paths`).
//!
//! Zed parity rows (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::state_dir` — `server_state/<identifier>/{server.pid,stdin.sock,
//!   stdout.sock,stderr.sock}` under the data dir
//!   (`~/Library/Application Support/term-hut` on macOS, `~/.local/share/term-hut`
//!   or `$XDG_DATA_HOME/term-hut` elsewhere)
//! - `zed_parity::logs`      — `logs/server-<id>.log` (Zed's `logs_dir`:
//!   `~/Library/Logs/<app>` on macOS, `<data>/logs` elsewhere)
//!
//! §2 "Socket path too long": the fallback to `$XDG_RUNTIME_DIR/hut` and then
//! `/tmp/hut-<uid>`. Only the planning is tested here; proxy.rs binds real
//! sockets in the fallback dir and checks its mode and ownership rules.

use std::path::{Path, PathBuf};

use conch_server::paths::{data_dir, logs_dir, PathEnv, ServerPaths, MAX_SOCKET_PATH_LEN};

fn env(home: &str) -> PathEnv {
    PathEnv { home: home.into(), xdg_data_home: None, xdg_runtime_dir: None, uid: 501 }
}

fn long_home() -> String {
    format!("/home/{}/{}", "h".repeat(60), "o".repeat(40))
}

fn socket_lens(p: &ServerPaths) -> Vec<usize> {
    [&p.stdin_socket, &p.stdout_socket, &p.stderr_socket].iter().map(|s| s.as_os_str().len()).collect()
}

fn assert_layout(p: &ServerPaths, state_dir: &Path) {
    assert_eq!(p.state_dir, state_dir);
    assert_eq!(p.pid_file, state_dir.join("server.pid"));
    assert_eq!(p.stdin_socket, state_dir.join("stdin.sock"));
    assert_eq!(p.stdout_socket, state_dir.join("stdout.sock"));
    assert_eq!(p.stderr_socket, state_dir.join("stderr.sock"));
}

mod zed_parity {
    use super::*;

    #[test]
    fn state_dir() {
        let e = env("/Users/u");
        let p = ServerPaths::resolve(&e, "workspace-12");
        let data = if cfg!(target_os = "macos") {
            PathBuf::from("/Users/u/Library/Application Support/term-hut")
        } else {
            PathBuf::from("/Users/u/.local/share/term-hut")
        };
        assert_eq!(data_dir(&e), data);
        assert_layout(&p, &data.join("server_state/workspace-12"));
    }

    #[test]
    fn logs() {
        let e = env("/Users/u");
        let logs = if cfg!(target_os = "macos") {
            PathBuf::from("/Users/u/Library/Logs/Conch")
        } else {
            PathBuf::from("/Users/u/.local/share/term-hut/logs")
        };
        assert_eq!(logs_dir(&e), logs);
        assert_eq!(ServerPaths::resolve(&e, "workspace-12").log_file, logs.join("server-workspace-12.log"));
    }
}

#[test]
fn xdg_data_home_moves_the_data_dir_off_macos() {
    let mut e = env("/home/u");
    e.xdg_data_home = Some("/data/u".into());
    let p = ServerPaths::resolve(&e, "ws");
    if cfg!(target_os = "macos") {
        assert_layout(&p, Path::new("/home/u/Library/Application Support/term-hut/server_state/ws"));
    } else {
        assert_eq!(data_dir(&e), PathBuf::from("/data/u/term-hut"));
        assert_layout(&p, Path::new("/data/u/term-hut/server_state/ws"));
        assert_eq!(p.log_file, PathBuf::from("/data/u/term-hut/logs/server-ws.log"));
    }
}

#[test]
fn a_short_home_keeps_the_state_dir_in_the_data_dir() {
    let mut e = env("/home/u");
    e.xdg_runtime_dir = Some("/run/user/501".into());
    let p = ServerPaths::resolve(&e, "ws");
    assert!(p.state_dir.starts_with(data_dir(&e)), "no fallback needed: {:?}", p.state_dir);
}

#[test]
fn a_long_home_falls_back_to_xdg_runtime_dir() {
    let mut e = env(&long_home());
    e.xdg_runtime_dir = Some("/run/user/501".into());
    let p = ServerPaths::resolve(&e, "ws");
    assert_layout(&p, Path::new("/run/user/501/hut/ws"));
    assert!(p.log_file.starts_with(logs_dir(&e)), "the log isn't a socket; it stays put");
    assert!(socket_lens(&p).iter().all(|&l| l <= MAX_SOCKET_PATH_LEN));
}

#[test]
fn a_long_home_without_xdg_runtime_dir_falls_back_to_tmp() {
    let p = ServerPaths::resolve(&env(&long_home()), "ws");
    assert_layout(&p, Path::new("/tmp/hut-501/ws"));
}

#[test]
fn a_long_xdg_runtime_dir_is_skipped_too() {
    let mut e = env(&long_home());
    e.xdg_runtime_dir = Some(PathBuf::from(format!("/run/{}", "r".repeat(100))));
    let p = ServerPaths::resolve(&e, "ws");
    assert_layout(&p, Path::new("/tmp/hut-501/ws"));
}

#[test]
fn the_threshold_is_about_100_bytes() {
    const { assert!(MAX_SOCKET_PATH_LEN <= 100, "macOS sun_path is 104 bytes including the NUL") };
    // A home that puts the default stdout.sock at exactly the limit keeps it.
    let base = "/Users/".len() + "/Library/Application Support/term-hut/server_state/ws/stdout.sock".len();
    let linux = "/Users/".len() + "/.local/share/term-hut/server_state/ws/stdout.sock".len();
    let fixed = if cfg!(target_os = "macos") { base } else { linux };
    let user = "u".repeat(MAX_SOCKET_PATH_LEN - fixed);
    let mut e = env(&format!("/Users/{user}"));
    e.xdg_runtime_dir = Some("/run/user/501".into());
    let p = ServerPaths::resolve(&e, "ws");
    assert_eq!(p.stdout_socket.as_os_str().len(), MAX_SOCKET_PATH_LEN);
    assert!(p.state_dir.starts_with(data_dir(&e)), "at the limit is fine: {:?}", p.state_dir);
    // One byte more moves it.
    let mut e = env(&format!("/Users/{user}u"));
    e.xdg_runtime_dir = Some("/run/user/501".into());
    assert_layout(&ServerPaths::resolve(&e, "ws"), Path::new("/run/user/501/hut/ws"));
}

/// T2.10 "`$HOME` on NFS moves the state dir to the short path": sockets and
/// `flock` can't be trusted on a network filesystem, so a data dir on one
/// falls back exactly as a too-long one does, however short it is.
#[test]
fn a_data_dir_on_a_network_filesystem_falls_back_to_the_short_path() {
    let mut e = env("/home/u");
    e.xdg_runtime_dir = Some("/run/user/501".into());
    let local = ServerPaths::resolve_with(&e, "ws", false);
    assert!(local.state_dir.starts_with(data_dir(&e)), "local: {:?}", local.state_dir);
    assert_eq!(local, ServerPaths::resolve(&e, "ws"), "resolve is the local case");

    let network = ServerPaths::resolve_with(&e, "ws", true);
    assert_layout(&network, Path::new("/run/user/501/hut/ws"));
    assert_eq!(network.fallback_root.as_deref(), Some(Path::new("/run/user/501/hut")));
    assert!(network.log_file.starts_with(logs_dir(&e)), "the log is a plain file; it stays put");

    assert_layout(&ServerPaths::resolve_with(&env("/home/u"), "ws", true), Path::new("/tmp/hut-501/ws"));
}

/// Plain identifiers are used as-is, like Zed's.
#[test]
fn plain_identifiers_are_used_verbatim() {
    let e = env("/Users/u");
    for id in ["ws", "workspace-12", "build_box.1"] {
        let p = ServerPaths::resolve(&e, id);
        assert_eq!(p.state_dir.file_name().unwrap(), id);
        assert_eq!(p.log_file.file_name().unwrap().to_string_lossy(), format!("server-{id}.log"));
    }
}

/// Any identifier becomes one path component, distinct identifiers stay
/// distinct (two workspaces must never share a daemon), and none can climb
/// out of the state root or the logs dir.
#[test]
fn identifiers_are_encoded_as_one_distinct_component() {
    let e = env("/Users/u");
    let root = data_dir(&e).join("server_state");
    let ids = ["peer/ws", "peer_ws", "peer%2Fws", "peer-ws", "..", ".", "a..b", "../../etc", "/abs", "a/b/c", ""];
    let mut dirs = Vec::new();
    let mut logs = Vec::new();
    for id in ids {
        let p = ServerPaths::resolve(&e, id);
        assert_eq!(p.state_dir.parent(), Some(root.as_path()), "{id:?} -> {:?}", p.state_dir);
        let name = p.state_dir.file_name().unwrap_or_else(|| panic!("{id:?}: no final component")).to_string_lossy().into_owned();
        assert!(name != "." && name != ".." && !name.is_empty() && !name.contains('/'), "{id:?} -> {name:?}");
        assert_eq!(p.log_file.parent(), Some(logs_dir(&e).as_path()), "{id:?} -> {:?}", p.log_file);
        dirs.push(name);
        logs.push(p.log_file);
    }
    let mut d = dirs.clone();
    d.sort();
    d.dedup();
    assert_eq!(d.len(), ids.len(), "state dirs collide: {dirs:?}");
    logs.sort();
    logs.dedup();
    assert_eq!(logs.len(), ids.len(), "log files collide");
}

/// Phase 7 identifiers (`<peer>/<workspace path>`) can be long, and escaping
/// triples every `/`. One too long for even `/tmp/hut-<uid>` must still get
/// bindable socket paths and a log name within `NAME_MAX`, rather than a
/// daemon that can't bind; distinct long identifiers must still get distinct
/// daemons, and the same one the same daemon every time.
#[test]
fn an_identifier_too_long_for_every_root_still_gets_short_distinct_paths() {
    let workspace = format!("/Users/u/{}", "deep/".repeat(40));
    let ids = [format!("peer/{workspace}a"), format!("peer/{workspace}b"), format!("other/{workspace}a"), "x".repeat(300)];
    let mut e = env(&long_home());
    e.xdg_runtime_dir = Some("/run/user/501".into());
    let mut dirs = Vec::new();
    for id in &ids {
        for env in [env("/Users/u"), e.clone()] {
            let p = ServerPaths::resolve(&env, id);
            assert!(socket_lens(&p).iter().all(|&l| l <= MAX_SOCKET_PATH_LEN), "{id:?}: {:?}", p.stdout_socket);
            let name = p.state_dir.file_name().unwrap().to_string_lossy().into_owned();
            assert!(name.len() <= 255, "{id:?}: state dir component is {} bytes", name.len());
            let log = p.log_file.file_name().unwrap().to_string_lossy().into_owned();
            assert!(log.len() <= 255, "{id:?}: log name is {} bytes", log.len());
            assert!(log.starts_with("server-") && log.ends_with(".log"), "{log:?}");
            assert_eq!(p.log_file.parent(), Some(logs_dir(&env).as_path()));
            assert_eq!(p, ServerPaths::resolve(&env, id), "{id:?}: stable");
        }
        dirs.push(ServerPaths::resolve(&e, id).state_dir);
    }
    let mut d = dirs.clone();
    d.sort();
    d.dedup();
    assert_eq!(d.len(), ids.len(), "long identifiers collide: {dirs:?}");
    // And none collides with a short identifier's plain encoding.
    for short in ["peer", "x", "ws"] {
        assert!(!dirs.contains(&ServerPaths::resolve(&e, short).state_dir), "{short:?} collides with a long identifier");
    }
}
