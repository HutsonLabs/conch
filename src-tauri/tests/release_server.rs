//! F2.1/F2.2: the conch-server release plumbing (docs/plans/remote-server.md).
//!
//! The checks live in scripts/test-release-server.sh, because what they test
//! is shell: build-conch-server.sh, release.sh, publish-release.sh and the CI
//! workflows. This file runs it from `cargo test` so a broken release path
//! fails the suite rather than a release.
//!
//! - `release_scripts_static_checks` always runs (`--no-build`, seconds):
//!   build order in release.sh, the server assets in publish-release.sh's
//!   upload list, the release workflows, and build-conch-server.sh's argument
//!   errors.
//! - `release_build_produces_verified_assets` cross-builds all three targets
//!   and checks the `.gz` files, the binaries and the manifest hashes. It
//!   needs cargo-zigbuild and the two musl rustup targets, and takes minutes,
//!   so it is gated behind `HUT_BUILD_IT=1`:
//!
//! ```sh
//! HUT_BUILD_IT=1 cargo test --test release_server
//! ```
//!
//! macOS only: the scripts under test are the Mac release path (BSD `sed
//! -i ''`, `security`, `shasum`), and a release is only ever cut on the Mac.

#![cfg(target_os = "macos")]

use std::path::PathBuf;
use std::process::Command;

fn script() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/test-release-server.sh")
}

/// Run the script with `args`, echo its report, and fail on a non-zero exit.
fn run(args: &[&str]) {
    let out = Command::new("bash")
        .arg(script())
        .args(args)
        .output()
        .expect("spawn scripts/test-release-server.sh");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    println!("{stdout}");
    eprintln!("{stderr}");
    let failed: Vec<&str> = stdout.lines().filter(|l| l.starts_with("not ok")).collect();
    assert!(
        out.status.success() && failed.is_empty(),
        "test-release-server.sh {args:?} failed ({}):\n{}",
        out.status,
        failed.join("\n")
    );
}

#[test]
fn release_scripts_static_checks() {
    run(&["--no-build"]);
}

#[test]
fn release_build_produces_verified_assets() {
    if std::env::var("HUT_BUILD_IT").as_deref() != Ok("1") {
        eprintln!("skipping: set HUT_BUILD_IT=1 to cross-build conch-server and check the release assets");
        return;
    }
    run(&[]);
}
