//! Installing conch-server over real SSH (docs/plans/remote-server.md, T3.1,
//! T3.3, T3.4, and the `HUT_BUILD_REMOTE_SERVER` dev path of F2.1).
//!
//! Each case runs the app as `th remote install <host> --json`, which is the
//! install path a workspace connect runs, against a docker sshd fixture with
//! one of its fault switches, and then checks three things independently of
//! the app:
//!
//! - what is on the host afterwards, over the system ssh client: the binary
//!   at its final path and its SHA-256, or nothing there at all;
//! - what moved, from the release-asset server's download log: how many
//!   downloads, made where (the host's `curl`/`wget`, or this machine's
//!   fallback), with which fault;
//! - what the app reported: the `RemoteError`'s stage, kind and remedy, its
//!   `tried[]`, and the connection statuses in Zed's order (T3.3).
//!
//! The binary is the real conch-server for the fixture's architecture, built
//! and published by `support::install`. Gated behind `HUT_SSH_IT=1`:
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_install
//! ```

mod support;

use hut_proto::{ConnectStatus, Kind, Remedy, Stage};
use support::install::{
    assert_failed_during_last_stage, assert_zed_order, binary_name, enabled, legacy_binary_name, serial, Client, Fixture,
    WRONG_SHA,
};

const SUITE: &str = "remote_install";

/// `tried` entries that mention `needle`.
fn mentioning<'a>(tried: &'a [String], needle: &str) -> Vec<&'a String> {
    tried.iter().filter(|t| t.contains(needle)).collect()
}

/// T3.3: the client fetching the binary (a download, the cache, or a dev
/// build) shows `DownloadingServer` before the upload's `UploadingServer`.
fn assert_downloading_then_uploading(stages: &[ConnectStatus]) {
    let at = |s: ConnectStatus| stages.iter().position(|x| *x == s);
    let (down, up) = (at(ConnectStatus::DownloadingServer), at(ConnectStatus::UploadingServer));
    assert!(down.is_some() && up.is_some() && down < up, "no DownloadingServer before UploadingServer: {stages:?}");
}

/// The installed binary runs and reports the release version.
fn assert_runs(fx: &Fixture, binary: &str) {
    assert_eq!(fx.sh(&format!("{} version", support::install::q(binary))).trim(), fx.release.version);
}

/// `CopyInstallCommand`'s detail is the command to copy: it fetches the
/// release asset the host would have downloaded and installs it at the
/// default binary path.
fn assert_install_command(fx: &Fixture, detail: &str) {
    let url = format!("{}/v{}/{}", fx.remote_base(), fx.release.version, fx.release.asset);
    assert!(detail.contains(&url), "the install command doesn't fetch {url}: {detail:?}");
    let binary = fx.default_binary();
    assert!(detail.contains(&binary), "the install command doesn't install {binary}: {detail:?}");
}

// --- T3.1: first connect ------------------------------------------------------------

/// An install leaves only the latest version: older ones in the install dir
/// go on every connect, not only on a full disk, under either name
/// (`conch-server-…`, and `hut-server-…` from releases through 26.12.15), as
/// do the dirs older releases installed into: `~/.hut_server` (through
/// 26.11.10) and `~/.hutsonlabs/term.hut/server` (through 26.12.15), which
/// goes with its parent once emptied.
#[test]
fn an_install_keeps_only_the_latest_and_removes_the_legacy_dirs() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.sh(
        "mkdir -p ~/.hutsonlabs/conch/server ~/.hutsonlabs/term.hut/server ~/.hut_server && \
         for f in ~/.hutsonlabs/conch/server/hut-server-stable-0.0.1 ~/.hutsonlabs/conch/server/conch-server-stable-0.0.3 \
                  ~/.hutsonlabs/term.hut/server/hut-server-stable-0.0.4 ~/.hut_server/hut-server-stable-0.0.2; do \
           printf x > $f && chmod 755 $f; done",
    );

    let binary = client.install(&fx, &[], &[]).assert_ok();
    assert_eq!(fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home())), [binary_name(fx.release)]);
    assert!(!fx.exists(&format!("{}/.hut_server", fx.home())), "the legacy dir is still there");
    assert!(!fx.exists(&format!("{}/.hutsonlabs/term.hut", fx.home())), "the 26.12.15 root is still there");
    assert_runs(&fx, &binary);
}

