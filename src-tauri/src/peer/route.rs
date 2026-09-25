// Peer RPC identity and the rules both ends of a peer link share: the pinned
// mTLS configs (`client_tls`, `server_tls`), the hellos and their check
// (`local_hello`, `check_hello`), and what a device's events may say here
// (`relay_target`). The client half of a link is `peer::transport`, the
// device half web/mod.rs and `peer::serve`.
//
// This module used to be the client of `dispatch/1`, pooling a connection
// per paired device and shipping whole invoke frames over it. That bridge is
// gone (Phase 8): a device's workspace is reached through its hut-server
// session, and what the paired-devices pane says about a device comes from
// that session (`peer::commands`).
//
// Failure is a failure. An earlier design re-routed a dead or version-skewed
// peer over the SSH connection it was paired from, which quietly moved the
// user's files onto a different transport and a different trust model without
// saying so. A peer link is the feature; SSH is a separate feature. So a peer
// that cannot be reached, or whose daemon speaks a protocol this one does
// not, is a plain error naming the fix ("the device is offline", "update the
// older machine"). Nothing substitutes itself.

use std::sync::Arc;

use serde_json::{json, Value};

use crate::peer::caps::{negotiate, Degradation, Negotiated, PeerHello};
use crate::peer::identity::load_or_create;
use crate::peer::store::PairingStore;

/// The path the peer server (web/mod.rs) mounts its WebSocket on.
pub const PEER_WS_PATH: &str = "/peer/ws";

/// What a peer's event bus is allowed to say on ours, as the name to raise
/// it under here: the same name means verbatim, a different one means
/// re-labelled and tagged with the device it describes. The hut-server link
/// applies it to everything a device sends (`peer::relay`).
///
/// An event bus is a machine describing *itself*, and most of those
/// sentences are false when repeated by someone else. The sharpest case: a
/// peer's `anchors://changed` carries that machine's whole workspace
/// document, and the frontend's adopter keys on rev+epoch, so a peer's doc
/// would be adopted as OUR workspace list.
///
/// So: an allowlist, because a denylist means every event added later leaks by
/// default. Four families cross verbatim, all keyed by an id or path that the
/// *asking* side minted, so a foreign one is ignored rather than misread:
///
///   pty://    terminal output and exit, for shells we spawned over there
///   lsp://    diagnostics and edits for files we opened over there
///   fs://     watch notifications for a tree we are showing
///   git://    status for a workspace we are showing
///
/// One event crosses re-labelled: the peer's workspace document, as
/// `peer://anchors` tagged with which device it describes. That is the sync
/// feed, and tagging is what keeps it from being mistaken for our own.
/// Everything else — pairing state, update checks, that machine's SSH pool,
/// its agent announcements — stops there.
pub(crate) fn relay_target(event: &str) -> Option<&str> {
    const VERBATIM: [&str; 4] = ["pty://", "lsp://", "fs://", "git://"];
    if VERBATIM.iter().any(|p| event.starts_with(p)) {
        return Some(event);
    }
    (event == "anchors://changed").then_some(PEER_ANCHORS_EVENT)
}

/// A paired device's workspace document, tagged with whose it is. The frontend
/// mirrors the local workspaces it names as workspaces *on that device*.
pub use crate::peer::relay::PEER_ANCHORS_EVENT;

// --- identity + handshake ---------------------------------------------------
//
// Every assumption about the identity/caps modules is funnelled through the
// three helpers below, so a signature that lands differently is a one-line fix
// here instead of a sweep through the transport code.

/// Our device fingerprint — the identity a peer pins us by.
pub(crate) fn local_fingerprint() -> Result<String, String> {
    Ok(load_or_create()?.fingerprint().to_string())
}

/// The mTLS config for dialing one specific peer: our device cert, and exactly
/// one pinned fingerprint — this peer's. Pinning the whole store here would
/// mean any paired machine could answer for any other.
pub(crate) fn client_tls(fingerprint: &str) -> Result<Arc<tokio_rustls::rustls::ClientConfig>, String> {
    let id = load_or_create()?;
    Ok(Arc::new(crate::peer::tls::client_config(&id, &[fingerprint.to_string()])?))
}

