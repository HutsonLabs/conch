// Peer version/capability handshake, and the rule for what happens when it
// fails.
//
// The peer link carries our `dispatch` frames verbatim (see the plan's keystone
// decision), so two daemons on different builds can disagree about what a
// command *means*. That is the whole reason this module exists: both sides send
// `{proto, build, caps[]}` on connect, and the intersection decides what the
// link can carry.
//
// A disagreement is reported, not worked around. An earlier design re-routed a
// skewed pair over SSH, which made a version mismatch invisible — the user's
// files moved to a different transport and a different trust model and nothing
// said so. Now the mismatch is a message naming the machine to update, which is
// the only action that actually fixes it.
//
// So `negotiate` is deliberately total in the useful direction: same `proto`
// means proceed with the *intersection* of caps (a peer that lacks `lsp/1`
// still gets files and terminals); a different `proto` is a `Mismatch`, never
// an error the user's session propagates. `Degradation` is the value that
// makes the "and then what" explicit, and `log_once` keeps a permanently
// skewed pair from writing the same line on every reconnect.

use std::collections::HashSet;
use std::sync::Mutex;

// Bumped only for a *breaking* change to what the link carries. Additive
// features get a cap string instead — that is what keeps mixed-version fleets
// working, since a cap the other side has never heard of simply drops out of
// the intersection.
//
// 2: a workspace on a paired device runs on hut-server there
// (`peer::transport`), not on `dispatch/1` frames; a device on 1 has no way
// to serve it. Since the cut-over (Phase 8) no device runs `dispatch/1`
// frames at all; the cap stays in the hello so a build from before it
// still completes the handshake, and each command it sends is answered with
// the error that says to update it (`peer::serve::dispatch_refusal`).
pub const PROTO_VERSION: u32 = 2;

/// Overrides the version this daemon reports as its own build, so a test can
/// put two daemons on this machine on different builds.
pub const APP_VERSION_ENV: &str = "HUT_APP_VERSION";

/// This build's version, as the peer handshake reports it.
pub fn app_version() -> String {
    std::env::var(APP_VERSION_ENV)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

// The one cap that is not optional: every build on protocol 2 advertises it,
// so a handshake without it is a machine this one can't talk to at all.
pub const CAP_DISPATCH: &str = "dispatch/1";
pub const CAP_FS: &str = "fs/1";
pub const CAP_PTY: &str = "pty/1";
pub const CAP_LSP: &str = "lsp/1";
pub const CAP_AGENTS: &str = "agents/1";

// Everything this build can serve to a peer. Ordering is meaningful only in
// that `negotiate` preserves it, so both sides log the same list.
pub const LOCAL_CAPS: &[&str] = &[CAP_DISPATCH, CAP_FS, CAP_PTY, CAP_LSP, CAP_AGENTS];

// The frame both sides send immediately on connect, before any dispatch traffic.
// `build` is informational — it never gates anything, it is there so the log
// line names the two versions a human has to reconcile.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PeerHello {
    pub proto: u32,
    pub build: String,
    pub caps: Vec<String>,
}

impl PeerHello {
    // What we send. `hostname` is deliberately absent: identity is the pinned
    // fingerprint, and a name here would only invite trusting it.
    pub fn local() -> Self {
        PeerHello {
            proto: PROTO_VERSION,
            build: app_version(),
            caps: LOCAL_CAPS.iter().map(|c| c.to_string()).collect(),
        }
    }
}

// A successful handshake: the agreed proto and the caps *both* sides have.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Negotiated {
    pub proto: u32,
    pub caps: Vec<String>,
    pub peer_build: String,
}

impl Negotiated {
    // Callers gate optional features on this rather than on version strings, so
    // a backport or a fork can advertise a cap without lying about its build.
    pub fn has(&self, cap: &str) -> bool {
        self.caps.iter().any(|c| c == cap)
    }
}

// An incompatible handshake. Carries both sides' numbers because the only
// useful action a human can take is "upgrade the older one", and that requires
// knowing which is older.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mismatch {
    pub local_proto: u32,
    pub remote_proto: u32,
    pub local_build: String,
    pub remote_build: String,
}

impl Mismatch {
    // The single sentence shown in the peer status row and written to the log.
    pub fn reason(&self) -> String {
        let older = if self.local_proto > self.remote_proto {
            format!("remote ({})", self.remote_build)
        } else {
            format!("local ({})", self.local_build)
        };
        format!(
            "peer protocol {} vs {} — update {} before these two can work together",
            self.local_proto, self.remote_proto, older
        )
    }
}

// Same proto → proceed on the intersection; different proto → `Mismatch`.
// Intersection is computed in *local* cap order and deduplicated so both ends
// derive an identical list from mirrored inputs (each side calls this with its
// own hello as `local`), which keeps the two logs comparable.
pub fn negotiate(local: &PeerHello, remote: &PeerHello) -> Result<Negotiated, Mismatch> {
    if local.proto != remote.proto {
        return Err(Mismatch {
            local_proto: local.proto,
            remote_proto: remote.proto,
            local_build: local.build.clone(),
            remote_build: remote.build.clone(),
        });
    }
    let theirs: HashSet<&str> = remote.caps.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let caps = local
        .caps
        .iter()
        .filter(|c| theirs.contains(c.as_str()))
        .filter(|c| seen.insert(c.as_str()))
        .cloned()
        .collect();
    Ok(Negotiated {
        proto: local.proto,
        caps,
        peer_build: remote.build.clone(),
    })
}

