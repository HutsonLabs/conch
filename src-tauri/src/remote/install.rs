// Install `conch-server` on an SSH host (docs/plans/remote-server.md, T3.1,
// T3.3, T3.4), the way Zed's `ensure_server_binary` does, plus the
// self-healing of "Failure handling and forgiveness" §2.
//
// The pipeline: probe the host (`uname -sm`, the install dir's listing,
// `command -v curl wget`), let `hut_proto::install::plan_install` choose, then
// perform each `hut_proto::recovery::InstallAction` the fallback chain asks
// for and report its outcome back, until it says `Done` or `GiveUp`:
//
// - the host downloads the release asset itself with `curl`, then `wget`,
//   with the chain's backoff between tries;
// - otherwise the client downloads it into `~/.conch/server-cache/`
//   (verified against the manifest, and reused for the next host) and
//   uploads it over SFTP, falling back to SCP; `remote.upload_binary_over_ssh`
//   forces this path;
// - the `.gz` lands under a temp name and is extracted with Zed's
//   `gunzip -f && chmod && mv`, so an interrupted transfer never leaves a
//   binary at the final path;
// - the installed binary's SHA-256 must be the manifest's, and `version` must
//   print the manifest's version; a bad binary is deleted and reinstalled
//   once;
// - a `noexec` install dir moves to `$XDG_DATA_HOME/term-hut/server`, then to
//   the `remote.server_dir` setting, which must be absolute (or under `~/`)
//   and private to the user, since nobody else may swap the binary between
//   its verification and its launch; a full disk prunes old `conch-server-*`
//   (and legacy `hut-server-*`) versions and stale transfer temps, and
//   retries once;
// - every install that ends `Done` prunes too, so only the latest version
//   stays (holders on an old one keep running from the deleted file), and
//   empties and removes the `~/.hut_server` of releases through 26.11.10;
// - releases through 26.12.15 named the binary `hut-server-{channel}-
//   {version}` (`planner::LEGACY_SERVER_PREFIX`): the probe finds this
//   version under either name and reuses what it finds (its daemon may hold
//   live shells), a fresh install writes `conch-server-…`, and the prune
//   covers both names;
// - they also installed into `~/.hutsonlabs/term.hut/server`
//   (`planner::LEGACY_ROOT_SERVER_DIR`), now `~/.hutsonlabs/conch/server`:
//   this version found only in the old dir is run from there, a fresh
//   install goes to the new one, and every `Done` prunes the old dir's older
//   versions too and removes it (and `~/.hutsonlabs/term.hut`) once empty;
// - a host outside the supported targets is refused at `Probe`, before a
//   single byte moves.
//
// `HUT_BUILD_REMOTE_SERVER` (`hut_proto::dev_build`) is consulted before the
// planner: a dev build is compiled from this checkout, uploaded like a local
// download, and verified against its own hash. That hash is remembered in the
// server cache, so an off value (`0`, `false`, ...), which Zed defines as
// "reuse whatever the host already has", accepts the last dev build instead
// of treating it as a corrupt release and replacing it.
//
// When every route to the release fails, the error's detail is the shell
// command that installs it by hand, for the "Copy install command" remedy.
//
// Every failure comes back as one `RemoteError` whose `tried` lists each
// recovery that ran, and every connection-UI status (`ConnectStatus`) is
// reported, in Zed's order, as it starts.
//
// `tried` entries are built from exit codes and HTTP statuses, never from a
// host tool's raw stderr: they name no temp file, pid or byte count, so the same
// host in the same state always gives the same `RemoteError`. `th remote
// doctor` relies on that to report exactly what a connect reports.
//
// Every host-side step runs as one `sh -c` script, so a user whose login
// shell is fish or zsh gets the same POSIX behavior. The binary is never run
// before its hash has matched: the version check is in the same script,
// behind the hash comparison.

use hut_core::sync::LockExt;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use hut_proto::dev_build::{self, DevBuild};
use hut_proto::install::{self as planner, Downloader, InstallPlan, Probe, Target};
use hut_proto::manifest::{self, Manifest, Source};
use hut_proto::recovery::{InstallAction, InstallRecovery, RecoveryEnv, ServerDir, StepOutcome, UploadVia};
use hut_proto::{server_env, ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ssh::{quote_arg as q, Diagnosis, DialFailure, SshConn, SshManager};

/// Overrides the release download base
/// (`https://hutsonlabs.com/conch/releases/download`)
/// for the tests' release-asset fixture. The host downloads
/// `{base}/v{version}/{asset}`.
pub const RELEASE_BASE_ENV: &str = "CONCH_SERVER_RELEASE_BASE";

/// The same base as seen from this machine, for the local-download fallback,
/// when it differs from what the host sees (the fixture's asset server has a
/// different address inside the docker network). Defaults to
/// `RELEASE_BASE_ENV`'s value. Tests only.
pub const RELEASE_BASE_LOCAL_ENV: &str = "CONCH_SERVER_RELEASE_BASE_LOCAL";

/// A manifest file to use instead of the embedded one. Tests only.
pub const MANIFEST_ENV: &str = "CONCH_SERVER_MANIFEST";

// Each of these is read through `hut_proto::server_env`, so the
// `HUT_SERVER_*` name of releases through 26.12.15 still works.

/// Zed's download timeouts: `--connect-timeout` for both tools. A transfer
/// that stalls for `STALL_SECS` is abandoned rather than waited on forever.
pub(crate) const CONNECT_TIMEOUT_SECS: u32 = 10;
pub(crate) const STALL_SECS: u32 = 30;

/// The host-side download's own exec deadline. Every other install step is
/// a quick script under the exec default (`ssh::EXEC_DEADLINE`, which also
/// bounds the verify's `"$b" version`), but a download that keeps moving
/// may legitimately take minutes on a slow host link: the tools' stall
/// limits above end a dead one, and this only catches a tool that hangs
/// without ever stalling out.
const DOWNLOAD_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// Below this much free space, a failed write is a full disk.
pub(crate) const LOW_SPACE: u64 = 1024 * 1024;

/// A transfer temp older than this is a leftover (the client quit or crashed
/// mid-transfer), which a full disk may reclaim. A younger one may be another
/// client's transfer still in flight.
pub(crate) const STALE_TEMP_MINUTES: u32 = 10;

/// `private DIR`: succeeds when DIR (after symlinks) is owned by the user
/// and not writable by group or others. `find` rather than `stat`, whose
/// flags differ between GNU, BSD and busybox.
const PRIVATE_DIR_FN: &str =
    r#"private() { [ -n "$(find "$1/." -prune -user "$(id -u)" ! -perm -020 ! -perm -002 2>/dev/null)" ]; }"#;

/// The user's remote settings that steer the install. Deserializes from
/// the window's `remote_settings` args (`uploadBinaryOverSsh`, `serverDir`;
/// a missing one is its default).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstallOptions {
    /// `remote.upload_binary_over_ssh`: skip the host-side download.
    pub upload_binary_over_ssh: bool,
    /// `remote.server_dir`: where to install when the default dir and
    /// `$XDG_DATA_HOME` can't execute binaries.
    pub server_dir: Option<String>,
    /// `remote.direct`: after the install, run `conch-server service install`
    /// through sudo (`remote/sudo.rs`). Off (the default) leaves the install
    /// exactly as it was. The install itself never reads it.
    pub remote_direct: bool,
}

/// What every SSH workspace's install runs with: the window's `remote.*`
/// settings (they live in the frontend, which sends them with
/// `remote_settings`), plus what a remedy asked of one workspace. "Upload
/// instead" forces the upload route for it from then on; "Upload instead"
/// and "Reinstall" discard the binary its transport verified, so the next
/// connect installs again. Read at each install, so a change applies to the
/// next one without restarting anything.
#[derive(Default)]
pub struct InstallSettings {
    state: Mutex<SettingsState>,
}

#[derive(Default)]
struct SettingsState {
    opts: InstallOptions,
    /// Workspaces "Upload instead" was pressed for.
    upload: HashSet<SshConn>,
    /// Workspaces whose verified binary is to be discarded.
    reinstall: HashSet<SshConn>,
}

