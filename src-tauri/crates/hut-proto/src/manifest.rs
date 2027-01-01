// The conch-server release manifest: which `.gz` asset serves each target, and
// the SHA-256 of both the asset and the binary inside it.
//
// scripts/build-conch-server.sh writes src-tauri/conch-server-manifest.json while
// cutting a release, before the app is built (docs/plans/remote-server.md,
// F2.1), and the release commit includes it. The app compiles it in here, so
// a client only ever runs a `conch-server` whose bytes it already knows. Zed
// trusts its own HTTPS host instead; we check hashes as well ("Deviations
// from Zed"). The one exception is an explicit `HUT_BUILD_REMOTE_SERVER` dev
// build (`dev_build`), which `Manifest::verify` checks against its own hash.
//
// Format:
//
// ```json
// {
//   "version": "26.9.10",
//   "channel": "stable",
//   "assets": [
//     {
//       "target": "x86_64-unknown-linux-musl",
//       "name": "conch-server-stable-26.9.10-x86_64-unknown-linux-musl.gz",
//       "sha256": "<sha256 of the .gz, lowercase hex>",
//       "binary_sha256": "<sha256 of the gunzipped binary, lowercase hex>"
//     }
//   ]
// }
// ```
//
// Releases through 26.12.15 named their assets `hut-server-…` (and the file
// `hut-server-manifest.json`). A manifest naming either is valid, and the
// installer downloads the name the manifest gives (`Asset::name`): those
// releases' assets are never renamed or deleted.

use crate::install::{binary_name, legacy_binary_name, Channel, Target};
use crate::recovery::StepOutcome;
use serde::Deserialize;
use std::sync::OnceLock;

/// The parsed manifest for one release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    /// The release version; equals the app's `CARGO_PKG_VERSION`.
    pub version: String,
    /// The channel this build installs from. The installer must take its
    /// channel from here (`embedded().channel`), never hard-code one: the
    /// binary name and download URL are only right for the channel whose
    /// assets were built and hashed.
    pub channel: Channel,
    /// Exactly one entry per supported target.
    pub assets: Vec<Asset>,
}

/// One target's release asset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asset {
    pub target: Target,
    /// The asset's file name, `conch-server-{channel}-{version}-{target}.gz`
    /// (`hut-server-…` for releases through 26.12.15).
    pub name: String,
    /// SHA-256 of the `.gz`, lowercase hex.
    pub sha256: String,
    /// SHA-256 of the decompressed binary, lowercase hex.
    pub binary_sha256: String,
}

/// Where the binary being verified came from, which decides the hash it
/// must have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// A release asset: its hash must be the manifest's.
    Release,
    /// A `HUT_BUILD_REMOTE_SERVER` build (`dev_build`), which no manifest
    /// lists. It is checked against the hash of the file the client built,
    /// so the manifest is skipped but a damaged upload is not.
    DevBuild { binary_sha256: String },
}

impl Manifest {
    /// The asset for `target`, if the manifest lists it.
    pub fn asset(&self, target: Target) -> Option<&Asset> {
        self.assets.iter().find(|a| a.target == target)
    }

    /// Check an installed binary's SHA-256 (`actual_binary_sha256`, lowercase
    /// hex) for `target`. The result feeds `recovery::InstallRecovery`, which
    /// reinstalls once on a mismatch.
    ///
    /// Only an explicit dev override gets past the manifest: without it, any
    /// hash the manifest doesn't list for `target` is refused.
    pub fn verify(&self, target: Target, source: Source, actual_binary_sha256: &str) -> StepOutcome {
        let expected = match source {
            Source::Release => match self.asset(target) {
                Some(asset) => asset.binary_sha256.clone(),
                None => format!("a manifest entry for {}", target.triple()),
            },
            Source::DevBuild { binary_sha256 } => binary_sha256,
        };
        if expected == actual_binary_sha256 {
            StepOutcome::Ok
        } else {
            StepOutcome::VerifyMismatch { expected, actual: actual_binary_sha256.to_string() }
        }
    }
}

