//! The `term` capability's messages (#46): each request's args, its reply
//! and each pushed event, pinned as the JSON that rides a `Request`,
//! `Response` or `Event`. Bytes travel as base64, as `{"$bin": …}` frames
//! them elsewhere on the wire.

use std::collections::BTreeMap;

use hut_proto::caps::{command_cap, Cap, Route, TERM_EVENTS};
use hut_proto::term::{self, Attach, Exited, Gap, Output, Pane, Resize, Snapshot, Spawn, Write};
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
    assert_eq!(TERM_EVENTS, [term::OUTPUT, term::GAP, term::EXITED]);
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
fn snapshot_and_kill_name_only_the_pane() {
    pinned(Pane { pane: "p1".into() }, json!({ "pane": "p1" }));
}

#[test]
fn snapshot_replies_with_the_holders_snapshot() {
    pinned(
        Snapshot { cols: 80, rows: 24, screen_vt: b"\x1b[H".to_vec(), tail: b"$ ".to_vec(), seq: 77 },
        json!({ "cols": 80, "rows": 24, "screen_vt": "G1tI", "tail": "JCA=", "seq": 77 }),
    );
}

#[test]
fn spawn_mirrors_hut_server_hold() {
    let env = BTreeMap::from([("HUT_THEME".to_string(), "dark".to_string())]);
    pinned(
        Spawn { pane: "p1".into(), cwd: "/srv/app".into(), env, argv: vec!["zsh".into(), "-l".into()], cols: 100, rows: 30 },
        json!({
            "pane": "p1", "cwd": "/srv/app", "env": { "HUT_THEME": "dark" },
            "argv": ["zsh", "-l"], "cols": 100, "rows": 30,
        }),
    );
    // Like `hold`: no env, no argv ($SHELL) and 80x24 unless given.
    let bare: Spawn = serde_json::from_value(json!({ "pane": "p2", "cwd": "/" })).unwrap();
    assert_eq!(
        bare,
        Spawn { pane: "p2".into(), cwd: "/".into(), env: BTreeMap::new(), argv: vec![], cols: 80, rows: 24 }
    );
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
