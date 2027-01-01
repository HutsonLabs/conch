// Install planner: from what a probe of the remote host printed, decide how
// the right `conch-server` gets there. Zed's rules (zed `crates/remote/src/
// transport/ssh.rs`, `ensure_server_binary`), with the GitHub release as the
// download source:
//
// - the binary lives at `~/.hutsonlabs/conch/server/conch-server-{channel}-{version}`
//   (SERVER_DIR; Zed's is `~/.zed_server`), and only an exact version match
//   is reused. Releases through 26.12.15 named it `hut-server-…`
//   (LEGACY_SERVER_PREFIX) and put it in `~/.hutsonlabs/term.hut/server`
//   (LEGACY_ROOT_SERVER_DIR): one of those at the exact version is reused
//   where it is, and older ones under either name, in either dir, are pruned;
// - the host downloads it itself with `curl`, falling back to `wget`;
// - if it can't (neither tool, or `remote.upload_binary_over_ssh` is set), the
//   client downloads it locally and uploads it;
// - a host outside the supported targets is refused at probe time, before a
//   single byte is transferred.
//
// Pure functions only: the caller runs `uname -sm`, `ls -1` of SERVER_DIR,
// and `command -v curl wget` and passes the raw output.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;

/// The per-user Conch dir under `$HOME`, on every machine it runs on:
/// the remote server's binaries (SERVER_DIR) and the web daemon's state
/// (`web/`) live under it.
pub const ROOT_DIR: &str = ".hutsonlabs/conch";

/// Where `conch-server` is installed, under `$HOME`: ROOT_DIR's `server/`.
pub const SERVER_DIR: &str = ".hutsonlabs/conch/server";

/// ROOT_DIR through 26.12.15. Read, never written: the app moves its own
/// `web/` and `wsl/` out of it once (cli.rs `tidy_legacy_home`), and a remote
/// host's binaries in its `server/` (LEGACY_ROOT_SERVER_DIR) are reused or
/// pruned where they are.
pub const LEGACY_ROOT_DIR: &str = ".hutsonlabs/term.hut";

/// SERVER_DIR through 26.12.15: a host may hold this version there, with
/// live shells, and an older app sharing the host still installs there.
pub const LEGACY_ROOT_SERVER_DIR: &str = ".hutsonlabs/term.hut/server";

/// Where releases through 26.11.10 installed it, under `$HOME`. Emptied and
/// removed after an install into SERVER_DIR.
pub const LEGACY_SERVER_DIR: &str = ".hut_server";

/// What every installed binary's name starts with: `conch-server-{channel}-{version}`.
pub const SERVER_PREFIX: &str = "conch-server-";

/// What releases through 26.12.15 named it: `hut-server-{channel}-{version}`.
/// Read forever (a host may hold one with live shells), never written.
pub const LEGACY_SERVER_PREFIX: &str = "hut-server-";

/// Where release assets are published.
const RELEASES: &str = "https://hutsonlabs.com/conch/releases/download";

/// Release channel; part of the binary name and the asset name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Nightly,
}

impl Channel {
    /// `stable` / `nightly`.
    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Stable => "stable",
            Channel::Nightly => "nightly",
        }
    }
}

/// The three hosts `conch-server` is built for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    X86_64Linux,
    Aarch64Linux,
    Aarch64Darwin,
}

impl Target {
    /// Every target a release ships an asset for.
    pub const ALL: [Target; 3] = [Target::X86_64Linux, Target::Aarch64Linux, Target::Aarch64Darwin];

    /// The Rust target triple, which is also the release asset's suffix.
    pub fn triple(self) -> &'static str {
        match self {
            Target::X86_64Linux => "x86_64-unknown-linux-musl",
            Target::Aarch64Linux => "aarch64-unknown-linux-musl",
            Target::Aarch64Darwin => "aarch64-apple-darwin",
        }
    }

    /// The platform this code was compiled for, if it is a target: a dev
    /// build for it needs no cross toolchain (`dev_build`).
    pub fn host() -> Option<Target> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("linux", "x86_64") => Some(Target::X86_64Linux),
            ("linux", "aarch64") => Some(Target::Aarch64Linux),
            ("macos", "aarch64") => Some(Target::Aarch64Darwin),
            _ => None,
        }
    }

    /// Map `uname -s` and `uname -m` to a target. Intel Macs are not a
    /// target: no `x86_64-apple-darwin` asset is built.
    fn from_uname(os: &str, arch: &str) -> Option<Target> {
        match (os, arch) {
            ("Linux", "x86_64" | "amd64") => Some(Target::X86_64Linux),
            ("Linux", "aarch64" | "arm64") => Some(Target::Aarch64Linux),
            ("Darwin", "arm64" | "aarch64") => Some(Target::Aarch64Darwin),
            _ => None,
        }
    }
}

