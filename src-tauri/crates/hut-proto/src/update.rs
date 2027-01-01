// The `update` capability's message: the app on a Mac has This Mac's own
// conch-server (docs/this-mac.md) replace itself with the release the app
// belongs to. Nobody else can install there: no SSH reaches This Mac.
//
// - `server.update{version, channel, sha256, binary_sha256}`: the release
//   wanted and the hashes the app's manifest (manifest.rs) has for it. The
//   server builds the download's address itself (install.rs), so what is asked
//   for can only ever be a Conch release, and runs nothing whose bytes don't
//   have both hashes. Answered `{version, restarting}` once the new server is
//   in place; then the old one exits and launchd starts the new one. On any
//   error nothing has changed and the old one serves on.
//
// Only a conch-server that launchd runs as This Mac's advertises `update`.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use crate::install::{compare_versions, Channel, Target};
use crate::manifest::{is_sha256_hex, Manifest};

/// The request's name, as `caps::update_requests` lists it.
pub const UPDATE: &str = "server.update";

/// `server.update`'s args.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub version: String,
    /// `stable` or `nightly`.
    pub channel: String,
    /// SHA-256 of the release asset (the `.gz`), lowercase hex.
    pub sha256: String,
    /// SHA-256 of the binary inside it.
    pub binary_sha256: String,
}

/// `server.update`'s reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reply {
    /// The version that serves from now on.
    pub version: String,
    /// The server is about to exit for it. False: it already was this version.
    pub restarting: bool,
}

/// What a checked request asks of a server at `current`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wanted {
    /// It is that version already.
    Current,
    /// A newer release, on this channel.
    Newer(Channel),
}

impl Request {
    /// The request for `manifest`'s own release, on a Mac.
    pub fn for_mac(manifest: &Manifest) -> Option<Request> {
        let asset = manifest.asset(Target::Aarch64Darwin)?;
        Some(Request {
            version: manifest.version.clone(),
            channel: manifest.channel.as_str().into(),
            sha256: asset.sha256.clone(),
            binary_sha256: asset.binary_sha256.clone(),
        })
    }

    /// Check every field, and that this is no step back from `current`.
    pub fn check(&self, current: &str) -> Result<Wanted, String> {
        if !is_release_version(&self.version) {
            return Err(format!("{:?} is not a release version", self.version));
        }
        let channel = match self.channel.as_str() {
            "stable" => Channel::Stable,
            "nightly" => Channel::Nightly,
            other => return Err(format!("unknown channel {other:?}")),
        };
        if !is_sha256_hex(&self.sha256) || !is_sha256_hex(&self.binary_sha256) {
            return Err("the release's hashes are not SHA-256".into());
        }
        match compare_versions(&self.version, current) {
            Some(Ordering::Greater) => Ok(Wanted::Newer(channel)),
            Some(Ordering::Equal) => Ok(Wanted::Current),
            Some(Ordering::Less) => Err(format!("{} is older than the {current} running here", self.version)),
            None => Err(format!("the version running here, {current}, is not a release")),
        }
    }
}

/// `261229.2221.363`: three numbers, and nothing that could mean anything
/// in a path or an address.
fn is_release_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| (1..=9).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(version: &str) -> Request {
        Request { version: version.into(), channel: "stable".into(), sha256: "a".repeat(64), binary_sha256: "0".repeat(64) }
    }

    #[test]
    fn only_a_newer_release_is_wanted() {
        let current = "261229.2221.363";
        assert_eq!(request("261231.100.364").check(current), Ok(Wanted::Newer(Channel::Stable)));
        // Numbers, not text: 30 is after 3.
        assert_eq!(request("261230.3.1").check("261230.3.0"), Ok(Wanted::Newer(Channel::Stable)));
        assert_eq!(request("261230.30.1").check("261230.3.2"), Ok(Wanted::Newer(Channel::Stable)));
        assert_eq!(request(current).check(current), Ok(Wanted::Current));
        assert!(request("261229.2105.359").check(current).unwrap_err().contains("older than"));
        assert!(request("261231.1.1").check("dev").is_err());
    }

    #[test]
    fn nothing_but_a_release_version_reaches_an_address_or_a_path() {
        for bad in ["", "1.2", "1.2.3.4", "1.2.x", "1.2.3/..", "../1.2.3", "1.2.3 ", "1..3", "+1.2.3", "1.2.3-rc1", "1234567890.1.1", "１.2.3"] {
            assert!(request(bad).check("0.0.1").unwrap_err().contains("not a release version"), "{bad:?}");
        }
        assert!(Request { channel: "beta".into(), ..request("1.2.3") }.check("0.0.1").is_err());
        for hash in ["", "abc", &"A".repeat(64), &"g".repeat(64)] {
            assert!(Request { sha256: hash.into(), ..request("1.2.3") }.check("0.0.1").is_err());
            assert!(Request { binary_sha256: hash.into(), ..request("1.2.3") }.check("0.0.1").is_err());
        }
    }

    #[test]
    fn the_request_is_the_manifests_mac_asset() {
        let m = crate::manifest::embedded();
        let r = Request::for_mac(m).unwrap();
        let a = m.asset(Target::Aarch64Darwin).unwrap();
        assert_eq!((&r.version, &r.sha256, &r.binary_sha256), (&m.version, &a.sha256, &a.binary_sha256));
        assert!(matches!(r.check("0.0.1"), Ok(Wanted::Newer(_))));
    }
}
