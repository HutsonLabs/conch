//! The failure matrix's index (docs/remote-recovery.md; once the cut-over
//! gate of the remote-server plan: "the full failure matrix is green over
//! `server/Ssh`"). SSH is the only remote
//! transport since device pairing was removed (owner decision 2026-09-26),
//! so the matrix has one transport column. The tailnet listener (#64–#67)
//! is a second carrier into the same daemon, never an install path; its
//! rows are covered locally, below the transport (see [`TAILNET`]).
//!
//! Every row of "Forgive automatically" and every guarantee of "Never lose
//! work" is listed here, by the page's own words, with the tests that
//! cover it over an SSH workspace. The tests live in the suites that built
//! each feature; this file only points at them:
//!
//! - **A reference is checked when this file compiles.** Each one includes
//!   the source file it names and asserts, in a `const`, that the test is
//!   defined there, so deleting or renaming a covering test breaks the build
//!   here instead of quietly shrinking the matrix.
//! - **The index is checked against the plan when it runs.** A row added to
//!   the table or a guarantee added to the list with no entry here fails, and so does an
//!   entry whose words the plan no longer has.
//! - **Every reference must be a test that runs:** a `#[test]` (or
//!   `#[tokio::test]`) that isn't `#[ignore]`d, a conformance case listed in
//!   the suite's `conformance!` table, or a `bun test` case.
//!
//! Most rows are covered end to end over SSH. A few recoveries live wholly
//! in a layer below the transport (the `RemoteClient` state machine in
//! hut-client, which runs over the `Transport` trait, and the editor's local
//! backups in the UI), and are covered there;
//! [`SHARED_ONLY`] lists those rows and why, so the list can't grow
//! unnoticed.
//!
//! The docker- and daemon-backed suites run with `HUT_SSH_IT=1`; this index
//! itself needs neither.

use std::collections::BTreeSet;

/// Whether `src` contains `needle`: the compile-time check behind every
/// reference.
const fn has(src: &[u8], needle: &[u8]) -> bool {
    if needle.len() > src.len() {
        return false;
    }
    let mut i = 0;
    while i + needle.len() <= src.len() {
        let mut j = 0;
        while j < needle.len() && src[i + j] == needle[j] {
            j += 1;
        }
        if j == needle.len() {
            return true;
        }
        i += 1;
    }
    false
}

/// How a covering test is run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// A Rust test function.
    Test,
    /// A case of tests/remote_conformance.rs, run in the named mode.
    Case(&'static str),
    /// A `bun test` case in ui/test, by its title.
    Ui,
}

/// One covering test.
#[derive(Debug, Clone, Copy)]
struct Cover {
    /// Its file, relative to src-tauri/.
    file: &'static str,
    /// The function name, or the `bun test` title.
    test: &'static str,
    kind: Kind,
    /// The file's text, included at compile time.
    src: &'static str,
}

/// A Rust `#[test]` function `$name` in `$file` (relative to src-tauri/).
macro_rules! rust_test {
    ($file:literal, $name:ident) => {{
        const SRC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/", $file));
        #[allow(long_running_const_eval)]
        const _: () = assert!(
            has(SRC.as_bytes(), concat!("fn ", stringify!($name), "(").as_bytes()),
            concat!($file, " defines no test ", stringify!($name))
        );
        Cover { file: $file, test: stringify!($name), kind: Kind::Test, src: SRC }
    }};
}

/// The conformance case `$name`, in mode `$mode` (`server_ssh`,
/// `server_mem`).
macro_rules! case {
    ($mode:ident, $name:ident) => {{
        const SRC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/remote_conformance.rs"));
        #[allow(long_running_const_eval)]
        const _: () = assert!(
            has(SRC.as_bytes(), concat!("pub fn ", stringify!($name), "(c: &mut Ctx)").as_bytes()),
            concat!("tests/remote_conformance.rs has no case ", stringify!($name))
        );
        Cover {
            file: "tests/remote_conformance.rs",
            test: stringify!($name),
            kind: Kind::Case(stringify!($mode)),
            src: SRC,
        }
    }};
}

