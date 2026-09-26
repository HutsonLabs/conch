//! Paired devices on hut-server (docs/plans/remote-server.md, Phase 7:
//! T7.1, T7.2, T7.3, T7.4, T7.4a).
//!
//! Two `th web` daemons on this machine, paired through the real pairing
//! flow (`support/peer.rs`), without the legacy switch: local runs a paired
//! device's workspace on a `RemoteClient` over `PeerTransport`, and the
//! device's daemon pipes the pinned mTLS stream into a `hut-server proxy`
//! it spawns, under the identifier `peer-<client fingerprint prefix>/
//! <workspace>`. The device installs the CLIENT's exact hut-server
//! (`~/.hut_server/hut-server-stable-<client version>`) first, from the
//! release base, checked against the manifest the client sends; the release
//! is this checkout's `hut-server`, published on an in-process asset server
//! (`support/assets.rs`).
//!
//! - T7.1: the workspace runs on hut-server on the device, the daemon is
//!   keyed by the client's proven identity, and only a paired client gets
//!   one; a terminal runs under that daemon.
//! - T7.2: a device on another build installs the client's version; a
//!   download the client's manifest doesn't vouch for is refused; a device
//!   that can't reach the release host gets the client's copy over the link,
//!   waiting as long as the client's own download takes, and a client that
//!   goes silent mid-upload holds up no other client. The copy crossing
//!   the link shows as the upload stage.
//! - T7.4a: install failures are `RemoteError`s with stage and `tried[]`,
//!   and a device that isn't there is "the device is offline or asleep",
//!   `Transient`, one incident; another machine answering at its address is
//!   a pairing problem, not a sleeping device; a home that can't execute
//!   installs into the XDG dir, where the next connect finds it.
//! - T7.3: Phase 5 over mTLS: a silent link (a relay between the daemons,
//!   `support/relay.rs`, stops moving bytes) is noticed by the heartbeat,
//!   requests resolve exactly once after the flush, a device that sleeps
//!   past the reconnect attempts comes back by itself, and a daemon killed
//!   on the device is replaced without applying a mutation twice, with its
//!   watches and language servers rehydrated.
//! - T7.4: what the device's events may say here: pty and fs events cross
//!   verbatim, its workspace document arrives as `peer://anchors`, tagged.
//! - T8.1, the cut-over gate: the failure-matrix rows no case above covered
//!   over a paired device (tests/failure_matrix.rs indexes them all): a
//!   corrupt binary on the device, a download there cut off mid-transfer, a
//!   device home too long for the daemon's sockets, and a crash loop.
//!
//! Test hooks the app reads (besides those of src/remote/session.rs):
//! - `HUT_APP_VERSION` overrides the version a daemon reports as its own,
//!   to put two daemons on different builds;
//! - `HUT_SERVER_FAULT` on the device's daemon reaches the hut-server it
//!   spawns.
//!
//! Gated behind `HUT_SSH_IT=1` with the other peer suites. Cases run one at
//! a time: each starts its own pair of daemons.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_peer
//! ```

mod support;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::assets::{dead_base, host_release, sha256_hex, AssetServer, HostRelease, WRONG_SHA};
use support::peer::{relay_for, PairOpts, PeerPair};
use support::route::{drain_events, named};

/// Whether the suite should run. Otherwise it says why, once.
fn enabled() -> bool {
    static NOTED: std::sync::Once = std::sync::Once::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    NOTED.call_once(|| {
        let _ = writeln!(
            std::io::stderr(),
            "remote_peer: skipped. These cases start pairs of daemons; run with HUT_SSH_IT=1."
        );
    });
    false
}

/// Held for a whole case: each starts two daemons and picks their ports.
fn serial() -> MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

/// One case's pair, on hut-server, with the release published on `assets`.
struct Case {
    pair: PeerPair,
    assets: AssetServer,
    release: &'static HostRelease,
    _serial: MutexGuard<'static, ()>,
}

impl Case {
    /// A pair whose device installs from a live asset server, with `tweak`
    /// applied to the options first.
    fn start(name: &str, tweak: impl FnOnce(&mut PairOpts, &AssetServer)) -> Case {
        let guard = serial();
        let release = host_release();
        let assets = AssetServer::with(release);
        let mut opts = PairOpts::server(release, &assets.base());
        tweak(&mut opts, &assets);
        let pair = PeerPair::start_with(name, opts);
        Case { pair, assets, release, _serial: guard }
    }

    fn conn(&self) -> Value {
        self.pair.conn()
    }

    fn home(&self) -> &Path {
        &self.pair.remote.home
    }

    /// `cmd` on local, at the device.
    fn call(&self, c: &mut support::daemon::WsClient, cmd: &str, mut args: Value) -> Result<Value, String> {
        args["conn"] = self.conn();
        c.call(cmd, args)
    }

    /// `cmd` on its own client and thread, so several can be in flight.
    fn spawn_call(&self, cmd: &'static str, mut args: Value) -> JoinHandle<Result<Value, String>> {
        args["conn"] = self.conn();
        let mut c = self.pair.client();
        std::thread::spawn(move || c.call(cmd, args))
    }

    /// The workspace's `remote_state`.
    fn state(&self) -> Value {
        self.pair.client().call("remote_state", json!({ "conn": self.conn() })).expect("remote_state")
    }

    /// Wait up to `timeout` for a `remote://state` event for this workspace
    /// reporting `state`; the payload.
    fn wait_state(&self, obs: &mut support::daemon::WsClient, state: &str, timeout: Duration) -> Option<Value> {
        let conn = self.conn();
        obs.wait_event(timeout, |n, p| n == "remote://state" && p["conn"] == conn && p["state"] == state).map(|(_, p)| p)
    }

    /// A fresh scratch dir in the device's home with `files`.
    fn scratch(&self, name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = self.home().join("work").join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (f, text) in files {
            std::fs::write(dir.join(f), text).unwrap();
        }
        dir
    }

    /// The device's installed server binaries, by name.
    fn installed(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.home().join(".hut_server"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// The installed binary for the client's version, if any.
    fn client_binary(&self) -> PathBuf {
        self.home().join(".hut_server").join(self.release.binary_name())
    }

    /// `hut-server run` processes started for the device's home: `(pid,
    /// args)`.
    fn daemons(&self) -> Vec<(u32, String)> {
        hut_servers(self.home()).into_iter().filter(|(_, args)| args.contains(" run ")).collect()
    }

    /// The device's hut-server logs so far.
    fn server_logs(&self) -> String {
        files_under(self.home())
            .into_iter()
            .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("server-")) && p.extension().is_some_and(|e| e == "log"))
            .map(|p| std::fs::read_to_string(p).unwrap_or_default())
            .collect()
    }
}

