//! T6.4, the rest of the `agents` capability (docs/plans/remote-server.md,
//! Phase 6): what the fleet does with an agent besides launching, listing,
//! stopping and forgetting it (those are in agents.rs). Each command runs on
//! the daemon's host, with the daemon's `$HOME` and `$PATH`, and answers what
//! the app's arm for that host answers (src-tauri answers.rs, agent_context.rs,
//! claude.rs, housekeep.rs, and the session history in main.rs):
//!
//! - `agent_answer_permission { agentId, decision, requestId? }` and
//!   `agent_answer_text { agentId, text }`: the fleet card's answers, written
//!   into the agent's FIFO through the claim guard, so a prompt is answered
//!   once whoever clicks second;
//! - `agent_context { cwd }`: the context card's paths and counts;
//! - `claude_trust_status { path }` / `claude_trust_grant { path }`: the
//!   CLI's workspace trust in `~/.claude.json`;
//! - `claude_agents_registry {}`: `claude agents --json`, each row stamped
//!   `live` from its pid;
//! - `sessions_list`, `sessions_clear`, `session_delete { id }`,
//!   `session_transcript { id }`: the CLI's transcripts under
//!   `~/.claude/projects`;
//! - `housekeep_session_tree { agentId, label, live }` and
//!   `housekeep_footprint { cwd }`: the dashboard's session tree and a run's
//!   leftover worktree.
//!
//! `claude` is a stub on the daemon's `PATH`. Agents are fakes: a dir with a
//! transcript, a FIFO, and the pid of a `sleep` the test kills.

mod support;

use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::time::Duration;

use serde_json::{json, Value};

use support::*;

struct Fx {
    home: Home,
    client: Client,
    sleepers: Vec<Child>,
}

impl Fx {
    fn new() -> Self {
        let mut home = Home::new();
        let bin = home.path().join("bin");
        script(
            &bin.join("claude"),
            "#!/bin/sh\n\
             [ \"$1 $2\" = \"agents --json\" ] || { echo \"unexpected args: $*\" >&2; exit 2; }\n\
             if [ -f \"$HOME/registry.fail\" ]; then echo 'registry broke' >&2; exit 3; fi\n\
             cat \"$HOME/registry.json\"\n",
        );
        home.set_env("PATH", format!("{}:/usr/bin:/bin", bin.display()));
        let client = Client::connect(&home, "ws");
        Self { home, client, sleepers: Vec::new() }
    }

    fn home(&self) -> &Path {
        self.home.path()
    }

    fn home_str(&self) -> String {
        self.home().to_string_lossy().into_owned()
    }

    fn write(&self, rel: &str, body: &str) -> PathBuf {
        let p = self.home().join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        p
    }

    /// A fake agent dir: its transcript, a FIFO, and a pid that is alive
    /// (a `sleep` this fixture kills) or not.
    fn agent(&mut self, id: &str, transcript: &str, alive: bool) -> PathBuf {
        let dir = self.home().join(".term-hut/agents").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("out.ndjson"), transcript).unwrap();
        std::fs::write(dir.join("meta.jsonl"), "{}\n").unwrap();
        let fifo = std::ffi::CString::new(dir.join("in").to_string_lossy().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0, "mkfifo");
        let pid = if alive {
            let child = std::process::Command::new("sleep").arg("60").spawn().unwrap();
            let pid = child.id();
            self.sleepers.push(child);
            pid
        } else {
            dead_pid()
        };
        std::fs::write(dir.join("pid"), format!("{pid}\n")).unwrap();
        dir
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        for c in &mut self.sleepers {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// The FIFO's read end, opened before an answer is written so the bytes
/// stay in the pipe for the test to read.
struct FifoReader(std::fs::File);

impl FifoReader {
    fn open(agent_dir: &Path) -> Self {
        let f = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(agent_dir.join("in"))
            .unwrap();
        Self(f)
    }

    /// Every whole line written so far.
    fn lines(&mut self) -> Vec<Value> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match self.0.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) => panic!("reading the FIFO: {e}"),
            }
        }
        String::from_utf8(buf)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("FIFO line {l:?}: {e}")))
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const PERMISSION_TAIL: &str = concat!(
    r#"{"type":"assistant","message":{"id":"m1","content":[]}}"#,
    "\n",
    r#"{"type":"control_request","request_id":"r-7","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu1","input":{"command":"ls"},"permission_suggestions":[{"type":"addRules"}]}}"#,
    "\n",
);