/// The `bun test` case titled `$title` in `$file` (relative to the repo).
macro_rules! ui {
    ($file:literal, $title:literal) => {{
        const SRC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../", $file));
        #[allow(long_running_const_eval)]
        const _: () = assert!(
            has(SRC.as_bytes(), concat!("test(\"", $title, "\"").as_bytes()),
            concat!($file, " has no test titled ", $title)
        );
        Cover { file: $file, test: $title, kind: Kind::Ui, src: SRC }
    }};
}

/// One row of the failure matrix: the plan's words for it, and its tests.
struct Row {
    /// the table's "Failure" cell, or a guarantee's bold lead, verbatim.
    plan: &'static str,
    /// End to end over an SSH workspace served by conch-server.
    ssh: Vec<Cover>,
    /// In a layer below the SSH transport: hut-client, conch-server on the
    /// host, the UI.
    shared: Vec<Cover>,
}

/// Why the snapshot floor's rows (#49) are covered below the transport.
const SNAPSHOT_FLOOR: &str = "the floor is remote::term's TermPane and conch-server attach, run against a real holder \
     (a 2 KiB buffer a busy shell outruns), conch-server's own Terms and real `conch-server attach` runs; the docker sshd \
     fixture can't drop a pane's pushed output or hold back its channel on cue";

/// Why the tailnet rows (#67) are covered below the transport.
const TAILNET: &str = "the docker sshd fixture has no tailscaled and no tailnet; conch-server's own listener (bound to \
     loopback through its test seam, with a faked LocalAPI) runs in front of a real daemon, real proxies and a real \
     holder in conch-server's and hut-client's tests, and `Preferred` chooses between it and SSH there";

/// Rows covered only in a layer below the transport, and why that layer
/// is the right (or, for now, the only) place.
const SHARED_ONLY: &[(&str, &str)] = &[
    (
        "Proto mismatch at handshake",
        "the restart-once recovery is RemoteClient's (hut-client), over the Transport trait; staging \
         a daemon of another protocol on a host needs a daemon build that speaks one, which no \
         fixture has",
    ),
    (
        "Long sleep with a busy shell (its output outran the holder's buffer)",
        SNAPSHOT_FLOOR,
    ),
    ("Daemon crash mid-output in a shell", SNAPSHOT_FLOOR),
    (
        "Replay overflow (the daemon's event budget dropped a shell's output)",
        SNAPSHOT_FLOOR,
    ),
    (
        "Tailnet link drops mid-session (Tailscale down on either device, or `conch-server tailnet off`)",
        TAILNET,
    ),
    (
        "Tailnet connection refused (another Tailscale login, a tagged node, a caller not on a tailnet address, the host's tailscaled unreachable)",
        TAILNET,
    ),
    (
        "Offline editing.",
        "unsaved remote buffers are backed up and re-saved by the editor (ui/src), which never \
         sees the transport",
    ),
];

