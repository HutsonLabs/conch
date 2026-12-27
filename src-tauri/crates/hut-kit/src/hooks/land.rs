//! The merge gate Stop and SubagentStop share: an agent worktree's work lands in its target.
//!
//! Python: kit/bin/kit `LAND_BLOCKS`, `land_blocks`, `rebase_branch`, `land_here`,
//! `land_workspace`, `last_reply`.
//!
//! `kit merge` runs in-process (ws/merge.rs), from the main checkout as the Python's subprocess
//! did, the epic flow included (its Jira calls have their own timeouts; there is no 100 s limit
//! on the whole merge, as the Python's subprocess had).

use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

use super::common::{flag, head, s, s_or_empty, splitlines, strip, R};
use crate::core::integration::lands_by_pr;
use crate::core::jj;
use crate::core::pyjson::{self, Py};
use crate::core::repo::{common_state, git_dir, is_dirty, name_of, py_str, resolve, rev, root_of};
use crate::core::run::git;
use crate::core::state::short_hash;
use crate::core::worktree::{ahead_count, integrated, owner_of, remove_worktree, ws_target, Worktree};
use crate::pyobj;
use crate::ws::merge::{merge, MergeOpts};

/// Blocks per session and branch before a stuck landing lets the agent finish anyway.
pub const LAND_BLOCKS: i64 = 3;

/// The same for a landing that only had to wait for others.
pub const LAND_WAITS: i64 = 10;

/// How many times the stop hooks have blocked `key`'s landing of `branch` (bumped first if asked;
/// `reset` forgets them).
pub fn land_blocks(root: &Path, key: &str, branch: &str, bump: bool, reset: bool) -> i64 {
    let dir = common_state(root).join("land-blocks");
    let f = dir.join(short_hash(&format!("{key}\0{branch}")));
    if reset {
        let _ = std::fs::remove_file(&f);
        return 0;
    }
    let mut n = std::fs::read_to_string(&f).ok().and_then(|t| strip(&t).parse::<i64>().ok()).unwrap_or(0);
    if bump {
        n += 1;
        let _ = std::fs::create_dir(&dir);
        let _ = std::fs::write(&f, n.to_string());
    }
    n
}

/// The branch an open rebase in `top` is rebasing, or None.
pub fn rebase_branch(top: &Path) -> Option<String> {
    let gd = git_dir(top)?;
    for d in ["rebase-merge", "rebase-apply"] {
        let f = gd.join(d).join("head-name");
        if f.is_file() {
            let t = std::fs::read_to_string(&f).unwrap_or_default();
            let t = strip(&t);
            return Some(t.strip_prefix("refs/heads/").unwrap_or(t).to_string());
        }
    }
    None
}

/// The entries of a transcript, one JSON value a line. Only "\n" ends a line: JSON strings may hold the
/// other line ends `splitlines` knows (U+2028, U+2029, U+0085) as they are.
fn entries(text: &str) -> impl Iterator<Item = Py> + '_ {
    text.split('\n').filter_map(|l| pyjson::loads(l).ok())
}

/// The final reply's text: `last_assistant_message`, else the transcript's assistant text after its
/// last tool call or user entry.
pub fn last_reply(data: &Py) -> String {
    if let Some(Py::Str(t)) = data.get("last_assistant_message") {
        return t.clone();
    }
    let path = s_or_empty(data, "transcript_path");
    let Ok(text) = std::fs::read_to_string(if path.is_empty() { "." } else { &path }) else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::new();
    for e in entries(&text) {
        let kind = match e.get("type") {
            Some(Py::Str(k)) if k == "user" || k == "assistant" => k.clone(),
            _ => continue,
        };
        if kind == "user" {
            parts.clear();
            continue;
        }
        let content = e.get("message").filter(|m| m.truthy()).and_then(|m| m.get("content"));
        let blocks: Vec<Py> = match content {
            Some(Py::Str(t)) => vec![pyobj! { "type" => "text", "text" => t.as_str() }],
            Some(Py::List(l)) => l.clone(),
            _ => Vec::new(),
        };
        for b in &blocks {
            match b.get("type") {
                Some(Py::Str(t)) if t == "tool_use" => parts.clear(),
                Some(Py::Str(t)) if t == "text" => {
                    if let Some(Py::Str(x)) = b.get("text") {
                        if !strip(x).is_empty() {
                            parts.push(x.clone());
                        }
                    }
                }
                _ => {}
            }
        }
    }
    parts.join("\n\n")
}