/// A host an older release installed this very version on, in
/// `~/.hutsonlabs/term.hut/server`, runs it from there (its daemon may hold
/// live shells): nothing is downloaded and nothing moves.
#[test]
fn this_version_in_the_old_root_is_reused_where_it_is() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let first = client.install(&fx, &[], &[]).assert_ok();
    let old = format!("{}/.hutsonlabs/term.hut/server/{}", fx.home(), binary_name(fx.release));
    fx.sh(&format!("mkdir -p ~/.hutsonlabs/term.hut/server && mv {first} {old} && rm -rf ~/.hutsonlabs/conch"));

    let run = client.install(&fx, &[], &[]);
    assert_eq!(run.assert_ok(), old);
    assert!(!fx.exists(&format!("{}/.hutsonlabs/conch/server/{}", fx.home(), binary_name(fx.release))));
    assert_runs(&fx, &old);
}

/// The host downloads the asset itself with `curl`, into a temp name, and
/// the extracted binary is the manifest's, at `~/.hutsonlabs/conch/server/`. Nothing else
/// is left behind in the install dir.
#[test]
fn first_connect_downloads_with_curl_on_the_host() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.default_binary());
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);
    assert_eq!(fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home())), [binary_name(fx.release)], "temp files left behind");
    assert!(run.tried().is_empty(), "a clean install tried nothing: {:?}", run.tried());

    let (remote, local) = fx.split_log();
    assert_eq!(remote.len(), 1, "{remote:?}");
    assert!(remote[0].ua.starts_with("curl/"), "downloaded with {:?}", remote[0].ua);
    assert_eq!(remote[0].fault, "ok");
    assert_eq!(remote[0].bytes, std::fs::metadata(&fx.release.gz).unwrap().len());
    assert!(local.is_empty(), "the client downloaded too: {local:?}");

    // T3.3: Zed's statuses, in order.
    assert_eq!(
        run.stages(),
        [
            ConnectStatus::Connecting,
            ConnectStatus::Authenticating,
            ConnectStatus::Probing,
            ConnectStatus::DownloadingServer,
            ConnectStatus::Installing,
        ]
    );
}

/// With no `curl`, the host downloads with `wget` (Zed's fallback).
#[test]
fn without_curl_the_host_uses_wget() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("no-curl", &["--no-curl"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);

    let (remote, local) = fx.split_log();
    assert_eq!(remote.len(), 1, "{remote:?}");
    assert!(remote[0].ua.starts_with("Wget/"), "downloaded with {:?}", remote[0].ua);
    assert!(local.is_empty(), "{local:?}");
    assert_zed_order(&run.stages());
    assert!(run.stages().contains(&ConnectStatus::DownloadingServer));
}

/// With neither tool, the client downloads the asset, caches it, and
/// uploads it over SFTP.
#[test]
fn without_curl_or_wget_the_client_downloads_and_uploads() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("no-tools", &["--no-curl", "--no-wget"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.default_binary());
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);

    let (remote, local) = fx.split_log();
    assert!(remote.is_empty(), "the host downloaded: {remote:?}");
    assert_eq!(local.len(), 1, "{local:?}");
    assert!(
        client.cached().iter().any(|f| f.contains(&fx.release.version)),
        "nothing for {} in the local cache: {:?}",
        fx.release.version,
        client.cached()
    );
    let stages = run.stages();
    assert_zed_order(&stages);
    assert_downloading_then_uploading(&stages);
    assert!(stages.contains(&ConnectStatus::Installing), "{stages:?}");
}

/// Alpine's busybox still has a `wget` applet after `--no-wget` removes the
/// link (docker/sshd-test/README.md). The installer calls `curl` and `wget`
/// by name only, so here it must see neither and upload.
#[test]
fn busybox_wget_is_never_used_on_alpine() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("alpine-no-tools", &["--distro", "alpine", "--no-curl", "--no-wget"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);
    let (remote, local) = fx.split_log();
    assert!(remote.is_empty(), "the host downloaded (busybox wget?): {remote:?}");
    assert_eq!(local.len(), 1, "{local:?}");
}