/// "Forgive automatically".
fn forgive() -> Vec<Row> {
    vec![
        Row {
            plan: "Remote download fails (no route to GitHub, 403/429, TLS, proxy)",
            ssh: vec![
                rust_test!("tests/remote_install.rs", without_curl_the_host_uses_wget),
                rust_test!("tests/remote_install.rs", without_curl_or_wget_the_client_downloads_and_uploads),
                rust_test!("tests/remote_install.rs", a_rate_limited_host_backs_off_then_the_client_uploads),
                rust_test!("tests/remote_install.rs", a_refused_sftp_upload_falls_back_to_scp),
                rust_test!("tests/remote_install.rs", an_upload_from_the_cache_reports_downloading),
            ],
            shared: vec![],
        },
        Row {
            plan: "Local download fails too",
            ssh: vec![
                rust_test!("tests/remote_install.rs", with_no_route_anywhere_the_local_cache_is_used),
                rust_test!("tests/remote_install.rs", forbidden_everywhere_gives_up_with_the_install_command),
                rust_test!("tests/remote_install.rs", a_failed_client_download_fails_during_downloading),
            ],
            shared: vec![],
        },
        Row {
            plan: "Interrupted transfer / partial `.gz`",
            ssh: vec![
                rust_test!("tests/remote_install.rs", an_interrupted_transfer_leaves_no_binary),
                rust_test!("tests/remote_install.rs", a_retry_after_an_interrupted_transfer_starts_clean),
            ],
            shared: vec![],
        },
        Row {
            plan: "Existing binary corrupt (hash mismatch, or `version` fails or prints the wrong version)",
            ssh: vec![
                rust_test!("tests/remote_install.rs", a_corrupt_binary_is_reinstalled_once),
                rust_test!("tests/remote_install.rs", a_second_corruption_is_a_bug),
            ],
            shared: vec![],
        },
        Row {
            plan: "`$HOME` mounted `noexec` / exec permission denied",
            ssh: vec![
                rust_test!("tests/remote_install.rs", a_noexec_home_falls_back_to_the_server_dir_setting),
                rust_test!("tests/remote_install.rs", a_noexec_home_without_the_setting_asks_for_a_server_dir),
            ],
            shared: vec![],
        },
        Row {
            plan: "Disk full / quota",
            ssh: vec![
                rust_test!("tests/remote_install.rs", a_full_disk_prunes_old_versions_then_retries),
                rust_test!("tests/remote_install.rs", a_full_disk_with_nothing_to_prune_is_fixable),
            ],
            shared: vec![],
        },
        Row {
            plan: "Socket path too long (>~100 bytes) or `$HOME` on NFS",
            ssh: vec![rust_test!("tests/remote_faults.rs", a_long_home_runs_the_daemon_from_the_short_state_dir)],
            shared: vec![
                rust_test!("crates/conch-server/tests/proxy.rs", a_long_home_moves_the_state_dir_to_xdg_runtime_dir),
                rust_test!("crates/conch-server/tests/proxy.rs", a_very_long_identifier_still_gets_a_daemon),
            ],
        },
        Row {
            plan: "Stale pid file / orphan sockets / old daemon still running",
            // A daemon killed -9 leaves its pid file and sockets behind; the
            // fresh one the client asks for has to clean them up.
            ssh: vec![
                rust_test!("tests/remote_route.rs", a_killed_daemon_is_restarted_and_reported_once),
                rust_test!("tests/remote_route.rs", a_killed_proxy_resumes_the_same_daemon_with_reconnect),
            ],
            shared: vec![
                rust_test!("crates/conch-server/tests/proxy.rs", a_fresh_connect_cleans_up_a_stale_pid_file_and_orphan_sockets),
                rust_test!("crates/conch-server/tests/proxy.rs", reconnect_with_a_stale_pid_file_reports_not_running_and_cleans_up),
                rust_test!("crates/conch-server/tests/daemon.rs", a_stale_pid_file_and_orphan_sockets_do_not_block_a_new_daemon),
            ],
        },
        Row {
            plan: "Proto mismatch at handshake",
            ssh: vec![],
            shared: vec![
                rust_test!("crates/hut-client/tests/session.rs", a_stale_daemon_speaking_another_proto_is_restarted_once),
                rust_test!("crates/hut-client/tests/session.rs", a_second_proto_mismatch_is_a_bug_at_handshake),
            ],
        },
        Row {
            plan: "Daemon crash (panic)",
            ssh: vec![
                rust_test!("tests/remote_route.rs", a_killed_daemon_is_restarted_and_reported_once),
                rust_test!("tests/remote_events.rs", ssh_a_restarted_daemon_is_given_back_the_watches_and_documents),
                rust_test!("tests/remote_faults.rs", a_crash_loop_trips_the_breaker_with_the_panic_text),
            ],
            shared: vec![rust_test!(
                "crates/hut-client/tests/restart.rs",
                a_third_crash_within_5_minutes_trips_the_breaker_with_the_panic_text
            )],
        },
        Row {
            plan: "Link drop / sleep / Wi-Fi change",
            ssh: vec![
                rust_test!("tests/remote_chaos.rs", a_30s_link_cut_resolves_every_request_exactly_once),
                rust_test!("tests/remote_chaos.rs", a_long_cut_is_one_incident_and_the_background_retry_reconnects),
            ],
            // The counter reset on wake is RemoteClient's.
            shared: vec![rust_test!("crates/hut-client/tests/heartbeat.rs", a_wake_retries_now_and_resets_the_backoff)],
        },
        Row {
            plan: "Host outside the supported targets",
            ssh: vec![rust_test!("tests/remote_install.rs", an_unsupported_host_fails_at_probe_with_zero_bytes_transferred)],
            shared: vec![],
        },
        Row {
            plan: "Long sleep with a busy shell (its output outran the holder's buffer)",
            ssh: vec![],
            shared: vec![
                rust_test!("src/remote/term.rs", term_a_long_sleep_over_a_busy_pane_ends_on_the_holders_screen),
                rust_test!("crates/conch-server/tests/attach.rs", attach_from_seq_past_a_gap_repaints_from_a_snapshot),
            ],
        },
        Row {
            plan: "Daemon crash mid-output in a shell",
            ssh: vec![],
            shared: vec![rust_test!("src/remote/term.rs", term_a_daemon_crash_mid_output_ends_on_the_holders_screen)],
        },
        Row {
            plan: "Another device on the same daemon drops and rejoins",
            ssh: vec![rust_test!("tests/remote_chaos.rs", two_apps_one_drops_and_rejoins_while_the_other_types)],
            shared: vec![
                rust_test!(
                    "crates/conch-server/tests/two_clients.rs",
                    one_client_drops_and_rejoins_repeatedly_while_the_other_types
                ),
                rust_test!(
                    "crates/conch-server/tests/many_clients.rs",
                    a_reconnect_replaces_only_its_own_clients_connection_and_replays_its_own_buffer
                ),
            ],
        },
        Row {
            plan: "Daemon crash with two devices on it",
            ssh: vec![rust_test!("tests/remote_chaos.rs", two_apps_on_a_killed_daemon_lose_and_double_nothing)],
            shared: vec![
                rust_test!(
                    "crates/conch-server/tests/two_clients.rs",
                    a_daemon_killed_under_two_clients_loses_and_doubles_nothing_for_either
                ),
                rust_test!(
                    "crates/conch-server/tests/two_clients.rs",
                    a_fresh_connect_right_behind_anothers_handshake_joins_its_new_daemon
                ),
            ],
        },
        Row {
            plan: "Restart server while another device shares the daemon",
            ssh: vec![rust_test!(
                "tests/remote_chaos.rs",
                restart_server_on_one_app_replaces_the_shared_daemon_and_the_other_recovers
            )],
            shared: vec![
                rust_test!(
                    "crates/conch-server/tests/shared_daemon.rs",
                    an_explicit_restart_replaces_a_shared_daemon_and_the_other_client_recovers
                ),
                rust_test!("crates/hut-client/tests/session.rs", restart_server_replaces_a_shared_daemon),
                rust_test!("crates/hut-client/tests/session.rs", a_shared_daemon_is_replaced_only_once_joining_it_fails),
            ],
        },
        Row {
            plan: "Two app versions on one host account",
            ssh: vec![rust_test!("tests/remote_chaos.rs", two_app_versions_run_two_daemons_that_share_the_holders)],
            shared: vec![rust_test!(
                "crates/conch-server/tests/two_clients.rs",
                two_versions_run_two_daemons_that_share_the_holders
            )],
        },
        Row {
            plan: "Replay overflow (the daemon's event budget dropped a shell's output)",
            ssh: vec![],
            shared: vec![
                rust_test!("src/remote/term.rs", term_a_replay_overflow_repaints_the_pane_from_a_snapshot_not_afresh),
                rust_test!(
                    "src/remote/term.rs",
                    term_output_below_the_rendered_seq_is_dropped_and_a_jump_repaints_from_a_snapshot
                ),
            ],
        },
        Row {
            plan: "Tailnet link drops mid-session (Tailscale down on either device, or `conch-server tailnet off`)",
            ssh: vec![],
            shared: vec![
                rust_test!(
                    "crates/conch-server/tests/tailnet.rs",
                    the_tailnet_drops_mid_stream_and_the_session_goes_on_over_ssh_and_back
                ),
                rust_test!(
                    "crates/hut-client/tests/tailnet_daemon.rs",
                    over_a_real_daemon_the_tailnet_drops_and_ssh_carries_on_and_back
                ),
                rust_test!("crates/hut-client/tests/tailnet.rs", a_mid_session_switch_resumes_from_the_replay_buffer),
            ],
        },
        Row {
            plan: "Tailnet connection refused (another Tailscale login, a tagged node, a caller not on a tailnet address, the host's tailscaled unreachable)",
            ssh: vec![],
            shared: vec![
                rust_test!("crates/conch-server/tests/tailnet.rs", another_login_is_refused),
                rust_test!("crates/conch-server/tests/tailnet.rs", a_tagged_node_is_refused_even_as_the_owner),
                rust_test!("crates/conch-server/tests/tailnet.rs", everyone_is_refused_when_this_host_is_tagged),
                rust_test!(
                    "crates/conch-server/tests/tailnet.rs",
                    plain_tcp_from_a_non_tailnet_address_is_refused_without_asking_whois
                ),
                rust_test!("crates/conch-server/tests/tailnet.rs", no_tailscaled_refuses_everyone),
                rust_test!(
                    "crates/conch-server/tests/tailnet.rs",
                    a_localapi_outage_while_listening_refuses_new_connections_until_tailscaled_is_back
                ),
                rust_test!("crates/hut-client/tests/tailnet.rs", a_refused_tailnet_link_sends_the_next_attempts_over_ssh),
            ],
        },
    ]
}