/// A remote download tool, in Zed's preference order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Downloader {
    Curl,
    Wget,
}

/// Parsed probe output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    /// `Ok(target)`, or `Err(why)` for an unsupported OS/arch.
    pub target: Result<Target, String>,
    /// Entry names in SERVER_DIR.
    pub installed: Vec<String>,
    /// Download tools present on the host, in preference order.
    pub downloaders: Vec<Downloader>,
}

impl Probe {
    /// Parse the raw output of `uname -sm`, `ls -1` of SERVER_DIR (which may
    /// be an error message when the dir doesn't exist), and
    /// `command -v curl wget`.
    pub fn parse(uname_sm: &str, ls_server_dir: &str, command_v: &str) -> Probe {
        let mut words = uname_sm.split_whitespace();
        let (os, arch) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
        let target = Target::from_uname(os, arch).ok_or_else(|| {
            let host = uname_sm.trim();
            if host.is_empty() {
                "unknown platform (`uname -sm` printed nothing)".to_string()
            } else {
                format!("unsupported platform: {host}")
            }
        });

        // Entry names never contain '/', and an `ls` error always names the
        // directory it failed on, so this drops the error message.
        let installed = ls_server_dir
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.contains('/') && !l.starts_with("ls:"))
            .map(str::to_string)
            .collect();

        // `command -v` prints one path per tool found, in argument order;
        // report them in Zed's preference order regardless.
        let found = |tool: &str| command_v.lines().any(|l| l.trim().rsplit('/').next() == Some(tool));
        let downloaders = [(Downloader::Curl, "curl"), (Downloader::Wget, "wget")]
            .into_iter()
            .filter(|(_, name)| found(name))
            .map(|(d, _)| d)
            .collect();

        Probe { target, installed, downloaders }
    }
}

/// How to get the right binary onto the host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallPlan {
    /// `SERVER_DIR/{binary}` is already the exact version: `binary` is the
    /// name it was found under (`installed_binary`), which is the legacy
    /// `hut-server-…` one on a host an older release installed it on.
    UseExisting { binary: String },
    /// The host fetches `url` itself, trying `tools` in order.
    RemoteDownload { url: String, tools: Vec<Downloader> },
    /// The client fetches `url` and uploads it over SFTP/SCP.
    LocalDownloadThenUpload { url: String },
    /// The host can't run `conch-server`.
    Unsupported { why: String },
}

/// `conch-server-{channel}-{version}`: the file name an install writes.
pub fn binary_name(channel: Channel, version: &str) -> String {
    format!("{SERVER_PREFIX}{}-{version}", channel.as_str())
}

/// `hut-server-{channel}-{version}`: the same version as releases through
/// 26.12.15 installed it. Only ever read.
pub fn legacy_binary_name(channel: Channel, version: &str) -> String {
    format!("{LEGACY_SERVER_PREFIX}{}-{version}", channel.as_str())
}

/// The name this exact version is installed under in `installed` (a
/// listing of the install dir): the current name when present, else the
/// legacy one, else `None`.
pub fn installed_binary(installed: &[String], channel: Channel, version: &str) -> Option<String> {
    [binary_name(channel, version), legacy_binary_name(channel, version)]
        .into_iter()
        .find(|name| installed.contains(name))
}

/// The GitHub release asset for one target, as releases name it now
/// (`manifest::asset_name`).
pub fn download_url(channel: Channel, version: &str, target: Target) -> String {
    asset_url(version, &crate::manifest::asset_name(channel, version, target))
}

/// The URL of the release asset `asset` of `version`: what the installer
/// downloads for a manifest entry, whichever name that release gave it.
pub fn asset_url(version: &str, asset: &str) -> String {
    format!("{RELEASES}/v{version}/{asset}")
}

