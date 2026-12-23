//! #57: the host's layout document (docs/hut-server-next.html §6, phase 5
//! "host layout"), through real daemons and proxies.
//!
//! - Two clients of one daemon edit a project's layout at once: the daemon
//!   applies their ops one at a time, each gets its own revision, both end
//!   on the same document, and every change reaches both as
//!   `layout.changed`, in revision order.
//! - The layout outlives the daemon: killed -9 and started afresh, it
//!   answers `layout.get` with the same document and revision, and the ops
//!   after an older one.
//! - Two app versions run two daemons; they share the layout file as they
//!   share the holders, and their changes serialize through its lock.

mod support;

use std::path::{Path, PathBuf};

use hut_core::layout::{Change, Changed, Got, Layout};
use serde_json::{json, Value};

use support::*;

const MAC: &str = "aa";
const IPAD: &str = "bb";
const PROJECT: &str = "/home/u/term.hut";

fn get(c: &mut Client, since: Option<u64>) -> Got {
    let mut args = json!({ "project": PROJECT });
    if let Some(s) = since {
        args["since_rev"] = json!(s);
    }
    serde_json::from_value(c.ok("layout.get", args)).expect("a layout.get reply")
}

fn doc(c: &mut Client) -> Layout {
    get(c, None).doc.expect("the document")
}

/// `layout.<op>` for PROJECT with `fields`, sent without waiting; its id.
fn send(c: &mut Client, op: &str, fields: Value) -> u32 {
    let mut args = fields;
    args["project"] = json!(PROJECT);
    c.send(request_with(&format!("layout.{op}"), &args))
}

fn changed(reply: Value) -> Changed {
    serde_json::from_value(reply).expect("a layout.changed payload")
}

/// The ops of every `layout.changed` `c` has kept for PROJECT, in arrival order.
fn pushed(c: &mut Client) -> Vec<Change> {
    c.settle(std::time::Duration::from_millis(300));
    c.take_events(|e| e.name == "layout.changed" && e.payload["project"] == PROJECT)
        .into_iter()
        .flat_map(|e| changed(e.payload).ops)
        .collect()
}

/// The document `ops` make of an empty one, applied as a client would.
fn replay(ops: &[Change]) -> Layout {
    let mut l = Layout::empty(PROJECT);
    for c in ops {
        let again = l.apply(c.op.clone()).unwrap_or_else(|e| panic!("rev {}: {e}", c.rev));
        assert_eq!(again, *c, "replaying rev {} on a client gives what the host logged", c.rev);
    }
    l
}

fn layouts_dir(home: &Home) -> PathBuf {
    home.data_dir().join("layouts")
}

#[test]
fn hello_advertises_layout() {
    let home = Home::new();
    let c = Client::connect(&home, "ws");
    drop(c);
    assert!(conch_server::handlers::served_caps().contains(&"layout".to_string()));
    for row in hut_proto::caps::layout_requests() {
        conch_server::handlers::check(row.name).unwrap_or_else(|e| panic!("{}: {e:?}", row.name));
    }
}

/// The revision each of `sent`'s opens (0 the Mac's, 1 the iPad's) made.
fn answers(mac: &mut Client, ipad: &mut Client, sent: Vec<(u8, u32)>) -> Vec<u64> {
    let mut revs = Vec::new();
    for (who, id) in sent {
        let c = if who == 0 { &mut *mac } else { &mut *ipad };
        let reply = c.wait_reply(id, WAIT);
        let done = changed(reply_result("layout.open", reply).expect("the open applied"));
        assert_eq!(done.ops.len(), 1);
        assert_eq!(done.ops[0].rev, done.rev);
        revs.push(done.rev);
    }
    revs
}

/// The Mac and the iPad each open twenty tabs, then the Mac opens twenty
/// panels beside the first while the iPad opens twenty agents at the front
/// of it: each round is all sent before either reads a reply, so the daemon
/// runs it at once.
#[test]
fn two_clients_editing_at_once_serialize_and_both_see_every_change() {
    let home = Home::new();
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let mut ipad = Client::connect_as(&home, "ws", IPAD, 1);
    assert_eq!(get(&mut mac, None), Got { rev: 0, doc: Some(Layout::empty(PROJECT)), ops: None });

    // The daemon runs each request on its own thread, so one client's
    // requests apply in any order (daemon.rs): an open beside `p1` is sent
    // only once the open that made `p1` has been answered.
    let mut revs = Vec::new();
    let mut sent = Vec::new();
    for i in 0..20 {
        sent.push((0, send(&mut mac, "open", json!({ "leaf": { "pane": format!("mac{i}") } }))));
        sent.push((1, send(&mut ipad, "open", json!({ "leaf": { "pane": format!("ipad{i}") } }))));
    }
    revs.extend(answers(&mut mac, &mut ipad, sent));
    let mut sent = Vec::new();
    for i in 0..20 {
        let dir = if i % 2 == 0 { "row" } else { "col" };
        sent.push((0, send(&mut mac, "open", json!({ "leaf": { "pane": format!("mac{i}b") }, "beside": "p1", "dir": dir }))));
        sent.push((1, send(&mut ipad, "open", json!({ "leaf": { "agent": format!("ag_{i}") }, "panel": "p1", "index": 0 }))));
    }
    revs.extend(answers(&mut mac, &mut ipad, sent));
    revs.sort();
    assert_eq!(revs, (1..=80).collect::<Vec<_>>(), "one revision per change, none shared");

    let on_mac = doc(&mut mac);
    assert_eq!(on_mac.rev, 80);
    assert_eq!(on_mac.leaves().len(), 80);
    assert_eq!(on_mac.panels().len(), 21, "p1 and the Mac's twenty beside it");
    assert_eq!(on_mac.panel("p1").map(|p| p.tabs.len()), Some(60));
    assert_eq!(doc(&mut ipad), on_mac, "both see the same document");

    // Every change reached both, in revision order, and applying them is
    // the document.
    for (who, c) in [("mac", &mut mac), ("ipad", &mut ipad)] {
        let ops = pushed(c);
        assert_eq!(ops.iter().map(|c| c.rev).collect::<Vec<_>>(), (1..=80).collect::<Vec<_>>(), "{who}");
        assert_eq!(replay(&ops), on_mac, "{who}");
    }
}