/// "Never lose work".
fn never_lose_work() -> Vec<Row> {
    vec![
        Row {
            plan: "Requests made while reconnecting are queued,",
            ssh: vec![
                rust_test!("tests/remote_chaos.rs", a_30s_link_cut_resolves_every_request_exactly_once),
                rust_test!("tests/remote_chaos.rs", a_long_cut_is_one_incident_and_the_background_retry_reconnects),
            ],
            shared: vec![],
        },
        Row {
            plan: "Exactly-once holds within one daemon lifetime.",
            ssh: vec![rust_test!("tests/remote_chaos.rs", a_killed_daemon_never_applies_an_unanswered_mutation_twice)],
            shared: vec![],
        },
        Row {
            plan: "Saves are conflict-checked.",
            ssh: vec![case!(server_ssh, write_text_base_hash_conflict)],
            shared: vec![ui!(
                "ui/test/remoteSave.test.js",
                "a file that changed underneath is a conflict, and the host keeps its version"
            )],
        },
        Row {
            plan: "Offline editing.",
            ssh: vec![],
            shared: vec![
                ui!(
                    "ui/test/remoteBackup.test.js",
                    "a backup survives an app restart: a new store over the same storage finds it"
                ),
                ui!(
                    "ui/test/remoteSave.test.js",
                    "any other failure is the caller's to report, and the buffer stays dirty and backed up"
                ),
            ],
        },
        Row {
            plan: "Rehydration after a daemon restart.",
            ssh: vec![
                rust_test!("tests/remote_events.rs", ssh_a_restarted_daemon_is_given_back_the_watches_and_documents),
                rust_test!("tests/remote_events.rs", ssh_a_killed_proxy_keeps_the_language_server_warm),
            ],
            shared: vec![],
        },
    ]
}