/// Allow writes the CLI's `control_response` for the pending request into
/// the FIFO and reports what it answered; a second answer to the same
/// prompt loses the claim and writes nothing.
#[test]
fn a_permission_answer_is_written_once() {
    let mut fx = Fx::new();
    let dir = fx.agent("ag_perm1", PERMISSION_TAIL, true);
    let mut fifo = FifoReader::open(&dir);

    let r = fx.client.ok("agent_answer_permission", json!({ "agentId": "ag_perm1", "decision": "allow" }));
    assert_eq!(r, json!({ "sent": true, "requestId": "r-7", "tool": "Bash", "decision": "allow" }));
    assert_eq!(
        fifo.lines(),
        vec![json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "r-7",
                "response": { "behavior": "allow", "updatedInput": { "command": "ls" }, "toolUseID": "tu1" },
            },
        })]
    );

    let again = fx.client.ok("agent_answer_permission", json!({ "agentId": "ag_perm1", "decision": "deny" }));
    assert_eq!(again["sent"], false, "{again}");
    assert_eq!(again["alreadyAnswered"]["state"], "answered", "{again}");
    assert!(again["message"].as_str().unwrap().starts_with("already answered from "), "{again}");
    assert!(fifo.lines().is_empty(), "the losing answer reached the FIFO");
}

/// "always" carries the request's permission suggestions.
#[test]
fn an_always_answer_carries_the_suggestions() {
    let mut fx = Fx::new();
    let dir = fx.agent("ag_perm2", PERMISSION_TAIL, true);
    let mut fifo = FifoReader::open(&dir);
    fx.client.ok("agent_answer_permission", json!({ "agentId": "ag_perm2", "decision": "always", "requestId": "r-7" }));
    let lines = fifo.lines();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0]["response"]["response"]["updatedPermissions"], json!([{ "type": "addRules" }]));
}

/// Failure paths: a bad decision, a stale request id, no pending request,
/// a missing agent, a dead one, and a bad id are errors, and none of them
/// writes to the FIFO or takes the claim.
#[test]
fn permission_answer_refusals() {
    let mut fx = Fx::new();
    let dir = fx.agent("ag_perm3", PERMISSION_TAIL, true);
    let quiet = fx.agent("ag_quiet", "{\"type\":\"result\",\"uuid\":\"u1\"}\n", true);
    let dead = fx.agent("ag_dead1", PERMISSION_TAIL, false);
    let mut fifo = FifoReader::open(&dir);

    let cases = [
        (json!({ "agentId": "ag_perm3", "decision": "maybe" }), "bad decision: maybe (allow | always | deny)"),
        (
            json!({ "agentId": "ag_perm3", "decision": "allow", "requestId": "r-6" }),
            "the pending request changed — refresh and try again",
        ),
        (
            json!({ "agentId": "ag_quiet", "decision": "allow" }),
            "no pending permission request — it may already be answered",
        ),
        (json!({ "agentId": "ag_none", "decision": "allow" }), "agent not found"),
        (json!({ "agentId": "ag_dead1", "decision": "allow" }), "agent is not running — answer not sent"),
        (json!({ "agentId": "../etc", "decision": "allow" }), "bad agent id: ../etc"),
    ];
    for (args, want) in cases {
        let e = fx.client.err("agent_answer_permission", args.clone());
        assert_eq!(e.message, want, "{args}");
    }
    assert!(fifo.lines().is_empty());
    for d in [&dir, &quiet, &dead] {
        let claims: Vec<_> = std::fs::read_dir(d)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("answered."))
            .collect();
        assert!(claims.is_empty(), "a refused answer took a claim in {}", d.display());
    }
}