impl InstallSettings {

    /// Change some of the window's settings, keeping the rest.
    pub fn update(&self, f: impl FnOnce(&mut InstallOptions)) {
        f(&mut self.state.lock_unpoisoned().opts);
    }

    /// The options `conn`'s next install runs with.
    pub fn options(&self, conn: &SshConn) -> InstallOptions {
        let state = self.state.lock_unpoisoned();
        let mut opts = state.opts.clone();
        opts.upload_binary_over_ssh |= state.upload.contains(conn);
        opts
    }

    /// "Upload instead": install `conn`'s server by upload from now on, and
    /// install again.
    pub fn force_upload(&self, conn: &SshConn) {
        let mut state = self.state.lock_unpoisoned();
        state.upload.insert(conn.clone());
        state.reinstall.insert(conn.clone());
    }

    /// "Reinstall": discard `conn`'s verified binary, so its next connect
    /// installs (and verifies) again.
    pub fn reinstall(&self, conn: &SshConn) {
        self.state.lock_unpoisoned().reinstall.insert(conn.clone());
    }

    /// Whether a reinstall of `conn` was asked for since the last call.
    pub fn take_reinstall(&self, conn: &SshConn) -> bool {
        self.state.lock_unpoisoned().reinstall.remove(conn)
    }
}

/// A verified, runnable `conch-server` on the host (or a legacy
/// `hut-server-…` binary of the exact version, which is the same server).
#[derive(Debug, Clone, Serialize)]
pub struct Installed {
    /// Absolute path of the binary on the host, under whichever name it
    /// was found or installed: the proxy execs exactly this path.
    pub binary: String,
    /// Recoveries that ran on the way, oldest first (empty on a clean
    /// install).
    pub tried: Vec<String>,
}

/// Make sure the exact `conch-server` this client needs is installed on
/// `conn`'s host, recovering from everything the fallback chain covers.
/// `status` is called as each connection-UI stage starts.
pub fn install(
    ssh: &SshManager,
    conn: &SshConn,
    opts: &InstallOptions,
    status: &mut dyn FnMut(ConnectStatus),
) -> Result<Installed, RemoteError> {
    let mut statuses = Statuses::new(status);
    let manifest = load_manifest()?;
    connect(ssh, conn, &mut statuses)?;
    statuses.enter(ConnectStatus::Probing);
    let facts = probe(ssh, conn, &manifest, opts).map_err(|e| statuses.error(e))?;
    let mut installer = Installer::new(ssh, conn, statuses, manifest, facts, opts);
    installer.run()
}

// ---- connection statuses ----------------------------------------------------

/// Zed's order of connection statuses, `ConnectStatus`'s declaration order.
const STATUS_ORDER: [ConnectStatus; 8] = [
    ConnectStatus::Connecting,
    ConnectStatus::Authenticating,
    ConnectStatus::Probing,
    ConnectStatus::DownloadingServer,
    ConnectStatus::UploadingServer,
    ConnectStatus::Installing,
    ConnectStatus::StartingProxy,
    ConnectStatus::Handshaking,
];

fn rank(s: ConnectStatus) -> usize {
    STATUS_ORDER.iter().position(|x| *x == s).expect("every status is ranked")
}

/// The statuses reported so far. They only move forward, as Zed's dialog
/// does: a recovery that downloads again after extracting (a reinstall, a
/// move to another dir) stays on the later status instead of flickering
/// back, and each status is reported once.
pub(crate) struct Statuses<'a> {
    report: &'a mut dyn FnMut(ConnectStatus),
    current: Option<ConnectStatus>,
}

impl<'a> Statuses<'a> {
    /// Report through `report`, nothing reported yet.
    pub(crate) fn new(report: &'a mut dyn FnMut(ConnectStatus)) -> Self {
        Self { report, current: None }
    }

    pub(crate) fn enter(&mut self, s: ConnectStatus) {
        if self.current.is_none_or(|c| rank(s) > rank(c)) {
            self.current = Some(s);
            (self.report)(s);
        }
    }

    /// `err`, stamped with the status that was showing when it happened.
    pub(crate) fn error(&self, err: RemoteError) -> RemoteError {
        match self.current {
            Some(s) => err.with_status(s),
            None => err,
        }
    }
}

// ---- connect and probe --------------------------------------------------------

/// The manifest this client installs from: `MANIFEST_ENV`'s file, or the one
/// compiled in.
pub(crate) fn load_manifest() -> Result<Manifest, RemoteError> {
    let Some(path) = server_env::var_os(MANIFEST_ENV) else {
        return Ok(manifest::embedded().clone());
    };
    let unusable = |why: String| {
        RemoteError::new(Stage::Verify, Kind::Bug, Remedy::CopyDiagnostics)
            .with_detail(format!("{MANIFEST_ENV} ({}): {why}", Path::new(&path).display()))
    };
    let json = std::fs::read_to_string(&path).map_err(|e| unusable(e.to_string()))?;
    manifest::parse(&json).map_err(unusable)
}

/// Connect and authenticate, reporting `Connecting` then `Authenticating`.
fn connect(ssh: &SshManager, conn: &SshConn, statuses: &mut Statuses) -> Result<(), RemoteError> {
    statuses.enter(ConnectStatus::Connecting);
    let dialed = ssh.connect_reporting(conn, || statuses.enter(ConnectStatus::Authenticating));
    dialed.map_err(|failure| statuses.error(dial_error(failure)))
}

/// The `RemoteError` for a failed dial. Host keys and credentials are the
/// user's to fix (the connect dialog trusts keys and installs our key); a
/// connection that couldn't be made may work next time.
fn dial_error(failure: DialFailure) -> RemoteError {
    let (stage, kind, remedy) = match failure.diagnosis {
        Diagnosis::Tcp { .. } => (Stage::Connect, Kind::Transient, Remedy::Retry),
        Diagnosis::HostKeyUnknown { .. } | Diagnosis::HostKeyChanged { .. } => {
            (Stage::HostKey, Kind::Fixable, Remedy::CopyDiagnostics)
        }
        Diagnosis::NoIdentities | Diagnosis::KeyEncrypted { .. } | Diagnosis::AuthRejected { .. } => {
            (Stage::Auth, Kind::Fixable, Remedy::CopyDiagnostics)
        }
        Diagnosis::Ok { .. } => unreachable!("a failed dial always has a failure diagnosis"),
    };
    RemoteError::new(stage, kind, remedy).with_detail(failure.message)
}

/// Where this version goes, from what the probe found: `(dir, binary name,
/// already there)`. The default dir when it holds it, under the name it is
/// installed under there (a legacy `hut-server-…` one is reused as is, since
/// its daemon may hold live shells); else an alternate dir that holds it
/// (the 26.12.15 default dir, the XDG dir, the setting's); else the default
/// dir under the current name, for a fresh install. The proxy later execs
/// `dir/name` exactly, whichever name that is.
fn install_target(facts: &Facts, manifest: &Manifest) -> (String, String, bool) {
    let default = format!("{}/{}", facts.home, planner::SERVER_DIR);
    let in_default = planner::installed_binary(&facts.probe.installed, manifest.channel, &manifest.version);
    let (dir, found) = match (in_default, &facts.existing_alternate) {
        (Some(name), _) => (default, Some(name)),
        (None, Some((dir, name))) => (dir.clone(), Some(name.clone())),
        (None, None) => (default, None),
    };
    let exists = found.is_some();
    let name = found.unwrap_or_else(|| planner::binary_name(manifest.channel, &manifest.version));
    (dir, name, exists)
}