/// `remote.upload_binary_over_ssh` skips the host download even though the
/// host has both tools.
#[test]
fn the_upload_setting_skips_the_host_download() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &["--upload-binary-over-ssh"], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    let (remote, local) = fx.split_log();
    assert!(remote.is_empty(), "the host downloaded: {remote:?}");
    assert_eq!(local.len(), 1, "{local:?}");
    assert!(run.tried().is_empty(), "{:?}", run.tried());
    let stages = run.stages();
    assert_zed_order(&stages);
    assert_downloading_then_uploading(&stages);
}

/// A forced upload whose local download fails reports the failure at the
/// status that was showing: `DownloadingServer`, not `Probing`.
#[test]
fn a_failed_client_download_fails_during_downloading() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.set_fault("403", None);

    let run = client.install(&fx, &["--upload-binary-over-ssh"], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Download, Kind::Fixable, Remedy::CopyInstallCommand),
        "{err:?}"
    );
    assert_eq!(err.status, Some(ConnectStatus::DownloadingServer), "{err:?}");
    assert_install_command(&fx, &err.detail);
    assert_failed_during_last_stage(&run, &err);
    let (remote, local) = fx.split_log();
    assert!(remote.is_empty(), "the host downloaded: {remote:?}");
    assert_eq!(local.len(), 1, "{local:?}");
    fx.set_fault("ok", None);
}

/// A forced upload from the client's verified cache downloads nothing, and
/// still shows `DownloadingServer` while it fetches the copy to upload.
#[test]
fn an_upload_from_the_cache_reports_downloading() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    client.install(&fx, &["--upload-binary-over-ssh"], &[]).assert_ok();
    assert!(!client.cached().is_empty(), "the local download was not cached");
    fx.reset();
    fx.clear_log();

    let run = client.install(&fx, &["--upload-binary-over-ssh"], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert!(fx.log().is_empty(), "downloaded despite the cache: {:?}", fx.log());
    let stages = run.stages();
    assert_zed_order(&stages);
    assert_downloading_then_uploading(&stages);
}

/// The exact version already installed and intact: nothing is transferred.
#[test]
fn a_correct_existing_binary_means_no_transfer() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    client.install(&fx, &[], &[]).assert_ok();
    fx.clear_log();

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.default_binary());
    assert!(fx.log().is_empty(), "downloaded again: {:?}", fx.log());
    assert!(run.tried().is_empty(), "{:?}", run.tried());
    assert_eq!(
        run.stages(),
        [ConnectStatus::Connecting, ConnectStatus::Authenticating, ConnectStatus::Probing],
        "an existing binary needs no download, upload or extract"
    );
}

/// Read old, write new: a host an older release installed this exact
/// version on holds it as `hut-server-stable-{version}`. It is used as it is
/// (its daemon may hold live shells), with nothing transferred, and an
/// install never adds a second copy under the new name beside it.
#[test]
fn this_version_under_its_legacy_name_is_reused() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    client.install(&fx, &[], &[]).assert_ok();
    let dir = format!("{}/.hutsonlabs/conch/server", fx.home());
    let legacy = format!("{dir}/{}", legacy_binary_name(fx.release));
    fx.sh(&format!("mv {} {}", support::install::q(&fx.default_binary()), support::install::q(&legacy)));
    fx.clear_log();

    let run = client.install(&fx, &[], &[]);
    assert_eq!(run.assert_ok(), legacy, "the legacy binary is the one used");
    assert!(fx.log().is_empty(), "downloaded again: {:?}", fx.log());
    assert_eq!(fx.ls(&dir), [legacy_binary_name(fx.release)], "nothing added beside it, nothing pruned");
    assert_runs(&fx, &legacy);
}

/// A legacy-named binary of this version that fails verification is
/// replaced by a fresh install under the new name.
#[test]
fn a_corrupt_legacy_binary_is_replaced_under_the_new_name() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let dir = format!("{}/.hutsonlabs/conch/server", fx.home());
    let legacy = format!("{dir}/{}", legacy_binary_name(fx.release));
    fx.sh(&format!("mkdir -p {d} && printf corrupt > {l} && chmod 755 {l}", d = support::install::q(&dir), l = support::install::q(&legacy)));

    let binary = client.install(&fx, &[], &[]).assert_ok();
    assert_eq!(binary, fx.default_binary());
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert!(!fx.exists(&legacy), "the corrupt legacy binary is still there");
    assert_runs(&fx, &binary);
}

