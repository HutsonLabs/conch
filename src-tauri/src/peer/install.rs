// On-peer install: the paired device runs the CLIENT's exact hut-server
// (docs/plans/remote-server.md, T7.2/E7.2 and T7.4a/E7.4a).
//
// Zed's exact-version rule, applied to peers: a client asking for a
// workspace sends its version, its channel and its manifest. If the device
// lacks `~/.hut_server/hut-server-{channel}-{version}`, it downloads that
// release asset itself, verifies it against the manifest the client sent
// (not its own: the device may be on another build), and installs it
// atomically; if the device can't reach the release host, the client
// uploads its cached copy over the link instead. Build skew between two
// paired devices is harmless, and "update the older machine" is gone.
//
// The steps are the SSH install's (`remote::install`), run on this machine
// instead of over exec, and driven by the same fallback chain
// (`hut_proto::recovery::InstallRecovery`), so a device's install fails with
// the same `RemoteError`s and the same `tried[]` as an SSH host's:
//
// - the device downloads `{base}/v{version}/{asset}` with `curl`, then
//   `wget`, with the chain's backoff between tries, into a temp name beside
//   the final path, and extracts it with Zed's `gunzip -f && chmod && mv`;
// - the "local download" and the "local cache" are the client's: the device
//   asks for the client's copy over the link (`fetch`), and extracts what
//   arrives the same way;
// - the installed binary's SHA-256 must be the client manifest's, and only
//   then is it run, to check that `version` prints the client's version; a
//   bad binary is deleted and reinstalled once, and deleted for good when
//   the second one is bad too;
// - a binary this home can't execute moves the install to
//   `$XDG_DATA_HOME/term-hut/server`;
// - a write that fails on a full disk (or quota) prunes old versions, and
//   transfer temps left behind long ago, and tries once more.
//
// The stages are SSH's too: the device's own download, and the client's
// while it downloads its copy, are `DownloadingServer`; the copy crossing
// the link is `UploadingServer`, which the link reports as the first bytes
// start across (`peer::serve`), since only it sees them.
//
// Installs run one at a time: two clients (or a reconnect racing a connect)
// asking for the same version must not extract over each other, and the
// binary a client's manifest vouched for is the one its proxy runs: the
// proxy is started before the next install may touch the file. The waits
// on the network don't hold up everyone else: the device's own download
// (with its retries and backoff, up to minutes against a slow or blocked
// release host) and a client's copy (at that client's link speed, or, from
// a client asleep mid-upload, not at all) each go into a temp name of their
// own, and are extracted and verified once the install has its turn again.
// So a client whose version is already installed is never kept waiting on
// another's download.
//
// The version names a file on this machine and comes from another one, so
// it is checked before it is used as one.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

use hut_proto::install::{self as planner, Channel, Downloader, Probe, Target};
use hut_proto::manifest::{Manifest, Source};
use hut_proto::recovery::{InstallAction, InstallRecovery, RecoveryEnv, ServerDir, StepOutcome};
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};

use crate::remote::install::{
    exit_meaning, remote_url, says_disk_full, sha256_file, wget_status, Statuses, CONNECT_TIMEOUT_SECS, LOW_SPACE,
    STALE_TEMP_MINUTES, STALL_SECS,
};
use crate::ssh::quote_arg as q;

/// `hut-server-{channel}-{version}`, for a version a client sent: refused
/// (as a protocol violation) when it could name anything but a file in the
/// server dir.
pub fn checked_binary_name(channel: Channel, version: &str) -> Result<String, RemoteError> {
    let plain = !version.starts_with('.')
        && !version.is_empty()
        && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'));
    if !plain {
        return Err(RemoteError::new(Stage::Install, Kind::Bug, Remedy::CopyDiagnostics)
            .with_detail(format!("the client asked for hut-server version {version:?}, which is not a release version")));
    }
    Ok(planner::binary_name(channel, version))
}

/// The client's copy of the release, asked for over the link: `cached`
/// asks for its verified cached `.gz` only, otherwise it downloads one. The
/// `.gz` is written to the path given, which is created (and
/// `UploadingServer` reported) only once the copy starts across; `Err` is
/// what `tried` records.
pub type Fetch<'a> = &'a mut dyn FnMut(bool, &Path) -> Result<(), String>;

