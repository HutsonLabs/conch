//! The `term` capability's messages (#46): each request's args, its reply
//! and each pushed event, pinned as the JSON that rides a `Request`,
//! `Response` or `Event`. Bytes travel as base64, as `{"$bin": …}` frames
//! them elsewhere on the wire.

use std::collections::BTreeMap;

use hut_proto::caps::{command_cap, Cap, Route, TERM_EVENTS};
use hut_proto::program_status::{State, StatusRecord};
use hut_proto::term::{self, Attach, Exited, Gap, Output, Pane, Resize, Resized, SizeWatch, Ask, Snapshot, SnapshotArgs, Spawn, Status, Write, PROBE_GAP};
use std::time::Instant;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

/// `v` encodes to `want` and decodes back to itself.
fn pinned<T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug>(v: T, want: Value) {
    assert_eq!(serde_json::to_value(&v).unwrap(), want);
    assert_eq!(serde_json::from_value::<T>(want).unwrap(), v);
}

#[test]
fn the_names_are_the_caps_tables() {
    for name in [term::ATTACH, term::SNAPSHOT, term::SPAWN, term::WRITE, term::RESIZE, term::KILL] {
        assert_eq!(command_cap(name).map(|c| c.route), Some(Route::Cap(Cap::Term)), "{name}");
    }
    assert_eq!(TERM_EVENTS, [term::OUTPUT, term::GAP, term::EXITED, term::RESIZED, term::STATUS]);
}

#[test]
fn attach_names_the_pane_and_the_seq_to_replay_from() {
    pinned(Attach { pane: "p1".into(), from_seq: 4096 }, json!({ "pane": "p1", "from_seq": 4096 }));
}

#[test]
fn write_carries_input_bytes_as_base64() {
    pinned(Write { pane: "p1".into(), bytes: b"ls\r".to_vec() }, json!({ "pane": "p1", "bytes": "bHMN" }));
    pinned(Write { pane: "p1".into(), bytes: vec![0, 0x1b, 0xff] }, json!({ "pane": "p1", "bytes": "ABv/" }));
}

#[test]
fn resize_names_the_size() {
    pinned(Resize { pane: "p1".into(), cols: 120, rows: 40 }, json!({ "pane": "p1", "cols": 120, "rows": 40 }));
}

#[test]
fn kill_names_only_the_pane() {
    pinned(Pane { pane: "p1".into() }, json!({ "pane": "p1" }));
}

#[test]
fn snapshot_args_cap_the_tail_and_stay_compatible() {
    // No `max_tail` (an older client) is the whole tail, and isn't sent.
    pinned(SnapshotArgs { pane: "p1".into(), max_tail: None }, json!({ "pane": "p1" }));
    pinned(SnapshotArgs { pane: "p1".into(), max_tail: Some(0) }, json!({ "pane": "p1", "max_tail": 0 }));
    // A server that predates it reads the args as just the pane.
    let old: Pane = serde_json::from_value(json!({ "pane": "p1", "max_tail": 0 })).unwrap();
    assert_eq!(old, Pane { pane: "p1".into() });

    let snap = Snapshot { cols: 80, rows: 24, screen_vt: b"vt".to_vec(), tail: b"abcdef".to_vec(), seq: 6 };
    let capped = |max| {
        let mut s = snap.clone();
        s.cap_tail(max);
        s.tail
    };
    assert_eq!(capped(None), b"abcdef");
    assert_eq!(capped(Some(0)), b"");
    assert_eq!(capped(Some(2)), b"ef");
    assert_eq!(capped(Some(100)), b"abcdef");

    // The screen alone wants no tail; history a bounded one.
    assert_eq!(term::tail_for_history(0), 0);
    assert!(term::tail_for_history(1) >= 64 * 1024);
    assert!(term::tail_for_history(100) < term::MAX_TAIL as u64);
    assert_eq!(term::tail_for_history(u32::MAX), term::MAX_TAIL as u64);
}

#[test]
fn snapshot_replies_with_the_holders_snapshot() {
    pinned(
        Snapshot { cols: 80, rows: 24, screen_vt: b"\x1b[H".to_vec(), tail: b"$ ".to_vec(), seq: 77 },
        json!({ "cols": 80, "rows": 24, "screen_vt": "G1tI", "tail": "JCA=", "seq": 77 }),
    );
}

#[test]
fn spawn_mirrors_conch_server_hold() {
    let env = BTreeMap::from([("HUT_THEME".to_string(), "dark".to_string())]);
    pinned(
        Spawn { pane: "p1".into(), cwd: "/srv/app".into(), env, argv: vec!["zsh".into(), "-l".into()], cols: 100, rows: 30, shell_integration: false, project: None },
        json!({
            "pane": "p1", "cwd": "/srv/app", "env": { "HUT_THEME": "dark" },
            "argv": ["zsh", "-l"], "cols": 100, "rows": 30,
        }),
    );
    // Like `hold`: no env, no argv ($SHELL) and 80x24 unless given.
    let bare: Spawn = serde_json::from_value(json!({ "pane": "p2", "cwd": "/" })).unwrap();
    assert_eq!(
        bare,
        Spawn {
            pane: "p2".into(),
            cwd: "/".into(),
            env: BTreeMap::new(),
            argv: vec![],
            cols: 80,
            rows: 24,
            shell_integration: false,
            project: None,
        }
    );
}

