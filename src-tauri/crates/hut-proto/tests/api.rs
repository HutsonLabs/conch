//! #60: `th api describe`'s text, pinned against committed snapshots in
//! tests/api/ (a request of each class and an event). With
//! `UPDATE_SNAPSHOTS=1` the test rewrites them instead; review the diff.

use hut_proto::api::{methods, render_describe};
use hut_proto::caps::Cap;

fn check(name: &str) {
    let m = methods(&[Cap::Fs, Cap::Term]).into_iter().find(|m| m.name == name).expect(name);
    let got = render_describe(&m);
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tests/api/{name}.txt"));
    if std::env::var_os("UPDATE_SNAPSHOTS").is_some() {
        std::fs::write(&path, &got).unwrap();
        return;
    }
    let want = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    assert_eq!(got, want, "describe {name} drifted from {}", path.display());
}

#[test]
fn api_describe_a_read() {
    check("term.attach");
}

#[test]
fn api_describe_a_mutation() {
    check("fs_write_text");
}

#[test]
fn api_describe_an_event() {
    check("term.status");
}

#[test]
fn api_describe_an_unserved_app_command() {
    check("ssh_probe");
}
