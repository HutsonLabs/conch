// Hello: the first envelope each way. Both sides state their protocol
// version, build, and capabilities. The protocol version must match exactly —
// the exact-version rule (the client installs the server matching its own
// build), so a mismatch means a stale daemon from another build is running.

/// This build's protocol version.
pub const PROTO_VERSION: u32 = 1;

#[derive(Clone, PartialEq, prost::Message)]
pub struct Hello {
    #[prost(uint32, tag = "1")]
    pub proto: u32,
    /// The app/server version string, e.g. `26.9.10`.
    #[prost(string, tag = "2")]
    pub build: String,
    /// Capability names (`fs`, `search`, `git`, …).
    #[prost(string, repeated, tag = "3")]
    pub caps: Vec<String>,
    /// The server's session: random per daemon process, so a client that
    /// resumes with `FlushBufferedMessages` can say which daemon it means
    /// (the flush's `session`). Empty in the client's `Hello`.
    #[prost(string, tag = "4")]
    pub session: String,
}

/// A successful handshake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Negotiated {
    /// Caps both sides support, in the client's order.
    pub caps: Vec<String>,
    /// The server's build string.
    pub server_build: String,
}

/// Protocol versions differ; `ours` is the client's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProtoMismatch {
    pub ours: u32,
    pub theirs: u32,
}

/// Check the server's hello against ours.
///
/// Only `proto` has to match: the build string may differ (a
/// `HUT_BUILD_REMOTE_SERVER` dev build reports its own), and a session with
/// no shared caps is still a session — commands needing a missing cap fail
/// individually.
pub fn negotiate(ours: &Hello, theirs: &Hello) -> Result<Negotiated, ProtoMismatch> {
    if ours.proto != theirs.proto {
        return Err(ProtoMismatch { ours: ours.proto, theirs: theirs.proto });
    }
    let caps = ours.caps.iter().filter(|c| theirs.caps.contains(c)).cloned().collect();
    Ok(Negotiated { caps, server_build: theirs.build.clone() })
}