/// `hut-server` processes whose command line names `home`.
fn hut_servers(home: &Path) -> Vec<(u32, String)> {
    let out = std::process::Command::new("/bin/ps").args(["-axo", "pid=,command="]).output().expect("ps");
    let home = home.to_string_lossy();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.contains("hut-server") && l.contains(home.as_ref()) && !l.contains("/bin/sh"))
        .filter_map(|l| {
            let l = l.trim();
            let (pid, args) = l.split_once(' ')?;
            Some((pid.parse().ok()?, args.to_string()))
        })
        .collect()
}

/// Every file under `dir`, recursively.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(p),
                Ok(_) => out.push(p),
                Err(_) => {}
            }
        }
    }
    out
}

/// Poll `cond` for up to `timeout`.
fn eventually(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if cond() {
            return true;
        }
        if Instant::now() > deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The bytes of a `pty://output/*` payload: `{gen, bytes: [u8...]}`, or a
/// string for a transport that carries text.
fn pty_text(payload: &Value) -> String {
    match &payload["bytes"] {
        Value::Array(b) => String::from_utf8_lossy(&b.iter().filter_map(|x| x.as_u64()).map(|x| x as u8).collect::<Vec<u8>>()).into_owned(),
        Value::String(s) => s.clone(),
        _ => payload["data"].as_str().unwrap_or_default().to_string(),
    }
}

/// The recovery timers the chaos cases shorten (src/remote/session.rs).
fn fast_recovery(opts: &mut PairOpts) {
    opts.local_env.extend([
        ("HUT_REMOTE_HEARTBEAT_MS".to_string(), "500".to_string()),
        ("HUT_REMOTE_RECONNECT_TIMEOUT_MS".to_string(), "2000".to_string()),
        ("HUT_REMOTE_BACKGROUND_RETRY_MS".to_string(), "3000".to_string()),
    ]);
}

// --- T7.1: the workspace runs on hut-server on the device --------------------------------

/// The first commands at a paired device install the client's exact
/// hut-server there, from the release base, and run on ONE daemon the
/// device keyed by the client's identity. The chip reads `connected`.
#[test]
fn a_peer_workspace_runs_on_the_clients_hut_server_on_the_device() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-t71", |_, _| {});
    let dir = case.scratch("t71", &[("a.txt", "hello\n")]);
    let d = dir.to_string_lossy().into_owned();

    // Five first commands at once: one install, one proxy, one daemon.
    let firsts: Vec<_> = (0..5).map(|_| case.spawn_call("fs_list", json!({ "path": d }))).collect();
    for f in firsts {
        let listing = f.join().unwrap().expect("fs_list at the device");
        assert!(listing["entries"].as_array().unwrap().iter().any(|e| e["name"] == "a.txt"), "{listing}");
    }
    let state = case.state();
    assert_eq!(state["state"], "connected", "the workspace runs on a hut-server session: {state}");

    // The client's version, installed from the release, and nothing else.
    assert_eq!(case.installed(), vec![case.release.binary_name()], "the device's server dir");
    let installed = std::fs::read(case.client_binary()).expect("the client's hut-server on the device");
    assert_eq!(sha256_hex(&installed), case.release.binary_sha256, "the binary the client's manifest vouches for");
    let asset_gets: Vec<String> =
        case.assets.requests().into_iter().filter(|p| p.ends_with(&case.release.asset)).collect();
    assert_eq!(asset_gets.len(), 1, "downloaded once: {:?}", case.assets.requests());

    // One daemon, run from that binary, for this client's identifier.
    let daemons = case.daemons();
    assert_eq!(daemons.len(), 1, "one daemon for five commands: {daemons:?}");
    assert!(daemons[0].1.contains(&case.release.binary_name()), "{daemons:?}");
    let client = case.pair.local_id_on_remote();
    let logs: Vec<String> = files_under(case.home())
        .iter()
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .filter(|n| n.starts_with(&format!("server-{client}%2F")) && n.ends_with(".log"))
        .collect();
    assert_eq!(logs.len(), 1, "one daemon log under peer-<client fingerprint prefix>/<workspace>: {logs:?}");

    // Reads and writes go through it.
    let mut c = case.pair.client();
    assert_eq!(case.call(&mut c, "fs_read_text", json!({ "path": format!("{d}/a.txt") })), Ok(json!("hello\n")));
    assert_eq!(
        case.call(&mut c, "fs_write_text", json!({ "path": format!("{d}/a.txt"), "contents": "bye\n" })),
        Ok(Value::Null)
    );
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "bye\n");
}

/// The device pipes a stream into hut-server only for a paired client: once
/// it has forgotten local, local's commands fail and nothing is installed,
/// downloaded or spawned for it.
#[test]
fn a_client_the_device_does_not_trust_gets_no_server() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-unpaired", |_, _| {});
    let id = case.pair.local_id_on_remote();
    case.pair.remote.client().call("peer_unpair", json!({ "id": id })).expect("remote: peer_unpair");

    let mut c = case.pair.client();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("an unpaired client's command ran");
    assert!(!err.is_empty());
    assert!(case.installed().is_empty(), "installed for an untrusted client: {:?}", case.installed());
    assert!(case.assets.requests().is_empty(), "downloaded for an untrusted client: {:?}", case.assets.requests());
    assert!(hut_servers(case.home()).is_empty(), "spawned for an untrusted client: {:?}", hut_servers(case.home()));
    assert_ne!(case.state()["state"], "connected");
}

/// Unpairing a device closes its live session at once: local's chip for it
/// goes back to idle before the next command, and the device's proxy for
/// the link exits, rather than the link surviving until it drops.
#[test]
fn unpairing_a_device_closes_its_live_session() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-unpair-live", |_, _| {});
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() })).expect("fs_list at the device");
    assert_eq!(case.state()["state"], "connected");
    let proxies = || hut_servers(case.home()).into_iter().filter(|(_, a)| a.contains(" proxy")).count();
    assert!(proxies() > 0, "no proxy on the device for the live link");

    let mut obs = case.pair.client();
    c.call("peer_unpair", json!({ "id": case.pair.peer_id })).expect("local: peer_unpair");

    assert_eq!(case.state()["state"], "idle", "the unpaired device's session is still up");
    assert!(case.wait_state(&mut obs, "idle", Duration::from_secs(5)).is_some(), "the chip was never told");
    let deadline = Instant::now() + Duration::from_secs(10);
    while proxies() > 0 {
        assert!(Instant::now() < deadline, "the device still serves the unpaired link: {:?}", hut_servers(case.home()));
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A terminal on a paired device is a pty of the hut-server daemon there,
/// and its output crosses to local verbatim as `pty://output/<termId>`.
#[test]
fn a_terminal_on_the_device_runs_under_its_hut_server() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-pty", |_, _| {});
    let mut c = case.pair.client();
    let term = "peer-pty-t1";
    let home = case.home().to_string_lossy().into_owned();
    case.call(&mut c, "pty_spawn", json!({ "termId": term, "cwd": home, "cols": 100, "rows": 30 }))
        .expect("pty_spawn at the device");
    case.call(
        &mut c,
        "pty_write",
        json!({ "termId": term, "data": "printf 'hut%s:%s\\n' -peer \"$(ps -o command= -p $PPID)\"\n" }),
    )
    .expect("pty_write");

    let mut seen = String::new();
    let deadline = Instant::now() + Duration::from_secs(20);
    let event = format!("pty://output/{term}");
    while !seen.contains("hut-peer:") || !seen[seen.find("hut-peer:").unwrap()..].contains('\n') {
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero(), "no output from the device's shell: {seen:?}");
        if let Some((_, p)) = c.wait_event(left, |n, _| n == event) {
            seen.push_str(&pty_text(&p));
        }
    }
    let line = seen[seen.find("hut-peer:").unwrap()..].lines().next().unwrap().to_string();
    assert!(
        line.contains(&case.release.binary_name()) && line.contains(" run"),
        "the shell's parent is the device's hut-server daemon: {line:?}"
    );
    assert_eq!(case.state()["state"], "connected", "the terminal rode the workspace's session");
    case.call(&mut c, "pty_kill", json!({ "termId": term })).expect("pty_kill");
}

