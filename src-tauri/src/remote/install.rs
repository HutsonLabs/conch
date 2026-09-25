// Install `hut-server` on an SSH host (docs/plans/remote-server.md, T3.1,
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
// - otherwise the client downloads it into `~/.term-hut/server-cache/`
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
//   the `remote.server_dir` setting; a full disk prunes old
//   `hut-server-*` versions (keeping the current and previous) and retries
//   once;
// - a host outside the supported targets is refused at `Probe`, before a
//   single byte moves.
//
// `HUT_BUILD_REMOTE_SERVER` (`hut_proto::dev_build`) is consulted before the
// planner: a dev build is compiled from this checkout, uploaded like a local
// download, and verified against its own hash.
//
// Every failure comes back as one `RemoteError` whose `tried` lists each
// recovery that ran, and every connection-UI status (`ConnectStatus`) is
// reported, in Zed's order, as it starts.

use hut_proto::{ConnectStatus, RemoteError};
use serde::Serialize;

use crate::ssh::{SshConn, SshManager};

/// Overrides the release download base
/// (`https://github.com/HutsonLabs/termhut.hutsonlabs.com/releases/download`)
/// for the tests' release-asset fixture. The host downloads
/// `{base}/v{version}/{asset}`.
pub const RELEASE_BASE_ENV: &str = "HUT_SERVER_RELEASE_BASE";

/// The same base as seen from this machine, for the local-download fallback,
/// when it differs from what the host sees (the fixture's asset server has a
/// different address inside the docker network). Defaults to
/// `RELEASE_BASE_ENV`'s value. Tests only.
pub const RELEASE_BASE_LOCAL_ENV: &str = "HUT_SERVER_RELEASE_BASE_LOCAL";

/// A manifest file to use instead of the embedded one. Tests only.
pub const MANIFEST_ENV: &str = "HUT_SERVER_MANIFEST";

/// The user's remote settings that steer the install.
#[derive(Debug, Clone, Default)]
pub struct InstallOptions {
    /// `remote.upload_binary_over_ssh`: skip the host-side download.
    pub upload_binary_over_ssh: bool,
    /// `remote.server_dir`: where to install when the default dir and
    /// `$XDG_DATA_HOME` can't execute binaries.
    pub server_dir: Option<String>,
}

/// A verified, runnable `hut-server` on the host.
#[derive(Debug, Clone, Serialize)]
pub struct Installed {
    /// Absolute path of the binary on the host.
    pub binary: String,
    /// Recoveries that ran on the way, oldest first (empty on a clean
    /// install).
    pub tried: Vec<String>,
}

/// Make sure the exact `hut-server` this client needs is installed on
/// `conn`'s host, recovering from everything the fallback chain covers.
/// `status` is called as each connection-UI stage starts.
pub fn install(
    ssh: &SshManager,
    conn: &SshConn,
    opts: &InstallOptions,
    status: &mut dyn FnMut(ConnectStatus),
) -> Result<Installed, RemoteError> {
    let _ = (ssh, conn, opts, status);
    todo!("D3.1: install hut-server over SSH")
}
