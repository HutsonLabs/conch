//! F2.1: the `HUT_BUILD_REMOTE_SERVER` dev path.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly",
//! row "Dev override"): `ZED_BUILD_REMOTE_SERVER` builds the server from
//! source for the probed platform and uploads it (zed `crates/remote/src/
//! transport.rs`, `build_remote_server_from_source`):
//!
//! - `never` never builds; `false`/`no`/`off`/`0` build only when the host
//!   has no binary yet; any other value builds on every connect;
//! - a value containing `nocompress` uploads the raw binary instead of a `.gz`;
//! - the build is a plain `cargo build` when the target is the client's own
//!   platform, and `cargo zigbuild` otherwise.
//!
//! One deviation: Zed defaults to building in every debug build. Here the dev
//! path runs only when the variable is set, because it is also the one path
//! that skips the manifest hash check, and that must never happen by accident.
//! These tests pin both sides of that: a dev build is verified against its own
//! hash, and without the override an unlisted hash is still refused.

use std::path::Path;

use hut_proto::dev_build::{plan, Cargo, DevBuild, ENV_VAR};
use hut_proto::install::{Channel, Target};
use hut_proto::manifest::{Asset, Manifest, Source};
use hut_proto::recovery::StepOutcome;

const MAC: Option<Target> = Some(Target::Aarch64Darwin);
const LINUX_X86: Option<Target> = Some(Target::X86_64Linux);

const RELEASE_BIN: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const DEV_BIN: &str = "0000000000000000000000000000000000000000000000000000000000000dev";
const OTHER: &str = "9999999999999999999999999999999999999999999999999999999999999999";

fn build(target: Target, cargo: Cargo, compress: bool) -> Option<DevBuild> {
    Some(DevBuild { target, cargo, compress })
}

#[test]
fn the_variable_is_hut_build_remote_server() {
    assert_eq!(ENV_VAR, "HUT_BUILD_REMOTE_SERVER");
}

mod zed_parity {
    use super::*;

    #[test]
    fn dev_override_unset_means_the_release_path() {
        for exists in [false, true] {
            assert_eq!(plan(None, Target::X86_64Linux, MAC, exists), None, "binary exists: {exists}");
            // An empty value is how shells spell "unset".
            assert_eq!(plan(Some(""), Target::X86_64Linux, MAC, exists), None, "binary exists: {exists}");
        }
    }

    #[test]
    fn dev_override_never_does_not_build() {
        for exists in [false, true] {
            assert_eq!(plan(Some("never"), Target::X86_64Linux, MAC, exists), None);
        }
    }

    #[test]
    fn dev_override_off_builds_only_when_the_host_has_no_binary() {
        for off in ["false", "no", "off", "0"] {
            assert_eq!(plan(Some(off), Target::X86_64Linux, MAC, true), None, "{off}, binary exists");
            assert_eq!(
                plan(Some(off), Target::X86_64Linux, MAC, false),
                build(Target::X86_64Linux, Cargo::Zigbuild, true),
                "{off}, no binary",
            );
        }
    }

    #[test]
    fn dev_override_set_builds_on_every_connect() {
        for value in ["1", "true", "yes", "compress"] {
            for exists in [false, true] {
                assert_eq!(
                    plan(Some(value), Target::Aarch64Linux, MAC, exists),
                    build(Target::Aarch64Linux, Cargo::Zigbuild, true),
                    "{value}, binary exists: {exists}",
                );
            }
        }
    }

    #[test]
    fn dev_override_nocompress_uploads_the_raw_binary() {
        assert_eq!(
            plan(Some("nocompress"), Target::X86_64Linux, MAC, true),
            build(Target::X86_64Linux, Cargo::Zigbuild, false),
        );
        // Zed matches the substring, so it combines with other words.
        assert_eq!(
            plan(Some("always,nocompress"), Target::X86_64Linux, MAC, true),
            build(Target::X86_64Linux, Cargo::Zigbuild, false),
        );
    }

    #[test]
    fn dev_override_builds_natively_for_the_clients_own_platform() {
        assert_eq!(plan(Some("1"), Target::Aarch64Darwin, MAC, false), build(Target::Aarch64Darwin, Cargo::Build, true));
        assert_eq!(plan(Some("1"), Target::X86_64Linux, LINUX_X86, false), build(Target::X86_64Linux, Cargo::Build, true));
        // Anything else is a cross build, including from a client whose own
        // platform is not a conch-server target.
        assert_eq!(plan(Some("1"), Target::Aarch64Linux, LINUX_X86, false), build(Target::Aarch64Linux, Cargo::Zigbuild, true));
        assert_eq!(plan(Some("1"), Target::X86_64Linux, None, false), build(Target::X86_64Linux, Cargo::Zigbuild, true));
    }
}

