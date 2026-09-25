//! Remote conformance suite (docs/plans/remote-server.md, T0.1).
//!
//! One set of cases pins what a remote workspace's file, search, git, LSP and
//! agent-launch commands return, and every transport must return the same
//! thing. Each case runs once per [`Mode`]:
//!
//! - `legacy_ssh`: today's SSH path. The app calls russh helpers directly
//!   (SFTP plus `exec`, in `ssh.rs`) against the docker sshd fixture.
//! - `legacy_peer`: the paired-device path before Phase 7. The app forwards
//!   the whole invoke frame over the pinned mTLS peer link (`dispatch/1`) to
//!   a second daemon, which runs it locally. Both daemons run with
//!   `HUT_PEER_LEGACY=1`, which keeps that path until Phase 8 deletes it. See
//!   `support/peer.rs`.
//! - `server_ssh`: the same app and fixture, with the SSH workspace's `fs`,
//!   `search` and `git` commands routed through hut-server (D4.1): the app
//!   installs the real, cross-built `hut-server` from the fixture's
//!   release-asset server on the first command, starts `proxy` over an exec
//!   channel, and runs every such command on that one session.
//! - `server_mem`: the same routing, with the session carried by
//!   `MemTransport` instead of SSH (`HUT_REMOTE_MEM_SERVER`): the app runs
//!   `hut-server proxy` on this machine, in a home of its own that is seeded
//!   like the fixture. It pins the server path without docker's help.
//! - `server_peer`: hut-server on a paired device (Phase 7, T7.1). A second
//!   pair of daemons, without the legacy switch: local runs the workspace on
//!   a `RemoteClient` over `PeerTransport`, and the paired device pipes the
//!   pinned mTLS stream into a `hut-server proxy` it spawns, after
//!   installing the client's exact hut-server from a local release-asset
//!   server (`support::assets`), checked against the manifest local sends.
//!   Every case runs here, the `lsp` and `agents` ones included.
//!
//! Both legacy modes record current behavior, so they pass by design. The
//! `legacy_ssh` app runs with `HUT_REMOTE_LEGACY=1`, which keeps the SSH arms
//! of ssh.rs until Phase 8 deletes them; without it an SSH workspace goes
//! through hut-server. After every case in a server mode, `remote_state`
//! must report the workspace `connected`: a server mode that quietly fell
//! back to the legacy arms fails there.
//!
//! The LSP and agent-launch cases need the `lsp` and `agents` capabilities,
//! which hut-server serves from Phase 6, when the app routes an SSH
//! workspace's `lsp` and `agents` commands through its session as well; they
//! run in every wired server mode, `server_peer` included (a paired device
//! has no other way to serve them once `dispatch/1` is gone).
//!
//! ## The seam
//!
//! The suite drives the real `term-hut` binary running `th web` headless,
//! with an isolated `$HOME`, over its Unix socket (`support/daemon.rs`). It
//! sends the same `{type:"invoke", cmd, args}` WebSocket frames a browser or
//! a paired peer sends, and they land in `web::dispatch`, which calls the same
//! command bodies the webview IPC does. The `conn` argument routes them: to
//! `SshManager` for `{host}`, over the peer link for `{kind:"peer", id}`.
//! The SSH path under test is exactly the one users run. The peer path needed
//! two changes to the app before it could be driven from one machine, and
//! `legacy_peer` pins the app with both of them in:
//!
//! - `HUT_PEER_PORT` moves a daemon's peer RPC listener (pairing is the port
//!   above it), so two daemons can listen side by side. Unset, the ports are
//!   the shipped 6769/6770.
//! - A paired device is dialed at the address it was paired at when mDNS has
//!   no answer for it, and a pairing made on a non-default port records that
//!   port. Before this, a device mDNS couldn't see failed at once with "not on
//!   the subnet". Now a device that is offline but has a recorded address
//!   costs one dial: a refused connection fails at once, and a silent one
//!   after the 10 s dial timeout. `tests/peer_recorded_address.rs` pins both.
//!
//! Every mode has a [`Host`]: the machine the workspace lives on, with an
//! oracle that inspects it independently of the code under test. For SSH
//! modes that is the sshd container, reached with the system `ssh` client
//! and the fixture's key. For peer modes it is the remote daemon's home on
//! this machine, reached with `/bin/sh`. Each host is seeded with the same
//! repo by docker/sshd-test/seed-repo.sh.
//!
//! ## Running it
//!
//! Gated behind `HUT_SSH_IT=1`. Without it, every case returns immediately
//! and says why. With it, the suite starts (or reuses) the Debian sshd
//! fixture through `scripts/sshd-fixture.sh`, as container
//! `hut-conformance-<distro>`, and starts the two peer daemons. Set
//! `HUT_SSH_IT_DISTRO=alpine` to use the Alpine image instead.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_conformance
//! ```
//!
//! Read-only cases use the seeded `~/repo`. Cases that write get a fresh
//! `~/work/<mode>/<case>` directory each. Legacy SSH commands run one at a
//! time (see `LEGACY_SSH_CALLS`). On Linux, `th web` still initializes GTK,
//! so CI has to provide a display (Xvfb), as docker/entrypoint.sh does.
//!
//! The LSP cases use `hut-stub-lsp` (docker/sshd-test/stub-lsp.py), a
//! deterministic server whose answers depend only on the document text. The
//! agent-launch cases run the fixture's stub `th` over SSH, and the real
//! `th agent run` on the peer, with a stub `claude`.
//!
//! ## Known legacy defects
//!
//! Characterizing the legacy SSH path turned up behavior that is plainly
//! wrong. Those cases pin the legacy result, so the suite stays green today,
//! and require the correct result from every other mode. hut-server must not
//! inherit these defects. Each one is guarded by [`Ctx::legacy_defect`]:
//!
//! - **SFTP writes don't truncate.** `fs_write_text` over a longer file
//!   leaves the old tail in place, and writing `""` changes nothing
//!   (`write_text_shorter`, `write_text_empty`). The cause:
//!   `russh_sftp::SftpSession::write` opens with `WRITE` only, never `TRUNCATE`.
//! - **SFTP writes report success before they land, and can lose their
//!   tail.** `fs_write_text` returns once the last chunk is *queued*: the
//!   pipelined write acks are never awaited, and the file handle, SFTP
//!   session and channel are all dropped straight away. Chunks still in
//!   flight arrive late, or never. A 1.7 MB save was seen to stop for good at
//!   1,044,480 bytes, a clean prefix, while the call reported success. An
//!   error on those chunks (ENOSPC, for one) is lost too. For legacy,
//!   `write_text_large` accepts any non-empty prefix, and the other
//!   `write_text_*` cases allow the content a moment to arrive. Every other
//!   mode must have the exact bytes in place when the call returns.
//! - **Remote gitignore flags are always false.** The probe runs
//!   `git check-ignore -z` without `--stdin`, which git rejects ("-z only
//!   makes sense with --stdin"). So nothing is flagged, and
//!   `includeIgnored: false` hides nothing (`fs_list_root`,
//!   `fs_list_hide_ignored`).
//! - **Remote content search ignores .gitignore** when the host has no `rg`,
//!   so ignored files return hits that the local arm drops
//!   (`content_search_*`).
//! - **Remote content search finds nothing on busybox hosts** (Alpine) that
//!   have no `rg`. The grep fallback passes `--exclude-dir`, busybox grep
//!   rejects the flag, and the error and exit status are discarded, so every
//!   search returns an empty result that looks like success
//!   (`content_search_*` with `HUT_SSH_IT_DISTRO=alpine`).
//! - **A missing remote language server reads as a crash.** The server runs
//!   in a login shell over `exec`, so "not installed" arrives as an exit
//!   before `initialize`, and the status says the server exited
//!   (`lsp_start_missing_server`).
//!
//! ## Error text
//!
//! Legacy SSH reports a failed file operation with the SFTP status text
//! ("No such file: No such file", and the same for listing a file, since
//! OpenSSH's sftp-server maps ENOTDIR to `SSH_FX_NO_SUCH_FILE`). Every other
//! mode runs hut-core on the host and says what the OS said, as the app's
//! local arm always has: "No such file or directory (os error 2)", "Not a
//! directory (os error 20)". hut-server keeps the OS's text because it is
//! the more precise of the two and the one hut-core shares with the local
//! app ([`Ctx::sftp_errors`]).
//!
//! ## Known legacy peer divergences
//!
//! A legacy peer runs every command through the *local* arm on the paired
//! device, and the local arm doesn't always answer like the SSH arm. These
//! are not bugs in the peer link, but hut-server has to pick one answer for
//! every transport, so each one is pinned where it shows up, guarded by
//! [`Ctx::legacy_peer`]:
//!
//! - **Local search follows directory symlinks**, so every hit under `src/`
//!   comes back again under `link-to-src/` (`content_search_*`).
//! - **`fs_trash` sends the path to the Finder's Trash** (macOS), where the
//!   SSH arm deletes it for good, and so does `fs_rename` with `overwrite`
//!   for the path it replaces. The suite never runs that half (see
//!   [`Ctx::skip_finder`]): driving the Finder from a test would fill the
//!   user's real Trash. Missing and refused paths are pinned; the local arm
//!   checks existence first, so every refused path that doesn't exist
//!   reports "path no longer exists".
//! - **`ssh_realpath` has no local arm**: forwarded with `conn: null`, it
//!   fails on the peer instead of resolving `~`.

mod support;

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use support::daemon::{Daemon, DaemonOpts, WsClient};
use support::peer::{PairOpts, PeerPair};

// --- modes --------------------------------------------------------------------

/// The transports a remote workspace can be reached over. Every case runs
/// in every mode, and every mode must produce the same results.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// The current app: russh SFTP plus `exec`, driven from the laptop.
    LegacySsh,
    /// The current app to a paired device: whole frames forwarded over the
    /// mTLS peer link (`dispatch/1`) and run by the device's local arm.
    LegacyPeer,
    /// hut-server on this machine over `MemTransport`, driven through the
    /// app like every other mode (Phase 4, T4.1).
    ServerMem,
    /// hut-server over a real SSH exec channel (Phase 4, T4.1).
    ServerSsh,
    /// hut-server on a paired device over mTLS (Phase 7, WS-E).
    ServerPeer,
}

impl Mode {
    /// A mode served by hut-server.
    fn is_server(self) -> bool {
        matches!(self, Mode::ServerMem | Mode::ServerSsh | Mode::ServerPeer)
    }

