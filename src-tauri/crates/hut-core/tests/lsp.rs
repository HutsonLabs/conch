//! hut-core lsp (plan Phase 6, T6.2): language servers owned by this
//! process, driven through the fixture's stub server
//! (docker/sshd-test/stub-lsp.py) under the local python3.
//!
//! The hover and diagnostics expectations are the conformance suite's
//! (tests/remote_conformance.rs, `lsp_*`), byte for byte. The rest pins
//! the app's lsp.rs behavior that conch-server depends on: one `initialize`
//! per (root, command) however often it's asked for (T6.2), full-text
//! document sync with close, the status book and its `lsp://status`
//! events, and a crashed server reported and replaced.
//!
//! Each test gets its own root and its own method log (`HUT_STUB_LSP_LOG`,
//! one "<pid> <method>" line per message the stub received), passed through
//! `env` in the launch command so the command, and so the server key, is
//! the test's own.

mod support;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use hut_core::lsp::{Doc, Lsp};
use serde_json::{json, Value};

use support::{alive, eventually, repo_root, Recorder, TempDir};

/// One test's stub server: a root to run it in, its launch command, and
/// the log of what it received.
struct Stub {
    tmp: TempDir,
    root: String,
    cmd: Vec<String>,
    log: PathBuf,
}

impl Stub {
    fn new(tag: &str) -> Stub {
        let tmp = TempDir::new(&format!("lsp-{tag}"));
        std::fs::create_dir_all(tmp.join("repo/src")).unwrap();
        let root = tmp.join("repo").to_string_lossy().into_owned();
        let log = tmp.join("stub-lsp.log");
        let cmd = vec![
            "env".to_string(),
            format!("HUT_STUB_LSP_LOG={}", log.display()),
            "python3".to_string(),
            repo_root().join("docker/sshd-test/stub-lsp.py").to_string_lossy().into_owned(),
        ];
        Stub { tmp, root, cmd, log }
    }

    fn path(&self, rel: &str) -> String {
        format!("{}/{rel}", self.root)
    }

    fn doc<'a>(&'a self, path: &'a str, text: &'a str) -> Doc<'a> {
        Doc { root: &self.root, cmd: &self.cmd, path, lang_id: "rust", text }
    }

    /// Every "<pid> <method>" line the stub(s) logged, as (pid, method).
    fn received(&self) -> Vec<(u32, String)> {
        std::fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| {
                let (pid, method) = l.split_once(' ')?;
                Some((pid.parse().ok()?, method.to_string()))
            })
            .collect()
    }

    fn count(&self, method: &str) -> usize {
        self.received().iter().filter(|(_, m)| m == method).count()
    }

    /// The methods received, in order, without the pids.
    fn methods(&self) -> Vec<String> {
        self.received().into_iter().map(|(_, m)| m).collect()
    }

    /// The pid that received `initialize`, n-th time (0-based).
    fn init_pid(&self, n: usize) -> u32 {
        self.received()
            .into_iter()
            .filter(|(_, m)| m == "initialize")
            .nth(n)
            .unwrap_or_else(|| panic!("no initialize #{n}: {:?}", self.received()))
            .0
    }

    fn key(&self) -> String {
        format!("{}@{}", self.cmd.join(" "), self.root)
    }
}

fn lsp() -> (Lsp, Arc<Recorder>) {
    let rec = Recorder::new();
    (Lsp::new(rec.sink()), rec)
}

/// The states `lsp://status` reported for `key`, in order.
fn states(rec: &Recorder, key: &str) -> Vec<String> {
    rec.named("lsp://status")
        .into_iter()
        .filter(|p| p["key"] == key)
        .map(|p| p["state"].as_str().unwrap_or_default().to_string())
        .collect()
}

// --- start and status ---------------------------------------------------------