#[test]
fn host_is_this_machine_when_it_is_a_target() {
    let expected = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(Target::Aarch64Darwin),
        ("linux", "x86_64") => Some(Target::X86_64Linux),
        ("linux", "aarch64") => Some(Target::Aarch64Linux),
        _ => None,
    };
    assert_eq!(Target::host(), expected);
}

#[test]
fn cargo_args_build_conch_server_for_the_target_into_the_given_dir() {
    let dir = Path::new("/tmp/hut-dev-target");
    let cross = DevBuild { target: Target::X86_64Linux, cargo: Cargo::Zigbuild, compress: true };
    assert_eq!(
        cross.cargo_args(dir),
        ["zigbuild", "--package", "conch-server", "--target", "x86_64-unknown-linux-musl", "--target-dir", "/tmp/hut-dev-target"],
    );
    let native = DevBuild { target: Target::Aarch64Darwin, cargo: Cargo::Build, compress: false };
    assert_eq!(
        native.cargo_args(dir),
        ["build", "--package", "conch-server", "--target", "aarch64-apple-darwin", "--target-dir", "/tmp/hut-dev-target"],
    );
}

#[test]
fn the_built_binary_is_the_debug_build_for_the_target() {
    let b = DevBuild { target: Target::Aarch64Linux, cargo: Cargo::Zigbuild, compress: true };
    assert_eq!(
        b.binary_path(Path::new("/tmp/hut-dev-target")),
        Path::new("/tmp/hut-dev-target/aarch64-unknown-linux-musl/debug/conch-server"),
    );
}

// ---- verification: the dev build is the only way past the manifest ----------

fn manifest() -> Manifest {
    let asset = |target: Target, gz: &str| Asset {
        target,
        name: format!("conch-server-stable-26.9.10-{}.gz", target.triple()),
        sha256: gz.to_string(),
        binary_sha256: RELEASE_BIN.to_string(),
    };
    Manifest {
        version: "26.9.10".into(),
        channel: Channel::Stable,
        assets: vec![
            asset(Target::X86_64Linux, "1111111111111111111111111111111111111111111111111111111111111111"),
            asset(Target::Aarch64Linux, "2222222222222222222222222222222222222222222222222222222222222222"),
            asset(Target::Aarch64Darwin, "3333333333333333333333333333333333333333333333333333333333333333"),
        ],
    }
}

#[test]
fn a_release_binary_listed_in_the_manifest_verifies() {
    for t in Target::ALL {
        assert_eq!(manifest().verify(t, Source::Release, RELEASE_BIN), StepOutcome::Ok, "{t:?}");
    }
}

#[test]
fn without_the_override_an_unlisted_hash_is_refused() {
    // A dev build's hash is exactly such a hash: without the override it is
    // treated like any other binary the app can't vouch for.
    for actual in [DEV_BIN, OTHER] {
        assert_eq!(
            manifest().verify(Target::X86_64Linux, Source::Release, actual),
            StepOutcome::VerifyMismatch { expected: RELEASE_BIN.into(), actual: actual.into() },
        );
    }
}

#[test]
fn a_dev_build_verifies_against_its_own_hash_not_the_manifest() {
    let dev = Source::DevBuild { binary_sha256: DEV_BIN.into() };
    assert_eq!(manifest().verify(Target::X86_64Linux, dev.clone(), DEV_BIN), StepOutcome::Ok);
    // Skipping the manifest does not skip verification: an upload that
    // arrived damaged, or a release binary left in place, is still a mismatch.
    for actual in [OTHER, RELEASE_BIN] {
        assert_eq!(
            manifest().verify(Target::X86_64Linux, dev.clone(), actual),
            StepOutcome::VerifyMismatch { expected: DEV_BIN.into(), actual: actual.into() },
        );
    }
}

#[test]
fn a_release_binary_for_a_target_the_manifest_lacks_is_refused() {
    let mut m = manifest();
    m.assets.retain(|a| a.target != Target::Aarch64Linux);
    match m.verify(Target::Aarch64Linux, Source::Release, RELEASE_BIN) {
        StepOutcome::VerifyMismatch { actual, .. } => assert_eq!(actual, RELEASE_BIN),
        other => panic!("expected a mismatch, got {other:?}"),
    }
}