/// The mTLS config for *accepting* peers, shared by the peer RPC listener
/// (web/mod.rs) and the workspace sync port (workspace.rs) so there is one
/// definition of "who may connect": every fingerprint in the pairings store.
/// `Err` when we have no identity or no pairings yet — that is an unpaired
/// install's ordinary state, and both callers read it as "no peer surface",
/// not as a fault.
pub(crate) fn server_tls() -> Result<Arc<tokio_rustls::rustls::ServerConfig>, String> {
    let pinned = PairingStore::load()?.fingerprints()?;
    if pinned.is_empty() {
        return Err("no paired devices".into());
    }
    let id = load_or_create()?;
    Ok(Arc::new(crate::peer::tls::server_config(&id, &pinned)?))
}

/// The hello both halves of the connection open with: who we are, plus the
/// `{proto, build, caps[]}` the capability negotiation runs on.
pub(crate) fn local_hello() -> Result<Value, String> {
    Ok(json!({
        "type": "hello",
        "fingerprint": local_fingerprint()?,
        "hello": PeerHello::local(),
    }))
}

/// Validate the other side's hello: who it claims to be, and whether we can
/// speak to it at all. An unusable handshake comes back as a plain reason
/// string — the dialing side turns that into a degradation, the accepting side
/// into a refused connection — and `caps::log_once` has already said it once.
pub(crate) fn check_hello(frame: &Value) -> Result<(String, Negotiated), String> {
    if frame.get("type").and_then(|t| t.as_str()) != Some("hello") {
        return Err("peer did not open with a hello frame".into());
    }
    let fingerprint = frame
        .get("fingerprint")
        .and_then(|f| f.as_str())
        .ok_or("peer hello carries no fingerprint")?
        .to_string();
    let theirs: PeerHello =
        serde_json::from_value(frame.get("hello").cloned().unwrap_or(Value::Null))
            .map_err(|e| format!("peer hello is unreadable: {e}"))?;
    let negotiated = negotiate(&PeerHello::local(), &theirs);
    // `from_negotiation` is what decides this, not the Ok/Err alone: a
    // successful negotiation that lost `dispatch/1` cannot carry a single
    // command, and calling that a working link would only move the failure to
    // the first fs_list.
    let degradation = Degradation::from_negotiation(&negotiated);
    if let Some(reason) = degradation.reason() {
        let reason = reason.to_string();
        crate::peer::caps::log_once(&fingerprint, &degradation);
        return Err(reason);
    }
    negotiated.map_err(|m| m.reason()).map(|n| (fingerprint, n))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A hello that isn't one must be refused before any command rides the
    /// socket — the version-skew guard is worthless if a garbage greeting
    /// counts as agreement.
    #[test]
    fn a_malformed_greeting_is_refused() {
        assert!(check_hello(&json!({ "type": "invoke" })).is_err());
        assert!(check_hello(&json!({ "type": "hello" })).is_err(), "no fingerprint");
    }

    /// The event filter is a security boundary, not a tidiness one: a peer's
    /// `anchors://changed` carries its whole workspace document, and the
    /// frontend's adopter would take it for ours.
    #[test]
    fn a_peers_workspace_document_never_arrives_as_our_own() {
        assert_eq!(relay_target("anchors://changed"), Some(PEER_ANCHORS_EVENT));
        // Device-local state, all of it false when said by another machine.
        for blocked in [
            "peer://changed",
            "peer://offer",
            "peer://armed",
            "update://available",
            "announce://event",
            "ssh://state",
            "workspace://changed",
            "worktree://changed",
            "file://open",
        ] {
            assert_eq!(relay_target(blocked), None, "{blocked} must not cross");
        }
        // And the ones that must, or a remote shell would never print.
        for allowed in [
            "pty://output/t1",
            "pty://exit/t1",
            "lsp://diagnostics",
            "fs://changed",
            "git://status",
        ] {
            assert_eq!(relay_target(allowed), Some(allowed), "{allowed} must cross");
        }
    }
}