/// `start` spawns the server, runs the handshake and answers the status
/// record; `status` answers the same record; the key is the command joined
/// by spaces, `@`, the root. The transitions were emitted on the way.
#[test]
fn start_reports_ready() {
    let st = Stub::new("start");
    let (l, rec) = lsp();
    assert_eq!(Lsp::key(&st.cmd, &st.root), st.key());
    let s = l.start(&st.root, &st.cmd);
    assert_eq!(s, json!({ "key": st.key(), "state": "ready" }));
    assert_eq!(l.status(&st.root, &st.cmd), Some(s));
    assert_eq!(states(&rec, &st.key()), ["starting", "ready"]);
    // `initialized` is a notification: the stub logs it whenever it gets
    // to it, so wait for the log rather than read it once.
    assert!(
        eventually(Duration::from_secs(5), || st.methods() == ["initialize", "initialized"]),
        "{:?}",
        st.methods()
    );
    l.shutdown();
}

/// Nothing spawned under a key: no status.
#[test]
fn status_of_a_server_never_started_is_none() {
    let st = Stub::new("none");
    let (l, _rec) = lsp();
    assert_eq!(l.status(&st.root, &st.cmd), None);
}

/// A server that isn't installed is `failed` with the reason, not an
/// error (the conformance suite's `lsp_start_missing_server`).
#[test]
fn a_missing_server_is_failed_not_found() {
    let st = Stub::new("missing");
    let (l, rec) = lsp();
    let cmd = vec!["hut-no-such-lsp".to_string()];
    let s = l.start(&st.root, &cmd);
    let key = format!("hut-no-such-lsp@{}", st.root);
    assert_eq!(s, json!({ "key": key, "state": "failed", "detail": "hut-no-such-lsp not found" }));
    assert_eq!(l.status(&st.root, &cmd), Some(s));
    assert_eq!(states(&rec, &key), ["failed"]);
}

/// A server that starts and dies before answering `initialize` fails the
/// handshake, and says so.
#[test]
fn a_server_that_dies_before_initialize_is_failed() {
    let st = Stub::new("dies");
    let (l, rec) = lsp();
    let cmd: Vec<String> = ["/bin/sh", "-c", "exit 3"].map(String::from).to_vec();
    let s = l.start(&st.root, &cmd);
    let key = Lsp::key(&cmd, &st.root);
    assert_eq!(s["state"], "failed", "{s}");
    assert_eq!(s["detail"], "server exited before answering initialize", "{s}");
    assert_eq!(states(&rec, &key).first().map(String::as_str), Some("starting"));
    assert_eq!(states(&rec, &key).last().map(String::as_str), Some("failed"));
}

/// Document requests to a server that can't start are errors (the caller
/// falls back to its text-search tier).
#[test]
fn requests_to_a_missing_server_are_errors() {
    let st = Stub::new("missing-req");
    let (l, _rec) = lsp();
    let cmd = vec!["hut-no-such-lsp".to_string()];
    let path = st.path("src/a.rs");
    let doc = Doc { root: &st.root, cmd: &cmd, path: &path, lang_id: "rust", text: "x" };
    let e = l.hover(&doc, 0, 0).unwrap_err();
    assert_eq!(e.to_string(), "hut-no-such-lsp not found");
    let e = l.definition(&doc, 0, 0).unwrap_err();
    assert_eq!(e.to_string(), "hut-no-such-lsp not found");
}

// --- initialize once ------------------------------------------------------------

/// T6.2's invariant: however many starts, syncs and requests, one server
/// per (root, command) and one `initialize` (then one `initialized`).
#[test]
fn initialize_runs_once_per_root_and_command() {
    let st = Stub::new("once");
    let (l, _rec) = lsp();
    let path = st.path("src/once.rs");
    let text = "fn main() {}\n";
    l.start(&st.root, &st.cmd);
    l.start(&st.root, &st.cmd);
    l.sync(&st.doc(&path, text)).unwrap();
    l.hover(&st.doc(&path, text), 0, 3).unwrap();
    l.definition(&st.doc(&path, text), 0, 3).unwrap();
    assert_eq!(st.count("initialize"), 1, "{:?}", st.received());
    assert_eq!(st.count("initialized"), 1, "{:?}", st.received());
    let pids: std::collections::BTreeSet<u32> = st.received().iter().map(|(p, _)| *p).collect();
    assert_eq!(pids.len(), 1, "more than one server process: {:?}", st.received());
    l.shutdown();
}

