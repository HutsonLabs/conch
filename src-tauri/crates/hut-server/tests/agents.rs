//! T6.4: hut-server serves `agents` (docs/plans/remote-server.md, Phase 6):
//! the new-agent dialog's launch, the fleet listing, stop and forget, run
//! through `hut_core::agents` on the daemon's host, with the daemon's
//! `$HOME` (whose `.term-hut/agents` is the agent dir) and `$PATH` (which
//! resolves `claude` and `th`).
//!
//! The commands are the web dispatch's, minus `conn`:
//! - `new_agent_launch { command, prompt, promptPath, writeOnly? }` →
//!   `{ agentId, pid, report }`;
//! - `agents_list {}` → hut-core's rows `{ id, live, pid, bytes, mtime, meta }`;
//!   with `snapshots: true` (the fleet listing) each row also carries its
//!   dir's `snapshot { outTail, errTail, heartbeat, exitCode }`, which the
//!   app derives the agent's state from;
//! - `agent_stop { agentId }`, `agent_forget { agentId }`,
//!   `agents_stop_all { agentIds }`, `agents_clear_all { agentIds }` → null.
//!
//! The expectations are hut-core's own (tests in crates/hut-core/tests/
//! agents.rs), which ported the Phase 0 peer characterization: the server
//! must answer exactly what hut-core answers on the same host. `th` is the
//! sshd fixture's stub (docker/sshd-test/stub-th.sh); `claude` is a stub
//! that blocks on its FIFO like the CLI. Every agent a test starts is
//! killed before it ends (forget, or the kill in `Drop`).

mod support;

use std::path::{Path, PathBuf};
use std::time::Duration;

use hut_core::agents::{self, Host, SpawnParams};
use serde_json::{json, Value};

use support::*;

const PROMPT: &str = "check the $HOME `tree` and don't \"stop\"\nsecond line";

struct Fx {
    home: Home,
    client: Client,
    /// The daemon's host, for spawning agents and comparing with hut-core.
    host: Host,
    pids: Vec<u32>,
}

impl Fx {
    fn new() -> Self {
        let mut home = Home::new();
        let bin = home.path().join("bin");
        script(&bin.join("claude"), "#!/bin/sh\nexec /bin/cat\n");
        script(&bin.join("th"), &std::fs::read_to_string(stub_th()).unwrap());
        let path = format!("{}:/usr/bin:/bin", bin.display());
        home.set_env("PATH", &path);
        let host = Host { home: home.path().to_path_buf(), path };
        let client = Client::connect(&home, "ws");
        Self { home, client, host, pids: Vec::new() }
    }

    fn home(&self) -> &Path {
        self.home.path()
    }

    fn agent_dir(&self, id: &str) -> PathBuf {
        self.home().join(".term-hut/agents").join(id)
    }

    fn th_log(&self) -> String {
        std::fs::read_to_string(self.home().join(".term-hut/stub-th.log")).unwrap_or_default()
    }

    /// A real detached agent on the daemon's host, started by hut-core.
    fn spawn_agent(&mut self, id: &str) -> u32 {
        let pid = agents::spawn(&self.host, &SpawnParams { agent_id: id.into(), cwd: "/".into(), ..Default::default() })
            .unwrap();
        self.pids.push(pid);
        pid
    }

    fn rows(&mut self) -> Vec<Value> {
        let v = self.client.ok("agents_list", json!({}));
        v.as_array().unwrap_or_else(|| panic!("agents_list answers an array, got {v}")).clone()
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        for pid in &self.pids {
            unsafe { libc::kill(*pid as i32, libc::SIGKILL) };
        }
    }
}

fn row<'a>(rows: &'a [Value], id: &str) -> &'a Value {
    rows.iter().find(|r| r["id"] == id).unwrap_or_else(|| panic!("no row for {id}: {rows:?}"))
}

/// The dialog's printed line, as ui/src/newAgent.js assembles it.
fn agent_command(cwd: &str, prompt_path: &str) -> String {
    format!(
        "th agent run --cwd {cwd} --label \"conformance run\" --permission-mode default \
         --effort low --prompt-file {prompt_path}"
    )
}

// ---------------------------------------------------------------------------
// new_agent_launch
// ---------------------------------------------------------------------------