/// The install's turn: held from its first look at the server dir until
/// the binary it verified runs, except while it downloads.
fn turn() -> MutexGuard<'static, ()> {
    static INSTALLS: Mutex<()> = Mutex::new(());
    INSTALLS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Make sure the exact hut-server `manifest` names is installed on this
/// machine, verified against `manifest`, and `run` it (still in this
/// install's turn, so it runs what was verified). `client_cached` says
/// whether the client holds a verified copy for this machine's target.
/// Each connection-UI stage is reported on `status` as it starts.
pub fn install<T>(
    manifest: &Manifest,
    client_cached: bool,
    status: &mut dyn FnMut(ConnectStatus),
    fetch: Fetch<'_>,
    run: impl FnOnce(&Path) -> Result<T, RemoteError>,
) -> Result<T, RemoteError> {
    let turn = turn();
    let mut statuses = Statuses::new(status);
    statuses.enter(ConnectStatus::Probing);
    let binary_name = checked_binary_name(manifest.channel, &manifest.version).map_err(|e| statuses.error(e))?;
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or_else(|| {
        statuses.error(RemoteError::new(Stage::Probe, Kind::Fixable, Remedy::CopyDiagnostics).with_detail("the device has no $HOME"))
    })?;
    let xdg_dir = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute())
        .unwrap_or_else(|| home.join(".local/share"))
        .join("term-hut/server");
    let default_dir = home.join(".hut_server");
    // A home that can't execute binaries installed into the XDG dir last time.
    let dir = if !default_dir.join(&binary_name).is_file() && xdg_dir.join(&binary_name).is_file() {
        xdg_dir.clone()
    } else {
        default_dir
    };
    let tools: Vec<(Downloader, PathBuf)> =
        [(Downloader::Curl, "curl"), (Downloader::Wget, "wget")].into_iter().filter_map(|(d, name)| Some((d, on_path(name)?))).collect();
    let probe = Probe {
        target: Target::host()
            .ok_or_else(|| format!("unsupported platform: {} {}", std::env::consts::OS, std::env::consts::ARCH)),
        installed: listing(&dir),
        downloaders: tools.iter().map(|(d, _)| *d).collect(),
    };
    let plan = planner::plan_install(&probe, manifest.channel, &manifest.version, false);
    let env = RecoveryEnv {
        downloaders: probe.downloaders.clone(),
        upload_forced: false,
        cache_has_version: client_cached,
        server_dir_setting: None,
    };
    let mut installer = Installer {
        manifest,
        target: probe.target.clone().ok(),
        binary_name,
        dir,
        xdg_dir,
        tools,
        artifact: None,
        statuses,
        fetch,
        turn: Some(turn),
    };
    let binary = installer.run(InstallRecovery::new(plan, env))?;
    run(&binary)
}

/// Performs the fallback chain's actions on this machine.
struct Installer<'a, 'f> {
    manifest: &'a Manifest,
    /// `None` on a machine hut-server doesn't target, which the plan
    /// refuses before any step needs it.
    target: Option<Target>,
    /// `hut-server-{channel}-{version}`.
    binary_name: String,
    /// The directory being installed into.
    dir: PathBuf,
    /// `$XDG_DATA_HOME/term-hut/server`, for a home that can't execute.
    xdg_dir: PathBuf,
    /// The download tools found on `$PATH`, in Zed's order.
    tools: Vec<(Downloader, PathBuf)>,
    /// The client's `.gz`, received and waiting to be extracted: kept until
    /// it is, so the chain's second upload attempt extracts it again, and
    /// removed if the install gives up.
    artifact: Option<PathBuf>,
    statuses: Statuses<'a>,
    fetch: Fetch<'f>,
    /// The install's turn; given up only while downloading.
    turn: Option<MutexGuard<'static, ()>>,
}