/// What the probe learned about the host.
struct Facts {
    home: String,
    /// `$XDG_DATA_HOME/term-hut/server`, resolved on the host.
    xdg_dir: String,
    /// The planner's view: target, the default dir's listing, tools.
    probe: Probe,
    /// Absolute paths of the download tools, as `command -v` found them.
    tools: Vec<(Downloader, String)>,
    /// An alternate install dir (the 26.12.15 default dir, the XDG dir, then
    /// the setting) that already holds this version: an older release
    /// installed it, or a `noexec` home installed there last time. With the
    /// name it holds it under (the current one, else the legacy one).
    /// `install_target` uses it when the default dir doesn't hold it.
    existing_alternate: Option<(String, String)>,
}

/// Run the probe script: `$HOME`, the XDG data dir, `uname -sm`, the
/// download tools, the default install dir's listing, and which alternate
/// dirs already hold this version.
fn probe(ssh: &SshManager, conn: &SshConn, manifest: &Manifest, opts: &InstallOptions) -> Result<Facts, RemoteError> {
    // This version under either name, the current one first.
    let names = [
        planner::binary_name(manifest.channel, &manifest.version),
        planner::legacy_binary_name(manifest.channel, &manifest.version),
    ]
    .map(|n| q(&n))
    .join(" ");
    // The setting's dir only counts when it is one the install would accept.
    let setting = opts.server_dir.as_deref().and_then(host_path_expr).map(|d| format!("\nd={d}; private \"$d\" && found \"$d\""));
    let script = format!(
        r#"{PRIVATE_DIR_FN}
found() {{ for n in {names}; do [ -f "$1/$n" ] && {{ echo "alt=$1"; echo "altname=$n"; return 0; }}; done; return 1; }}
echo "home=$HOME"
echo "xdg=${{XDG_DATA_HOME:-$HOME/.local/share}}/term-hut/server"
echo "uname=$(uname -sm 2>/dev/null)"
for t in curl wget; do p=$(command -v "$t" 2>/dev/null) && echo "tool=$p"; done
ls -1 "$HOME/{SERVER_DIR}" 2>/dev/null | sed 's/^/ls=/'
found "$HOME/{LEGACY_ROOT_SERVER_DIR}"
d="${{XDG_DATA_HOME:-$HOME/.local/share}}/term-hut/server"; found "$d"{setting}
exit 0"#,
        setting = setting.unwrap_or_default(),
        SERVER_DIR = planner::SERVER_DIR,
        LEGACY_ROOT_SERVER_DIR = planner::LEGACY_ROOT_SERVER_DIR,
    );
    let (out, err, code) = ssh.exec(conn, &sh(&script)).map_err(probe_failed)?;
    if code != 0 {
        return Err(probe_failed(format!("the probe exited {code}: {}", err.trim())));
    }

    let field = |key: &'static str| fields(&out, key);
    let home = field("home").next().unwrap_or_default().to_string();
    if !home.starts_with('/') {
        return Err(probe_failed(format!("the host reported no usable $HOME ({home:?})")));
    }
    let xdg_dir = field("xdg").next().unwrap_or_default().to_string();
    let uname = field("uname").next().unwrap_or_default();
    // Only absolute paths: a shell that runs busybox applets by name
    // reports a bare `wget` for an applet whose link was removed.
    let tool_paths: Vec<&str> = field("tool").filter(|p| p.starts_with('/')).collect();
    let listing: Vec<&str> = field("ls").collect();
    let probe = Probe::parse(uname, &listing.join("\n"), &tool_paths.join("\n"));
    let tools = probe
        .downloaders
        .iter()
        .filter_map(|d| {
            let name = tool_name(*d);
            let path = tool_paths.iter().find(|p| p.rsplit('/').next() == Some(name))?;
            Some((*d, path.to_string()))
        })
        .collect();
    let existing_alternate = field("alt").next().zip(field("altname").next()).map(|(d, n)| (d.to_string(), n.to_string()));
    Ok(Facts { home, xdg_dir, probe, tools, existing_alternate })
}

/// The values of every `key=value` line in a script's output.
fn fields<'a>(out: &'a str, key: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    out.lines().filter_map(move |l| l.strip_prefix(key)?.strip_prefix('='))
}

fn probe_failed(why: String) -> RemoteError {
    RemoteError::new(Stage::Probe, Kind::Transient, Remedy::Retry).with_detail(why)
}