/// A binary whose hash the manifest doesn't list is rejected: after the one
/// reinstall it is a `Bug` at `Verify`, and nothing is left at the final
/// path to be run.
#[test]
fn a_wrong_sha_is_rejected_and_nothing_is_installed() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let manifest = fx.release.wrong_manifest.to_string_lossy().into_owned();

    let run = client.install(&fx, &[], &[("CONCH_SERVER_MANIFEST", &manifest)]);
    let err = run.assert_err();
    assert_eq!((err.stage, err.kind, err.remedy), (Stage::Verify, Kind::Bug, Remedy::CopyDiagnostics), "{err:?}");
    assert!(!err.retryable);
    // Both attempts are recorded, each naming the expected and actual hash.
    let mismatches = mentioning(&err.tried, WRONG_SHA);
    assert_eq!(mismatches.len(), 2, "{:?}", err.tried);
    assert!(mismatches.iter().all(|t| t.contains(&fx.release.binary_sha256)), "{:?}", err.tried);
    assert!(!fx.exists(&fx.default_binary()), "a rejected binary was left at the final path");
    assert_failed_during_last_stage(&run, &err);
}

/// A truncated download fails every try, and no partial file ever becomes
/// the binary.
#[test]
fn an_interrupted_transfer_leaves_no_binary() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.set_fault("truncate", None);

    let run = client.install(&fx, &[], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Download, Kind::Fixable, Remedy::CopyInstallCommand),
        "{err:?}"
    );
    assert!(!fx.exists(&fx.default_binary()), "a truncated download was installed");
    // curl three times (with backoff), wget once, then the local download.
    assert_eq!(err.tried.len(), 5, "{:?}", err.tried);
    assert!(err.tried[..3].iter().all(|t| t.contains("curl")), "{:?}", err.tried);
    assert!(err.tried[3].contains("wget"), "{:?}", err.tried);
    assert_install_command(&fx, &err.detail);
    let (remote, local) = fx.split_log();
    assert_eq!((remote.len(), local.len()), (4, 1), "remote {remote:?}, local {local:?}");
    assert!(fx.log().iter().all(|d| d.fault == "truncate"));
    assert_failed_during_last_stage(&run, &err);
}

/// One truncated download, then a clean retry: the retry starts from
/// scratch and installs the right binary.
#[test]
fn a_retry_after_an_interrupted_transfer_starts_clean() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.set_fault("truncate", Some(1));

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    let tried = run.tried();
    assert_eq!(tried.len(), 1, "{tried:?}");
    assert!(tried[0].contains("curl"), "{tried:?}");
    let faults: Vec<String> = fx.log().into_iter().map(|d| d.fault).collect();
    assert_eq!(faults, ["truncate", "ok"]);
    assert_eq!(fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home())), [binary_name(fx.release)], "temp files left behind");
}

// --- T3.4: self-healing -------------------------------------------------------------

/// GitHub rate-limits the host: curl is retried after 1 s and 4 s, wget is
/// tried once, then the client downloads and uploads.
#[test]
fn a_rate_limited_host_backs_off_then_the_client_uploads() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.set_fault("429", Some(4));

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);

    let tried = run.tried();
    assert_eq!(tried.len(), 4, "{tried:?}");
    assert!(tried[..3].iter().all(|t| t.contains("curl") && t.contains("429")), "{tried:?}");
    assert!(tried[3].contains("wget") && tried[3].contains("429"), "{tried:?}");

    let (remote, local) = fx.split_log();
    assert_eq!(remote.len(), 4, "{remote:?}");
    assert!(remote[..3].iter().all(|d| d.ua.starts_with("curl/")), "{remote:?}");
    assert!(remote[3].ua.starts_with("Wget/"), "{remote:?}");
    assert!(remote[1].t - remote[0].t >= 1.0, "no 1 s backoff: {remote:?}");
    assert!(remote[2].t - remote[1].t >= 4.0, "no 4 s backoff: {remote:?}");
    assert_eq!(local.len(), 1, "{local:?}");
    assert_eq!(local[0].fault, "ok");
    assert!(run.stages().contains(&ConnectStatus::UploadingServer), "{:?}", run.stages());
    assert_zed_order(&run.stages());
}

