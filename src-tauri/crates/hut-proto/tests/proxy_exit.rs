//! T2.10: proxy exit codes per failure class, and the `RemoteError` the
//! client maps each one to (docs/plans/remote-server.md, Phase 2, T2.10:
//! "the proxy exits with distinct codes per failure class, which the client
//! maps to `RemoteError`").
//!
//! Zed parity: `zed_parity::proxy_reconnect` — "`--reconnect` ... errors if
//! none is running", with Zed's own code 90 (`ProxyLaunchError::ServerNotRunning`).
//!
//! The conch-server lifecycle tests (crates/conch-server/tests/proxy.rs) check
//! that the binary really exits with these codes; this file pins the table.

use hut_proto::proxy_exit::{remote_error_for_exit, ProxyExit};
use hut_proto::{Kind, Remedy, Stage};

const ALL: [ProxyExit; 8] = [
    ProxyExit::Forwarding,
    ProxyExit::ServerNotRunning,
    ProxyExit::SpawnTimeout,
    ProxyExit::SpawnFailed,
    ProxyExit::StateDir,
    ProxyExit::KillFailed,
    ProxyExit::Superseded,
    ProxyExit::Panicked,
];

mod zed_parity {
    use super::*;

    #[test]
    fn proxy_reconnect() {
        assert_eq!(ProxyExit::ServerNotRunning.code(), 90, "Zed's ProxyLaunchError code");
        assert_eq!(ProxyExit::Forwarding.code(), 1, "Zed exits 1 for every other failure");
        assert_eq!(ProxyExit::from_code(90), Some(ProxyExit::ServerNotRunning));
    }
}

#[test]
fn every_failure_class_has_its_own_code_and_round_trips() {
    let mut codes: Vec<i32> = ALL.iter().map(|e| e.code()).collect();
    codes.sort();
    codes.dedup();
    assert_eq!(codes.len(), ALL.len(), "codes must be distinct");
    for e in ALL {
        assert_ne!(e.code(), 0);
        assert!(e.code() < 128, "{e:?}: >128 reads as killed-by-signal");
        assert_eq!(ProxyExit::from_code(e.code()), Some(e));
    }
}

#[test]
fn success_and_unused_codes_are_not_failure_classes() {
    for code in [0, 2, 64, 89, 96, 100, 127, 128, 137, 255, -1] {
        assert_eq!(ProxyExit::from_code(code), None, "code {code}");
    }
}

/// The client-facing mapping. Stage says where it failed; kind decides
/// whether the client retries on its own; remedy is the button.
#[test]
fn each_class_maps_to_its_remote_error() {
    let table = [
        // A live daemon but a broken relay: reattach.
        (ProxyExit::Forwarding, Stage::Session, Kind::Transient, Remedy::Retry),
        // Nothing to reattach to: the client falls back to a fresh connect.
        (ProxyExit::ServerNotRunning, Stage::Session, Kind::Transient, Remedy::Retry),
        // The daemon started but never bound its sockets: the reason is in
        // the server log.
        (ProxyExit::SpawnTimeout, Stage::Spawn, Kind::Bug, Remedy::ShowServerLog),
        // The installed binary can't be executed as a daemon.
        (ProxyExit::SpawnFailed, Stage::Spawn, Kind::Fixable, Remedy::ReinstallServer),
        // Permissions or ownership on the host need a human with a shell.
        (ProxyExit::StateDir, Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost),
        (ProxyExit::KillFailed, Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost),
        // A newer attempt holds the daemon: the next attempt is newer still.
        (ProxyExit::Superseded, Stage::Session, Kind::Transient, Remedy::Retry),
        (ProxyExit::Panicked, Stage::Session, Kind::Bug, Remedy::ShowServerLog),
    ];
    for (exit, stage, kind, remedy) in table {
        let err = exit.remote_error();
        assert_eq!((err.stage, err.kind, err.remedy), (stage, kind, remedy), "{exit:?}");
        assert_eq!(err.retryable, kind == Kind::Transient, "{exit:?}");
        assert_eq!(remote_error_for_exit(Some(exit.code())), err, "{exit:?}");
    }
}

#[test]
fn a_signal_is_a_dropped_link_and_an_unknown_code_is_a_bug() {
    let signal = remote_error_for_exit(None);
    assert_eq!((signal.stage, signal.kind, signal.remedy), (Stage::Session, Kind::Transient, Remedy::Retry));
    assert!(signal.retryable);

    let unknown = remote_error_for_exit(Some(42));
    assert_eq!((unknown.stage, unknown.kind, unknown.remedy), (Stage::Session, Kind::Bug, Remedy::CopyDiagnostics));
    assert!(!unknown.retryable);
    assert!(unknown.detail.contains("42"), "the unknown code is in the detail: {:?}", unknown.detail);
}