    /// Short name used in scratch paths, so modes never share a directory.
    fn slug(self) -> &'static str {
        match self {
            Mode::LegacySsh => "legacy-ssh",
            Mode::LegacyPeer => "legacy-peer",
            Mode::ServerMem => "server-mem",
            Mode::ServerSsh => "server-ssh",
            Mode::ServerPeer => "server-peer",
        }
    }

    /// The host this mode's workspace lives on.
    fn host(self) -> &'static Host {
        match self {
            Mode::LegacyPeer => peer_host(),
            Mode::ServerPeer => server_peer_host(),
            Mode::LegacySsh | Mode::ServerSsh => ssh_host(),
            Mode::ServerMem => mem_host(),
        }
    }

    /// A client for this mode: something that takes an app command name and
    /// its JSON args and returns the command's JSON result.
    fn connect(self) -> Box<dyn Remote> {
        match self {
            Mode::LegacySsh => {
                let client = ssh_app(ssh_host()).client();
                Box::new(App { client, conn: json!({ "host": HOST_ALIAS }), serialize: true })
            }
            Mode::LegacyPeer => {
                let pair = peer_pair();
                Box::new(App { client: pair.client(), conn: pair.conn(), serialize: false })
            }
            // One session carries every command, so there is no MaxSessions
            // limit to stay under.
            Mode::ServerSsh => {
                let client = server_ssh_app(ssh_host()).client();
                Box::new(App { client, conn: json!({ "host": HOST_ALIAS }), serialize: false })
            }
            Mode::ServerMem => {
                let client = mem_app().client();
                Box::new(App { client, conn: json!({ "host": MEM_ALIAS }), serialize: false })
            }
            Mode::ServerPeer => {
                let pair = server_peer_pair();
                Box::new(App { client: pair.client(), conn: pair.conn(), serialize: false })
            }
        }
    }
}

/// A connected client for one mode. `call` has the app's invoke contract:
/// `Ok(result)` or `Err(message)`, with the same JSON shapes the frontend
/// sees.
trait Remote {
    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String>;
    /// The `conn` value that routes a command to the host.
    fn conn(&self) -> Value;
    /// The first event named `name` whose payload satisfies `want`, within
    /// `timeout`. Events are what the app pushes to every window, such as
    /// `lsp://diagnostics`.
    fn event(&mut self, name: &str, timeout: Duration, want: &dyn Fn(&Value) -> bool) -> Option<Value>;
}

// --- the gate ------------------------------------------------------------------

/// Whether the suite should run. Otherwise it explains the skip, once per
/// process, so a green `cargo test` doesn't look like coverage it isn't.
fn enabled() -> bool {
    static NOTED: OnceLock<()> = OnceLock::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    // Straight to the stderr handle, not eprintln!: libtest captures the
    // macro's output from passing tests, which would hide the skip.
    NOTED.get_or_init(|| {
        let _ = writeln!(
            std::io::stderr(),
            "remote_conformance: skipped. These cases need the docker sshd \
             fixture; run with HUT_SSH_IT=1 (see docker/sshd-test/README.md)."
        );
    });
    false
}

// --- hosts ---------------------------------------------------------------------

/// The machine a mode's workspace lives on, and the oracle that inspects it.
struct Host {
    /// The workspace user's home directory.
    home: String,
    /// "debian" or "alpine" for the sshd fixture, "local" for a peer on this
    /// machine.
    distro: String,
    oracle: Oracle,
}

/// How the oracle reaches a host. Neither way goes through the app.
enum Oracle {
    /// The sshd container, over the system ssh client. Holds the fixture's
    /// `sshd-fixture.sh up` environment.
    Ssh(HashMap<String, String>),
    /// This machine, as the peer daemon's user: `/bin/sh` with its `$HOME`.
    Local,
}

/// The sshd fixture, started (or reused) once per test process.
fn ssh_host() -> &'static Host {
    static HOST: OnceLock<Host> = OnceLock::new();
    HOST.get_or_init(|| {
        let distro = std::env::var("HUT_SSH_IT_DISTRO").unwrap_or_else(|_| "debian".into());
        let script = repo_root().join("scripts/sshd-fixture.sh");
        let out = Command::new(&script)
            .args(["up", "--distro", &distro, "--name", &format!("hut-conformance-{distro}")])
            .output()
            .unwrap_or_else(|e| panic!("cannot run {}: {e}", script.display()));
        assert!(
            out.status.success(),
            "sshd-fixture.sh up failed:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let env: HashMap<String, String> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Host { home: env["HUT_SSH_IT_HOME"].clone(), distro, oracle: Oracle::Ssh(env) }
    })
}

/// The paired devices, started and paired once per test process. A failed
/// start is remembered, so every later case fails at once with the same
/// reason instead of starting two more daemons each.
fn peer_pair() -> &'static PeerPair {
    static PAIR: OnceLock<Result<PeerPair, String>> = OnceLock::new();
    let pair = PAIR.get_or_init(|| {
        std::panic::catch_unwind(|| PeerPair::start_legacy("conformance")).map_err(|e| {
            e.downcast_ref::<String>().cloned().unwrap_or_else(|| "peer harness panicked".into())
        })
    });
    pair.as_ref().unwrap_or_else(|e| panic!("the peer harness did not start: {e}"))
}

/// The `server_peer` devices, started and paired once per test process,
/// with the release-asset server the paired device installs hut-server
/// from. A failed start is remembered, like [`peer_pair`]'s.
fn server_peer_pair() -> &'static PeerPair {
    static PAIR: OnceLock<Result<(PeerPair, support::assets::AssetServer), String>> = OnceLock::new();
    let pair = PAIR.get_or_init(|| {
        std::panic::catch_unwind(|| {
            let release = support::assets::host_release();
            let assets = support::assets::AssetServer::with(release);
            let pair = PeerPair::start_with("conformance-srv", PairOpts::server(release, &assets.base()));
            (pair, assets)
        })
        .map_err(|e| e.downcast_ref::<String>().cloned().unwrap_or_else(|| "peer harness panicked".into()))
    });
    &pair.as_ref().unwrap_or_else(|e| panic!("the server_peer harness did not start: {e}")).0
}

/// The `server_peer` device's home, seeded like [`peer_host`].
fn server_peer_host() -> &'static Host {
    static HOST: OnceLock<Host> = OnceLock::new();
    HOST.get_or_init(|| {
        let home = server_peer_pair().remote.home.to_string_lossy().into_owned();
        let host = Host { home, distro: "local".into(), oracle: Oracle::Local };
        let seed = repo_root().join("docker/sshd-test/seed-repo.sh");
        host.sh(&format!("/bin/sh {} {}", q(&seed.to_string_lossy()), q(&host.repo())));
        host
    })
}

/// The remote peer's home, seeded with the same repo as the sshd fixture.
fn peer_host() -> &'static Host {
    static HOST: OnceLock<Host> = OnceLock::new();
    HOST.get_or_init(|| {
        let home = peer_pair().remote.home.to_string_lossy().into_owned();
        let host = Host { home, distro: "local".into(), oracle: Oracle::Local };
        let seed = repo_root().join("docker/sshd-test/seed-repo.sh");
        host.sh(&format!("/bin/sh {} {}", q(&seed.to_string_lossy()), q(&host.repo())));
        host
    })
}

/// The `server_mem` workspace's host: a `remote/` dir inside the mem app's
/// home, seeded like the fixture. Canonical, because the server resolves `~`
/// to a real path and macOS's `/tmp` is a link.
fn mem_host() -> &'static Host {
    static HOST: OnceLock<Host> = OnceLock::new();
    HOST.get_or_init(|| {
        let remote = mem_app().home.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let home = std::fs::canonicalize(&remote).unwrap().to_string_lossy().into_owned();
        let host = Host { home, distro: "local".into(), oracle: Oracle::Local };
        let seed = repo_root().join("docker/sshd-test/seed-repo.sh");
        host.sh(&format!("/bin/sh {} {}", q(&seed.to_string_lossy()), q(&host.repo())));
        host
    })
}

impl Host {
    /// The oracle's ssh settings, for the SSH modes' app config.
    fn var(&self, key: &str) -> &str {
        match &self.oracle {
            Oracle::Ssh(env) => env.get(key).unwrap_or_else(|| panic!("fixture env has no {key}")),
            Oracle::Local => panic!("the local host has no {key}"),
        }
    }

    /// The fixture image flavour, or "local".
    fn distro(&self) -> &str {
        &self.distro
    }

    /// The remote user's home directory.
    fn home(&self) -> &str {
        &self.home
    }

    /// The seeded repo.
    fn repo(&self) -> String {
        format!("{}/repo", self.home())
    }

