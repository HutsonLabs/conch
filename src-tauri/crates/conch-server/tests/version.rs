// `conch-server version` is how the installer decides whether the binary on a
// host is the one the client needs, so it must print exactly the app version.

use std::process::Command;

#[test]
fn version_prints_the_app_version_and_exits_zero() {
    let out = Command::new(env!("CARGO_BIN_EXE_conch-server"))
        .arg("version")
        .output()
        .expect("spawn conch-server");
    assert!(out.status.success());
    let app_toml = include_str!("../../../Cargo.toml");
    let app_version = app_toml
        .lines()
        .find_map(|l| l.strip_prefix("version = \""))
        .and_then(|v| v.strip_suffix('"'))
        .expect("root package version");
    assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), app_version);
}
