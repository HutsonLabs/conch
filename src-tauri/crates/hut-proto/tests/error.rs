//! Wave 1 review follow-up: `RemoteError` carries the Zed connection-UI status
//! stage in progress when it failed (docs/plans/remote-server.md, "Failure
//! handling and forgiveness" §1: "plus the Zed status stage in progress at the
//! time"). The UI and `th remote doctor` match on the enum, never on message
//! text, so it serializes to stable snake_case identifiers.
//!
//! Zed parity: the labels are the strings Zed's SSH transport passes to its
//! status delegate (`crates/remote/src/transport/ssh.rs`, `set_status`).

use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::json;

const ALL: [ConnectStatus; 8] = [
    ConnectStatus::Connecting,
    ConnectStatus::Authenticating,
    ConnectStatus::Probing,
    ConnectStatus::DownloadingServer,
    ConnectStatus::UploadingServer,
    ConnectStatus::Installing,
    ConnectStatus::StartingProxy,
    ConnectStatus::Handshaking,
];

#[test]
fn a_new_error_has_no_status() {
    assert_eq!(RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics).status, None);
}

#[test]
fn with_status_records_the_stage_in_progress() {
    let err = RemoteError::new(Stage::Upload, Kind::Transient, Remedy::Retry)
        .with_tried(vec!["sftp: broken pipe".into()])
        .with_status(ConnectStatus::UploadingServer)
        .with_detail("scp: connection reset");
    assert_eq!(err.status, Some(ConnectStatus::UploadingServer));
    assert_eq!(err.tried, vec!["sftp: broken pipe".to_string()], "with_status keeps the other fields");
    assert_eq!(err.detail, "scp: connection reset");
    assert!(err.retryable);
}

#[test]
fn serializes_with_snake_case_identifiers() {
    let err = RemoteError::new(Stage::HostKey, Kind::Fixable, Remedy::UploadInsteadOfDownload)
        .with_tried(vec!["curl: 403".into(), "wget: not found".into()])
        .with_detail("github.com unreachable")
        .with_status(ConnectStatus::DownloadingServer);
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        json!({
            "stage": "host_key",
            "kind": "fixable",
            "retryable": false,
            "tried": ["curl: 403", "wget: not found"],
            "remedy": "upload_instead_of_download",
            "detail": "github.com unreachable",
            "status": "downloading_server",
        })
    );
}

#[test]
fn a_missing_status_serializes_as_null() {
    let err = RemoteError::new(Stage::Session, Kind::Bug, Remedy::ShowServerLog);
    assert_eq!(serde_json::to_value(&err).unwrap()["status"], json!(null));
}

#[test]
fn every_status_has_a_stable_identifier_and_round_trips() {
    let ids: Vec<_> = ALL.iter().map(|s| serde_json::to_value(s).unwrap()).collect();
    assert_eq!(
        ids,
        vec![
            json!("connecting"),
            json!("authenticating"),
            json!("probing"),
            json!("downloading_server"),
            json!("uploading_server"),
            json!("installing"),
            json!("starting_proxy"),
            json!("handshaking"),
        ]
    );
    for status in ALL {
        let err = RemoteError::new(status.stage(), Kind::Transient, Remedy::Retry).with_status(status);
        let text = serde_json::to_string(&err).unwrap();
        let back: RemoteError = serde_json::from_str(&text).unwrap();
        assert_eq!(back, err, "{text}");
    }
}

#[test]
fn each_status_maps_to_the_stage_that_fails_during_it() {
    let expected = [
        (ConnectStatus::Connecting, Stage::Connect),
        (ConnectStatus::Authenticating, Stage::Auth),
        (ConnectStatus::Probing, Stage::Probe),
        (ConnectStatus::DownloadingServer, Stage::Download),
        (ConnectStatus::UploadingServer, Stage::Upload),
        (ConnectStatus::Installing, Stage::Install),
        (ConnectStatus::StartingProxy, Stage::Spawn),
        (ConnectStatus::Handshaking, Stage::Handshake),
    ];
    for (status, stage) in expected {
        assert_eq!(status.stage(), stage, "{status:?}");
    }
}

mod zed_parity {
    use super::*;

    #[test]
    fn labels_are_zeds_status_strings() {
        assert_eq!(ConnectStatus::Connecting.label(), "Connecting");
        assert_eq!(ConnectStatus::DownloadingServer.label(), "Downloading remote development server on host");
        assert_eq!(ConnectStatus::UploadingServer.label(), "Uploading remote development server");
        assert_eq!(ConnectStatus::Installing.label(), "Extracting remote development server");
        assert_eq!(ConnectStatus::StartingProxy.label(), "Starting proxy");
        // Stages Zed doesn't label still show something.
        for status in ALL {
            assert!(!status.label().is_empty(), "{status:?}");
        }
    }
}

/// What `th remote doctor` and the UI do with a failure: pick the line to
/// print from the enum. The match is exhaustive, so a new status can't ship
/// without a decision here.
fn doctor_line(err: &RemoteError) -> String {
    match err.status {
        Some(
            s @ (ConnectStatus::Connecting
            | ConnectStatus::Authenticating
            | ConnectStatus::Probing
            | ConnectStatus::DownloadingServer
            | ConnectStatus::UploadingServer
            | ConnectStatus::Installing
            | ConnectStatus::StartingProxy
            | ConnectStatus::Handshaking),
        ) => format!("FAIL {:?} while {}", err.stage, s.label()),
        None => format!("FAIL {:?}", err.stage),
    }
}

#[test]
fn doctor_and_ui_can_match_on_the_status() {
    let during_install = RemoteError::new(Stage::Install, Kind::Fixable, Remedy::SetServerDirectory)
        .with_status(ConnectStatus::Installing);
    assert_eq!(doctor_line(&during_install), "FAIL Install while Extracting remote development server");
    let after_connect = RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics);
    assert_eq!(doctor_line(&after_connect), "FAIL Command");
    // A status read back from the UI's JSON matches the same way.
    let from_ui: RemoteError = serde_json::from_value(json!({
        "stage": "handshake",
        "kind": "bug",
        "retryable": false,
        "tried": [],
        "remedy": "copy_diagnostics",
        "detail": "",
        "status": "handshaking",
    }))
    .unwrap();
    assert!(matches!(from_ui.status, Some(ConnectStatus::Handshaking)));
    assert_eq!(from_ui.stage, Stage::Handshake);
}

#[test]
fn an_error_without_a_status_key_deserializes_to_no_status() {
    // Incidents persisted before `status` existed must still load.
    let text = r#"{"stage":"install","kind":"fixable","retryable":false,"tried":[],"remedy":"set_server_directory","detail":"no space"}"#;
    let err: RemoteError = serde_json::from_str(text).expect("status is optional on the wire");
    assert_eq!(err.status, None);
    assert_eq!(err.stage, Stage::Install);
}