    /// Run `script` on the host (the oracle), returning stdout. Panics on a
    /// non-zero exit: oracle setup failures are harness bugs, not findings.
    fn sh(&self, script: &str) -> String {
        let out = self.sh_raw(script, None);
        assert!(
            out.status.success(),
            "oracle command failed ({}): {script}\n{}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// `sh` with optional stdin, returning the raw output.
    fn sh_raw(&self, script: &str, stdin: Option<&[u8]>) -> std::process::Output {
        let mut cmd = match &self.oracle {
            Oracle::Ssh(_) => {
                let mut c = Command::new("ssh");
                c.args([
                    "-i",
                    self.var("HUT_SSH_IT_KEY"),
                    "-p",
                    self.var("HUT_SSH_IT_PORT"),
                    "-o",
                    "IdentitiesOnly=yes",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "StrictHostKeyChecking=yes",
                    "-o",
                    &format!("UserKnownHostsFile={}", self.var("HUT_SSH_IT_KNOWN_HOSTS")),
                    &format!("{}@{}", self.var("HUT_SSH_IT_USER"), self.var("HUT_SSH_IT_HOST")),
                    script,
                ]);
                c
            }
            Oracle::Local => {
                let mut c = Command::new("/bin/sh");
                c.args(["-c", script]).env("HOME", &self.home).current_dir(&self.home);
                c
            }
        };
        let mut child = cmd
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn oracle");
        if let Some(bytes) = stdin {
            child.stdin.take().unwrap().write_all(bytes).expect("write oracle stdin");
        }
        child.wait_with_output().expect("wait oracle")
    }

    /// SHA-256 of a remote file, per the oracle.
    fn sha256(&self, path: &str) -> String {
        let out = self.sh(&format!("sha256sum {}", q(path)));
        out.split_whitespace().next().unwrap_or_default().to_string()
    }

    fn exists(&self, path: &str) -> bool {
        self.sh(&format!("if [ -e {p} ] || [ -L {p} ]; then echo y; else echo n; fi", p = q(path)))
            .trim()
            == "y"
    }

    fn cat(&self, path: &str) -> String {
        self.sh(&format!("cat {}", q(path)))
    }

    /// A remote file's raw bytes, for content that may not be valid UTF-8.
    fn bytes(&self, path: &str) -> Vec<u8> {
        let out = self.sh_raw(&format!("cat {}", q(path)), None);
        assert!(out.status.success(), "oracle cat {path} failed");
        out.stdout
    }
}

/// POSIX single-quote for oracle scripts.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Assert that the remote file at `path` holds exactly `want`, per the
/// oracle. For legacy only, allow a few seconds for a write the app already
/// reported as done to actually land (see "SFTP writes report success
/// before they land").
fn assert_remote_bytes(c: &Ctx, path: &str, want: &[u8]) {
    let want_sha = sha256_hex(want);
    if c.legacy_defect("sftp writes report success before they land") {
        let deadline = Instant::now() + Duration::from_secs(10);
        while c.fx.sha256(path) != want_sha && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let got = c.fx.sha256(path);
    assert_eq!(got, want_sha, "{path} does not hold the expected {} bytes", want.len());
}

// --- the apps under test: `th web` over a Unix socket ------------------------------

/// The ~/.ssh/config alias the SSH-mode apps know the fixture by.
const HOST_ALIAS: &str = "hut-conformance";

/// One headless `term-hut web` for `legacy_ssh`, whose isolated `$HOME`
/// knows exactly one ssh host, the fixture, and has no ssh-agent, so no
/// personal keys or hosts leak in. `HUT_REMOTE_LEGACY=1` keeps it on the
/// SFTP/exec arms.
fn ssh_app(fx: &Host) -> &'static Daemon {
    static APP: OnceLock<Daemon> = OnceLock::new();
    APP.get_or_init(|| {
        let opts = DaemonOpts { env: vec![("HUT_REMOTE_LEGACY".into(), "1".into())], ..Default::default() };
        Daemon::start("conformance", opts, |home| write_ssh_config(home, fx))
    })
}

/// The `server_ssh` app: the same `~/.ssh` as [`ssh_app`], no legacy
/// switch, and the release wiring that makes its first command install the
/// real `hut-server` (cross-built for the fixture, published on the
/// fixture's asset server, vouched for by a test manifest; see
/// `support::install`).
fn server_ssh_app(fx: &Host) -> &'static Daemon {
    static APP: OnceLock<Daemon> = OnceLock::new();
    APP.get_or_init(|| {
        let release = support::install::release(fx.var("HUT_SSH_IT_PLATFORM"));
        let tag_dir = Path::new(fx.var("HUT_SSH_IT_ASSET_DIR"))
            .join(fx.var("HUT_SSH_IT_ASSET_REPO"))
            .join("releases/download")
            .join(format!("v{}", release.version));
        std::fs::create_dir_all(&tag_dir).unwrap();
        std::fs::copy(&release.gz, tag_dir.join(&release.asset)).unwrap();
        let base = |url: &str| format!("{url}/{}/releases/download", fx.var("HUT_SSH_IT_ASSET_REPO"));
        let opts = DaemonOpts {
            env: vec![
                ("HUT_SERVER_RELEASE_BASE".into(), base(fx.var("HUT_SSH_IT_ASSET_URL_REMOTE"))),
                ("HUT_SERVER_RELEASE_BASE_LOCAL".into(), base(fx.var("HUT_SSH_IT_ASSET_URL"))),
                ("HUT_SERVER_MANIFEST".into(), release.manifest.to_string_lossy().into_owned()),
            ],
            ..Default::default()
        };
        Daemon::start("conformance-srv", opts, |home| write_ssh_config(home, fx))
    })
}

/// The ~/.ssh/config alias the `server_mem` app routes to `MemTransport`.
/// It names no real host: with `HUT_REMOTE_MEM_SERVER` set, every SSH conn's
/// session runs the local `hut-server`.
const MEM_ALIAS: &str = "hut-conformance-mem";

/// The `server_mem` app: SSH conns are served by the `hut-server` built from
/// this checkout, run in `~/remote` of the app's own home. The fixture's
/// `th` stub (docker/sshd-test/stub-th.sh) is first on its `PATH`, as it is
/// on the fixture: the `new_agent_launch` cases run `th agent run` on the
/// "host", which here is this machine, and must never reach a real `th`
/// that would start a real agent. Its `$HOME` is the canonical path, as the
/// fixture's is: the stub echoes the `--cwd` the shell expanded `~` to.
fn mem_app() -> &'static Daemon {
    static APP: OnceLock<Daemon> = OnceLock::new();
    APP.get_or_init(|| {
        let path = std::env::var("PATH").unwrap_or_default();
        let opts = DaemonOpts {
            env: vec![
                ("HUT_REMOTE_MEM_SERVER".into(), support::server::server_bin().to_string_lossy().into_owned()),
                ("HUT_REMOTE_MEM_HOME".into(), "{real_home}/remote".into()),
                ("PATH".into(), format!("{{real_home}}/bin:{path}")),
            ],
            ..Default::default()
        };
        Daemon::start("conformance-mem", opts, |home| {
            use std::os::unix::fs::PermissionsExt;
            let stub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/stub-th.sh");
            let th = home.join("bin/th");
            std::fs::create_dir_all(th.parent().unwrap()).unwrap();
            std::fs::copy(&stub, &th).unwrap();
            std::fs::set_permissions(&th, std::fs::Permissions::from_mode(0o755)).unwrap();
        })
    })
}

/// A `~/.ssh` in `home` that knows exactly one host, the fixture.
fn write_ssh_config(home: &Path, fx: &Host) {
    let ssh = home.join(".ssh");
    std::fs::create_dir_all(&ssh).unwrap();
    std::fs::write(
        ssh.join("config"),
        format!(
            "Host {HOST_ALIAS}\n  HostName {}\n  Port {}\n  User {}\n  IdentityFile {}\n",
            fx.var("HUT_SSH_IT_HOST"),
            fx.var("HUT_SSH_IT_PORT"),
            fx.var("HUT_SSH_IT_USER"),
            fx.var("HUT_SSH_IT_KEY"),
        ),
    )
    .unwrap();
    std::fs::copy(fx.var("HUT_SSH_IT_KNOWN_HOSTS"), ssh.join("known_hosts")).unwrap();
}

/// Legacy SSH commands run one at a time across the whole suite. Each one
/// opens a fresh channel on the app's single pooled SSH connection, and sshd
/// refuses channels past `MaxSessions` (default 10) with "Failed to open
/// channel (ConnectFailed)". The parallel cases would hit that limit. It is a
/// real legacy limit, but not what these cases pin.
static LEGACY_SSH_CALLS: Mutex<()> = Mutex::new(());

/// A mode's client: a WebSocket to its app, with the mode's `conn`.
struct App {
    client: WsClient,
    conn: Value,
    /// Hold `LEGACY_SSH_CALLS` for each call.
    serialize: bool,
}

impl Remote for App {
    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String> {
        // A panicking case poisons the lock but leaves nothing inconsistent.
        let _one_at_a_time =
            self.serialize.then(|| LEGACY_SSH_CALLS.lock().unwrap_or_else(|p| p.into_inner()));
        self.client.call(cmd, args)
    }

    fn conn(&self) -> Value {
        self.conn.clone()
    }

    fn event(&mut self, name: &str, timeout: Duration, want: &dyn Fn(&Value) -> bool) -> Option<Value> {
        self.client.wait_event(timeout, |n, p| n == name && want(p)).map(|(_, p)| p)
    }
}

// --- per-case context ----------------------------------------------------------

/// What a case gets: a client for the mode under test, the oracle, and paths.
struct Ctx {
    mode: Mode,
    /// The host the workspace lives on, and its oracle.
    fx: &'static Host,
    remote: Box<dyn Remote>,
}

impl Ctx {
    /// Invoke `cmd` with `args` plus this mode's `conn`.
    fn call(&mut self, cmd: &str, mut args: Value) -> Result<Value, String> {
        args["conn"] = self.remote.conn();
        self.remote.call(cmd, args)
    }

    fn ok(&mut self, cmd: &str, args: Value) -> Value {
        let shown = args.to_string();
        self.call(cmd, args).unwrap_or_else(|e| panic!("{cmd} {shown} failed: {e}"))
    }

    fn err(&mut self, cmd: &str, args: Value) -> String {
        let shown = args.to_string();
        match self.call(cmd, args) {
            Ok(v) => panic!("{cmd} {shown} succeeded ({v}) but should have failed"),
            Err(e) => e,
        }
    }

    fn repo(&self) -> String {
        self.fx.repo()
    }

    /// True when the mode under test is the legacy SSH path, which has the
    /// named defect (listed in the module docs). The case then pins the
    /// legacy result, and every other mode must get the correct one.
    fn legacy_defect(&self, _defect: &str) -> bool {
        self.mode == Mode::LegacySsh
    }

    /// True when the mode under test is the legacy peer path, whose local
    /// arm answers differently in the named way (listed in the module docs).
    /// The case then pins the local arm's answer.
    fn legacy_peer(&self, _divergence: &str) -> bool {
        self.mode == Mode::LegacyPeer
    }

    /// True when failed file operations report SFTP status texts, which
    /// only legacy SSH does (see "Error text" in the module docs).
    fn sftp_errors(&self) -> bool {
        self.mode == Mode::LegacySsh
    }

    /// The error text for a path that doesn't exist, which depends on the
    /// arm that ran the command.
    fn no_such_file(&self) -> &'static str {
        if self.sftp_errors() {
            "No such file: No such file"
        } else {
            "No such file or directory (os error 2)"
        }
    }

    /// True, after saying so, when the case would make the legacy peer's
    /// local arm drive the Finder (`fs_trash`, and `fs_rename` with
    /// `overwrite`). That would fill the user's real Trash and can stop on a
    /// macOS automation prompt, so the suite never does it.
    fn skip_finder(&self, case: &str) -> bool {
        if !self.legacy_peer("fs_trash sends the path to the Finder's Trash") {
            return false;
        }
        let _ = writeln!(std::io::stderr(), "legacy_peer::{case}: skipped, it would drive the Finder");
        true
    }

    /// A fresh, empty scratch directory for `case` in this mode.
    fn scratch(&self, case: &str) -> String {
        let dir = format!("{}/work/{}/{case}", self.fx.home(), self.mode.slug());
        self.fx.sh(&format!("rm -rf {d} && mkdir -p {d}", d = q(&dir)));
        dir
    }

    fn fs_list(&mut self, path: &str, extra: Value) -> Value {
        let mut args = json!({ "path": path });
        if let Value::Object(m) = extra {
            for (k, v) in m {
                args[k] = v;
            }
        }
        self.ok("fs_list", args)
    }

    fn search(&mut self, query: &str, is_regex: bool, case_sensitive: bool, whole_word: bool) -> Value {
        let root = self.repo();
        self.ok(
            "content_search",
            json!({
                "root": root, "query": query, "isRegex": is_regex,
                "caseSensitive": case_sensitive, "wholeWord": whole_word,
            }),
        )
    }

    /// The launch command for the stub language server on this mode's host.
    fn stub_lsp(&self) -> Vec<String> {
        match self.fx.oracle {
            Oracle::Ssh(_) => vec!["hut-stub-lsp".into()],
            Oracle::Local => vec![
                "python3".into(),
                repo_root().join("docker/sshd-test/stub-lsp.py").to_string_lossy().into_owned(),
            ],
        }
    }
}