/// Forbidden everywhere, and nothing cached: `Fixable` at `Download`, with
/// the install command to copy, and every attempt in `tried`.
#[test]
fn forbidden_everywhere_gives_up_with_the_install_command() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    fx.set_fault("403", None);

    let run = client.install(&fx, &[], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Download, Kind::Fixable, Remedy::CopyInstallCommand),
        "{err:?}"
    );
    assert_eq!(err.tried.len(), 5, "{:?}", err.tried);
    assert!(err.tried.iter().all(|t| t.contains("403")), "{:?}", err.tried);
    assert!(err.tried[..3].iter().all(|t| t.contains("curl")), "{:?}", err.tried);
    assert!(err.tried[3].contains("wget"), "{:?}", err.tried);
    assert!(!fx.exists(&fx.default_binary()));
    assert_install_command(&fx, &err.detail);
    let (remote, local) = fx.split_log_reaching(4, 1);
    assert_eq!((remote.len(), local.len()), (4, 1), "remote {remote:?}, local {local:?}");
    assert_failed_during_last_stage(&run, &err);
}

/// With no route to the release from anywhere, a verified copy already in
/// the client's cache is uploaded, and the client downloads nothing.
#[test]
fn with_no_route_anywhere_the_local_cache_is_used() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    // Fill the cache the ordinary way: a forced upload downloads locally.
    client.install(&fx, &["--upload-binary-over-ssh"], &[]).assert_ok();
    assert!(!client.cached().is_empty(), "the local download was not cached");
    fx.reset();
    fx.clear_log();
    fx.set_fault("403", None);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    let (remote, local) = fx.split_log_reaching(4, 0);
    assert_eq!(remote.len(), 4, "curl ×3 and wget ×1 on the host: {remote:?}");
    assert!(local.is_empty(), "the client downloaded despite its cache: {local:?}");
    assert_eq!(run.tried().len(), 4, "{:?}", run.tried());
}

/// A corrupt binary at the final path is deleted and reinstalled once.
#[test]
fn a_corrupt_binary_is_reinstalled_once() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let corrupt = fx.plant_corrupt_binary(&fx.default_binary());

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.default_binary());
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);
    let tried = run.tried();
    assert_eq!(tried.len(), 1, "{tried:?}");
    assert!(tried[0].contains(&corrupt) && tried[0].contains(&fx.release.binary_sha256), "{tried:?}");
    assert_eq!(fx.log().len(), 1, "{:?}", fx.log());
}

/// A corrupt binary, and the reinstall is bad too: that is systematic, so
/// `Bug`, with both hashes in `tried`, and nothing left to run.
#[test]
fn a_second_corruption_is_a_bug() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let corrupt = fx.plant_corrupt_binary(&fx.default_binary());
    let manifest = fx.release.wrong_manifest.to_string_lossy().into_owned();

    let run = client.install(&fx, &[], &[("CONCH_SERVER_MANIFEST", &manifest)]);
    let err = run.assert_err();
    assert_eq!((err.stage, err.kind, err.remedy), (Stage::Verify, Kind::Bug, Remedy::CopyDiagnostics), "{err:?}");
    assert_eq!(err.tried.len(), 2, "{:?}", err.tried);
    assert!(err.tried[0].contains(&corrupt), "{:?}", err.tried);
    assert!(err.tried[1].contains(&fx.release.binary_sha256), "{:?}", err.tried);
    assert!(err.tried.iter().all(|t| t.contains(WRONG_SHA)), "{:?}", err.tried);
    assert_eq!(fx.log().len(), 1, "exactly one reinstall: {:?}", fx.log());
    assert!(!fx.exists(&fx.default_binary()), "a rejected binary was left at the final path");
    assert_failed_during_last_stage(&run, &err);
}

