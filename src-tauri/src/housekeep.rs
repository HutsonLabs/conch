// Housekeeping: the footprint an agent run leaves behind (E11).
//
// #57 — session-tree derivation. An agent dir's out.ndjson (the same NDJSON
// stream agents.rs replays) already tells the whole story of a run: the main
// session's turns, every Task the CLI spawned, which of them got a
// tool_result back, and each assistant message's token usage tagged with the
// parent_tool_use_id of the session that produced it. This module reads that
// file and folds it into a session tree — main session + subagents, live or
// done, per-session token counts — WITHOUT attaching to the agent. Viewer
// principle: the derivation is a pure read over the transcript; nothing here
// opens the FIFO or signals the process.

use std::collections::HashMap;

use serde::Serialize;
use tauri::State;

use crate::ssh::{SshConn, SshManager};

/// Cap on how much transcript tail the derivation reads, mirroring agents.rs's
/// REPLAY_CAP: the tree only needs the run's recent shape, and an unbounded
/// read of a days-old transcript would park a runtime worker on disk I/O.
const READ_CAP: u64 = 8 * 1024 * 1024;

// --- The tree --------------------------------------------------------------

/// One subagent: a Task the main session (or one of its subagents — nested
/// work rolls up, see derive_session_tree) spawned.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionNode {
    /// The Task's description (the CLI's short human name for the run),
    /// falling back to its subagent_type, then "task".
    pub name: String,
    /// Still running: no tool_result yet AND the agent process itself lives.
    pub live: bool,
    /// Output tokens this session produced (see token note on SessionTree).
    pub tokens: u64,
    /// Spawned with an isolation request (own worktree) — the ones that can
    /// land in housekeeping when they leave anything behind.
    pub isolated: bool,
}

/// The run's session tree. Token counts are OUTPUT tokens per session:
/// input/cache counts grow with context refills and would drown a subagent's
/// actual work in bookkeeping, while output tokens are the work produced —
/// the number worth comparing across sessions.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionTree {
    /// The agent's display label, passed through for the popover head.
    pub label: String,
    /// Sessions this run, main included.
    pub total: usize,
    /// Live sessions, main included (0 when the agent process is gone).
    pub live: usize,
    /// Live subagents only — the card tooltip's number.
    pub subagents_live: usize,
    pub main_live: bool,
    /// User prompts the main session has taken (replayed user messages that
    /// carry text, not tool_results).
    pub main_turns: u64,
    pub main_tokens: u64,
    pub subagents: Vec<SessionNode>,
}

// One subagent mid-derivation.
struct Sub {
    id: String,
    name: String,
    isolated: bool,
    done: bool,
    tokens: u64,
}

// Where a message's parent_tool_use_id leads: the main session or one of the
// top-level subagents (by index into `subs`).
#[derive(Clone, Copy)]
enum Owner {
    Main,
    Sub(usize),
}

/// Fold a transcript into the run's session tree. `agent_live` comes from the
/// caller (the dashboard already knows it via agents_list — liveness is a
/// process question, not a transcript one).
///
/// Attribution: a depth-2+ message's parent_tool_use_id points at a Task that
/// only ever appeared inside a subagent's own assistant message (same protocol
/// wrinkle stream.js's noteTask handles), so every Task id joins the owner map
/// when it is seen — top-level Tasks as their own subagent, nested Tasks
/// rolled up into the top-level subagent running them. Messages with a parent
/// the map has never seen attribute nowhere rather than guessing.
pub(crate) fn derive_session_tree(label: &str, transcript: &str, agent_live: bool) -> SessionTree {
    let mut subs: Vec<Sub> = vec![];
    let mut owner: HashMap<String, Owner> = HashMap::new();
    let mut main_turns: u64 = 0;
    let mut main_tokens: u64 = 0;

    for line in transcript.lines() {
        let Ok(m) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };
        match m["type"].as_str() {
            Some("assistant") => {
                let at = match m["parent_tool_use_id"].as_str() {
                    None => Owner::Main,
                    Some(pid) => match owner.get(pid) {
                        Some(o) => *o,
                        None => continue, // unknown parent: attribute nowhere
                    },
                };
                let out_tok = m["message"]["usage"]["output_tokens"].as_u64().unwrap_or(0);
                match at {
                    Owner::Main => main_tokens += out_tok,
                    Owner::Sub(i) => subs[i].tokens += out_tok,
                }
                for block in m["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"].as_str() != Some("tool_use")
                        || block["name"].as_str() != Some("Task")
                    {
                        continue;
                    }
                    let Some(id) = block["id"].as_str() else { continue };
                    match at {
                        // A main-session Task is a subagent of its own.
                        Owner::Main => {
                            let input = &block["input"];
                            let name = input["description"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or_else(|| input["subagent_type"].as_str())
                                .unwrap_or("task")
                                .to_string();
                            let isolated = input["isolation"]
                                .as_str()
                                .is_some_and(|s| !s.is_empty());
                            owner.insert(id.to_string(), Owner::Sub(subs.len()));
                            subs.push(Sub {
                                id: id.to_string(),
                                name,
                                isolated,
                                done: false,
                                tokens: 0,
                            });
                        }
                        // A subagent's own Task rolls up into it: the tree
                        // shows the run's fan-out, not the full recursion.
                        Owner::Sub(i) => {
                            owner.insert(id.to_string(), Owner::Sub(i));
                        }
                    }
                }
            }
            Some("user") if m["parent_tool_use_id"].as_str().is_none() => {
                let content = &m["message"]["content"];
                if content.is_string() {
                    main_turns += 1;
                    continue;
                }
                let mut had_result = false;
                let mut had_text = false;
                for block in content.as_array().into_iter().flatten() {
                    match block["type"].as_str() {
                        Some("tool_result") => {
                            had_result = true;
                            if let Some(tid) = block["tool_use_id"].as_str() {
                                if let Some(s) = subs.iter_mut().find(|s| s.id == tid) {
                                    s.done = true;
                                }
                            }
                        }
                        Some("text") => had_text = true,
                        _ => {}
                    }
                }
                // A prompt, not a tool round-trip: replay-user-messages echoes
                // the user's turns back with text content and no tool_result.
                if had_text && !had_result {
                    main_turns += 1;
                }
            }
            _ => {}
        }
    }

    let nodes: Vec<SessionNode> = subs
        .into_iter()
        .map(|s| SessionNode {
            name: s.name,
            live: agent_live && !s.done,
            tokens: s.tokens,
            isolated: s.isolated,
        })
        .collect();
    let subagents_live = nodes.iter().filter(|n| n.live).count();
    SessionTree {
        label: label.to_string(),
        total: 1 + nodes.len(),
        live: subagents_live + usize::from(agent_live),
        subagents_live,
        main_live: agent_live,
        main_turns,
        main_tokens,
        subagents: nodes,
    }
}

// --- Reading the transcript ------------------------------------------------

// Same id shape agents.rs enforces before an id reaches a shell in a path.
// (Duplicated: agents.rs's check_id is private and that file is frozen.)
fn check_id(id: &str) -> Result<(), String> {
    let ok = id.starts_with("ag_")
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad agent id: {id}"))
    }
}

/// Keep only the tail of a capped read: a byte-capped read lands mid-line, and
/// a half JSON record must be dropped, not parsed as garbage.
fn drop_partial_first_line(s: &str, truncated: bool) -> &str {
    if !truncated {
        return s;
    }
    match s.find('\n') {
        Some(i) => &s[i + 1..],
        None => "",
    }
}

