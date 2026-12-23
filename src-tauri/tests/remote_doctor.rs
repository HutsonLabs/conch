//! `th remote doctor <ssh-host>` (docs/plans/remote-server.md, §5 and T3.5).
//!
//! Doctor runs each stage of a connection in order (connect, auth, probe,
//! install, spawn, handshake, ping, one read) and reports each with
//! pass/fail and its `RemoteError`. The UI's "Copy diagnostics" is the same
//! report, and CI uses it as an oracle, so what matters most is that it can't
//! drift from the real path: for every fixture switch, doctor's error must be
//! exactly the `RemoteError` that `th remote install` (the connect path)
//! returns for the same host in the same state.
//!
//! Uses the install suites' harness (`support::install`). Gated behind
//! `HUT_SSH_IT=1`:
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_doctor
//! ```

mod support;

use hut_proto::codec::encode_frame;
use hut_proto::envelope::Payload;
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::proxy_exit::remote_error_for_exit;
use hut_proto::{ConnectStatus, Envelope, Kind, Remedy, RemoteError, Stage};
use serde_json::Value;
use support::install::{enabled, serial, Client, DoctorRun, Fixture, SshSetup};

const SUITE: &str = "remote_doctor";

/// Doctor's stages, in the order it runs them.
const CHECKS: [&str; 8] = ["connect", "auth", "probe", "install", "spawn", "handshake", "ping", "read"];

/// The `--json` report (`remote::doctor::Report`).
fn report(run: &DoctorRun) -> Value {
    serde_json::from_str(run.stdout.trim()).unwrap_or_else(|e| {
        panic!("doctor --json printed no JSON report ({e}; exit {}):\n{}\n{}", run.code, run.stdout, run.stderr)
    })
}

/// The report's check names, in order, with whether each passed.
fn checks(report: &Value) -> Vec<(String, bool)> {
    report["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("no checks in {report}"))
        .iter()
        .map(|c| (c["check"].as_str().unwrap().to_string(), c["ok"].as_bool().unwrap()))
        .collect()
}

/// Assert the report stops at `failed`: every earlier check passed, `failed`
/// failed with the report's error, and nothing after it ran. Returns that
/// error.
fn assert_fails_at(run: &DoctorRun, failed: &str) -> RemoteError {
    let report = report(run);
    assert_ne!(run.code, 0, "doctor exits non-zero when a stage fails");
    assert_eq!(report["ok"], Value::Bool(false), "{report}");
    let at = CHECKS.iter().position(|c| *c == failed).unwrap();
    let want: Vec<(String, bool)> =
        CHECKS[..=at].iter().enumerate().map(|(i, c)| (c.to_string(), i < at)).collect();
    assert_eq!(checks(&report), want, "{report}");
    let err: RemoteError = serde_json::from_value(report["error"].clone()).expect("report error is a RemoteError");
    let row: RemoteError =
        serde_json::from_value(report["checks"][at]["error"].clone()).expect("failed check carries its RemoteError");
    assert_eq!(row, err, "the failed check's error is not the report's");
    err
}

/// Run the install path, then put the host back exactly as it was and run
/// doctor on it: both must give up with the same `RemoteError`, and doctor
/// must name `failed` as the stage that failed.
fn same_error_as_install(fx: &Fixture, client: &Client, flags: &[&str], env: &[(&str, &str)], failed: &str, setup: impl Fn()) {
    fx.reset();
    setup();
    fx.clear_log();
    let install = client.install(fx, flags, env).assert_err();

    fx.reset();
    setup();
    fx.clear_log();
    let mut args = vec!["--json"];
    args.extend_from_slice(flags);
    let doctor = assert_fails_at(&client.doctor(fx, &args, env), failed);
    assert_eq!(doctor, install, "doctor and the install path disagree");
}

// --- a healthy host ------------------------------------------------------------------

/// Every stage runs, in order, and the ones up to a working server pass.
#[test]
fn doctor_runs_every_stage_in_order_on_a_healthy_host() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);

    let run = client.doctor(&fx, &["--json"], &[]);
    let report = report(&run);
    let got = checks(&report);
    let names: Vec<&str> = got.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, CHECKS, "{report}");
    // `read` needs the server's fs handlers (Phase 4), so only the stages
    // up to a live, answering server are pinned here.
    for (name, ok) in &got[..7] {
        assert!(ok, "{name} failed on a healthy host: {report}");
    }
    assert_eq!(fx.sha256(&fx.default_binary()), fx.release.binary_sha256, "doctor didn't install the server");
    // Once install passed, the host's live holders per version (#41).
    assert!(report["holders"]["Ok"]["by_version"].is_object(), "no holders listing: {report}");
    // And the workspace's daemon for this account × version (#54): its
    // identifier, whether it runs, and the clients it serves. Doctor's own
    // proxy runs under an identifier of its own, so it is never that one.
    let daemon = &report["daemon"]["Ok"];
    assert!(daemon["identifier"].as_str().is_some_and(|id| !id.is_empty()), "no daemon status: {report}");
    assert_ne!(daemon["identifier"], "doctor", "{report}");
    assert!(daemon["running"].is_boolean(), "{report}");
    assert!(daemon["clients"].is_array(), "{report}");

    // The text report has a line for it.
    let run = client.doctor(&fx, &[], &[]);
    let line = run.stdout.lines().find(|l| l.split_whitespace().next() == Some("daemon"));
    let line = line.unwrap_or_else(|| panic!("no daemon line:\n{}", run.stdout));
    let id = daemon["identifier"].as_str().unwrap();
    assert!(line.contains(&format!("{id}: ")), "{line}");
    assert!(line.contains("running"), "{line}");
}