const PLAN: &str = include_str!("../../docs/remote-recovery.md");

/// The plan's text between the heading `from` and the next `### `.
fn section(from: &str) -> &'static str {
    let start = PLAN.find(from).unwrap_or_else(|| panic!("the plan has no {from:?}")) + from.len();
    let rest = &PLAN[start..];
    &rest[..rest.find("\n### ").unwrap_or(rest.len())]
}

/// "Forgive automatically"'s "Failure" cells.
fn plan_failures() -> BTreeSet<&'static str> {
    section("### Forgive automatically")
        .lines()
        .filter_map(|l| l.strip_prefix("| "))
        .filter_map(|l| l.split(" | ").next())
        .filter(|c| *c != "Failure" && !c.starts_with("---"))
        .collect()
}

/// "Never lose work"'s guarantees, by their bold lead.
fn plan_guarantees() -> BTreeSet<&'static str> {
    section("### Never lose work")
        .lines()
        .filter_map(|l| l.strip_prefix("- **"))
        .filter_map(|l| l.split("**").next())
        .collect()
}

/// Why `cover` isn't a test that runs, if it isn't.
fn not_run(cover: &Cover) -> Option<String> {
    match cover.kind {
        Kind::Ui => None,
        Kind::Case(mode) => {
            let table = &cover.src[cover.src.find("\nconformance! {").expect("the conformance! table")..];
            let listed = table.split(['{', '}']).nth(1).unwrap_or_default();
            let named = listed.split([',', ';']).any(|n| n.trim() == cover.test);
            let moded = cover.src.contains(&format!("mod {mode} {{"));
            (!named || !moded).then(|| format!("{} is not a conformance case run in {mode}", cover.test))
        }
        Kind::Test => {
            let at = cover.src.find(&format!("fn {}(", cover.test))?;
            let mut attrs = Vec::new();
            for line in cover.src[..at].lines().rev().skip(1) {
                let line = line.trim();
                if line.starts_with("#[") || line.starts_with("///") || line.starts_with("//") || line.is_empty() {
                    attrs.push(line);
                } else {
                    break;
                }
            }
            let line = cover.src[..at].lines().last().unwrap_or_default().trim();
            attrs.push(line);
            let is_test = attrs.iter().any(|a| a.starts_with("#[test]") || a.starts_with("#[tokio::test"));
            let ignored = attrs.iter().any(|a| a.starts_with("#[ignore"));
            match (is_test, ignored) {
                (false, _) => Some(format!("{} in {} is not a #[test]", cover.test, cover.file)),
                (true, true) => Some(format!("{} in {} is #[ignore]d", cover.test, cover.file)),
                (true, false) => None,
            }
        }
    }
}