// --- T7.2: the client's exact version ----------------------------------------------------

/// Build skew is harmless: a device on another build, with its own
/// hut-server and its own manifest, installs and runs the CLIENT's version,
/// checked against the manifest the client sent. Before Phase 7 this pair
/// was told to "update the older machine".
#[test]
fn a_device_on_another_build_serves_the_clients_version() {
    if !enabled() {
        return;
    }
    const OLDER: &str = "26.1.0";
    let case = Case::start("peer-skew", |opts, _| {
        let release = host_release();
        opts.remote_env.extend([
            ("HUT_APP_VERSION".to_string(), OLDER.to_string()),
            ("HUT_SERVER_MANIFEST".to_string(), release.other_version_manifest(OLDER).to_string_lossy().into_owned()),
        ]);
        // The device's own hut-server, which must not be what the client
        // gets: it would fail every request.
        opts.remote_setup = Some(Box::new(|home: &Path| {
            let dir = home.join(".hut_server");
            std::fs::create_dir_all(&dir).unwrap();
            let own = dir.join(format!("hut-server-stable-{OLDER}"));
            std::fs::write(&own, "#!/bin/sh\necho 'the device ran its own hut-server' >&2\nexit 1\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&own, std::fs::Permissions::from_mode(0o755)).unwrap();
        }));
    });
    assert_ne!(case.release.version, OLDER);

    let mut c = case.pair.client();
    let rows = c.call("peer_list", json!({})).expect("peer_list");
    assert_ne!(rows[0]["degraded"], true, "a device on another build is not degraded: {rows}");
    let listing = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the client's version serves the workspace");
    assert!(listing["entries"].is_array());
    assert_eq!(case.state()["state"], "connected");
    let mut expected = vec![case.release.binary_name(), format!("hut-server-stable-{OLDER}")];
    expected.sort();
    assert_eq!(case.installed(), expected, "the client's version beside the device's own");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);
    let daemons = case.daemons();
    assert_eq!(daemons.len(), 1, "{daemons:?}");
    assert!(daemons[0].1.contains(&case.release.binary_name()), "{daemons:?}");
}

/// The device checks what it downloaded against the CLIENT's manifest: a
/// client whose manifest doesn't vouch for the published binary gets a
/// `Verify` error, and nothing lands at the final path, even though the
/// device's own manifest would have accepted it.
#[test]
fn a_download_the_clients_manifest_does_not_vouch_for_is_refused() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-wrong-sha", |opts, _| {
        let release = host_release();
        for (k, v) in opts.local_env.iter_mut() {
            if k == "HUT_SERVER_MANIFEST" {
                *v = release.wrong_manifest.to_string_lossy().into_owned();
            }
        }
        opts.remote_env.push(("HUT_SERVER_MANIFEST".into(), release.manifest.to_string_lossy().into_owned()));
    });
    let mut c = case.pair.client();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("an unvouched binary served the workspace");
    assert!(!err.is_empty());

    let state = case.state();
    assert_eq!(state["state"], "disconnected", "{state}");
    let e = &state["error"];
    assert_eq!((e["stage"].as_str(), e["kind"].as_str(), e["remedy"].as_str()), (Some("verify"), Some("bug"), Some("copy_diagnostics")), "{state}");
    let tried: Vec<String> = serde_json::from_value(e["tried"].clone()).unwrap();
    let mismatches: Vec<&String> = tried.iter().filter(|t| t.contains(WRONG_SHA)).collect();
    assert!(!mismatches.is_empty(), "tried names the expected hash: {tried:?}");
    assert!(mismatches.iter().all(|t| t.contains(&case.release.binary_sha256)), "and the one it got: {tried:?}");
    assert!(!case.client_binary().exists(), "an unverified binary was installed");
    assert!(hut_servers(case.home()).is_empty(), "{:?}", hut_servers(case.home()));
}

/// A device with no route to the release host gets the client's copy: the
/// device tries first, then the client downloads it (and caches it) and
/// uploads it over the link. The install is the same binary either way.
#[test]
fn a_device_that_cannot_reach_the_release_host_gets_the_clients_copy() {
    if !enabled() {
        return;
    }
    // Two servers: the one the device is sent to refuses everything, and
    // the one only this machine uses serves the release.
    let blocked = AssetServer::with(host_release());
    blocked.fail_with(403);
    let blocked_base = blocked.base();
    let case = Case::start("peer-upload", |opts, open| {
        for env in [&mut opts.local_env, &mut opts.remote_env] {
            for (k, v) in env.iter_mut() {
                if k == "HUT_SERVER_RELEASE_BASE" {
                    *v = blocked_base.clone();
                }
            }
        }
        opts.local_env.push(("HUT_SERVER_RELEASE_BASE_LOCAL".into(), open.base()));
    });
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the uploaded copy serves the workspace");
    assert_eq!(case.state()["state"], "connected");

    assert!(!blocked.requests().is_empty(), "the device tried the release host first");
    assert!(
        case.assets.requests().iter().any(|p| p.ends_with(&case.release.asset)),
        "the client downloaded it: {:?}",
        case.assets.requests()
    );
    let cached = case.pair.local.home.join(".term-hut/server-cache").join(&case.release.asset);
    assert_eq!(sha256_hex(&std::fs::read(&cached).expect("the client cached it")), case.release.gz_sha256);
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);
}