/// Without `--json`, each stage is one line naming it and saying pass or
/// fail; the failure prints its error.
#[test]
fn doctor_prints_each_stage_with_pass_or_fail() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("freebsd", &["--uname", "FreeBSD amd64"]);
    let client = Client::new(&fx);

    let run = client.doctor(&fx, &[], &[]);
    assert_ne!(run.code, 0, "doctor exits non-zero when a stage fails");
    let line = |name: &str| {
        run.stdout
            .lines()
            .find(|l| l.split_whitespace().next() == Some(name))
            .unwrap_or_else(|| panic!("no line for {name}:\n{}", run.stdout))
            .to_string()
    };
    assert!(line("connect").contains("pass"), "{}", run.stdout);
    assert!(line("auth").contains("pass"), "{}", run.stdout);
    let probe = line("probe");
    assert!(probe.contains("fail"), "{}", run.stdout);
    assert!(run.stdout.contains("unsupported"), "the error's kind isn't printed:\n{}", run.stdout);
    assert!(run.stdout.contains("FreeBSD"), "the error's detail isn't printed:\n{}", run.stdout);
    assert!(
        !run.stdout.lines().any(|l| l.split_whitespace().next() == Some("install")),
        "stages after the failure ran:\n{}",
        run.stdout
    );
}

// --- doctor's own checks: a server that installs but doesn't work ----------------------

/// Plant a stand-in conch-server at the default path that install accepts (a
/// manifest vouches for its hash, and `version` prints the release's), and
/// whose `proxy` runs `proxy_body`. Returns that manifest's path, for
/// `HUT_SERVER_MANIFEST`.
fn plant_server(fx: &Fixture, proxy_body: &str) -> String {
    let script = format!(
        "#!/bin/sh\ncase \"$1\" in\nversion) echo {version} ;;\nproxy) {proxy_body} ;;\n*) exit 64 ;;\nesac\n",
        version = fx.release.version
    );
    let sha = fx.plant_script(&fx.default_binary(), &script);
    fx.release.manifest_vouching_for(&sha).to_string_lossy().into_owned()
}

/// A proxy that exits before answering `Hello` fails `spawn`, and its exit
/// status says why (`hut_proto::proxy_exit`): here 93, a state dir that
/// isn't private. The text report prints the same row.
#[test]
fn a_proxy_that_exits_before_hello_fails_spawn_with_its_exit_error() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let manifest = plant_server(&fx, "exit 93");
    let env = [("CONCH_SERVER_MANIFEST", manifest.as_str())];

    let err = assert_fails_at(&client.doctor(&fx, &["--json"], &env), "spawn");
    let want = remote_error_for_exit(Some(93));
    assert_eq!((err.stage, err.kind, err.remedy), (want.stage, want.kind, want.remedy), "{err:?}");
    assert_eq!(err.detail, want.detail);
    assert_eq!(err.status, Some(ConnectStatus::StartingProxy), "{err:?}");

    let run = client.doctor(&fx, &[], &env);
    assert_ne!(run.code, 0, "doctor exits non-zero when a stage fails");
    let spawn = run.stdout.lines().find(|l| l.split_whitespace().next() == Some("spawn"));
    assert!(spawn.is_some_and(|l| l.contains("fail")), "no failing spawn line:\n{}", run.stdout);
    assert!(run.stdout.contains("proxy exit 93"), "the error's detail isn't printed:\n{}", run.stdout);
    assert!(
        !run.stdout.lines().any(|l| l.split_whitespace().next() == Some("handshake")),
        "stages after the failure ran:\n{}",
        run.stdout
    );
}