#[test]
fn every_row_of_forgive_automatically_is_indexed() {
    let plan = plan_failures();
    assert_eq!(plan.len(), 21, "the table parsed: {plan:?}");
    let indexed: BTreeSet<&str> = forgive().iter().map(|r| r.plan).collect();
    assert_eq!(indexed, plan, "the index and the table disagree");
}

#[test]
fn every_guarantee_of_never_lose_work_is_indexed() {
    let plan = plan_guarantees();
    assert_eq!(plan.len(), 5, "the guarantees parsed: {plan:?}");
    let indexed: BTreeSet<&str> = never_lose_work().iter().map(|r| r.plan).collect();
    assert_eq!(indexed, plan, "the index and the guarantees disagree");
}

#[test]
fn every_row_is_covered_over_ssh() {
    let mut gaps = Vec::new();
    for row in forgive().into_iter().chain(never_lose_work()) {
        if SHARED_ONLY.iter().any(|(r, _)| *r == row.plan) {
            if row.shared.is_empty() {
                gaps.push(format!("{:?}: shared-only, with no shared test", row.plan));
            }
            continue;
        }
        if row.ssh.is_empty() {
            gaps.push(format!("{:?}: nothing over server/Ssh", row.plan));
        }
    }
    assert!(gaps.is_empty(), "failure-matrix gaps: {gaps:#?}");
}

#[test]
fn shared_only_rows_are_the_listed_ones_and_really_have_no_transport_test() {
    let rows: Vec<Row> = forgive().into_iter().chain(never_lose_work()).collect();
    for (plan, why) in SHARED_ONLY {
        assert!(!why.is_empty(), "{plan}: say why");
        let row = rows.iter().find(|r| r.plan == *plan).unwrap_or_else(|| panic!("{plan:?} is not a row"));
        assert!(
            row.ssh.is_empty(),
            "{plan:?} has transport tests now; drop it from SHARED_ONLY"
        );
    }
}

#[test]
fn every_covering_test_runs() {
    let mut wrong = Vec::new();
    for row in forgive().into_iter().chain(never_lose_work()) {
        for cover in row.ssh.iter().chain(&row.shared) {
            if let Some(why) = not_run(cover) {
                wrong.push(format!("{:?}: {why}", row.plan));
            }
        }
    }
    assert!(wrong.is_empty(), "covering tests that never run: {wrong:#?}");
}
