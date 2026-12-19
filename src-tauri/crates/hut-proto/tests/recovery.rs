//! T1.6: `RemoteError` and the recovery-policy state machines, on a fake
//! clock (time is a `Duration` since the test's origin).
//!
//! One table-driven case per pure-logic row of the plan's "Forgive
//! automatically" table (docs/plans/remote-server.md §2). Rows and where they
//! are covered:
//! - "Remote download fails"                 → `install_chain` rows `remote_download_*`
//! - "Local download fails too"              → `install_chain` rows `local_download_*`
//! - "Interrupted transfer / partial .gz"    → `install_chain` row `interrupted_transfer`
//! - "Existing binary corrupt"               → `install_chain` rows `corrupt_*`
//! - "$HOME mounted noexec"                  → `install_chain` rows `noexec_*`
//! - "Disk full / quota"                     → `install_chain` rows `disk_full_*`, `prune_*`
//! - "Proto mismatch at handshake"           → `proto_mismatch_*`
//! - "Daemon crash (panic)"                  → `crash_loop_*`
//! - "Link drop / sleep / Wi-Fi change"      → `background_retry_*` (heartbeat.rs has Zed's half)
//! - "Host outside the supported targets"    → `install_chain` row `unsupported_host`
//!   (install_plan.rs has the probe half)
//!
//! Not pure logic, so covered elsewhere: "Socket path too long / NFS" and
//! "Stale pid file / orphan sockets" (hut-server lifecycle, T2.x/T2.10).
//!
//! §3 "Never lose work": `unacked_*` (read-retry vs verify-before-retry).
//! §5 "Tell the user once": `incident_*`.
//!
//! Zed parity rows (docs/plans/remote-server.md, "Zed behavior we copy exactly"):
//! - `zed_parity::install_fallback` — "remote download fails → client downloads
//!   locally and uploads over SFTP/SCP"

use std::time::Duration;

use hut_proto::hello::ProtoMismatch;
use hut_proto::install::{prune_candidates, Channel, Downloader, InstallPlan};
use hut_proto::recovery::{
    after_daemon_restart, classify, BackgroundRetry, CrashAction, CrashBreaker, HandshakeAction,
    HandshakeRecovery, IncidentLog, InstallAction, InstallRecovery, RecoveryEnv, RequestClass,
    ServerDir, StepOutcome, Unacked, UploadVia, BACKGROUND_RETRY_INITIAL, BACKGROUND_RETRY_MAX,
    CRASH_LOOP_LIMIT, CRASH_LOOP_WINDOW, DOWNLOAD_BACKOFF,
};
use hut_proto::{Kind, Remedy, RemoteError, Stage};

fn s(secs: u64) -> Duration {
    Duration::from_secs(secs)
}

// ---- install fallback chain ------------------------------------------------

const URL: &str = "https://hutsonlabs.com/conch/releases/download/v26.9.10/conch-server-stable-26.9.10-x86_64-unknown-linux-musl.gz";

fn remote_plan(tools: &[Downloader]) -> InstallPlan {
    InstallPlan::RemoteDownload { url: URL.into(), tools: tools.to_vec() }
}

fn local_plan() -> InstallPlan {
    InstallPlan::LocalDownloadThenUpload { url: URL.into() }
}

fn existing_plan() -> InstallPlan {
    InstallPlan::UseExisting { binary: "conch-server-stable-26.9.10".into() }
}

fn env() -> RecoveryEnv {
    RecoveryEnv {
        downloaders: vec![Downloader::Curl, Downloader::Wget],
        upload_forced: false,
        cache_has_version: false,
        server_dir_setting: None,
    }
}

fn curl(delay: u64) -> Exp {
    Exp::Act(InstallAction::RemoteDownload { tool: Downloader::Curl, delay: s(delay) })
}

fn wget(delay: u64) -> Exp {
    Exp::Act(InstallAction::RemoteDownload { tool: Downloader::Wget, delay: s(delay) })
}

