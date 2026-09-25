//! The two-daemon peer harness (docs/plans/remote-server.md, T0.2).
//!
//! Two `term-hut web` daemons on this machine, each with its own `$HOME` and
//! so its own device identity and pairing store, paired through the real
//! pairing flow and linked by the real mTLS peer transport:
//!
//! - **remote** is the paired device. It owns the files, and runs every
//!   forwarded command locally, with `conn: null`.
//! - **local** is the machine the user sits at. A client sends it frames with
//!   `conn: {kind: "peer", id}`.
//!
//! A pair runs one of two ways ([`PairOpts::legacy`]):
//!
//! - **legacy** (`HUT_PEER_LEGACY=1` on both daemons): `web::dispatch`
//!   forwards whole frames over the peer link (`dispatch/1`), and the remote
//!   runs them with `conn: null`. Kept until Phase 8 deletes it.
//! - **hut-server** (the default from Phase 7): local runs the workspace on
//!   a `RemoteClient` over `PeerTransport`, and remote pipes the pinned mTLS
//!   stream into a `hut-server proxy` it spawns, installing the client's
//!   exact hut-server first. The release wiring (`HUT_SERVER_RELEASE_BASE`,
//!   `HUT_SERVER_MANIFEST`, ...) is the caller's, in `local_env` and
//!   `remote_env` (see `support::assets`).
//!
//! Pairing is driven exactly as two users would drive it in the Pairing pane:
//! both turn the experiment on, remote arms, local dials remote's pairing
//! port, both see the same six words, and both approve. The harness checks
//! that the two screens really do show the same words before approving.
//!
//! Two daemons on one machine can't both listen on the fixed peer ports
//! (6769 for RPC, 6770 for pairing), so each gets its own pair of ports
//! through `HUT_PEER_PORT`, the RPC port, with pairing one above it. Local
//! dials remote's pairing port by address, so the pairing records that
//! address, and local reaches remote's RPC port through it. mDNS plays no
//! part: both daemons advertise the same host name, so each takes the other's
//! advertisement for its own.
//!
//! The remote daemon runs with a minimal `PATH` plus a stub `claude` in
//! `~/.local/bin`, so an agent launch on it spawns the stub, never the user's
//! real CLI.

use std::net::{SocketAddr, TcpListener};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::daemon::{Daemon, DaemonOpts, WsClient};
use super::assets::HostRelease;
use super::relay::Relay;

/// Two paired daemons.
pub struct PeerPair {
    /// Where the user sits; commands are sent here.
    pub local: Daemon,
    /// The paired device, where commands run.
    pub remote: Daemon,
    /// The remote device's id in local's pairing store: the `id` of the
    /// `{kind: "peer", id}` conn.
    pub peer_id: String,
}

/// A stand-in for the Claude CLI: it echoes its stdin (the agent's FIFO) to
/// stdout (the agent's out.ndjson), line by line, like the one cli.rs's own
/// agent tests use.
const STUB_CLAUDE: &str = "#!/bin/sh\nwhile IFS= read -r l; do printf '%s\\n' \"$l\"; done\n";

/// How to start a pair.
#[derive(Default)]
pub struct PairOpts {
    /// Forward frames over `dispatch/1` (`HUT_PEER_LEGACY=1`) instead of
    /// running the workspace on hut-server.
    pub legacy: bool,
    /// Extra environment for the local daemon (`{home}` is its home).
    pub local_env: Vec<(String, String)>,
    /// Extra environment for the remote daemon (`{home}` is its home).
    pub remote_env: Vec<(String, String)>,
    /// Runs on the remote's fresh home before it starts, after the stub
    /// `claude` is in place.
    pub remote_setup: Option<Box<dyn FnOnce(&Path)>>,
}

impl PairOpts {
    /// A hut-server pair whose paired device installs `release` from the
    /// release base `base`. Only local is told the manifest: the device must
    /// check the download against the one the CLIENT sends (its own embedded
    /// manifest vouches for the published release, not this build). Both
    /// daemons get the base, so it doesn't matter which side decides the URL.
    pub fn server(release: &HostRelease, base: &str) -> PairOpts {
        let manifest = release.manifest.to_string_lossy().into_owned();
        PairOpts {
            legacy: false,
            local_env: vec![
                ("HUT_SERVER_RELEASE_BASE".into(), base.into()),
                ("HUT_SERVER_MANIFEST".into(), manifest),
            ],
            remote_env: vec![("HUT_SERVER_RELEASE_BASE".into(), base.into())],
            remote_setup: None,
        }
    }
}

impl PeerPair {
    /// Start both daemons on the legacy `dispatch/1` link and pair them.
    /// `name` keeps the homes of different suites apart.
    pub fn start_legacy(name: &str) -> PeerPair {
        PeerPair::start_with(name, PairOpts { legacy: true, ..Default::default() })
    }

