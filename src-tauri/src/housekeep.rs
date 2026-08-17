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

// Read up to READ_CAP trailing bytes of the agent's out.ndjson, local or over
// ssh (`tail -c` runs identically on macOS and Linux).
fn read_transcript(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    agent_id: &str,
) -> Result<String, String> {
    match conn {
        None => {
            let home = std::env::var("HOME").map_err(|e| e.to_string())?;
            let path = format!("{home}/.term-hut/agents/{agent_id}/out.ndjson");
            let bytes = std::fs::read(&path).map_err(|e| format!("cannot read transcript: {e}"))?;
            let truncated = bytes.len() as u64 > READ_CAP;
            let start = bytes.len().saturating_sub(READ_CAP as usize);
            let s = String::from_utf8_lossy(&bytes[start..]).into_owned();
            Ok(drop_partial_first_line(&s, truncated).to_string())
        }
        Some(c) => {
            let cmd = format!(
                "tail -c {cap} \"$HOME/.term-hut/agents/{id}/out.ndjson\"",
                cap = READ_CAP,
                id = agent_id
            );
            let (out, err, code) = mgr.exec(c, &cmd)?;
            if code != 0 {
                return Err(if err.trim().is_empty() {
                    "cannot read transcript".into()
                } else {
                    err.trim().to_string()
                });
            }
            // tail -c may still start mid-line whenever the file exceeds the
            // cap; without the local size in hand, treat any cap-sized read
            // as truncated.
            let truncated = out.len() as u64 >= READ_CAP;
            Ok(drop_partial_first_line(&out, truncated).to_string())
        }
    }
}

/// The session tree for one agent's current run, derived read-only from its
/// transcript. `live` comes from the caller (agents_list already probed it);
/// `label` is the display label the popover head shows.
#[tauri::command(async)]
pub fn housekeep_session_tree(
    ssh_mgr: State<'_, SshManager>,
    agent_id: String,
    label: Option<String>,
    live: bool,
    conn: Option<SshConn>,
) -> Result<SessionTree, String> {
    check_id(&agent_id)?;
    let transcript = read_transcript(ssh_mgr.inner(), &conn, &agent_id)?;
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
/// now (which is what lets the chip outlive the run). Errors propagate — a
/// broken repo must not render as clean.
pub(crate) fn worktree_dirty_stat(
    mgr: &SshManager,
    conn: &Option<SshConn>,
    wt_path: &str,
) -> Result<(bool, u64, u64), String> {
    let status = worktrees::git_out(mgr, conn, wt_path, &["status", "--porcelain", "-z"])?;
    if status.is_empty() {
        return Ok((false, 0, 0));
    }
    let untracked = worktrees::untracked_list(mgr, conn, wt_path);
    let stats = worktrees::diff_stats(mgr, conn, wt_path, &untracked);
    Ok((
        true,
        stats["added"].as_u64().unwrap_or(0),
        stats["deleted"].as_u64().unwrap_or(0),
    ))
}

// Does the worktree still exist on its host? A cleaned-up worktree means the
// marks disappear rather than erroring the card.
fn dir_exists(mgr: &SshManager, conn: &Option<SshConn>, path: &str) -> bool {
    match conn {
        None => std::path::Path::new(path).is_dir(),
        Some(c) => {
            let cmd = format!("test -d {}", shq(path));
            mgr.exec(c, &cmd).map(|(_, _, code)| code == 0).unwrap_or(false)
        }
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
    let Some(mark) = worktree_of_cwd(&cwd) else {
        return Ok(serde_json::json!({
            "worktree": null, "exists": false, "dirty": false, "added": 0, "deleted": 0,
        }));
    };
    let mgr = ssh_mgr.inner();
    if !dir_exists(mgr, &conn, &mark.path) {
        return Ok(serde_json::json!({
            "worktree": mark, "exists": false, "dirty": false, "added": 0, "deleted": 0,
        }));
    }
    let (dirty, added, deleted) = worktree_dirty_stat(mgr, &conn, &mark.path)?;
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