/// `conch-server-{channel}-{version}-{target}.gz`: the release asset's name.
pub fn asset_name(channel: Channel, version: &str, target: Target) -> String {
    format!("{}-{}.gz", binary_name(channel, version), target.triple())
}

/// `hut-server-{channel}-{version}-{target}.gz`: what releases through
/// 26.12.15 named it.
pub fn legacy_asset_name(channel: Channel, version: &str, target: Target) -> String {
    format!("{}-{}.gz", legacy_binary_name(channel, version), target.triple())
}

/// The file as written, before validation.
#[derive(Deserialize)]
struct RawManifest {
    version: String,
    channel: String,
    assets: Vec<RawAsset>,
}

#[derive(Deserialize)]
struct RawAsset {
    target: String,
    name: String,
    sha256: String,
    binary_sha256: String,
}

/// Parse and validate a manifest: every target exactly once, names that
/// follow [`asset_name`] (or [`legacy_asset_name`]), and well-formed hashes.
pub fn parse(json: &str) -> Result<Manifest, String> {
    let raw: RawManifest = serde_json::from_str(json).map_err(|e| format!("conch-server manifest: {e}"))?;

    let channel = match raw.channel.as_str() {
        "stable" => Channel::Stable,
        "nightly" => Channel::Nightly,
        other => return Err(format!("conch-server manifest: unknown channel {other:?}")),
    };
    if raw.version.trim().is_empty() {
        return Err("conch-server manifest: empty version".to_string());
    }

    let mut assets: Vec<Asset> = Vec::with_capacity(raw.assets.len());
    for a in raw.assets {
        let target = Target::ALL
            .into_iter()
            .find(|t| t.triple() == a.target)
            .ok_or_else(|| format!("conch-server manifest: unsupported target {:?}", a.target))?;
        if assets.iter().any(|seen| seen.target == target) {
            return Err(format!("conch-server manifest: {} listed twice", a.target));
        }
        // The installer downloads `download_url`, whose last segment is
        // `asset_name`; a name that differs would verify one file and run
        // another.
        let expected = asset_name(channel, &raw.version, target);
        if a.name != expected && a.name != legacy_asset_name(channel, &raw.version, target) {
            return Err(format!("conch-server manifest: {} is named {:?}, expected {expected:?}", a.target, a.name));
        }
        for (field, hash) in [("sha256", &a.sha256), ("binary_sha256", &a.binary_sha256)] {
            if !is_sha256_hex(hash) {
                return Err(format!(
                    "conch-server manifest: {} {field} {hash:?} is not 64 lowercase hex digits",
                    a.target
                ));
            }
        }
        assets.push(Asset { target, name: a.name, sha256: a.sha256, binary_sha256: a.binary_sha256 });
    }

    if let Some(missing) = Target::ALL.into_iter().find(|t| !assets.iter().any(|a| a.target == *t)) {
        return Err(format!("conch-server manifest: no asset for {}", missing.triple()));
    }

    Ok(Manifest { version: raw.version, channel, assets })
}

/// A SHA-256 digest as `shasum` prints it: 64 lowercase hex digits.
pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The manifest compiled into this build. Its `channel` is the install
/// channel for `install::plan_install`, `binary_name` and `download_url`: a
/// nightly-built app has a nightly manifest and must ask for nightly assets.
///
/// Panics if the committed file is invalid: a build that can't vouch for any
/// server binary has nothing safe to fall back to, and the release tests
/// (`tests/manifest.rs`) fail on such a file before it ships.
pub fn embedded() -> &'static Manifest {
    static EMBEDDED: OnceLock<Manifest> = OnceLock::new();
    EMBEDDED.get_or_init(|| {
        parse(include_str!("../../../conch-server-manifest.json"))
            .unwrap_or_else(|e| panic!("src-tauri/conch-server-manifest.json is invalid: {e}"))
    })
}
