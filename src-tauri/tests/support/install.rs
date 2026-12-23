//! Harness for the conch-server install suites (`remote_install.rs`,
//! `remote_doctor.rs`; docs/plans/remote-server.md T3.1, T3.3–T3.5).
//!
//! The suites drive the real app binary as `th remote install` and
//! `th remote doctor` against the docker sshd fixtures, with the release
//! download pointed at the fixture's release-asset server. What they install
//! is the real `conch-server`, cross-built here for the fixture's architecture
//! (static musl via `cargo zigbuild`, as the release is), gzipped, published
//! into the asset tree under the GitHub release layout, and listed in a test
//! manifest the app is told to use instead of the embedded one:
//!
//! - `CONCH_SERVER_RELEASE_BASE` is the download base as the host sees it
//!   (`http://assets.hut.test:8080/<owner>/<repo>/releases/download`);
//! - `CONCH_SERVER_RELEASE_BASE_LOCAL` is the same base as this machine sees it,
//!   for the client's local-download fallback;
//! - `CONCH_SERVER_MANIFEST` names the test manifest.
//!
//! Every install runs from its own isolated `$HOME` under `/tmp`, whose
//! `~/.ssh` knows exactly one host, the fixture, and which holds the client's
//! `~/.term-hut/server-cache/`. No ssh-agent is passed on.
//!
//! The asset server's fault state and download log are shared by every
//! container in the fixture scope, so each case holds [`serial`] for its whole
//! run. The containers are left running between runs, like the conformance
//! suite's; each case wipes the host's install directories before it starts.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use hut_proto::{ConnectStatus, RemoteError};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The fixture scope the install suites run in: their own asset server and
/// network, so faults set here never reach a conformance run.
pub const SCOPE: &str = "install";

/// Where the remote-server-dir setting points in the noexec cases: `/tmp` is
/// on the container's own filesystem, which allows exec.
pub const SETTING_DIR: &str = "/tmp/hut-srv-setting";

/// Whether the docker-backed suites should run. Otherwise say why, once.
pub fn enabled(suite: &str) -> bool {
    static NOTED: std::sync::Once = std::sync::Once::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    NOTED.call_once(|| {
        let _ = writeln!(
            std::io::stderr(),
            "{suite}: skipped. These cases need the docker sshd fixture; run with \
             HUT_SSH_IT=1 (see docker/sshd-test/README.md)."
        );
    });
    false
}

/// Held for a whole case: the asset server's faults and log are global.
pub fn serial() -> MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// POSIX single-quote for scripts run on the host.
pub fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

// --- the release under test -------------------------------------------------------

/// The conch-server release the suites publish: one real binary for the
/// fixture's target, plus manifests that do and don't vouch for it.
pub struct Release {
    /// conch-server's Cargo.toml version, which is also the app's.
    pub version: String,
    /// The fixture's target triple.
    pub target: String,
    /// `conch-server-stable-{version}-{target}.gz`.
    pub asset: String,
    pub gz: PathBuf,
    pub gz_sha256: String,
    pub binary_sha256: String,
    /// A manifest listing the published binary's real hashes.
    pub manifest: PathBuf,
    /// A manifest whose `binary_sha256` for the target is [`WRONG_SHA`]: the
    /// published binary is one it doesn't vouch for.
    pub wrong_manifest: PathBuf,
}

impl Release {
    /// A manifest for this release whose `binary_sha256` for the target is
    /// `binary_sha256`: it vouches for a stand-in binary planted on the host
    /// instead of the published one. Written next to the release, once per
    /// hash.
    pub fn manifest_vouching_for(&self, binary_sha256: &str) -> PathBuf {
        let path = self.gz.with_file_name(format!("manifest-{binary_sha256}.json"));
        std::fs::write(&path, manifest_json(&self.version, &self.target, &self.gz_sha256, binary_sha256)).unwrap();
        path
    }
}

/// The binary hash the wrong manifest expects.
pub const WRONG_SHA: &str = "1111111111111111111111111111111111111111111111111111111111111111";

/// `conch-server-stable-{version}`: the installed binary's file name.
pub fn binary_name(release: &Release) -> String {
    format!("conch-server-stable-{}", release.version)
}

/// `hut-server-stable-{version}`: what releases through 26.12.15 named it.
pub fn legacy_binary_name(release: &Release) -> String {
    format!("hut-server-stable-{}", release.version)
}