/// A shell word for a user-typed host path: `~` and `~/…` are the host's
/// `$HOME`, an absolute path is literal, and anything else (a relative path,
/// which would depend on the exec channel's working directory) is `None`.
fn host_path_expr(path: &str) -> Option<String> {
    match path.strip_prefix('~') {
        Some("") => Some(r#""$HOME""#.to_string()),
        Some(rest) if rest.starts_with('/') => Some(format!(r#""$HOME"{}"#, q(rest))),
        _ if path.starts_with('/') => Some(q(path)),
        _ => None,
    }
}

/// `path` with a leading `~` resolved against the host's `home`; `None`
/// unless that makes it absolute.
fn host_path(path: &str, home: &str) -> Option<String> {
    match path.strip_prefix('~') {
        Some("") => Some(home.to_string()),
        Some(rest) if rest.starts_with('/') => Some(format!("{home}{rest}")),
        _ if path.starts_with('/') => Some(path.to_string()),
        _ => None,
    }
}

/// `sh -c <script>`: every host step runs under POSIX sh, whatever the
/// user's login shell is.
pub(crate) fn sh(script: &str) -> String {
    format!("sh -c {}", q(script))
}

fn tool_name(tool: Downloader) -> &'static str {
    match tool {
        Downloader::Curl => "curl",
        Downloader::Wget => "wget",
    }
}

// ---- the install --------------------------------------------------------------

/// A binary on this machine, ready to upload.
struct Artifact {
    path: PathBuf,
    /// A `.gz` to extract on the host, or the raw binary (a `nocompress` dev
    /// build).
    compressed: bool,
}

/// Performs the fallback chain's actions against one host.
struct Installer<'a> {
    ssh: &'a SshManager,
    conn: &'a SshConn,
    statuses: Statuses<'a>,
    manifest: Manifest,
    facts: Facts,
    opts: InstallOptions,
    /// `conch-server-{channel}-{version}`, or the legacy
    /// `hut-server-{channel}-{version}` this version was found under.
    binary_name: String,
    /// The directory being installed into.
    dir: String,
    /// The `HUT_BUILD_REMOTE_SERVER` build to upload instead of a release.
    dev: Option<DevBuild>,
    /// What the installed binary's hash is checked against.
    source: Source,
    /// The last dev build's hash, when an off value of
    /// `HUT_BUILD_REMOTE_SERVER` asks to reuse what the host already has:
    /// verification accepts it as well as the release's.
    reuse_dev: Option<String>,
    /// The local copy the next upload sends.
    artifact: Option<Artifact>,
}

impl<'a> Installer<'a> {
    fn new(
        ssh: &'a SshManager,
        conn: &'a SshConn,
        statuses: Statuses<'a>,
        manifest: Manifest,
        facts: Facts,
        opts: &InstallOptions,
    ) -> Self {
        let (dir, binary_name, exists) = install_target(&facts, &manifest);
        let value = std::env::var(dev_build::ENV_VAR).ok();
        let target = facts.probe.target.as_ref().ok().copied();
        let dev = target.and_then(|t| dev_build::plan(value.as_deref(), t, Target::host(), exists));
        let reuse_dev = target
            .filter(|_| exists && dev_build::reuses_existing(value.as_deref()))
            .and_then(|t| std::fs::read_to_string(dev_hash_file(t)?).ok())
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty());
        Installer {
            ssh,
            conn,
            statuses,
            manifest,
            facts,
            opts: opts.clone(),
            binary_name,
            dir,
            dev,
            source: Source::Release,
            reuse_dev,
            artifact: None,
        }
    }

    /// Plan, then drive the fallback chain to `Done` or `GiveUp`.
    fn run(&mut self) -> Result<Installed, RemoteError> {
        let mut recovery = InstallRecovery::new(self.plan(), self.recovery_env());
        let mut action = recovery.start();
        loop {
            action = match action {
                InstallAction::Done => {
                    // Only the latest version stays. Best effort: a tidy
                    // that fails never fails the connect.
                    if let StepOutcome::Failed(e) = self.prune() {
                        tracing::warn!("remote install: {e}");
                    }
                    self.remove_legacy_dir();
                    self.tidy_legacy_root();
                    return Ok(Installed { binary: self.binary(), tried: recovery.tried().to_vec() });
                }
                InstallAction::GiveUp(mut err) => {
                    // A binary that failed verification twice stays unrunnable:
                    // nothing may find it at the final path later.
                    if err.stage == Stage::Verify {
                        let _ = self.exec(&format!("rm -f {}", q(&self.binary())));
                    }
                    if err.remedy == Remedy::CopyInstallCommand {
                        err.detail = self.install_command();
                    }
                    return Err(self.statuses.error(err));
                }
                step => {
                    let outcome = self.perform(step);
                    recovery.on(outcome)
                }
            };
        }
    }

    /// The command that installs this release by hand on the host, the way
    /// the host download would have: fetch the asset to a temp name, then
    /// Zed's extract into the current dir.
    fn install_command(&self) -> String {
        let tmp = format!("{}-download", self.fresh_binary());
        format!(
            "mkdir -p {dir} && curl -fL {url} -o {gz} && gunzip -f {gz} && chmod 755 {tmp} && mv -f {tmp} {dst}",
            dir = q(&self.dir),
            url = q(&self.remote_url()),
            gz = q(&format!("{tmp}.gz")),
            tmp = q(&tmp),
            dst = q(&self.fresh_binary()),
        )
    }

    /// The planner's decision. A dev build replaces the release entirely:
    /// it is "downloaded" by building it here, then uploaded.
    fn plan(&self) -> InstallPlan {
        if self.dev.is_some() {
            return InstallPlan::LocalDownloadThenUpload { url: self.local_url() };
        }
        planner::plan_install(
            &self.probe_for_planner(),
            self.manifest.channel,
            &self.manifest.version,
            self.opts.upload_binary_over_ssh,
        )
    }

    /// The probe as the planner should see it: the listing of the dir being
    /// installed into, which is an alternate dir when that is where this
    /// version already lives.
    fn probe_for_planner(&self) -> Probe {
        let mut probe = self.facts.probe.clone();
        if self.facts.existing_alternate.is_some() {
            probe.installed = vec![self.binary_name.clone()];
        }
        probe
    }

    fn recovery_env(&self) -> RecoveryEnv {
        let dev = self.dev.is_some();
        RecoveryEnv {
            downloaders: if dev { Vec::new() } else { self.facts.probe.downloaders.clone() },
            upload_forced: self.opts.upload_binary_over_ssh || dev,
            cache_has_version: !dev && self.valid_cache().is_some(),
            server_dir_setting: self.opts.server_dir.clone(),
        }
    }

    fn perform(&mut self, action: InstallAction) -> StepOutcome {
        match action {
            InstallAction::Verify => self.verify(),
            InstallAction::RemoteDownload { tool, delay } => {
                std::thread::sleep(delay);
                self.remote_download(tool)
            }
            // Fetching the copy to upload is the download stage too, whether
            // it is downloaded here, read from the cache, or built.
            InstallAction::LocalDownload => {
                self.statuses.enter(ConnectStatus::DownloadingServer);
                match self.dev.clone() {
                    Some(dev) => self.build_dev(&dev),
                    None => self.local_download(),
                }
            }
            InstallAction::UseLocalCache => {
                self.statuses.enter(ConnectStatus::DownloadingServer);
                self.use_local_cache()
            }
            InstallAction::Upload { via } => self.upload(via),
            InstallAction::DeleteInstalled => match self.exec(&format!("rm -f {}", q(&self.binary()))) {
                Ok(_) => StepOutcome::Ok,
                Err(e) => StepOutcome::Failed(format!("delete {}: {e}", self.binary())),
            },
            InstallAction::UseServerDir(ServerDir::XdgData) => {
                self.dir = self.facts.xdg_dir.clone();
                match self.exec(&format!("mkdir -p {}", q(&self.dir))) {
                    Ok(_) => StepOutcome::Ok,
                    Err(e) => StepOutcome::Failed(format!("{}: can't create it ({e})", self.dir)),
                }
            }
            InstallAction::UseServerDir(ServerDir::Setting(dir)) => self.use_setting_dir(&dir),
            InstallAction::PruneOldVersions => self.prune(),
            InstallAction::Done | InstallAction::GiveUp(_) => unreachable!("run() finishes on these"),
        }
    }

    /// The binary's final path in the current dir.
    fn binary(&self) -> String {
        format!("{}/{}", self.dir, self.binary_name)
    }

    /// Where a transfer installs it: the current name in the current dir.
    fn fresh_binary(&self) -> String {
        format!("{}/{}", self.dir, planner::binary_name(self.manifest.channel, &self.manifest.version))
    }

    /// Zed's temp name for a transfer, next to the final path so the `mv`
    /// is atomic, plus a per-transfer counter: the daemon is one long-lived
    /// process, and two connects to the same host (or doctor during a
    /// connect) must not write, extract or delete each other's temp.
    fn temp(&self, compressed: bool) -> String {
        static TRANSFERS: AtomicU64 = AtomicU64::new(0);
        let n = TRANSFERS.fetch_add(1, Ordering::Relaxed);
        let ext = if compressed { ".gz" } else { "" };
        format!("{}-download-{}-{n}{ext}", self.fresh_binary(), std::process::id())
    }

    fn target(&self) -> Target {
        *self.facts.probe.target.as_ref().expect("only a supported host gets past the plan")
    }

    /// The release asset's URL as the host sees it.
    fn remote_url(&self) -> String {
        remote_url(&self.manifest, self.target())
    }

    /// The release asset's URL as this machine sees it.
    fn local_url(&self) -> String {
        local_url(&self.manifest, self.target())
    }

    /// Run a host script; `Ok(stdout)` when it exited 0.
    fn exec(&self, script: &str) -> Result<String, ExecFailure> {
        match self.ssh.exec(self.conn, &sh(script)) {
            Ok((out, _, 0)) => Ok(out),
            Ok((_, stderr, code)) => Err(ExecFailure::Exited { code, stderr }),
            Err(why) => Err(ExecFailure::Transport(why)),
        }
    }

    // ---- steps ----

    /// Hash the installed binary; only if it is the one expected, run its
    /// `version`. A binary that can't be executed at all is removed, since
    /// the chain moves on to another dir and nothing should run it from
    /// here.
    fn verify(&mut self) -> StepOutcome {
        let binary = self.binary();
        let expected = match &self.source {
            Source::Release => self.manifest.asset(self.target()).map(|a| a.binary_sha256.clone()).unwrap_or_default(),
            Source::DevBuild { binary_sha256 } => binary_sha256.clone(),
        };
        let accepted: Vec<String> = std::iter::once(&expected).chain(&self.reuse_dev).map(|h| q(h)).collect();
        // `C` messages: exec denied is recognized by its text below, which a
        // host whose login sets another language would translate.
        let script = format!(
            r#"export LC_ALL=C
b={b}
[ -f "$b" ] || {{ echo missing; exit 0; }}
if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum "$b"); else h=$(shasum -a 256 "$b"); fi
h=${{h%% *}}
echo "sha=$h"
ok=
for e in {accepted}; do [ "$h" = "$e" ] && ok=1; done
[ -n "$ok" ] || exit 0
out=$("$b" version 2>&1)
echo "rc=$?"
printf 'out=%s\n' "$out""#,
            b = q(&binary),
            accepted = accepted.join(" "),
        );
        let out = match self.exec(&script) {
            Ok(out) => out,
            Err(e) => return StepOutcome::Failed(format!("verify {binary}: {e}")),
        };
        if out.trim() == "missing" {
            return StepOutcome::Failed(format!("verify: {binary} is missing"));
        }
        let sha = fields(&out, "sha").next().unwrap_or_default().to_string();
        if self.reuse_dev.as_ref() == Some(&sha) {
            self.source = Source::DevBuild { binary_sha256: sha.clone() };
        }
        let hashed = self.manifest.verify(self.target(), self.source.clone(), &sha);
        if hashed != StepOutcome::Ok {
            return hashed;
        }
        let rc: i32 = fields(&out, "rc").next().and_then(|rc| rc.parse().ok()).unwrap_or(-1);
        let printed = out.split_once("out=").map(|(_, rest)| rest.trim().to_string()).unwrap_or_default();
        if rc == 0 && printed == self.manifest.version {
            return StepOutcome::Ok;
        }
        if rc == 126 && printed.contains("ermission denied") {
            let _ = self.exec(&format!("rm -f {}", q(&binary)));
            return StepOutcome::ExecDenied(format!(
                "exec denied: {binary} can't be executed (a noexec mount, or no exec permission)"
            ));
        }
        StepOutcome::VerifyMismatch {
            expected: format!("version {}", self.manifest.version),
            actual: if rc == 0 { format!("version {printed}") } else { format!("exit {rc}: {printed}") },
        }
    }

    /// The host downloads the asset with `tool` into a temp name, then
    /// extracts it.
    fn remote_download(&mut self, tool: Downloader) -> StepOutcome {
        self.statuses.enter(ConnectStatus::DownloadingServer);
        let name = tool_name(tool);
        let Some((_, path)) = self.facts.tools.iter().find(|(d, _)| *d == tool) else {
            return StepOutcome::Failed(format!("{name}: not found on the host"));
        };
        let tmp = self.temp(true);
        let fetch = match tool {
            // Zed's flags, plus a stall limit and the status for `tried`.
            Downloader::Curl => format!(
                "{path} -f -L -sS --connect-timeout {CONNECT_TIMEOUT_SECS} --speed-limit 1 \
                 --speed-time {STALL_SECS} -w 'http=%{{http_code}}\\n' -o \"$tmp\" {url}",
                path = q(path),
                url = q(&self.remote_url()),
            ),
            // `-S` prints the response headers, which carry the status.
            Downloader::Wget => format!(
                "{path} --connect-timeout={CONNECT_TIMEOUT_SECS} --read-timeout={STALL_SECS} --tries=1 \
                 -nv -S -O \"$tmp\" {url}",
                path = q(path),
                url = q(&self.remote_url()),
            ),
        };
        let script = format!(
            "tmp={tmp}\nmkdir -p {dir} || exit 90\n{fetch}\nrc=$?\n[ $rc -eq 0 ] || rm -f \"$tmp\"\nexit $rc",
            tmp = q(&tmp),
            dir = q(&self.dir),
        );
        let (out, err, rc) = match self.ssh.exec_within(self.conn, &sh(&script), DOWNLOAD_DEADLINE) {
            Ok(r) => r,
            Err(why) => return StepOutcome::Failed(format!("{name}: {why}")),
        };
        if rc == 0 {
            self.statuses.enter(ConnectStatus::Installing);
            return self.extract(&tmp, true, name);
        }
        if rc == 90 {
            return self.write_failed(format!("{name}: can't create {}", self.dir), &err, false);
        }
        let http = match tool {
            Downloader::Curl => out.lines().find_map(|l| l.strip_prefix("http=")?.trim().parse::<u16>().ok()),
            Downloader::Wget => wget_status(&err),
        };
        let message = match http {
            Some(code) if code >= 400 => format!("{name}: HTTP {code}"),
            Some(code) if code > 0 => format!("{name}: HTTP {code}, exit {rc} ({})", exit_meaning(tool, rc)),
            _ => format!("{name}: exit {rc} ({})", exit_meaning(tool, rc)),
        };
        // A transfer that got a 2xx and then failed may have run out of room.
        let wrote = http.is_some_and(|c| (200..300).contains(&c));
        self.write_failed(message, &err, wrote)
    }

    /// Zed's extract: `gunzip -f && chmod && mv` from the temp name to the
    /// final path, all or nothing. `label` names the transfer in `tried`.
    /// Whatever name this version was found under, a transfer installs it
    /// under the current one (`fresh_binary`), and from then on that is the
    /// binary.
    fn extract(&mut self, tmp: &str, compressed: bool, label: &str) -> StepOutcome {
        let unpacked = tmp.strip_suffix(".gz").filter(|_| compressed).unwrap_or(tmp);
        let unzip = if compressed { format!("gunzip -f {} && ", q(tmp)) } else { String::new() };
        let script = format!(
            "{unzip}chmod 755 {bin} && mv -f {bin} {dst} || {{ rc=$?; rm -f {tmp} {bin}; exit $rc; }}",
            bin = q(unpacked),
            dst = q(&self.fresh_binary()),
            tmp = q(tmp),
        );
        match self.ssh.exec(self.conn, &sh(&script)) {
            Ok((_, _, 0)) => {
                self.binary_name = planner::binary_name(self.manifest.channel, &self.manifest.version);
                StepOutcome::Ok
            }
            Ok((_, err, rc)) => {
                let what = if compressed { "extracting the .gz" } else { "installing the binary" };
                self.write_failed(format!("{label}: {what} failed (exit {rc})"), &err, true)
            }
            Err(why) => StepOutcome::Failed(format!("{label}: extracting: {why}")),
        }
    }

    /// Upload from the verified copy in the client's cache.
    fn use_local_cache(&mut self) -> StepOutcome {
        match self.valid_cache() {
            Some(path) => {
                self.artifact = Some(Artifact { path, compressed: true });
                StepOutcome::Ok
            }
            None => StepOutcome::Failed("local cache: no verified copy".to_string()),
        }
    }

    /// Move to the `remote.server_dir` setting's dir. It must be absolute
    /// (or under `~/`), and private: owned by the user and writable by no one
    /// else, or another user could swap the binary after it was verified. A
    /// dir the install creates is created 0700.
    fn use_setting_dir(&mut self, setting: &str) -> StepOutcome {
        let Some(dir) = host_path(setting, &self.facts.home) else {
            return StepOutcome::Failed(format!(
                "remote.server_dir {setting:?} is not an absolute path (or one under ~/)"
            ));
        };
        self.dir = dir;
        let script = format!(
            "{PRIVATE_DIR_FN}\nd={d}\nmkdir -p -m 700 \"$d\" || exit 1\nprivate \"$d\" || exit 3",
            d = q(&self.dir)
        );
        match self.ssh.exec(self.conn, &sh(&script)) {
            Ok((_, _, 0)) => StepOutcome::Ok,
            Ok((_, _, 3)) => StepOutcome::Failed(format!(
                "{}: not owned by you, or writable by other users; remote.server_dir must be private",
                self.dir
            )),
            Ok((_, _, rc)) => StepOutcome::Failed(format!("{}: can't create it (exit {rc})", self.dir)),
            Err(why) => StepOutcome::Failed(format!("{}: {why}", self.dir)),
        }
    }

    /// Download the release asset on this machine into the server cache,
    /// verified against the manifest before it is kept.
    fn local_download(&mut self) -> StepOutcome {
        match download_to_cache(&self.manifest, self.target()) {
            Ok(cached) => {
                self.artifact = Some(Artifact { path: cached, compressed: true });
                StepOutcome::Ok
            }
            Err(why) => StepOutcome::Failed(why),
        }
    }

    /// The cached `.gz` for this release and host, if its hash is the
    /// manifest's. An unsupported host has none.
    fn valid_cache(&self) -> Option<PathBuf> {
        self.facts.probe.target.as_ref().ok()?;
        cached_release(&self.manifest, self.target())
    }

    /// Build conch-server from this checkout for the host (`dev_build`); its
    /// own hash becomes the one verification expects.
    fn build_dev(&mut self, dev: &DevBuild) -> StepOutcome {
        let fail = |why: String| StepOutcome::Failed(format!("dev build: {why}"));
        let src = Path::new(env!("CARGO_MANIFEST_DIR"));
        if !src.join("crates/conch-server/Cargo.toml").is_file() {
            return fail(format!("no conch-server source checkout at {}", src.display()));
        }
        let target_dir = match std::env::var_os("CARGO_TARGET_DIR") {
            Some(dir) => src.join(dir),
            None => src.join("target"),
        }
        .join("conch-server-dev");
        // Cargo's own output goes to stderr: stdout is the caller's report.
        let status = Command::new("cargo")
            .args(dev.cargo_args(&target_dir))
            .current_dir(src)
            .stdin(Stdio::null())
            .stdout(std::io::stderr())
            .status();
        match status {
            Ok(s) if s.success() => {}
            Ok(s) => return fail(format!("cargo {} failed ({s})", dev.cargo_args(&target_dir).join(" "))),
            Err(e) => return fail(format!("running cargo: {e}")),
        }
        let bin = dev.binary_path(&target_dir);
        let Some(binary_sha256) = sha256_file(&bin) else {
            return fail(format!("no binary at {}", bin.display()));
        };
        // Remembered for an off value's later connect (see `reuse_dev`). A
        // failure to remember only costs that reuse.
        if let Some(file) = dev_hash_file(dev.target) {
            let _ = file.parent().map(std::fs::create_dir_all);
            let _ = std::fs::write(file, &binary_sha256);
        }
        self.source = Source::DevBuild { binary_sha256 };
        if !dev.compress {
            self.artifact = Some(Artifact { path: bin, compressed: false });
            return StepOutcome::Ok;
        }
        let gz = bin.with_extension("gz");
        let zipped = std::fs::File::create(&gz).map_err(|e| e.to_string()).and_then(|file| {
            let status = Command::new("gzip").args(["-n", "-c"]).arg(&bin).stdout(file).status();
            match status {
                Ok(s) if s.success() => Ok(()),
                Ok(s) => Err(format!("gzip failed ({s})")),
                Err(e) => Err(e.to_string()),
            }
        });
        if let Err(why) = zipped {
            return fail(format!("compressing {}: {why}", bin.display()));
        }
        self.artifact = Some(Artifact { path: gz, compressed: true });
        StepOutcome::Ok
    }

    /// Upload the local copy to a temp name on the host, then extract it.
    fn upload(&mut self, via: UploadVia) -> StepOutcome {
        self.statuses.enter(ConnectStatus::UploadingServer);
        let Some((path, compressed)) = self.artifact.as_ref().map(|a| (a.path.clone(), a.compressed)) else {
            return StepOutcome::Failed("upload: nothing to upload".to_string());
        };
        if let Err(e) = self.exec(&format!("mkdir -p {}", q(&self.dir))) {
            return self.write_failed(format!("upload: can't create {} ({e})", self.dir), e.stderr(), false);
        }
        let tmp = self.temp(compressed);
        let sent = match via {
            UploadVia::Sftp => self.ssh.upload_sftp(self.conn, &path, &tmp),
            UploadVia::Scp => self.ssh.upload_scp(self.conn, &path, &tmp),
        };
        if let Err(why) = sent {
            let _ = self.exec(&format!("rm -f {}", q(&tmp)));
            return self.write_failed(format!("upload: {why}"), &why, true);
        }
        self.statuses.enter(ConnectStatus::Installing);
        self.extract(&tmp, compressed, "upload")
    }

    /// Empty and remove the dir releases through 26.11.10 installed into
    /// (`LEGACY_SERVER_DIR`): its binaries are all older than this one.
    /// Best effort; anything else left in it keeps it.
    fn remove_legacy_dir(&self) {
        let script = format!(
            "d=\"$HOME/{legacy}\"\n[ -d \"$d\" ] || exit 0\nrm -f \"$d\"/hut-server-*\nrmdir \"$d\" 2>/dev/null\nexit 0",
            legacy = planner::LEGACY_SERVER_DIR
        );
        if let Err(e) = self.exec(&script) {
            tracing::warn!("remote install: removing ~/{}: {e}", planner::LEGACY_SERVER_DIR);
        }
    }

    /// Prune the 26.12.15 default dir (`LEGACY_ROOT_SERVER_DIR`) as
    /// [`prune`] does the current one, unless this version runs from it,
    /// then remove it and `~/.hutsonlabs/term.hut` if that left them empty.
    /// This version and newer ones stay: an older app sharing the host (or
    /// a daemon of one) still uses the old dir. Best effort.
    fn tidy_legacy_root(&self) {
        if self.dir == format!("{}/{}", self.facts.home, planner::LEGACY_ROOT_SERVER_DIR) {
            return;
        }
        let listing = match self.exec(&format!("ls -1 \"$HOME/{}\" 2>/dev/null\nexit 0", planner::LEGACY_ROOT_SERVER_DIR)) {
            Ok(out) => out,
            Err(e) => return tracing::warn!("remote install: listing ~/{}: {e}", planner::LEGACY_ROOT_SERVER_DIR),
        };
        let script = legacy_root_tidy_script(&listing, self.manifest.channel, &self.manifest.version);
        if let Err(e) = self.exec(&script) {
            tracing::warn!("remote install: tidying ~/{}: {e}", planner::LEGACY_ROOT_SERVER_DIR);
        }
    }

    /// Delete every older version of this channel under either name
    /// (`prune_candidates`: `conch-server-…` and the legacy `hut-server-…`),
    /// and stale transfer temps of any version, from the current dir. This
    /// version stays under both names: a daemon of an older app may run from
    /// the legacy copy. Holders still running from an old binary keep
    /// running.
    fn prune(&mut self) -> StepOutcome {
        let script = format!(
            "find {d} -maxdepth 1 -type f \\( -name 'conch-server-*-download-*' -o -name 'hut-server-*-download-*' \\) \
             -mmin +{STALE_TEMP_MINUTES} -exec rm -f {{}} \\; 2>/dev/null\nls -1 {d}",
            d = q(&self.dir)
        );
        let listing = match self.exec(&script) {
            Ok(out) => out,
            Err(e) => return StepOutcome::Failed(format!("prune {}: {e}", self.dir)),
        };
        let installed: Vec<String> = listing.lines().map(str::to_string).collect();
        let old = planner::prune_candidates(&installed, self.manifest.channel, &self.manifest.version);
        if old.is_empty() {
            return StepOutcome::Ok;
        }
        let paths: Vec<String> = old.iter().map(|name| q(&format!("{}/{name}", self.dir))).collect();
        match self.exec(&format!("rm -f {}", paths.join(" "))) {
            Ok(_) => StepOutcome::Ok,
            Err(e) => StepOutcome::Failed(format!("prune {}: {e}", self.dir)),
        }
    }

    // ---- full disks ----

    /// A failed step that wrote to the install dir: a full disk if the tool
    /// said so, or if `wrote` (the transfer was under way) and the dir's
    /// filesystem is nearly out of space. Anything else is `message`.
    fn write_failed(&self, message: String, stderr: &str, wrote: bool) -> StepOutcome {
        let said_so = says_disk_full(stderr);
        if said_so || wrote {
            let free = self.free_bytes();
            if said_so || free.is_some_and(|f| f < LOW_SPACE) {
                return StepOutcome::DiskFull { path: self.dir.clone(), free_bytes: free.unwrap_or(0) };
            }
        }
        StepOutcome::Failed(message)
    }

    /// Free bytes on the filesystem holding the install dir (or its nearest
    /// existing ancestor).
    fn free_bytes(&self) -> Option<u64> {
        let script = format!(
            "d={}\nwhile [ ! -d \"$d\" ]; do d=$(dirname \"$d\"); done\ndf -Pk \"$d\" | awk 'NR==2 {{print $4}}'",
            q(&self.dir)
        );
        let kib: u64 = self.exec(&script).ok()?.trim().parse().ok()?;
        Some(kib * 1024)
    }
}