/// Run one case in one mode.
fn run(mode: Mode, case: fn(&mut Ctx)) {
    if !enabled() {
        return;
    }
    let fx = mode.host();
    let remote = mode.connect();
    let mut ctx = Ctx { mode, fx, remote };
    case(&mut ctx);
    if mode.is_server() {
        // The case's commands really went through hut-server: the session
        // they rode on is up.
        let state = ctx.ok("remote_state", json!({}));
        assert_eq!(state["state"], "connected", "the workspace's hut-server session: {state}");
    }
}

/// Declare the cases once and get one `#[test]` per case per mode, e.g.
/// `legacy_ssh::fs_list_root` and `server_ssh::fs_list_root`. The first list
/// is the `fs`/`search`/`git` cases; the second (after `;`) needs the `lsp`
/// and `agents` capabilities hut-server serves from Phase 6.
macro_rules! conformance {
    ($($case:ident),* $(,)? ; $($later:ident),* $(,)?) => {
        mod legacy_ssh {
            $( #[test] fn $case() { super::run(super::Mode::LegacySsh, super::cases::$case) } )*
            $( #[test] fn $later() { super::run(super::Mode::LegacySsh, super::cases::$later) } )*
        }
        mod legacy_peer {
            $( #[test] fn $case() { super::run(super::Mode::LegacyPeer, super::cases::$case) } )*
            $( #[test] fn $later() { super::run(super::Mode::LegacyPeer, super::cases::$later) } )*
        }
        mod server_mem {
            $( #[test] fn $case() { super::run(super::Mode::ServerMem, super::cases::$case) } )*
            $( #[test] fn $later() { super::run(super::Mode::ServerMem, super::cases::$later) } )*
        }
        mod server_ssh {
            $( #[test] fn $case() { super::run(super::Mode::ServerSsh, super::cases::$case) } )*
            $( #[test] fn $later() { super::run(super::Mode::ServerSsh, super::cases::$later) } )*
        }
        mod server_peer {
            $( #[test] fn $case() { super::run(super::Mode::ServerPeer, super::cases::$case) } )*
            $( #[test] fn $later() { super::run(super::Mode::ServerPeer, super::cases::$later) } )*
        }
    };
}

conformance! {
    fs_list_root,
    fs_list_hide_ignored,
    fs_list_symlinks,
    fs_list_sort_type,
    fs_list_sort_mtime,
    fs_list_cap,
    fs_list_token_echo,
    fs_list_missing_dir,
    fs_list_not_a_dir,
    realpath_home,
    read_text_utf8,
    read_text_empty,
    read_text_non_utf8_rejected,
    read_text_directory_rejected,
    read_text_missing,
    read_text_too_large,
    read_bytes_binary,
    read_bytes_large,
    write_text_roundtrip_utf8,
    write_text_large,
    write_text_empty,
    write_text_shorter,
    write_text_missing_refused,
    write_text_directory_refused,
    write_text_base_hash_conflict,
    create_file_and_dir,
    create_existing_refused,
    rename_simple,
    rename_conflict_refused,
    rename_overwrite_file,
    rename_overwrite_dir,
    rename_keep_both,
    rename_missing_source,
    trash_file_and_dir,
    trash_missing_path,
    trash_refuses_shallow_paths,
    copy_in_local_file_and_dir,
    content_search_literal_case_insensitive,
    content_search_case_sensitive,
    content_search_whole_word,
    content_search_regex,
    content_search_utf16_ranges,
    content_search_ignored_and_excluded,
    content_search_empty_query,
    content_search_bad_regex,
    git_status_repo,
    git_status_not_a_repo,
    git_changed_files_repo;
    lsp_start_reports_ready,
    lsp_start_missing_server,
    lsp_hover_word,
    lsp_hover_after_emoji,
    lsp_hover_off_a_word,
    lsp_diagnostics_published,
    lsp_close_then_the_next_request_reopens,
    new_agent_launch_write_only,
    new_agent_launch_refused,
    new_agent_launch_missing_cwd,
    new_agent_launch_spawned,
}

// --- helpers for assertions ------------------------------------------------------

/// A listing's entries without `mtime`, which the fixture can't hold still.
/// `mtime` is checked separately as present or null.
fn rows(listing: &Value) -> Vec<Value> {
    listing["entries"]
        .as_array()
        .expect("entries array")
        .iter()
        .map(|e| {
            let mut e = e.clone();
            e.as_object_mut().unwrap().remove("mtime");
            e
        })
        .collect()
}

fn names(listing: &Value) -> Vec<String> {
    listing["entries"]
        .as_array()
        .expect("entries array")
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect()
}

fn entry<'a>(listing: &'a Value, name: &str) -> &'a Value {
    listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == name)
        .unwrap_or_else(|| panic!("no entry {name} in {listing}"))
}

/// Search hits as (path, line, text, ranges), sorted. The remote arm runs
/// `grep -r` or `rg`, which walk in directory order. That order is not part
/// of the contract (filesystems differ), so results are compared as a set.
fn hits(result: &Value) -> Vec<Hit> {
    let mut v: Vec<_> = result["matches"]
        .as_array()
        .expect("matches array")
        .iter()
        .map(|m| {
            (
                m["path"].as_str().unwrap().to_string(),
                m["lineNumber"].as_u64().unwrap(),
                m["lineText"].as_str().unwrap().to_string(),
                m["ranges"].clone(),
            )
        })
        .collect();
    v.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    v
}

/// One search hit: (path, line, text, ranges).
type Hit = (String, u64, String, Value);

fn hit(path: &str, line: u64, text: &str, ranges: Value) -> Hit {
    (path.to_string(), line, text.to_string(), ranges)
}

fn hit_path(h: &Hit) -> &str {
    &h.0
}

/// The same hit, reported under another path.
fn rehit(h: &Hit, path: String) -> Hit {
    (path, h.1, h.2.clone(), h.3.clone())
}

/// The seeded repo's gitignored files that contain search hits.
const IGNORED_HITS: [&str; 2] = ["build/out.txt", "debug.log"];

/// The legacy search's expected hits, `want`, adjusted for `c`'s mode and
/// host. Legacy SSH returns hits in ignored files, and on busybox hosts
/// returns nothing at all (both known defects). Every other mode must drop
/// ignored files, as the local arm does, on every host. The legacy peer's
/// local arm also follows the `link-to-src` directory symlink, so every hit
/// under `src/` comes back a second time under `link-to-src/`; `repath`
/// makes that copy of a hit.
fn search_want<T>(
    c: &Ctx,
    want: Vec<T>,
    path: impl Fn(&T) -> &str,
    repath: impl Fn(&T, String) -> T,
) -> Vec<T> {
    if c.fx.distro() == "alpine" && c.legacy_defect("remote content search finds nothing on busybox") {
        return Vec::new();
    }
    if c.legacy_defect("remote content search ignores .gitignore") {
        return want;
    }
    let mut kept: Vec<T> = want.into_iter().filter(|h| !IGNORED_HITS.contains(&path(h))).collect();
    if c.legacy_peer("local search follows directory symlinks") {
        let linked: Vec<T> = kept
            .iter()
            .filter_map(|h| path(h).strip_prefix("src/").map(|rest| repath(h, format!("link-to-src/{rest}"))))
            .collect();
        kept.extend(linked);
        kept.sort_by(|a, b| path(a).cmp(path(b)));
    }
    kept
}

// --- the cases ------------------------------------------------------------------

mod cases {
    use super::*;

    // fs_list ----------------------------------------------------------------

    /// The repo root: directories first, each group ordered case-insensitively.
    /// Hidden entries are included, `.git` and `node_modules` are dropped by
    /// name, and gitignored entries are flagged, not dropped.
    pub fn fs_list_root(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({}));
        let flagged = !c.legacy_defect("remote gitignore flags are always false");
        assert_eq!(l["capped"], false);
        assert_eq!(l["total"], 21);
        assert_eq!(l["token"], Value::Null);
        let f = |name: &str, size: u64| {
            json!({ "name": name, "isDir": false, "ignored": false, "size": size, "symlink": false })
        };
        let d = |name: &str, ignored: bool, symlink: bool| {
            json!({ "name": name, "isDir": true, "ignored": ignored, "size": null, "symlink": symlink })
        };
        assert_eq!(
            rows(&l),
            vec![
                d(".config", false, false),
                d("build", flagged, false),
                d("link-to-src", false, true),
                d("src", false, false),
                f(".gitignore", 13),
                f(".hidden", 12),
                f("alpha.txt", 6),
                f("Beta.txt", 5),
                json!({ "name": "broken-link", "isDir": false, "ignored": false, "size": null, "symlink": true }),
                f("café.txt", 7),
                f("data.bin", 12),
                json!({ "name": "debug.log", "isDir": false, "ignored": flagged, "size": 14, "symlink": false }),
                f("empty.txt", 0),
                f("latin1.txt", 5),
                json!({ "name": "link-to-readme", "isDir": false, "ignored": false, "size": 26, "symlink": true }),
                f("new.txt", 10),
                f("notes with spaces.txt", 7),
                f("README.md", 26),
                f("staged.txt", 7),
                f("utf8.txt", 35),
                f("zeta.txt", 5),
            ]
        );
        for e in l["entries"].as_array().unwrap() {
            let dangling = e["name"] == "broken-link";
            assert_eq!(e["mtime"].is_u64(), !dangling, "mtime of {}", e["name"]);
        }
    }

    /// `includeIgnored: false` drops ignored entries before counting, and the
    /// entries left are all flagged not-ignored.
    pub fn fs_list_hide_ignored(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({ "includeIgnored": false }));
        let n = names(&l);
        if c.legacy_defect("remote gitignore flags are always false") {
            assert_eq!(l["total"], 21);
            assert!(n.contains(&"build".to_string()) && n.contains(&"debug.log".to_string()), "{n:?}");
        } else {
            assert_eq!(l["total"], 19);
            assert!(!n.contains(&"build".to_string()) && !n.contains(&"debug.log".to_string()), "{n:?}");
        }
        assert!(l["entries"].as_array().unwrap().iter().all(|e| e["ignored"] == false));
    }

    /// Symlinks are stat-followed for isDir/size, but keep `symlink: true`.
    /// A dangling link is a non-directory with null size and mtime.
    pub fn fs_list_symlinks(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({}));
        assert_eq!(entry(&l, "link-to-src")["isDir"], true);
        assert_eq!(entry(&l, "link-to-src")["symlink"], true);
        assert_eq!(entry(&l, "link-to-readme")["size"], 26);
        assert_eq!(entry(&l, "broken-link")["mtime"], Value::Null);
        // Listing through the directory link shows the target's children.
        let through = c.fs_list(&format!("{repo}/link-to-src"), json!({}));
        assert_eq!(names(&through), vec!["nested", "lib.rs", "main.rs"]);
    }

    /// `sort: "type"`: directories stay name-ordered, and files are ordered
    /// by extension, then name. Extensionless names and dotfiles (no stem)
    /// sort as the empty extension, so they come first.
    pub fn fs_list_sort_type(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({ "sort": "type" }));
        assert_eq!(
            names(&l),
            vec![
                ".config", "build", "link-to-src", "src",
                ".gitignore", ".hidden", "broken-link", "link-to-readme",
                "data.bin", "debug.log", "README.md",
                "alpha.txt", "Beta.txt", "café.txt", "empty.txt", "latin1.txt",
                "new.txt", "notes with spaces.txt", "staged.txt", "utf8.txt", "zeta.txt",
            ]
        );
    }

    /// `sort: "mtime"`: directories first, then newest first, ties by name.
    pub fn fs_list_sort_mtime(c: &mut Ctx) {
        let dir = c.scratch("fs_list_sort_mtime");
        c.fx.sh(&format!(
            "export TZ=UTC; cd {} && mkdir d-old d-new && touch old new mid tie-b tie-a && \
             touch -t 202001010000 old d-old && touch -t 202201010000 mid tie-a tie-b && \
             touch -t 202401010000 new d-new",
            q(&dir)
        ));
        let l = c.fs_list(&dir, json!({ "sort": "mtime" }));
        assert_eq!(names(&l), vec!["d-new", "d-old", "new", "mid", "tie-a", "tie-b", "old"]);
        assert_eq!(entry(&l, "old")["mtime"], 1577836800);
    }

    /// Past 500 entries the listing is cut and `capped` set, and `total` is
    /// the pre-cap count.
    pub fn fs_list_cap(c: &mut Ctx) {
        let dir = c.scratch("fs_list_cap");
        c.fx.sh(&format!("cd {} && i=0; while [ $i -lt 600 ]; do : > f$i; i=$((i+1)); done", q(&dir)));
        let l = c.fs_list(&dir, json!({}));
        assert_eq!(l["capped"], true);
        assert_eq!(l["total"], 600);
        assert_eq!(l["entries"].as_array().unwrap().len(), 500);
        // Name order is plain string order, not natural order.
        assert_eq!(names(&l)[..4], ["f0", "f1", "f10", "f100"]);
    }

    /// A request token is echoed back unchanged.
    pub fn fs_list_token_echo(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&format!("{repo}/src"), json!({ "token": 7 }));
        assert_eq!(l["token"], 7);
        assert_eq!(names(&l), vec!["nested", "lib.rs", "main.rs"]);
    }

    pub fn fs_list_missing_dir(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_list", json!({ "path": format!("{repo}/nope") }));
        assert_eq!(e, c.no_such_file());
    }

    /// Listing a regular file fails. Over SFTP it has the same text as a
    /// missing path: OpenSSH's sftp-server maps ENOTDIR to the same
    /// `SSH_FX_NO_SUCH_FILE` status as ENOENT. hut-core says what the OS said.
    pub fn fs_list_not_a_dir(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_list", json!({ "path": format!("{repo}/README.md") }));
        if c.sftp_errors() {
            assert_eq!(e, "No such file: No such file");
        } else {
            assert_eq!(e, "Not a directory (os error 20)");
        }
    }

    /// `~` resolves to the login user's absolute home, canonical: a realpath
    /// resolves links, and a home under one (macOS's `/tmp`) is spelled
    /// differently from `$HOME`.
    pub fn realpath_home(c: &mut Ctx) {
        if c.legacy_peer("ssh_realpath has no local arm") {
            let e = c.err("ssh_realpath", json!({ "path": "~" }));
            assert_eq!(e, "bad arg conn: invalid type: null, expected struct SshConn");
            return;
        }
        let home = c.fx.sh("cd && pwd -P").trim().to_string();
        assert_eq!(c.ok("ssh_realpath", json!({ "path": "~" })), json!(home));
        assert_eq!(c.ok("ssh_realpath", json!({ "path": "~/repo/src/.." })), json!(format!("{home}/repo")));
    }

    // read ---------------------------------------------------------------------

    pub fn read_text_utf8(c: &mut Ctx) {
        let repo = c.repo();
        let t = c.ok("fs_read_text", json!({ "path": format!("{repo}/utf8.txt") }));
        assert_eq!(t, "héllo wörld\n日本語\n🎉 party\n");
    }

    pub fn read_text_empty(c: &mut Ctx) {
        let repo = c.repo();
        assert_eq!(c.ok("fs_read_text", json!({ "path": format!("{repo}/empty.txt") })), "");
    }

    /// Binary and invalid-UTF-8 files are refused, not decoded lossily.
    pub fn read_text_non_utf8_rejected(c: &mut Ctx) {
        let repo = c.repo();
        for f in ["data.bin", "latin1.txt"] {
            let e = c.err("fs_read_text", json!({ "path": format!("{repo}/{f}") }));
            assert_eq!(e, "not a UTF-8 text file", "{f}");
        }
    }

    pub fn read_text_directory_rejected(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_read_text", json!({ "path": format!("{repo}/src") }));
        assert_eq!(e, "path is a directory");
    }

    pub fn read_text_missing(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_read_text", json!({ "path": format!("{repo}/nope.txt") }));
        assert_eq!(e, c.no_such_file());
    }

    /// The text read cap is 12 MiB, checked against the size before any bytes
    /// move.
    pub fn read_text_too_large(c: &mut Ctx) {
        let dir = c.scratch("read_text_too_large");
        let path = format!("{dir}/big.txt");
        c.fx.sh(&format!("head -c 13000000 /dev/zero | tr '\\0' a > {}", q(&path)));
        let e = c.err("fs_read_text", json!({ "path": path }));
        assert_eq!(e, "file too large (13000000 bytes)");
    }

    /// Raw bytes come back base64-framed as `{"$bin": …}` on the web bridge.
    pub fn read_bytes_binary(c: &mut Ctx) {
        let repo = c.repo();
        let v = c.ok("fs_read_bytes", json!({ "path": format!("{repo}/data.bin") }));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(v["$bin"].as_str().expect("$bin frame"))
            .unwrap();
        assert_eq!(bytes, b"\x00\x01\x02\xff\xfeneedle\x00");
    }

    /// A >1 MB binary read is byte-exact.
    pub fn read_bytes_large(c: &mut Ctx) {
        let dir = c.scratch("read_bytes_large");
        let path = format!("{dir}/blob.bin");
        c.fx.sh(&format!("head -c 1500000 /dev/urandom > {}", q(&path)));
        let want = c.fx.sha256(&path);
        let v = c.ok("fs_read_bytes", json!({ "path": path }));
        let bytes = base64::engine::general_purpose::STANDARD.decode(v["$bin"].as_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), 1_500_000);
        assert_eq!(sha256_hex(&bytes), want);
    }

    // write --------------------------------------------------------------------

    pub fn write_text_roundtrip_utf8(c: &mut Ctx) {
        let dir = c.scratch("write_text_roundtrip_utf8");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!(": > {}", q(&path)));
        let text = "ünïcödé ✓\r\nline two\n\tτab 🎉\n";
        assert_eq!(c.ok("fs_write_text", json!({ "path": path, "contents": text })), Value::Null);
        assert_remote_bytes(c, &path, text.as_bytes());
        assert_eq!(c.ok("fs_read_text", json!({ "path": path })), text);
    }

    /// A >1 MB write (many pipelined SFTP chunks) must land byte-exact and
    /// read back identically. Legacy can report success and still keep only
    /// a prefix (see "can lose their tail"), so for legacy the case pins
    /// just that: a non-empty prefix of what was sent, never other bytes.
    pub fn write_text_large(c: &mut Ctx) {
        let dir = c.scratch("write_text_large");
        let path = format!("{dir}/big.txt");
        c.fx.sh(&format!(": > {}", q(&path)));
        let text: String = (0..40_000).map(|i| format!("line {i:05} — ✓ mixed ascii and ünicode\n")).collect();
        assert!(text.len() > 1_500_000);
        c.ok("fs_write_text", json!({ "path": path, "contents": text }));
        if c.legacy_defect("sftp writes can lose their tail") {
            // Let late chunks land, then take whatever stayed.
            let deadline = Instant::now() + Duration::from_secs(3);
            while c.fx.sha256(&path) != sha256_hex(text.as_bytes()) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
            }
            let got = c.fx.bytes(&path);
            assert!(!got.is_empty(), "nothing was written");
            assert!(text.as_bytes().starts_with(&got), "{} bytes landed but are not a prefix", got.len());
            return;
        }
        assert_remote_bytes(c, &path, text.as_bytes());
        assert_eq!(c.ok("fs_read_text", json!({ "path": path })), json!(text));
    }

    pub fn write_text_empty(c: &mut Ctx) {
        let dir = c.scratch("write_text_empty");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!("printf 'old contents' > {}", q(&path)));
        c.ok("fs_write_text", json!({ "path": path, "contents": "" }));
        let want = if c.legacy_defect("sftp writes don't truncate") { "old contents" } else { "" };
        assert_remote_bytes(c, &path, want.as_bytes());
    }

    /// Writing shorter contents over a longer file must replace it entirely.
    /// Legacy overwrites only the first bytes in place and keeps the tail.
    pub fn write_text_shorter(c: &mut Ctx) {
        let dir = c.scratch("write_text_shorter");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!("printf 'a much longer original body' > {}", q(&path)));
        c.ok("fs_write_text", json!({ "path": path, "contents": "short" }));
        let want = if c.legacy_defect("sftp writes don't truncate") {
            "shorth longer original body"
        } else {
            "short"
        };
        assert_remote_bytes(c, &path, want.as_bytes());
    }

    /// Autosave never creates files: a missing path is an error and stays
    /// missing.
    pub fn write_text_missing_refused(c: &mut Ctx) {
        let dir = c.scratch("write_text_missing_refused");
        let path = format!("{dir}/new.txt");
        let e = c.err("fs_write_text", json!({ "path": path, "contents": "x" }));
        assert_eq!(e, c.no_such_file());
        assert!(!c.fx.exists(&path));
    }

    pub fn write_text_directory_refused(c: &mut Ctx) {
        let dir = c.scratch("write_text_directory_refused");
        let e = c.err("fs_write_text", json!({ "path": dir, "contents": "x" }));
        assert_eq!(e, "path is a directory");
    }

    /// Saves are conflict-checked (plan §3, T5.5). The editor loads with
    /// `withHash` and saves with that `baseHash`; a file that changed
    /// underneath is refused with `conflict:` and the JSON `{remoteHash}`,
    /// and left exactly as it is. The legacy modes predate the contract:
    /// neither answers `withHash`, and legacy SSH never checks the hash.
    pub fn write_text_base_hash_conflict(c: &mut Ctx) {
        if !c.mode.is_server() {
            let _ = writeln!(std::io::stderr(), "{:?} write_text_base_hash_conflict: not characterized", c.mode);
            return;
        }
        let dir = c.scratch("write_text_base_hash_conflict");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!("printf 'loaded\\n' > {}", q(&path)));
        let loaded = c.ok("fs_read_text", json!({ "path": path, "withHash": true }));
        assert_eq!(loaded, json!({ "text": "loaded\n", "hash": sha256_hex(b"loaded\n") }));
        assert_eq!(c.ok("fs_read_text", json!({ "path": path })), json!("loaded\n"), "no hash unless asked");

        // Someone changes the file on the host after the editor loaded it.
        c.fx.sh(&format!("printf 'theirs\\n' > {}", q(&path)));
        let e = c.err("fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": loaded["hash"] }));
        let body = e.strip_prefix("conflict:").unwrap_or_else(|| panic!("a conflict: error, got {e:?}"));
        let body: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| panic!("JSON after conflict:, got {e:?}"));
        assert_eq!(body["remoteHash"], sha256_hex(b"theirs\n"), "{e}");
        assert_remote_bytes(c, &path, b"theirs\n");

        // Saving on top of what is there now lands.
        let theirs = body["remoteHash"].clone();
        assert_eq!(c.ok("fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": theirs })), Value::Null);
        assert_remote_bytes(c, &path, b"mine\n");

        // So does a >1 MB save, whole, before the reply.
        let big: String = (0..40_000).map(|i| format!("line {i:05} of a checked save ✓\n")).collect();
        assert!(big.len() > 1_000_000);
        let mine = sha256_hex(b"mine\n");
        assert_eq!(c.ok("fs_write_text", json!({ "path": path, "contents": big, "baseHash": mine })), Value::Null);
        assert_remote_bytes(c, &path, big.as_bytes());
        let reread = c.ok("fs_read_text", json!({ "path": path, "withHash": true }));
        assert_eq!(reread["hash"], sha256_hex(big.as_bytes()));
    }

    // create -------------------------------------------------------------------

    pub fn create_file_and_dir(c: &mut Ctx) {
        let dir = c.scratch("create_file_and_dir");
        assert_eq!(c.ok("fs_create", json!({ "path": format!("{dir}/a.txt"), "isDir": false })), Value::Null);
        assert_eq!(c.ok("fs_create", json!({ "path": format!("{dir}/sub"), "isDir": true })), Value::Null);
        assert_eq!(c.fx.sh(&format!("cd {} && ls -p && wc -c < a.txt | tr -d ' '", q(&dir))), "a.txt\nsub/\n0\n");
    }

    /// Create never clobbers. An existing name gets the machine-readable
    /// `exists:` error, whether the kind matches or not.
    pub fn create_existing_refused(c: &mut Ctx) {
        let dir = c.scratch("create_existing_refused");
        c.fx.sh(&format!("cd {} && printf keep > a.txt && mkdir sub", q(&dir)));
        let e = c.err("fs_create", json!({ "path": format!("{dir}/a.txt"), "isDir": false }));
        assert_eq!(e, r#"exists: "a.txt" already exists"#);
        let e = c.err("fs_create", json!({ "path": format!("{dir}/sub"), "isDir": false }));
        assert_eq!(e, r#"exists: "sub" already exists"#);
        assert_eq!(c.fx.cat(&format!("{dir}/a.txt")), "keep");
        let e = c.err("fs_create", json!({ "path": format!("{dir}/.."), "isDir": true }));
        assert_eq!(e, "invalid name");
    }

    // rename -------------------------------------------------------------------

    fn rename(c: &mut Ctx, from: &str, to: &str, overwrite: bool, keep_both: bool) -> Result<Value, String> {
        c.call("fs_rename", json!({ "from": from, "to": to, "overwrite": overwrite, "keepBoth": keep_both }))
    }

    pub fn rename_simple(c: &mut Ctx) {
        let dir = c.scratch("rename_simple");
        c.fx.sh(&format!("cd {} && printf one > a.txt && mkdir d", q(&dir)));
        let r = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/d/b.txt"), false, false).unwrap();
        assert_eq!(r, json!({ "path": format!("{dir}/d/b.txt") }));
        assert!(!c.fx.exists(&format!("{dir}/a.txt")));
        assert_eq!(c.fx.cat(&format!("{dir}/d/b.txt")), "one");
    }

    /// A taken destination is refused with `exists:`, and both files stay
    /// as they were.
    pub fn rename_conflict_refused(c: &mut Ctx) {
        let dir = c.scratch("rename_conflict_refused");
        c.fx.sh(&format!("cd {} && printf src > a.txt && printf dst > b.txt", q(&dir)));
        let e = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/b.txt"), false, false).unwrap_err();
        assert_eq!(e, r#"exists: "b.txt" already exists"#);
        assert_eq!(c.fx.cat(&format!("{dir}/a.txt")), "src");
        assert_eq!(c.fx.cat(&format!("{dir}/b.txt")), "dst");
    }

    /// `overwrite` removes the destination permanently (the remote has no
    /// Trash) and moves the source into its place.
    pub fn rename_overwrite_file(c: &mut Ctx) {
        if c.skip_finder("rename_overwrite_file") {
            return;
        }
        let dir = c.scratch("rename_overwrite_file");
        c.fx.sh(&format!("cd {} && printf src > a.txt && printf dst > b.txt", q(&dir)));
        let r = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/b.txt"), true, false).unwrap();
        assert_eq!(r["path"], format!("{dir}/b.txt"));
        assert_eq!(c.fx.sh(&format!("cd {} && ls -A", q(&dir))), "b.txt\n");
        assert_eq!(c.fx.cat(&format!("{dir}/b.txt")), "src");
    }

    /// Overwriting a non-empty directory replaces it wholesale. Nothing is
    /// merged.
    pub fn rename_overwrite_dir(c: &mut Ctx) {
        if c.skip_finder("rename_overwrite_dir") {
            return;
        }
        let dir = c.scratch("rename_overwrite_dir");
        c.fx.sh(&format!(
            "cd {} && mkdir -p s d/inner && printf new > s/only-src && printf old > d/inner/only-dst",
            q(&dir)
        ));
        let r = rename(c, &format!("{dir}/s"), &format!("{dir}/d"), true, false).unwrap();
        assert_eq!(r["path"], format!("{dir}/d"));
        assert_eq!(c.fx.sh(&format!("cd {} && find . | sort", q(&dir))), ".\n./d\n./d/only-src\n");
    }

    /// `keepBoth` picks the first free "name N" sibling: " 2" goes before the
    /// extension for files, at the end for directories and extensionless
    /// names, and after the whole name for dotfiles.
    pub fn rename_keep_both(c: &mut Ctx) {
        let dir = c.scratch("rename_keep_both");
        c.fx.sh(&format!(
            "cd {} && mkdir -p src && cd src && printf 1 > r1 && printf 2 > r2 && printf 3 > env && mkdir d1 && \
             cd .. && printf taken > report.txt && printf taken > '.env' && mkdir docs",
            q(&dir)
        ));
        let to = |n: &str| format!("{dir}/{n}");
        let from = |n: &str| format!("{dir}/src/{n}");
        assert_eq!(rename(c, &from("r1"), &to("report.txt"), false, true).unwrap()["path"], to("report 2.txt"));
        assert_eq!(rename(c, &from("r2"), &to("report.txt"), false, true).unwrap()["path"], to("report 3.txt"));
        assert_eq!(rename(c, &from("env"), &to(".env"), false, true).unwrap()["path"], to(".env 2"));
        assert_eq!(rename(c, &from("d1"), &to("docs"), false, true).unwrap()["path"], to("docs 2"));
        assert_eq!(c.fx.cat(&to("report.txt")), "taken");
        assert_eq!(c.fx.cat(&to("report 3.txt")), "2");
    }

    pub fn rename_missing_source(c: &mut Ctx) {
        let dir = c.scratch("rename_missing_source");
        let e = rename(c, &format!("{dir}/ghost"), &format!("{dir}/b"), false, false).unwrap_err();
        assert_eq!(e, "source no longer exists");
    }

    // trash --------------------------------------------------------------------

    /// Remote trash is a permanent recursive delete. Files and non-empty
    /// directories both go.
    pub fn trash_file_and_dir(c: &mut Ctx) {
        if c.skip_finder("trash_file_and_dir") {
            return;
        }
        let dir = c.scratch("trash_file_and_dir");
        c.fx.sh(&format!("cd {} && printf x > f && mkdir -p d/e && printf y > d/e/g && printf k > keep", q(&dir)));
        assert_eq!(c.ok("fs_trash", json!({ "path": format!("{dir}/f") })), Value::Null);
        assert_eq!(c.ok("fs_trash", json!({ "path": format!("{dir}/d") })), Value::Null);
        assert_eq!(c.fx.sh(&format!("cd {} && ls -A", q(&dir))), "keep\n");
    }

    /// A path that is already gone succeeds (`rm -rf` semantics). The local
    /// arm reports "path no longer exists" here: a known divergence.
    pub fn trash_missing_path(c: &mut Ctx) {
        let dir = c.scratch("trash_missing_path");
        let r = c.call("fs_trash", json!({ "path": format!("{dir}/ghost") }));
        if c.legacy_peer("fs_trash sends the path to the Finder's Trash") {
            assert_eq!(r, Err("path no longer exists".into()));
        } else {
            assert_eq!(r, Ok(Value::Null));
        }
    }

    /// The lexical guard refuses roots, home, relative paths, and anything
    /// shallower than three components, before any command runs. The local
    /// arm checks that the path exists first, and only `/` gets past that to
    /// its own guard (which canonicalizes, so it has no lexical cases).
    pub fn trash_refuses_shallow_paths(c: &mut Ctx) {
        let local = c.legacy_peer("fs_trash sends the path to the Finder's Trash");
        for (path, why) in [
            ("/", "refusing to delete a root path"),
            ("~", "refusing to delete a root path"),
            ("~/", "refusing to delete a root path"),
            ("relative/path/x", "refusing to delete a relative path"),
            ("/home/nonexistent-conformance", "refusing to delete a top-level path"),
            ("/a/b/../../..", "refusing to delete a path that escapes its root"),
        ] {
            let why = match (local, path) {
                (false, _) => why,
                (true, "/") => "refusing to delete the filesystem root",
                (true, _) => "path no longer exists",
            };
            assert_eq!(c.err("fs_trash", json!({ "path": path })), why, "{path}");
        }
    }

    // copy-in --------------------------------------------------------------------

    /// A Finder drop onto a remote tree: `src` is a path on the machine the
    /// app runs on (here, the test's own), and what it names ends up on the
    /// host. Folders arrive whole, binary and >1 MB files byte-exact, and a
    /// taken name is `exists:` unless `keepBoth`.
    pub fn copy_in_local_file_and_dir(c: &mut Ctx) {
        let dir = c.scratch("copy_in_local_file_and_dir");
        let local = PathBuf::from(format!("/tmp/hut-conformance-drop-{}-{}", std::process::id(), c.mode.slug()));
        let _ = std::fs::remove_dir_all(&local);
        std::fs::create_dir_all(local.join("folder/inner")).unwrap();
        std::fs::write(local.join("drop.txt"), "dropped\n").unwrap();
        std::fs::write(local.join("folder/a.txt"), "alpha\n").unwrap();
        let blob: Vec<u8> = (0..1_200_000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        std::fs::write(local.join("folder/inner/blob.bin"), &blob).unwrap();
        let src = |name: &str| local.join(name).to_string_lossy().into_owned();
        let drop = |c: &mut Ctx, name: &str, keep_both: bool| {
            c.call("fs_copy_in", json!({ "src": src(name), "destDir": dir, "overwrite": false, "keepBoth": keep_both }))
        };

        assert_eq!(drop(c, "drop.txt", false), Ok(json!({ "path": format!("{dir}/drop.txt") })));
        assert_eq!(c.fx.cat(&format!("{dir}/drop.txt")), "dropped\n");

        assert_eq!(drop(c, "folder", false), Ok(json!({ "path": format!("{dir}/folder") })));
        assert_eq!(c.fx.cat(&format!("{dir}/folder/a.txt")), "alpha\n");
        assert_eq!(c.fx.sha256(&format!("{dir}/folder/inner/blob.bin")), sha256_hex(&blob));

        assert_eq!(drop(c, "drop.txt", false), Err(r#"exists: "drop.txt" already exists"#.to_string()));
        assert_eq!(drop(c, "drop.txt", true), Ok(json!({ "path": format!("{dir}/drop 2.txt") })));
        assert_eq!(c.fx.cat(&format!("{dir}/drop 2.txt")), "dropped\n");
        let _ = std::fs::remove_dir_all(&local);
    }

    // content_search -------------------------------------------------------------

    /// Case-insensitive literal search. Ranges are UTF-16 code units. Binary
    /// files are skipped, and `.git`/`node_modules` are excluded.
    pub fn content_search_literal_case_insensitive(c: &mut Ctx) {
        let r = c.search("needle", false, false, false);
        assert_eq!(r["capped"], false);
        let want = search_want(
            c,
            vec![
                hit("build/out.txt", 1, "needle in build", json!([[0, 6]])),
                hit("debug.log", 1, "needle in log", json!([[0, 6]])),
                hit("src/main.rs", 2, "    let needle = \"Needle\";", json!([[8, 14], [18, 24]])),
                hit("src/main.rs", 3, "    // needles and NEEDLE", json!([[7, 13], [19, 25]])),
                hit("src/main.rs", 4, "    println!(\"{}\", needle);", json!([[19, 25]])),
                hit("src/main.rs", 6, "// 🎉 needle after emoji", json!([[6, 12]])),
                hit("src/main.rs", 7, "// needle1 needle22", json!([[3, 9], [11, 17]])),
                hit("src/nested/deep.txt", 1, "needle deep", json!([[0, 6]])),
            ],
            hit_path,
            rehit,
        );
        assert_eq!(hits(&r), want);
    }

    pub fn content_search_case_sensitive(c: &mut Ctx) {
        let r = c.search("Needle", false, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 2, "    let needle = \"Needle\";", json!([[18, 24]]))], hit_path, rehit);
        assert_eq!(hits(&r), want);
    }

    /// Whole-word: "needles", "needle1" and "needle22" don't match "needle".
    pub fn content_search_whole_word(c: &mut Ctx) {
        let r = c.search("needle", false, false, true);
        let h: Vec<_> = hits(&r).into_iter().map(|(p, l, _, r)| (p, l, r)).collect();
        let want = search_want(
            c,
            vec![
                ("build/out.txt".into(), 1, json!([[0, 6]])),
                ("debug.log".into(), 1, json!([[0, 6]])),
                ("src/main.rs".into(), 2, json!([[8, 14], [18, 24]])),
                ("src/main.rs".into(), 3, json!([[19, 25]])),
                ("src/main.rs".into(), 4, json!([[19, 25]])),
                ("src/main.rs".into(), 6, json!([[6, 12]])),
                ("src/nested/deep.txt".into(), 1, json!([[0, 6]])),
            ],
            |h: &(String, u64, Value)| h.0.as_str(),
            |h, p| (p, h.1, h.2.clone()),
        );
        assert_eq!(h, want);
    }

    /// Regex mode. The host's grep chooses the lines, using ERE. The app's
    /// regex re-derives the ranges.
    pub fn content_search_regex(c: &mut Ctx) {
        let r = c.search("needle[0-9]+", true, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 7, "// needle1 needle22", json!([[3, 10], [11, 19]]))], hit_path, rehit);
        assert_eq!(hits(&r), want);
    }

    /// A hit after an astral-plane character is offset by its two UTF-16
    /// units, not its four UTF-8 bytes.
    pub fn content_search_utf16_ranges(c: &mut Ctx) {
        let r = c.search("after emoji", false, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 6, "// 🎉 needle after emoji", json!([[13, 24]]))], hit_path, rehit);
        assert_eq!(hits(&r), want);
    }

    /// `node_modules` is never searched, and neither is binary `data.bin`.
    /// Legacy's grep fallback doesn't apply .gitignore, so it also returns
    /// hits from ignored `build/` and `debug.log` (a known defect).
    pub fn content_search_ignored_and_excluded(c: &mut Ctx) {
        let r = c.search("needle in", false, true, false);
        let paths: Vec<_> = hits(&r).into_iter().map(|h| h.0).collect();
        let want = search_want(c, vec!["build/out.txt".to_string(), "debug.log".to_string()], |p| p, |_, p| p);
        assert_eq!(paths, want);
    }

    pub fn content_search_empty_query(c: &mut Ctx) {
        assert_eq!(c.search("", false, false, false), json!({ "matches": [], "capped": false }));
    }

    /// A pattern the app's regex rejects fails before anything runs remotely.
    pub fn content_search_bad_regex(c: &mut Ctx) {
        let root = c.repo();
        let e = c.err(
            "content_search",
            json!({ "root": root, "query": "(", "isRegex": true, "caseSensitive": false, "wholeWord": false }),
        );
        assert!(e.starts_with("bad pattern: "), "{e}");
    }

    // git ------------------------------------------------------------------------

    pub fn git_status_repo(c: &mut Ctx) {
        let repo = c.repo();
        assert_eq!(
            c.ok("git_status", json!({ "path": repo })),
            json!({ "branch": "main", "dirty": true, "error": null, "op": null })
        );
    }

    /// Outside a repo: no branch, not dirty, and git's own error text.
    pub fn git_status_not_a_repo(c: &mut Ctx) {
        let dir = c.scratch("git_status_not_a_repo");
        let s = c.ok("git_status", json!({ "path": dir }));
        assert_eq!(s["branch"], Value::Null);
        assert_eq!(s["dirty"], false);
        assert_eq!(s["op"], Value::Null);
        let err = s["error"].as_str().expect("error string");
        assert!(err.starts_with("fatal: not a git repository"), "{err}");
    }

    /// Per-file status in porcelain order, with the index and work-tree
    /// letters split. Untracked entries report `U` on the work side, and
    /// `orig` is set only for renames and copies.
    pub fn git_changed_files_repo(c: &mut Ctx) {
        let repo = c.repo();
        let files = c.ok("git_changed_files", json!({ "path": repo }));
        let want = c.fx.sh(&format!("cd {} && git status --porcelain", q(&repo)));
        assert_eq!(
            want,
            " M README.md\n D gone.txt\nA  staged.txt\n?? broken-link\n?? link-to-readme\n\
             ?? link-to-src\n?? new.txt\n?? node_modules/\n",
            "the seeded repo drifted; update seed-repo.sh or this case"
        );
        let row = |path: &str, status: &str, index: &str, work: &str| {
            json!({ "path": path, "status": status, "index": index, "work": work,
                    "conflicted": false, "orig": null })
        };
        assert_eq!(
            files,
            json!([
                row("README.md", "M", "", "M"),
                row("gone.txt", "D", "", "D"),
                row("staged.txt", "A", "A", ""),
                row("broken-link", "U", "", "U"),
                row("link-to-readme", "U", "", "U"),
                row("link-to-src", "U", "", "U"),
                row("new.txt", "U", "", "U"),
                row("node_modules/", "U", "", "U"),
            ])
        );
    }

    // lsp ------------------------------------------------------------------------
    //
    // Every case gets its own document path (the stub never reads the disk),
    // because cases run in parallel against one server per root, and two
    // cases syncing different text into one document would race.

    /// A position request's args for `path` with the live buffer `text`.
    fn lsp_doc(c: &Ctx, path: &str, text: &str, line: u32, character: u32) -> Value {
        json!({
            "root": c.repo(), "path": path, "langId": "rust", "cmd": c.stub_lsp(),
            "line": line, "character": character, "text": text,
        })
    }

    /// `lsp_start` spawns the server, runs the handshake, and answers with
    /// the status record. `lsp_status` then answers the same record.
    pub fn lsp_start_reports_ready(c: &mut Ctx) {
        let (root, cmd) = (c.repo(), c.stub_lsp());
        let s = c.ok("lsp_start", json!({ "root": root, "cmd": cmd }));
        assert_eq!(s["state"], "ready", "{s}");
        let key = s["key"].as_str().expect("status key");
        assert!(key.starts_with(&cmd.join(" ")) && key.ends_with(&root), "{key}");
        assert_eq!(c.ok("lsp_status", json!({ "root": root, "cmd": cmd })), s);
    }

    /// A server that isn't installed is reported as failed, with the reason,
    /// rather than as an error. Legacy SSH runs the command in a login shell
    /// over `exec`, can't tell "not found" from a crash, and says the server
    /// exited.
    pub fn lsp_start_missing_server(c: &mut Ctx) {
        let root = c.repo();
        let s = c.ok("lsp_start", json!({ "root": root, "cmd": ["hut-no-such-lsp"] }));
        assert_eq!(s["state"], "failed", "{s}");
        let why = if c.legacy_defect("a missing remote language server reads as a crash") {
            "server exited before answering initialize"
        } else {
            "hut-no-such-lsp not found"
        };
        assert_eq!(s["detail"], why, "{s}");
    }

    /// Hover returns the server's Hover verbatim: contents and range.
    pub fn lsp_hover_word(c: &mut Ctx) {
        let path = format!("{}/src/hover_word.rs", c.repo());
        let text = "fn main() {\n    let needle = 1;\n}\n";
        let h = c.ok("lsp_hover", lsp_doc(c, &path, text, 1, 9));
        assert_eq!(
            h,
            json!({
                "contents": { "kind": "markdown", "value": "`needle`" },
                "range": { "start": { "line": 1, "character": 8 }, "end": { "line": 1, "character": 14 } },
            })
        );
    }

    /// Positions pass through in UTF-16 units: two emoji before the word are
    /// four units, not eight bytes and not two characters.
    pub fn lsp_hover_after_emoji(c: &mut Ctx) {
        let path = format!("{}/src/hover_emoji.rs", c.repo());
        let text = "// 🎉🎉 target here\n";
        let h = c.ok("lsp_hover", lsp_doc(c, &path, text, 0, 9));
        assert_eq!(h["contents"]["value"], "`target`");
        assert_eq!(h["range"], json!({ "start": { "line": 0, "character": 8 }, "end": { "line": 0, "character": 14 } }));
    }

    /// Off a word, the server's null comes back as null.
    pub fn lsp_hover_off_a_word(c: &mut Ctx) {
        let path = format!("{}/src/hover_off.rs", c.repo());
        let h = c.ok("lsp_hover", lsp_doc(c, &path, "a   b\n", 0, 2));
        assert_eq!(h, Value::Null);
    }

    /// Diagnostics the server publishes for a synced document reach every
    /// window as `lsp://diagnostics` { path, diagnostics }, with the path
    /// turned back from the file URI.
    pub fn lsp_diagnostics_published(c: &mut Ctx) {
        let path = format!("{}/src/diag file.rs", c.repo());
        let text = "fn main() {\n    // TODO: one\n    let x = 1; // TODO two\n}\n";
        c.ok("lsp_hover", lsp_doc(c, &path, text, 0, 0));
        let want_path = path.clone();
        let d = c
            .remote
            .event("lsp://diagnostics", Duration::from_secs(20), &move |p| p["path"] == want_path.as_str())
            .expect("no lsp://diagnostics event for the document");
        let diag = |line: u64, ch: u64| {
            json!({
                "range": { "start": { "line": line, "character": ch }, "end": { "line": line, "character": ch + 4 } },
                "severity": 2, "source": "hut-stub-lsp", "message": format!("TODO at {line}:{ch}"),
            })
        };
        assert_eq!(d, json!({ "path": path, "diagnostics": [diag(1, 7), diag(2, 18)] }));
    }

    /// Closing a document the editor closed answers null, and the next
    /// request about it opens it again with the text it sends: hover still
    /// answers, against that text.
    pub fn lsp_close_then_the_next_request_reopens(c: &mut Ctx) {
        let path = format!("{}/src/close_reopen.rs", c.repo());
        let (root, cmd) = (c.repo(), c.stub_lsp());
        c.ok("lsp_hover", lsp_doc(c, &path, "let needle = 1;\n", 0, 5));
        assert_eq!(c.ok("lsp_close", json!({ "root": root, "cmd": cmd, "path": path })), Value::Null);
        let h = c.ok("lsp_hover", lsp_doc(c, &path, "let haystack = 1;\n", 0, 5));
        assert_eq!(h["contents"]["value"], "`haystack`", "{h}");
    }

    // new_agent_launch --------------------------------------------------------------

    /// A prompt path of this mode's own, so modes sharing a host never collide.
    fn prompt_path(c: &Ctx, name: &str) -> String {
        format!("~/.term-hut/prompts/{name}-{}.md", c.mode.slug())
    }

    /// The new-agent dialog's printed line, as ui/src/newAgent.js assembles it.
    fn agent_command(cwd: &str, prompt_path: &str) -> String {
        format!(
            "th agent run --cwd {cwd} --label \"conformance run\" --permission-mode default \
             --effort low --prompt-file {prompt_path}"
        )
    }

    /// A prompt that needs quoting on its way to the host.
    const PROMPT: &str = "check the $HOME `tree` and don't \"stop\"\nsecond line";

    /// `writeOnly` stages the prompt file on the host and runs nothing.
    pub fn new_agent_launch_write_only(c: &mut Ctx) {
        let pp = prompt_path(c, "write-only");
        let r = c.ok(
            "new_agent_launch",
            json!({ "command": agent_command("~", &pp), "prompt": PROMPT, "promptPath": pp, "writeOnly": true }),
        );
        assert_eq!(r, json!({ "agentId": null, "pid": null, "report": [format!("prompt written to {pp}")] }));
        let file = pp.replacen('~', c.fx.home(), 1);
        assert_eq!(c.fx.cat(&file), PROMPT);
    }

    /// Anything that isn't the dialog's own `th agent run` line, a prompt path
    /// outside the prompts dir, or an empty prompt is refused before anything
    /// reaches the host.
    pub fn new_agent_launch_refused(c: &mut Ctx) {
        let pp = prompt_path(c, "refused");
        let good = agent_command("~", &pp);
        for (command, path, prompt, why) in [
            ("th web stop".to_string(), pp.clone(), PROMPT, "not a `th agent run` command".to_string()),
            (
                format!("{good}; rm -rf ~"),
                pp.clone(),
                PROMPT,
                "refusing shell metacharacter ';' in command".to_string(),
            ),
            (
                good.clone(),
                "~/elsewhere/x.md".to_string(),
                PROMPT,
                "prompt path must be ~/.term-hut/prompts/<slug>.md, got ~/elsewhere/x.md".to_string(),
            ),
            (good.clone(), pp.clone(), "  \n", "the prompt is empty — the agent would sit idle forever".to_string()),
        ] {
            let e = c.err("new_agent_launch", json!({ "command": command, "prompt": prompt, "promptPath": path }));
            assert_eq!(e, why, "{command}");
        }
        assert!(!c.fx.exists(&pp.replacen('~', c.fx.home(), 1)), "a refused launch wrote its prompt");
    }

    /// When `th agent run` fails, its own error line is the reply. The prompt
    /// file is written first, so it is there anyway.
    pub fn new_agent_launch_missing_cwd(c: &mut Ctx) {
        let pp = prompt_path(c, "missing-cwd");
        let e = c.err(
            "new_agent_launch",
            json!({ "command": agent_command("~/no-such-dir", &pp), "prompt": PROMPT, "promptPath": pp }),
        );
        assert_eq!(e, format!("hut: --cwd {}/no-such-dir: No such file or directory (os error 2)", c.fx.home()));
        assert_eq!(c.fx.cat(&pp.replacen('~', c.fx.home(), 1)), PROMPT);
    }

    /// A launch that spawns: the reply carries the agent id and pid parsed
    /// from the CLI's report, and the report lines verbatim.
    pub fn new_agent_launch_spawned(c: &mut Ctx) {
        if let Some(claude) = real_claude(c) {
            let _ = writeln!(
                std::io::stderr(),
                "{:?} new_agent_launch_spawned: skipped, the peer would spawn the real CLI at {claude}",
                c.mode
            );
            return;
        }
        let pp = prompt_path(c, "spawned");
        let r = c.ok(
            "new_agent_launch",
            json!({ "command": agent_command("~", &pp), "prompt": PROMPT, "promptPath": pp }),
        );
        let id = r["agentId"].as_str().expect("agent id").to_string();
        let pid = r["pid"].as_u64().expect("pid");
        if matches!(c.fx.oracle, Oracle::Local) {
            // The peer really spawned an agent (the stub claude); stop it.
            c.fx.sh(&format!("kill {pid} 2>/dev/null || true"));
        }
        assert!(!id.is_empty() && pid > 0, "{r}");
        assert_eq!(
            r["report"],
            json!([
                format!("{id} · spawned · pid {pid} · ~/.term-hut/agents/{id}/"),
                "✓ detached — attach from any device with ⌘⇧A",
            ])
        );
        assert_eq!(c.fx.cat(&pp.replacen('~', c.fx.home(), 1)), PROMPT);
    }

    /// On a peer on this machine, the Claude CLI the daemon would find, if it
    /// isn't the harness's stub. cli.rs asks a login zsh first, and a login
    /// shell puts the system paths back, so a CLI installed there would be
    /// found despite the daemon's minimal PATH.
    fn real_claude(c: &Ctx) -> Option<String> {
        if !matches!(c.fx.oracle, Oracle::Local) || !Path::new("/bin/zsh").exists() {
            return None;
        }
        let out = c.fx.sh_raw(
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/zsh -lc 'command -v claude' 2>/dev/null || true",
            None,
        );
        let found = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!found.is_empty()).then_some(found)
    }
}