fn conch_server_version() -> String {
    let toml = std::fs::read_to_string(repo_root().join("src-tauri/crates/conch-server/Cargo.toml")).unwrap();
    toml.lines()
        .find_map(|l| l.strip_prefix("version = \"")?.strip_suffix('"').map(str::to_string))
        .expect("conch-server version")
}

/// Build (once per process) and describe the release for `platform`
/// (`linux/arm64` or `linux/amd64`).
pub fn release(platform: &str) -> &'static Release {
    static RELEASE: OnceLock<Release> = OnceLock::new();
    RELEASE.get_or_init(|| build_release(platform))
}

fn build_release(platform: &str) -> Release {
    let target = match platform {
        "linux/arm64" => "aarch64-unknown-linux-musl",
        "linux/amd64" => "x86_64-unknown-linux-musl",
        other => panic!("no conch-server target for fixture platform {other}"),
    }
    .to_string();
    let version = conch_server_version();
    // Its own target dir: the outer `cargo test` may still hold the suite's.
    let work = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("hut-install-it");
    let target_dir = work.join("target");
    std::fs::create_dir_all(&work).unwrap();
    let out = Command::new("cargo")
        .args(["zigbuild", "--release", "-p", "conch-server", "--target", &target])
        .current_dir(repo_root().join("src-tauri"))
        .env("CARGO_TARGET_DIR", &target_dir)
        .env("CARGO_PROFILE_RELEASE_STRIP", "symbols")
        .output()
        .expect("run cargo zigbuild (cargo install cargo-zigbuild; brew install zig)");
    assert!(out.status.success(), "cargo zigbuild conch-server failed:\n{}", String::from_utf8_lossy(&out.stderr));
    let bin = std::fs::read(target_dir.join(&target).join("release/conch-server")).unwrap();

    let asset = format!("conch-server-stable-{version}-{target}.gz");
    let gz = work.join(&asset);
    let status = Command::new("sh")
        .args(["-c", "gzip -9 -n -c \"$0\" > \"$1\""])
        .arg(target_dir.join(&target).join("release/conch-server"))
        .arg(&gz)
        .status()
        .unwrap();
    assert!(status.success(), "gzip failed");
    let gz_sha256 = sha256_hex(&std::fs::read(&gz).unwrap());
    let binary_sha256 = sha256_hex(&bin);

    let manifest = work.join("manifest.json");
    let wrong_manifest = work.join("wrong-manifest.json");
    std::fs::write(&manifest, manifest_json(&version, &target, &gz_sha256, &binary_sha256)).unwrap();
    std::fs::write(&wrong_manifest, manifest_json(&version, &target, &gz_sha256, WRONG_SHA)).unwrap();
    Release { version, target, asset, gz, gz_sha256, binary_sha256, manifest, wrong_manifest }
}

/// A manifest in `hut_proto::manifest`'s format. The fixture's target gets
/// the given hashes; the targets the suites never install get placeholders.
fn manifest_json(version: &str, target: &str, gz_sha: &str, bin_sha: &str) -> String {
    let assets: Vec<Value> = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl", "aarch64-apple-darwin"]
        .iter()
        .map(|t| {
            let (sha, binary) = if *t == target { (gz_sha, bin_sha) } else { (&"0".repeat(64)[..], &"0".repeat(64)[..]) };
            serde_json::json!({
                "target": t,
                "name": format!("conch-server-stable-{version}-{t}.gz"),
                "sha256": sha,
                "binary_sha256": binary,
            })
        })
        .collect();
    serde_json::json!({ "version": version, "channel": "stable", "assets": assets }).to_string()
}

// --- fixture hosts ------------------------------------------------------------------

/// One sshd fixture container, as `sshd-fixture.sh up` described it.
pub struct Fixture {
    env: HashMap<String, String>,
    pub release: &'static Release,
}

/// One download the asset server logged.
#[derive(Debug, Clone)]
pub struct Download {
    pub fault: String,
    pub bytes: u64,
    /// The client's address: the sshd container's for a download made on the
    /// host, the docker gateway's for one made on this machine.
    pub client: String,
    pub ua: String,
    /// Server time the request arrived, in seconds.
    pub t: f64,
}

impl Fixture {
    /// `up --name hut-install-<case> <switches>` in the install scope, then
    /// publish the release, clear the asset server's faults and log, and wipe
    /// every install directory on the host.
    pub fn up(case: &str, switches: &[&str]) -> Fixture {
        Fixture::up_in(SCOPE, &format!("hut-install-{case}"), switches)
    }