/// The cap a command needs beyond bare frame forwarding, by family prefix.
///
/// Only the families with a cap string are gated; everything else (`git_*`,
/// `sessions_*`, `content_search`, …) rides on `dispatch/1` alone, which the
/// handshake already refused to proceed without. The gate exists so a peer
/// that dropped a cap fails at forward time, with a message naming the version
/// to update — not three frames into a session, where the same mismatch
/// surfaces as whatever the remote happened to say.
pub fn required_cap(cmd: &str) -> Option<&'static str> {
    // Longest-prefix concerns don't arise: no gated family's prefix is a
    // prefix of another's.
    for (prefix, cap) in [
        ("fs_", CAP_FS),
        ("pty_", CAP_PTY),
        ("lsp_", CAP_LSP),
        ("agent_", CAP_AGENTS),
        ("agents_", CAP_AGENTS),
    ] {
        if cmd.starts_with(prefix) {
            return Some(cap);
        }
    }
    None
}

// What the connection actually does after the handshake. A bool would not
// survive contact with the status UI — the user is entitled to know *why* a
// paired device is not usable right now, since the two reasons ("it is asleep"
// and "it is on an older build") have completely different fixes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Degradation {
    Full,
    Unavailable { reason: String },
}

impl Degradation {
    // Decide from a negotiation result. A proto mismatch is unusable, and so is
    // a successful negotiation that lost `dispatch/1`: an intersection with no
    // frame forwarding cannot carry a single command, so calling it Full would
    // only move the failure to the first fs_list.
    pub fn from_negotiation(result: &Result<Negotiated, Mismatch>) -> Self {
        match result {
            Err(m) => Degradation::Unavailable { reason: m.reason() },
            Ok(n) if !n.has(CAP_DISPATCH) => Degradation::Unavailable {
                reason: format!(
                    "the paired device is on {} and cannot run commands for this one — update it",
                    n.peer_build
                ),
            },
            Ok(_) => Degradation::Full,
        }
    }

    pub fn is_full(&self) -> bool {
        matches!(self, Degradation::Full)
    }

    // None when Full, so callers can `if let Some(r) = d.reason()` for the
    // status row without matching.
    pub fn reason(&self) -> Option<&str> {
        match self {
            Degradation::Full => None,
            Degradation::Unavailable { reason } => Some(reason),
        }
    }
}

// Peers that reconnect (sleep/wake, network flap) re-handshake, and a
// permanently skewed pair would otherwise print the same line every few
// seconds forever. Keyed by peer fingerprint + reason, so a *different*
// degradation on the same peer still gets said once.
static ANNOUNCED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