/// Whether a tool's (or an OS error's) words say the disk or the quota is
/// full.
/// The script that tidies the 26.12.15 default dir, given its listing:
/// remove its versions older than `version` (under either name), then the
/// dir and `~/.hutsonlabs/term.hut` if nothing else is left in them.
fn legacy_root_tidy_script(listing: &str, channel: planner::Channel, version: &str) -> String {
    let installed: Vec<String> = listing.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    let old = planner::prune_candidates(&installed, channel, version);
    let rm = if old.is_empty() {
        String::new()
    } else {
        format!("rm -f -- {}\n", old.iter().map(|n| q(n)).collect::<Vec<_>>().join(" "))
    };
    format!(
        "cd \"$HOME/{dir}\" 2>/dev/null || exit 0\n{rm}cd \"$HOME\" && rmdir \"{dir}\" \"{root}\" 2>/dev/null\nexit 0",
        dir = planner::LEGACY_ROOT_SERVER_DIR,
        root = planner::LEGACY_ROOT_DIR,
    )
}

pub(crate) fn says_disk_full(text: &str) -> bool {
    ["No space left", "Disk quota exceeded", "quota exceeded"].iter().any(|m| text.contains(m))
}

/// A host script that didn't exit 0. Its `Display` is what `tried` gets:
/// the exit status, never the stderr, which is kept only for recognizing a
/// full disk.
enum ExecFailure {
    Exited { code: i32, stderr: String },
    /// The SSH channel itself failed.
    Transport(String),
}