/// `$HOME` is `noexec` and no setting names another dir: after the
/// `$XDG_DATA_HOME` dir (also under `$HOME`) fails too, the user is asked for
/// `remote.server_dir`.
#[test]
fn a_noexec_home_without_the_setting_asks_for_a_server_dir() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Install, Kind::Fixable, Remedy::SetServerDirectory),
        "{err:?}"
    );
    assert!(err.detail.contains("remote.server_dir"), "the message doesn't name the setting: {}", err.detail);
    assert!(!mentioning(&err.tried, "term.hut/server").is_empty(), "{:?}", err.tried);
    assert!(!mentioning(&err.tried, "term-hut/server").is_empty(), "the XDG dir wasn't tried: {:?}", err.tried);
    assert_failed_during_last_stage(&run, &err);
}

/// `noexec` `$HOME`, with `remote.server_dir` set: the binary goes there,
/// after the default and XDG dirs were tried.
#[test]
fn a_noexec_home_falls_back_to_the_server_dir_setting() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &["--server-dir", support::install::SETTING_DIR], &[]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.setting_binary());
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);
    let tried = run.tried();
    assert!(!mentioning(&tried, "term.hut/server").is_empty(), "{tried:?}");
    assert!(!mentioning(&tried, "term-hut/server").is_empty(), "the XDG dir wasn't tried: {tried:?}");
    assert!(!fx.exists(&fx.default_binary()), "a binary that can't run was left in ~/.hutsonlabs/conch/server");
    assert!(!fx.exists(&fx.xdg_binary()), "a binary that can't run was left in the XDG dir");
}

/// A relative `remote.server_dir` would depend on the exec channel's working
/// directory, so it is refused, with the setting to fix, and nothing is
/// created for it.
#[test]
fn a_relative_server_dir_is_refused() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);
    fx.sh("rm -rf ~/hut-relative");

    let run = client.install(&fx, &["--server-dir", "hut-relative"], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Install, Kind::Fixable, Remedy::SetServerDirectory),
        "{err:?}"
    );
    let refused = mentioning(&err.tried, "absolute");
    assert_eq!(refused.len(), 1, "the relative setting wasn't refused as such: {:?}", err.tried);
    assert!(refused[0].contains("hut-relative"), "{:?}", err.tried);
    assert!(!fx.exists(&format!("{}/hut-relative", fx.home())), "the relative dir was created");
    assert_failed_during_last_stage(&run, &err);
}

/// A `remote.server_dir` that can't be created is reported by its exit
/// status alone: `tried` never carries the host's raw stderr, which may be
/// localized or name things that differ from run to run.
#[test]
fn an_uncreatable_server_dir_is_reported_without_stderr() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &["--server-dir", "/proc/hut-uncreatable"], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Install, Kind::Fixable, Remedy::SetServerDirectory),
        "{err:?}"
    );
    let refused = mentioning(&err.tried, "/proc/hut-uncreatable");
    assert_eq!(refused.len(), 1, "the setting's dir wasn't tried: {:?}", err.tried);
    assert!(refused[0].contains("exit"), "no exit status: {:?}", err.tried);
    for raw in ["mkdir", "No such file", "can't create directory", "Permission denied"] {
        assert!(!refused[0].contains(raw), "raw stderr ({raw:?}) in tried: {:?}", err.tried);
    }
}

/// A `remote.server_dir` that other users can write to would let them swap
/// the binary between its verification and its launch, so it is refused,
/// with the setting to fix, and nothing is installed there.
#[test]
fn a_server_dir_others_can_write_is_refused() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);
    fx.sh(&format!("mkdir -p {d} && chmod 777 {d}", d = support::install::SETTING_DIR));

    let run = client.install(&fx, &["--server-dir", support::install::SETTING_DIR], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Install, Kind::Fixable, Remedy::SetServerDirectory),
        "{err:?}"
    );
    let refused = mentioning(&err.tried, support::install::SETTING_DIR);
    assert!(refused.iter().any(|t| t.contains("writable")), "the open dir wasn't refused as such: {:?}", err.tried);
    assert!(!fx.exists(&fx.setting_binary()), "installed into a dir others can write");
    assert_failed_during_last_stage(&run, &err);
}