// Log a degradation at most once per (peer, reason). Returns whether it
// actually logged, which is what the caller uses to decide whether to also
// raise it in the UI.
pub fn log_once(peer_fingerprint: &str, degradation: &Degradation) -> bool {
    let Some(reason) = degradation.reason() else {
        return false;
    };
    let key = format!("{peer_fingerprint}|{reason}");
    let fresh = {
        let mut guard = ANNOUNCED.lock().unwrap_or_else(|e| e.into_inner());
        guard.get_or_insert_with(HashSet::new).insert(key)
    };
    if fresh {
        eprintln!("peer: {peer_fingerprint}: {reason}");
    }
    fresh
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello(proto: u32, build: &str, caps: &[&str]) -> PeerHello {
        PeerHello {
            proto,
            build: build.to_string(),
            caps: caps.iter().map(|c| c.to_string()).collect(),
        }
    }

    #[test]
    fn identical_builds_negotiate_every_cap() {
        let local = PeerHello::local();
        let n = negotiate(&local, &local.clone()).expect("same build must negotiate");
        assert_eq!(n.proto, PROTO_VERSION);
        assert_eq!(n.caps, local.caps);
        assert!(n.has(CAP_DISPATCH));
        assert!(Degradation::from_negotiation(&Ok(n)).is_full());
    }

    // The point of cap strings: an older peer that never heard of lsp/1 keeps
    // files and terminals instead of losing the whole link.
    #[test]
    fn partial_overlap_keeps_the_shared_caps() {
        let local = hello(1, "26.9.0", &[CAP_DISPATCH, CAP_FS, CAP_PTY, CAP_LSP]);
        let remote = hello(1, "26.8.0", &[CAP_PTY, CAP_DISPATCH, CAP_FS]);
        let n = negotiate(&local, &remote).expect("same proto must negotiate");
        // Local order, not remote order, so both sides log the same list.
        assert_eq!(n.caps, vec![CAP_DISPATCH, CAP_FS, CAP_PTY]);
        assert!(!n.has(CAP_LSP));
        assert_eq!(n.peer_build, "26.8.0");
    }

    #[test]
    fn duplicate_caps_are_collapsed() {
        let local = hello(1, "a", &[CAP_FS, CAP_FS, CAP_DISPATCH]);
        let remote = hello(1, "b", &[CAP_FS, CAP_DISPATCH]);
        let n = negotiate(&local, &remote).unwrap();
        assert_eq!(n.caps, vec![CAP_FS, CAP_DISPATCH]);
    }

    #[test]
    fn a_proto_mismatch_is_never_a_hard_error() {
        let local = hello(2, "26.9.0", &[CAP_DISPATCH]);
        let remote = hello(1, "26.8.0", &[CAP_DISPATCH]);
        let m = negotiate(&local, &remote).expect_err("differing proto must not negotiate");
        assert_eq!((m.local_proto, m.remote_proto), (2, 1));
        let d = Degradation::from_negotiation(&Err(m));
        assert!(!d.is_full());
        let reason = d.reason().expect("an unusable link must explain itself");
        // The reason has to name the older side, or the user is left staring at
        // an unusable device with no action to take.
        assert!(reason.contains("remote (26.8.0)"), "{reason}");
        assert!(reason.contains("update"), "{reason}");
    }

    #[test]
    fn the_older_side_named_is_whichever_is_actually_older() {
        let m = negotiate(&hello(1, "26.8.0", &[]), &hello(2, "26.9.0", &[]))
            .expect_err("differing proto must not negotiate");
        assert!(m.reason().contains("local (26.8.0)"), "{}", m.reason());
    }

    // An intersection without frame forwarding is not a working peer link, so
    // it must be caught at handshake time rather than at the first command.
    #[test]
    fn losing_the_dispatch_cap_degrades_even_on_a_matching_proto() {
        let n = negotiate(
            &hello(1, "26.9.0", &[CAP_DISPATCH, CAP_FS]),
            &hello(1, "26.9.0-fork", &[CAP_FS]),
        )
        .unwrap();
        let d = Degradation::from_negotiation(&Ok(n));
        assert!(!d.is_full());
        // The reason is written for the person who has to fix it, so it names
        // the build to update rather than the cap string that went missing.
        let reason = d.reason().unwrap();
        assert!(reason.contains("26.9.0-fork"), "{reason}");
        assert!(reason.contains("update"), "{reason}");
    }

    // The gate maps command *families*, and only the families that have a cap
    // string at all — an unknown command still needs dispatch/1 and nothing
    // else, or a new command added on one side would refuse to forward until
    // both fleets upgrade, recreating the atomic-upgrade problem caps exist to
    // avoid.
    #[test]
    fn commands_map_to_the_cap_of_their_family_or_to_none() {
        assert_eq!(required_cap("fs_list"), Some(CAP_FS));
        assert_eq!(required_cap("fs_write_text"), Some(CAP_FS));
        assert_eq!(required_cap("pty_spawn"), Some(CAP_PTY));
        assert_eq!(required_cap("lsp_definition"), Some(CAP_LSP));
        assert_eq!(required_cap("agent_spawn"), Some(CAP_AGENTS));
        assert_eq!(required_cap("agents_list"), Some(CAP_AGENTS));
        for ungated in ["git_status", "content_search", "sessions_list", "workspace_load", "never_heard_of_it"] {
            assert_eq!(required_cap(ungated), None, "{ungated} needs only dispatch/1");
        }
    }

    /// E7.5: moving peers onto hut-server is a breaking change to what the
    /// link carries, so the protocol number moves with it.
    #[test]
    fn the_peer_protocol_is_version_2() {
        assert_eq!(PROTO_VERSION, 2);
        assert_eq!(PeerHello::local().proto, 2);
    }

    /// E7.5: a device still speaking the `dispatch/1`-only protocol 1 can't
    /// serve this one, and the user is told which machine to update.
    #[test]
    fn a_v1_peer_is_reported_as_needing_an_update() {
        let v1 = hello(1, "26.8.54", LOCAL_CAPS);
        let m = negotiate(&PeerHello::local(), &v1).expect_err("a v1 peer must not negotiate");
        assert_eq!((m.local_proto, m.remote_proto), (2, 1));
        let d = Degradation::from_negotiation(&Err(m));
        let reason = d.reason().expect("an unusable link explains itself");
        assert!(reason.contains("remote (26.8.54)"), "names the older device: {reason}");
        assert!(reason.contains("update"), "{reason}");
    }

    #[test]
    fn a_repeated_degradation_is_announced_once_per_peer_and_reason() {
        let d = Degradation::Unavailable {
            reason: "test reason A".into(),
        };
        let other = Degradation::Unavailable {
            reason: "test reason B".into(),
        };
        assert!(log_once("fp-once-test", &d));
        assert!(!log_once("fp-once-test", &d), "reconnects must stay quiet");
        // A different peer, or a different cause, is still worth saying.
        assert!(log_once("fp-other-test", &d));
        assert!(log_once("fp-once-test", &other));
        assert!(!log_once("fp-once-test", &Degradation::Full));
    }
}