impl ExecFailure {
    fn stderr(&self) -> &str {
        match self {
            ExecFailure::Exited { stderr, .. } => stderr,
            ExecFailure::Transport(_) => "",
        }
    }
}

impl std::fmt::Display for ExecFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExecFailure::Exited { code, .. } => write!(f, "exit {code}"),
            ExecFailure::Transport(why) => f.write_str(why),
        }
    }
}

// ---- the release, as this machine gets it ----------------------------------------

/// The file name of `manifest`'s asset for `target`: the name its release
/// published it under (`hut-server-…` through 26.12.15, `conch-server-…`
/// since), which the manifest records.
pub(crate) fn asset_file(manifest: &Manifest, target: Target) -> String {
    manifest
        .asset(target)
        .map(|a| a.name.clone())
        .unwrap_or_else(|| manifest::asset_name(manifest.channel, &manifest.version, target))
}

/// `manifest`'s asset for `target` at the release base: `RELEASE_BASE_ENV`'s
/// when set, GitHub's otherwise. The URL the host downloads.
pub(crate) fn remote_url(manifest: &Manifest, target: Target) -> String {
    let asset = asset_file(manifest, target);
    match server_env::var(RELEASE_BASE_ENV).filter(|b| !b.is_empty()) {
        Some(base) => format!("{}/v{}/{asset}", base.trim_end_matches('/'), manifest.version),
        None => planner::asset_url(&manifest.version, &asset),
    }
}