/// The launch writes the prompt under the daemon's home and runs the
/// printed line there verbatim (`~` is the daemon's `$HOME`); the reply is
/// the parsed id and pid with the CLI's report lines.
#[test]
fn new_agent_launch_runs_the_printed_line_on_the_server_host() {
    let mut fx = Fx::new();
    let pp = "~/.term-hut/prompts/spawned.md";
    let r = fx.client.ok(
        "new_agent_launch",
        json!({ "command": agent_command("~", pp), "prompt": PROMPT, "promptPath": pp }),
    );
    let id = r["agentId"].as_str().unwrap_or_else(|| panic!("no agentId: {r}")).to_string();
    let pid = r["pid"].as_u64().unwrap_or_else(|| panic!("no pid: {r}"));
    assert!(id.starts_with("stubagent") && pid > 0, "{r}");
    assert_eq!(
        r["report"],
        json!([
            format!("{id} · spawned · pid {pid} · ~/.term-hut/agents/{id}/"),
            "✓ detached — attach from any device with ⌘⇧A",
        ])
    );
    let mut keys: Vec<&String> = r.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["agentId", "pid", "report"]);

    let home = fx.home().display().to_string();
    let prompt_file = format!("{home}/.term-hut/prompts/spawned.md");
    assert_eq!(std::fs::read_to_string(&prompt_file).unwrap(), PROMPT);
    let log = fx.th_log();
    let call: Vec<&str> = log.lines().collect();
    assert_eq!(
        call[..call.len() - 1],
        [
            "--- call", "agent", "run", "--cwd", home.as_str(), "--label", "conformance run",
            "--permission-mode", "default", "--effort", "low", "--prompt-file", prompt_file.as_str(),
        ],
        "{log}"
    );
    let term = call.last().unwrap().strip_prefix("--- TERM=").expect("TERM line");
    assert!(!term.is_empty(), "TERM unset: the CLI would say \"started by cron\"");
}

/// Write-only stages the prompt and runs nothing.
#[test]
fn new_agent_launch_write_only_stages_the_prompt() {
    let mut fx = Fx::new();
    let pp = "~/.term-hut/prompts/staged.md";
    let r = fx.client.ok(
        "new_agent_launch",
        json!({ "command": agent_command("~", pp), "prompt": PROMPT, "promptPath": pp, "writeOnly": true }),
    );
    assert_eq!(r, json!({ "agentId": null, "pid": null, "report": [format!("prompt written to {pp}")] }));
    assert_eq!(std::fs::read_to_string(fx.home().join(".term-hut/prompts/staged.md")).unwrap(), PROMPT);
    assert_eq!(fx.th_log(), "", "write-only ran th");
}

/// Failure path: anything that isn't the dialog's line, or writes outside
/// the prompt dir, is refused with hut-core's reason, and nothing is written
/// or run.
#[test]
fn new_agent_launch_refusals_are_errors() {
    let mut fx = Fx::new();
    let pp = "~/.term-hut/prompts/refused.md";
    let good = agent_command("~", pp);
    for (command, path, why) in [
        ("th web stop".to_string(), pp, "not a `th agent run` command"),
        (format!("{good}; rm -rf ~"), pp, "refusing shell metacharacter ';' in command"),
        (good.clone(), "~/elsewhere/x.md", "prompt path must be ~/.term-hut/prompts/<slug>.md, got ~/elsewhere/x.md"),
    ] {
        let e = fx.client.err("new_agent_launch", json!({ "command": command, "prompt": PROMPT, "promptPath": path }));
        assert_eq!(e.message, why, "{command}");
        assert_eq!(e.remote().expect("a RemoteError").stage, hut_proto::Stage::Command);
    }
    assert!(!fx.home().join(".term-hut/prompts").exists(), "a refused launch wrote its prompt");
    assert_eq!(fx.th_log(), "", "a refused launch ran th");
}

/// Failure path: the CLI's own error line is the reply.
#[test]
fn new_agent_launch_reports_the_clis_error() {
    let mut fx = Fx::new();
    let pp = "~/.term-hut/prompts/missing-cwd.md";
    let e = fx.client.err(
        "new_agent_launch",
        json!({ "command": agent_command("~/no-such-dir", pp), "prompt": PROMPT, "promptPath": pp }),
    );
    assert_eq!(
        e.message,
        format!("hut: --cwd {}/no-such-dir: No such file or directory (os error 2)", fx.home().display())
    );
}

// ---------------------------------------------------------------------------
// The listing, stop, forget
// ---------------------------------------------------------------------------

/// An empty home lists nothing.
#[test]
fn an_empty_home_lists_nothing() {
    let mut fx = Fx::new();
    assert_eq!(fx.rows(), Vec::<Value>::new());
}

/// The listing is hut-core's on the daemon's host; stop kills the agent
/// and keeps its dir; forget removes the dir.
#[test]
fn agents_list_stop_and_forget() {
    let mut fx = Fx::new();
    let pid = fx.spawn_agent("ag_srv1");
    let rows = fx.rows();
    assert_eq!(rows, agents::list(&fx.host).unwrap(), "the server's listing is hut-core's");
    let r = row(&rows, "ag_srv1");
    assert_eq!(r["live"], true, "{r}");
    assert_eq!(r["pid"], pid);

    assert_eq!(fx.client.ok("agent_stop", json!({ "agentId": "ag_srv1" })), Value::Null);
    assert!(wait_dead(pid, Duration::from_secs(5)), "agent_stop left the agent running");
    assert_eq!(row(&fx.rows(), "ag_srv1")["live"], false);
    assert!(fx.agent_dir("ag_srv1").join("out.ndjson").exists(), "stop removed the dir");

    assert_eq!(fx.client.ok("agent_forget", json!({ "agentId": "ag_srv1" })), Value::Null);
    assert!(!fx.agent_dir("ag_srv1").exists(), "forget kept the dir");
    assert_eq!(fx.rows(), Vec::<Value>::new());
}