/// A server that answers `Hello` with another protocol version (an old
/// daemon still running) fails `handshake` as a `Bug`, naming both versions.
#[test]
fn a_protocol_mismatch_fails_the_handshake() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    // The reply to doctor's first request (id 1), sent as soon as the proxy
    // starts; then hold the channel open until doctor hangs up.
    let theirs = Envelope {
        id: 1,
        responding_to: Some(1),
        ack_id: None,
        payload: Some(Payload::Hello(Hello { proto: PROTO_VERSION + 1, build: "0.0.1".to_string(), caps: Vec::new(), ..Default::default() })),
    };
    let octal: String = encode_frame(&theirs).unwrap().iter().map(|b| format!("\\{b:03o}")).collect();
    let manifest = plant_server(&fx, &format!("printf '{octal}'; cat >/dev/null"));

    let run = client.doctor(&fx, &["--json"], &[("CONCH_SERVER_MANIFEST", &manifest)]);
    let err = assert_fails_at(&run, "handshake");
    assert_eq!((err.stage, err.kind, err.remedy), (Stage::Handshake, Kind::Bug, Remedy::CopyDiagnostics), "{err:?}");
    assert_eq!(err.status, Some(ConnectStatus::Handshaking), "{err:?}");
    assert!(err.detail.contains("protocol mismatch"), "{}", err.detail);
    assert!(err.detail.contains(&(PROTO_VERSION + 1).to_string()), "the server's version isn't named: {}", err.detail);
}

// --- doctor's error is the install path's, per fixture switch ----------------------------

#[test]
fn unsupported_host_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("freebsd", &["--uname", "FreeBSD amd64"]);
    let client = Client::new(&fx);
    same_error_as_install(&fx, &client, &[], &[], "probe", || {});
}

#[test]
fn noexec_home_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("noexec", &["--noexec-home"]);
    let client = Client::new(&fx);
    same_error_as_install(&fx, &client, &[], &[], "install", || {});
}

#[test]
fn full_disk_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("full", &["--full-home"]);
    let client = Client::new(&fx);
    same_error_as_install(&fx, &client, &[], &[], "install", || {});
}

#[test]
fn wrong_sha_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let manifest = fx.release.wrong_manifest.to_string_lossy().into_owned();
    same_error_as_install(&fx, &client, &[], &[("CONCH_SERVER_MANIFEST", &manifest)], "install", || {});
}

#[test]
fn second_corruption_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    let manifest = fx.release.wrong_manifest.to_string_lossy().into_owned();
    same_error_as_install(&fx, &client, &[], &[("CONCH_SERVER_MANIFEST", &manifest)], "install", || {
        fx.plant_corrupt_binary(&fx.default_binary());
    });
}

#[test]
fn forbidden_everywhere_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    same_error_as_install(&fx, &client, &[], &[], "install", || fx.set_fault("403", None));
    fx.set_fault("ok", None);
}

#[test]
fn interrupted_transfer_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::new(&fx);
    same_error_as_install(&fx, &client, &[], &[], "install", || fx.set_fault("truncate", None));
    fx.set_fault("ok", None);
}

/// An unknown host key stops the connection before auth.
#[test]
fn unknown_host_key_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::with(&fx, SshSetup::UnknownHostKey);
    same_error_as_install(&fx, &client, &[], &[], "connect", || {});
    let err = client.install(&fx, &[], &[]).assert_err();
    assert_eq!(err.stage, Stage::HostKey, "{err:?}");
}

/// No usable identity: the connection is made, auth fails.
#[test]
fn no_identity_same_error_as_install() {
    if !enabled(SUITE) {
        return;
    }
    let _serial = serial();
    let fx = Fixture::up("plain", &[]);
    let client = Client::with(&fx, SshSetup::NoIdentity);
    same_error_as_install(&fx, &client, &[], &[], "auth", || {});
    let err = client.install(&fx, &[], &[]).assert_err();
    assert_eq!(err.stage, Stage::Auth, "{err:?}");
}