    /// `up --name <name> <switches>` in fixture scope `scope`, then the same
    /// release setup as [`Fixture::up`]. Suites that cut links or add
    /// latency (the route, chaos and perf suites) use scopes of their own,
    /// so their faults never reach another suite's host.
    pub fn up_in(scope: &str, name: &str, switches: &[&str]) -> Fixture {
        let mut args = vec!["up", "--name", name];
        args.extend_from_slice(switches);
        let out = Command::new(repo_root().join("scripts/sshd-fixture.sh"))
            .args(&args)
            .env("HUT_FIXTURE_SCOPE", scope)
            // The scope is torn down once this test binary exits.
            .env("HUT_FIXTURE_OWNER", std::process::id().to_string())
            .output()
            .expect("run sshd-fixture.sh");
        assert!(out.status.success(), "sshd-fixture.sh up {switches:?} failed:\n{}", String::from_utf8_lossy(&out.stderr));
        let env: HashMap<String, String> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let release = release(&env["HUT_SSH_IT_PLATFORM"]);
        let fx = Fixture { env, release };
        fx.publish();
        fx.set_fault("ok", None);
        fx.clear_log();
        fx.reset();
        fx
    }

    pub fn var(&self, key: &str) -> &str {
        self.env.get(key).unwrap_or_else(|| panic!("fixture env has no {key}"))
    }

    /// The remote user's `$HOME`.
    pub fn home(&self) -> &str {
        self.var("HUT_SSH_IT_HOME")
    }

    /// Where a default install puts the binary.
    pub fn default_binary(&self) -> String {
        format!("{}/.hutsonlabs/conch/server/{}", self.home(), binary_name(self.release))
    }

    /// Where the `$XDG_DATA_HOME` fallback puts it (XDG_DATA_HOME is unset on
    /// the fixture, so it is `~/.local/share`).
    pub fn xdg_binary(&self) -> String {
        format!("{}/.local/share/term-hut/server/{}", self.home(), binary_name(self.release))
    }

    /// Where the `remote.server_dir` setting [`SETTING_DIR`] puts it.
    pub fn setting_binary(&self) -> String {
        format!("{SETTING_DIR}/{}", binary_name(self.release))
    }

    fn publish(&self) {
        let dir = Path::new(self.var("HUT_SSH_IT_ASSET_DIR"))
            .join(self.var("HUT_SSH_IT_ASSET_REPO"))
            .join("releases/download")
            .join(format!("v{}", self.release.version));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(&self.release.gz, dir.join(&self.release.asset)).unwrap();
    }

    /// Remove everything an install could have left on the host.
    pub fn reset(&self) {
        self.sh(&format!(
            "chmod -R u+w ~/.hutsonlabs ~/.hut_server ~/.local/share/term-hut {SETTING_DIR} 2>/dev/null; \
             rm -rf ~/.hutsonlabs ~/.hut_server ~/.local/share/term-hut {SETTING_DIR}"
        ));
    }

    /// The download base as the host sees it.
    pub fn remote_base(&self) -> String {
        format!("{}/{}/releases/download", self.var("HUT_SSH_IT_ASSET_URL_REMOTE"), self.var("HUT_SSH_IT_ASSET_REPO"))
    }

    /// The download base as this machine sees it.
    pub fn local_base(&self) -> String {
        format!("{}/{}/releases/download", self.var("HUT_SSH_IT_ASSET_URL"), self.var("HUT_SSH_IT_ASSET_REPO"))
    }

    /// The container's address on the fixture network: the `client` of every
    /// download made on the host.
    pub fn ip(&self) -> String {
        let out = Command::new("docker")
            .args([
                "inspect",
                "-f",
                "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                self.var("HUT_SSH_IT_CONTAINER"),
            ])
            .output()
            .expect("docker inspect");
        assert!(out.status.success(), "docker inspect failed");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// Fault the next `count` downloads (every one, if `None`) with `mode`.
    pub fn set_fault(&self, mode: &str, count: Option<u32>) {
        let url = match count {
            Some(n) => format!("{}/_fault?mode={mode}&count={n}", self.var("HUT_SSH_IT_ASSET_URL")),
            None => format!("{}/_fault?mode={mode}", self.var("HUT_SSH_IT_ASSET_URL")),
        };
        let out = Command::new("curl").args(["-fsS", "-X", "POST", &url]).output().unwrap();
        assert!(out.status.success(), "setting fault {mode} failed");
    }

    pub fn clear_log(&self) {
        let url = format!("{}/_log/clear", self.var("HUT_SSH_IT_ASSET_URL"));
        let out = Command::new("curl").args(["-fsS", "-X", "POST", &url]).output().unwrap();
        assert!(out.status.success(), "clearing the asset log failed");
    }

    /// Every download since the last clear, oldest first.
    pub fn log(&self) -> Vec<Download> {
        let url = format!("{}/_log", self.var("HUT_SSH_IT_ASSET_URL"));
        let out = Command::new("curl").args(["-fsS", &url]).output().unwrap();
        assert!(out.status.success(), "reading the asset log failed");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| {
                let e: Value = serde_json::from_str(l).expect("log line is JSON");
                Download {
                    fault: e["fault"].as_str().unwrap_or_default().to_string(),
                    bytes: e["bytes"].as_u64().unwrap_or(0),
                    client: e["client"].as_str().unwrap_or_default().to_string(),
                    ua: e["ua"].as_str().unwrap_or_default().to_string(),
                    t: e["t"].as_f64().unwrap_or(0.0),
                }
            })
            .collect()
    }