/// A finished agent's dir, written by hand: meta, stream, stderr, the
/// heartbeat and exit code files a launcher leaves, and no live pid.
fn finished_agent_dir(dir: &Path, heartbeat: Option<&str>, exit_code: Option<&str>) {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("meta.jsonl"), "{\"runtime\":\"generic\",\"label\":\"snap\"}\n").unwrap();
    std::fs::write(dir.join("out.ndjson"), "{\"type\":\"text\",\"text\":\"working\"}\n").unwrap();
    std::fs::write(dir.join("err.log"), "warming up\nboom: it broke\n").unwrap();
    if let Some(h) = heartbeat {
        std::fs::write(dir.join("heartbeat"), h).unwrap();
    }
    if let Some(c) = exit_code {
        std::fs::write(dir.join("exit_code"), c).unwrap();
    }
}

/// The fleet listing (`snapshots: true`) sends each agent's dir snapshot
/// with its row, under the keys the app reads: the stream's and stderr's
/// tails verbatim, and the heartbeat and exit code as numbers. A dir with
/// neither file sends them as null, and the row itself is hut-core's.
#[test]
fn agents_list_with_snapshots_sends_each_agents_dir_snapshot() {
    let mut fx = Fx::new();
    finished_agent_dir(&fx.agent_dir("ag_snap1"), Some("1700000123\n"), Some("3\n"));
    finished_agent_dir(&fx.agent_dir("ag_snap2"), None, None);

    let plain = fx.rows();
    assert!(plain.iter().all(|r| r.get("snapshot").is_none()), "a plain listing sends no snapshot: {plain:?}");

    let v = fx.client.ok("agents_list", json!({ "snapshots": true }));
    let rows = v.as_array().unwrap_or_else(|| panic!("agents_list answers an array, got {v}"));
    let snap1 = &row(rows, "ag_snap1")["snapshot"];
    assert_eq!(
        *snap1,
        json!({
            "outTail": "{\"type\":\"text\",\"text\":\"working\"}\n",
            "errTail": "warming up\nboom: it broke\n",
            "heartbeat": 1700000123u64,
            "exitCode": 3,
        })
    );
    let snap2 = &row(rows, "ag_snap2")["snapshot"];
    assert_eq!((snap2["heartbeat"].clone(), snap2["exitCode"].clone()), (Value::Null, Value::Null), "{snap2}");

    let mut stripped: Vec<Value> = rows.clone();
    for r in &mut stripped {
        r.as_object_mut().unwrap().remove("snapshot");
    }
    assert_eq!(stripped, plain, "the rows are the plain listing's");
}

/// The bulk forms stop and forget several agents at once.
#[test]
fn stop_all_and_clear_all() {
    let mut fx = Fx::new();
    let a = fx.spawn_agent("ag_bulk1");
    let b = fx.spawn_agent("ag_bulk2");
    let ids = json!(["ag_bulk1", "ag_bulk2"]);
    assert_eq!(fx.client.ok("agents_stop_all", json!({ "agentIds": ids })), Value::Null);
    assert!(wait_dead(a, Duration::from_secs(5)) && wait_dead(b, Duration::from_secs(5)), "stop_all left agents running");
    let rows = fx.rows();
    assert_eq!((row(&rows, "ag_bulk1")["live"].clone(), row(&rows, "ag_bulk2")["live"].clone()), (json!(false), json!(false)));

    assert_eq!(fx.client.ok("agents_clear_all", json!({ "agentIds": ids })), Value::Null);
    assert!(!fx.agent_dir("ag_bulk1").exists() && !fx.agent_dir("ag_bulk2").exists());
}

/// Failure path: an id that isn't an agent id is refused, and a bulk call
/// with one bad id touches none of the good ones.
#[test]
fn bad_agent_ids_are_refused_before_anything_is_touched() {
    let mut fx = Fx::new();
    let pid = fx.spawn_agent("ag_keep1");
    // The server's refusal is hut-core's, word for word.
    let want = agents::stop(&fx.host, &["../../etc".to_string()]).unwrap_err().to_string();
    let e = fx.client.err("agent_stop", json!({ "agentId": "../../etc" }));
    assert_eq!(e.message, want);
    let e = fx.client.err("agents_clear_all", json!({ "agentIds": ["ag_keep1", "../../etc"] }));
    assert_eq!(e.message, want);
    assert!(pid_alive(pid), "a refused bulk call killed a good agent");
    assert!(fx.agent_dir("ag_keep1").exists(), "a refused bulk call removed a good agent's dir");
    fx.client.ok("agent_forget", json!({ "agentId": "ag_keep1" }));
}

/// Failure path: a missing required arg is a `Bug` at stage `Command`.
#[test]
fn missing_args_are_a_bug() {
    let mut fx = Fx::new();
    for cmd in ["agent_stop", "agent_forget", "agents_stop_all", "agents_clear_all", "new_agent_launch"] {
        let e = fx.client.err(cmd, json!({}));
        let r = e.remote().expect("a RemoteError");
        assert_eq!((r.stage, r.kind), (hut_proto::Stage::Command, hut_proto::Kind::Bug), "{cmd}: {e:?}");
    }
}
