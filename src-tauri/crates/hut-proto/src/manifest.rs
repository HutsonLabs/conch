// The hut-server release manifest: which `.gz` asset serves each target, and
// the SHA-256 of both the asset and the binary inside it.
//
// scripts/build-hut-server.sh writes src-tauri/hut-server-manifest.json while
// cutting a release, before the app is built (docs/plans/remote-server.md,
// F2.1), and the release commit includes it. The app compiles it in here, so
// a client only ever runs a `hut-server` whose bytes it already knows. Zed
// trusts its own HTTPS host instead; we check hashes because the peer
// transport lets another device ask us to run a binary ("Deviations from
// Zed").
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
//       "name": "hut-server-stable-26.9.10-x86_64-unknown-linux-musl.gz",
//       "sha256": "<sha256 of the .gz, lowercase hex>",
//       "binary_sha256": "<sha256 of the gunzipped binary, lowercase hex>"
//     }
//   ]
// }
// ```

use crate::install::{binary_name, Channel, Target};
use crate::recovery::StepOutcome;
use serde::Deserialize;
use std::sync::OnceLock;

/// The parsed manifest for one release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    /// The release version; equals the app's `CARGO_PKG_VERSION`.
    pub version: String,
    pub channel: Channel,
    /// Exactly one entry per supported target.
    pub assets: Vec<Asset>,
}

/// One target's release asset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asset {
    pub target: Target,
    /// The asset's file name, `hut-server-{channel}-{version}-{target}.gz`.
    pub name: String,
    /// SHA-256 of the `.gz`, lowercase hex.
    pub sha256: String,
    /// SHA-256 of the decompressed binary, lowercase hex.
    pub binary_sha256: String,
}

/// Where the binary being verified came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Release,
    DevBuild { binary_sha256: String },
}

impl Manifest {
    /// The asset for `target`, if the manifest lists it.
    pub fn asset(&self, target: Target) -> Option<&Asset> {
        self.assets.iter().find(|a| a.target == target)
    }

    pub fn verify(&self, _target: Target, _source: Source, _actual_binary_sha256: &str) -> StepOutcome {
        todo!()
    }
}

/// `hut-server-{channel}-{version}-{target}.gz`: the release asset's name.
pub fn asset_name(channel: Channel, version: &str, target: Target) -> String {
    format!("{}-{}.gz", binary_name(channel, version), target.triple())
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
/// follow [`asset_name`], and well-formed hashes.
pub fn parse(json: &str) -> Result<Manifest, String> {
    let raw: RawManifest = serde_json::from_str(json).map_err(|e| format!("hut-server manifest: {e}"))?;

    let channel = match raw.channel.as_str() {
        "stable" => Channel::Stable,
        "nightly" => Channel::Nightly,
        other => return Err(format!("hut-server manifest: unknown channel {other:?}")),
    };
    if raw.version.trim().is_empty() {
        return Err("hut-server manifest: empty version".to_string());
    }

    let mut assets: Vec<Asset> = Vec::with_capacity(raw.assets.len());
    for a in raw.assets {
        let target = Target::ALL
            .into_iter()
            .find(|t| t.triple() == a.target)
            .ok_or_else(|| format!("hut-server manifest: unsupported target {:?}", a.target))?;
        if assets.iter().any(|seen| seen.target == target) {
            return Err(format!("hut-server manifest: {} listed twice", a.target));
        }
        // The installer downloads `download_url`, whose last segment is
        // `asset_name`; a name that differs would verify one file and run
        // another.
        let expected = asset_name(channel, &raw.version, target);
        if a.name != expected {
            return Err(format!("hut-server manifest: {} is named {:?}, expected {expected:?}", a.target, a.name));
        }
        for (field, hash) in [("sha256", &a.sha256), ("binary_sha256", &a.binary_sha256)] {
            if !is_sha256_hex(hash) {
                return Err(format!(
                    "hut-server manifest: {} {field} {hash:?} is not 64 lowercase hex digits",
                    a.target
                ));
            }
        }
        assets.push(Asset { target, name: a.name, sha256: a.sha256, binary_sha256: a.binary_sha256 });
    }

    if let Some(missing) = Target::ALL.into_iter().find(|t| !assets.iter().any(|a| a.target == *t)) {
        return Err(format!("hut-server manifest: no asset for {}", missing.triple()));
    }

    Ok(Manifest { version: raw.version, channel, assets })
}

/// A SHA-256 digest as `shasum` prints it: 64 lowercase hex digits.
fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The manifest compiled into this build.
///
/// Panics if the committed file is invalid: a build that can't vouch for any
/// server binary has nothing safe to fall back to, and the release tests
/// (`tests/manifest.rs`) fail on such a file before it ships.
pub fn embedded() -> &'static Manifest {
    static EMBEDDED: OnceLock<Manifest> = OnceLock::new();
    EMBEDDED.get_or_init(|| {
        parse(include_str!("../../../hut-server-manifest.json"))
            .unwrap_or_else(|e| panic!("src-tauri/hut-server-manifest.json is invalid: {e}"))
    })
}