/// A full disk: old versions of this channel are pruned (keeping the
/// newest one older than ours, and other channels), then the install is
/// retried once and succeeds.
#[test]
fn a_full_disk_prunes_old_versions_then_retries() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("roomy", &["--small-home=16m"]);
    let client = Client::new(&fx);
    // The older versions prune takes free 13 MiB: room for the transfer
    // (the .gz and the binary it unpacks to, side by side) with margin.
    // Sized to the 3 MiB each all four had, they freed 6 MiB, which
    // conch-server outgrew with the holders (x86_64 musl: a 4.7 MB binary
    // from a 2 MB .gz). The nightly
    // that stays is small, so the four still fit the 16 MiB home.
    fx.sh(
        "rm -f ~/.fill && mkdir -p ~/.hutsonlabs/conch/server && cd ~/.hutsonlabs/conch/server && \
         for v in stable-0.0.1:6144 stable-0.0.2:6144 stable-0.0.3:1024 nightly-0.0.1:1024; do \
           f=hut-server-${v%:*}; dd if=/dev/zero of=$f bs=1024 count=${v#*:} 2>/dev/null && chmod 755 $f; \
         done && (dd if=/dev/zero of=~/.fill bs=64k 2>/dev/null || true) && \
         ! printf x > ~/.one-more-byte 2>/dev/null",
    );

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    let left = fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home()));
    assert_eq!(
        left,
        [
            binary_name(fx.release),
            "hut-server-nightly-0.0.1".to_string(),
        ],
        "prune keeps only the latest version, and other channels"
    );
    assert!(!mentioning(&run.tried(), "disk full").is_empty(), "{:?}", run.tried());
    fx.sh("rm -f ~/.fill");
}

/// A transfer the client never finished (the app quit mid-upload) leaves its
/// temp file behind. On a full disk, stale temps are reclaimed along with old
/// versions, while a recent one, which may be another client's transfer in
/// flight, is left alone.
#[test]
fn a_full_disk_reclaims_stale_transfer_temps() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("roomy", &["--small-home=16m"]);
    let client = Client::new(&fx);
    let stale = [format!("{}-download-4242.gz", binary_name(fx.release)), "hut-server-stable-0.0.1-download-17.gz".into()];
    let fresh = "hut-server-stable-0.0.1-download-99.gz".to_string();
    fx.sh(&format!(
        "rm -f ~/.fill && mkdir -p ~/.hutsonlabs/conch/server && cd ~/.hutsonlabs/conch/server && \
         for f in {a} {b}; do dd if=/dev/zero of=$f bs=1024 count=6144 2>/dev/null && touch -d 2000-01-01 $f; done && \
         dd if=/dev/zero of={fresh} bs=1024 count=1 2>/dev/null && \
         (dd if=/dev/zero of=~/.fill bs=64k 2>/dev/null || true) && \
         ! printf x > ~/.one-more-byte 2>/dev/null",
        a = support::install::q(&stale[0]),
        b = support::install::q(&stale[1]),
        fresh = support::install::q(&fresh),
    ));

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    let mut want = vec![fresh, binary_name(fx.release)];
    want.sort();
    assert_eq!(fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home())), want, "stale temps must go, a fresh one stays");
    assert!(!mentioning(&run.tried(), "disk full").is_empty(), "{:?}", run.tried());
    fx.sh("rm -f ~/.fill");
}

