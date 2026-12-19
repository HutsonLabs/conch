//! F2.1: the conch-server release manifest compiled into the app.
//!
//! docs/plans/remote-server.md, F2.1: scripts/build-conch-server.sh writes
//! src-tauri/conch-server-manifest.json before the app build, and the release
//! commit includes it, so every build at a tag embeds the hashes of the exact
//! `.gz` assets published for that tag. `embedded_*` pin what the committed
//! file must say for the version being built; the rest pin the parser, whose
//! job is to refuse a manifest the installer could be misled by.
//!
//! Whether the hashes match real build output is checked by
//! scripts/test-release-server.sh (`HUT_BUILD_IT=1`, src-tauri/tests/
//! release_server.rs), which builds all three targets.

use hut_proto::install::{download_url, Channel, Target};
use hut_proto::manifest::{asset_name, embedded, legacy_asset_name, parse, Manifest};

const TARGETS: [Target; 3] = [Target::X86_64Linux, Target::Aarch64Linux, Target::Aarch64Darwin];

const V: &str = "26.9.10";
const GZ_X86: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const GZ_ARM: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const GZ_MAC: &str = "3333333333333333333333333333333333333333333333333333333333333333";
const BIN: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// One asset entry as JSON.
fn entry(target: &str, name: &str, sha: &str, bin: &str) -> String {
    format!(r#"{{"target": "{target}", "name": "{name}", "sha256": "{sha}", "binary_sha256": "{bin}"}}"#)
}

/// A manifest document with the given top-level fields and entries.
fn doc(version: &str, channel: &str, entries: &[String]) -> String {
    format!(r#"{{"version": "{version}", "channel": "{channel}", "assets": [{}]}}"#, entries.join(", "))
}

/// A well-formed manifest for `channel`/`V`.
fn good_entries(channel: &str) -> Vec<String> {
    let t = |triple: &str, sha: &str| entry(triple, &format!("conch-server-{channel}-{V}-{triple}.gz"), sha, BIN);
    vec![
        t("x86_64-unknown-linux-musl", GZ_X86),
        t("aarch64-unknown-linux-musl", GZ_ARM),
        t("aarch64-apple-darwin", GZ_MAC),
    ]
}

fn parse_ok(json: &str) -> Manifest {
    parse(json).unwrap_or_else(|e| panic!("manifest should parse: {e}\n{json}"))
}

fn assert_rejected(json: &str, why: &str) {
    match parse(json) {
        Ok(m) => panic!("{why}: parse accepted it as {m:?}\n{json}"),
        Err(e) => assert!(!e.trim().is_empty(), "{why}: the error must say what is wrong"),
    }
}

#[test]
fn asset_name_is_binary_name_plus_target_dot_gz() {
    assert_eq!(
        asset_name(Channel::Stable, V, Target::X86_64Linux),
        "conch-server-stable-26.9.10-x86_64-unknown-linux-musl.gz"
    );
    assert_eq!(
        asset_name(Channel::Nightly, V, Target::Aarch64Linux),
        "conch-server-nightly-26.9.10-aarch64-unknown-linux-musl.gz"
    );
    assert_eq!(
        asset_name(Channel::Stable, V, Target::Aarch64Darwin),
        "conch-server-stable-26.9.10-aarch64-apple-darwin.gz"
    );
}

/// The installer downloads `download_url`; the manifest names the file it
/// verifies. They must be the same file.
#[test]
fn asset_name_is_the_last_segment_of_the_download_url() {
    for channel in [Channel::Stable, Channel::Nightly] {
        for target in TARGETS {
            let url = download_url(channel, V, target);
            assert_eq!(url.rsplit('/').next().unwrap(), asset_name(channel, V, target));
        }
    }
}

#[test]
fn parses_a_well_formed_manifest() {
    let m = parse_ok(&doc(V, "stable", &good_entries("stable")));
    assert_eq!(m.version, V);
    assert_eq!(m.channel, Channel::Stable);
    assert_eq!(m.assets.len(), 3);

    let x86 = m.asset(Target::X86_64Linux).expect("x86_64 asset");
    assert_eq!(x86.target, Target::X86_64Linux);
    assert_eq!(x86.name, "conch-server-stable-26.9.10-x86_64-unknown-linux-musl.gz");
    assert_eq!(x86.sha256, GZ_X86);
    assert_eq!(x86.binary_sha256, BIN);
    assert_eq!(m.asset(Target::Aarch64Linux).unwrap().sha256, GZ_ARM);
    assert_eq!(m.asset(Target::Aarch64Darwin).unwrap().sha256, GZ_MAC);
}

/// A release cut before the rename (26.12.15 and earlier) named its assets
/// `hut-server-…`, and those stay published under that name: its manifest
/// parses, and the entries keep the names the installer downloads.
#[test]
fn parses_a_manifest_with_legacy_asset_names() {
    let legacy: Vec<String> = good_entries("stable").into_iter().map(|e| e.replace("conch-server-", "hut-server-")).collect();
    let m = parse_ok(&doc(V, "stable", &legacy));
    assert_eq!(m.asset(Target::X86_64Linux).unwrap().name, "hut-server-stable-26.9.10-x86_64-unknown-linux-musl.gz");
    assert_eq!(legacy_asset_name(Channel::Stable, V, Target::X86_64Linux), "hut-server-stable-26.9.10-x86_64-unknown-linux-musl.gz");
    // Any other prefix is still refused.
    let other: Vec<String> = good_entries("stable").into_iter().map(|e| e.replace("conch-server-", "th-server-")).collect();
    assert_rejected(&doc(V, "stable", &other), "an unknown prefix");
}

#[test]
fn parses_a_nightly_manifest() {
    let m = parse_ok(&doc(V, "nightly", &good_entries("nightly")));
    assert_eq!(m.channel, Channel::Nightly);
    assert_eq!(
        m.asset(Target::Aarch64Darwin).unwrap().name,
        "conch-server-nightly-26.9.10-aarch64-apple-darwin.gz"
    );
}

#[test]
fn asset_order_in_the_file_does_not_matter() {
    let mut entries = good_entries("stable");
    entries.reverse();
    let m = parse_ok(&doc(V, "stable", &entries));
    for target in TARGETS {
        assert_eq!(m.asset(target).map(|a| a.target), Some(target));
    }
}

#[test]
fn rejects_malformed_json() {
    assert_rejected("", "empty input");
    assert_rejected("{", "truncated JSON");
    assert_rejected("[]", "not an object");
    assert_rejected(r#"{"version": "26.9.10", "channel": "stable"}"#, "no assets field");
}

#[test]
fn rejects_an_unknown_channel() {
    assert_rejected(&doc(V, "beta", &good_entries("beta")), "channel beta");
}

#[test]
fn rejects_an_empty_version() {
    let entries: Vec<String> = TARGETS
        .iter()
        .map(|t| entry(t.triple(), &format!("conch-server-stable--{}.gz", t.triple()), GZ_X86, BIN))
        .collect();
    assert_rejected(&doc("", "stable", &entries), "empty version");
}

#[test]
fn rejects_a_missing_target() {
    let mut entries = good_entries("stable");
    entries.remove(1);
    assert_rejected(&doc(V, "stable", &entries), "aarch64 linux missing");
}

#[test]
fn rejects_a_duplicate_target() {
    let mut entries = good_entries("stable");
    entries.push(entries[0].clone());
    assert_rejected(&doc(V, "stable", &entries), "x86_64 listed twice");
}

#[test]
fn rejects_an_unsupported_target() {
    let mut entries = good_entries("stable");
    entries.push(entry(
        "x86_64-apple-darwin",
        &format!("conch-server-stable-{V}-x86_64-apple-darwin.gz"),
        GZ_X86,
        BIN,
    ));
    assert_rejected(&doc(V, "stable", &entries), "intel mac is not a target");
}

#[test]
fn rejects_an_asset_name_that_does_not_match_its_target() {
    let mut entries = good_entries("stable");
    // x86_64's entry pointing at the arm64 asset would make the installer
    // verify one file and run another.
    entries[0] = entry(
        "x86_64-unknown-linux-musl",
        &format!("conch-server-stable-{V}-aarch64-unknown-linux-musl.gz"),
        GZ_X86,
        BIN,
    );
    assert_rejected(&doc(V, "stable", &entries), "name for the wrong target");
}

#[test]
fn rejects_an_asset_name_from_another_version_or_channel() {
    let old = good_entries("stable")
        .into_iter()
        .map(|e| e.replace("-26.9.10-", "-26.9.9-"))
        .collect::<Vec<_>>();
    assert_rejected(&doc(V, "stable", &old), "asset names from 26.9.9");
    assert_rejected(&doc(V, "stable", &good_entries("nightly")), "nightly names in a stable manifest");
}

#[test]
fn rejects_malformed_hashes() {
    let with_sha = |sha: &str| {
        let mut e = good_entries("stable");
        e[2] = entry(
            "aarch64-apple-darwin",
            &format!("conch-server-stable-{V}-aarch64-apple-darwin.gz"),
            sha,
            BIN,
        );
        doc(V, "stable", &e)
    };
    assert_rejected(&with_sha(""), "empty sha256");
    assert_rejected(&with_sha(&GZ_MAC[..63]), "63 hex digits");
    assert_rejected(&with_sha(&format!("{GZ_MAC}0")), "65 hex digits");
    assert_rejected(&with_sha(&"g".repeat(64)), "non-hex digit");
    assert_rejected(&with_sha(&BIN.to_uppercase()), "uppercase hex");

    let mut e = good_entries("stable");
    e[0] = entry(
        "x86_64-unknown-linux-musl",
        &format!("conch-server-stable-{V}-x86_64-unknown-linux-musl.gz"),
        GZ_X86,
        "not-a-hash",
    );
    assert_rejected(&doc(V, "stable", &e), "malformed binary_sha256");
}

// --- the committed manifest --------------------------------------------------

/// The app only accepts a server of its own exact version (Zed's rule), so the
/// manifest compiled into it must be for that version. A release that bumped
/// the version without rebuilding the server fails here.
#[test]
fn embedded_manifest_is_for_this_version() {
    assert_eq!(embedded().version, env!("CARGO_PKG_VERSION"));
}

#[test]
fn embedded_manifest_lists_all_three_targets_with_hashes() {
    let m = embedded();
    assert_eq!(m.assets.len(), 3, "exactly one asset per target: {m:?}");
    for target in TARGETS {
        let a = m.asset(target).unwrap_or_else(|| panic!("no asset for {}", target.triple()));
        assert_eq!(a.target, target);
        // The release it was cut for names it; 26.12.15 and earlier said
        // `hut-server-…`, and those assets are downloaded under that name.
        let v = env!("CARGO_PKG_VERSION");
        assert!(
            a.name == asset_name(m.channel, v, target) || a.name == legacy_asset_name(m.channel, v, target),
            "{}",
            a.name
        );
        assert!(is_sha256_hex(&a.sha256), "{}: sha256 {:?}", a.name, a.sha256);
        assert!(is_sha256_hex(&a.binary_sha256), "{}: binary_sha256 {:?}", a.name, a.binary_sha256);
        assert_ne!(a.sha256, a.binary_sha256, "{}: the .gz and the binary cannot hash alike", a.name);
    }
}

#[test]
fn embedded_manifest_is_the_committed_file() {
    let committed = include_str!("../../../conch-server-manifest.json");
    assert_eq!(embedded(), &parse_ok(committed));
}
