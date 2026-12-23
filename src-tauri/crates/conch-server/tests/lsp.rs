//! T6.2: conch-server serves `lsp` (docs/plans/remote-server.md, Phase 6).
//!
//! Language servers belong to the daemon, not to a connection: that is what
//! keeps one warm across a dropped link. The key test is the plan's own:
//! **after a proxy kill -9 and `proxy --reconnect`, the language server's
//! `initialize` count is still 1, and hover answers within 1 s.**
//!
//! Every `lsp_*` command the cap table routes to `lsp` is served through
//! `hut_core::lsp` with the dispatch's args (camelCase, minus `conn`):
//! document requests take `{ root, path, langId, cmd, text, … }` and answer
//! what the app's local arm answers (hover verbatim, definition as rows),
//! and the server's pushes (`lsp://status`, `lsp://diagnostics`) arrive as
//! `Event`s under those names.
//!
//! The language server is the fixture's stub (docker/sshd-test/stub-lsp.py)
//! under python3, with its method log (`HUT_STUB_LSP_LOG`, one
//! "<pid> <method>" line per message) passed through `env` in the launch
//! command, so each test's server key is its own.

mod support;

use std::path::PathBuf;
use std::time::{Duration, Instant};

use hut_proto::caps::{command_caps, Cap, Route};
use serde_json::{json, Value};

use support::*;

/// One test's daemon, client, workspace root and stub launch command.
struct Fx {
    home: Home,
    client: Client,
    root: String,
    cmd: Vec<String>,
    log: PathBuf,
}

impl Fx {
    fn new() -> Self {
        let home = Home::new();
        let client = Client::connect(&home, "ws");
        let root_dir = std::fs::canonicalize(home.scratch("ws")).unwrap().join("repo");
        std::fs::create_dir_all(root_dir.join("src")).unwrap();
        let log = std::fs::canonicalize(home.scratch("log")).unwrap().join("stub-lsp.log");
        let cmd = vec![
            "env".to_string(),
            format!("HUT_STUB_LSP_LOG={}", log.display()),
            "python3".to_string(),
            stub_lsp().to_string_lossy().into_owned(),
        ];
        Self { home, client, root: root_dir.to_string_lossy().into_owned(), cmd, log }
    }

    fn path(&self, rel: &str) -> String {
        format!("{}/{rel}", self.root)
    }

    fn key(&self) -> String {
        format!("{}@{}", self.cmd.join(" "), self.root)
    }

    /// A document request's args.
    fn doc(&self, path: &str, text: &str, line: u32, character: u32) -> Value {
        json!({
            "root": self.root, "path": path, "langId": "rust", "cmd": self.cmd,
            "line": line, "character": character, "text": text,
        })
    }

    /// Every "<pid> <method>" line the stub logged.
    fn received(&self) -> Vec<(u32, String)> {
        std::fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| {
                let (pid, m) = l.split_once(' ')?;
                Some((pid.parse().ok()?, m.to_string()))
            })
            .collect()
    }

    fn count(&self, method: &str) -> usize {
        self.received().iter().filter(|(_, m)| m == method).count()
    }
}

const TEXT: &str = "fn main() {\n    let needle = 1;\n}\n";

fn status_for(key: &str, state: &'static str) -> impl Fn(&Pushed) -> bool {
    let key = key.to_string();
    move |e| e.name == "lsp://status" && e.payload["key"] == key.as_str() && e.payload["state"] == state
}

// ---------------------------------------------------------------------------
// Start, status, requests, pushes
// ---------------------------------------------------------------------------

/// `lsp_start` answers the status record, pushes the transitions as
/// `lsp://status`, and `lsp_status` answers the same record.
#[test]
fn lsp_start_reports_ready_and_pushes_the_status() {
    let mut fx = Fx::new();
    let (root, cmd, key) = (fx.root.clone(), fx.cmd.clone(), fx.key());
    let s = fx.client.ok("lsp_start", json!({ "root": root, "cmd": cmd }));
    assert_eq!(s, json!({ "key": key, "state": "ready" }));
    assert_eq!(fx.client.ok("lsp_status", json!({ "root": root, "cmd": cmd })), s);
    assert!(fx.client.wait_event(WAIT, status_for(&key, "starting")).is_some(), "no lsp://status starting");
    assert!(fx.client.wait_event(WAIT, status_for(&key, "ready")).is_some(), "no lsp://status ready");
    assert_eq!(fx.count("initialize"), 1);
}

