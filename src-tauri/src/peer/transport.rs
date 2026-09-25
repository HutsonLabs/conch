// `PeerTransport`: how a paired device's workspace reaches hut-server
// (docs/plans/remote-server.md, Phase 7, T7.1/E7.1).
//
// The client half dials the paired device's daemon over the same pinned mTLS
// as `peer::route` (our device cert, exactly that peer's fingerprint pinned)
// and asks for the `hut-server` upgrade instead of `dispatch/1`. The peer
// daemon accepts the upgrade only from a paired fingerprint, installs the
// CLIENT's exact `hut-server` version if it lacks it (`peer::install`), and
// pipes the stream into a locally spawned
// `hut-server proxy --identifier peer-<clientFingerprintPrefix>/<workspace>`.
// Everything above the `Connection` is shared with `SshTransport`: the server
// can't tell which transport carried a message.
//
// The identifier's client half is derived by the PEER from the certificate
// the client proved it holds, never from anything the client says, so one
// paired device can never attach to another's daemon.

use hut_client::transport::BoxFuture;
use hut_client::{Connection, StatusSink, Transport};
use hut_proto::RemoteError;

use crate::peer::caps::Mismatch;

/// Starts `hut-server proxy` on a paired device for one workspace.
pub struct PeerTransport {
    _app: tauri::AppHandle,
    _peer_id: String,
    _workspace: String,
}

impl PeerTransport {
    /// A transport to the paired device `peer_id` (its id in our pairing
    /// store) for the workspace `workspace` on it.
    pub fn new(app: tauri::AppHandle, peer_id: String, workspace: String) -> Self {
        let _ = (app, peer_id, workspace);
        todo!("E7.1: PeerTransport::new")
    }
}

impl Transport for PeerTransport {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        let _ = (reconnect, status);
        todo!("E7.1: PeerTransport::connect")
    }
}

/// The hut-server identifier the peer daemon runs a client's workspace
/// under: `peer-<clientFingerprintPrefix>/<workspace>`, where the prefix is
/// the one the peer's pairing id for that client carries.
pub fn peer_identifier(client_fingerprint: &str, workspace: &str) -> String {
    let _ = (client_fingerprint, workspace);
    todo!("E7.1: peer_identifier")
}

/// The error a client reports when the paired device speaks another peer
/// protocol (a v1 device, E7.5): one that names the machine to update.
pub fn mismatch_error(mismatch: &Mismatch) -> RemoteError {
    let _ = mismatch;
    todo!("E7.5: mismatch_error")
}

/// The error for a paired device that can't be reached at all (asleep,
/// off, out of range): `why` is what the dial saw.
pub fn offline_error(why: &str) -> RemoteError {
    let _ = why;
    todo!("E7.3: offline_error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::caps::{negotiate, PeerHello, LOCAL_CAPS};
    use crate::peer::store::Pairing;
    use hut_proto::{Kind, Remedy, Stage};

    const FP: &str = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";

    /// The client half of the identifier is the prefix the peer's pairing
    /// id for that client carries, so the daemon a client reaches is keyed
    /// by who it proved it is.
    #[test]
    fn the_identifier_is_the_clients_pairing_id_and_the_workspace() {
        let pairing_id = Pairing::new("laptop", FP, None).id;
        assert_eq!(peer_identifier(FP, "repo"), format!("{pairing_id}/repo"));
        assert!(peer_identifier(FP, "repo").starts_with("peer-"));
    }

    /// Two spellings of one fingerprint are one client; two clients never
    /// share a daemon, and neither do two workspaces of one client.
    #[test]
    fn identifiers_are_per_client_and_per_workspace() {
        assert_eq!(peer_identifier(FP, "ws"), peer_identifier(&FP.to_lowercase().replace(':', ""), "ws"));
        let other = FP.replacen("AB", "AC", 1);
        assert_ne!(peer_identifier(FP, "ws"), peer_identifier(&other, "ws"));
        assert_ne!(peer_identifier(FP, "one"), peer_identifier(FP, "two"));
    }

    /// E7.5: a device still on peer protocol 1 is reported as the machine to
    /// update, as a structured error the incident message can show.
    #[test]
    fn a_v1_device_is_a_fixable_handshake_error_naming_the_older_side() {
        let v1 = PeerHello { proto: 1, build: "26.8.54".into(), caps: LOCAL_CAPS.iter().map(|c| c.to_string()).collect() };
        let mismatch = negotiate(&PeerHello::local(), &v1).expect_err("a v1 device must not negotiate");
        let err = mismatch_error(&mismatch);
        assert_eq!((err.stage, err.kind), (Stage::Handshake, Kind::Fixable), "{err:?}");
        assert!(!err.retryable, "retrying unchanged can't fix a version skew: {err:?}");
        assert!(err.detail.contains("26.8.54"), "names the device's build: {err:?}");
        assert!(err.detail.contains("update"), "says what to do: {err:?}");
    }

    /// A device that doesn't answer is one plain, retryable sentence, not a
    /// stack of transport errors.
    #[test]
    fn an_unreachable_device_is_transient_and_says_offline_or_asleep() {
        let err = offline_error("cannot reach 10.0.0.9:6769: Connection refused");
        assert_eq!((err.stage, err.kind, err.remedy), (Stage::Connect, Kind::Transient, Remedy::Retry), "{err:?}");
        assert!(err.retryable);
        assert!(err.detail.contains("the device is offline or asleep"), "{err:?}");
        assert!(err.tried.len() <= 1, "one reason, not a stack: {err:?}");
    }
}