// Read up to READ_CAP trailing bytes of the agent's out.ndjson.
fn read_transcript(agent_id: &str) -> Result<String, String> {
    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let path = format!("{home}/.term-hut/agents/{agent_id}/out.ndjson");
    let bytes = std::fs::read(&path).map_err(|e| format!("cannot read transcript: {e}"))?;
    let truncated = bytes.len() as u64 > READ_CAP;
    let start = bytes.len().saturating_sub(READ_CAP as usize);
    let s = String::from_utf8_lossy(&bytes[start..]).into_owned();
    Ok(drop_partial_first_line(&s, truncated).to_string())
}

/// The session tree for one agent's current run, derived read-only from its
/// transcript. `live` comes from the caller (agents_list already probed it);
/// `label` is the display label the popover head shows. An SSH workspace's
/// agents are its hut-server's (`hut_core::housekeep`).
#[tauri::command(async)]
pub fn housekeep_session_tree(
    agent_id: String,
    label: Option<String>,
    live: bool,
    conn: Option<SshConn>,
) -> Result<SessionTree, String> {
    crate::remote::local_only(conn.as_ref())?;
    check_id(&agent_id)?;
    let transcript = read_transcript(&agent_id)?;
    Ok(derive_session_tree(label.as_deref().unwrap_or(""), &transcript, live))
}

// --- #58: worktree marker + a dirty readout that outlives the run ----------
//
// An agent whose cwd sits under some repo's `.claude/worktrees/` wears a
// worktree glyph on its card, and a finished run's uncommitted changes must
// keep showing: the process is gone, but the leftover worktree still holds
// the diff — so the chip is DERIVED at read time from the tree on disk, never
// from run-time state that dies with the agent.

use crate::worktrees;

/// The worktree an agent cwd lives in: `<repo>/.claude/worktrees/<name>`.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMark {
    /// The owning repo root (everything before `/.claude/worktrees/`).
    pub repo: String,
    pub name: String,
    /// The worktree root itself — the cwd may be deeper inside it.
    pub path: String,
}

/// Pure: which Claude worktree (if any) a cwd sits in. Follows the same
/// path convention worktrees.rs scans (`<repo>/.claude/worktrees/<name>`).
pub(crate) fn worktree_of_cwd(cwd: &str) -> Option<WorktreeMark> {
    const SEG: &str = "/.claude/worktrees/";
    let cwd = cwd.trim_end_matches('/');
    let at = cwd.find(SEG)?;
    let repo = &cwd[..at];
    let rest = &cwd[at + SEG.len()..];
    let name = rest.split('/').next().filter(|s| !s.is_empty())?;
    if repo.is_empty() {
        return None;
    }
    Some(WorktreeMark {
        repo: repo.to_string(),
        name: name.to_string(),
        path: format!("{repo}{SEG}{name}"),
    })
}

/// Dirty flag + line counts for a worktree, read from the tree on disk right
/// now (which is what lets the chip outlive the run), on the host `conn`
/// names (see "git on a sweep target's host" below). Errors propagate — a
/// broken repo must not render as clean.
pub(crate) fn worktree_dirty_stat(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    wt_path: &str,
) -> Result<(bool, u64, u64), String> {
    let status = git_out(mgr, conn, wt_path, &["status", "--porcelain", "-z"])?;
    if status.is_empty() {
        return Ok((false, 0, 0));
    }
    let (added, deleted) = match conn {
        None => {
            let stats = worktrees::diff_stats(wt_path, &worktrees::untracked_list(wt_path));
            (stats["added"].as_u64().unwrap_or(0), stats["deleted"].as_u64().unwrap_or(0))
        }
        Some(c) => remote_line_counts(mgr, c, wt_path),
    };
    Ok((true, added, deleted))
}

/// `worktrees::diff_stats`'s totals for a worktree on an SSH host: tracked
/// churn from one `diff --numstat HEAD`, and the untracked files (as many as
/// the local count takes) line-counted in one shell line. Lenient, like the
/// local count: what can't be read counts as nothing.
fn remote_line_counts(mgr: &SshManager, conn: &SshConn, wt_path: &str) -> (u64, u64) {
    let host = Some(conn.clone());
    let mut rows: Vec<(String, u64, u64)> = vec![];
    if let Ok((out, _, true)) = git_raw(mgr, &host, wt_path, &["diff", "--numstat", "HEAD"]) {
        worktrees::parse_numstat(&out, &mut rows);
    }
    let untracked: Vec<String> = git_raw(mgr, &host, wt_path, &["ls-files", "--others", "--exclude-standard", "-z"])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .map(|(o, _, _)| o.split('\0').filter(|s| !s.is_empty()).map(String::from).collect())
        .unwrap_or_default();
    let batch = &untracked[..untracked.len().min(worktrees::MAX_UNTRACKED)];
    if !batch.is_empty() {
        let cmd = worktrees::remote_wc_cmd(wt_path, batch);
        let counts = mgr
            .exec_deadline(conn, &cmd, std::time::Duration::from_secs(15))
            .ok()
            .flatten()
            .map(|(out, _, _)| worktrees::parse_wc_lines(&out, batch.len()))
            .unwrap_or_default();
        rows.extend(batch.iter().cloned().zip(counts).map(|(f, a)| (f, a, 0)));
    }
    (rows.iter().map(|r| r.1).sum(), rows.iter().map(|r| r.2).sum())
}

// --- git on a sweep target's host -------------------------------------------
//
// The broom drawer (#59–#61) sweeps every repo the user has anchored, on this
// machine and on SSH hosts alike, in one pass. It is not a workspace command:
// no `conn` routes it to a hut-server session, and hut-server has no sweep of
// its own, so an SSH target's git runs over an exec channel on the pooled
// connection, the argv shell-quoted, while this machine's runs through
// `worktrees::git_raw`. Every invocation is bounded by `hut_core::git::timeout`
// with prompts and optional locks off, as locally.

fn git_raw(mgr: &SshManager, conn: &Option<SshConn>, path: &str, args: &[&str]) -> Result<(String, String, bool), String> {
    let Some(c) = conn else { return worktrees::git_raw(path, args) };
    let mut cmd = format!("GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -C {}", shq(path));
    for a in args {
        cmd.push(' ');
        cmd.push_str(&shq(a));
    }
    // exec_deadline evicts the pooled connection on expiry.
    let timeout = hut_core::git::timeout(args);
    match mgr.exec_deadline(c, &cmd, timeout)? {
        Some((out, err, code)) => Ok((out, err, code == 0)),
        None => Err(format!("git {} timed out after {}s", args.first().unwrap_or(&""), timeout.as_secs())),
    }
}

/// [`git_raw`] with a failure as its trimmed stderr.
fn git_out(mgr: &SshManager, conn: &Option<SshConn>, path: &str, args: &[&str]) -> Result<String, String> {
    let (out, err, ok) = git_raw(mgr, conn, path, args)?;
    if ok {
        Ok(out)
    } else {
        Err(err.trim().to_string())
    }
}