/// A server never started has no status: null.
#[test]
fn lsp_status_of_a_server_never_started_is_null() {
    let mut fx = Fx::new();
    let (root, cmd) = (fx.root.clone(), fx.cmd.clone());
    assert_eq!(fx.client.ok("lsp_status", json!({ "root": root, "cmd": cmd })), Value::Null);
}

/// Hover answers the server's result verbatim, and it's warm: within 1 s.
#[test]
fn hover_answers_the_servers_result() {
    let mut fx = Fx::new();
    let path = fx.path("src/main.rs");
    let args = fx.doc(&path, TEXT, 1, 9);
    let h = fx.client.ok("lsp_hover", args.clone());
    assert_eq!(h["contents"]["value"], "`needle`", "{h}");
    let t = Instant::now();
    let again = fx.client.ok("lsp_hover", args);
    assert!(t.elapsed() < Duration::from_secs(1), "warm hover took {:?}", t.elapsed());
    assert_eq!(again, h);
    assert_eq!(fx.count("initialize"), 1);
}

/// Definition is normalized to the app's rows.
#[test]
fn definition_answers_rows() {
    let mut fx = Fx::new();
    let path = fx.path("src/def.rs");
    let text = "let 🎉 = 1; let needle = 2;\nuse(needle);\n";
    let rows = fx.client.ok("lsp_definition", fx.doc(&path, text, 1, 6));
    assert_eq!(rows, json!([{ "path": path, "line": 0, "character": 16, "endLine": 0, "endCharacter": 22 }]));
    assert_eq!(fx.client.ok("lsp_definition", fx.doc(&path, "a   b\n", 0, 2)), json!([]));
}

/// Diagnostics the server publishes arrive as `lsp://diagnostics`
/// `{ path, diagnostics }`, the conformance suite's expectation.
#[test]
fn diagnostics_are_pushed() {
    let mut fx = Fx::new();
    let path = fx.path("src/diag file.rs");
    let text = "fn main() {\n    // TODO: one\n    let x = 1; // TODO two\n}\n";
    fx.client.ok("lsp_hover", fx.doc(&path, text, 0, 0));
    let want = path.clone();
    let e = fx
        .client
        .wait_event(WAIT, |e| e.name == "lsp://diagnostics" && e.payload["path"] == want.as_str())
        .unwrap_or_else(|| panic!("no lsp://diagnostics: {:?}", fx.client.events));
    let diag = |line: u64, ch: u64| {
        json!({
            "range": { "start": { "line": line, "character": ch }, "end": { "line": line, "character": ch + 4 } },
            "severity": 2, "source": "hut-stub-lsp", "message": format!("TODO at {line}:{ch}"),
        })
    };
    assert_eq!(e.payload, json!({ "path": path, "diagnostics": [diag(1, 7), diag(2, 18)] }));
}

/// `lsp_close` closes a document the editor closed: the language server
/// gets `didClose`, and the next request about it opens it again with the
/// text it sends. Closing a document that isn't open, or on a server never
/// started, is a no-op.
#[test]
fn lsp_close_closes_the_document_and_the_next_request_reopens_it() {
    let mut fx = Fx::new();
    let (root, cmd) = (fx.root.clone(), fx.cmd.clone());
    let path = fx.path("src/main.rs");
    let close = json!({ "root": root, "cmd": cmd, "path": path });
    assert_eq!(fx.client.ok("lsp_close", close.clone()), Value::Null, "no server yet");
    fx.client.ok("lsp_hover", fx.doc(&path, TEXT, 1, 9));
    assert_eq!(fx.client.ok("lsp_close", close.clone()), Value::Null);
    let until = Instant::now() + WAIT;
    while fx.count("textDocument/didClose") == 0 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(fx.count("textDocument/didClose"), 1, "{:?}", fx.received());
    assert_eq!(fx.client.ok("lsp_close", close), Value::Null, "already closed");
    assert_eq!(fx.count("textDocument/didClose"), 1, "{:?}", fx.received());
    let h = fx.client.ok("lsp_hover", fx.doc(&path, TEXT, 1, 9));
    assert_eq!(h["contents"]["value"], "`needle`", "{h}");
    assert_eq!(fx.count("textDocument/didOpen"), 2, "opened again: {:?}", fx.received());
    assert_eq!(fx.count("initialize"), 1);
}

