//! T1.4: the install planner, from canned probe output.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::binary_location` — "~/.hutsonlabs/conch/server/conch-server-{channel}-{version}"
//! - `zed_parity::version_rule`    — "exact match to the client, or install"
//! - `zed_parity::install_source`  — "remote host downloads from the GitHub
//!   release asset, curl then wget"
//! - `zed_parity::install_fallback` — "remote download impossible → client
//!   downloads locally and uploads; upload_binary_over_ssh forces this"
//!
//! "Forgive automatically" row covered here: "Host outside the supported
//! targets → Unsupported, detected at Probe before any download".

use hut_proto::install::{
    asset_url, binary_name, binary_version_cmp, download_url, installed_binary, legacy_binary_name, plan_install, Channel, Downloader,
    InstallPlan, Probe, Target,
};

const V: &str = "26.9.10";
const CURL_AND_WGET: &str = "/usr/bin/curl\n/usr/bin/wget\n";
const NO_DIR: &str = "ls: cannot access '/home/hutson/.hutsonlabs/conch/server': No such file or directory\n";

fn url(channel: &str, target: &str) -> String {
    format!(
        "https://hutsonlabs.com/conch/releases/download/v{V}/conch-server-{channel}-{V}-{target}.gz"
    )
}

fn plan(uname: &str, ls: &str, command_v: &str, upload: bool) -> InstallPlan {
    plan_install(&Probe::parse(uname, ls, command_v), Channel::Stable, V, upload)
}

mod zed_parity {
    use super::*;

    #[test]
    fn binary_location() {
        assert_eq!(binary_name(Channel::Stable, V), "conch-server-stable-26.9.10");
        assert_eq!(binary_name(Channel::Nightly, V), "conch-server-nightly-26.9.10");
        assert_eq!(legacy_binary_name(Channel::Stable, V), "hut-server-stable-26.9.10");
        assert_eq!(Channel::Stable.as_str(), "stable");
        assert_eq!(Channel::Nightly.as_str(), "nightly");
    }

    #[test]
    fn version_rule() {
        let ls = "conch-server-stable-26.9.10\n";
        assert_eq!(
            plan("Linux x86_64", ls, CURL_AND_WGET, false),
            InstallPlan::UseExisting { binary: "conch-server-stable-26.9.10".into() }
        );
        // Anything but the exact name is an install: an older or newer
        // version, the other channel, a leftover temp download.
        for ls in [
            "conch-server-stable-26.9.9\n",
            "conch-server-stable-26.9.11\n",
            "conch-server-nightly-26.9.10\n",
            "conch-server-stable-26.9.10.gz\n",
            "conch-server-stable-26.9.100\n",
            "hut-server-stable-26.9.9\n",
            "hut-server-nightly-26.9.10\n",
            "hut-server-stable-26.9.10.gz\n",
            "conch-server-stable-26.9.10-download-12-0.gz\n",
            NO_DIR,
            "",
        ] {
            assert!(
                matches!(plan("Linux x86_64", ls, CURL_AND_WGET, false), InstallPlan::RemoteDownload { .. }),
                "listing {ls:?} must not count as installed"
            );
        }
    }

    #[test]
    fn install_source() {
        assert_eq!(
            plan("Linux x86_64", NO_DIR, CURL_AND_WGET, false),
            InstallPlan::RemoteDownload {
                url: url("stable", "x86_64-unknown-linux-musl"),
                tools: vec![Downloader::Curl, Downloader::Wget],
            }
        );
        assert_eq!(
            plan("Linux x86_64", NO_DIR, "/usr/bin/wget\n", false),
            InstallPlan::RemoteDownload { url: url("stable", "x86_64-unknown-linux-musl"), tools: vec![Downloader::Wget] }
        );
    }

    #[test]
    fn install_fallback() {
        let local = InstallPlan::LocalDownloadThenUpload { url: url("stable", "aarch64-unknown-linux-musl") };
        assert_eq!(plan("Linux aarch64", NO_DIR, "", false), local, "no curl, no wget");
        assert_eq!(plan("Linux aarch64", NO_DIR, CURL_AND_WGET, true), local, "upload_binary_over_ssh forces it");
        assert_eq!(
            plan("Linux aarch64", "conch-server-stable-26.9.10\n", CURL_AND_WGET, true),
            InstallPlan::UseExisting { binary: "conch-server-stable-26.9.10".into() },
            "an installed exact version needs no transfer at all"
        );
    }
}

#[test]
fn every_supported_target_maps_to_its_asset() {
    for (uname, triple) in [
        ("Linux x86_64", "x86_64-unknown-linux-musl"),
        ("Linux amd64", "x86_64-unknown-linux-musl"),
        ("Linux aarch64", "aarch64-unknown-linux-musl"),
        ("Linux arm64", "aarch64-unknown-linux-musl"),
        ("Darwin arm64", "aarch64-apple-darwin"),
        ("  Linux x86_64\n", "x86_64-unknown-linux-musl"),
    ] {
        assert_eq!(
            plan(uname, NO_DIR, CURL_AND_WGET, false),
            InstallPlan::RemoteDownload { url: url("stable", triple), tools: vec![Downloader::Curl, Downloader::Wget] },
            "uname {uname:?}"
        );
    }
}