fn act(a: InstallAction) -> Exp {
    Exp::Act(a)
}

fn fail(msg: &str) -> StepOutcome {
    StepOutcome::Failed(msg.into())
}

/// The action a step must produce.
#[derive(Debug)]
enum Exp {
    Act(InstallAction),
    GiveUp {
        stage: Stage,
        kind: Kind,
        remedy: Remedy,
        /// Substrings `detail` must contain.
        detail: &'static [&'static str],
        /// Substrings that must each appear in some `tried[]` entry.
        tried: &'static [&'static str],
    },
}

struct Case {
    row: &'static str,
    plan: InstallPlan,
    env: RecoveryEnv,
    start: Exp,
    steps: Vec<(StepOutcome, Exp)>,
}

fn check(row: &str, step: usize, got: &InstallAction, want: &Exp) {
    match (want, got) {
        (Exp::Act(w), g) => assert_eq!(g, w, "row {row}, step {step}"),
        (Exp::GiveUp { stage, kind, remedy, detail, tried }, InstallAction::GiveUp(e)) => {
            assert_eq!((e.stage, e.kind, e.remedy), (*stage, *kind, *remedy), "row {row}, step {step}: {e:?}");
            assert_eq!(e.retryable, *kind == Kind::Transient, "row {row}: retryable follows kind");
            for d in *detail {
                assert!(e.detail.contains(d), "row {row}: detail {:?} lacks {d:?}", e.detail);
            }
            for t in *tried {
                assert!(e.tried.iter().any(|x| x.contains(t)), "row {row}: tried {:?} lacks {t:?}", e.tried);
            }
        }
        (w, g) => panic!("row {row}, step {step}: expected {w:?}, got {g:?}"),
    }
}

fn run(case: Case) {
    let mut r = InstallRecovery::new(case.plan, case.env);
    check(case.row, 0, &r.start(), &case.start);
    for (i, (outcome, want)) in case.steps.into_iter().enumerate() {
        let got = r.on(outcome);
        check(case.row, i + 1, &got, &want);
    }
}