/// A client whose own download of the copy is slow (longer than the
/// device's stall limit for an upload, 30 s) is waited on: it tells the
/// device it is still fetching, and the device doesn't give up on it, so
/// the workspace is served with the client's copy rather than failing with
/// a made-up stall.
#[test]
fn a_client_slow_to_download_its_copy_is_waited_on() {
    if !enabled() {
        return;
    }
    let blocked = AssetServer::with(host_release());
    blocked.fail_with(403);
    let blocked_base = blocked.base();
    let case = Case::start("peer-slow-local", |opts, open| {
        for env in [&mut opts.local_env, &mut opts.remote_env] {
            for (k, v) in env.iter_mut() {
                if k == "HUT_SERVER_RELEASE_BASE" {
                    *v = blocked_base.clone();
                }
            }
        }
        opts.local_env.push(("HUT_SERVER_RELEASE_BASE_LOCAL".into(), open.base()));
        open.trickle(Duration::from_secs(34));
    });
    let started = Instant::now();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the client's slow copy serves the workspace");
    assert!(started.elapsed() > Duration::from_secs(30), "the download wasn't slow: {:?}", started.elapsed());
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);
}

/// A client that goes silent halfway through uploading its copy (a laptop
/// that sleeps mid-upload, its half-open link never closing) holds up no
/// other client of the device: a second paired client, which has to upload
/// too, is served while the first is still silent. The device stops
/// waiting on the silent upload by itself, and its partial copy goes.
#[test]
fn a_client_silent_mid_upload_does_not_hold_up_another() {
    if !enabled() {
        return;
    }
    let dead = dead_base();
    let case = Case::start("peer-silent-upload", |opts, _| {
        for env in [&mut opts.local_env, &mut opts.remote_env] {
            for (k, v) in env.iter_mut() {
                if k == "HUT_SERVER_RELEASE_BASE" {
                    *v = dead.clone();
                }
            }
        }
    });
    // Neither machine can download; both clients hold the release in their
    // cache, so each connect uploads it.
    let seed = |home: &Path| {
        let cache = home.join(".term-hut/server-cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::copy(&case.release.gz, cache.join(&case.release.asset)).unwrap();
    };
    seed(&case.pair.local.home);
    let sleeper = case.pair.add_client(
        "peer-silent-upload-sleeper",
        vec![
            ("HUT_SERVER_RELEASE_BASE".into(), dead.clone()),
            ("HUT_SERVER_MANIFEST".into(), case.release.manifest.to_string_lossy().into_owned()),
        ],
    );
    seed(&sleeper.daemon.home);
    let partial = |installed: &[String]| installed.iter().any(|n| n.contains("-download-"));

    // The sleeper's link goes silent once a megabyte of its upload is out.
    let relay = relay_for(&sleeper.daemon);
    relay.stall_after(1024 * 1024);
    let mut s = sleeper.daemon.client();
    let args = json!({ "path": case.home().to_string_lossy(), "conn": { "kind": "peer", "id": sleeper.peer_id } });
    let stuck = std::thread::spawn(move || s.call("fs_list", args));
    assert!(
        eventually(Duration::from_secs(30), || relay.is_stalled() && partial(&case.installed())),
        "the sleeper's upload never started: {:?}",
        case.installed()
    );

    let started = Instant::now();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the second client is served while the first is silent");
    assert!(started.elapsed() < Duration::from_secs(20), "the second client waited {:?}", started.elapsed());
    assert!(relay.is_stalled(), "the first client was silent all along");
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);

    assert!(
        eventually(Duration::from_secs(120), || !partial(&case.installed())),
        "the device still waits on the silent upload: {:?}",
        case.installed()
    );
    // The sleeper's own call ends when its connect gives up; nothing here
    // waits for it.
    drop(stuck);
}

/// No route to a release host from either machine: the client's cached copy
/// is uploaded.
#[test]
fn with_no_route_anywhere_the_clients_cache_is_uploaded() {
    if !enabled() {
        return;
    }
    let dead = dead_base();
    let case = Case::start("peer-cache", |opts, _| {
        for env in [&mut opts.local_env, &mut opts.remote_env] {
            for (k, v) in env.iter_mut() {
                if k == "HUT_SERVER_RELEASE_BASE" {
                    *v = dead.clone();
                }
            }
        }
    });
    let cache = case.pair.local.home.join(".term-hut/server-cache");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::copy(&case.release.gz, cache.join(&case.release.asset)).unwrap();

    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the cached copy serves the workspace");
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);
}

/// The client's copy crossing the link is the upload stage, as an SSH
/// upload is: while its bytes are on the way (at a slow link's pace here),
/// the chip says `uploading_server`, not `downloading_server`, which a
/// cache hit never did.
#[test]
fn the_clients_copy_crossing_the_link_shows_as_uploading() {
    if !enabled() {
        return;
    }
    let dead = dead_base();
    let case = Case::start("peer-upload-stage", |opts, _| {
        for env in [&mut opts.local_env, &mut opts.remote_env] {
            for (k, v) in env.iter_mut() {
                if k == "HUT_SERVER_RELEASE_BASE" {
                    *v = dead.clone();
                }
            }
        }
    });
    let cache = case.pair.local.home.join(".term-hut/server-cache");
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::copy(&case.release.gz, cache.join(&case.release.asset)).unwrap();
    let relay = case.pair.relay();
    relay.throttle(512 * 1024);

    let call = case.spawn_call("fs_list", json!({ "path": case.home().to_string_lossy() }));
    let arriving = || {
        files_under(&case.home().join(".hut_server"))
            .iter()
            .any(|p| p.to_string_lossy().contains("-download-") && p.metadata().is_ok_and(|m| m.len() > 0))
    };
    assert!(eventually(Duration::from_secs(30), arriving), "the copy never started across: {:?}", case.installed());
    let mut seen = Value::Null;
    let uploading = eventually(Duration::from_secs(3), || {
        seen = case.state();
        seen["status"] == "uploading_server"
    });
    assert!(uploading, "the copy is on its way: {seen}");
    assert!(arriving(), "still on its way: {:?}", case.installed());

    relay.throttle(0);
    call.join().unwrap().expect("the uploaded copy serves the workspace");
    assert_eq!(case.state()["state"], "connected");
}

// --- T7.4a: install failures and an absent device ----------------------------------------

