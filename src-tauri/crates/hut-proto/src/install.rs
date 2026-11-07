// Install planner: from what a probe of the remote host printed, decide how
// the right `hut-server` gets there. Zed's rules (zed `crates/remote/src/
// transport/ssh.rs`, `ensure_server_binary`), with the GitHub release as the
// download source:
//
// - the binary lives at `~/.hut_server/hut-server-{channel}-{version}`, and
//   only an exact version match is reused;
// - the host downloads it itself with `curl`, falling back to `wget`;
// - if it can't (neither tool, or `remote.upload_binary_over_ssh` is set), the
//   client downloads it locally and uploads it;
// - a host outside the supported targets is refused at probe time, before a
//   single byte is transferred.
//
// Pure functions only: the caller runs `uname -sm`, `ls -1 ~/.hut_server`,
// and `command -v curl wget` and passes the raw output.

use std::collections::BTreeMap;

use serde::Serialize;

/// Where release assets are published.
const RELEASES: &str = "https://termhut.hutsonlabs.com/releases/download";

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

/// The three hosts `hut-server` is built for.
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
    /// Entry names in `~/.hut_server`.
    pub installed: Vec<String>,
    /// Download tools present on the host, in preference order.
    pub downloaders: Vec<Downloader>,
}

impl Probe {
    /// Parse the raw output of `uname -sm`, `ls -1 ~/.hut_server` (which may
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
    /// `~/.hut_server/{binary}` is already the exact version.
    UseExisting { binary: String },
    /// The host fetches `url` itself, trying `tools` in order.
    RemoteDownload { url: String, tools: Vec<Downloader> },
    /// The client fetches `url` and uploads it over SFTP/SCP.
    LocalDownloadThenUpload { url: String },
    /// The host can't run `hut-server`.
    Unsupported { why: String },
}

/// `hut-server-{channel}-{version}`: the installed binary's file name.
pub fn binary_name(channel: Channel, version: &str) -> String {
    format!("hut-server-{}-{version}", channel.as_str())
}

/// The GitHub release asset for one target.
pub fn download_url(channel: Channel, version: &str, target: Target) -> String {
    format!("{RELEASES}/v{version}/{}", crate::manifest::asset_name(channel, version, target))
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
    let binary = binary_name(channel, version);
    if probe.installed.contains(&binary) {
        return InstallPlan::UseExisting { binary };
    }
    let url = download_url(channel, version, target);
    if upload_binary_over_ssh || probe.downloaders.is_empty() {
        InstallPlan::LocalDownloadThenUpload { url }
    } else {
        InstallPlan::RemoteDownload { url, tools: probe.downloaders.clone() }
    }
}

/// Old versions to delete when the disk is full: every
/// `hut-server-{channel}-{version}` in `installed` except `current` and the
/// newest version older than it. Other channels and non-binary entries are
/// left alone. This is the rule with no live holders; prune itself calls
/// `prune_unused`, which also keeps their versions.
///
/// Versions compare numerically (`26.10.0` is newer than `26.9.10`); an entry
/// whose version is not all dot-separated numbers is not a binary.
pub fn prune_candidates(installed: &[String], channel: Channel, current: &str) -> Vec<String> {
    prune_unused(installed, &binary_prefix(channel), current, Some(&LiveHolders::default()))
}

/// `hut-server-{channel}-`: what every installed binary's name starts with.
pub fn binary_prefix(channel: Channel) -> String {
    format!("hut-server-{}-", channel.as_str())
}

/// The one prune rule, for the remote `~/.hut_server/hut-server-{channel}-*`
/// binaries (prefix `binary_prefix`) and the app's local holder copies alike:
/// of the entries in `installed` named `{prefix}{version}`, every one except
/// `current`, the newest version older than it, and any version a live
/// holder runs from. Old holders run until their shells exit, so their
/// binary stays until then.
///
/// `live` is `None` when the holders couldn't be listed at all; then, as
/// when any live holder's version is unknown, nothing can be proved unused
/// and nothing is deleted.
pub fn prune_unused(installed: &[String], prefix: &str, current: &str, live: Option<&LiveHolders>) -> Vec<String> {
    let Some(live) = live.filter(|l| l.unknown == 0) else {
        return Vec::new();
    };
    let Some(current) = parse_version(current) else {
        return Vec::new();
    };
    let in_use: Vec<Vec<u64>> = live.by_version.keys().filter_map(|v| parse_version(v)).collect();
    let binaries: Vec<(&String, Vec<u64>)> = installed
        .iter()
        .filter_map(|name| Some((name, parse_version(name.strip_prefix(prefix)?)?)))
        .collect();
    let previous = binaries.iter().map(|(_, v)| v).filter(|v| **v < current).max().cloned();
    binaries
        .into_iter()
        .filter(|(_, v)| *v != current && Some(v) != previous.as_ref() && !in_use.contains(v))
        .map(|(name, _)| name.clone())
        .collect()
}

/// The live holders on a host, by the version each runs from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LiveHolders {
    /// Live holders per version.
    pub by_version: BTreeMap<String, u32>,
    /// Live holders whose version couldn't be read; while any exist, prune
    /// deletes nothing.
    pub unknown: u32,
}

/// Lists the host's live holders without running any `hut-server` (the
/// installed ones may predate `hut-server holders`, or be the very binary a
/// full disk kept from arriving): it reads their lock files directly. One
/// line per lock whose pid is alive: `pid`, the record after the pid line,
/// and the process's argv, tab-separated. Parse it with `LiveHolders::parse`.
///
/// It reads every dir `hut_server::holders::holders_dir` can pick (the data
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
    /// name of the binary it runs (`hut-server-{channel}-{version}`, or a
    /// local `hold-{version}` copy). An argv without a `hold` subcommand is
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
        let v = match base.strip_prefix("hut-server-") {
            Some(rest) => rest.split_once('-')?.1,
            None => base.strip_prefix("hold-")?,
        };
        parse_version(v).map(|_| v.to_string())
    });
    Ok(version)
}

/// `26.9.10` → `[26, 9, 10]`; `None` unless every part is a number.
fn parse_version(v: &str) -> Option<Vec<u64>> {
    v.split('.').map(|part| part.parse().ok()).collect()
}