// Single-quote for a POSIX shell (same shape agents.rs/worktrees.rs use).
fn shq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The card's footprint for one agent cwd:
/// { worktree: {repo,name,path}|null, exists, dirty, added, deleted }.
/// Callable during the run and after it — the answer comes from the leftover
/// worktree, so a finished-but-uncommitted run keeps its chip until the tree
/// is committed or cleaned.
#[tauri::command(async)]
pub fn housekeep_footprint(
    ssh_mgr: State<'_, SshManager>,
    cwd: String,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let Some(mark) = worktree_of_cwd(&cwd) else {
        return Ok(serde_json::json!({
            "worktree": null, "exists": false, "dirty": false, "added": 0, "deleted": 0,
        }));
    };
    if !std::path::Path::new(&mark.path).is_dir() {
        return Ok(serde_json::json!({
            "worktree": mark, "exists": false, "dirty": false, "added": 0, "deleted": 0,
        }));
    }
    let (dirty, added, deleted) = worktree_dirty_stat(ssh_mgr.inner(), &None, &mark.path)?;
    Ok(serde_json::json!({
        "worktree": mark, "exists": true, "dirty": dirty, "added": added, "deleted": deleted,
    }))
}

// ---------------------------------------------------------------------------

#[cfg(test)]
mod session_tree_tests {
    use super::*;

    fn asst(parent: Option<&str>, out_tokens: u64, content: serde_json::Value) -> String {
        serde_json::json!({
            "type": "assistant",
            "parent_tool_use_id": parent,
            "message": { "usage": { "output_tokens": out_tokens,
                                     "input_tokens": 9999 },
                         "content": content },
        })
        .to_string()
    }

    fn task_block(id: &str, desc: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut input = serde_json::json!({ "description": desc, "prompt": "..." });
        if let Some(obj) = extra.as_object() {
            for (k, v) in obj {
                input[k] = v.clone();
            }
        }
        serde_json::json!({ "type": "tool_use", "id": id, "name": "Task", "input": input })
    }

    fn user_prompt(text: &str) -> String {
        serde_json::json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [ { "type": "text", "text": text } ] },
        })
        .to_string()
    }

    fn tool_result(id: &str) -> String {
        serde_json::json!({
            "type": "user",
            "parent_tool_use_id": null,
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": id, "content": "done" } ] },
        })
        .to_string()
    }

    #[test]
    fn main_only_run_counts_turns_and_output_tokens() {
        let t = [
            user_prompt("write the notes"),
            asst(None, 1200, serde_json::json!([{ "type": "text", "text": "ok" }])),
            user_prompt("now polish them"),
            asst(None, 800, serde_json::json!([{ "type": "text", "text": "done" }])),
        ]
        .join("\n");
        let tree = derive_session_tree("release notes", &t, true);
        assert_eq!(tree.label, "release notes");
        assert_eq!(tree.total, 1);
        assert_eq!(tree.live, 1);
        assert_eq!(tree.subagents_live, 0);
        assert!(tree.main_live);
        assert_eq!(tree.main_turns, 2);
        assert_eq!(tree.main_tokens, 2000, "output tokens only — input must not count");
        assert!(tree.subagents.is_empty());
    }

    #[test]
    fn tasks_become_subagents_with_done_state_and_attributed_tokens() {
        let t = [
            user_prompt("go"),
            asst(
                None,
                100,
                serde_json::json!([
                    task_block("t1", "changelog diff review", serde_json::json!({})),
                    task_block("t2", "style pass", serde_json::json!({})),
                ]),
            ),
            asst(Some("t1"), 2100, serde_json::json!([{ "type": "text", "text": "…" }])),
            asst(Some("t2"), 1400, serde_json::json!([{ "type": "text", "text": "…" }])),
            tool_result("t1"),
        ]
        .join("\n");
        let tree = derive_session_tree("r", &t, true);
        assert_eq!(tree.total, 3);
        assert_eq!(tree.subagents.len(), 2);
        let s1 = &tree.subagents[0];
        let s2 = &tree.subagents[1];
        assert_eq!(s1.name, "changelog diff review");
        assert!(!s1.live, "a Task with a tool_result is done");
        assert_eq!(s1.tokens, 2100);
        assert_eq!(s2.name, "style pass");
        assert!(s2.live, "no tool_result yet + live agent = live subagent");
        assert_eq!(s2.tokens, 1400);
        assert_eq!(tree.subagents_live, 1);
        assert_eq!(tree.live, 2, "main + one live subagent");
        assert_eq!(tree.main_tokens, 100);
    }

    #[test]
    fn dead_agent_reads_as_nothing_live_even_with_pending_tasks() {
        let t = [
            user_prompt("go"),
            asst(None, 10, serde_json::json!([task_block("t1", "sweep", serde_json::json!({}))])),
        ]
        .join("\n");
        let tree = derive_session_tree("r", &t, false);
        assert!(!tree.main_live);
        assert_eq!(tree.live, 0);
        assert_eq!(tree.subagents_live, 0);
        assert!(!tree.subagents[0].live, "a dead run has no live subagents");
    }

    #[test]
    fn nested_tasks_roll_up_and_unknown_parents_attribute_nowhere() {
        let t = [
            asst(None, 0, serde_json::json!([task_block("top", "worker", serde_json::json!({}))])),
            // The subagent runs its own Task; its id must join the owner map…
            asst(
                Some("top"),
                500,
                serde_json::json!([task_block("nested", "inner", serde_json::json!({}))]),
            ),
            // …so a depth-2 message parented to it rolls up into `worker`.
            asst(Some("nested"), 300, serde_json::json!([{ "type": "text", "text": "…" }])),
            // A parent nobody has seen attributes nowhere (not to main).
            asst(Some("ghost"), 7000, serde_json::json!([{ "type": "text", "text": "…" }])),
        ]
        .join("\n");
        let tree = derive_session_tree("r", &t, true);
        assert_eq!(tree.subagents.len(), 1, "nested Tasks must not become tree rows");
        assert_eq!(tree.subagents[0].tokens, 800, "depth-2 tokens roll up into the worker");
        assert_eq!(tree.main_tokens, 0, "unknown parents must not leak into main");
    }

    #[test]
    fn isolation_and_name_fallbacks() {
        let t = [asst(
            None,
            0,
            serde_json::json!([
                task_block("t1", "sweep", serde_json::json!({ "isolation": "worktree" })),
                { "type": "tool_use", "id": "t2", "name": "Task",
                  "input": { "subagent_type": "Explore" } },
                { "type": "tool_use", "id": "t3", "name": "Task", "input": {} },
            ]),
        )]
        .join("\n");
        let tree = derive_session_tree("r", &t, true);
        assert!(tree.subagents[0].isolated);
        assert!(!tree.subagents[1].isolated);
        assert_eq!(tree.subagents[1].name, "Explore", "subagent_type backs an empty description");
        assert_eq!(tree.subagents[2].name, "task", "last-resort name");
    }

    #[test]
    fn garbage_lines_string_prompts_and_stream_events_are_tolerated() {
        let t = [
            "not json at all".to_string(),
            "".to_string(),
            serde_json::json!({ "type": "stream_event", "event": {} }).to_string(),
            // A prompt whose content is a bare string still counts as a turn.
            serde_json::json!({
                "type": "user", "parent_tool_use_id": null,
                "message": { "content": "plain string prompt" },
            })
            .to_string(),
            asst(None, 50, serde_json::json!([{ "type": "text", "text": "ok" }])),
        ]
        .join("\n");
        let tree = derive_session_tree("r", &t, true);
        assert_eq!(tree.main_turns, 1);
        assert_eq!(tree.main_tokens, 50);
        assert_eq!(tree.total, 1);
    }

    #[test]
    fn capped_reads_drop_the_partial_first_line() {
        assert_eq!(drop_partial_first_line("ial line\nwhole line", true), "whole line");
        assert_eq!(drop_partial_first_line("no newline at all", true), "");
        assert_eq!(drop_partial_first_line("kept\nwhole", false), "kept\nwhole");
    }
}