/// `lsp_restart` replaces the server: a second `initialize` in a new
/// process.
#[test]
fn restart_starts_a_new_server() {
    let mut fx = Fx::new();
    let (root, cmd, key) = (fx.root.clone(), fx.cmd.clone(), fx.key());
    fx.client.ok("lsp_start", json!({ "root": root, "cmd": cmd }));
    let s = fx.client.ok("lsp_restart", json!({ "root": root, "cmd": cmd }));
    assert_eq!(s, json!({ "key": key, "state": "ready" }));
    assert_eq!(fx.count("initialize"), 2);
    let pids: std::collections::BTreeSet<u32> =
        fx.received().into_iter().filter(|(_, m)| m == "initialize").map(|(p, _)| p).collect();
    assert_eq!(pids.len(), 2, "{:?}", fx.received());
}

/// Failure path: a server binary that doesn't exist is `failed` with
/// "<bin> not found", both as the answer and as a push, and requests to it
/// are errors carrying that text.
#[test]
fn a_missing_language_server_is_failed_not_found() {
    let mut fx = Fx::new();
    let root = fx.root.clone();
    let cmd = vec!["hut-no-such-lsp".to_string()];
    let key = format!("hut-no-such-lsp@{root}");
    let s = fx.client.ok("lsp_start", json!({ "root": root, "cmd": cmd }));
    assert_eq!(s, json!({ "key": key, "state": "failed", "detail": "hut-no-such-lsp not found" }));
    assert!(fx.client.wait_event(WAIT, status_for(&key, "failed")).is_some(), "no lsp://status failed");
    let path = fx.path("src/a.rs");
    let e = fx.client.err(
        "lsp_hover",
        json!({ "root": root, "path": path, "langId": "rust", "cmd": cmd, "line": 0, "character": 0, "text": "x" }),
    );
    assert!(e.message.contains("hut-no-such-lsp not found"), "{e:?}");
}

/// Failure path: a document request without its args is a `Bug`, not a
/// hang or a crash.
#[test]
fn a_request_missing_args_is_a_bug() {
    let mut fx = Fx::new();
    let e = fx.client.err("lsp_hover", json!({ "root": fx.root.clone() }));
    assert_eq!(e.remote().expect("a RemoteError").kind, hut_proto::Kind::Bug, "{e:?}");
    let p = fx.client.send(ping());
    fx.client.wait_reply(p, WAIT);
}

// ---------------------------------------------------------------------------
// T6.2: warm across a dropped connection
// ---------------------------------------------------------------------------

/// The plan's key LSP test: kill -9 the proxy, `proxy --reconnect`, and the
/// same language server answers: `initialize` count still 1, hover within
/// 1 s.
#[test]
fn after_a_proxy_kill_and_reconnect_the_server_is_still_warm() {
    let mut fx = Fx::new();
    let path = fx.path("src/main.rs");
    let args = fx.doc(&path, TEXT, 1, 9);
    assert_eq!(fx.client.ok("lsp_hover", args.clone())["contents"]["value"], "`needle`");
    assert_eq!(fx.count("initialize"), 1);
    let server_pid = fx.received()[0].0;
    let daemon = fx.home.daemon_pid("ws");

    fx.client.kill_proxy();
    assert!(pid_alive(daemon), "the daemon outlives its proxy");
    assert!(pid_alive(server_pid), "the language server outlives the proxy");
    fx.client.reconnect(&fx.home, "ws");

    let t = Instant::now();
    let h = fx.client.ok("lsp_hover", args);
    assert!(t.elapsed() < Duration::from_secs(1), "hover after reconnect took {:?}", t.elapsed());
    assert_eq!(h["contents"]["value"], "`needle`");
    assert_eq!(fx.count("initialize"), 1, "the reconnect re-initialized the server: {:?}", fx.received());
    assert!(fx.received().iter().all(|(p, _)| *p == server_pid), "a second server process: {:?}", fx.received());
    assert!(fx.client.gaps.is_empty(), "holes in the server's ids: {:?}", fx.client.gaps);
}

