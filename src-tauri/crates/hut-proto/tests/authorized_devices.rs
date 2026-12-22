//! CD4: the authorized_devices file format parses and serializes (conch-direct.html §4).

use hut_proto::admission::AdmitMethod;
use hut_proto::authorized_devices::{AuthorizedDevices, Device};
use hut_proto::keys::{Algorithm, PublicKey};

fn device(fill: u8, when: u64, how: AdmitMethod, label: &str) -> Device {
    Device { key: PublicKey::new(Algorithm::Ed25519, vec![fill; 32]).unwrap(), added_at: when, how, label: label.into() }
}

#[test]
fn serialize_then_parse_round_trips() {
    let file = AuthorizedDevices {
        devices: vec![
            device(1, 1_767_000_000, AdmitMethod::Key, "Work laptop"),
            device(2, 1_767_000_100, AdmitMethod::Password, "  leading and trailing  "),
            device(3, 0, AdmitMethod::Key, "x"),
        ],
    };
    let text = file.to_text().unwrap();
    assert_eq!(AuthorizedDevices::parse(&text).unwrap(), file);
}

#[test]
fn empty_file_round_trips() {
    let file = AuthorizedDevices::default();
    let text = file.to_text().unwrap();
    assert_eq!(AuthorizedDevices::parse(&text).unwrap(), file);
}

#[test]
fn comments_and_blank_lines_are_skipped() {
    let text = "# hand-written\n\n   \ned25519:AAAA\n";
    // A bare key line with no fields is refused, not skipped.
    assert!(AuthorizedDevices::parse(text).is_err());
    let key = PublicKey::new(Algorithm::Ed25519, vec![4; 32]).unwrap();
    let text = format!("# c\n\n{key} 12 key Phone\n");
    let parsed = AuthorizedDevices::parse(&text).unwrap();
    assert_eq!(parsed.devices, vec![device(4, 12, AdmitMethod::Key, "Phone")]);
}

#[test]
fn bad_lines_report_their_line_number() {
    let key = PublicKey::new(Algorithm::Ed25519, vec![5; 32]).unwrap();
    let cases = [
        format!("# ok\n{key} notanumber key x\n"),
        format!("{key} 1 token x\n"),
        format!("{key} 1 key\n"),
        format!("{key} 1 key \n"),
        "rsa:AAAA 1 key x\n".to_string(),
    ];
    for text in &cases {
        let err = AuthorizedDevices::parse(text).unwrap_err();
        assert!(err.line >= 1, "{text:?}");
    }
    assert_eq!(AuthorizedDevices::parse(&cases[0]).unwrap_err().line, 2);
}

#[test]
fn unwritable_labels_are_refused() {
    for label in ["", "two\nlines", "cr\rhere"] {
        let file = AuthorizedDevices { devices: vec![device(6, 1, AdmitMethod::Key, label)] };
        assert!(file.to_text().is_err(), "{label:?}");
    }
}
