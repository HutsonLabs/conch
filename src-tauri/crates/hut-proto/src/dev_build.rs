// The `HUT_BUILD_REMOTE_SERVER` dev path: build conch-server from this checkout
// for the probed host and upload it, instead of installing a release asset
// (docs/plans/remote-server.md, "Dev override" row and F2.1).
//
// Released binaries only match the committed conch-server-manifest.json until
// conch-server's source changes, so agents, CI and the ServerSsh conformance
// mode need a sanctioned way to put a fresh build on a host.
// Zed's is `ZED_BUILD_REMOTE_SERVER` (zed `crates/remote/src/transport.rs`,
// `build_remote_server_from_source`), and this copies its rules:
//
// - `never` never builds; `false`/`no`/`off`/`0` build only when the host has
//   no binary yet; any other value builds on every connect;
// - a value containing `nocompress` uploads the raw binary rather than a `.gz`;
// - the build is a debug `cargo build` when the host is the client's own
//   platform, and `cargo zigbuild` (static musl for Linux) otherwise.
//
// One deviation: Zed builds by default in every debug build. Here the dev
// path runs only when the variable is set to a non-empty value, because it is
// the one path that skips the manifest hash check (`manifest::Source::
// DevBuild`) and that must never happen by accident. Zed's `nomusl` has no
// counterpart: conch-server only targets musl on Linux.
//
// The installer consults `plan` before `install::plan_install`, as Zed does:
// a dev build is uploaded and extracted like a locally downloaded asset and
// installed under the same `conch-server-{channel}-{version}` name, then
// verified against its own hash. A later connect without the override sees
// that hash missing from the manifest and reinstalls the release binary; a
// later connect with an off value keeps it (the installer remembers the last
// dev build's hash for that).

use std::path::{Path, PathBuf};

use crate::install::Target;

/// The environment variable that turns the dev path on.
pub const ENV_VAR: &str = "HUT_BUILD_REMOTE_SERVER";

/// Which cargo subcommand builds the binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cargo {
    /// `cargo build`: the host is the client's own platform.
    Build,
    /// `cargo zigbuild`: a cross build, linked by zig.
    Zigbuild,
}

/// A dev build to run, and upload in place of the release asset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevBuild {
    pub target: Target,
    pub cargo: Cargo,
    /// Gzip the binary before uploading it (Zed's default; `nocompress`
    /// turns it off for a quicker loop).
    pub compress: bool,
}

impl DevBuild {
    /// The arguments to `cargo`, run from the Rust workspace root
    /// (src-tauri/). `target_dir` is passed explicitly so the dev build never
    /// shares, or invalidates, the app's own target directory.
    pub fn cargo_args(&self, target_dir: &Path) -> Vec<String> {
        let subcommand = match self.cargo {
            Cargo::Build => "build",
            Cargo::Zigbuild => "zigbuild",
        };
        [subcommand, "--package", "conch-server", "--target", self.target.triple(), "--target-dir"]
            .into_iter()
            .map(str::to_string)
            .chain([target_dir.to_string_lossy().into_owned()])
            .collect()
    }

    /// Where the build in `cargo_args` leaves the binary.
    pub fn binary_path(&self, target_dir: &Path) -> PathBuf {
        target_dir.join(self.target.triple()).join("debug").join("conch-server")
    }
}

/// Whether `value` is one of Zed's off values (`false`, `no`, `off`, `0`),
/// which keep whatever binary the host already has, a dev build included,
/// and build only when there is none.
pub fn reuses_existing(value: Option<&str>) -> bool {
    matches!(value, Some("false" | "no" | "off" | "0"))
}

/// Decide whether to build conch-server from source for `target`.
///
/// `value` is `HUT_BUILD_REMOTE_SERVER` (`None` when unset), `host` is
/// `Target::host()`, and `binary_exists` is whether the host already has the
/// binary this client would install. `None` means the release path.
pub fn plan(value: Option<&str>, target: Target, host: Option<Target>, binary_exists: bool) -> Option<DevBuild> {
    let value = value.filter(|v| !v.is_empty())?;
    match value {
        "never" => return None,
        _ if binary_exists && reuses_existing(Some(value)) => return None,
        _ => {}
    }
    let cargo = if host == Some(target) { Cargo::Build } else { Cargo::Zigbuild };
    Some(DevBuild { target, cargo, compress: !value.contains("nocompress") })
}