    /// Start both daemons as `opts` says and pair them.
    pub fn start_with(name: &str, opts: PairOpts) -> PeerPair {
        let (local_port, remote_port) = free_port_pairs();
        let legacy = || opts.legacy.then(|| ("HUT_PEER_LEGACY".to_string(), "1".to_string()));
        let mut remote_env = vec![("HUT_PEER_PORT".to_string(), remote_port.to_string())];
        remote_env.extend(legacy());
        remote_env.extend(opts.remote_env.iter().cloned());
        let mut local_env = vec![("HUT_PEER_PORT".to_string(), local_port.to_string())];
        local_env.extend(legacy());
        local_env.extend(opts.local_env.iter().cloned());
        let remote_setup = opts.remote_setup;
        let remote = Daemon::start(
            &format!("{name}-remote"),
            DaemonOpts { env: remote_env, path: Some(minimal_path()) },
            |home| {
                let bin = home.join(".local/bin");
                std::fs::create_dir_all(&bin).unwrap();
                write_executable(&bin.join("claude"), STUB_CLAUDE);
                if let Some(setup) = remote_setup {
                    setup(home);
                }
            },
        );
        let local = Daemon::start(&format!("{name}-local"), DaemonOpts { env: local_env, path: None }, |_| {});

        let (mut l, mut r) = (local.client(), remote.client());
        for (who, c) in [("local", &mut l), ("remote", &mut r)] {
            c.call("pairing_set_enabled", json!({ "enabled": true }))
                .unwrap_or_else(|e| panic!("{who}: pairing_set_enabled: {e}"));
        }
        r.call("peer_arm", json!({})).unwrap_or_else(|e| panic!("remote: peer_arm: {e}\n{}", remote.log()));

        let ours = l
            .call("peer_pair_start", json!({ "host": "127.0.0.1", "port": remote_port + 1 }))
            .unwrap_or_else(|e| {
                panic!("local: peer_pair_start: {e}\nlocal:\n{}\nremote:\n{}", local.log(), remote.log())
            });
        let theirs = wait_for_session(&mut r);
        assert_eq!(ours["sas"], theirs["sas"], "the two screens show different words");
        assert_eq!(ours["initiated"], true);
        assert_eq!(theirs["initiated"], false);

        // Each answer blocks until both sides have answered, so remote's runs
        // on its own thread and connection.
        let remote_session = theirs["sessionId"].as_str().unwrap().to_string();
        let mut r2 = remote.client();
        let remote_answer = std::thread::spawn(move || {
            r2.call("peer_pair_answer", json!({ "sessionId": remote_session, "approved": true }))
        });
        let outcome = l
            .call("peer_pair_answer", json!({ "sessionId": ours["sessionId"], "approved": true }))
            .unwrap_or_else(|e| panic!("local: peer_pair_answer: {e}\n{}", local.log()));
        let remote_outcome = remote_answer.join().unwrap().expect("remote: peer_pair_answer");
        assert_eq!(outcome["paired"], true, "local did not pair: {outcome}");
        assert_eq!(remote_outcome["paired"], true, "remote did not pair: {remote_outcome}");
        let peer_id = outcome["id"].as_str().expect("pairing id").to_string();

        PeerPair { local, remote, peer_id }
    }

    /// The `conn` that routes a command from local to remote.
    pub fn conn(&self) -> Value {
        json!({ "kind": "peer", "id": self.peer_id })
    }

    /// A client on the local daemon, the way the user's window talks to it.
    pub fn client(&self) -> WsClient {
        self.local.client()
    }

    /// Local's id in REMOTE's pairing store: `peer-<local's fingerprint
    /// prefix>`, the client half of the hut-server identifier remote runs
    /// local's workspaces under.
    pub fn local_id_on_remote(&self) -> String {
        let rows = self.remote.client().call("peer_list", json!({})).expect("remote: peer_list");
        let rows = rows.as_array().expect("peer_list rows");
        assert_eq!(rows.len(), 1, "remote has exactly one pairing: {rows:?}");
        rows[0]["id"].as_str().expect("pairing id").to_string()
    }

    /// Put every byte local sends remote through a relay the case controls:
    /// local's pairing is re-pointed at the relay, which forwards to the
    /// address the pairing recorded.
    pub fn relay(&self) -> Relay {
        let path = self.local.home.join(".term.hut/peer/pairings.json");
        let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let recorded = doc["pairings"][0]["address"].as_str().expect("a recorded address").to_string();
        let upstream: SocketAddr = recorded.parse().unwrap_or_else(|e| panic!("recorded address {recorded}: {e}"));
        let relay = Relay::start(upstream);
        doc["pairings"][0]["address"] = json!(relay.addr().to_string());
        std::fs::write(&path, doc.to_string()).unwrap();
        relay
    }
}

/// The pairing session remote shows once local has dialed it.
fn wait_for_session(remote: &mut WsClient) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let sessions = remote.call("peer_sessions", json!({})).expect("peer_sessions");
        if let Some(s) = sessions.as_array().and_then(|a| a.first()) {
            return s.clone();
        }
        assert!(Instant::now() < deadline, "no pairing session opened on the remote daemon");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Two ports `p`, each with `p` and `p + 1` free (the peer RPC port and the
/// pairing port above it), and no port shared between them.
///
/// They come from below every OS's ephemeral range (macOS starts at 49152,
/// Linux at 32768). A daemon binds random ephemeral ports of its own on
/// 127.0.0.1, and a loopback bind wins over a wildcard one on the same port,
/// so a pick from that range can end up shadowed by the daemon's own socket.
fn free_port_pairs() -> (u16, u16) {
    let free = |p: u16| {
        TcpListener::bind(("0.0.0.0", p)).is_ok() && TcpListener::bind(("127.0.0.1", p)).is_ok()
    };
    // Start somewhere different per process, so parallel runs rarely probe
    // the same ports.
    let start = 20_000 + (std::process::id() % 5_000) as u16 * 2;
    let mut picked = Vec::new();
    let mut p = start;
    while p < 32_000 {
        if free(p) && free(p + 1) {
            picked.push(p);
            if picked.len() == 2 {
                return (picked[0], picked[1]);
            }
        }
        p += 2;
    }
    panic!("no two pairs of adjacent free ports below 32000");
}

/// The system directories only: enough for `sh`, `git`, `python3` and the
/// agent spawn script, and nothing from the user's own setup.
fn minimal_path() -> String {
    "/usr/bin:/bin:/usr/sbin:/sbin".to_string()
}

fn write_executable(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}