// --- #59: the broom drawer's inventory --------------------------------------
//
// Every leftover worktree and branch across repos and hosts, each triaged:
// dirty?, merged?, ahead-count, age. The read is agent-dir-free on purpose —
// `git worktree list` on each repo (on its host, see "git on a sweep
// target's host") is the source of truth, so leftovers from runs the app
// never saw still show up. Triage policy (mockup header): clean+merged = safe,
// pre-checked for one-click removal; clean+unmerged = keep or make a PR;
// dirty = never auto-removed, review first.

/// One repo to sweep. `host` is the display label for grouping ("deck.local");
/// None = local. `conn` names the SSH host the repo is on, if any.
#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanTarget {
    pub repo: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub conn: Option<SshConn>,
}

/// One leftover: a Claude worktree (`kind: "wt"`) or a stranded agent branch
/// (`kind: "br"`).
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Leftover {
    pub kind: String,
    pub repo: String,
    pub host: Option<String>,
    /// Worktree name + path (wt rows only).
    pub name: Option<String>,
    pub path: Option<String>,
    pub branch: Option<String>,
    pub dirty: bool,
    pub added: u64,
    pub deleted: u64,
    pub merged: bool,
    pub ahead: u64,
    pub age_days: u64,
    pub safe: bool,
}

/// The triage rule, in one place: "safe" = clean AND fully merged. Dirty is
/// never safe, unmerged is never safe — everything else in E11 (pre-checking,
/// removal, auto-clean) builds on this single predicate.
pub(crate) fn is_safe(dirty: bool, merged: bool) -> bool {
    !dirty && merged
}

/// Whole days between a last-activity timestamp and now, clamped at zero.
pub(crate) fn age_days(now_secs: u64, activity_secs: u64) -> u64 {
    now_secs.saturating_sub(activity_secs) / 86_400
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// Last activity on a branch: the newest reflog entry (the last time the ref
// moved — covers "worktree created 6 days ago off an old commit"), falling
// back to the tip commit's own time where the reflog is absent or pruned.
fn branch_activity(mgr: &SshManager, conn: &Option<SshConn>, repo: &str, branch: &str) -> u64 {
    let parse = |out: String| out.trim().parse::<u64>().ok();
    git_raw(mgr, conn, repo, &["log", "-g", "-1", "--format=%ct", branch])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .and_then(|(o, _, _)| parse(o))
        .or_else(|| {
            git_raw(mgr, conn, repo, &["log", "-1", "--format=%ct", branch, "--"])
                .ok()
                .filter(|(_, _, ok)| *ok)
                .and_then(|(o, _, _)| parse(o))
        })
        .unwrap_or(0)
}

// Is `branch` fully merged into the repo root's HEAD? merge-base
// --is-ancestor answers with its exit status; a git failure reads as NOT
// merged — the conservative side (a branch we can't vouch for is not safe).
fn branch_merged(mgr: &SshManager, conn: &Option<SshConn>, repo: &str, branch: &str) -> bool {
    git_raw(mgr, conn, repo, &["merge-base", "--is-ancestor", branch, "HEAD"])
        .map(|(_, _, ok)| ok)
        .unwrap_or(false)
}

// Commits on `branch` that HEAD doesn't have.
fn branch_ahead(mgr: &SshManager, conn: &Option<SshConn>, repo: &str, branch: &str) -> u64 {
    let range = format!("HEAD..{branch}");
    git_raw(mgr, conn, repo, &["rev-list", "--count", &range])
        .ok()
        .filter(|(_, _, ok)| *ok)
        .and_then(|(o, _, _)| o.trim().parse().ok())
        .unwrap_or(0)
}

/// The branch namespaces an agent leaves behind: the app's own worktree
/// branches (`hut/`, see worktrees.rs create_worktree) and Claude's
/// (`claude/`). User branches are never inventoried, let alone deleted.
const AGENT_BRANCH_NS: [&str; 2] = ["hut/", "claude/"];

/// The live worktrees to leave alone, keyed by the host they are live ON
/// ("" = local, the key the fleet groups by). Keyed rather than flat because
/// absolute paths repeat across machines: one person with the same layout on
/// two hosts has the same ~/code/x/.claude/worktrees/fix-y on both, and one
/// flat list handed to every target would let a live agent on one host hide a
/// real leftover at the identical path on another.
pub type ExcludeMap = std::collections::HashMap<String, Vec<String>>;

/// This target's own exclusions, and only its own.
fn excludes_for<'a>(map: &'a ExcludeMap, host: &Option<String>) -> &'a [String] {
    map.get(host.as_deref().unwrap_or(""))
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// Sweep one repo for leftovers. `exclude_paths` are the worktrees of
/// still-running agents (the caller knows liveness; a live run's worktree is
/// not a leftover). Branches checked out by ANY worktree are not `br` rows —
/// they belong to that worktree's row or to the user.
pub(crate) fn scan_repo(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    repo: &str,
    host: &Option<String>,
    exclude_paths: &[String],
    now: u64,
) -> Result<Vec<Leftover>, String> {
    let listed = git_out(mgr, conn, repo, &["worktree", "list", "--porcelain"])?;
    let entries = worktrees::parse_worktree_list(&listed);
    // git prints RESOLVED paths (on macOS /var/... becomes /private/var/...),
    // so a caller's exclude path also joins the set canonicalized — otherwise
    // a live agent's worktree sneaks back in as a "leftover" through the
    // symlinked spelling. Remote paths stay string-compared: there is no
    // local filesystem to resolve them against.
    let mut exclude: Vec<String> = exclude_paths.to_vec();
    if conn.is_none() {
        for e in exclude_paths {
            if let Ok(c) = std::fs::canonicalize(e) {
                exclude.push(c.to_string_lossy().into_owned());
            }
        }
    }
    let mut rows = vec![];
    let mut checked_out: Vec<String> = vec![];
    for (path, branch) in &entries {
        if let Some(b) = branch {
            checked_out.push(b.clone());
        }
        if !path.contains("/.claude/worktrees/") || exclude.iter().any(|e| e == path) {
            continue;
        }
        let name = path.rsplit('/').next().unwrap_or(path).to_string();
        // An unreadable worktree must not read as clean: a failed stat counts
        // as dirty-with-unknown-counts, which keeps it out of "safe".
        let (dirty, added, deleted) = worktree_dirty_stat(mgr, conn, path).unwrap_or((true, 0, 0));
        let merged = branch.as_deref().is_some_and(|b| branch_merged(mgr, conn, repo, b));
        let ahead = branch.as_deref().map_or(0, |b| branch_ahead(mgr, conn, repo, b));
        let activity = match branch.as_deref() {
            Some(b) => branch_activity(mgr, conn, repo, b),
            None => 0,
        };
        rows.push(Leftover {
            kind: "wt".into(),
            repo: repo.to_string(),
            host: host.clone(),
            name: Some(name),
            path: Some(path.clone()),
            branch: branch.clone(),
            dirty,
            added,
            deleted,
            merged,
            ahead,
            age_days: age_days(now, activity),
            safe: is_safe(dirty, merged),
        });
    }

    // Stranded agent branches: hut/ and claude/ refs no worktree holds.
    let (out, _, ok) = git_raw(
        mgr,
        conn,
        repo,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads/hut", "refs/heads/claude"],
    )?;
    if ok {
        for b in out.lines().map(str::trim).filter(|b| !b.is_empty()) {
            if !AGENT_BRANCH_NS.iter().any(|ns| b.starts_with(ns)) {
                continue;
            }
            if checked_out.iter().any(|c| c == b) {
                continue;
            }
            let merged = branch_merged(mgr, conn, repo, b);
            rows.push(Leftover {
                kind: "br".into(),
                repo: repo.to_string(),
                host: host.clone(),
                name: None,
                path: None,
                branch: Some(b.to_string()),
                dirty: false,
                added: 0,
                deleted: 0,
                merged,
                ahead: branch_ahead(mgr, conn, repo, b),
                age_days: age_days(now, branch_activity(mgr, conn, repo, b)),
                safe: is_safe(false, merged),
            });
        }
    }
    Ok(rows)
}