impl Installer<'_, '_> {
    /// Drive the chain to `Done` or `GiveUp`.
    fn run(&mut self, mut recovery: InstallRecovery) -> Result<PathBuf, RemoteError> {
        let mut action = recovery.start();
        loop {
            action = match action {
                InstallAction::Done => return Ok(self.binary()),
                InstallAction::GiveUp(mut err) => {
                    if let Some(gz) = self.artifact.take() {
                        let _ = std::fs::remove_file(gz);
                    }
                    // A binary that failed verification twice stays
                    // unrunnable: nothing may find it at the final path.
                    if err.stage == Stage::Verify {
                        let _ = std::fs::remove_file(self.binary());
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

    fn perform(&mut self, action: InstallAction) -> StepOutcome {
        match action {
            InstallAction::Verify => self.verify(),
            InstallAction::RemoteDownload { tool, delay } => {
                // Other installs go ahead meanwhile (see the module comment).
                self.turn = None;
                std::thread::sleep(delay);
                let downloaded = self.download(tool);
                self.turn = Some(turn());
                match downloaded {
                    Ok(gz) => {
                        self.statuses.enter(ConnectStatus::Installing);
                        let extracted = self.extract(&gz, tool_name(tool));
                        let _ = std::fs::remove_file(&gz);
                        extracted
                    }
                    Err(outcome) => outcome,
                }
            }
            // The client downloading its copy is the download stage, as it
            // is for SSH; a cached copy only crosses the link.
            InstallAction::LocalDownload => {
                self.statuses.enter(ConnectStatus::DownloadingServer);
                self.fetch_from_client(false)
            }
            InstallAction::UseLocalCache => {
                self.statuses.enter(ConnectStatus::UploadingServer);
                self.fetch_from_client(true)
            }
            InstallAction::Upload { .. } => {
                self.statuses.enter(ConnectStatus::UploadingServer);
                let Some(gz) = self.artifact.clone() else {
                    return StepOutcome::Failed("upload: nothing to upload".to_string());
                };
                self.statuses.enter(ConnectStatus::Installing);
                let extracted = self.extract(&gz, "upload");
                if extracted == StepOutcome::Ok {
                    self.artifact = None;
                }
                extracted
            }
            InstallAction::DeleteInstalled => match std::fs::remove_file(self.binary()) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    StepOutcome::Failed(format!("delete {}: {e}", self.binary().display()))
                }
                _ => StepOutcome::Ok,
            },
            InstallAction::UseServerDir(ServerDir::XdgData) => {
                self.dir = self.xdg_dir.clone();
                match std::fs::create_dir_all(&self.dir) {
                    Ok(()) => StepOutcome::Ok,
                    Err(e) => StepOutcome::Failed(format!("{}: can't create it ({e})", self.dir.display())),
                }
            }
            // The chain only moves there when the setting is set, and a
            // paired device's install has none.
            InstallAction::UseServerDir(ServerDir::Setting(dir)) => {
                StepOutcome::Failed(format!("{dir}: a paired device has no remote.server_dir"))
            }
            InstallAction::PruneOldVersions => self.prune(),
            InstallAction::Done | InstallAction::GiveUp(_) => unreachable!("run() finishes on these"),
        }
    }

    /// The binary's final path in the current dir.
    fn binary(&self) -> PathBuf {
        self.dir.join(&self.binary_name)
    }

    fn target(&self) -> Target {
        self.target.expect("only a supported machine gets past the plan")
    }

    /// Zed's temp name for a transfer, next to the final path so the `mv` is
    /// atomic, plus a per-transfer counter.
    fn temp(&self) -> PathBuf {
        static TRANSFERS: AtomicU64 = AtomicU64::new(0);
        let n = TRANSFERS.fetch_add(1, Ordering::Relaxed);
        self.dir.join(format!("{}-download-{}-{n}.gz", self.binary_name, std::process::id()))
    }

    /// The command that installs this release by hand, the way the download
    /// would have.
    fn install_command(&self) -> String {
        let tmp = self.dir.join(format!("{}-download", self.binary_name)).to_string_lossy().into_owned();
        format!(
            "mkdir -p {dir} && curl -fL {url} -o {gz} && gunzip -f {gz} && chmod 755 {tmp} && mv -f {tmp} {dst}",
            dir = q(&self.dir.to_string_lossy()),
            url = q(&remote_url(self.manifest, self.target())),
            gz = q(&format!("{tmp}.gz")),
            tmp = q(&tmp),
            dst = q(&self.binary().to_string_lossy()),
        )
    }

    /// Hash the installed binary; only if it is the one the client's
    /// manifest names, run its `version`.
    fn verify(&mut self) -> StepOutcome {
        let binary = self.binary();
        let Some(sha) = sha256_file(&binary) else {
            return StepOutcome::Failed(format!("verify: {} is missing", binary.display()));
        };
        let hashed = self.manifest.verify(self.target(), Source::Release, &sha);
        if hashed != StepOutcome::Ok {
            return hashed;
        }
        let expected = format!("version {}", self.manifest.version);
        match Command::new(&binary).arg("version").stdin(Stdio::null()).output() {
            Ok(out) if out.status.success() => {
                let printed = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if printed == self.manifest.version {
                    StepOutcome::Ok
                } else {
                    StepOutcome::VerifyMismatch { expected, actual: format!("version {printed}") }
                }
            }
            Ok(out) => StepOutcome::VerifyMismatch {
                expected,
                actual: format!("exit {}: {}", out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stderr).trim()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                let _ = std::fs::remove_file(&binary);
                StepOutcome::ExecDenied(format!(
                    "exec denied: {} can't be executed (a noexec mount, or no exec permission)",
                    binary.display()
                ))
            }
            Err(e) => StepOutcome::VerifyMismatch { expected, actual: format!("not run: {e}") },
        }
    }

    /// This machine downloads the asset with `tool` into a temp name, which
    /// is returned for the extract; `Err` is the step's outcome.
    fn download(&mut self, tool: Downloader) -> Result<PathBuf, StepOutcome> {
        self.statuses.enter(ConnectStatus::DownloadingServer);
        let name = tool_name(tool);
        let Some((_, path)) = self.tools.iter().find(|(d, _)| *d == tool) else {
            return Err(StepOutcome::Failed(format!("{name}: not found on the device")));
        };
        if let Err(e) = std::fs::create_dir_all(&self.dir) {
            let e = e.to_string();
            return Err(self.write_failed(format!("{name}: can't create {} ({e})", self.dir.display()), &e, false));
        }
        let tmp = self.temp();
        let url = remote_url(self.manifest, self.target());
        let mut cmd = Command::new(path);
        match tool {
            // Zed's flags, plus a stall limit and the status for `tried`.
            Downloader::Curl => cmd
                .args(["-f", "-L", "-sS", "--connect-timeout", &CONNECT_TIMEOUT_SECS.to_string()])
                .args(["--speed-limit", "1", "--speed-time", &STALL_SECS.to_string()])
                .args(["-w", "http=%{http_code}\n", "-o"]),
            // `-S` prints the response headers, which carry the status.
            Downloader::Wget => cmd
                .arg(format!("--connect-timeout={CONNECT_TIMEOUT_SECS}"))
                .arg(format!("--read-timeout={STALL_SECS}"))
                .args(["--tries=1", "-nv", "-S", "-O"]),
        };
        let out =
            cmd.arg(&tmp).arg(&url).stdin(Stdio::null()).output().map_err(|e| StepOutcome::Failed(format!("{name}: {e}")))?;
        if out.status.success() {
            return Ok(tmp);
        }
        let _ = std::fs::remove_file(&tmp);
        let rc = out.status.code().unwrap_or(-1);
        let http = match tool {
            Downloader::Curl => String::from_utf8_lossy(&out.stdout)
                .lines()
                .find_map(|l| l.strip_prefix("http=")?.trim().parse::<u16>().ok()),
            Downloader::Wget => wget_status(&String::from_utf8_lossy(&out.stderr)),
        };
        let message = match http {
            Some(code) if code >= 400 => format!("{name}: HTTP {code}"),
            Some(code) if code > 0 => format!("{name}: HTTP {code}, exit {rc} ({})", exit_meaning(tool, rc)),
            _ => format!("{name}: exit {rc} ({})", exit_meaning(tool, rc)),
        };
        // A transfer that got a 2xx and then failed may have run out of room.
        let wrote = http.is_some_and(|c| (200..300).contains(&c));
        Err(self.write_failed(message, &String::from_utf8_lossy(&out.stderr), wrote))
    }

    /// Ask the client for its copy (its cache only, when `cached`), into a
    /// temp name the upload step extracts.
    fn fetch_from_client(&mut self, cached: bool) -> StepOutcome {
        if let Err(e) = std::fs::create_dir_all(&self.dir) {
            let e = e.to_string();
            return self.write_failed(format!("upload: can't create {} ({e})", self.dir.display()), &e, false);
        }
        let tmp = self.temp();
        // Other installs go ahead while the client sends (see the module
        // comment); the steps after this one extract this copy over
        // whatever they left, and verify it, in this install's turn again.
        self.turn = None;
        let fetched = (self.fetch)(cached, &tmp);
        self.turn = Some(turn());
        // The temp exists once the copy started across, when the link
        // reported the upload stage.
        let arrived = tmp.metadata().ok();
        if arrived.is_some() {
            self.statuses.entered(ConnectStatus::UploadingServer);
        }
        match fetched {
            Ok(()) => {
                self.artifact = Some(tmp);
                StepOutcome::Ok
            }
            Err(why) => {
                let _ = std::fs::remove_file(&tmp);
                let wrote = arrived.is_some_and(|m| m.len() > 0);
                self.write_failed(why.clone(), &why, wrote)
            }
        }
    }

    /// Zed's extract: `gunzip -f && chmod && mv` from the temp name to the
    /// final path, all or nothing. `label` names the transfer in `tried`.
    /// A `.gz` that fails to extract is left for the caller.
    fn extract(&mut self, gz: &Path, label: &str) -> StepOutcome {
        let unpacked = gz.with_extension("");
        // `Err` is what `tried` gets, and the words that may say the disk
        // is full (gunzip's stderr, or the OS error).
        let result = (|| -> Result<(), (String, String)> {
            let os = |e: std::io::Error| (e.to_string(), e.to_string());
            let out = Command::new("gunzip").arg("-f").arg(gz).stdin(Stdio::null()).output().map_err(os)?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                return Err((format!("exit {}", out.status.code().unwrap_or(-1)), stderr));
            }
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&unpacked, std::fs::Permissions::from_mode(0o755)).map_err(os)?;
            std::fs::rename(&unpacked, self.binary()).map_err(os)
        })();
        match result {
            Ok(()) => StepOutcome::Ok,
            Err((why, said)) => {
                let _ = std::fs::remove_file(&unpacked);
                self.write_failed(format!("{label}: extracting the .gz failed ({why})"), &said, true)
            }
        }
    }

    /// Delete old versions of this channel, and stale transfer temps of any
    /// version, from the current dir.
    fn prune(&mut self) -> StepOutcome {
        let stale = std::time::Duration::from_secs(u64::from(STALE_TEMP_MINUTES) * 60);
        for name in listing(&self.dir) {
            let path = self.dir.join(&name);
            let is_temp = name.starts_with("hut-server-") && name.contains("-download-");
            let age = path.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
            if is_temp && age.is_some_and(|a| a > stale) {
                let _ = std::fs::remove_file(&path);
            }
        }
        let old = planner::prune_candidates(&listing(&self.dir), self.manifest.channel, &self.manifest.version);
        for name in old {
            let path = self.dir.join(&name);
            if let Err(e) = std::fs::remove_file(&path) {
                return StepOutcome::Failed(format!("prune {}: {e}", path.display()));
            }
        }
        StepOutcome::Ok
    }

    /// A failed step that wrote to the install dir, as SSH's install judges
    /// one: a full disk if `said` (the tool's stderr, or the OS error) says
    /// so, or if `wrote` (the transfer was under way) and the dir's
    /// filesystem is nearly out of space. Anything else is `message`.
    fn write_failed(&self, message: String, said: &str, wrote: bool) -> StepOutcome {
        let said_so = says_disk_full(said);
        if said_so || wrote {
            let free = free_bytes(&self.dir);
            if said_so || free.is_some_and(|f| f < LOW_SPACE) {
                return StepOutcome::DiskFull { path: self.dir.display().to_string(), free_bytes: free.unwrap_or(0) };
            }
        }
        StepOutcome::Failed(message)
    }
}

/// Free bytes on the filesystem holding `dir` (or its nearest existing
/// ancestor), for this user.
fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let existing = dir.ancestors().find(|d| d.is_dir())?;
    let c_path = std::ffi::CString::new(existing.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is a NUL-terminated path and `stat` a writable statvfs.
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)] // the field widths differ by platform
    Some(stat.f_bavail as u64 * stat.f_frsize as u64)
}