/// A quick reply is the user turn the composer writes, trimmed; the claim is
/// keyed on the question it answers, so a second reply to it is refused.
#[test]
fn a_text_reply_is_written_once_per_question() {
    let mut fx = Fx::new();
    let dir = fx.agent("ag_text1", "{\"type\":\"result\",\"uuid\":\"u9\"}\n", true);
    let mut fifo = FifoReader::open(&dir);

    assert_eq!(fx.client.ok("agent_answer_text", json!({ "agentId": "ag_text1", "text": "  hello  " })), json!({ "sent": true }));
    assert_eq!(
        fifo.lines(),
        vec![json!({
            "type": "user",
            "message": { "role": "user", "content": "hello" },
            "parent_tool_use_id": null,
            "origin": { "kind": "human" },
        })]
    );
    assert!(dir.join("answered.txt-u9").exists(), "the claim is keyed on the question's uuid");
    let again = fx.client.ok("agent_answer_text", json!({ "agentId": "ag_text1", "text": "hello again" }));
    assert_eq!(again["sent"], false, "{again}");
    assert!(fifo.lines().is_empty());

    let e = fx.client.err("agent_answer_text", json!({ "agentId": "ag_text1", "text": "   " }));
    assert_eq!(e.message, "empty reply — nothing sent");
}

// ---------------------------------------------------------------------------
// The context card
// ---------------------------------------------------------------------------