/// Sweep every target repo (local and remote alike) and return
/// { rows: [Leftover…], errors: [{repo, host, error}…] }. A repo that fails
/// contributes an error entry, never sinks the whole sweep.
#[tauri::command(async)]
pub fn housekeep_scan(
    ssh_mgr: State<'_, SshManager>,
    targets: Vec<ScanTarget>,
    exclude_paths: Option<ExcludeMap>,
) -> serde_json::Value {
    let mgr = ssh_mgr.inner();
    let exclude = exclude_paths.unwrap_or_default();
    let now = now_secs();
    let mut rows: Vec<Leftover> = vec![];
    let mut errors: Vec<serde_json::Value> = vec![];
    for t in &targets {
        match scan_repo(mgr, &t.conn, &t.repo, &t.host, excludes_for(&exclude, &t.host), now) {
            Ok(mut r) => rows.append(&mut r),
            Err(e) => errors.push(serde_json::json!({
                "repo": t.repo, "host": t.host, "error": e,
            })),
        }
    }
    serde_json::json!({ "rows": rows, "errors": errors })
}

// --- #60: remove-safe --------------------------------------------------------
//
// Removal is `git worktree remove` (NEVER --force — there is no force
// parameter to even pass) + `git branch -d` (never -D). A dirty worktree is
// re-checked at removal time and refused regardless of what the caller
// claims about it; -d refuses unmerged branches on its own. Errors are
// per-row: one stubborn leftover must not sink the rest of the batch.

/// One checked drawer row to remove.
#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoveItem {
    pub kind: String,
    pub repo: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub conn: Option<SshConn>,
}

/// Remove one leftover. Worktrees: refuse dirty (re-checked NOW, not trusted
/// from the scan), `worktree remove` without --force, prune, then `branch -d`
/// on its branch — merged is what -d enforces, so a branch that gained
/// commits since the scan survives (reported, not fatal). Stranded branches:
/// `branch -d`, and only inside the agent namespaces the scan inventories —
/// a forged call cannot reach user branches through this door.
pub(crate) fn remove_leftover(
    mgr: &SshManager,
    item: &RemoveItem,
) -> Result<serde_json::Value, String> {
    let conn = &item.conn;
    match item.kind.as_str() {
        "wt" => {
            let path = item.path.as_deref().ok_or("worktree row without a path")?;
            let (dirty, added, deleted) = worktree_dirty_stat(mgr, conn, path)?;
            if dirty {
                return Err(format!(
                    "refusing to remove {path}: +{added} -{deleted} uncommitted — review or commit first"
                ));
            }
            git_out(mgr, conn, &item.repo, &["worktree", "remove", "--", path])?;
            let _ = git_raw(mgr, conn, &item.repo, &["worktree", "prune"]);
            let branch_deleted = match item.branch.as_deref() {
                Some(b) => git_raw(mgr, conn, &item.repo, &["branch", "-d", "--", b])
                    .map(|(_, _, ok)| ok)
                    .unwrap_or(false),
                None => false,
            };
            Ok(serde_json::json!({ "removed": path, "branchDeleted": branch_deleted }))
        }
        "br" => {
            let b = item.branch.as_deref().ok_or("branch row without a branch")?;
            if !AGENT_BRANCH_NS.iter().any(|ns| b.starts_with(ns)) {
                return Err(format!("refusing to delete non-agent branch {b}"));
            }
            git_out(mgr, conn, &item.repo, &["branch", "-d", "--", b])?;
            Ok(serde_json::json!({ "removed": b, "branchDeleted": true }))
        }
        k => Err(format!("unknown leftover kind: {k}")),
    }
}

/// Remove the checked rows. Returns one result per item, in order:
/// { ok, kind, repo, path?, branch?, error? | removed?, branchDeleted? } —
/// per-row errors, never batch-fatal, so the drawer can refresh and show
/// exactly which rows resisted.
#[tauri::command(async)]
pub fn housekeep_remove(
    ssh_mgr: State<'_, SshManager>,
    items: Vec<RemoveItem>,
) -> Vec<serde_json::Value> {
    let mgr = ssh_mgr.inner();
    items
        .iter()
        .map(|item| {
            let base = serde_json::json!({
                "kind": item.kind, "repo": item.repo,
                "path": item.path, "branch": item.branch,
            });
            let mut v = base;
            match remove_leftover(mgr, item) {
                Ok(r) => {
                    v["ok"] = serde_json::json!(true);
                    if let Some(obj) = r.as_object() {
                        for (k, val) in obj {
                            v[k.as_str()] = val.clone();
                        }
                    }
                }
                Err(e) => {
                    v["ok"] = serde_json::json!(false);
                    v["error"] = serde_json::json!(e);
                }
            }
            v
        })
        .collect()
}

// --- #61: auto-clean policy — DEFAULT OFF ------------------------------------
//
// Auto-clean SAFE leftovers after N days. The toggle ships OFF: destructive-
// by-default on a user's git repo is not acceptable for v1, so nothing is
// ever removed until the user flips it in settings. Dirty leftovers ring the
// bell instead — under EVERY setting; they are never candidates, and the
// removal layer (#60) re-refuses them independently even if the selection
// ever regressed.

/// The settings-backed policy. Deserialized leniently so a missing/partial
/// settings blob lands on the shipped defaults: enabled=false, days=7.
#[derive(serde::Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoCleanPolicy {
    #[serde(default)] // bool::default() == false — the shipping default
    pub enabled: bool,
    #[serde(default = "default_autoclean_days")]
    pub days: u64,
}

fn default_autoclean_days() -> u64 {
    7
}

impl Default for AutoCleanPolicy {
    fn default() -> Self {
        Self { enabled: false, days: default_autoclean_days() }
    }
}