/// The release host refuses both machines and there is nothing cached: the
/// same `RemoteError` as SSH's, with every attempt in `tried[]`.
#[test]
fn forbidden_everywhere_is_a_download_error_with_what_was_tried() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-forbidden", |_, assets| assets.fail_with(403));
    let mut obs = case.pair.client();
    let mut c = case.pair.client();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("nothing to install from");
    assert!(!err.is_empty());

    let state = case.state();
    assert_eq!(state["state"], "disconnected", "{state}");
    let e = &state["error"];
    assert_eq!(
        (e["stage"].as_str(), e["kind"].as_str(), e["remedy"].as_str()),
        (Some("download"), Some("fixable"), Some("copy_install_command")),
        "{state}"
    );
    let tried: Vec<String> = serde_json::from_value(e["tried"].clone()).unwrap();
    assert!(tried.len() >= 2, "the device's download and the client's: {tried:?}");
    assert!(tried.iter().all(|t| t.contains("403")), "{tried:?}");
    assert!(case.installed().is_empty(), "{:?}", case.installed());

    let events = drain_events(&mut obs, Duration::from_secs(2));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == case.conn()).collect();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0]["error"], state["error"]);
}

/// A device whose home can't execute what it installs (every file in
/// `~/.hut_server` denied execute, as on a `noexec` mount): the install
/// moves to `$XDG_DATA_HOME/term-hut/server` and runs from there, and the
/// next connect finds it there without installing again.
#[test]
fn a_device_home_that_cannot_execute_installs_into_the_xdg_dir() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-noexec", |opts, _| {
        opts.remote_env.push(("XDG_DATA_HOME".into(), "{home}/xdg-data".into()));
    });
    let default_dir = case.home().join(".hut_server");
    std::fs::create_dir_all(&default_dir).unwrap();
    let denied = std::process::Command::new("chmod")
        .args(["+a", "everyone deny execute,file_inherit,only_inherit"])
        .arg(&default_dir)
        .status()
        .unwrap();
    assert!(denied.success(), "chmod +a");
    let xdg_binary = case.home().join("xdg-data/term-hut/server").join(case.release.binary_name());

    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect("the XDG dir's copy serves the workspace");
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(&xdg_binary).expect("installed into the XDG dir")), case.release.binary_sha256);
    assert!(!case.client_binary().exists(), "the binary that can't run is gone");
    let daemons = case.daemons();
    assert_eq!(daemons.len(), 1, "{daemons:?}");
    assert!(daemons[0].1.contains("xdg-data/term-hut/server"), "{daemons:?}");

    // The next connect (a fresh daemon after this one dies) runs the XDG
    // dir's binary as it is.
    let downloads = case.assets.requests().len();
    let mut obs = case.pair.client();
    let killed = std::process::Command::new("kill").args(["-9", &daemons[0].0.to_string()]).status().unwrap();
    assert!(killed.success());
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() })).expect("served again");
    obs.wait_event(Duration::from_secs(30), |n, p| n == "remote://restarted" && p["conn"] == case.conn())
        .expect("remote://restarted");
    assert_eq!(case.assets.requests().len(), downloads, "installed again: {:?}", case.assets.requests());
    let after = case.daemons();
    assert_eq!(after.len(), 1, "{after:?}");
    assert_ne!(after[0].0, daemons[0].0, "a fresh daemon");
    assert!(after[0].1.contains("xdg-data/term-hut/server"), "{after:?}");
}

/// A device that is off (its daemon gone, the port refusing): five commands
/// fail together as ONE `Transient` incident at `Connect` that says the
/// device is offline or asleep, not a stack of transport errors.
#[test]
fn an_offline_device_is_one_transient_incident() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-offline", |_, _| {});
    let conn = case.conn();
    let Case { pair, assets: _assets, _serial, .. } = case;
    let PeerPair { local, remote, .. } = pair;
    let remote_home = remote.home.clone();
    drop(remote);
    assert!(eventually(Duration::from_secs(20), || !remote_home.exists()), "the device never went away");

    let mut obs = local.client();
    let threads: Vec<_> = (0..5)
        .map(|_| {
            let mut c = local.client();
            let conn = conn.clone();
            std::thread::spawn(move || c.call("fs_list", json!({ "path": "/tmp", "conn": conn })))
        })
        .collect();
    let started = Instant::now();
    let errors: Vec<String> = threads.into_iter().map(|t| t.join().unwrap().expect_err("the device is off")).collect();
    assert!(started.elapsed() < Duration::from_secs(15), "a refused device took {:?}", started.elapsed());
    for e in &errors {
        assert!(e.contains("the device is offline or asleep"), "{e:?}");
    }

    let events = drain_events(&mut obs, Duration::from_secs(2));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == conn).collect();
    assert_eq!(incidents.len(), 1, "one incident for five commands: {incidents:?}");
    let error = &incidents[0]["error"];
    assert_eq!((error["stage"].as_str(), error["kind"].as_str()), (Some("connect"), Some("transient")), "{error}");
    assert!(error["tried"].as_array().map_or(0, Vec::len) <= 1, "one reason, not a stack: {error}");

    let state = local.client().call("remote_state", json!({ "conn": conn })).expect("remote_state");
    assert_eq!(state["state"], "disconnected", "{state}");
    assert_eq!(state["error"], *error);
}

/// Another machine answering at the device's address (here, local's own
/// peer port, whose certificate is local's) is not a sleeping device: the
/// pinned certificate didn't match, which retrying can't fix. It is a
/// `Handshake` error that says so, not "offline or asleep".
#[test]
fn another_machine_at_the_devices_address_is_a_pairing_problem() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-imposter", |_, _| {});
    let path = case.pair.local.home.join(".term.hut/peer/pairings.json");
    let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    doc["pairings"][0]["address"] = json!(format!("127.0.0.1:{}", case.pair.local_port));
    std::fs::write(&path, doc.to_string()).unwrap();

    let mut c = case.pair.client();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("another machine served the device's workspace");
    assert!(!err.contains("offline or asleep"), "{err:?}");

    let state = case.state();
    assert_eq!(state["state"], "disconnected", "{state}");
    let e = &state["error"];
    assert_eq!((e["stage"].as_str(), e["kind"].as_str()), (Some("handshake"), Some("fixable")), "{state}");
    assert_eq!(e["retryable"], false, "{state}");
    assert!(e["detail"].as_str().unwrap_or_default().contains("certificate"), "names the mismatch: {state}");
    assert!(hut_servers(case.home()).is_empty(), "{:?}", hut_servers(case.home()));
}

/// A device that is asleep answers nothing at all: the first command still
/// comes back, `Transient`, "the device is offline or asleep", within the
/// initial connect's 60 s.
#[test]
fn a_silent_device_is_offline_or_asleep() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-silent", |_, _| {});
    let relay = case.pair.relay();
    relay.stall();
    let mut c = case.pair.client();
    let started = Instant::now();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("a silent device served a command");
    assert!(started.elapsed() < Duration::from_secs(65), "took {:?}", started.elapsed());
    assert!(err.contains("the device is offline or asleep"), "{err:?}");
    let state = case.state();
    assert_eq!((state["error"]["stage"].as_str(), state["error"]["kind"].as_str()), (Some("connect"), Some("transient")), "{state}");
}

