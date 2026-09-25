// On-peer install: the paired device runs the CLIENT's exact hut-server
// (docs/plans/remote-server.md, T7.2/E7.2 and T7.4a/E7.4a).
//
// Zed's exact-version rule, applied to peers: a client asking for a
// workspace sends its version, its channel and its manifest. If the device
// lacks `~/.hut_server/hut-server-{channel}-{version}`, it downloads that
// release asset itself, verifies it against the manifest the client sent
// (not its own: the device may be on another build), and installs it
// atomically; if the device can't reach the release host, the client
// uploads its cached copy over the link instead. Build skew between two
// paired devices is harmless, and "update the older machine" is gone.
//
// The version names a file on this machine and comes from another one, so
// it is checked before it is used as one.

use hut_proto::install::Channel;
use hut_proto::RemoteError;

/// `hut-server-{channel}-{version}`, for a version a client sent: refused
/// (as a protocol violation) when it could name anything but a file in the
/// server dir.
pub fn checked_binary_name(channel: Channel, version: &str) -> Result<String, RemoteError> {
    let _ = (channel, version);
    todo!("E7.2: checked_binary_name")
}

#[cfg(test)]
mod tests {
    use super::*;
    use hut_proto::Kind;

    #[test]
    fn a_release_version_names_the_binary() {
        assert_eq!(checked_binary_name(Channel::Stable, "26.9.10").unwrap(), "hut-server-stable-26.9.10");
        assert_eq!(checked_binary_name(Channel::Nightly, "26.9.10").unwrap(), "hut-server-nightly-26.9.10");
    }

    /// The client picks the version, so a version that walks out of the
    /// server dir, or names nothing, is refused rather than joined onto a
    /// path.
    #[test]
    fn a_version_that_is_not_a_plain_name_is_refused() {
        for bad in ["", "../../.ssh/authorized_keys", "26.9.10/../x", "/etc/passwd", "26.9.10\0", ".."] {
            let err = checked_binary_name(Channel::Stable, bad).expect_err(bad);
            assert_eq!(err.kind, Kind::Bug, "a malformed version is a protocol violation: {bad:?} {err:?}");
        }
    }
}