/// Decide the install plan. `upload_binary_over_ssh` is the
/// `remote.upload_binary_over_ssh` setting.
pub fn plan_install(
    probe: &Probe,
    channel: Channel,
    version: &str,
    upload_binary_over_ssh: bool,
) -> InstallPlan {
    let target = match &probe.target {
        Ok(t) => *t,
        Err(why) => return InstallPlan::Unsupported { why: why.clone() },
    };
    if let Some(binary) = installed_binary(&probe.installed, channel, version) {
        return InstallPlan::UseExisting { binary };
    }
    let url = download_url(channel, version, target);
    if upload_binary_over_ssh || probe.downloaders.is_empty() {
        InstallPlan::LocalDownloadThenUpload { url }
    } else {
        InstallPlan::RemoteDownload { url, tools: probe.downloaders.clone() }
    }
}

/// Old versions to delete: every `conch-server-{channel}-{version}` and
/// legacy `hut-server-{channel}-{version}` in `installed` older than
/// `current`. Other channels, non-binary entries and `current` itself under
/// either name (it may be the one running) are left alone.
///
/// Versions compare numerically (`26.10.0` is newer than `26.9.10`); an entry
/// whose version is not all dot-separated numbers is not a binary.
pub fn prune_candidates(installed: &[String], channel: Channel, current: &str) -> Vec<String> {
    binary_prefixes(channel).iter().flat_map(|prefix| prune_unused(installed, prefix, current)).collect()
}

/// `conch-server-{channel}-`: what every binary an install writes is named.
pub fn binary_prefix(channel: Channel) -> String {
    format!("{SERVER_PREFIX}{}-", channel.as_str())
}

/// Every prefix an installed binary of `channel` may have: the current one
/// first, then the legacy `hut-server-{channel}-`.
pub fn binary_prefixes(channel: Channel) -> [String; 2] {
    [binary_prefix(channel), format!("{LEGACY_SERVER_PREFIX}{}-", channel.as_str())]
}

/// The one prune rule, for the remote `SERVER_DIR/conch-server-{channel}-*`
/// binaries (each of `binary_prefixes`) and the app's local holder copies alike:
/// of the entries in `installed` named `{prefix}{version}`, every one older
/// than `current`. Only the latest version stays. A holder still running
/// from an old binary keeps running: a deleted file stays open to the
/// processes executing it. A newer version stays, so an older client sharing
/// the host never deletes a newer one's binary.
pub fn prune_unused(installed: &[String], prefix: &str, current: &str) -> Vec<String> {
    let Some(current) = parse_version(current) else {
        return Vec::new();
    };
    installed
        .iter()
        .filter(|name| name.strip_prefix(prefix).and_then(parse_version).is_some_and(|v| v < current))
        .cloned()
        .collect()
}

/// The live holders on a host, by the version each runs from (`th remote
/// doctor` reports them).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LiveHolders {
    /// Live holders per version.
    pub by_version: BTreeMap<String, u32>,
    /// Live holders whose version couldn't be read.
    pub unknown: u32,
}

/// Lists the host's live holders without running any server binary (the
/// installed ones may predate `conch-server holders`, or be the very binary a
/// full disk kept from arriving): it reads their lock files directly. One
/// line per lock whose pid is alive: `pid`, the record after the pid line,
/// and the process's argv, tab-separated. Parse it with `LiveHolders::parse`.
///
/// It reads every dir `conch_server::holders::holders_dir` can pick (the data
/// dir's `holders/`, `$XDG_RUNTIME_DIR/hut/.holders`, `/tmp/hut-<uid>/
/// .holders`), so a host that moved its dir is still covered. "Alive" is
/// `kill -0` on the lock's pid rather than the lock itself (`sh` has no
/// portable `flock`); a dead holder's pid reused by another process shows up
/// with that process's argv, which the parser drops.
pub const LIVE_HOLDERS_SCRIPT: &str = r#"case $(uname -s) in
  Darwin) data="$HOME/Library/Application Support/term-hut" ;;
  *) data="${XDG_DATA_HOME:-$HOME/.local/share}/term-hut" ;;