// --- T7.3: Phase 5 over mTLS ------------------------------------------------------------

/// The link goes silent with requests in flight: the heartbeat notices, the
/// chip says `reconnecting`, requests made meanwhile are queued, and when
/// the link is back every request resolves exactly once on the SAME daemon
/// (a create or rename run twice would answer `exists:` or "source no
/// longer exists").
#[test]
fn a_stalled_link_resolves_every_request_exactly_once() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-stall", |opts, _| {
        opts.local_env.push(("HUT_REMOTE_HEARTBEAT_MS".into(), "500".into()));
    });
    let relay = case.pair.relay();
    let dir = case.scratch("stall", &[("r.txt", "read me\n"), ("a.txt", "rename me\n")]);
    let d = dir.to_string_lossy().into_owned();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": d })).expect("warm session");
    let daemon = case.daemons();
    assert_eq!(daemon.len(), 1, "{daemon:?}");
    let mut obs = case.pair.client();

    relay.stall();
    let read = case.spawn_call("fs_read_text", json!({ "path": format!("{d}/r.txt") }));
    let create = case.spawn_call("fs_create", json!({ "path": format!("{d}/new.txt"), "isDir": false }));
    assert!(case.wait_state(&mut obs, "reconnecting", Duration::from_secs(20)).is_some(), "the heartbeat noticed");
    let rename = case.spawn_call(
        "fs_rename",
        json!({ "from": format!("{d}/a.txt"), "to": format!("{d}/b.txt"), "overwrite": false, "keepBoth": false }),
    );
    let write = case.spawn_call("fs_write_text", json!({ "path": format!("{d}/r.txt"), "contents": "after the stall\n" }));
    std::thread::sleep(Duration::from_secs(2));
    relay.open();

    assert_eq!(read.join().unwrap(), Ok(json!("read me\n")), "the read resolves once, with the old text");
    assert_eq!(create.join().unwrap(), Ok(Value::Null), "created once");
    assert_eq!(rename.join().unwrap(), Ok(json!({ "path": format!("{d}/b.txt") })), "renamed once");
    assert_eq!(write.join().unwrap(), Ok(Value::Null));
    assert_eq!(std::fs::read_to_string(dir.join("r.txt")).unwrap(), "after the stall\n");
    assert_eq!(std::fs::read_to_string(dir.join("new.txt")).unwrap(), "");
    assert!(!dir.join("a.txt").exists());
    assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap(), "rename me\n");

    assert!(case.wait_state(&mut obs, "connected", Duration::from_secs(60)).is_some(), "reconnected");
    assert_eq!(case.daemons(), daemon, "the same daemon: a resync, not a restart");
    let events = drain_events(&mut obs, Duration::from_secs(2));
    assert!(named(&events, "remote://restarted").is_empty(), "{events:?}");
    assert!(named(&events, "remote://incident").is_empty(), "a link that came back is no incident: {events:?}");
}

/// A device that sleeps past the reconnect attempts: the workspace goes
/// `disconnected` with one `Transient` "offline or asleep" incident, the
/// requests waiting on it fail together, and when the device wakes the
/// background retry reconnects with nobody pressing anything.
#[test]
fn a_sleeping_device_reconnects_on_its_own_when_it_wakes() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-sleep", |opts, _| fast_recovery(opts));
    let relay = case.pair.relay();
    let dir = case.scratch("sleep", &[("r.txt", "read me\n")]);
    let d = dir.to_string_lossy().into_owned();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": d })).expect("warm session");
    let mut obs = case.pair.client();

    relay.stall();
    let waiting: Vec<_> = [
        ("fs_list", json!({ "path": d })),
        ("fs_read_text", json!({ "path": format!("{d}/r.txt") })),
        ("git_status", json!({ "path": d })),
    ]
    .into_iter()
    .map(|(cmd, args)| case.spawn_call(cmd, args))
    .collect();

    let down = case.wait_state(&mut obs, "disconnected", Duration::from_secs(60)).expect("3 failed attempts end disconnected");
    assert_eq!(down["error"]["kind"], "transient", "{down}");
    assert!(
        down["error"]["detail"].as_str().unwrap_or_default().contains("the device is offline or asleep"),
        "{down}"
    );
    for w in waiting {
        assert!(w.join().unwrap().is_err(), "a request waiting on the lost link fails when it is disconnected");
    }
    let asked = Instant::now();
    let err = case.call(&mut c, "fs_list", json!({ "path": d })).expect_err("disconnected");
    assert!(asked.elapsed() < Duration::from_secs(5), "failed fast, not after another round");
    assert!(err.contains("the device is offline or asleep"), "{err:?}");
    let events = drain_events(&mut obs, Duration::from_secs(1));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == case.conn()).collect();
    assert_eq!(incidents.len(), 1, "one incident for every waiting request: {incidents:?}");

    // The device wakes.
    relay.open();
    assert!(case.wait_state(&mut obs, "connected", Duration::from_secs(60)).is_some(), "the background retry reconnects");
    assert_eq!(case.call(&mut c, "fs_read_text", json!({ "path": format!("{d}/r.txt") })), Ok(json!("read me\n")));
    let more = drain_events(&mut obs, Duration::from_secs(1));
    assert!(named(&more, "remote://incident").is_empty(), "{more:?}");
}

/// The daemon on the device is killed while a rename it never answered
/// hangs (`HUT_SERVER_FAULT=hang@fs_rename` on the device), with a read in
/// flight: a fresh daemon replaces it, the read is retried transparently,
/// and the rename is verified on the device, reported, and never resent.
#[test]
fn a_killed_daemon_on_the_device_never_applies_a_mutation_twice() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-kill", |opts, _| {
        opts.remote_env.push(("HUT_SERVER_FAULT".into(), "hang@fs_rename".into()));
        opts.local_env.push(("HUT_REMOTE_HEARTBEAT_MS".into(), "1000".into()));
    });
    let dir = case.scratch("kill", &[("a.txt", "rename me\n"), ("r.txt", "read me\n")]);
    let d = dir.to_string_lossy().into_owned();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": d })).expect("warm session");
    let before = case.daemons();
    assert_eq!(before.len(), 1, "{before:?}");
    let mut obs = case.pair.client();

    let rename = case.spawn_call(
        "fs_rename",
        json!({ "from": format!("{d}/a.txt"), "to": format!("{d}/b.txt"), "overwrite": false, "keepBoth": false }),
    );
    assert!(
        eventually(Duration::from_secs(20), || case.server_logs().contains("injected fault: hang@fs_rename")),
        "the daemon never reached the rename"
    );
    let read = case.spawn_call("fs_read_text", json!({ "path": format!("{d}/r.txt") }));
    std::thread::sleep(Duration::from_millis(500));
    let status = std::process::Command::new("kill").args(["-9", &before[0].0.to_string()]).status().unwrap();
    assert!(status.success());

    assert_eq!(read.join().unwrap(), Ok(json!("read me\n")), "the read is retried");
    let renamed = rename.join().unwrap();
    assert!(renamed.is_err(), "an unverified rename that didn't happen is reported, got {renamed:?}");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "rename me\n", "never resent blindly");
    assert!(!dir.join("b.txt").exists());

    let (_, restarted) = obs
        .wait_event(Duration::from_secs(30), |n, p| n == "remote://restarted" && p["conn"] == case.conn())
        .expect("remote://restarted");
    assert_eq!(restarted["rehydrated"], 0);
    let after = case.daemons();
    assert_eq!(after.len(), 1, "{after:?}");
    assert_ne!(after[0].0, before[0].0, "a fresh daemon");
}