    /// The logged downloads made on the host, and those made on this machine.
    pub fn split_log(&self) -> (Vec<Download>, Vec<Download>) {
        let ip = self.ip();
        self.log().into_iter().partition(|d| d.client == ip)
    }

    /// `split_log` once at least `remote` host downloads and `local` ones
    /// are logged, or as it stands after 10 s. A download is logged when the
    /// asset server finishes answering it, which can land after the install
    /// that asked has already moved on (a failed wget's 403, say), so a
    /// count is waited for, never read once.
    pub fn split_log_reaching(&self, remote: usize, local: usize) -> (Vec<Download>, Vec<Download>) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let (r, l) = self.split_log();
            if (r.len() >= remote && l.len() >= local) || std::time::Instant::now() >= deadline {
                return (r, l);
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    /// Run `script` on the host as `hut` over the system ssh client (the
    /// oracle, independent of the code under test). Panics on failure.
    pub fn sh(&self, script: &str) -> String {
        let out = self.sh_raw(script);
        assert!(
            out.status.success(),
            "oracle command failed ({}): {script}\n{}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    pub fn sh_raw(&self, script: &str) -> Output {
        self.ssh_command(&[], script).stdin(Stdio::null()).output().expect("spawn ssh")
    }

    /// The system ssh client, as a human runs it, logged in to the host as
    /// `hut` to run `script`, with `flags` before the destination (`-tt`
    /// for a terminal on the host).
    pub fn ssh_command(&self, flags: &[&str], script: &str) -> Command {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-F",
            "/dev/null",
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
        ])
        .args(flags)
        .arg(format!("{}@{}", self.var("HUT_SSH_IT_USER"), self.var("HUT_SSH_IT_HOST")))
        .arg(script);
        cmd
    }

    /// Run `script` in the container with `docker exec`, as `user` (`hut`
    /// or `root`), bypassing sshd: the way in that still works while a
    /// chaos case has the ssh port cut off, and the only way to run
    /// `iptables` and `tc`. Panics on failure.
    pub fn exec_as(&self, user: &str, script: &str) -> String {
        let out = Command::new("docker")
            .args(["exec", "-u", user, self.var("HUT_SSH_IT_CONTAINER"), "sh", "-c", script])
            .stdin(Stdio::null())
            .output()
            .expect("docker exec");
        assert!(
            out.status.success(),
            "docker exec as {user} failed ({}): {script}\n{}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    pub fn exists(&self, path: &str) -> bool {
        self.sh(&format!("if [ -e {p} ] || [ -L {p} ]; then echo y; else echo n; fi", p = q(path))).trim() == "y"
    }

    /// SHA-256 of a file on the host.
    pub fn sha256(&self, path: &str) -> String {
        self.sh(&format!("sha256sum {}", q(path))).split_whitespace().next().unwrap_or_default().to_string()
    }

    /// Entry names in a directory on the host (empty if it doesn't exist).
    pub fn ls(&self, dir: &str) -> Vec<String> {
        let mut names: Vec<String> =
            self.sh(&format!("ls -A {} 2>/dev/null || true", q(dir))).lines().map(str::to_string).collect();
        names.sort();
        names
    }

    /// Put a file that is not conch-server at `path`, executable, as a corrupt
    /// install would leave it. Returns its SHA-256.
    pub fn plant_corrupt_binary(&self, path: &str) -> String {
        self.plant_script(path, "#!/bin/sh\necho corrupt\n")
    }

    /// Write `contents` to `path` on the host, executable (creating its
    /// directory). Returns its SHA-256.
    pub fn plant_script(&self, path: &str, contents: &str) -> String {
        let dir = path.rsplit_once('/').unwrap().0;
        self.sh(&format!(
            "mkdir -p {d} && printf '%s' {c} > {p} && chmod 755 {p}",
            d = q(dir),
            c = q(contents),
            p = q(path)
        ));
        self.sha256(path)
    }
}

// --- the app under test ---------------------------------------------------------------

/// An isolated client `$HOME` whose `~/.ssh` knows the fixture by
/// [`Client::ALIAS`]. Removed on drop.
pub struct Client {
    pub home: PathBuf,
}

/// How the client's `~/.ssh` is set up.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SshSetup {
    /// The fixture's key and its pinned host key.
    Trusted,
    /// The key, but no `known_hosts`: the host key is unknown.
    UnknownHostKey,
    /// The pinned host key, but no identity at all.
    NoIdentity,
}

