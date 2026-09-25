// What a paired device's events may say on this machine's event bus
// (docs/plans/remote-server.md, T7.4/E7.4).
//
// The allowlist `peer::route::relay_target` enforces for `dispatch/1`, kept
// for the hut-server link: a peer's events describe that machine, and most
// of them are false when repeated here. The sharpest case: a peer's
// `anchors://changed` carries its whole workspace document, and the
// frontend's adopter keys on rev+epoch, so a peer's doc would be adopted as
// OUR workspace list. So:
//
//   pty://    terminal output and exit, for shells we spawned over there
//   lsp://    diagnostics and edits for files we opened over there
//   fs://     watch notifications for a tree we are showing
//   git://    status for a workspace we are showing
//
// cross verbatim, the peer's workspace document crosses re-labelled as
// `peer://anchors` tagged with the device it describes, and everything else
// (pairing state, update checks, its SSH pool, its agent announcements)
// stops here. An allowlist, because a denylist leaks every event added later.

use serde_json::{json, Value};

/// A paired device's workspace document, tagged with whose it is.
pub const PEER_ANCHORS_EVENT: &str = "peer://anchors";

/// The event to raise here for `event` from the paired device `peer_id`,
/// with its payload: the same name and payload for the verbatim families,
/// `peer://anchors` with `{peerId, doc}` for the device's workspace
/// document, and `None` for everything else.
pub fn relay(peer_id: &str, event: &str, payload: Value) -> Option<(String, Value)> {
    match crate::peer::route::relay_target(event)? {
        name if name == event => Some((event.to_string(), payload)),
        name => Some((name.to_string(), json!({ "peerId": peer_id, "doc": payload }))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Ported from `peer::route`'s test of the same name: the filter is a
    /// security boundary, not a tidiness one.
    #[test]
    fn a_peers_workspace_document_never_arrives_as_our_own() {
        let doc = json!({ "anchors": [{ "id": "a1", "path": "/Users/them/repo" }], "rev": 7 });
        let (name, _) = relay("peer-1", "anchors://changed", doc).expect("the sync feed crosses");
        assert_eq!(name, PEER_ANCHORS_EVENT);
        // Device-local state, all of it false when said by another machine.
        for blocked in [
            "peer://changed",
            "peer://offer",
            "peer://armed",
            "peer://anchors",
            "update://available",
            "announce://event",
            "ssh://state",
            "remote://state",
            "remote://incident",
            "workspace://changed",
            "worktree://changed",
            "file://open",
            "anchors://changedX",
        ] {
            assert_eq!(relay("peer-1", blocked, json!({})), None, "{blocked} must not cross");
        }
        // And the ones that must, or a remote shell would never print.
        for allowed in ["pty://output/t1", "pty://exit/t1", "lsp://diagnostics", "fs://changed", "git://status"] {
            let payload = json!({ "gen": 1, "bytes": [104, 105] });
            assert_eq!(
                relay("peer-1", allowed, payload.clone()),
                Some((allowed.to_string(), payload)),
                "{allowed} must cross verbatim"
            );
        }
    }

    /// The re-labelled document says which device it describes, so the
    /// frontend mirrors it as that device's workspaces.
    #[test]
    fn the_anchors_document_is_tagged_with_the_device_it_describes() {
        let doc = json!({ "anchors": [], "activeAnchorId": null, "rev": 3 });
        assert_eq!(
            relay("peer-0123456789abcdef", "anchors://changed", doc.clone()),
            Some((PEER_ANCHORS_EVENT.to_string(), json!({ "peerId": "peer-0123456789abcdef", "doc": doc })))
        );
    }
}