/// A watch outlives the daemon that served it: after a kill -9 on the
/// device, the fresh daemon is given the watch again, and a change is still
/// reported here as `fs://changed`.
#[test]
fn a_restarted_daemon_on_the_device_gets_its_watches_back() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-rehydrate", |opts, _| {
        opts.local_env.push(("HUT_REMOTE_HEARTBEAT_MS".into(), "1000".into()));
    });
    let dir = case.scratch("rehydrate", &[("seed.txt", "x")]);
    let d = dir.to_string_lossy().into_owned();
    let mut c = case.pair.client();
    case.call(&mut c, "fs_watch", json!({ "path": d })).expect("fs_watch at the device");
    let before = case.daemons();
    assert_eq!(before.len(), 1, "{before:?}");

    // Watching works before the kill...
    std::fs::write(dir.join("one.txt"), "1").unwrap();
    let changed = c.wait_event(Duration::from_secs(10), |n, p| n == "fs://changed" && p.to_string().contains("rehydrate"));
    assert!(changed.is_some(), "no fs://changed from the device's watch");

    let status = std::process::Command::new("kill").args(["-9", &before[0].0.to_string()]).status().unwrap();
    assert!(status.success());
    let (_, restarted) = c
        .wait_event(Duration::from_secs(30), |n, p| n == "remote://restarted" && p["conn"] == case.conn())
        .expect("remote://restarted");
    assert!(restarted["rehydrated"].as_u64().unwrap_or(0) >= 1, "the watch was given back: {restarted}");

    // ...and after it.
    let _ = drain_events(&mut c, Duration::from_millis(500));
    std::fs::write(dir.join("two.txt"), "2").unwrap();
    let changed = c.wait_event(Duration::from_secs(10), |n, p| n == "fs://changed" && p.to_string().contains("rehydrate"));
    assert!(changed.is_some(), "the fresh daemon doesn't watch the tree");
}

/// A language server outlives the daemon that ran it: after a kill -9 on
/// the device, the fresh daemon starts it again with no new `lsp_start`
/// from here, `lsp_status` shows it, and hover answers.
#[test]
fn a_restarted_daemon_on_the_device_gets_its_language_servers_back() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-rehydrate-lsp", |opts, _| {
        opts.local_env.push(("HUT_REMOTE_HEARTBEAT_MS".into(), "1000".into()));
    });
    let root = case.scratch("lsp", &[("main.rs", "fn main() {}\n")]).to_string_lossy().into_owned();
    let log = case.home().join("stub-lsp.log");
    let stub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/stub-lsp.py");
    let cmd = json!(["env", format!("HUT_STUB_LSP_LOG={}", log.display()), "python3", stub.to_string_lossy()]);
    let initialized = || -> Vec<String> {
        std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.strip_suffix(" initialize").map(str::to_string))
            .collect()
    };
    let mut c = case.pair.client();
    let started = case.call(&mut c, "lsp_start", json!({ "root": root, "cmd": cmd })).expect("lsp_start at the device");
    assert_eq!(started["state"], "ready", "{started}");
    let before = case.daemons();
    assert_eq!(before.len(), 1, "{before:?}");

    let status = std::process::Command::new("kill").args(["-9", &before[0].0.to_string()]).status().unwrap();
    assert!(status.success());
    let (_, restarted) = c
        .wait_event(Duration::from_secs(30), |n, p| n == "remote://restarted" && p["conn"] == case.conn())
        .expect("remote://restarted");
    assert!(restarted["rehydrated"].as_u64().unwrap_or(0) >= 1, "the server was given back: {restarted}");
    assert!(
        eventually(Duration::from_secs(10), || initialized().len() == 2),
        "the fresh daemon never started the server: {:?}",
        initialized()
    );
    let status = case.call(&mut c, "lsp_status", json!({ "root": root, "cmd": cmd })).expect("lsp_status");
    assert_eq!(status["state"], "ready", "{status}");
    let text = "fn main() {\n    let needle = 1;\n}\n";
    let hover = case
        .call(
            &mut c,
            "lsp_hover",
            json!({ "root": root, "path": format!("{root}/main.rs"), "langId": "rust", "cmd": cmd, "line": 1, "character": 9, "text": text }),
        )
        .expect("lsp_hover");
    assert_eq!(hover["contents"]["value"], "`needle`", "{hover}");
    assert_eq!(initialized().len(), 2, "hover started yet another server: {:?}", initialized());
}

// --- T7.4: relay parity -------------------------------------------------------------------

/// The device's workspace document arrives re-labelled as `peer://anchors`,
/// tagged with the device, and never as this machine's `anchors://changed`.
#[test]
fn the_devices_workspace_document_arrives_as_peer_anchors() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-anchors", |_, _| {});
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() })).expect("warm session");
    let _ = drain_events(&mut c, Duration::from_millis(500));

    let anchor = "peer-relay-anchor";
    case.pair
        .remote
        .client()
        .call(
            "anchors_apply",
            json!({ "ops": [{ "op": "upsert", "anchor": { "id": anchor, "path": case.home().to_string_lossy() } }] }),
        )
        .expect("remote: anchors_apply");

    let (_, tagged) = c
        .wait_event(Duration::from_secs(10), |n, p| n == "peer://anchors" && p.to_string().contains(anchor))
        .expect("the device's workspace document as peer://anchors");
    assert_eq!(tagged["peerId"], case.pair.peer_id, "{tagged}");
    assert!(tagged["doc"]["anchors"].as_array().is_some_and(|a| a.iter().any(|x| x["id"] == anchor)), "{tagged}");

    let events = drain_events(&mut c, Duration::from_secs(2));
    assert!(
        named(&events, "anchors://changed").iter().all(|p| !p.to_string().contains(anchor)),
        "the device's document arrived as our own: {events:?}"
    );
}

// --- T8.1: failure-matrix rows over a paired device ----------------------------------------