/// A download tool's name, as `tried` names it.
fn tool_name(tool: Downloader) -> &'static str {
    match tool {
        Downloader::Curl => "curl",
        Downloader::Wget => "wget",
    }
}

/// The entry names in `dir`; none when it doesn't exist.
fn listing(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect()
}

/// `name` on this process's `$PATH`, as `command -v` would find it.
fn on_path(name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|p| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::Kind;

    #[test]
    fn a_release_version_names_the_binary() {
        assert_eq!(checked_binary_name(Channel::Stable, "26.9.10").unwrap(), "hut-server-stable-26.9.10");
        assert_eq!(checked_binary_name(Channel::Nightly, "26.9.10").unwrap(), "hut-server-nightly-26.9.10");
    }

    /// The client picks the version, so a version that walks out of the
    /// server dir, or names nothing, is refused rather than joined onto a
    /// path.
    #[test]
    fn a_version_that_is_not_a_plain_name_is_refused() {
        for bad in ["", "../../.ssh/authorized_keys", "26.9.10/../x", "/etc/passwd", "26.9.10\0", ".."] {
            let err = checked_binary_name(Channel::Stable, bad).expect_err(bad);
            assert_eq!(err.kind, Kind::Bug, "a malformed version is a protocol violation: {bad:?} {err:?}");
        }
    }

    /// The chain tries a failed upload a second time. On a paired device
    /// both tries extract the client's copy, so `tried` shows what went
    /// wrong each time, not a second, made-up "nothing to upload"; and the
    /// copy is gone once the install gives up.
    #[test]
    fn a_copy_that_fails_to_extract_is_tried_again_and_then_removed() {
        let dir = std::env::temp_dir().join(format!("hut-peer-install-retry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let manifest = hut_proto::manifest::embedded().clone();
        let target = Target::host();
        let probe = Probe { target: target.ok_or_else(|| "unsupported".to_string()), installed: vec![], downloaders: vec![] };
        let plan = planner::plan_install(&probe, manifest.channel, &manifest.version, false);
        let env = RecoveryEnv { downloaders: vec![], upload_forced: false, cache_has_version: true, server_dir_setting: None };
        let mut report = |_| {};
        let mut fetch = |_cached: bool, dest: &Path| std::fs::write(dest, b"not a gzip").map_err(|e| e.to_string());
        let mut installer = Installer {
            manifest: &manifest,
            target,
            binary_name: planner::binary_name(manifest.channel, &manifest.version),
            dir: dir.clone(),
            xdg_dir: dir.join("xdg"),
            tools: vec![],
            artifact: None,
            statuses: Statuses::new(&mut report),
            fetch: &mut fetch,
            turn: None,
        };
        let err = installer.run(InstallRecovery::new(plan, env)).expect_err("a copy that isn't a .gz was installed");
        drop(installer);
        let left = listing(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(err.tried.len(), 2, "{:?}", err.tried);
        assert!(err.tried.iter().all(|t| t.starts_with("upload: extracting the .gz failed")), "{:?}", err.tried);
        assert!(left.iter().all(|n| !n.contains("-download-")), "the copy was left behind: {left:?}");
    }

    /// A device hut-server doesn't target (an Intel Mac, FreeBSD, 32-bit):
    /// `Unsupported` at `Probe`, before anything is downloaded, asked of the
    /// client, or written (plan §2, "Host outside the supported targets").
    #[test]
    fn a_device_hut_server_does_not_target_is_unsupported_before_any_transfer() {
        let dir = std::env::temp_dir().join(format!("hut-peer-install-unsupported-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let manifest = hut_proto::manifest::embedded().clone();
        let probe = Probe { target: Err("unsupported platform: freebsd x86_64".into()), installed: vec![], downloaders: vec![] };
        let plan = planner::plan_install(&probe, manifest.channel, &manifest.version, false);
        let env = RecoveryEnv { downloaders: vec![], upload_forced: false, cache_has_version: true, server_dir_setting: None };
        let mut report = |_| {};
        let mut fetches = 0;
        let mut fetch = |_cached: bool, _dest: &Path| {
            fetches += 1;
            Err("fetched for a device that can't run it".to_string())
        };
        let mut installer = Installer {
            manifest: &manifest,
            target: None,
            binary_name: planner::binary_name(manifest.channel, &manifest.version),
            dir: dir.clone(),
            xdg_dir: dir.join("xdg"),
            tools: vec![],
            artifact: None,
            statuses: Statuses::new(&mut report),
            fetch: &mut fetch,
            turn: None,
        };
        let err = installer.run(InstallRecovery::new(plan, env)).expect_err("installed on an unsupported device");
        drop(installer);
        let written = dir.exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!((err.stage, err.kind), (Stage::Probe, Kind::Unsupported), "{err:?}");
        assert!(err.detail.contains("freebsd x86_64"), "names the platform: {err:?}");
        assert_eq!(fetches, 0, "nothing was asked of the client");
        assert!(!written, "nothing was written on the device");
    }

    /// A full disk on the device (the client's copy fails to write, ENOSPC):
    /// old versions of the channel, all but the previous one, and transfer
    /// temps left behind long ago are pruned, and the copy is fetched once
    /// more. A second full disk is `Fixable`, saying where, and how much
    /// room there is.
    #[test]
    fn a_full_disk_prunes_and_retries_once_then_says_where_and_how_much_is_free() {
        let dir = std::env::temp_dir().join(format!("hut-peer-install-full-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = hut_proto::manifest::embedded().clone();
        let old = |v: &str| planner::binary_name(manifest.channel, v);
        for v in ["0.0.1", "0.0.2"] {
            std::fs::write(dir.join(old(v)), b"old").unwrap();
        }
        let stale = dir.join(format!("{}-download-1-0.gz", old("0.0.1")));
        let fresh = dir.join(format!("{}-download-2-0.gz", old("0.0.2")));
        std::fs::write(&stale, b"partial").unwrap();
        std::fs::write(&fresh, b"in flight").unwrap();
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(20 * 60);
        std::fs::File::options().write(true).open(&stale).unwrap().set_modified(long_ago).unwrap();

        let target = Target::host();
        let probe = Probe { target: target.ok_or_else(|| "unsupported".to_string()), installed: listing(&dir), downloaders: vec![] };
        let plan = planner::plan_install(&probe, manifest.channel, &manifest.version, false);
        let env = RecoveryEnv { downloaders: vec![], upload_forced: false, cache_has_version: true, server_dir_setting: None };
        let mut report = |_| {};
        let mut fetches = 0;
        let mut fetch = |_cached: bool, dest: &Path| {
            fetches += 1;
            Err(format!("upload: {}: No space left on device (os error 28)", dest.display()))
        };
        let mut installer = Installer {
            manifest: &manifest,
            target,
            binary_name: planner::binary_name(manifest.channel, &manifest.version),
            dir: dir.clone(),
            xdg_dir: dir.join("xdg"),
            tools: vec![],
            artifact: None,
            statuses: Statuses::new(&mut report),
            fetch: &mut fetch,
            turn: None,
        };
        let err = installer.run(InstallRecovery::new(plan, env)).expect_err("installed onto a full disk");
        drop(installer);
        let left = listing(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(fetches, 2, "one retry after the prune: {:?}", err.tried);
        assert_eq!((err.stage, err.kind), (Stage::Install, Kind::Fixable), "{err:?}");
        let detail = &err.detail;
        assert!(detail.contains(&dir.display().to_string()) && detail.contains("bytes free"), "{err:?}");
        assert!(!left.contains(&old("0.0.1")), "the oldest version stays: {left:?}");
        assert!(left.contains(&old("0.0.2")), "the previous version was pruned: {left:?}");
        assert!(!left.iter().any(|n| n.contains("-download-1-")), "the stale temp stays: {left:?}");
        assert!(left.iter().any(|n| n.contains("-download-2-")), "a transfer in flight was pruned: {left:?}");
    }
}