/// The same asset as this machine sees it (`RELEASE_BASE_LOCAL_ENV`, else
/// [`remote_url`]).
fn local_url(manifest: &Manifest, target: Target) -> String {
    match server_env::var(RELEASE_BASE_LOCAL_ENV).filter(|b| !b.is_empty()) {
        Some(base) => format!("{}/v{}/{}", base.trim_end_matches('/'), manifest.version, asset_file(manifest, target)),
        None => remote_url(manifest, target),
    }
}

/// The cached `.gz` of `manifest`'s release for `target`, if its hash is the
/// manifest's.
pub(crate) fn cached_release(manifest: &Manifest, target: Target) -> Option<PathBuf> {
    let path = cache_dir()?.join(asset_file(manifest, target));
    let expected = &manifest.asset(target)?.sha256;
    (sha256_file(&path)? == *expected).then_some(path)
}

/// Download `manifest`'s release for `target` on this machine into the
/// server cache, verified against the manifest before it is kept. `Err` is
/// what `tried` records (`local download: HTTP 403`).
pub(crate) fn download_to_cache(manifest: &Manifest, target: Target) -> Result<PathBuf, String> {
    let dir = cache_dir().ok_or("local download: $HOME is not set")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("local download: {}: {e}", dir.display()))?;
    let asset = asset_file(manifest, target);
    // One part file per transfer: two connects to hosts of the same target
    // may download at once, and neither may write into the file the other
    // is verifying or renaming.
    static TRANSFERS: AtomicU64 = AtomicU64::new(0);
    let n = TRANSFERS.fetch_add(1, Ordering::Relaxed);
    let part = dir.join(format!(".{asset}.{}-{n}.part", std::process::id()));
    fetch(&local_url(manifest, target), &part)?;
    let expected = manifest.asset(target).map(|a| a.sha256.clone()).unwrap_or_default();
    let actual = sha256_file(&part).unwrap_or_default();
    if actual != expected {
        let _ = std::fs::remove_file(&part);
        return Err(format!("local download: the .gz's sha256 is {actual}, expected {expected}"));
    }
    let cached = dir.join(&asset);
    std::fs::rename(&part, &cached).map_err(|e| format!("local download: {}: {e}", cached.display()))?;
    Ok(cached)
}

/// Download `url` to `part` with curl. `Err` is what `tried` records; a
/// failed transfer leaves no part file.
#[cfg(desktop)]
fn fetch(url: &str, part: &Path) -> Result<(), String> {
    let out = Command::new("curl")
        .args(["-f", "-L", "-sS", "--connect-timeout", &CONNECT_TIMEOUT_SECS.to_string()])
        .args(["--speed-limit", "1", "--speed-time", &STALL_SECS.to_string()])
        .args(["-w", "%{http_code}", "-o"])
        .arg(part)
        .arg(url)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("local download: running curl: {e}"))?;
    if !out.status.success() {
        let _ = std::fs::remove_file(part);
        let rc = out.status.code().unwrap_or(-1);
        let http: u16 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0);
        return Err(match http {
            code if code >= 400 => format!("local download: HTTP {code}"),
            0 => format!("local download: exit {rc} ({})", exit_meaning(Downloader::Curl, rc)),
            code => format!("local download: HTTP {code}, exit {rc} ({})", exit_meaning(Downloader::Curl, rc)),
        });
    }
    Ok(())
}

/// [`fetch`] on a phone, which has no curl: the same transfer in-process
/// over HTTPS (redirects followed, GitHub's release CDN included), with
/// curl's connect timeout and a stall limit per chunk. The caller verifies
/// the sha256 exactly as for curl's download.
#[cfg(mobile)]
fn fetch(url: &str, part: &Path) -> Result<(), String> {
    use std::io::Write;
    let stall = std::time::Duration::from_secs(STALL_SECS.into());
    let result = crate::ssh::block_on(async {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(CONNECT_TIMEOUT_SECS.into()))
            .build()
            .map_err(|e| format!("local download: {e}"))?;
        let mut resp = client.get(url).send().await.map_err(|e| format!("local download: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("local download: HTTP {}", status.as_u16()));
        }
        let mut file = std::fs::File::create(part).map_err(|e| format!("local download: {}: {e}", part.display()))?;
        loop {
            match tokio::time::timeout(stall, resp.chunk()).await {
                Ok(Ok(Some(bytes))) => file.write_all(&bytes).map_err(|e| format!("local download: {e}"))?,
                Ok(Ok(None)) => break,
                Ok(Err(e)) => return Err(format!("local download: {e}")),
                Err(_) => return Err(format!("local download: stalled for {STALL_SECS}s")),
            }
        }
        file.sync_all().map_err(|e| format!("local download: {e}"))
    });
    if result.is_err() {
        let _ = std::fs::remove_file(part);
    }
    result
}

/// The status of the last response `wget -S` printed (the final hop of a
/// redirect chain).
pub(crate) fn wget_status(stderr: &str) -> Option<u16> {
    stderr
        .lines()
        .filter_map(|l| l.trim().strip_prefix("HTTP/")?.split_whitespace().nth(1)?.parse().ok())
        .next_back()
}