/// One `th remote install --json` run.
pub struct InstallRun {
    pub code: i32,
    pub json: Value,
    pub stdout: String,
    pub stderr: String,
}

/// One `th remote doctor` run.
pub struct DoctorRun {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Client {
    pub const ALIAS: &'static str = "hut-install-fixture";

    pub fn new(fx: &Fixture) -> Client {
        Client::with(fx, SshSetup::Trusted)
    }

    pub fn with(fx: &Fixture, setup: SshSetup) -> Client {
        let home = private_home();
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        let identity = match setup {
            SshSetup::NoIdentity => String::new(),
            _ => format!("  IdentityFile {}\n", fx.var("HUT_SSH_IT_KEY")),
        };
        std::fs::write(
            ssh.join("config"),
            format!(
                "Host {}\n  HostName {}\n  Port {}\n  User {}\n{identity}",
                Client::ALIAS,
                fx.var("HUT_SSH_IT_HOST"),
                fx.var("HUT_SSH_IT_PORT"),
                fx.var("HUT_SSH_IT_USER"),
            ),
        )
        .unwrap();
        if setup != SshSetup::UnknownHostKey {
            std::fs::copy(fx.var("HUT_SSH_IT_KNOWN_HOSTS"), ssh.join("known_hosts")).unwrap();
        }
        Client { home }
    }

    /// The client's local copy of downloaded server binaries.
    pub fn cache_dir(&self) -> PathBuf {
        self.home.join(".term-hut/server-cache")
    }

    /// Every file under the cache, recursively, by name.
    pub fn cached(&self) -> Vec<String> {
        fn walk(dir: &Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                if e.path().is_dir() {
                    walk(&e.path(), out);
                } else {
                    out.push(e.file_name().to_string_lossy().into_owned());
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.cache_dir(), &mut out);
        out
    }

    /// The app, as `th <args>`, with the fixture's release wiring and `env`.
    fn th(&self, fx: &Fixture, args: &[&str], env: &[(&str, &str)]) -> (i32, String, String) {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_conch"));
        cmd.args(args)
            .env("HOME", &self.home)
            .env_remove("SSH_AUTH_SOCK")
            .env_remove("HUT_BUILD_REMOTE_SERVER")
            .env_remove("XDG_DATA_HOME")
            .env("CONCH_SERVER_RELEASE_BASE", fx.remote_base())
            .env("CONCH_SERVER_RELEASE_BASE_LOCAL", fx.local_base())
            .env("CONCH_SERVER_MANIFEST", &fx.release.manifest)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in env {
            cmd.env(k, v);
        }
        let child = cmd.spawn().expect("spawn term-hut");
        let pid = child.id();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(child.wait_with_output());
        });
        // Generous: the backoff cases wait 5 s by design, and the dev-build
        // case compiles conch-server.
        let out = match rx.recv_timeout(Duration::from_secs(600)) {
            Ok(out) => out.expect("wait term-hut"),
            Err(_) => {
                let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
                panic!("th {args:?} did not finish within 10 minutes");
            }
        };
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    /// `th remote install <fixture> --json <flags>`.
    pub fn install(&self, fx: &Fixture, flags: &[&str], env: &[(&str, &str)]) -> InstallRun {
        let mut args = vec!["remote", "install", Client::ALIAS, "--json"];
        args.extend_from_slice(flags);
        let (code, stdout, stderr) = self.th(fx, &args, env);
        let json = stdout
            .lines()
            .rev()
            .find_map(|l| serde_json::from_str::<Value>(l).ok())
            .unwrap_or_else(|| panic!("th remote install printed no JSON (exit {code}):\n{stdout}\nstderr:\n{stderr}"));
        InstallRun { code, json, stdout, stderr }
    }