/// Split scanned rows into (to_remove, to_bell). A row is stale once it has
/// sat for at least `days` days.
/// - to_remove: policy ON, safe (clean AND merged), stale. OFF = always empty.
/// - to_bell: dirty and stale, REGARDLESS of the toggle — the bell is a
///   notification, not a destruction, and a dirty leftover deserves it
///   whether or not auto-clean is running for the safe ones.
pub(crate) fn autoclean_pick<'a>(
    rows: &'a [Leftover],
    policy: &AutoCleanPolicy,
) -> (Vec<&'a Leftover>, Vec<&'a Leftover>) {
    let stale = |r: &Leftover| r.age_days >= policy.days;
    let to_bell: Vec<&Leftover> = rows.iter().filter(|r| r.dirty && stale(r)).collect();
    if !policy.enabled {
        return (vec![], to_bell);
    }
    let to_remove: Vec<&Leftover> =
        rows.iter().filter(|r| r.safe && !r.dirty && stale(r)).collect();
    (to_remove, to_bell)
}

// A scanned row back into a removable item, with the conn of the target it
// came from (Leftover carries the display host; the conn lives on the target).
fn remove_item_for(row: &Leftover, targets: &[ScanTarget]) -> RemoveItem {
    let conn = targets
        .iter()
        .find(|t| t.repo == row.repo && t.host == row.host)
        .and_then(|t| t.conn.clone());
    RemoveItem {
        kind: row.kind.clone(),
        repo: row.repo.clone(),
        path: row.path.clone(),
        branch: row.branch.clone(),
        conn,
    }
}

/// Apply the policy to already-scanned rows: remove the stale safe ones (when
/// ON), report the stale dirty ones for the bell. Returns
/// { removed: [per-row results], belled: [rows] }.
pub(crate) fn autoclean_sweep(
    mgr: &SshManager,
    rows: &[Leftover],
    targets: &[ScanTarget],
    policy: &AutoCleanPolicy,
) -> serde_json::Value {
    let (to_remove, to_bell) = autoclean_pick(rows, policy);
    let removed: Vec<serde_json::Value> = to_remove
        .iter()
        .map(|row| {
            let item = remove_item_for(row, targets);
            match remove_leftover(mgr, &item) {
                Ok(r) => serde_json::json!({
                    "ok": true, "repo": row.repo, "host": row.host,
                    "path": row.path, "branch": row.branch,
                    "branchDeleted": r["branchDeleted"],
                }),
                Err(e) => serde_json::json!({
                    "ok": false, "repo": row.repo, "host": row.host,
                    "path": row.path, "branch": row.branch, "error": e,
                }),
            }
        })
        .collect();
    serde_json::json!({ "removed": removed, "belled": to_bell })
}

/// The periodic sweep: scan every target, then apply the policy. With the
/// policy OFF (the shipped default) this removes NOTHING under any staleness
/// — it only reports the stale dirty leftovers so the host can ring the bell.
/// Returns { removed, belled, errors }.
#[tauri::command(async)]
pub fn housekeep_autoclean(
    ssh_mgr: State<'_, SshManager>,
    targets: Vec<ScanTarget>,
    exclude_paths: Option<ExcludeMap>,
    policy: Option<AutoCleanPolicy>,
) -> serde_json::Value {
    let mgr = ssh_mgr.inner();
    let exclude = exclude_paths.unwrap_or_default();
    let policy = policy.unwrap_or_default();
    let now = now_secs();
    let mut rows: Vec<Leftover> = vec![];
    let mut errors: Vec<serde_json::Value> = vec![];
    for t in &targets {
        match scan_repo(mgr, &t.conn, &t.repo, &t.host, excludes_for(&exclude, &t.host), now) {
            Ok(mut r) => rows.append(&mut r),
            Err(e) => errors.push(serde_json::json!({
                "repo": t.repo, "host": t.host, "error": e,
            })),
        }
    }
    let mut out = autoclean_sweep(mgr, &rows, &targets, &policy);
    out["errors"] = serde_json::json!(errors);
    out
}

// ---------------------------------------------------------------------------

// Shared fixture plumbing for the on-disk tests: real temp git repos with
// real worktrees, exercised through the same SshManager::default() seam the
// commands use (conn = None → the exact local git the app runs).
#[cfg(test)]
pub(crate) mod fixtures {
    pub(crate) fn git(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A fresh repo on `main` with one commit, in a unique temp dir.
    pub(crate) fn temp_repo(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hut-hk-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        git(&dir, &["config", "user.email", "t@t"]);
        git(&dir, &["config", "user.name", "t"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "init"]);
        dir
    }

    /// Add a Claude worktree `<repo>/.claude/worktrees/<name>` on `branch`.
    pub(crate) fn add_worktree(
        repo: &std::path::Path,
        name: &str,
        branch: &str,
    ) -> std::path::PathBuf {
        let wt = repo.join(".claude/worktrees").join(name);
        std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
        git(repo, &["worktree", "add", "-q", "-b", branch, wt.to_str().unwrap(), "HEAD"]);
        wt
    }
}

#[cfg(test)]
mod footprint_tests {
    use super::fixtures::*;
    use super::*;

    #[test]
    fn worktree_of_cwd_parses_the_claude_convention() {
        let m = worktree_of_cwd("/Users/x/code/term.hut/.claude/worktrees/release-notes-0816")
            .expect("a worktree cwd");
        assert_eq!(m.repo, "/Users/x/code/term.hut");
        assert_eq!(m.name, "release-notes-0816");
        assert_eq!(m.path, "/Users/x/code/term.hut/.claude/worktrees/release-notes-0816");
    }

    #[test]
    fn worktree_of_cwd_maps_deep_cwds_to_the_worktree_root() {
        let m = worktree_of_cwd("/r/.claude/worktrees/wt/src/deep/dir/").unwrap();
        assert_eq!(m.path, "/r/.claude/worktrees/wt");
        assert_eq!(m.name, "wt");
    }

    #[test]
    fn worktree_of_cwd_rejects_plain_and_degenerate_paths() {
        assert_eq!(worktree_of_cwd("/Users/x/code/term.hut"), None);
        assert_eq!(worktree_of_cwd("/r/.claude/worktrees/"), None);
        assert_eq!(worktree_of_cwd("/.claude/worktrees/wt"), None, "empty repo root");
        assert_eq!(worktree_of_cwd(""), None);
    }