/// A full disk with nothing to prune: `Fixable`, naming the path and the
/// free space, after exactly one retry.
#[test]
fn a_full_disk_with_nothing_to_prune_is_fixable() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("full", &["--full-home"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let err = run.assert_err();
    assert_eq!((err.stage, err.kind, err.remedy), (Stage::Install, Kind::Fixable, Remedy::Retry), "{err:?}");
    assert!(err.detail.contains(fx.home()), "the message doesn't name the path: {}", err.detail);
    assert!(err.detail.contains("bytes free"), "the message doesn't give the free space: {}", err.detail);
    assert_eq!(mentioning(&err.tried, "disk full").len(), 2, "one prune-and-retry: {:?}", err.tried);
    assert!(!fx.exists(&fx.default_binary()));
    assert_failed_during_last_stage(&run, &err);
}

/// A host outside the supported targets is refused at `Probe`, before a
/// single byte moves.
#[test]
fn an_unsupported_host_fails_at_probe_with_zero_bytes_transferred() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("freebsd", &["--uname", "FreeBSD amd64"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let err = run.assert_err();
    assert_eq!(
        (err.stage, err.kind, err.remedy),
        (Stage::Probe, Kind::Unsupported, Remedy::OpenTerminalOnHost),
        "{err:?}"
    );
    assert!(err.tried.is_empty(), "nothing is tried on an unsupported host: {:?}", err.tried);
    assert!(err.detail.contains("FreeBSD"), "the message doesn't name the platform: {}", err.detail);
    assert!(fx.log().is_empty(), "bytes moved: {:?}", fx.log());
    assert!(fx.ls(&format!("{}/.hutsonlabs/conch/server", fx.home())).is_empty(), "something was uploaded");
    assert!(client.cached().is_empty(), "the client downloaded: {:?}", client.cached());
    assert_eq!(run.stages(), [ConnectStatus::Connecting, ConnectStatus::Authenticating, ConnectStatus::Probing]);
    assert_eq!(err.status, Some(ConnectStatus::Probing));
}

/// No sftp subsystem: the upload falls back to SCP, as Zed's does.
#[test]
fn a_refused_sftp_upload_falls_back_to_scp() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("no-sftp", &["--no-curl", "--no-wget", "--no-sftp"]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_runs(&fx, &binary);
    let tried = run.tried();
    assert_eq!(tried.len(), 1, "{tried:?}");
    assert!(tried[0].contains("sftp"), "{tried:?}");
}

// --- F2.1: the HUT_BUILD_REMOTE_SERVER dev path -----------------------------------------

/// `HUT_BUILD_REMOTE_SERVER=1` builds conch-server from this checkout for the
/// host, uploads it, and verifies it against its own hash: no download, and
/// a binary no manifest lists. The next connect without the override sees
/// that hash missing from the manifest and reinstalls the release.
#[test]
fn the_dev_build_is_uploaded_then_replaced_by_the_release() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[("HUT_BUILD_REMOTE_SERVER", "1")]);
    let binary = run.assert_ok();
    assert_eq!(binary, fx.default_binary(), "a dev build installs under the release name");
    assert!(fx.log().is_empty(), "a dev build downloaded: {:?}", fx.log());
    let dev_sha = fx.sha256(&binary);
    assert_ne!(dev_sha, fx.release.binary_sha256, "the release binary was installed, not a dev build");
    assert_runs(&fx, &binary);
    assert_downloading_then_uploading(&run.stages());

    let run = client.install(&fx, &[], &[]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256, "the dev build was kept");
    assert_eq!(fx.log().len(), 1, "{:?}", fx.log());
    assert!(run.tried().iter().any(|t| t.contains(&dev_sha)), "{:?}", run.tried());
}

/// `never` turns the dev path off: the release is installed as usual.
#[test]
fn the_dev_build_never_value_installs_the_release() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let run = client.install(&fx, &[], &[("HUT_BUILD_REMOTE_SERVER", "never")]);
    let binary = run.assert_ok();
    assert_eq!(fx.sha256(&binary), fx.release.binary_sha256);
    assert_eq!(fx.log().len(), 1, "{:?}", fx.log());
}

/// An off value (`0`, as Zed's `false`/`no`/`off`/`0`) builds only when the
/// host has no binary: a dev build already installed is reused as it is,
/// not replaced by the release, and nothing is downloaded.
#[test]
fn the_dev_build_off_value_reuses_an_installed_dev_build() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let binary = client.install(&fx, &[], &[("HUT_BUILD_REMOTE_SERVER", "1")]).assert_ok();
    let dev_sha = fx.sha256(&binary);
    assert_ne!(dev_sha, fx.release.binary_sha256, "the release binary was installed, not a dev build");
    fx.clear_log();

    let run = client.install(&fx, &[], &[("HUT_BUILD_REMOTE_SERVER", "0")]);
    let reused = run.assert_ok();
    assert_eq!(reused, binary);
    assert_eq!(fx.sha256(&reused), dev_sha, "the dev build was replaced");
    assert!(fx.log().is_empty(), "downloaded despite the installed dev build: {:?}", fx.log());
    assert!(run.tried().is_empty(), "{:?}", run.tried());
    assert!(!run.stages().contains(&ConnectStatus::UploadingServer), "{:?}", run.stages());
}