fn install_cases() -> Vec<Case> {
    use InstallAction::*;
    vec![
        // Remote download fails: curl with backoff 1 s, 4 s; then wget; then
        // download locally and upload via SFTP, falling back to SCP.
        Case {
            row: "remote_download_falls_back_to_upload",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![
                (fail("curl: 403"), curl(1)),
                (fail("curl: 429"), curl(4)),
                (fail("curl: TLS handshake failed"), wget(0)),
                (fail("wget: no route to host"), act(LocalDownload)),
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
                (fail("sftp: subsystem request failed"), act(Upload { via: UploadVia::Scp })),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        Case {
            row: "remote_download_uses_the_local_cache",
            plan: remote_plan(&[Downloader::Curl]),
            env: RecoveryEnv { cache_has_version: true, ..env() },
            start: curl(0),
            steps: vec![
                (fail("curl: 403"), curl(1)),
                (fail("curl: 403"), curl(4)),
                (fail("curl: 403"), act(UseLocalCache)),
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        Case {
            row: "remote_download_backoff_goes_to_the_first_tool",
            plan: remote_plan(&[Downloader::Wget]),
            env: RecoveryEnv { downloaders: vec![Downloader::Wget], ..env() },
            start: wget(0),
            steps: vec![
                (fail("wget: 429"), wget(1)),
                (fail("wget: 429"), wget(4)),
                (fail("wget: 429"), act(LocalDownload)),
            ],
        },
        Case {
            row: "remote_download_first_try_succeeds",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![(StepOutcome::Ok, act(Verify)), (StepOutcome::Ok, act(Done))],
        },
        Case {
            row: "remote_download_upload_fails_both_ways",
            plan: local_plan(),
            env: RecoveryEnv { upload_forced: true, ..env() },
            start: act(LocalDownload),
            steps: vec![
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
                (fail("sftp: permission denied"), act(Upload { via: UploadVia::Scp })),
                (
                    fail("scp: permission denied"),
                    Exp::GiveUp {
                        stage: Stage::Upload,
                        kind: Kind::Transient,
                        remedy: Remedy::Retry,
                        detail: &[],
                        tried: &["sftp: permission denied", "scp: permission denied"],
                    },
                ),
            ],
        },
        // Local download fails too: the cache if it has this version,
        // otherwise Fixable with the "Copy install command" remedy.
        Case {
            row: "local_download_fails_without_cache",
            plan: local_plan(),
            env: env(),
            start: act(LocalDownload),
            steps: vec![(
                fail("github.com: no route to host"),
                Exp::GiveUp {
                    stage: Stage::Download,
                    kind: Kind::Fixable,
                    remedy: Remedy::CopyInstallCommand,
                    detail: &[],
                    tried: &["github.com: no route to host"],
                },
            )],
        },
        Case {
            row: "local_download_skipped_when_cached",
            plan: local_plan(),
            env: RecoveryEnv { cache_has_version: true, ..env() },
            start: act(UseLocalCache),
            steps: vec![
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        Case {
            row: "local_download_after_the_whole_remote_chain",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![
                (fail("curl: 403"), curl(1)),
                (fail("curl: 403"), curl(4)),
                (fail("curl: 403"), wget(0)),
                (fail("wget: 403"), act(LocalDownload)),
                (
                    fail("local: 403"),
                    Exp::GiveUp {
                        stage: Stage::Download,
                        kind: Kind::Fixable,
                        remedy: Remedy::CopyInstallCommand,
                        detail: &[],
                        tried: &["curl: 403", "wget: 403", "local: 403"],
                    },
                ),
            ],
        },
        // Interrupted transfer: the retry starts clean (same step, backoff).
        Case {
            row: "interrupted_transfer",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![
                (fail("curl: (18) transfer closed with 1048576 bytes remaining"), curl(1)),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        // Existing binary corrupt: delete it and reinstall once; a second
        // failure is Bug with both hashes in tried[].
        Case {
            row: "corrupt_existing_is_reinstalled_once",
            plan: existing_plan(),
            env: env(),
            start: act(Verify),
            steps: vec![
                (StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad1".into() }, act(DeleteInstalled)),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        Case {
            row: "corrupt_twice_is_a_bug",
            plan: existing_plan(),
            env: env(),
            start: act(Verify),
            steps: vec![
                (StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad1".into() }, act(DeleteInstalled)),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (
                    StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad2".into() },
                    Exp::GiveUp {
                        stage: Stage::Verify,
                        kind: Kind::Bug,
                        remedy: Remedy::CopyDiagnostics,
                        detail: &[],
                        tried: &["bad1", "bad2"],
                    },
                ),
            ],
        },
        Case {
            row: "corrupt_reinstall_honours_forced_upload",
            plan: existing_plan(),
            env: RecoveryEnv { upload_forced: true, ..env() },
            start: act(Verify),
            steps: vec![
                (StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad1".into() }, act(DeleteInstalled)),
                (StepOutcome::Ok, act(LocalDownload)),
            ],
        },
        Case {
            row: "corrupt_fresh_download_counts_toward_the_same_budget",
            plan: remote_plan(&[Downloader::Curl]),
            env: RecoveryEnv { downloaders: vec![Downloader::Curl], ..env() },
            start: curl(0),
            steps: vec![
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad1".into() }, act(DeleteInstalled)),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (
                    StepOutcome::VerifyMismatch { expected: "e0".into(), actual: "bad2".into() },
                    Exp::GiveUp {
                        stage: Stage::Verify,
                        kind: Kind::Bug,
                        remedy: Remedy::CopyDiagnostics,
                        detail: &[],
                        tried: &["bad1", "bad2"],
                    },
                ),
            ],
        },
        // noexec home: $XDG_DATA_HOME/term-hut/server, then the
        // remote.server_dir setting, then Fixable naming the setting.
        Case {
            row: "noexec_tries_xdg_then_the_setting",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: RecoveryEnv { server_dir_setting: Some("/opt/hut".into()), ..env() },
            start: curl(0),
            steps: vec![
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::ExecDenied("Permission denied".into()), act(UseServerDir(ServerDir::XdgData))),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (
                    StepOutcome::ExecDenied("Permission denied".into()),
                    act(UseServerDir(ServerDir::Setting("/opt/hut".into()))),
                ),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (
                    StepOutcome::ExecDenied("Permission denied".into()),
                    Exp::GiveUp {
                        stage: Stage::Install,
                        kind: Kind::Fixable,
                        remedy: Remedy::SetServerDirectory,
                        detail: &["remote.server_dir"],
                        tried: &["Permission denied"],
                    },
                ),
            ],
        },
        Case {
            row: "noexec_without_a_setting",
            plan: existing_plan(),
            env: env(),
            start: act(Verify),
            steps: vec![
                (StepOutcome::ExecDenied("Permission denied".into()), act(UseServerDir(ServerDir::XdgData))),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (
                    StepOutcome::ExecDenied("Permission denied".into()),
                    Exp::GiveUp {
                        stage: Stage::Install,
                        kind: Kind::Fixable,
                        remedy: Remedy::SetServerDirectory,
                        detail: &["remote.server_dir"],
                        tried: &[],
                    },
                ),
            ],
        },
        Case {
            row: "noexec_alternate_dir_works",
            plan: existing_plan(),
            env: env(),
            start: act(Verify),
            steps: vec![
                (StepOutcome::ExecDenied("Permission denied".into()), act(UseServerDir(ServerDir::XdgData))),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        // Disk full: prune old versions, retry the failed step once;
        // otherwise Fixable with the path and the free space.
        Case {
            row: "disk_full_prunes_and_retries",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![
                (StepOutcome::DiskFull { path: "/home/u/.hutsonlabs/term.hut/server".into(), free_bytes: 4096 }, act(PruneOldVersions)),
                (StepOutcome::Ok, curl(0)),
                (StepOutcome::Ok, act(Verify)),
                (StepOutcome::Ok, act(Done)),
            ],
        },
        Case {
            row: "disk_full_during_upload_retries_the_upload",
            plan: local_plan(),
            env: env(),
            start: act(LocalDownload),
            steps: vec![
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
                (StepOutcome::DiskFull { path: "/home/u/.hutsonlabs/term.hut/server".into(), free_bytes: 0 }, act(PruneOldVersions)),
                (StepOutcome::Ok, act(Upload { via: UploadVia::Sftp })),
            ],
        },
        Case {
            row: "disk_full_twice_is_fixable",
            plan: remote_plan(&[Downloader::Curl, Downloader::Wget]),
            env: env(),
            start: curl(0),
            steps: vec![
                (StepOutcome::DiskFull { path: "/home/u/.hutsonlabs/term.hut/server".into(), free_bytes: 4096 }, act(PruneOldVersions)),
                (StepOutcome::Ok, curl(0)),
                (
                    StepOutcome::DiskFull { path: "/home/u/.hutsonlabs/term.hut/server".into(), free_bytes: 2048 },
                    Exp::GiveUp {
                        stage: Stage::Install,
                        kind: Kind::Fixable,
                        remedy: Remedy::Retry,
                        detail: &["/home/u/.hutsonlabs/term.hut/server", "2048"],
                        tried: &[],
                    },
                ),
            ],
        },
        // Host outside the supported targets: Unsupported at Probe, before
        // any download.
        Case {
            row: "unsupported_host",
            plan: InstallPlan::Unsupported { why: "FreeBSD amd64".into() },
            env: env(),
            start: Exp::GiveUp {
                stage: Stage::Probe,
                kind: Kind::Unsupported,
                remedy: Remedy::OpenTerminalOnHost,
                detail: &["FreeBSD amd64"],
                tried: &[],
            },
            steps: vec![],
        },
    ]
}

#[test]
fn install_chain() {
    let cases = install_cases();
    let mut rows: Vec<&str> = cases.iter().map(|c| c.row).collect();
    rows.sort();
    rows.dedup();
    assert_eq!(rows.len(), cases.len(), "row names are unique");
    for case in cases {
        run(case);
    }
}

#[test]
fn install_chain_records_every_failure_in_order() {
    let mut r = InstallRecovery::new(remote_plan(&[Downloader::Curl, Downloader::Wget]), env());
    r.start();
    for msg in ["curl: 403", "curl: 429", "curl: 503", "wget: 403"] {
        r.on(fail(msg));
    }
    assert_eq!(r.tried(), ["curl: 403", "curl: 429", "curl: 503", "wget: 403"]);
}

/// "A recovery never repeats forever": whatever keeps going wrong, every plan
/// reaches `GiveUp` in a bounded number of steps.
#[test]
fn install_chain_always_terminates() {
    let setting = RecoveryEnv { server_dir_setting: Some("/opt/hut".into()), cache_has_version: true, ..env() };
    let plans = [remote_plan(&[Downloader::Curl, Downloader::Wget]), local_plan(), existing_plan()];
    let outcomes: [fn(usize) -> StepOutcome; 4] = [
        |i| StepOutcome::Failed(format!("fail {i}")),
        |i| StepOutcome::VerifyMismatch { expected: "e".into(), actual: format!("a{i}") },
        |i| StepOutcome::ExecDenied(format!("denied {i}")),
        |i| StepOutcome::DiskFull { path: "/h".into(), free_bytes: i as u64 },
    ];
    for plan in plans {
        for bad in outcomes {
            let mut r = InstallRecovery::new(plan.clone(), setting.clone());
            let mut a = r.start();
            let mut steps = 0;
            // Succeed at every step except the kind under test, which fails.
            while !matches!(a, InstallAction::GiveUp(_) | InstallAction::Done) {
                steps += 1;
                assert!(steps < 50, "plan {plan:?} never gave up; stuck at {a:?}");
                let failing = matches!(
                    (&a, bad(0)),
                    (InstallAction::Verify, StepOutcome::VerifyMismatch { .. } | StepOutcome::ExecDenied(_))
                        | (
                            InstallAction::RemoteDownload { .. } | InstallAction::LocalDownload | InstallAction::Upload { .. },
                            StepOutcome::Failed(_) | StepOutcome::DiskFull { .. },
                        )
                );
                a = r.on(if failing { bad(steps) } else { StepOutcome::Ok });
            }
        }
    }
}

mod zed_parity {
    use super::*;

    /// Zed: remote download impossible → download locally, upload over
    /// SFTP, falling back to SCP.
    #[test]
    fn install_fallback() {
        run(Case {
            row: "zed_install_fallback",
            plan: local_plan(),
            env: RecoveryEnv { upload_forced: true, ..env() },
            start: act(InstallAction::LocalDownload),
            steps: vec![
                (StepOutcome::Ok, act(InstallAction::Upload { via: UploadVia::Sftp })),
                (fail("sftp: no subsystem"), act(InstallAction::Upload { via: UploadVia::Scp })),
                (StepOutcome::Ok, act(InstallAction::Verify)),
                (StepOutcome::Ok, act(InstallAction::Done)),
            ],
        });
    }
}

#[test]
fn download_backoff_constants() {
    assert_eq!(DOWNLOAD_BACKOFF, [s(1), s(4)]);
}

#[test]
fn prune_keeps_current_and_previous_by_version_not_by_string() {
    let installed: Vec<String> = [
        "conch-server-stable-26.9.9",
        "conch-server-stable-26.10.0",
        "conch-server-stable-26.9.10",
        "conch-server-stable-26.8.54",
        "conch-server-nightly-26.9.1",
        "conch-server-stable-26.10.0.gz",
        "notes.txt",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let mut got = prune_candidates(&installed, Channel::Stable, "26.10.0");
    got.sort();
    assert_eq!(got, vec!["conch-server-stable-26.8.54", "conch-server-stable-26.9.10", "conch-server-stable-26.9.9"]);
}

#[test]
fn prune_with_nothing_old_is_empty() {
    let installed = vec!["conch-server-stable-26.9.10".to_string(), "hut-server-stable-26.9.10".to_string()];
    assert!(prune_candidates(&installed, Channel::Stable, "26.9.10").is_empty());
}

// ---- handshake -------------------------------------------------------------

#[test]
fn proto_mismatch_restarts_the_daemon_once_then_is_a_bug() {
    let mut h = HandshakeRecovery::new();
    let m = ProtoMismatch { ours: 2, theirs: 1 };
    assert_eq!(h.on_mismatch(m), HandshakeAction::RestartDaemon);
    match h.on_mismatch(m) {
        HandshakeAction::GiveUp(e) => {
            assert_eq!((e.stage, e.kind), (Stage::Handshake, Kind::Bug));
            assert!(!e.retryable);
        }
        other => panic!("second mismatch must give up, got {other:?}"),
    }
}

// ---- crash-loop breaker ----------------------------------------------------

#[test]
fn crash_loop_trips_on_the_third_crash_within_five_minutes() {
    assert_eq!(CRASH_LOOP_LIMIT, 3);
    assert_eq!(CRASH_LOOP_WINDOW, s(300));
    let mut b = CrashBreaker::new();
    assert_eq!(b.on_crash(s(0), "panicked at fs.rs:1"), CrashAction::Restart);
    assert_eq!(b.on_crash(s(100), "panicked at fs.rs:2"), CrashAction::Restart);
    match b.on_crash(s(299), "panicked at fs.rs:3") {
        CrashAction::Trip(e) => {
            assert_eq!((e.stage, e.kind, e.remedy), (Stage::Session, Kind::Bug, Remedy::ShowServerLog));
            assert!(e.detail.contains("panicked at fs.rs:3"), "the panic text from the log: {:?}", e.detail);
        }
        other => panic!("expected the breaker to trip, got {other:?}"),
    }
}

#[test]
fn crash_loop_window_slides() {
    let mut b = CrashBreaker::new();
    assert_eq!(b.on_crash(s(0), "p"), CrashAction::Restart);
    assert_eq!(b.on_crash(s(200), "p"), CrashAction::Restart);
    assert_eq!(b.on_crash(s(301), "p"), CrashAction::Restart, "the crash at 0 s has left the window");
    assert!(matches!(b.on_crash(s(350), "p"), CrashAction::Trip(_)), "200, 301, 350 are within 5 min");
}

#[test]
fn crash_loop_spread_out_crashes_never_trip() {
    let mut b = CrashBreaker::new();
    for i in 0..20 {
        assert_eq!(b.on_crash(s(i * 200), "p"), CrashAction::Restart, "crash {i}");
    }
}

// ---- background retry --------------------------------------------------------

#[test]
fn background_retry_backs_off_from_30s_to_5min() {
    assert_eq!(BACKGROUND_RETRY_INITIAL, s(30));
    assert_eq!(BACKGROUND_RETRY_MAX, s(300));
    let mut r = BackgroundRetry::new(s(100));
    assert_eq!(r.next_attempt_at(), s(130));
    let mut now = 130;
    for delay in [60, 120, 240, 300, 300, 300] {
        r.on_failed(s(now));
        assert_eq!(r.next_attempt_at(), s(now + delay), "after a failure at {now}s");
        now += delay;
    }
}

#[test]
fn background_retry_resets_on_wake() {
    let mut r = BackgroundRetry::new(s(0));
    for now in [30, 90, 210, 450] {
        r.on_failed(s(now));
    }
    r.on_wake(s(500));
    assert_eq!(r.next_attempt_at(), s(500), "a wake retries immediately");
    r.on_failed(s(500));
    assert_eq!(r.next_attempt_at(), s(530), "and the backoff starts over");
}

#[test]
fn background_retry_resets_on_network_change() {
    let mut r = BackgroundRetry::new(s(0));
    for now in [30, 90, 210] {
        r.on_failed(s(now));
    }
    r.on_network_change(s(250));
    assert_eq!(r.next_attempt_at(), s(250));
    r.on_failed(s(251));
    assert_eq!(r.next_attempt_at(), s(281));
}

// ---- §3: unacknowledged requests after a daemon restart ---------------------

#[test]
fn unacked_reads_are_resent_and_mutations_verified_first() {
    let reads = [
        "fs_list", "fs_read_text", "fs_read_bytes", "fs_read_head", "fs_search", "content_search",
        "git_status", "git_diff_stat", "git_log", "git_branches", "agents_list", "lsp_hover",
    ];
    let mutations = [
        "fs_write_text", "fs_create", "fs_rename", "fs_trash", "fs_copy_in", "new_agent_launch",
        "git_commit", "git_checkout", "git_stage", "claude_trust_grant",
    ];
    for cmd in reads {
        assert_eq!(classify(cmd), RequestClass::Read, "{cmd}");
        assert_eq!(after_daemon_restart(cmd), Unacked::Resend, "{cmd}");
    }
    for cmd in mutations {
        assert_eq!(classify(cmd), RequestClass::Mutation, "{cmd}");
        assert_eq!(after_daemon_restart(cmd), Unacked::VerifyFirst, "{cmd}");
    }
}

#[test]
fn unacked_unknown_commands_are_treated_as_mutations() {
    assert_eq!(classify("frobnicate_everything"), RequestClass::Mutation);
    assert_eq!(after_daemon_restart("frobnicate_everything"), Unacked::VerifyFirst);
}

// ---- §5: one incident, one message -----------------------------------------

fn err(stage: Stage) -> RemoteError {
    RemoteError::new(stage, Kind::Transient, Remedy::Retry)
}

#[test]
fn incident_one_message_per_workspace_per_incident() {
    let mut log = IncidentLog::new();
    let first = log.report("ws-build-box", err(Stage::Session));
    assert_eq!(first, Some(err(Stage::Session)));
    for stage in [Stage::Command, Stage::Command, Stage::Session, Stage::Spawn] {
        assert_eq!(log.report("ws-build-box", err(stage)), None, "already showing an incident");
    }
    assert_eq!(log.suppressed("ws-build-box"), 4);

    assert!(log.report("ws-laptop", err(Stage::Connect)).is_some(), "another workspace is its own incident");
    assert_eq!(log.suppressed("ws-laptop"), 0);
}

#[test]
fn incident_resolving_opens_the_next_one() {
    let mut log = IncidentLog::new();
    assert!(log.report("ws", err(Stage::Session)).is_some());
    assert!(log.report("ws", err(Stage::Session)).is_none());
    log.resolve("ws");
    assert_eq!(log.suppressed("ws"), 0);
    assert!(log.report("ws", err(Stage::Session)).is_some(), "a new incident after recovery");
}

// ---- RemoteError --------------------------------------------------------------

#[test]
fn remote_error_retryable_follows_kind() {
    for (kind, retryable) in
        [(Kind::Transient, true), (Kind::Fixable, false), (Kind::Unsupported, false), (Kind::Bug, false)]
    {
        let e = RemoteError::new(Stage::Download, kind, Remedy::Retry);
        assert_eq!(e.retryable, retryable, "{kind:?}");
        assert_eq!((e.stage, e.kind, e.remedy), (Stage::Download, kind, Remedy::Retry));
        assert!(e.tried.is_empty());
        assert!(e.detail.is_empty());
    }
}