/// Pushes made while no client is attached are replayed after the flush:
/// diagnostics for a document synced just before the proxy died still
/// reach the client.
#[test]
fn diagnostics_published_while_detached_are_replayed() {
    let mut fx = Fx::new();
    let path = fx.path("src/late.rs");
    let args = fx.doc(&path, "// TODO: late\n", 0, 0);
    fx.client.send_lossy(request_with("lsp_hover", &args));
    fx.client.kill_proxy();
    std::thread::sleep(Duration::from_millis(1500));
    fx.client.reconnect(&fx.home, "ws");
    let want = path.clone();
    assert!(
        fx.client.wait_event(WAIT, |e| e.name == "lsp://diagnostics" && e.payload["path"] == want.as_str()).is_some(),
        "diagnostics published while detached were lost: {:?}",
        fx.client.events
    );
}

// ---------------------------------------------------------------------------
// Every lsp command is served
// ---------------------------------------------------------------------------

/// A check of one command's result.
type Check = Box<dyn Fn(&Value)>;

/// A case per `lsp` command: its args, and a check of its result.
fn lsp_case(fx: &Fx, cmd: &str) -> Option<(Value, Check)> {
    let path = fx.path("src/main.rs");
    let doc = fx.doc(&path, TEXT, 1, 9);
    let with = |extra: Value| {
        let mut v = doc.clone();
        v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        v
    };
    let any: Check = Box::new(|_| {});
    let (root, lsp_cmd) = (fx.root.clone(), fx.cmd.clone());
    Some(match cmd {
        "lsp_start" | "lsp_restart" => {
            (json!({ "root": root, "cmd": lsp_cmd }), Box::new(|v: &Value| assert_eq!(v["state"], "ready", "{v}")))
        }
        "lsp_status" => (json!({ "root": root, "cmd": lsp_cmd }), any),
        "lsp_hover" => (doc, Box::new(|v: &Value| assert_eq!(v["contents"]["value"], "`needle`", "{v}"))),
        "lsp_definition" => (doc, Box::new(|v: &Value| assert!(v.is_array(), "{v}"))),
        "lsp_completion" | "lsp_references" | "lsp_signature_help" | "lsp_prepare_rename" => (doc, any),
        "lsp_rename" => (with(json!({ "newName": "haystack" })), any),
        "lsp_formatting" => (with(json!({ "tabSize": 4, "insertSpaces": true })), any),
        "lsp_code_action" => (
            with(json!({ "startLine": 1, "startCharacter": 0, "endLine": 1, "endCharacter": 4, "diagnostics": [] })),
            any,
        ),
        "lsp_code_action_resolve" => (json!({ "root": root, "cmd": lsp_cmd, "action": { "title": "x" } }), any),
        "lsp_execute_command" => (json!({ "root": root, "cmd": lsp_cmd, "command": "noop", "arguments": [] }), any),
        "lsp_document_symbols" => (doc, any),
        "lsp_close" => (json!({ "root": root, "cmd": lsp_cmd, "path": path }), Box::new(|v: &Value| assert!(v.is_null(), "{v}"))),
        // Discovery and auto-install run on the daemon's host.
        "lsp_probe" => (json!({ "bin": "python3" }), Box::new(|v: &Value| assert_eq!(v, &json!(true)))),
        "lsp_workspace_langs" => (json!({ "root": root }), Box::new(|v: &Value| assert!(v.is_object(), "{v}"))),
        "lsp_install_probe" => (
            json!({ "names": ["python3", "hut-no-such-bin"] }),
            Box::new(|v: &Value| assert_eq!(v, &json!([true, false]))),
        ),
        "lsp_install_start" => (json!({ "id": "i1", "server": "stub", "command": "echo installed" }), any),
        _ => return None,
    })
}

fn lsp_commands() -> Vec<&'static str> {
    command_caps().iter().filter(|c| c.route == Route::Cap(Cap::Lsp)).map(|c| c.name).collect()
}

/// Every command the cap table routes to `lsp` is served (table-driven: a
/// routed command with no case fails, so a new one can't slip through).
#[test]
fn every_lsp_command_is_served() {
    let mut fx = Fx::new();
    let mut failed = Vec::new();
    for cmd in lsp_commands() {
        let Some((args, check)) = lsp_case(&fx, cmd) else {
            failed.push(format!("{cmd}: no case in this table"));
            continue;
        };
        match fx.client.call(cmd, args.clone()) {
            Ok(v) => {
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(&v))).is_err() {
                    failed.push(format!("{cmd}: answered {v} but the check failed"));
                }
            }
            Err(e) => failed.push(format!("{cmd} {args}: {e:?}")),
        }
    }
    assert!(failed.is_empty(), "{} lsp commands not served:\n{}", failed.len(), failed.join("\n"));
    assert_eq!(fx.count("initialize"), 2, "one start and one restart: {:?}", fx.received());
}