    #[test]
    fn dirty_stat_reads_the_leftover_tree_clean_and_dirty() {
        let repo = temp_repo("dirtystat");
        let wt = add_worktree(&repo, "wt1", "hut/wt1");
        let mgr = SshManager::default();

        let (dirty, a, d) = worktree_dirty_stat(&mgr, &None, wt.to_str().unwrap()).unwrap();
        assert!(!dirty, "a fresh worktree is clean");
        assert_eq!((a, d), (0, 0));

        // Dirty it the way a run does: edit tracked, drop an untracked file.
        std::fs::write(wt.join("a.txt"), "one\nchanged\nplus\n").unwrap();
        std::fs::write(wt.join("new.txt"), "x\ny\n").unwrap();
        let (dirty, a, d) = worktree_dirty_stat(&mgr, &None, wt.to_str().unwrap()).unwrap();
        assert!(dirty);
        assert_eq!(a, 4, "2 tracked additions + 2 untracked lines");
        assert_eq!(d, 1, "the replaced tracked line");

        // The chip's whole point: the numbers are derivable with no process
        // state at all — this very call IS the after-the-run read.
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_stat_errors_on_a_broken_repo_instead_of_reading_clean() {
        let dir = std::env::temp_dir().join(format!("hut-hk-norepo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let err = worktree_dirty_stat(&SshManager::default(), &None, dir.to_str().unwrap());
        let _ = std::fs::remove_dir_all(&dir);
        assert!(err.is_err(), "a non-repo must error, not report clean");
    }
}

#[cfg(test)]
mod scan_tests {
    use super::fixtures::*;
    use super::*;

    const NOW: u64 = 2_000_000_000;

    fn scan(repo: &std::path::Path, exclude: &[String]) -> Vec<Leftover> {
        scan_repo(
            &SshManager::default(),
            &None,
            repo.to_str().unwrap(),
            &Some("h1".into()),
            exclude,
            now_secs(), // real now: the fixtures' reflogs carry real times
        )
        .expect("scan runs")
    }

    fn row<'a>(rows: &'a [Leftover], pred: impl Fn(&&Leftover) -> bool) -> &'a Leftover {
        rows.iter().find(|r| pred(r)).expect("row present")
    }

    #[test]
    fn safe_is_clean_and_merged_only() {
        assert!(is_safe(false, true));
        assert!(!is_safe(true, true), "dirty is never safe, merged or not");
        assert!(!is_safe(false, false), "unmerged work is never safe");
        assert!(!is_safe(true, false));
    }

    #[test]
    fn age_days_floors_and_clamps() {
        assert_eq!(age_days(NOW, NOW - 6 * 86_400), 6);
        assert_eq!(age_days(NOW, NOW - 86_399), 0);
        assert_eq!(age_days(NOW, NOW + 500), 0, "clock skew clamps, not underflows");
    }

    #[test]
    fn triage_covers_safe_ahead_and_dirty_worktrees() {
        let repo = temp_repo("scan");
        // Safe: a clean worktree whose branch never left HEAD.
        add_worktree(&repo, "done", "hut/done");
        // Ahead: a clean worktree with an unmerged commit.
        let wt2 = add_worktree(&repo, "wip", "claude/wip");
        std::fs::write(wt2.join("b.txt"), "new\n").unwrap();
        git(&wt2, &["add", "."]);
        git(&wt2, &["commit", "-qm", "wip"]);
        // Dirty: uncommitted changes in the tree.
        let wt3 = add_worktree(&repo, "mess", "claude/mess");
        std::fs::write(wt3.join("a.txt"), "one\nedited\n").unwrap();

        let rows = scan(&repo, &[]);
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|r| r.kind == "wt" && r.host.as_deref() == Some("h1")));

        let done = row(&rows, |r| r.name.as_deref() == Some("done"));
        assert!(done.merged && !done.dirty && done.safe);
        assert_eq!(done.ahead, 0);
        assert_eq!(done.branch.as_deref(), Some("hut/done"));
        assert_eq!(done.age_days, 0, "a fresh worktree is 0 days old, not commit-age old");

        let wip = row(&rows, |r| r.name.as_deref() == Some("wip"));
        assert!(!wip.merged && !wip.dirty && !wip.safe, "clean+unmerged: keep or PR, not safe");
        assert_eq!(wip.ahead, 1);