#[test]
fn target_triples_and_urls() {
    assert_eq!(Target::X86_64Linux.triple(), "x86_64-unknown-linux-musl");
    assert_eq!(Target::Aarch64Linux.triple(), "aarch64-unknown-linux-musl");
    assert_eq!(Target::Aarch64Darwin.triple(), "aarch64-apple-darwin");
    assert_eq!(
        download_url(Channel::Nightly, V, Target::Aarch64Darwin),
        url("nightly", "aarch64-apple-darwin")
    );
}

/// Forgive-automatically row "Host outside the supported targets": refused at
/// Probe, whatever else the probe found, so nothing is ever downloaded.
#[test]
fn unsupported_hosts_are_refused_before_any_transfer() {
    for uname in ["Darwin x86_64", "FreeBSD amd64", "Linux armv7l", "Linux i686", "Linux riscv64", "MINGW64_NT-10.0 x86_64", ""] {
        for (ls, upload) in [(NO_DIR, false), ("conch-server-stable-26.9.10\n", false), ("hut-server-stable-26.9.10\n", false), (NO_DIR, true)] {
            match plan(uname, ls, CURL_AND_WGET, upload) {
                InstallPlan::Unsupported { why } => assert!(!why.is_empty(), "uname {uname:?}: say why"),
                other => panic!("uname {uname:?} ls {ls:?}: expected Unsupported, got {other:?}"),
            }
        }
    }
}

#[test]
fn probe_parsing() {
    let p = Probe::parse("Linux x86_64\n", "hut-server-stable-26.9.9\nconch-server-stable-26.9.10\n", "/usr/bin/curl\n");
    assert_eq!(p.target, Ok(Target::X86_64Linux));
    assert_eq!(p.installed, vec!["hut-server-stable-26.9.9", "conch-server-stable-26.9.10"]);
    assert_eq!(p.downloaders, vec![Downloader::Curl]);

    let p = Probe::parse("Linux x86_64", NO_DIR, "/usr/local/bin/wget\n/usr/bin/curl\n");
    assert!(p.installed.is_empty(), "an ls error lists nothing installed");
    assert_eq!(p.downloaders, vec![Downloader::Curl, Downloader::Wget], "Zed's preference order, not probe order");

    assert!(Probe::parse("FreeBSD amd64", "", "").target.is_err());
    assert!(Probe::parse("Linux x86_64", "", "").downloaders.is_empty());
}

/// Read old, write new: a host an older release (through 26.12.15) installed
/// this exact version on holds it as `hut-server-…`, and that binary — maybe
/// with live shells under its daemon — is used as is rather than installed
/// again under the new name. The new name wins when both are there.
#[test]
fn the_exact_version_under_the_legacy_name_is_reused() {
    let legacy = "hut-server-stable-26.9.10\n";
    assert_eq!(
        plan("Linux x86_64", legacy, CURL_AND_WGET, false),
        InstallPlan::UseExisting { binary: "hut-server-stable-26.9.10".into() }
    );
    let both = "hut-server-stable-26.9.10\nconch-server-stable-26.9.10\n";
    assert_eq!(
        plan("Linux x86_64", both, CURL_AND_WGET, false),
        InstallPlan::UseExisting { binary: "conch-server-stable-26.9.10".into() }
    );
    let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(installed_binary(&names(&["hut-server-stable-26.9.9"]), Channel::Stable, V), None);
    assert_eq!(installed_binary(&names(&["hut-server-nightly-26.9.10"]), Channel::Stable, V), None);
    assert_eq!(
        installed_binary(&names(&["hut-server-nightly-26.9.10"]), Channel::Nightly, V).as_deref(),
        Some("hut-server-nightly-26.9.10")
    );
}

/// A release's assets keep the name they were published under: the URL of a
/// legacy-named asset is the same base with that name.
#[test]
fn asset_urls_take_the_name_they_are_given() {
    assert_eq!(
        asset_url("26.12.15", "hut-server-stable-26.12.15-x86_64-unknown-linux-musl.gz"),
        "https://hutsonlabs.com/conch/releases/download/v26.12.15/hut-server-stable-26.12.15-x86_64-unknown-linux-musl.gz"
    );
    assert_eq!(asset_url(V, "conch-server-stable-26.9.10-aarch64-apple-darwin.gz"), url("stable", "aarch64-apple-darwin"));
}

#[test]
fn an_installed_binarys_version_compares_by_its_name() {
    use std::cmp::Ordering::*;
    let cmp = |name: &str| binary_version_cmp(&std::path::Path::new("/h/server").join(name), "261222.847.269");
    assert_eq!(cmp("conch-server-stable-261220.2222.249"), Some(Less));
    assert_eq!(cmp("hut-server-stable-26.12.15"), Some(Less));
    assert_eq!(cmp("conch-server-stable-261222.847.269"), Some(Equal));
    // By number, not by text.
    assert_eq!(cmp("conch-server-nightly-261222.1005.1"), Some(Greater));
    for unversioned in ["term-hut", "conch-server", "conch-server-stable-dev"] {
        assert_eq!(cmp(unversioned), None, "{unversioned}");
    }
}