/// `lsp_install_start` runs the install on the daemon's host and reports it
/// as the app does: `lsp://install` events ending `done` with code 0.
#[test]
fn lsp_install_start_reports_through_lsp_install_events() {
    let mut fx = Fx::new();
    fx.client.ok("lsp_install_start", json!({ "id": "i7", "server": "stub", "command": "echo installed" }));
    let e = fx
        .client
        .wait_event(Duration::from_secs(10), |e| e.name == "lsp://install" && e.payload["state"] == "done")
        .unwrap_or_else(|| panic!("no lsp://install done: {:?}", fx.client.events));
    assert_eq!(e.payload["id"], "i7");
    assert_eq!(e.payload["server"], "stub");
    assert_eq!(e.payload["code"], 0);
}

// ---------------------------------------------------------------------------
// Install failure paths
// ---------------------------------------------------------------------------

/// A daemon whose installs run in `/bin/sh`, for the install failure paths.
fn install_client() -> (Home, Client) {
    let mut home = Home::new();
    home.set_env("SHELL", "/bin/sh");
    let client = Client::connect(&home, "ws");
    (home, client)
}

fn install_final(client: &mut Client, id: &str, within: Duration) -> Pushed {
    let id = id.to_string();
    client
        .wait_event(within, move |e| {
            e.name == "lsp://install" && e.payload["id"] == id.as_str() && e.payload["state"] != "running"
        })
        .unwrap_or_else(|| panic!("no final lsp://install within {within:?}: {:?}", client.events))
}

/// A failing install ends `failed` with its exit code, and its last line as
/// the detail.
#[test]
fn a_failing_install_reports_its_code_and_last_line() {
    let (_home, mut client) = install_client();
    client.ok(
        "lsp_install_start",
        json!({ "id": "f1", "server": "stub", "command": "echo first; sleep 0.3; echo boom >&2; exit 3" }),
    );
    let e = install_final(&mut client, "f1", Duration::from_secs(10));
    assert_eq!(e.payload, json!({ "id": "f1", "server": "stub", "state": "failed", "code": 3, "detail": "boom" }));
}

/// While an install runs, another with the same id or any other id is
/// refused; cancelling an unknown id is false; cancelling the running one
/// kills its whole process group (the `sleep` too, or the final event would
/// wait for it), and its final event says `cancelled`.
#[test]
fn installs_are_one_at_a_time_and_cancel_kills_the_group() {
    let (_home, mut client) = install_client();
    client.ok("lsp_install_start", json!({ "id": "c1", "server": "stub", "command": "echo started; sleep 30; echo never" }));
    client
        .wait_event(WAIT, |e| e.name == "lsp://install" && e.payload["line"] == "started")
        .unwrap_or_else(|| panic!("the install never started: {:?}", client.events));

    let e = client.err("lsp_install_start", json!({ "id": "c1", "server": "stub", "command": "true" }));
    assert_eq!(e.message, "install c1 is already running");
    let e = client.err("lsp_install_start", json!({ "id": "c2", "server": "stub", "command": "true" }));
    assert_eq!(e.message, "an install is already running on this host");
    assert_eq!(client.ok("lsp_install_cancel", json!({ "id": "nope" })), json!(false));

    let t = Instant::now();
    assert_eq!(client.ok("lsp_install_cancel", json!({ "id": "c1" })), json!(true));
    let e = install_final(&mut client, "c1", Duration::from_secs(10));
    assert_eq!(e.payload["state"], "failed", "{}", e.payload);
    assert_eq!(e.payload["detail"], "cancelled", "{}", e.payload);
    assert!(t.elapsed() < Duration::from_secs(10), "the cancelled install ran on");

    // The next install is free to start.
    client.ok("lsp_install_start", json!({ "id": "c3", "server": "stub", "command": "echo again" }));
    assert_eq!(install_final(&mut client, "c3", Duration::from_secs(10)).payload["state"], "done");
}