        let mess = row(&rows, |r| r.name.as_deref() == Some("mess"));
        assert!(mess.dirty && !mess.safe, "dirty is never safe");
        assert_eq!((mess.added, mess.deleted), (1, 1));
        // Its branch never left HEAD, so it is merged — and STILL not safe.
        assert!(mess.merged);

        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn stranded_agent_branches_show_up_but_user_and_checked_out_ones_do_not() {
        let repo = temp_repo("branches");
        git(&repo, &["branch", "claude/fix-ws-reconnect"]); // stranded, merged
        git(&repo, &["branch", "hut/old-task"]); // stranded, merged
        git(&repo, &["branch", "feature/mine"]); // user branch: invisible
        add_worktree(&repo, "live", "claude/live"); // checked out: a wt row, not a br row

        let rows = scan(&repo, &[]);
        let brs: Vec<_> = rows.iter().filter(|r| r.kind == "br").collect();
        let names: Vec<_> = brs.iter().map(|r| r.branch.as_deref().unwrap()).collect();
        assert!(names.contains(&"claude/fix-ws-reconnect"));
        assert!(names.contains(&"hut/old-task"));
        assert!(!names.contains(&"feature/mine"), "user branches are never inventoried");
        assert!(!names.contains(&"claude/live"), "a checked-out branch is its worktree's row");
        for b in &brs {
            assert!(b.merged && b.safe && !b.dirty);
            assert!(b.path.is_none() && b.name.is_none());
        }
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn excluded_live_worktrees_are_not_leftovers() {
        let repo = temp_repo("exclude");
        let wt = add_worktree(&repo, "running", "hut/running");
        add_worktree(&repo, "finished", "hut/finished");
        let rows = scan(&repo, &[wt.to_string_lossy().into_owned()]);
        let names: Vec<_> =
            rows.iter().filter_map(|r| r.name.as_deref()).collect();
        assert!(!names.contains(&"running"), "a live agent's worktree is not a leftover");
        assert!(names.contains(&"finished"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn exclusions_belong_to_one_host() {
        // The same person, the same layout, two machines: the path is
        // identical on both, so a flat exclude list would let a live agent on
        // deck.local hide a real leftover at that path here.
        let live = "/Users/u/code/x/.claude/worktrees/fix".to_string();
        let map: ExcludeMap =
            [("deck.local".to_string(), vec![live.clone()])].into_iter().collect();
        assert_eq!(excludes_for(&map, &Some("deck.local".into())), [live.clone()]);
        assert!(excludes_for(&map, &None).is_empty(), "local is its own key");
        assert!(excludes_for(&map, &Some("other".into())).is_empty());
        // None is the "" key, which is how the fleet spells local.
        let local: ExcludeMap = [(String::new(), vec![live.clone()])].into_iter().collect();
        assert_eq!(excludes_for(&local, &None), [live]);
    }

    #[test]
    fn a_broken_repo_errors_instead_of_reporting_empty() {
        let dir = std::env::temp_dir().join(format!("hut-hk-scan-norepo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let r = scan_repo(&SshManager::default(), &None, dir.to_str().unwrap(), &None, &[], NOW);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(r.is_err(), "the command surfaces this per-target, never batch-fatally");
    }
}

#[cfg(test)]
mod remove_tests {
    use super::fixtures::*;
    use super::*;

    fn item(kind: &str, repo: &std::path::Path, path: Option<&std::path::Path>, branch: Option<&str>) -> RemoveItem {
        RemoveItem {
            kind: kind.into(),
            repo: repo.to_string_lossy().into_owned(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
            branch: branch.map(String::from),
            conn: None,
        }
    }

    fn branch_exists(repo: &std::path::Path, b: &str) -> bool {
        std::process::Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["rev-parse", "--verify", "--quiet", &format!("refs/heads/{b}")])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn safe_worktree_removal_deletes_tree_and_branch() {
        let repo = temp_repo("rm_safe");
        let wt = add_worktree(&repo, "done", "claude/done");
        let mgr = SshManager::default();
        let r = remove_leftover(&mgr, &item("wt", &repo, Some(&wt), Some("claude/done")))
            .expect("safe removal succeeds");
        assert!(!wt.exists(), "the worktree directory is gone");
        assert!(!branch_exists(&repo, "claude/done"), "the branch is deleted");
        assert_eq!(r["branchDeleted"], true);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_worktree_is_refused_and_left_intact() {
        let repo = temp_repo("rm_dirty");
        let wt = add_worktree(&repo, "mess", "claude/mess");
        std::fs::write(wt.join("a.txt"), "one\nedited\n").unwrap();
        let err = remove_leftover(
            &SshManager::default(),
            &item("wt", &repo, Some(&wt), Some("claude/mess")),
        )
        .expect_err("a dirty worktree must be refused — there is no force flag to pass");
        assert!(err.contains("uncommitted"), "the refusal explains itself: {err}");
        assert!(wt.exists(), "the tree is untouched");
        assert!(branch_exists(&repo, "claude/mess"), "the branch is untouched");
        assert!(wt.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn unmerged_branch_delete_propagates_gits_refusal() {
        let repo = temp_repo("rm_ahead");
        let wt = add_worktree(&repo, "wip", "claude/wip");
        std::fs::write(wt.join("b.txt"), "x\n").unwrap();
        git(&wt, &["add", "."]);
        git(&wt, &["commit", "-qm", "wip"]);
        git(&repo, &["worktree", "remove", "--force", wt.to_str().unwrap()]);
        let err = remove_leftover(
            &SshManager::default(),
            &item("br", &repo, None, Some("claude/wip")),
        )
        .expect_err("-d refuses unmerged branches");
        assert!(err.contains("claude/wip"), "git's own error names the branch: {err}");
        assert!(branch_exists(&repo, "claude/wip"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn branch_rows_outside_agent_namespaces_are_refused() {
        let repo = temp_repo("rm_ns");
        git(&repo, &["branch", "feature/mine"]);
        let err = remove_leftover(
            &SshManager::default(),
            &item("br", &repo, None, Some("feature/mine")),
        )
        .expect_err("user branches are not reachable through this door");
        assert!(err.contains("non-agent"), "{err}");
        assert!(branch_exists(&repo, "feature/mine"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn batch_errors_are_per_row_not_fatal() {
        let repo = temp_repo("rm_batch");
        let ok1 = add_worktree(&repo, "safe1", "claude/safe1");
        let dirty = add_worktree(&repo, "mess", "claude/mess");
        std::fs::write(dirty.join("a.txt"), "one\nedited\n").unwrap();
        let ok2 = add_worktree(&repo, "safe2", "hut/safe2");

        let mgr = SshManager::default();
        let items = vec![
            item("wt", &repo, Some(&ok1), Some("claude/safe1")),
            item("wt", &repo, Some(&dirty), Some("claude/mess")),
            item("wt", &repo, Some(&ok2), Some("hut/safe2")),
        ];
        let results: Vec<serde_json::Value> =
            items.iter().map(|i| match remove_leftover(&mgr, i) {
                Ok(_) => serde_json::json!({ "ok": true }),
                Err(e) => serde_json::json!({ "ok": false, "error": e }),
            }).collect();

        assert_eq!(results[0]["ok"], true);
        assert_eq!(results[1]["ok"], false, "the dirty row errors…");
        assert_eq!(results[2]["ok"], true, "…without sinking the rows after it");
        assert!(!ok1.exists() && !ok2.exists());
        assert!(dirty.exists(), "the dirty tree survives the batch");
        let _ = std::fs::remove_dir_all(&repo);
    }
}

#[cfg(test)]
mod autoclean_tests {
    use super::fixtures::*;
    use super::*;

    fn lo(kind: &str, dirty: bool, merged: bool, age: u64) -> Leftover {
        Leftover {
            kind: kind.into(),
            repo: "/r".into(),
            host: None,
            name: Some("wt".into()),
            path: Some("/r/.claude/worktrees/wt".into()),
            branch: Some("claude/wt".into()),
            dirty,
            added: if dirty { 5 } else { 0 },
            deleted: 0,
            merged,
            ahead: 0,
            age_days: age,
            safe: is_safe(dirty, merged),
        }
    }

    #[test]
    fn the_shipped_default_is_off_and_seven_days() {
        assert_eq!(AutoCleanPolicy::default(), AutoCleanPolicy { enabled: false, days: 7 });
        // A missing/partial settings blob lands on the same defaults.
        let p: AutoCleanPolicy = serde_json::from_str("{}").unwrap();
        assert_eq!(p, AutoCleanPolicy::default());
        let p: AutoCleanPolicy = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert_eq!(p, AutoCleanPolicy { enabled: true, days: 7 });
    }

    #[test]
    fn policy_off_removes_nothing_even_when_stale() {
        let rows = vec![lo("wt", false, true, 40), lo("br", false, true, 400)];
        let (rm, _) = autoclean_pick(&rows, &AutoCleanPolicy::default());
        assert!(rm.is_empty(), "off means OFF, staleness notwithstanding");
    }

    #[test]
    fn policy_on_picks_only_stale_safe_rows() {
        let on = AutoCleanPolicy { enabled: true, days: 7 };
        let rows = vec![
            lo("wt", false, true, 8),  // stale + safe: picked
            lo("wt", false, true, 2),  // safe but fresh: kept
            lo("wt", false, false, 30), // stale but unmerged: kept
            lo("wt", true, true, 30),  // stale but dirty: NEVER picked
        ];
        let (rm, bell) = autoclean_pick(&rows, &on);
        assert_eq!(rm.len(), 1);
        assert_eq!(rm[0].age_days, 8);
        assert_eq!(bell.len(), 1, "the stale dirty one rings the bell instead");
        assert!(bell[0].dirty);
    }

    #[test]
    fn dirty_rows_bell_even_when_the_policy_is_off() {
        let rows = vec![lo("wt", true, true, 30), lo("wt", true, true, 1)];
        let (rm, bell) = autoclean_pick(&rows, &AutoCleanPolicy::default());
        assert!(rm.is_empty());
        assert_eq!(bell.len(), 1, "stale dirty leftovers bell under any setting");
        assert_eq!(bell[0].age_days, 30);
    }

    #[test]
    fn sweep_on_a_real_repo_removes_safe_and_never_touches_dirty() {
        let repo = temp_repo("ac_sweep");
        add_worktree(&repo, "done", "claude/done");
        let dirty = add_worktree(&repo, "mess", "claude/mess");
        std::fs::write(dirty.join("a.txt"), "one\nedited\n").unwrap();

        let mgr = SshManager::default();
        let targets = vec![ScanTarget { repo: repo.to_string_lossy().into_owned(), host: None, conn: None }];
        let rows = scan_repo(&mgr, &None, targets[0].repo.as_str(), &None, &[], now_secs()).unwrap();
        // days: 0 — everything counts as stale, so the gate under test is
        // purely the dirty/safe split.
        let on = AutoCleanPolicy { enabled: true, days: 0 };
        let out = autoclean_sweep(&mgr, &rows, &targets, &on);

        let removed = out["removed"].as_array().unwrap();
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0]["ok"], true);
        assert!(!repo.join(".claude/worktrees/done").exists());
        assert!(dirty.exists(), "the dirty worktree survives an ON sweep");
        let belled = out["belled"].as_array().unwrap();
        assert_eq!(belled.len(), 1);
        assert_eq!(belled[0]["dirty"], true);

        // The same sweep with the shipped default: nothing at all is removed.
        let rows = scan_repo(&mgr, &None, targets[0].repo.as_str(), &None, &[], now_secs()).unwrap();
        let out = autoclean_sweep(&mgr, &rows, &targets, &AutoCleanPolicy::default());
        assert!(out["removed"].as_array().unwrap().is_empty());
        assert!(dirty.exists());
        let _ = std::fs::remove_dir_all(&repo);
    }
}
