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

/// Release channel; part of the binary name and the asset name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Nightly,
}

impl Channel {
    /// `stable` / `nightly`.
    pub fn as_str(self) -> &'static str {
        todo!("A1.4")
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
    /// The Rust target triple, which is also the release asset's suffix.
    pub fn triple(self) -> &'static str {
        todo!("A1.4")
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
        let _ = (uname_sm, ls_server_dir, command_v);
        todo!("A1.4")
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
    let _ = (channel, version);
    todo!("A1.4")
}

/// The GitHub release asset for one target.
pub fn download_url(channel: Channel, version: &str, target: Target) -> String {
    let _ = (channel, version, target);
    todo!("A1.4")
}

/// Decide the install plan. `upload_binary_over_ssh` is the
/// `remote.upload_binary_over_ssh` setting.
pub fn plan_install(
    probe: &Probe,
    channel: Channel,
    version: &str,
    upload_binary_over_ssh: bool,
) -> InstallPlan {
    let _ = (probe, channel, version, upload_binary_over_ssh);
    todo!("A1.4")
}

/// Old versions to delete when the disk is full: every
/// `hut-server-{channel}-{version}` in `installed` except `current` and the
/// newest version older than it. Other channels and non-binary entries are
/// left alone.
pub fn prune_candidates(installed: &[String], channel: Channel, current: &str) -> Vec<String> {
    let _ = (installed, channel, current);
    todo!("A1.6")
}