/// What a download tool's exit status means, for `tried`.
pub(crate) fn exit_meaning(tool: Downloader, rc: i32) -> &'static str {
    match (tool, rc) {
        (Downloader::Curl, 6) => "couldn't resolve the host",
        (Downloader::Curl, 7) => "couldn't connect",
        (Downloader::Curl, 18) => "partial file",
        (Downloader::Curl, 22) => "HTTP error",
        (Downloader::Curl, 23) => "write error",
        (Downloader::Curl, 28) => "timed out",
        (Downloader::Curl, 35) => "TLS handshake failed",
        (Downloader::Curl, 56) => "receive error",
        (Downloader::Curl, 60) => "certificate problem",
        (Downloader::Wget, 3) => "file I/O error",
        (Downloader::Wget, 4) => "network failure",
        (Downloader::Wget, 5) => "TLS verification failed",
        (Downloader::Wget, 8) => "server error response",
        (_, 126 | 127) => "couldn't run the tool",
        _ => "failed",
    }
}

/// `~/.conch/server-cache`: verified release assets, kept for the next
/// host that needs the same one.
fn cache_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
    Some(hut_core::app_dir::under(&PathBuf::from(home)).join("server-cache"))
}

/// Where the last dev build for `target` left its binary's hash:
/// `~/.term-hut/server-cache/dev-{triple}.sha256`.
fn dev_hash_file(target: Target) -> Option<PathBuf> {
    Some(cache_dir()?.join(format!("dev-{}.sha256", target.triple())))
}

/// SHA-256 of a local file, lowercase hex.
pub(crate) fn sha256_file(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    Some(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> Manifest {
        let mut m = manifest::embedded().clone();
        m.version = "26.12.16".into();
        m
    }

    fn facts(ls: &str, alt: Option<(&str, &str)>) -> Facts {
        Facts {
            home: "/home/u".into(),
            xdg_dir: "/home/u/.local/share/term-hut/server".into(),
            probe: Probe::parse("Linux x86_64", ls, "/usr/bin/curl"),
            tools: Vec::new(),
            existing_alternate: alt.map(|(d, n)| (d.to_string(), n.to_string())),
        }
    }

    const DIR: &str = "/home/u/.hutsonlabs/conch/server";
    const OLD_DIR: &str = "/home/u/.hutsonlabs/term.hut/server";

    #[test]
    fn this_version_in_the_old_root_is_run_from_there() {
        let ch = manifest().channel.as_str().to_string();
        let legacy = format!("hut-server-{ch}-26.12.16");
        let (dir, name, exists) = install_target(&facts("", Some((OLD_DIR, &legacy))), &manifest());
        assert_eq!((dir.as_str(), name.as_str(), exists), (OLD_DIR, legacy.as_str(), true));
    }

    #[test]
    fn this_version_in_the_new_root_wins_over_an_alternate() {
        let ch = manifest().channel.as_str().to_string();
        let ls = format!("conch-server-{ch}-26.12.16\n");
        let alt = format!("hut-server-{ch}-26.12.16");
        let (dir, name, exists) = install_target(&facts(&ls, Some((OLD_DIR, &alt))), &manifest());
        assert_eq!((dir.as_str(), exists), (DIR, true));
        assert_eq!(name, format!("conch-server-{ch}-26.12.16"));
    }

    #[test]
    fn the_old_roots_older_versions_go_and_then_the_dir_if_empty() {
        let ch = manifest().channel;
        let c = ch.as_str();
        let ls = format!("hut-server-{c}-26.12.15\nconch-server-{c}-26.12.10\nhut-server-{c}-26.12.16\nhut-server-{c}-27.1.1\nnotes.txt\n");
        let script = legacy_root_tidy_script(&ls, ch, "26.12.16");
        let rm = script.lines().find(|l| l.starts_with("rm ")).expect(&script);
        assert!(rm.contains(&format!("hut-server-{c}-26.12.15")) && rm.contains(&format!("conch-server-{c}-26.12.10")), "{rm}");
        for kept in [format!("hut-server-{c}-26.12.16"), format!("hut-server-{c}-27.1.1"), "notes.txt".into()] {
            assert!(!rm.contains(&kept), "{kept} must stay: {rm}");
        }
        assert!(script.starts_with("cd \"$HOME/.hutsonlabs/term.hut/server\" 2>/dev/null || exit 0\n"), "{script}");
        assert!(script.contains("rmdir \".hutsonlabs/term.hut/server\" \".hutsonlabs/term.hut\""), "{script}");
        // Nothing to prune: only the empty dirs go.
        assert!(!legacy_root_tidy_script("", ch, "26.12.16").contains("rm "));
    }

    /// The tidy really leaves an old binary of this version, and anything not
    /// ours, and removes an emptied dir (run against a temp $HOME).
    #[test]
    fn the_old_root_tidy_script_runs() {
        let home = tempfile::tempdir().unwrap();
        let ch = manifest().channel;
        let c = ch.as_str();
        let old = home.path().join(".hutsonlabs/term.hut/server");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join(format!("hut-server-{c}-26.12.15")), "").unwrap();
        let run = |listing: &str| {
            let script = legacy_root_tidy_script(listing, ch, "26.12.16");
            let ok = std::process::Command::new("sh").args(["-c", &script]).env("HOME", home.path()).status().unwrap();
            assert!(ok.success(), "{script}");
        };
        run(&format!("hut-server-{c}-26.12.15\n"));
        assert!(!home.path().join(".hutsonlabs/term.hut").exists(), "the emptied old root stays");
        // Its web/ (an app on this host, not moved yet) keeps the root.
        std::fs::create_dir_all(old.parent().unwrap().join("web")).unwrap();
        std::fs::create_dir_all(&old).unwrap();
        run("");
        assert!(!old.exists() && old.parent().unwrap().join("web").is_dir());
    }

    #[test]
    fn a_fresh_host_installs_under_the_new_name() {
        let ch = manifest().channel.as_str().to_string();
        let (dir, name, exists) = install_target(&facts("", None), &manifest());
        assert_eq!((dir.as_str(), exists), (DIR, false));
        assert_eq!(name, format!("conch-server-{ch}-26.12.16"));
    }

    #[test]
    fn this_version_under_the_legacy_name_is_the_binary() {
        let ch = manifest().channel.as_str().to_string();
        let ls = format!("hut-server-{ch}-26.12.15\nhut-server-{ch}-26.12.16\n");
        let (dir, name, exists) = install_target(&facts(&ls, None), &manifest());
        assert_eq!((dir.as_str(), exists), (DIR, true));
        assert_eq!(name, format!("hut-server-{ch}-26.12.16"), "the legacy binary is exec'd as it is");
        // What the proxy then runs: that exact path.
        let cmd = crate::remote::transport::proxy_command(
            &format!("{dir}/{name}"),
            "ws",
            hut_client::Attempt { reconnect: false, replace: false, generation: 1, client: 0 },
        );
        assert!(cmd.contains(&format!("{DIR}/hut-server-{ch}-26.12.16")), "{cmd}");
    }

    #[test]
    fn the_new_name_wins_when_both_are_there() {
        let ch = manifest().channel.as_str().to_string();
        let ls = format!("hut-server-{ch}-26.12.16\nconch-server-{ch}-26.12.16\n");
        let (_, name, _) = install_target(&facts(&ls, None), &manifest());
        assert_eq!(name, format!("conch-server-{ch}-26.12.16"));
    }

    #[test]
    fn an_alternate_dir_keeps_the_name_it_was_found_under() {
        let ch = manifest().channel.as_str().to_string();
        let legacy = format!("hut-server-{ch}-26.12.16");
        let (dir, name, exists) = install_target(&facts("", Some(("/opt/srv", &legacy))), &manifest());
        assert_eq!((dir.as_str(), name.as_str(), exists), ("/opt/srv", legacy.as_str(), true));
    }

    #[test]
    fn an_asset_is_downloaded_under_the_name_its_release_gave_it() {
        // The committed manifest may be a release from before the rename,
        // whose assets are `hut-server-…`: the URL uses the manifest's name.
        let m = manifest::embedded();
        for t in Target::ALL {
            let name = &m.asset(t).unwrap().name;
            assert_eq!(asset_file(m, t), *name);
            assert!(planner::asset_url(&m.version, &asset_file(m, t)).ends_with(&format!("/{name}")));
        }
    }
}