/// The first non-blank line of the reply, `#`s and spaces stripped, cut to 72 characters: the
/// message for work nobody named.
fn first_line(data: &Py) -> Option<String> {
    let reply = last_reply(data);
    let first = splitlines(&reply)
        .into_iter()
        .find(|l| !strip(l).is_empty())
        .map(|l| strip(l.trim_matches(|c| c == '#' || c == ' ')).to_string())
        .unwrap_or_default();
    (!first.is_empty()).then(|| head(&first, 72))
}

/// `kit merge [-m MSG] [--keep] NAME` from the main checkout, over before the hook's time is: (exit code,
/// `(stderr or stdout).strip()`).
fn kit_merge(root: &Path, name: &str, message: Option<String>, keep: bool, until: Instant) -> (i32, String) {
    let opts = MergeOpts {
        branch: Some(name.to_string()),
        message,
        keep,
        cwd: Some(root.to_path_buf()),
        until: Some(until),
        ..Default::default()
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = merge(root, &opts, &mut out, &mut err);
    let pick = if err.is_empty() || code == 0 && !out.is_empty() { out } else { err };
    (code, strip(&String::from_utf8_lossy(&pick)).to_string())
}

/// What a stop hook may take: the installed hooks have 120 s, and one that is cut off says nothing.
const HOOK_TIME: Duration = Duration::from_secs(108);

/// How long a transcript may lag the stop it belongs to.
const FLUSH: Duration = Duration::from_secs(2);

/// Whose worktree an ending agent is in.
#[derive(Debug, PartialEq)]
enum Owner {
    /// Its own: what is in it is its work.
    Itself,
    /// Someone else's, who it is.
    Other(String),
    /// Nothing says.
    Unknown,
}

/// Whose worktree `top` is, for the agent (`agent_id`) or the session the event is about.
///
/// A helper without a worktree of its own ends in its parent's, so the event's cwd says nothing. What
/// does: `agent-<id>`, the name Claude Code gives the worktree it makes for an agent; and the
/// `<transcript>.meta.json` it writes beside each agent's transcript, whose `worktreePath` is there only for
/// an agent the worktree was made for (a helper's has none, or an `inheritedWorktreePath`).
///
/// A session owns the worktree it runs in, but for one made for an agent (`agent-…`, `wf_…`): there it is
/// the agent's parent, or a `claude` the agent itself started, which isn't the session that made it.
fn owner(data: &Py, top: &Path, root: &Path, subagent: bool) -> Owner {
    let name = name_of(top);
    let made_for = name.strip_prefix("agent-");
    if !subagent {
        if made_for.is_none() && !name.starts_with("wf_") {
            return Owner::Itself;
        }
        let branch = git(top, &["branch", "--show-current"]).filter(|b| !b.is_empty());
        let w = Worktree {
            path: top.to_path_buf(),
            jj: jj::is_workspace(top).then(|| jj::workspace_name(top, Some(root)).unwrap_or_else(|| name.clone())),
            branch,
            ..Default::default()
        };
        return match (owner_of(root, &w).filter(|o| !o.is_empty()), s(data, "session_id")) {
            (Some(maker), Some(me)) if maker != me => Owner::Other("the agent it was made for".into()),
            _ if made_for.is_some_and(|a| running_agents(data).contains(a)) => {
                Owner::Other(format!("agent {}, which is still running", made_for.unwrap_or_default()))
            }
            _ => Owner::Itself,
        };
    }
    let agent = s(data, "agent_id");
    if made_for.is_some() && made_for == agent.as_deref() {
        return Owner::Itself;
    }
    let meta = s(data, "transcript_path")
        .and_then(|p| std::fs::read_to_string(Path::new(&p).with_extension("meta.json")).ok())
        .and_then(|t| pyjson::loads(&t).ok())
        .filter(|m| matches!(m, Py::Obj(_)));
    if let Some(p) = meta.as_ref().and_then(|m| s(m, "worktreePath")) {
        if resolve(Path::new(&p)) == resolve(top) {
            return Owner::Itself;
        }
    }
    match (made_for, meta) {
        (Some(a), _) if agent.is_some() => Owner::Other(format!("agent {a}")),
        (_, Some(_)) => Owner::Other("the session or agent that started this helper".into()),
        _ => Owner::Unknown,
    }
}

/// The ids of the subagents still running, from Claude Code's `background_tasks`. An agent with
/// worktree isolation runs in `.worktrees/agent-<id>`.
pub fn running_agents(data: &Py) -> HashSet<String> {
    let Some(Py::List(tasks)) = data.get("background_tasks") else { return HashSet::new() };
    tasks
        .iter()
        .filter(|t| s(t, "type").as_deref() == Some("subagent") && s(t, "status").as_deref() == Some("running"))
        .filter_map(|t| s(t, "id"))
        .collect()
}

/// What an agent that isn't done is still at.
enum Going {
    /// Its own work, for all its transcript says: why.
    Working(String),
    /// Waiting: these tasks it started are running (their `background_tasks` entries).
    Tasks(Vec<Py>),
}

/// What the agent whose worktree this is is still at, or None when it is done.
///
/// A stop event alone doesn't say so. Claude Code writes a compaction summary beside an agent that is
/// still working and fires the stop hooks when that ends, with the agent's cwd; and an agent can stop to
/// wait for a background command. So its transcript decides ([`ending`]). An event
/// that names no transcript (another harness) is taken at its word.
fn unfinished(data: &Py) -> Option<Going> {
    let agent = s(data, "agent_id");
    let path = s(data, "transcript_path").filter(|p| !p.is_empty())?;
    let end = Instant::now() + FLUSH;
    let text = loop {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let late = Instant::now() >= end;
        match ending(&text) {
            Ending::Done => break text,
            Ending::Answering if late => break text,
            _ if late => {
                return Some(Going::Working("its transcript doesn't end in a final reply, so it is still working or was cut off".into()))
            }
            _ => {}
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let Some(Py::List(tasks)) = data.get("background_tasks") else { return None };
    let running = tasks.iter().filter(|t| s(t, "status").as_deref() == Some("running"));
    // Started by this agent: the list may hold the whole session's.
    let its = running.filter(|t| s(t, "id").is_some_and(|id| Some(&id) != agent.as_ref() && started(&text, &id)));
    let its: Vec<Py> = its.cloned().collect();
    (!its.is_empty()).then_some(Going::Tasks(its))
}

/// The hook's answer while `tasks`, which the agent started, run: its work in `top` stays. A session is
/// blocked for it once per hold, to hear what holds its work and what lands it: it may keep a dev server
/// running for good, and a systemMessage only the user sees. Not one with an agent among the tasks, whose
/// work isn't done, and not a subagent, which goes on by itself when what it waits for ends.
fn under_tasks(root: &Path, top: &Path, key: &str, tasks: &[Py], subagent: bool, retry: bool) -> Py {
    let name = name_of(top);
    let id = |t: &Py| s_or_empty(t, "id");
    let what = |t: &Py| s(t, "command").or_else(|| s(t, "description")).unwrap_or_default();
    let list: Vec<String> = tasks
        .iter()
        .map(|t| match what(t).split_whitespace().collect::<Vec<_>>().join(" ") {
            w if w.is_empty() => id(t),
            w => format!("{} ({})", id(t), head(&w, 80)),
        })
        .collect();
    let list = list.join(", ");
    let once = format!("{name}\0tasks");
    let agents = tasks.iter().any(|t| s(t, "type").as_deref() == Some("subagent"));
    if !subagent && !agents && !retry && land_blocks(root, key, &once, false, false) == 0 {
        land_blocks(root, key, &once, true, false);
        let stop: Vec<String> = tasks.iter().map(|t| format!("TaskStop with task_id {}", id(t))).collect();
        return block(format!(
            "kit: {name} not landed: nothing lands under a running background task, and this session's still runs: {list}. \
             If the work is finished and the task is no longer needed (a dev server, a watcher), stop it ({}) and \
             finish again: kit then lands the work. If you are waiting for it, or it has to keep running, just finish: \
             the worktree is kept, and kit lands it when you finish after the task has ended. kit says this once.",
            stop.join(", ")
        ));
    }
    let then = if subagent {
        format!("If the agent doesn't go on when that ends, {} lands it then", how_to_land(root, top))
    } else {
        "kit lands it when the session finishes a turn after that has ended".into()
    };
    note(format!("kit: {name} not landed: a background task it started is still running: {list}. Its worktree is kept. {then}."))
}

/// How a transcript ends.
#[derive(Debug, PartialEq)]
enum Ending {
    /// In a reply that calls no tool, in an answer the output schema accepted, or in another call whose result
    /// ended the turn.
    Done,
    /// In a StructuredOutput call whose result isn't written: Claude Code is ending the turn on it.
    Answering,
    /// In anything else: a call under way, its result, a refused answer, a request, an API error.
    Working,
}

/// The tool an agent with an output schema ends its work with. No reply follows it.
const ANSWER: &str = "StructuredOutput";

/// How `text`, a transcript, ends. A message with several blocks is several lines, each a block.
fn ending(text: &str) -> Ending {
    let mut calls: Vec<(String, bool)> = Vec::new(); // the last calls: (id, whether it is the answer)
    let mut results: Vec<(String, bool)> = Vec::new(); // what came back for them: (id, whether it went well)
    let mut ended = false; // whether one of those went well and ended the turn (SubagentHandback's does)
    let (mut replied, mut message) = (false, None);
    for e in entries(text) {
        let blocks = match e.get("message").and_then(|m| m.get("content")) {
            Some(Py::List(l)) => l.clone(),
            _ => Vec::new(),
        };
        let of = |kind: &str| blocks.iter().filter(|b| s(b, "type").as_deref() == Some(kind)).cloned().collect::<Vec<_>>();
        match s(&e, "type").as_deref() {
            Some("assistant") => {
                let id = e.get("message").and_then(|m| s(m, "id"));
                if !results.is_empty() || (id.is_some() && id != message) {
                    (calls, results, ended) = (Vec::new(), Vec::new(), false);
                }
                message = id;
                calls.extend(of("tool_use").iter().map(|b| (s_or_empty(b, "id"), s(b, "name").as_deref() == Some(ANSWER))));
                let stop = e.get("message").and_then(|m| s(m, "stop_reason"));
                // A limit or an API error that cut the agent off is written as a last message of its own.
                let cut_off = flag(&e, "isApiErrorMessage");
                replied = calls.is_empty() && e.get("message").is_some() && stop.as_deref() != Some("tool_use") && !cut_off;
            }
            Some("user") => {
                replied = false;
                let back = of("tool_result");
                if back.is_empty() {
                    (calls, results, ended) = (Vec::new(), Vec::new(), false); // asked for something new
                }
                ended |= e.get("toolEndsTurn") == Some(&Py::Bool(true)) && back.iter().any(|b| !flag(b, "is_error"));
                results.extend(back.iter().map(|b| (s_or_empty(b, "tool_use_id"), !flag(b, "is_error"))));
            }
            _ => {}
        }
    }
    if replied {
        return Ending::Done;
    }
    let back = |id: &str| results.iter().find(|(i, _)| i == id).map(|(_, ok)| *ok);
    let others_back = calls.iter().all(|(id, answer)| *answer || back(id).is_some());
    let answers: Vec<Option<bool>> = calls.iter().filter(|(_, answer)| *answer).map(|(id, _)| back(id)).collect();
    match answers.last() {
        _ if ended && others_back => Ending::Done,
        Some(Some(true)) if others_back => Ending::Done,
        Some(None) if others_back => Ending::Answering,
        _ => Ending::Working,
    }
}

/// Whether a tool call recorded in `text` started the background task `id` (a command or a subagent).
fn started(text: &str, id: &str) -> bool {
    text.split('\n').filter(|l| l.contains(id)).flat_map(entries).any(|e| {
        e.get("toolUseResult").is_some_and(|r| ["backgroundTaskId", "agentId"].iter().any(|k| s(r, k).as_deref() == Some(id)))
    })
}

/// Whether the worktree `top` holds anything its target lacks (when git or jj can't say, it does).
fn has_work(top: &Path, root: &Path, target: &str) -> bool {
    if top != root && jj::is_workspace(top) {
        let w = Worktree { path: top.to_path_buf(), jj: Some(name_of(top)), ..Default::default() };
        let (land_on, _) = ws_target(root, &w, target);
        jj::snapshot(top);
        return jj::try_pending(top, &land_on, "@").map_or(true, |work| !work.is_empty());
    }
    is_dirty(top) || rebase_branch(top).is_some() || integrated(root, &rev(top, "HEAD").unwrap_or_default(), target).is_none()
}

/// The command that lands the worktree `top`, whoever runs it.
fn how_to_land(root: &Path, top: &Path) -> String {
    let name = if jj::is_workspace(top) {
        jj::workspace_name(top, Some(root)).unwrap_or_else(|| name_of(top))
    } else {
        git(top, &["branch", "--show-current"]).filter(|b| !b.is_empty()).unwrap_or_else(|| name_of(top))
    };
    format!("`kit merge {name}` in {}", py_str(root))
}

/// The hook's answer to a `kit merge` that didn't land `label` (`name`'s work): block, so the agent fixes it
/// or just ends again, but not for ever; then say where the work is.
#[allow(clippy::too_many_arguments)]
fn not_landed(root: &Path, top: &Path, key: &str, name: &str, label: &str, target: &str, why: &str, fix: &str) -> Py {
    let tops = py_str(top);
    let how = how_to_land(root, top);
    if why.contains(hut_core::land::BUSY) {
        if land_blocks(root, key, &format!("{name}\0wait"), true, false) > LAND_WAITS {
            land_blocks(root, key, &format!("{name}\0wait"), false, true);
            return note(format!(
                "kit: {label} is finished but not in {target}: other landings held it up {LAND_WAITS} times. Its work is \
                 kept in {tops}; {how} lands it.\n{why}"
            ));
        }
        return block(format!(
            "kit: {label} isn't in {target} yet: another landing is under way. Nothing is wrong with the work and there is \
             nothing to change; finish again and kit retries.\n{why}"
        ));
    }
    if land_blocks(root, key, name, true, false) > LAND_BLOCKS {
        return note(format!(
            "kit: {label} still isn't in {target} (kit merge failed {LAND_BLOCKS} times). Its work is kept in {tops}; once \
             fixed, {how} lands it:\n{why}"
        ));
    }
    block(format!("kit: landing {label} in {target} failed. Fix it in {tops} {fix} again; kit retries `kit merge`.\n{why}"))
}

fn block(reason: String) -> Py {
    pyobj! { "decision" => "block", "reason" => reason }
}

fn note(msg: String) -> Py {
    pyobj! { "systemMessage" => msg }
}

/// Stop/SubagentStop for an agent worktree: its work always lands in the integration branch
/// (`target`), once the agent it was made for is done. Uncommitted changes block once for a commit with a real message; then (or when
/// clean) `kit merge` runs, removing the worktree when `remove` is set (a subagent that is done),
/// else keeping it (a session still running in it). A failed merge blocks, at most LAND_BLOCKS
/// times; one that only had to wait for other landings, LAND_WAITS times. The worktree of someone who
/// isn't done ([`owner`], [`unfinished`]) is left exactly as it is, with a note when it holds work, and
/// changes that aren't the workspace's own (`hut_core::land::held`) block once, then stay. The hook output, or None.
pub fn land_here(data: &Py, top: &Path, root: &Path, target: &str, subagent: bool) -> R<Option<Py>> {
    let until = Instant::now() + HOOK_TIME;
    let remove = subagent;
    let name = name_of(top);
    let key = s(data, "agent_id").or_else(|| s(data, "session_id")).unwrap_or_default();
    let why = match owner(data, top, root, subagent) {
        Owner::Itself => match unfinished(data) {
            Some(Going::Tasks(tasks)) => {
                let retry = flag(data, "stop_hook_active");
                return Ok(has_work(top, root, target).then(|| under_tasks(root, top, &key, &tasks, subagent, retry)));
            }
            Some(Going::Working(why)) => Some(why),
            None => {
                land_blocks(root, &key, &format!("{name}\0tasks"), false, true); // that hold is over
                None
            }
        },
        Owner::Other(who) => Some(format!("the worktree is {who}'s, and lands when that is done")),
        Owner::Unknown => Some("nothing says whether the agent that ended is the one the worktree was made for".into()),
    };
    if let Some(why) = why {
        if !has_work(top, root, target) {
            return Ok(None);
        }
        let how = how_to_land(root, top);
        return Ok(Some(note(format!("kit: {name} not landed: {why}. Its worktree is kept. If its work is finished, {how} lands it."))));
    }
    if top != root && jj::is_workspace(top) {
        return Ok(land_workspace(data, root, target, top, remove, until));
    }
    let branch = git(top, &["branch", "--show-current"]);
    let rebasing = if branch.as_deref().is_none_or(str::is_empty) { rebase_branch(top) } else { None };
    let Some(branch) = branch.filter(|b| !b.is_empty()).or_else(|| rebasing.clone()).filter(|b| !b.is_empty()) else {
        return Ok(None);
    };
    if branch == target {
        return Ok(None);
    }
    let tops = py_str(top);
    if rebasing.is_some() {
        if land_blocks(root, &key, &branch, true, false) > LAND_BLOCKS {
            return Ok(Some(note(format!("kit: {branch} still isn't in {target}: a rebase is still open in {tops}"))));
        }
        return Ok(Some(block(format!(
            "kit: a rebase of {branch} onto {target} is still open in {tops}. Resolve the conflicts, \
             `git rebase --continue` (or `git rebase --abort`), then finish again; kit lands it."
        ))));
    }
    let dirty = is_dirty(top);
    if dirty && !flag(data, "stop_hook_active") && land_blocks(root, &key, &branch, false, false) == 0 {
        land_blocks(root, &key, &branch, true, false);
        return Ok(Some(block(format!(
            "kit: {tops} has uncommitted changes. Commit them with a meaningful message (what changed \
             and why); kit then lands {branch} in {target} with `kit merge` when you finish."
        ))));
    }
    if !dirty && integrated(root, &branch, target).is_some() {
        if remove {
            remove_worktree(root, top, &mut std::io::sink());
        }
        return Ok(None);
    }
    let message = if ahead_count(root, &branch, target) == 0 { first_line(data) } else { None };
    let (code, why) = kit_merge(root, &branch, message, !remove, until);
    if code == 0 {
        land_blocks(root, &key, &branch, false, true);
        if lands_by_pr(root) {
            return Ok(Some(note(format!("kit: {why}"))));
        }
        let kept = if remove { String::new() } else { format!(" (kept {tops})") };
        return Ok(Some(note(format!("kit: landed {branch} in {target}{kept}"))));
    }
    Ok(Some(not_landed(root, top, &key, &branch, &branch, target, &why, "(resolve the conflict, commit), and finish")))
}

/// [`land_here`] for a jj workspace, on its own target (ws_target). Nothing is ever uncommitted in
/// jj, so the one block is for changes with no description; then `kit merge` lands it.
fn land_workspace(data: &Py, root: &Path, target: &str, top: &Path, remove: bool, until: Instant) -> Option<Py> {
    let name = jj::workspace_name(top, Some(root)).unwrap_or_else(|| name_of(top));
    let key = s(data, "agent_id").or_else(|| s(data, "session_id")).unwrap_or_default();
    let w = Worktree { path: top.to_path_buf(), jj: Some(name.clone()), ..Default::default() };
    let (land_on, missing) = ws_target(root, &w, target);
    jj::snapshot(top);
    let pending = jj::try_pending(top, &land_on, "@");
    let target = missing.unwrap_or_else(|| land_on.clone());
    let tops = py_str(top);
    let work = match pending {
        Ok(w) => w,
        Err(e) => {
            let how = how_to_land(root, top);
            return Some(note(format!(
                "kit: {name}@ not landed: jj can't compare it with {target} ({e}). Its worktree is kept; once that is settled, {how} lands it."
            )));
        }
    };
    if work.is_empty() {
        if remove {
            remove_worktree(root, top, &mut std::io::sink());
        }
        return None;
    }
    // A PR carries the stack as it is; a landing would squash it. An error is kit merge's to report.
    let held = if lands_by_pr(root) { None } else { hut_core::land::held(&jj::Tools, top, &name, &land_on).ok().flatten() };
    if let Some(why) = held {
        if !flag(data, "stop_hook_active") && land_blocks(root, &key, &format!("{name}\0held"), false, false) == 0 {
            land_blocks(root, &key, &format!("{name}\0held"), true, false);
            return Some(block(format!("kit: {name}@ can't land in {target}: {why}. Then finish again. If it can't be settled here, \
                 say so and finish: the worktree is kept.")));
        }
        return Some(note(format!("kit: {name}@ not landed: {why}. Its worktree is kept.")));
    }
    let unnamed: Vec<&jj::Change> = work.iter().filter(|c| c.subject.is_empty()).collect();
    if !unnamed.is_empty() && !flag(data, "stop_hook_active") && land_blocks(root, &key, &name, false, false) == 0 {
        land_blocks(root, &key, &name, true, false);
        let last = work.last().expect("work");
        let which = if unnamed.len() == 1 && unnamed[0].change == last.change && !last.empty {
            String::new()
        } else {
            let each: Vec<String> =
                unnamed.iter().map(|c| format!("`jj describe -r {} -m \"…\"`", head(&c.change, 12))).collect();
            format!(" ({})", each.join(", "))
        };
        return Some(block(format!(
            "kit: {name}@ has changes with no description. Describe them: `jj describe -m \"what changed \
             and why\"`{which}; kit then lands them in {target} with `kit merge` when you finish."
        )));
    }
    let message = if unnamed.len() == work.len() { first_line(data) } else { None };
    let (code, why) = kit_merge(root, &name, message, !remove, until);
    if code == 0 {
        land_blocks(root, &key, &name, false, true);
        if lands_by_pr(root) {
            return Some(note(format!("kit: {why}")));
        }
        let kept = if remove { String::new() } else { format!(" (kept {tops})") };
        return Some(note(format!("kit: landed {name}@ in {target}{kept}")));
    }
    Some(not_landed(root, top, &key, &name, &format!("{name}@"), &target, &why, "as below, then finish"))
}

/// The main checkout of `top`, as an error when git can't say (Python's root_of raises).
pub fn root(top: &Path) -> R<std::path::PathBuf> {
    root_of(top).ok_or_else(|| format!("RuntimeError('git rev-parse --path-format=absolute --git-common-dir: not a git repository: {}')", py_str(top)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_from_message_or_transcript() {
        let d = pyjson::loads(r#"{"last_assistant_message": "hi", "transcript_path": "/nope"}"#).unwrap();
        assert_eq!(last_reply(&d), "hi");
        let dir = std::env::temp_dir().join(format!("kit-reply-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = dir.join("t.jsonl");
        let lines = [
            r#"{"type": "user", "message": {"content": "do it"}}"#,
            r#"{"type": "assistant", "message": {"content": [{"type": "text", "text": "working"}, {"type": "tool_use"}]}}"#,
            r#"not json"#,
            r#"{"type": "assistant", "message": {"content": [{"type": "text", "text": "one"}, {"type": "text", "text": "  "}]}}"#,
            r#"{"type": "assistant", "message": {"content": "two"}}"#,
        ];
        std::fs::write(&t, lines.join("\n")).unwrap();
        let d = pyobj! { "transcript_path" => py_str(&t) };
        assert_eq!(last_reply(&d), "one\n\ntwo");
        std::fs::write(&t, lines.join("\n").replace("two", "two\u{2028}lines")).unwrap();
        assert_eq!(last_reply(&d), "one\n\ntwo\u{2028}lines");
        assert_eq!(last_reply(&pyobj! {}), "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn how_transcripts_end() {
        let call = |m: &str, id: &str, name: &str| {
            format!(r#"{{"type":"assistant","message":{{"id":"{m}","stop_reason":"tool_use","content":[{{"type":"tool_use","id":"{id}","name":"{name}"}}]}}}}"#)
        };
        let back = |id: &str, bad: bool| {
            format!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"{id}","is_error":{bad}}}]}}}}"#)
        };
        let say = |m: &str, stop: &str| {
            format!(r#"{{"type":"assistant","message":{{"id":"{m}","stop_reason":"{stop}","content":[{{"type":"text","text":"x"}}]}}}}"#)
        };
        let ask = r#"{"type":"user","message":{"content":"go"}}"#.to_string();
        let meta = r#"{"type":"attachment"}"#.to_string();
        let of = |lines: &[String]| ending(&lines.join("\n"));
        let so = "StructuredOutput";
        assert_eq!(of(&[]), Ending::Working);
        assert_eq!(of(&[ask.clone(), say("m1", "end_turn"), meta.clone()]), Ending::Done);
        assert_eq!(of(&[ask.clone(), say("m1", "tool_use")]), Ending::Working, "the text before a call");
        assert_eq!(of(&[call("m1", "a", "Bash"), back("a", false)]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", so)]), Ending::Answering);
        assert_eq!(of(&[call("m1", "a", so), meta, back("a", false)]), Ending::Done);
        assert_eq!(of(&[call("m1", "a", so), back("a", true)]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", so), back("a", true), call("m2", "b", so), back("b", false)]), Ending::Done);
        assert_eq!(of(&[call("m1", "a", so), back("a", false), ask]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", "Bash"), call("m1", "b", so)]), Ending::Working, "a call beside it is running");
        assert_eq!(of(&[call("m1", "a", "Bash"), call("m1", "b", so), back("b", false), back("a", false)]), Ending::Done);
        assert_eq!(of(&[call("m1", "a", "Bash"), say("m2", "end_turn")]), Ending::Done, "a lost result line");
        let ends = |id: &str, bad: bool| back(id, bad).replacen('{', r#"{"toolEndsTurn":true,"#, 1);
        let hand = "SubagentHandback";
        assert_eq!(of(&[call("m1", "a", hand)]), Ending::Working, "its result says whether it ended the turn");
        assert_eq!(of(&[call("m1", "a", hand), ends("a", false)]), Ending::Done);
        assert_eq!(of(&[call("m1", "a", hand), ends("a", true)]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", hand), back("a", false)]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", hand), ends("a", false), call("m2", "b", "Bash")]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", "Bash"), call("m1", "b", hand), ends("b", false)]), Ending::Working);
        assert_eq!(of(&[call("m1", "a", "Bash"), call("m1", "b", hand), ends("b", false), back("a", false)]), Ending::Done);
        for c in ['\u{2028}', '\u{2029}', '\u{85}'] {
            let raw = say("m1", "end_turn").replace(r#""x""#, &format!("\"x{c}y\""));
            assert_eq!(of(&[raw]), Ending::Done, "{c:?} ends no line");
        }
        let cut = say("m2", "stop_sequence").replacen('{', r#"{"isApiErrorMessage":true,"#, 1);
        assert_eq!(of(&[say("m1", "tool_use"), cut]), Ending::Working, "cut off by a limit");
    }

    #[test]
    fn the_first_line_names_unnamed_work() {
        let d = pyobj! { "last_assistant_message" => "\n  \n## Add the thing  \nmore" };
        assert_eq!(first_line(&d).as_deref(), Some("Add the thing"));
        let long = "x".repeat(100);
        assert_eq!(first_line(&pyobj! { "last_assistant_message" => long.as_str() }).unwrap().len(), 72);
        assert_eq!(first_line(&pyobj! { "last_assistant_message" => "" }), None);
    }

    #[test]
    fn blocks_count_bump_and_reset() {
        let dir = std::env::temp_dir().join(format!("kit-blocks-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).output().unwrap();
        assert_eq!(land_blocks(&dir, "k", "b", false, false), 0);
        assert_eq!(land_blocks(&dir, "k", "b", true, false), 1);
        assert_eq!(land_blocks(&dir, "k", "b", true, false), 2);
        assert_eq!(land_blocks(&dir, "k2", "b", false, false), 0);
        land_blocks(&dir, "k", "b", false, true);
        assert_eq!(land_blocks(&dir, "k", "b", false, false), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
