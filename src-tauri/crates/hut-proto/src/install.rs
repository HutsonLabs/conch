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

/// Where release assets are published.
const RELEASES: &str = "https://github.com/HutsonLabs/termhut.hutsonlabs.com/releases/download";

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
/// left alone.
///
/// Versions compare numerically (`26.10.0` is newer than `26.9.10`); an entry
/// whose version is not all dot-separated numbers is not a binary.
pub fn prune_candidates(installed: &[String], channel: Channel, current: &str) -> Vec<String> {
    let Some(current) = parse_version(current) else {
        return Vec::new();
    };
    let prefix = format!("hut-server-{}-", channel.as_str());
    let binaries: Vec<(&String, Vec<u64>)> = installed
        .iter()
        .filter_map(|name| Some((name, parse_version(name.strip_prefix(&prefix)?)?)))
        .collect();
    let previous = binaries.iter().map(|(_, v)| v).filter(|v| **v < current).max().cloned();
    binaries
        .into_iter()
        .filter(|(_, v)| *v != current && Some(v) != previous.as_ref())
        .map(|(name, _)| name.clone())
        .collect()
}

/// `26.9.10` → `[26, 9, 10]`; `None` unless every part is a number.
fn parse_version(v: &str) -> Option<Vec<u64>> {
    v.split('.').map(|part| part.parse().ok()).collect()
}