/// Concurrent first requests race to the handshake; it still runs once.
#[test]
fn concurrent_first_requests_share_one_handshake() {
    let st = Arc::new(Stub::new("race"));
    let (l, _rec) = lsp();
    let l = Arc::new(l);
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let (l, st) = (l.clone(), st.clone());
            std::thread::spawn(move || {
                let path = st.path(&format!("src/race{i}.rs"));
                l.hover(&st.doc(&path, "let word = 1;\n"), 0, 5).unwrap()
            })
        })
        .collect();
    for t in threads {
        assert_eq!(t.join().unwrap()["contents"]["value"], "`word`");
    }
    assert_eq!(st.count("initialize"), 1, "{:?}", st.received());
    l.shutdown();
}

/// A different root (or a different command) is a different server with
/// its own handshake.
#[test]
fn each_root_gets_its_own_server() {
    let st = Stub::new("roots");
    let other = st.tmp.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let other = other.to_string_lossy().into_owned();
    let (l, _rec) = lsp();
    assert_eq!(l.start(&st.root, &st.cmd)["state"], "ready");
    assert_eq!(l.start(&other, &st.cmd)["state"], "ready");
    assert_eq!(st.count("initialize"), 2, "{:?}", st.received());
    assert_ne!(st.init_pid(0), st.init_pid(1));
    l.shutdown();
}

/// Once warm, a hover answers within 1 s (T6.2).
#[test]
fn a_warm_hover_answers_within_a_second() {
    let st = Stub::new("warm");
    let (l, _rec) = lsp();
    let path = st.path("src/warm.rs");
    let text = "fn main() {\n    let needle = 1;\n}\n";
    l.start(&st.root, &st.cmd);
    let t = Instant::now();
    let h = l.hover(&st.doc(&path, text), 1, 9).unwrap();
    assert!(t.elapsed() < Duration::from_secs(1), "warm hover took {:?}", t.elapsed());
    assert_eq!(h["contents"]["value"], "`needle`");
    l.shutdown();
}

// --- document requests (the conformance cases) ---------------------------------

/// Hover returns the server's Hover verbatim: contents and range.
#[test]
fn hover_returns_the_servers_answer_verbatim() {
    let st = Stub::new("hover");
    let (l, _rec) = lsp();
    let path = st.path("src/hover_word.rs");
    let text = "fn main() {\n    let needle = 1;\n}\n";
    let h = l.hover(&st.doc(&path, text), 1, 9).unwrap();
    assert_eq!(
        h,
        json!({
            "contents": { "kind": "markdown", "value": "`needle`" },
            "range": { "start": { "line": 1, "character": 8 }, "end": { "line": 1, "character": 14 } },
        })
    );
    l.shutdown();
}

/// Positions pass through in UTF-16 units: two emoji before the word are
/// four units, not eight bytes and not two characters.
#[test]
fn hover_positions_are_utf16() {
    let st = Stub::new("emoji");
    let (l, _rec) = lsp();
    let path = st.path("src/hover_emoji.rs");
    let h = l.hover(&st.doc(&path, "// 🎉🎉 target here\n"), 0, 9).unwrap();
    assert_eq!(h["contents"]["value"], "`target`");
    assert_eq!(
        h["range"],
        json!({ "start": { "line": 0, "character": 8 }, "end": { "line": 0, "character": 14 } })
    );
    l.shutdown();
}

/// Off a word, the server's null comes back as null.
#[test]
fn hover_off_a_word_is_null() {
    let st = Stub::new("off");
    let (l, _rec) = lsp();
    let path = st.path("src/hover_off.rs");
    assert_eq!(l.hover(&st.doc(&path, "a   b\n"), 0, 2).unwrap(), Value::Null);
    l.shutdown();
}

/// Definition's Location is normalized to the app's rows: the URI turned
/// back into a path, start and end in UTF-16 units. Null is no rows.
#[test]
fn definition_is_normalized_to_rows() {
    let st = Stub::new("def");
    let (l, _rec) = lsp();
    let path = st.path("src/def file.rs");
    let text = "let 🎉 = 1; let needle = 2;\nuse(needle);\n";
    let rows = l.definition(&st.doc(&path, text), 1, 6).unwrap();
    assert_eq!(
        rows,
        vec![json!({ "path": path, "line": 0, "character": 16, "endLine": 0, "endCharacter": 22 })]
    );
    assert_eq!(l.definition(&st.doc(&path, text), 1, 1).unwrap(), vec![json!({
        "path": path, "line": 1, "character": 0, "endLine": 1, "endCharacter": 3,
    })]);
    assert_eq!(l.definition(&st.doc(&path, "a   b\n"), 0, 2).unwrap(), Vec::<Value>::new());
    l.shutdown();
}