#[test]
fn a_refused_change_is_an_error_that_changes_nothing() {
    let home = Home::new();
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let mut ipad = Client::connect_as(&home, "ws", IPAD, 1);
    mac.ok("layout.open", json!({ "project": PROJECT, "leaf": { "pane": "s1" } }));
    let e = mac.err("layout.close", json!({ "project": PROJECT, "leaf": "s9" }));
    assert!(format!("{e:?}").contains("s9"), "{e:?}");
    mac.err("layout.open", json!({ "project": PROJECT }));
    mac.err("layout.open", json!({ "project": PROJECT, "leaf": { "pane": "s2" }, "beside": "p9" }));
    assert_eq!(doc(&mut mac).rev, 1);
    assert_eq!(pushed(&mut ipad).len(), 1, "only the applied change was pushed");
}

/// kill -9 of the daemon; the next connect starts a fresh one, which
/// answers from the file.
#[test]
fn the_layout_survives_a_daemon_restart() {
    let home = Home::new();
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let daemon = home.daemon_pid("ws");
    mac.ok("layout.open", json!({ "project": PROJECT, "leaf": { "pane": "s1" } }));
    mac.ok("layout.open", json!({ "project": PROJECT, "leaf": { "pane": "s2" }, "beside": "p1", "ratio": 0.3 }));
    mac.ok("layout.open", json!({ "project": PROJECT, "leaf": { "agent": "ag_m1kv" }, "panel": "p2" }));
    mac.ok("layout.rename", json!({ "project": PROJECT, "leaf": "s1", "label": { "mode": "prefix", "text": "prod" } }));
    let before = doc(&mut mac);
    let ops = get(&mut mac, Some(0)).ops.expect("the ops");
    assert_eq!(before.rev, 4);

    signal(daemon, libc::SIGKILL);
    assert!(wait_dead(daemon, WAIT));
    drop(mac);
    let mut mac = Client::connect_as(&home, "ws", MAC, 2);
    assert_ne!(home.daemon_pid("ws"), daemon, "a fresh daemon");
    assert_eq!(doc(&mut mac), before);
    assert_eq!(get(&mut mac, Some(2)), Got { rev: 4, doc: None, ops: Some(ops[2..].to_vec()) });
    // And it goes on from there.
    let next = changed(mac.ok("layout.close", json!({ "project": PROJECT, "leaf": "s1" })));
    assert_eq!(next.rev, 5);
    assert!(layouts_dir(&home).is_dir(), "kept beside the holders dir");
}

/// Copy this build's conch-server to `dir/<name>`: another version's install.
fn install_copy(dir: &Path, name: &str) -> PathBuf {
    let bin = dir.join(name);
    std::fs::copy(BIN, &bin).expect("copy conch-server");
    bin
}

#[test]
fn two_versions_share_the_layout_and_their_changes_serialize() {
    let home = Home::new();
    let other = install_copy(&home.scratch("bin"), "hut-server-stable-0.0.1");
    let mut mac = Client::connect_as(&home, "ws-new", MAC, 1);
    let mut cmd = home.command_of(&other);
    cmd.args(["proxy", "--identifier", "ws-old", "--generation", "1", "--client", IPAD]);
    let mut ipad = Client::over(Proxy::from_command(cmd));
    assert_ne!(home.daemon_pid("ws-new"), home.daemon_pid("ws-old"), "two versions, two daemons");

    let mut sent = Vec::new();
    for i in 0..25 {
        sent.push((0, send(&mut mac, "open", json!({ "leaf": { "pane": format!("mac{i}") } }))));
        sent.push((1, send(&mut ipad, "open", json!({ "leaf": { "pane": format!("ipad{i}") } }))));
    }
    let mut revs = Vec::new();
    for (who, id) in sent {
        let c = if who == 0 { &mut mac } else { &mut ipad };
        revs.push(changed(reply_result("layout.open", c.wait_reply(id, WAIT)).expect("applied")).rev);
    }
    revs.sort();
    assert_eq!(revs, (1..=50).collect::<Vec<_>>(), "neither daemon lost the other's change");
    let on_mac = doc(&mut mac);
    assert_eq!(on_mac.leaves().len(), 50);
    assert_eq!(doc(&mut ipad), on_mac);
    // Each daemon pushed only its own clients' changes; the rest are a
    // `layout.get{since_rev}` away.
    let mine: Vec<u64> = pushed(&mut mac).iter().map(|c| c.rev).collect();
    assert_eq!(mine.len(), 25);
    let all = get(&mut mac, Some(0)).ops.expect("in the log");
    assert_eq!(replay(&all), on_mac);
}
