//! T1.4: the install planner, from canned probe output.
//!
//! Zed parity (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::binary_location` — "~/.hutsonlabs/term.hut/server/hut-server-{channel}-{version}"
//! - `zed_parity::version_rule`    — "exact match to the client, or install"
//! - `zed_parity::install_source`  — "remote host downloads from the GitHub
//!   release asset, curl then wget"
//! - `zed_parity::install_fallback` — "remote download impossible → client
//!   downloads locally and uploads; upload_binary_over_ssh forces this"
//!
//! "Forgive automatically" row covered here: "Host outside the supported
//! targets → Unsupported, detected at Probe before any download".

use hut_proto::install::{
    binary_name, download_url, plan_install, Channel, Downloader, InstallPlan, Probe, Target,
};

const V: &str = "26.9.10";
const CURL_AND_WGET: &str = "/usr/bin/curl\n/usr/bin/wget\n";
const NO_DIR: &str = "ls: cannot access '/home/hutson/.hutsonlabs/term.hut/server': No such file or directory\n";

fn url(channel: &str, target: &str) -> String {
    format!(
        "https://hutsonlabs.com/termhut/releases/download/v{V}/hut-server-{channel}-{V}-{target}.gz"
    )
}

fn plan(uname: &str, ls: &str, command_v: &str, upload: bool) -> InstallPlan {
    plan_install(&Probe::parse(uname, ls, command_v), Channel::Stable, V, upload)
}

mod zed_parity {
    use super::*;

    #[test]
    fn binary_location() {
        assert_eq!(binary_name(Channel::Stable, V), "hut-server-stable-26.9.10");
        assert_eq!(binary_name(Channel::Nightly, V), "hut-server-nightly-26.9.10");
        assert_eq!(Channel::Stable.as_str(), "stable");
        assert_eq!(Channel::Nightly.as_str(), "nightly");
    }

    #[test]
    fn version_rule() {
        let ls = "hut-server-stable-26.9.10\n";
        assert_eq!(
            plan("Linux x86_64", ls, CURL_AND_WGET, false),
            InstallPlan::UseExisting { binary: "hut-server-stable-26.9.10".into() }
        );
        // Anything but the exact name is an install: an older or newer
        // version, the other channel, a leftover temp download.
        for ls in [
            "hut-server-stable-26.9.9\n",
            "hut-server-stable-26.9.11\n",
            "hut-server-nightly-26.9.10\n",
            "hut-server-stable-26.9.10.gz\n",
            "hut-server-stable-26.9.100\n",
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
            plan("Linux aarch64", "hut-server-stable-26.9.10\n", CURL_AND_WGET, true),
            InstallPlan::UseExisting { binary: "hut-server-stable-26.9.10".into() },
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
        for (ls, upload) in [(NO_DIR, false), ("hut-server-stable-26.9.10\n", false), (NO_DIR, true)] {
            match plan(uname, ls, CURL_AND_WGET, upload) {
                InstallPlan::Unsupported { why } => assert!(!why.is_empty(), "uname {uname:?}: say why"),
                other => panic!("uname {uname:?} ls {ls:?}: expected Unsupported, got {other:?}"),
            }
        }
    }
}

#[test]
fn probe_parsing() {
    let p = Probe::parse("Linux x86_64\n", "hut-server-stable-26.9.9\nhut-server-stable-26.9.10\n", "/usr/bin/curl\n");
    assert_eq!(p.target, Ok(Target::X86_64Linux));
    assert_eq!(p.installed, vec!["hut-server-stable-26.9.9", "hut-server-stable-26.9.10"]);
    assert_eq!(p.downloaders, vec![Downloader::Curl]);

    let p = Probe::parse("Linux x86_64", NO_DIR, "/usr/local/bin/wget\n/usr/bin/curl\n");
    assert!(p.installed.iter().all(|e| !e.starts_with("hut-server-")), "an ls error lists nothing installed");
    assert_eq!(p.downloaders, vec![Downloader::Curl, Downloader::Wget], "Zed's preference order, not probe order");

    assert!(Probe::parse("FreeBSD amd64", "", "").target.is_err());
    assert!(Probe::parse("Linux x86_64", "", "").downloaders.is_empty());
}