/// Any other document request goes through `request`: the document is
/// synced, `textDocument` filled in, and the result comes back verbatim.
#[test]
fn other_requests_pass_through() {
    let st = Stub::new("generic");
    let (l, _rec) = lsp();
    let path = st.path("src/generic.rs");
    let doc = st.doc(&path, "let needle = 1;\n");
    let r = l
        .request(&doc, "textDocument/hover", json!({ "position": { "line": 0, "character": 5 } }))
        .unwrap();
    assert_eq!(r["contents"]["value"], "`needle`");
    let r = l
        .request(&doc, "textDocument/completion", json!({ "position": { "line": 0, "character": 5 } }))
        .unwrap();
    assert_eq!(r, Value::Null);
    let m = st.methods();
    assert_eq!(m.iter().filter(|m| *m == "textDocument/didOpen").count(), 1, "{m:?}");
    assert!(m.contains(&"textDocument/completion".to_string()), "{m:?}");
    l.shutdown();
}

// --- document sync and diagnostics ---------------------------------------------

/// Diagnostics the server publishes for a synced document arrive as
/// `lsp://diagnostics` { path, diagnostics }, the path turned back from
/// the file URI (the conformance suite's `lsp_diagnostics_published`).
#[test]
fn diagnostics_are_published_as_events() {
    let st = Stub::new("diag");
    let (l, rec) = lsp();
    let path = st.path("src/diag file.rs");
    let text = "fn main() {\n    // TODO: one\n    let x = 1; // TODO two\n}\n";
    l.sync(&st.doc(&path, text)).unwrap();
    let want = path.clone();
    let d = rec
        .wait_for("lsp://diagnostics", Duration::from_secs(10), |p| p["path"] == want.as_str())
        .expect("no lsp://diagnostics for the document");
    let diag = |line: u64, ch: u64| {
        json!({
            "range": { "start": { "line": line, "character": ch }, "end": { "line": line, "character": ch + 4 } },
            "severity": 2, "source": "hut-stub-lsp", "message": format!("TODO at {line}:{ch}"),
        })
    };
    assert_eq!(d, json!({ "path": path, "diagnostics": [diag(1, 7), diag(2, 18)] }));
    l.shutdown();
}

/// The first sync opens the document, later ones change it (full text),
/// and the server's diagnostics follow the new text.
#[test]
fn later_syncs_are_changes_with_the_new_text() {
    let st = Stub::new("change");
    let (l, rec) = lsp();
    let path = st.path("src/change.rs");
    l.sync(&st.doc(&path, "// TODO\n")).unwrap();
    l.sync(&st.doc(&path, "\n\n  // TODO\n")).unwrap();
    let want = path.clone();
    let d = rec
        .wait_for("lsp://diagnostics", Duration::from_secs(10), |p| {
            p["path"] == want.as_str() && p["diagnostics"][0]["message"] == "TODO at 2:5"
        })
        .expect("no diagnostics for the changed text");
    assert_eq!(d["diagnostics"].as_array().unwrap().len(), 1);
    let m = st.methods();
    let opens = m.iter().filter(|m| *m == "textDocument/didOpen").count();
    let changes = m.iter().filter(|m| *m == "textDocument/didChange").count();
    assert_eq!((opens, changes), (1, 1), "{m:?}");
    l.shutdown();
}