/// Memory, the CLAUDE.md chain, skills, hooks and MCP servers, as paths and
/// counts on the daemon's host.
#[test]
fn agent_context_enumerates_what_the_cli_reads() {
    let mut fx = Fx::new();
    let home = fx.home_str();
    let cwd = format!("{home}/proj");
    let key: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    fx.write(".claude/CLAUDE.md", "a\nb\nc\n");
    fx.write(&format!(".claude/projects/{key}/memory/MEMORY.md"), "- [First](a.md) — hook\n- second\n");
    fx.write("proj/.claude/skills/s1/SKILL.md", "---\nname: skill-one\ndescription: does one thing\n---\nbody\n");
    fx.write("proj/.mcp.json", r#"{"mcpServers":{"m1":{}}}"#);
    fx.write(".claude/settings.json", r#"{"hooks":{"Stop":[{"matcher":"x","hooks":[]}]}}"#);

    let v = fx.client.ok("agent_context", json!({ "cwd": format!("{cwd}/") }));
    let memory_dir = format!("{home}/.claude/projects/{key}/memory");
    assert_eq!(
        v,
        json!({
            "cwd": cwd,
            "memory": { "dir": memory_dir, "file": format!("{memory_dir}/MEMORY.md"), "entries": 2, "first": "First" },
            "claudeMd": {
                "files": [{ "path": format!("{home}/.claude/CLAUDE.md"), "scope": "user", "lines": 3 }],
                "repoPath": format!("{cwd}/CLAUDE.md"),
            },
            "skills": [{
                "name": "skill-one", "description": "does one thing", "source": "project",
                "path": format!("{cwd}/.claude/skills/s1/SKILL.md"),
            }],
            "hooks": [{ "event": "Stop", "matcher": "x", "file": format!("{home}/.claude/settings.json") }],
            "mcpServers": [{ "name": "m1", "file": format!("{cwd}/.mcp.json"), "source": "project" }],
        })
    );
}

// ---------------------------------------------------------------------------
// Workspace trust and the CLI's registry
// ---------------------------------------------------------------------------

/// Status reads `~/.claude.json`; a grant sets the project's
/// `hasTrustDialogAccepted` and keeps every other key.
#[test]
fn trust_status_and_grant() {
    let mut fx = Fx::new();
    let status = |fx: &mut Fx| fx.client.ok("claude_trust_status", json!({ "path": "/w/proj/" }));
    assert_eq!(status(&mut fx), json!({ "trusted": false, "exists": false }));

    fx.write(".claude.json", r#"{"theme":"dark","projects":{"/other":{"x":1}}}"#);
    assert_eq!(status(&mut fx), json!({ "trusted": false, "exists": true }));
    assert_eq!(fx.client.ok("claude_trust_grant", json!({ "path": "/w/proj/" })), Value::Null);
    assert_eq!(status(&mut fx), json!({ "trusted": true, "exists": true }));
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(fx.home().join(".claude.json")).unwrap()).unwrap();
    assert_eq!(
        saved,
        json!({ "theme": "dark", "projects": { "/other": { "x": 1 }, "/w/proj": { "hasTrustDialogAccepted": true } } })
    );
}

/// Failure path: a grant never rewrites a file it can't parse.
#[test]
fn trust_grant_refuses_an_unparseable_file() {
    let mut fx = Fx::new();
    fx.write(".claude.json", "{ not json");
    let e = fx.client.err("claude_trust_grant", json!({ "path": "/w" }));
    assert!(e.message.starts_with("refusing to modify ~/.claude.json: existing content is not valid JSON"), "{e:?}");
    assert_eq!(std::fs::read_to_string(fx.home().join(".claude.json")).unwrap(), "{ not json");
}

/// The registry is the CLI's output, each row stamped `live` from its pid;
/// a row without a pid stays live.
#[test]
fn the_registry_is_stamped_with_liveness() {
    let mut fx = Fx::new();
    let (live, dead) = (std::process::id(), dead_pid());
    fx.write(
        "registry.json",
        &json!([
            { "pid": live, "cwd": "/a", "sessionId": "s1" },
            { "pid": dead, "cwd": "/b", "sessionId": "s2" },
            { "cwd": "/c", "sessionId": "s3" },
        ])
        .to_string(),
    );
    assert_eq!(
        fx.client.ok("claude_agents_registry", json!({})),
        json!([
            { "pid": live, "cwd": "/a", "sessionId": "s1", "live": true },
            { "pid": dead, "cwd": "/b", "sessionId": "s2", "live": false },
            { "cwd": "/c", "sessionId": "s3", "live": true },
        ])
    );
}

/// Failure paths: the CLI's own error, and output that isn't JSON.
#[test]
fn registry_failures_are_errors() {
    let mut fx = Fx::new();
    fx.write("registry.fail", "");
    assert_eq!(fx.client.err("claude_agents_registry", json!({})).message, "registry broke");
    std::fs::remove_file(fx.home().join("registry.fail")).unwrap();
    fx.write("registry.json", "not json");
    let e = fx.client.err("claude_agents_registry", json!({}));
    assert!(e.message.starts_with("claude agents --json produced unparseable output: "), "{e:?}");
}

// ---------------------------------------------------------------------------
// Session history
// ---------------------------------------------------------------------------

fn seed_sessions(fx: &Fx) {
    fx.write(
        ".claude/projects/-w/sess-a.jsonl",
        concat!(
            r#"{"type":"user","cwd":"/w","uuid":"u1","message":{"role":"user","content":"first prompt"}}"#,
            "\n",
            r#"{"type":"assistant","uuid":"u2","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}"#,
            "\n",
            r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":"side"}}"#,
            "\n",
            r#"{"type":"custom-title","customTitle":"named by me"}"#,
            "\n",
        ),
    );
    fx.write(
        ".claude/projects/-v/sess-b.jsonl",
        concat!(r#"{"type":"user","cwd":"/v","message":{"role":"user","content":"second prompt"}}"#, "\n"),
    );
    // sess-b is the older.
    let old = std::time::SystemTime::now() - Duration::from_secs(3600);
    let f = std::fs::File::options().write(true).open(fx.home().join(".claude/projects/-v/sess-b.jsonl")).unwrap();
    f.set_modified(old).unwrap();
}

/// The listing: id, title (a custom title beats the prompt), cwd and mtime,
/// newest first; no projects dir is an empty list.
#[test]
fn sessions_list_reads_the_clis_transcripts() {
    let mut fx = Fx::new();
    assert_eq!(fx.client.ok("sessions_list", json!({})), json!([]));
    seed_sessions(&fx);
    let v = fx.client.ok("sessions_list", json!({}));
    let rows = v.as_array().unwrap();
    assert_eq!(rows.len(), 2, "{v}");
    assert_eq!((&rows[0]["id"], &rows[0]["title"], &rows[0]["cwd"]), (&json!("sess-a"), &json!("named by me"), &json!("/w")));
    assert_eq!((&rows[1]["id"], &rows[1]["title"], &rows[1]["cwd"]), (&json!("sess-b"), &json!("second prompt"), &json!("/v")));
    assert!(rows[0]["mtime"].as_u64().unwrap() > rows[1]["mtime"].as_u64().unwrap());
}

/// A transcript is its main-thread turns with their uuids.
#[test]
fn session_transcript_is_the_main_thread() {
    let mut fx = Fx::new();
    seed_sessions(&fx);
    assert_eq!(
        fx.client.ok("session_transcript", json!({ "id": "sess-a" })),
        json!([
            { "role": "user", "content": "first prompt", "uuid": "u1" },
            { "role": "assistant", "content": [{ "type": "text", "text": "ok" }], "uuid": "u2" },
        ])
    );
    assert_eq!(fx.client.err("session_transcript", json!({ "id": "sess-z" })).message, "session transcript not found");
    assert_eq!(fx.client.err("session_transcript", json!({ "id": "../x" })).message, "bad session id");
}

/// Delete removes one transcript (false when there is none); clear removes
/// them all and counts them.
#[test]
fn session_delete_and_clear() {
    let mut fx = Fx::new();
    seed_sessions(&fx);
    assert_eq!(fx.client.ok("session_delete", json!({ "id": "sess-a" })), json!(true));
    assert_eq!(fx.client.ok("session_delete", json!({ "id": "sess-a" })), json!(false));
    assert!(!fx.home().join(".claude/projects/-w/sess-a.jsonl").exists());
    assert_eq!(fx.client.err("session_delete", json!({ "id": "a/b" })).message, "bad session id");
    assert_eq!(fx.client.ok("sessions_clear", json!({})), json!(1));
    assert_eq!(fx.client.ok("sessions_list", json!({})), json!([]));
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

/// The session tree folds the agent's transcript: the main session, its
/// Task subagents, their liveness and output tokens.
#[test]
fn housekeep_session_tree_folds_the_transcript() {
    let mut fx = Fx::new();
    fx.agent(
        "ag_tree1",
        concat!(
            r#"{"type":"user","message":{"content":"go"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"usage":{"output_tokens":10},"content":[{"type":"tool_use","name":"Task","id":"t1","input":{"description":"explore","isolation":"worktree"}}]}}"#,
            "\n",
            r#"{"type":"assistant","parent_tool_use_id":"t1","message":{"usage":{"output_tokens":5},"content":[]}}"#,
            "\n",
        ),
        false,
    );
    assert_eq!(
        fx.client.ok("housekeep_session_tree", json!({ "agentId": "ag_tree1", "label": "L", "live": true })),
        json!({
            "label": "L", "total": 2, "live": 2, "subagentsLive": 1, "mainLive": true,
            "mainTurns": 1, "mainTokens": 10,
            "subagents": [{ "name": "explore", "live": true, "tokens": 5, "isolated": true }],
        })
    );
    let e = fx.client.err("housekeep_session_tree", json!({ "agentId": "ag_nothere", "live": false }));
    assert!(e.message.starts_with("cannot read transcript"), "{e:?}");
    let e = fx.client.err("housekeep_session_tree", json!({ "agentId": "x", "live": false }));
    assert_eq!(e.message, "bad agent id: x");
}

/// The footprint of a cwd: nothing outside a Claude worktree, and inside
/// one its dirty state and line counts, read from the tree on disk.
#[test]
fn housekeep_footprint_reads_the_leftover_worktree() {
    let mut fx = Fx::new();
    let empty = json!({ "worktree": null, "exists": false, "dirty": false, "added": 0, "deleted": 0 });
    assert_eq!(fx.client.ok("housekeep_footprint", json!({ "cwd": "/tmp/nowhere" })), empty);

    let repo = std::fs::canonicalize(fx.home.scratch("fp")).unwrap().join("repo");
    seed_repo(&repo);
    sh(&repo, "git worktree add -q .claude/worktrees/wt1 -b wt1 && printf 'a\\nb\\nc\\n' > .claude/worktrees/wt1/new.txt");
    let (repo_s, wt) = (repo.to_string_lossy().into_owned(), repo.join(".claude/worktrees/wt1"));
    let mark = json!({ "repo": repo_s, "name": "wt1", "path": wt.to_string_lossy() });
    assert_eq!(
        fx.client.ok("housekeep_footprint", json!({ "cwd": format!("{}/sub", wt.display()) })),
        json!({ "worktree": mark, "exists": true, "dirty": true, "added": 3, "deleted": 0 })
    );
    let gone = format!("{repo_s}/.claude/worktrees/gone");
    assert_eq!(
        fx.client.ok("housekeep_footprint", json!({ "cwd": gone })),
        json!({
            "worktree": { "repo": repo_s, "name": "gone", "path": gone },
            "exists": false, "dirty": false, "added": 0, "deleted": 0,
        })
    );
}