/// A corrupt hut-server already at the client's version on the device (it
/// prints nothing and runs nothing): deleted and reinstalled ONCE from the
/// release, and the workspace connects on the good copy.
#[test]
fn a_corrupt_binary_on_the_device_is_reinstalled_once() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-corrupt", |opts, _| {
        let name = host_release().binary_name();
        opts.remote_setup = Some(Box::new(move |home: &Path| {
            let dir = home.join(".hut_server");
            std::fs::create_dir_all(&dir).unwrap();
            let bad = dir.join(name);
            std::fs::write(&bad, "#!/bin/sh\necho 'not hut-server' >&2\nexit 3\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o755)).unwrap();
        }));
    });
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() })).expect("the reinstalled copy serves");
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256, "reinstalled");
    let asset_gets: Vec<String> =
        case.assets.requests().into_iter().filter(|p| p.ends_with(&case.release.asset)).collect();
    assert_eq!(asset_gets.len(), 1, "reinstalled once: {:?}", case.assets.requests());
    assert_eq!(case.installed(), vec![case.release.binary_name()], "nothing else left in the server dir");
    let daemons = case.daemons();
    assert_eq!(daemons.len(), 1, "{daemons:?}");
}

/// The device's own download is cut off mid-transfer (its `curl` killed
/// while the release trickles in): nothing half-written ever sits at the
/// final path, and the retry starts clean and installs the whole binary.
#[test]
fn an_interrupted_download_on_the_device_leaves_no_binary_and_the_retry_starts_clean() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-interrupted", |_, assets| assets.trickle(Duration::from_secs(60)));
    let home = case.home().to_string_lossy().into_owned();
    let first = case.spawn_call("fs_list", json!({ "path": home }));

    let base = case.assets.base();
    let mut curl = None;
    assert!(
        eventually(Duration::from_secs(30), || {
            let out = std::process::Command::new("/bin/ps").args(["-axo", "pid=,command="]).output().expect("ps");
            curl = String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::trim)
                .find(|l| l.contains("curl") && l.contains(&base))
                .and_then(|l| l.split_once(' ')?.0.parse::<u32>().ok());
            curl.is_some()
        }),
        "the device never started downloading from {base}"
    );
    std::thread::sleep(Duration::from_secs(2));
    let killed = std::process::Command::new("kill").args(["-9", &curl.unwrap().to_string()]).status().unwrap();
    assert!(killed.success());
    std::thread::sleep(Duration::from_millis(200));
    assert!(!case.client_binary().exists(), "a partial download sits at the final path");

    case.assets.steady();
    first.join().unwrap().expect("the retry installs the whole binary");
    assert_eq!(case.state()["state"], "connected");
    assert_eq!(sha256_hex(&std::fs::read(case.client_binary()).unwrap()), case.release.binary_sha256);
    assert_eq!(case.installed(), vec![case.release.binary_name()], "no transfer temp left behind");
}

/// A device home too long for the daemon's socket paths (every harness
/// home is, and this one more so): the state dir moves to the short
/// `/tmp/hut-<uid>` (0700), where the daemon's pid file and three sockets
/// are, and nothing binds under the home.
#[test]
fn a_device_home_too_long_for_sockets_runs_the_daemon_from_the_short_state_dir() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-long-home-past-the-unix-socket-path-limit", |_, _| {});
    let data = case.home().join("Library/Application Support/term-hut/server_state");
    assert!(data.as_os_str().len() + "/peer-0000000000000000/w/stdout.sock".len() > 104, "{}", data.display());
    let mut c = case.pair.client();
    case.call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() })).expect("served");
    assert_eq!(case.state()["state"], "connected");
    let daemons = case.daemons();
    assert_eq!(daemons.len(), 1, "{daemons:?}");

    let uid = String::from_utf8(std::process::Command::new("id").arg("-u").output().unwrap().stdout).unwrap();
    let root = PathBuf::from(format!("/tmp/hut-{}", uid.trim()));
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(&root).expect("the short state root").permissions().mode() & 0o777;
    assert_eq!(mode, 0o700, "{}", root.display());
    let state_dir = std::fs::read_dir(&root)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|d| std::fs::read_to_string(d.join("server.pid")).is_ok_and(|p| p.trim() == daemons[0].0.to_string()))
        .unwrap_or_else(|| panic!("no state dir under {} holds the daemon's pid {}", root.display(), daemons[0].0));
    use std::os::unix::fs::FileTypeExt;
    for sock in ["stdin.sock", "stdout.sock", "stderr.sock"] {
        let meta = std::fs::symlink_metadata(state_dir.join(sock)).unwrap_or_else(|e| panic!("{sock}: {e}"));
        assert!(meta.file_type().is_socket(), "{sock} in {}", state_dir.display());
    }
    let daemon_socket = |p: &PathBuf| p.file_name().is_some_and(|n| ["stdin.sock", "stdout.sock", "stderr.sock"].iter().any(|s| n == *s));
    let under_home: Vec<PathBuf> = files_under(case.home()).into_iter().filter(daemon_socket).collect();
    assert!(under_home.is_empty(), "daemon sockets under the long home: {under_home:?}");
}

/// A daemon on the device that panics on every `fs_list`: each panic is a
/// crash the client restarts from, and the third within 5 minutes trips the
/// breaker. The workspace ends `disconnected` with ONE `Bug` at `Session`
/// that carries the panic text and offers the server log.
#[test]
fn a_crash_loop_on_the_device_trips_the_breaker_with_the_panic_text() {
    if !enabled() {
        return;
    }
    let case = Case::start("peer-crash-loop", |opts, _| {
        opts.remote_env.push(("HUT_SERVER_FAULT".into(), "panic@fs_list".into()));
    });
    let mut obs = case.pair.client();
    let mut c = case.pair.client();
    let err = case
        .call(&mut c, "fs_list", json!({ "path": case.home().to_string_lossy() }))
        .expect_err("a daemon that panics on every fs_list answered one");
    assert!(!err.is_empty());

    let state = case.state();
    assert_eq!(state["state"], "disconnected", "{state}");
    let e = &state["error"];
    assert_eq!(
        (e["stage"].as_str(), e["kind"].as_str(), e["remedy"].as_str()),
        (Some("session"), Some("bug"), Some("show_server_log")),
        "{state}"
    );
    assert!(e["detail"].as_str().unwrap_or_default().contains("injected fault: panic@fs_list"), "{state}");
    let events = drain_events(&mut obs, Duration::from_secs(2));
    let incidents: Vec<Value> = named(&events, "remote://incident").into_iter().filter(|i| i["conn"] == case.conn()).collect();
    assert_eq!(incidents.len(), 1, "one incident for the crash loop: {incidents:?}");
    assert_eq!(incidents[0]["error"], state["error"]);
    assert!(eventually(Duration::from_secs(10), || case.daemons().is_empty()), "a tripped breaker starts no more daemons");
}
