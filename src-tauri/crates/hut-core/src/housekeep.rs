// housekeep: the footprint an agent run leaves behind, for the dashboard,
// ported from src-tauri/src/housekeep.rs (the session tree and the
// footprint; the sweep stays in the app) for hut-server. The app's copy
// still serves its local and SSH agents; until it moves here a fix to one
// belongs in both.
//
// - The session tree folds an agent's out.ndjson into the main session plus
//   the Task subagents it spawned: which are still running, and the output
//   tokens each produced. It is a pure read of the transcript; nothing opens
//   the FIFO or signals the process.
// - The footprint of an agent's cwd: the Claude worktree it sits in
//   (`<repo>/.claude/worktrees/<name>`), whether that still exists, and its
//   uncommitted changes, read from the tree on disk now, so a finished run's
//   leftover diff keeps showing until it is committed or cleaned.

use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

use crate::agents::{check_id, read_tail, AGENTS_DIR};
use crate::{git, repo, CoreError};

/// How much transcript tail the tree is folded from: the run's recent
/// shape, without reading a days-old transcript whole.
const READ_CAP: u64 = 8 * 1024 * 1024;

/// One subagent: a Task the main session spawned (nested Tasks roll up
/// into it).
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionNode {
    /// The Task's description, else its subagent_type, else "task".
    pub name: String,
    /// No tool_result yet, and the agent process lives.
    pub live: bool,
    /// Output tokens it produced.
    pub tokens: u64,
    /// Spawned in its own worktree: the ones housekeeping may find left over.
    pub isolated: bool,
}

/// The run's session tree. Token counts are output tokens: input and cache
/// counts grow with context refills and would drown a subagent's work.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionTree {
    /// The agent's display label, passed through for the popover.
    pub label: String,
    /// Sessions this run, main included.
    pub total: usize,
    /// Live sessions, main included.
    pub live: usize,
    pub subagents_live: usize,
    pub main_live: bool,
    /// User prompts the main session took (not tool results).
    pub main_turns: u64,
    pub main_tokens: u64,
    pub subagents: Vec<SessionNode>,
}

/// A subagent mid-fold.
struct Sub {
    id: String,
    name: String,
    isolated: bool,
    done: bool,
    tokens: u64,
}

/// Whose a message is: the main session's or a top-level subagent's.
#[derive(Clone, Copy)]
enum Owner {
    Main,
    Sub(usize),
}

/// Fold `transcript` into the session tree; `agent_live` is the caller's
/// (liveness is a process question). Every Task id joins the owner map when
/// seen, a nested one under the top-level subagent running it, so a deep
/// message's `parent_tool_use_id` finds its subagent; a parent never seen
/// attributes nowhere rather than guessing.
fn derive_session_tree(label: &str, transcript: &str, agent_live: bool) -> SessionTree {
    let mut subs: Vec<Sub> = vec![];
    let mut owner: HashMap<String, Owner> = HashMap::new();
    let (mut main_turns, mut main_tokens) = (0u64, 0u64);

    for line in transcript.lines() {
        let Ok(m) = serde_json::from_str::<Value>(line.trim()) else { continue };
        match m["type"].as_str() {
            Some("assistant") => {
                let at = match m["parent_tool_use_id"].as_str() {
                    None => Owner::Main,
                    Some(pid) => match owner.get(pid) {
                        Some(o) => *o,
                        None => continue,
                    },
                };
                let out_tok = m["message"]["usage"]["output_tokens"].as_u64().unwrap_or(0);
                match at {
                    Owner::Main => main_tokens += out_tok,
                    Owner::Sub(i) => subs[i].tokens += out_tok,
                }
                for block in m["message"]["content"].as_array().into_iter().flatten() {
                    if block["type"].as_str() != Some("tool_use") || block["name"].as_str() != Some("Task") {
                        continue;
                    }
                    let Some(id) = block["id"].as_str() else { continue };
                    match at {
                        Owner::Main => {
                            let input = &block["input"];
                            let name = input["description"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or_else(|| input["subagent_type"].as_str())
                                .unwrap_or("task")
                                .to_string();
                            let isolated = input["isolation"].as_str().is_some_and(|s| !s.is_empty());
                            owner.insert(id.to_string(), Owner::Sub(subs.len()));
                            subs.push(Sub { id: id.to_string(), name, isolated, done: false, tokens: 0 });
                        }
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
                let (mut had_result, mut had_text) = (false, false);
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
                // A prompt echoed back, not a tool round trip.
                if had_text && !had_result {
                    main_turns += 1;
                }
            }
            _ => {}
        }
    }

    let nodes: Vec<SessionNode> = subs
        .into_iter()
        .map(|s| SessionNode { name: s.name, live: agent_live && !s.done, tokens: s.tokens, isolated: s.isolated })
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

/// The session tree of agent `id` on the host whose home is `home`.
pub fn session_tree(home: &Path, id: &str, label: &str, live: bool) -> Result<SessionTree, CoreError> {
    check_id(id)?;
    let path = home.join(AGENTS_DIR).join(id).join("out.ndjson");
    let len = std::fs::metadata(&path).map_err(|e| CoreError::Io(format!("cannot read transcript: {e}")))?.len();
    let tail = read_tail(&path, READ_CAP);
    // A capped read starts mid-line; that half record is dropped.
    let transcript = if len > READ_CAP { tail.split_once('\n').map_or("", |(_, rest)| rest) } else { &tail };
    Ok(derive_session_tree(label, transcript, live))
}

/// The Claude worktree a cwd sits in, `<repo>/.claude/worktrees/<name>`.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMark {
    /// Everything before `/.claude/worktrees/`.
    pub repo: String,
    pub name: String,
    /// The worktree's root (the cwd may be deeper).
    pub path: String,
}

fn worktree_of_cwd(cwd: &str) -> Option<WorktreeMark> {
    const SEG: &str = "/.claude/worktrees/";
    let cwd = cwd.trim_end_matches('/');
    let at = cwd.find(SEG)?;
    let repo = &cwd[..at];
    let name = cwd[at + SEG.len()..].split('/').next().filter(|s| !s.is_empty())?;
    if repo.is_empty() {
        return None;
    }
    Some(WorktreeMark { repo: repo.to_string(), name: name.to_string(), path: format!("{repo}{SEG}{name}") })
}

/// The footprint of an agent's cwd:
/// `{ worktree: {repo,name,path} | null, exists, dirty, added, deleted }`.
/// A broken repo is an error, never "clean".
pub fn footprint(cwd: &str) -> Result<Value, CoreError> {
    let nothing = |mark: Option<&WorktreeMark>| {
        json!({ "worktree": mark, "exists": false, "dirty": false, "added": 0, "deleted": 0 })
    };
    let Some(mark) = worktree_of_cwd(cwd) else { return Ok(nothing(None)) };
    let wt = Path::new(&mark.path);
    if !wt.is_dir() {
        return Ok(nothing(Some(&mark)));
    }
    let status = git::run(wt, &["status", "--porcelain", "-z"])?;
    if !status.success {
        return Err(CoreError::Git(status.stderr.trim().to_string()));
    }
    let (dirty, added, deleted) = if status.stdout.is_empty() {
        (false, 0, 0)
    } else {
        let stat = repo::diff_stat(wt);
        (true, stat.added, stat.deleted)
    };
    Ok(json!({ "worktree": mark, "exists": true, "dirty": dirty, "added": added, "deleted": deleted }))
}