esac
for f in "$data/holders"/*.lock "${XDG_RUNTIME_DIR:-/nonexistent}/hut/.holders"/*.lock "/tmp/hut-$(id -u)/.holders"/*.lock; do
  [ -f "$f" ] || continue
  pid=$(head -n 1 "$f" 2>/dev/null)
  case $pid in ''|*[!0-9]*) continue ;; esac
  kill -0 "$pid" 2>/dev/null || continue
  printf '%s\t%s\t%s\n' "$pid" "$(tail -n +2 "$f" 2>/dev/null | tr -d '\n\t')" "$(ps -o args= -p "$pid" 2>/dev/null | head -n 1)"
done
exit 0
"#;

impl LiveHolders {
    /// Holders known only by version (the app's local `HoldersDir::list`).
    pub fn from_versions<S: Into<String>>(versions: impl IntoIterator<Item = S>) -> Self {
        let mut live = LiveHolders::default();
        for v in versions {
            *live.by_version.entry(v.into()).or_default() += 1;
        }
        live
    }

    /// `LIVE_HOLDERS_SCRIPT`'s output. A holder's version is its record's,
    /// when the record names the lock's pid; otherwise the version in the
    /// name of the binary it runs (`conch-server-{channel}-{version}`, the
    /// legacy `hut-server-{channel}-{version}`, or a local `hold-{version}`
    /// copy). An argv without a `hold` subcommand is
    /// another process on a dead holder's pid and is left out; a holder
    /// whose version neither says is `unknown`.
    pub fn parse(scan: &str) -> Self {
        let mut live = LiveHolders::default();
        for line in scan.lines().filter(|l| !l.trim().is_empty()) {
            let mut parts = line.splitn(3, '\t');
            let pid: Option<u64> = parts.next().and_then(|p| p.trim().parse().ok());
            let record = parts.next().unwrap_or("");
            let argv = parts.next().unwrap_or("").trim();
            let from_record = serde_json::from_str::<serde_json::Value>(record)
                .ok()
                .filter(|r| r.get("pid").and_then(|p| p.as_u64()) == pid && pid.is_some())
                .and_then(|r| r.get("version")?.as_str().map(str::to_string));
            let version = match from_record {
                Some(v) => Some(v),
                None if argv.is_empty() => None,
                None => match argv_version(argv) {
                    Ok(v) => v,
                    Err(NotAHolder) => continue,
                },
            };
            match version {
                Some(v) => *live.by_version.entry(v).or_default() += 1,
                None => live.unknown += 1,
            }
        }
        live
    }
}

struct NotAHolder;

/// The version in a holder's binary name, from its argv: `Ok(None)` for a
/// holder whose binary names none, `Err` for a process that isn't a holder.
fn argv_version(argv: &str) -> Result<Option<String>, NotAHolder> {
    let words: Vec<&str> = argv.split_whitespace().collect();
    let Some(hold) = words.iter().position(|w| *w == "hold") else {
        return Err(NotAHolder);
    };
    let version = words[..hold].iter().find_map(|w| {
        let base = w.rsplit('/').next()?;
        let v = server_name_version(base).or_else(|| base.strip_prefix("hold-"))?;
        parse_version(v).map(|_| v.to_string())
    });
    Ok(version)
}

/// What follows `conch-server-{channel}-` (or the legacy prefix) in `name`.
fn server_name_version(name: &str) -> Option<&str> {
    let rest = name.strip_prefix(SERVER_PREFIX).or_else(|| name.strip_prefix(LEGACY_SERVER_PREFIX))?;
    Some(rest.split_once('-')?.1)
}

/// How the version in the file name of the installed server binary `binary`
/// compares with `version`; `None` when the name carries none (the app's
/// binary, a dev build) or either can't be read.
pub fn binary_version_cmp(binary: &Path, version: &str) -> Option<Ordering> {
    let theirs = parse_version(server_name_version(binary.file_name()?.to_str()?)?)?;
    Some(theirs.cmp(&parse_version(version)?))
}

/// How two versions compare, number by number; `None` when either isn't all
/// dot-separated numbers (a dev build).
pub fn compare_versions(a: &str, b: &str) -> Option<Ordering> {
    Some(parse_version(a)?.cmp(&parse_version(b)?))
}

/// `26.9.10` → `[26, 9, 10]`; `None` unless every part is a number.
fn parse_version(v: &str) -> Option<Vec<u64>> {
    v.split('.').map(|part| part.parse().ok()).collect()
}
