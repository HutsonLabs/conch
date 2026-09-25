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

use crate::install::{Channel, Target};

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

impl Manifest {
    /// The asset for `target`, if the manifest lists it.
    pub fn asset(&self, target: Target) -> Option<&Asset> {
        let _ = target;
        todo!()
    }
}

/// `hut-server-{channel}-{version}-{target}.gz`: the release asset's name.
pub fn asset_name(channel: Channel, version: &str, target: Target) -> String {
    let _ = (channel, version, target);
    todo!()
}

/// Parse and validate a manifest: every target exactly once, names that
/// follow [`asset_name`], and well-formed hashes.
pub fn parse(json: &str) -> Result<Manifest, String> {
    let _ = json;
    todo!()
}

/// The manifest compiled into this build.
pub fn embedded() -> &'static Manifest {
    let _ = include_str!("../../../hut-server-manifest.json");
    todo!()
}