#[test]
fn spawn_shell_integration_is_optional_both_ways() {
    // On: on the wire as `shell_integration: true`.
    pinned(
        Spawn {
            pane: "p3".into(),
            cwd: "/".into(),
            env: BTreeMap::new(),
            argv: vec![],
            cols: 80,
            rows: 24,
            shell_integration: true,
            project: None,
        },
        json!({ "pane": "p3", "cwd": "/", "env": {}, "argv": [], "cols": 80, "rows": 24, "shell_integration": true }),
    );
    // Off: left out, so a server that predates it sees exactly what it knew
    // (the `pinned` above for p1 is that shape).
    let off = serde_json::to_value(Spawn {
        pane: "p4".into(),
        cwd: "/".into(),
        env: BTreeMap::new(),
        argv: vec![],
        cols: 80,
        rows: 24,
        shell_integration: false,
        project: None,
    })
    .unwrap();
    assert!(off.get("shell_integration").is_none(), "{off}");
    // A server that predates it reads a new client's args all the same: the
    // old shape, which has no such field and ignores what it doesn't know.
    #[derive(serde::Deserialize, Debug)]
    #[allow(dead_code)]
    struct OldSpawn {
        pane: String,
        cwd: String,
        #[serde(default)]
        argv: Vec<String>,
    }
    let new_args = json!({ "pane": "p5", "cwd": "/", "shell_integration": true });
    let old: OldSpawn = serde_json::from_value(new_args).expect("an old server still parses it");
    assert_eq!(old.pane, "p5");
}

#[test]
fn spawn_project_is_optional_both_ways() {
    let args = json!({ "pane": "hut_a", "cwd": "/", "env": {}, "argv": [], "cols": 80, "rows": 24 });
    let bare: Spawn = serde_json::from_value(args.clone()).unwrap();
    assert_eq!(bare.project, None);
    assert_eq!(serde_json::to_value(&bare).unwrap(), args, "none: left out");
    let mut with = args;
    with["project"] = json!("conch");
    let spawn: Spawn = serde_json::from_value(with.clone()).unwrap();
    assert_eq!(spawn.project.as_deref(), Some("conch"));
    assert_eq!(serde_json::to_value(&spawn).unwrap(), with);
}

#[test]
fn output_carries_the_holders_seq_and_bytes() {
    pinned(
        Output { pane: "p1".into(), seq: 1 << 40, bytes: b"hi\n".to_vec() },
        json!({ "pane": "p1", "seq": 1u64 << 40, "bytes": "aGkK" }),
    );
}

#[test]
fn gap_and_exited_say_what_the_holder_said() {
    pinned(Gap { pane: "p1".into(), from: 10, to: 900 }, json!({ "pane": "p1", "from": 10, "to": 900 }));
    pinned(Exited { pane: "p1".into(), status: 130 }, json!({ "pane": "p1", "status": 130 }));
}

#[test]
fn bad_base64_is_refused() {
    assert!(serde_json::from_value::<Write>(json!({ "pane": "p1", "bytes": "not base64!" })).is_err());
}

#[test]
fn resized_names_the_panes_new_size() {
    pinned(Resized { pane: "p1".into(), cols: 120, rows: 40 }, json!({ "pane": "p1", "cols": 120, "rows": 40 }));
}

#[test]
fn a_size_watch_asks_after_output_once_a_gap_and_again_at_its_end() {
    let t0 = Instant::now();
    let mut w = SizeWatch::default();
    assert_eq!(w.on_output(t0), Ask::Now, "the first output asks");
    let half = PROBE_GAP / 2;
    // Output within the gap may follow a resize too: one ask at its end.
    assert_eq!(w.on_output(t0 + half), Ask::After(PROBE_GAP - half));
    assert_eq!(w.on_output(t0 + half), Ask::No, "already due");
    assert_eq!(w.on_output(t0 + PROBE_GAP * 2), Ask::No, "still due until asked");
    w.ask(t0 + PROBE_GAP);
    assert_eq!(w.on_output(t0 + PROBE_GAP * 3), Ask::Now);
}

#[test]
fn a_size_watch_reports_only_news() {
    let mut t = Instant::now();
    let mut w = SizeWatch::default();
    let mut next = |w: &mut SizeWatch| {
        t += PROBE_GAP * 2;
        assert_eq!(w.on_output(t), Ask::Now);
    };
    next(&mut w);
    // What it answers is news the first time only.
    assert_eq!(w.on_info(100, 30), Some((100, 30)));
    assert_eq!(w.on_info(100, 30), None);
    // A resize of our own is known already, and so not news when answered.
    assert!(w.resized(90, 20));
    assert!(!w.resized(90, 20));
    next(&mut w);
    assert_eq!(w.on_info(90, 20), None);
    assert_eq!(w.on_info(120, 40), Some((120, 40)));
    // An answer to an Info asked before our latest resize is stale.
    next(&mut w);
    assert!(w.resized(80, 24));
    assert_eq!(w.on_info(120, 40), None);
    next(&mut w);
    assert_eq!(w.on_info(80, 24), None);
    assert_eq!(w.on_info(70, 20), Some((70, 20)));
}

#[test]
fn status_carries_the_panes_program_status_records_whole() {
    let done = StatusRecord {
        id: None,
        state: State::Done,
        kind: None,
        progress: None,
        app: Some("brew".into()),
        title: None,
        msg: Some("Upgraded 12 packages".into()),
    };
    pinned(
        Status { pane: "p1".into(), records: vec![done] },
        json!({ "pane": "p1", "records": [{ "state": "done", "app": "brew", "msg": "Upgraded 12 packages" }] }),
    );
    pinned(Status { pane: "p1".into(), records: vec![] }, json!({ "pane": "p1", "records": [] }));
}