/// Close sends `didClose`; the next sync opens the document again. Closing
/// a document that was never opened sends nothing.
#[test]
fn close_then_sync_reopens() {
    let st = Stub::new("close");
    let (l, _rec) = lsp();
    let path = st.path("src/close.rs");
    l.sync(&st.doc(&path, "a\n")).unwrap();
    l.close(&st.root, &st.cmd, &path).unwrap();
    l.close(&st.root, &st.cmd, &st.path("src/never.rs")).unwrap();
    l.sync(&st.doc(&path, "b\n")).unwrap();
    // A request after the syncs is answered only once they've been read,
    // so the log is complete when it returns.
    l.hover(&st.doc(&path, "b\n"), 0, 0).unwrap();
    let m: Vec<String> = st
        .methods()
        .into_iter()
        .filter(|m| m.starts_with("textDocument/did"))
        .collect();
    assert_eq!(
        m,
        ["textDocument/didOpen", "textDocument/didClose", "textDocument/didOpen"],
        "{:?}",
        st.methods()
    );
    l.shutdown();
}

// --- restart, crash, shutdown ----------------------------------------------------

/// Restart kills the old server and starts a new one: a second
/// `initialize` in a new process, the old one gone, and no `exited` for
/// the kill we made ourselves.
#[test]
fn restart_replaces_the_server_silently() {
    let st = Stub::new("restart");
    let (l, rec) = lsp();
    l.start(&st.root, &st.cmd);
    let old = st.init_pid(0);
    let s = l.restart(&st.root, &st.cmd);
    assert_eq!(s, json!({ "key": st.key(), "state": "ready" }));
    let new = st.init_pid(1);
    assert_ne!(old, new);
    assert!(eventually(Duration::from_secs(5), || !alive(old)), "the old server {old} survived");
    assert!(alive(new));
    assert_eq!(states(&rec, &st.key()), ["starting", "ready", "starting", "ready"]);
    l.shutdown();
}

/// A server that dies unasked is reported `exited`, and the next request
/// spawns and initializes a fresh one.
#[test]
fn a_crashed_server_is_reported_and_replaced() {
    let st = Stub::new("crash");
    let (l, rec) = lsp();
    l.start(&st.root, &st.cmd);
    let pid = st.init_pid(0);
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    let key = st.key();
    assert!(
        rec.wait_for("lsp://status", Duration::from_secs(5), |p| p["key"] == key.as_str()
            && p["state"] == "exited")
            .is_some(),
        "no exited status: {:?}",
        rec.all()
    );
    assert_eq!(l.status(&st.root, &st.cmd).unwrap()["state"], "exited");

    let path = st.path("src/after.rs");
    let h = l.hover(&st.doc(&path, "let again = 1;\n"), 0, 5).unwrap();
    assert_eq!(h["contents"]["value"], "`again`");
    assert_eq!(st.count("initialize"), 2, "{:?}", st.received());
    assert_eq!(l.status(&st.root, &st.cmd).unwrap()["state"], "ready");
    l.shutdown();
}

/// Shutdown kills every server, without reporting them as crashed.
#[test]
fn shutdown_kills_every_server() {
    let st = Stub::new("shutdown");
    let other = st.tmp.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let other = other.to_string_lossy().into_owned();
    let (l, rec) = lsp();
    l.start(&st.root, &st.cmd);
    l.start(&other, &st.cmd);
    let pids = [st.init_pid(0), st.init_pid(1)];
    l.shutdown();
    for pid in pids {
        assert!(eventually(Duration::from_secs(5), || !alive(pid)), "server {pid} survived shutdown");
    }
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        !rec.named("lsp://status").iter().any(|p| p["state"] == "exited"),
        "a shutdown reported as a crash: {:?}",
        rec.all()
    );
}

/// The server runs in its root: a relative path it resolves is the root's.
#[test]
fn the_server_runs_in_its_root() {
    let st = Stub::new("cwd");
    let (l, _rec) = lsp();
    let marker = Path::new(&st.root).join("cwd-marker");
    let cmd: Vec<String> = [
        "/bin/sh",
        "-c",
        "pwd > cwd-marker; exec python3 \"$0\"",
        &repo_root().join("docker/sshd-test/stub-lsp.py").to_string_lossy(),
    ]
    .map(String::from)
    .to_vec();
    assert_eq!(l.start(&st.root, &cmd)["state"], "ready");
    let pwd = std::fs::read_to_string(&marker).unwrap();
    assert_eq!(std::fs::canonicalize(pwd.trim()).unwrap(), std::fs::canonicalize(&st.root).unwrap());
    l.shutdown();
}