    /// `th remote doctor <fixture> <flags>`, `--json` included or not by the
    /// caller.
    pub fn doctor(&self, fx: &Fixture, flags: &[&str], env: &[(&str, &str)]) -> DoctorRun {
        let mut args = vec!["remote", "doctor", Client::ALIAS];
        args.extend_from_slice(flags);
        let (code, stdout, stderr) = self.th(fx, &args, env);
        DoctorRun { code, stdout, stderr }
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// A new `/tmp/hut-install-<pid>-<random>`, mode 0700, never reused. `/tmp`
/// rather than `$TMPDIR`, like `support::daemon`: nothing from the user's
/// real home may leak in.
fn private_home() -> PathBuf {
    use std::hash::{BuildHasher, RandomState};
    use std::os::unix::fs::DirBuilderExt;
    for attempt in 0u32..100 {
        let suffix = RandomState::new().hash_one((attempt, Instant::now())) & 0xffff_ffff;
        let home = PathBuf::from(format!("/tmp/hut-install-{}-{suffix:08x}", std::process::id()));
        match std::fs::DirBuilder::new().mode(0o700).create(&home) {
            Ok(()) => return home,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => panic!("cannot create {}: {e}", home.display()),
        }
    }
    panic!("no free /tmp/hut-install-* home after 100 tries");
}

impl InstallRun {
    fn context(&self) -> String {
        format!("exit {}\nstdout:\n{}\nstderr:\n{}", self.code, self.stdout, self.stderr)
    }

    /// Assert the install succeeded; return the installed binary's path.
    pub fn assert_ok(&self) -> String {
        assert_eq!(self.json["ok"], Value::Bool(true), "install failed:\n{}", self.context());
        assert_eq!(self.code, 0, "a successful install exits 0:\n{}", self.context());
        self.json["binary"].as_str().unwrap_or_else(|| panic!("no binary path:\n{}", self.context())).to_string()
    }

    /// Assert the install gave up; return its error.
    pub fn assert_err(&self) -> RemoteError {
        assert_eq!(self.json["ok"], Value::Bool(false), "install succeeded:\n{}", self.context());
        assert_ne!(self.code, 0, "a failed install exits non-zero:\n{}", self.context());
        serde_json::from_value(self.json["error"].clone())
            .unwrap_or_else(|e| panic!("error is not a RemoteError ({e}):\n{}", self.context()))
    }

    /// `tried` of a successful install.
    pub fn tried(&self) -> Vec<String> {
        serde_json::from_value(self.json["tried"].clone())
            .unwrap_or_else(|e| panic!("tried is not a list of strings ({e}):\n{}", self.context()))
    }

    /// The connection-UI statuses, in the order they were reported.
    pub fn stages(&self) -> Vec<ConnectStatus> {
        serde_json::from_value(self.json["stages"].clone())
            .unwrap_or_else(|e| panic!("stages is not a list of statuses ({e}):\n{}", self.context()))
    }
}

/// Zed's order of connection statuses (`ConnectStatus`'s declaration order).
fn rank(s: ConnectStatus) -> usize {
    [
        ConnectStatus::Connecting,
        ConnectStatus::Authenticating,
        ConnectStatus::Probing,
        ConnectStatus::DownloadingServer,
        ConnectStatus::UploadingServer,
        ConnectStatus::Installing,
        ConnectStatus::StartingProxy,
        ConnectStatus::Handshaking,
    ]
    .iter()
    .position(|x| *x == s)
    .unwrap()
}

/// T3.3: statuses only move forward through Zed's order. A status may repeat
/// back to back (a retried download), but never comes back after a later one.
pub fn assert_zed_order(stages: &[ConnectStatus]) {
    assert!(!stages.is_empty(), "no statuses were reported");
    assert_eq!(stages[0], ConnectStatus::Connecting, "{stages:?}");
    for w in stages.windows(2) {
        assert!(rank(w[0]) <= rank(w[1]), "status {:?} came after {:?}: {stages:?}", w[1], w[0]);
    }
}

/// T3.3: a failure names the status that was showing when it happened.
pub fn assert_failed_during_last_stage(run: &InstallRun, err: &RemoteError) {
    let stages = run.stages();
    assert_zed_order(&stages);
    assert_eq!(err.status, stages.last().copied(), "the error's status is not the last one reported: {stages:?}");
}
