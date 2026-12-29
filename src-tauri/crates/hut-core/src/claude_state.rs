// claude_state: what the Claude Code processes on this host are doing, read
// from the CLI's own files rather than off a screen.
//
// The Sessions sidebar (ui/src/agentSessions.js) used to know an agent only
// by its pane's text: "esc to interrupt" meant working, the footer's
// progress line meant a workflow. That misses a session whose prompt is idle
// while its subagents run, and breaks whenever the CLI redraws its footer.
// The CLI keeps the same facts as JSON:
//
//   ~/.claude/sessions/<pid>.json       one per live process: sessionId,
//                                       name, status (busy/idle), kind
//                                       (interactive/bg), jobId and the
//                                       *current* cwd — it follows the
//                                       session into a worktree
//                                       status: busy, idle, shell (an idle
//                                       prompt with a background shell
//                                       running) or waiting, with what it
//                                       waits for (waitingFor)
//   ~/.claude/jobs/<jobId>/state.json   a background job's state, its
//                                       one-line detail, what it needs from
//                                       you, and its running shells
//   ~/.claude/projects/<slug>/<sessionId>.jsonl
//                                       the transcript: its last tool call
//                                       without a result is what a busy
//                                       session runs, or a waiting one asks
//   ~/.claude/projects/<slug>/<sessionId>/subagents/workflows/<wf>/
//       journal.jsonl                   a workflow's agents: a `started`
//                                       line per agent (label, phase), a
//                                       `result` line when it reports
//       agent-<id>.meta.json            that agent's worktree, if it has one
//   ~/.claude/projects/<slug>/<sessionId>/workflows/scripts/<name>-<wf>.js
//                                       the workflow's script, named for it
//
// None of these is a documented interface, so every read is forgiving: a
// file that is missing, half-written or shaped differently is skipped, and
// the sidebar falls back to the screen.
//
// Matching a pane to its session is the process tree's job: the pane's
// shell pid is an ancestor of the `claude` process, and that process's pid
// names its sessions file. A `claude agents` client (the fleet view showing
// a background job) has no file of its own; the caller matches it by the
// session name in the pane's title.
//
// Each session's directory is resolved through git: the main worktree's root
// (`repo`), and when the cwd is a linked worktree, that worktree and its
// branch — so the sidebar can file a worktree under its project.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

/// One live Claude Code process.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSession {
    pub pid: u32,
    pub session_id: String,
    pub name: Option<String>,
    /// "interactive" or "bg".
    pub kind: Option<String>,
    /// "busy", "idle", or whatever the CLI writes next.
    pub status: Option<String>,
    pub cwd: String,
    /// Milliseconds since the epoch.
    pub updated_at: Option<u64>,
    /// When the process started (ms): what ⌘⇧Y review of the session
    /// counts its changes from.
    pub started_at: Option<u64>,
    pub job_id: Option<String>,
    /// A background job's state ("working", …) and its one-line detail.
    pub job_state: Option<String>,
    pub job_detail: Option<String>,
    /// The main worktree's root of the repo the cwd is in.
    pub repo: Option<String>,
    /// The linked worktree the cwd is in (its root), if it isn't the main one.
    pub worktree: Option<String>,
    pub branch: Option<String>,
    pub workflows: Vec<Workflow>,
    /// What a waiting session waits for, as the CLI words it ("permission
    /// prompt", "input needed", "dialog open", …).
    pub waiting_for: Option<String>,
    /// A background job's own line for what it needs from you.
    pub job_needs: Option<String>,
    /// A background job's shells still running, by their command line.
    pub shells: Vec<String>,
    /// The tool call in flight — run by a busy session, asked of you by a
    /// waiting one. Read only for those two.
    pub pending: Option<Pending>,
}

/// The transcript's last tool call that has no result yet.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub tool: String,
    /// What it acts on: the command, the file, the URL, the description.
    pub target: Option<String>,
    /// A question to you (AskUserQuestion): the first one, its options, and
    /// how many more questions follow it.
    pub question: Option<String>,
    pub options: Vec<String>,
    pub more: u32,
}

/// A workflow (a Stream) the session fanned out.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: String,
    pub name: String,
    /// Milliseconds since the epoch: when its script was written.
    pub started_at: Option<u64>,
    /// The newest write anywhere in its directory.
    pub updated_at: Option<u64>,
    /// The journal recorded the run's end.
    pub finished: bool,
    pub agents: Vec<WorkflowAgent>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAgent {
    pub id: String,
    pub label: Option<String>,
    pub phase: Option<String>,
    pub done: bool,
    pub worktree: Option<String>,
}

/// The `claude` process under a pane.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PaneClaude {
    /// The pane's shell pid, as the pane listing reports it.
    pub pane_pid: u32,
    pub pid: u32,
    /// Its pid when it has a sessions file — an exact match.
    pub session_pid: Option<u32>,
    /// A `claude agents` client: it shows a background job, not itself.
    pub client: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct ClaudeState {
    pub sessions: Vec<ClaudeSession>,
    pub panes: Vec<PaneClaude>,
}

/// An unfinished workflow quiet this long is a run that died with its
/// agents; a finished one is shown this long after its last write.
const STALE_RUNNING: Duration = Duration::from_secs(20 * 60);
const SHOW_FINISHED: Duration = Duration::from_secs(5 * 60);

/// Everything under `home`'s ~/.claude, with `pane_pids` (the panes'
/// shell pids) resolved to the claude process each one runs.
pub fn claude_state(home: &Path, pane_pids: &[u32]) -> ClaudeState {
    let procs = processes();
    let root = home.join(".claude");
    let sessions = read_sessions(&root, &procs);
    let panes = match_panes(&procs, pane_pids, &sessions);
    ClaudeState { sessions, panes }
}

// --- processes -----------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Proc {
    ppid: u32,
    args: String,
}

/// pid → (ppid, args), from one `ps`. Same flags on macOS and Linux.
fn processes() -> HashMap<u32, Proc> {
    let Ok(out) = Command::new("ps").args(["-A", "-o", "pid=,ppid=,args="]).output() else {
        return HashMap::new();
    };
    parse_ps(&String::from_utf8_lossy(&out.stdout))
}

fn parse_ps(text: &str) -> HashMap<u32, Proc> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let mut it = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (it.next(), it.next()) else { continue };
        let (Ok(pid), Ok(ppid)) = (pid.parse(), ppid.parse()) else { continue };
        map.insert(pid, Proc { ppid, args: it.collect::<Vec<_>>().join(" ") });
    }
    map
}

/// The program is Claude Code: `claude …` or `/…/bin/claude …`.
fn is_claude(args: &str) -> bool {
    let prog = args.split_whitespace().next().unwrap_or("");
    prog.rsplit('/').next() == Some("claude")
}

fn is_agents_client(args: &str) -> bool {
    args.split_whitespace().skip(1).any(|a| a == "agents")
}

/// For each pane, the claude process nearest it in the tree. A subagent or
/// a nested `claude -p` under it is the pane's agent's business, not a
/// second agent in the pane.
fn match_panes(procs: &HashMap<u32, Proc>, pane_pids: &[u32], sessions: &[ClaudeSession]) -> Vec<PaneClaude> {
    let mut best: HashMap<u32, (usize, u32)> = HashMap::new(); // pane → (depth, pid)
    for (&pid, p) in procs {
        if !is_claude(&p.args) {
            continue;
        }
        let mut cur = p.ppid;
        for depth in 1..=12 {
            if pane_pids.contains(&cur) {
                let e = best.entry(cur).or_insert((depth, pid));
                if depth < e.0 {
                    *e = (depth, pid);
                }
                break;
            }
            match procs.get(&cur) {
                Some(up) if cur > 1 => cur = up.ppid,
                _ => break,
            }
        }
    }
    let mut out: Vec<PaneClaude> = best
        .into_iter()
        .map(|(pane_pid, (_, pid))| PaneClaude {
            pane_pid,
            pid,
            session_pid: sessions.iter().any(|s| s.pid == pid).then_some(pid),
            client: procs.get(&pid).is_some_and(|p| is_agents_client(&p.args)),
        })
        .collect();
    out.sort_by_key(|p| p.pane_pid);
    out
}

// --- sessions ------------------------------------------------------------------------

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Every sessions file whose process is alive. A file outlives a crashed
/// process, and pids are reused, so "alive" means the pid runs claude now.
fn read_sessions(root: &Path, procs: &HashMap<u32, Proc>) -> Vec<ClaudeSession> {
    let Ok(dir) = std::fs::read_dir(root.join("sessions")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in dir.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(v) = read_json(&path) else { continue };
        let Some(pid) = v.get("pid").and_then(Value::as_u64).map(|p| p as u32) else { continue };
        let alive = procs.get(&pid).is_some_and(|p| p.args.contains("claude"));
        if !procs.is_empty() && !alive {
            continue;
        }
        let (Some(session_id), Some(cwd)) = (str_of(&v, "sessionId"), str_of(&v, "cwd")) else { continue };
        let job_id = str_of(&v, "jobId");
        let job = job_id.as_ref().and_then(|j| read_json(&root.join("jobs").join(j).join("state.json")));
        let place = resolve_dir(&cwd);
        let status = str_of(&v, "status");
        let pending = match status.as_deref() {
            Some("busy" | "waiting") => transcript(root, &session_id).and_then(|t| pending_call(&tail(&t, TAIL_BYTES))),
            _ => None,
        };
        out.push(ClaudeSession {
            pid,
            name: str_of(&v, "name"),
            kind: str_of(&v, "kind"),
            status,
            waiting_for: str_of(&v, "waitingFor"),
            job_needs: job.as_ref().and_then(|j| str_of(j, "needs")),
            shells: job.as_ref().map(running_shells).unwrap_or_default(),
            pending,
            updated_at: v.get("updatedAt").and_then(Value::as_u64),
            started_at: v.get("startedAt").and_then(Value::as_u64),
            job_state: job.as_ref().and_then(|j| str_of(j, "state")),
            job_detail: job.as_ref().and_then(|j| str_of(j, "detail")),
            job_id,
            repo: place.repo,
            worktree: place.worktree,
            branch: place.branch,
            workflows: workflows(root, &session_id),
            session_id,
            cwd,
        });
    }
    out.sort_by_key(|s| s.pid);
    out
}

// --- workflows -----------------------------------------------------------------------

/// The session's transcript directory. Its project slug is the cwd the
/// session *started* in, which the sessions file no longer says once the
/// session moves, so look the id up across projects (a few dozen dirs).
fn session_dir(root: &Path, session_id: &str) -> Option<PathBuf> {
    std::fs::read_dir(root.join("projects"))
        .ok()?
        .flatten()
        .map(|e| e.path().join(session_id))
        .find(|p| p.is_dir())
}

/// The session's transcript, beside its directory under the same slug.
fn transcript(root: &Path, session_id: &str) -> Option<PathBuf> {
    std::fs::read_dir(root.join("projects"))
        .ok()?
        .flatten()
        .map(|e| e.path().join(format!("{session_id}.jsonl")))
        .find(|p| p.is_file())
}

/// Transcripts grow to megabytes; the call in flight is at the end.
const TAIL_BYTES: u64 = 256 * 1024;

fn tail(path: &Path, bytes: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if f.seek(SeekFrom::Start(len.saturating_sub(bytes))).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    // The first line is likely cut mid-record; parse_pending skips it.
    String::from_utf8_lossy(&buf).into_owned()
}

/// The last tool call with no result after it, from transcript lines:
/// assistant `tool_use` blocks, answered by user `tool_result` blocks.
fn pending_call(text: &str) -> Option<Pending> {
    let mut open: Vec<(String, String, Value)> = Vec::new(); // id, name, input
    for line in text.lines() {
        if !line.contains("\"tool_") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) else { continue };
        for b in blocks {
            match b.get("type").and_then(Value::as_str) {
                Some("tool_use") => {
                    if let (Some(id), Some(name)) = (str_of(b, "id"), str_of(b, "name")) {
                        open.push((id, name, b.get("input").cloned().unwrap_or(Value::Null)));
                    }
                }
                Some("tool_result") => {
                    if let Some(id) = str_of(b, "tool_use_id") {
                        open.retain(|(o, _, _)| *o != id);
                    }
                }
                _ => {}
            }
        }
    }
    let (_, tool, input) = open.pop()?;
    Some(describe_call(tool, &input))
}

pub(crate) fn describe_call(tool: String, input: &Value) -> Pending {
    let first_line = |s: String| s.lines().next().unwrap_or("").trim().to_string();
    if tool == "AskUserQuestion" {
        let qs = input.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
        let q = qs.first();
        return Pending {
            tool,
            target: None,
            question: q.and_then(|q| str_of(q, "question")),
            options: q
                .and_then(|q| q.get("options")?.as_array().cloned())
                .unwrap_or_default()
                .iter()
                .filter_map(|o| str_of(o, "label"))
                .collect(),
            more: qs.len().saturating_sub(1) as u32,
        };
    }
    let target = ["command", "file_path", "notebook_path", "url", "pattern", "description", "prompt", "query"]
        .iter()
        .find_map(|k| str_of(input, k))
        .map(first_line);
    Pending { tool, target, question: None, options: Vec::new(), more: 0 }
}

/// A job's `fan` entries that are shells with no end yet.
fn running_shells(job: &Value) -> Vec<String> {
    job.get("fan")
        .and_then(Value::as_array)
        .map(|fan| {
            fan.iter()
                .filter(|f| str_of(f, "kind").as_deref() == Some("shell") && f.get("doneAt").is_none_or(Value::is_null))
                .filter_map(|f| str_of(f, "label"))
                .collect()
        })
        .unwrap_or_default()
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn workflows(root: &Path, session_id: &str) -> Vec<Workflow> {
    let Some(dir) = session_dir(root, session_id) else { return Vec::new() };
    let Ok(runs) = std::fs::read_dir(dir.join("subagents").join("workflows")) else {
        return Vec::new();
    };
    let scripts: Vec<PathBuf> = std::fs::read_dir(dir.join("workflows").join("scripts"))
        .map(|d| d.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    let now = SystemTime::now();
    let mut out = Vec::new();
    for run in runs.flatten() {
        let path = run.path();
        let Some(id) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
        let Ok(journal) = std::fs::read_to_string(path.join("journal.jsonl")) else { continue };
        let script = scripts.iter().find(|s| {
            s.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&format!("-{id}.js")))
        });
        let name = script
            .and_then(|s| s.file_name()?.to_str()?.strip_suffix(&format!("-{id}.js")).map(str::to_string))
            .unwrap_or_else(|| id.clone());
        let started_at = script.and_then(|s| s.metadata().ok()?.modified().ok()).map(ms);
        // Agents write their transcripts as they go, so the newest file in
        // the run's directory is its heartbeat.
        let newest = std::fs::read_dir(&path)
            .map(|d| d.flatten().filter_map(|e| e.metadata().ok()?.modified().ok()).max())
            .ok()
            .flatten();
        let mut wf = parse_journal(&journal, &id, &name);
        for a in &mut wf.agents {
            a.worktree = read_json(&path.join(format!("agent-{}.meta.json", a.id))).and_then(|m| str_of(&m, "worktreePath"));
        }
        wf.started_at = started_at;
        wf.updated_at = newest.map(ms);
        let quiet = newest.and_then(|t| now.duration_since(t).ok()).unwrap_or(Duration::MAX);
        let running = !wf.finished && (wf.agents.is_empty() || wf.agents.iter().any(|a| !a.done));
        if (running && quiet < STALE_RUNNING) || (!running && quiet < SHOW_FINISHED) {
            out.push(wf);
        }
    }
    out.sort_by_key(|w| w.started_at);
    out
}

/// The agents a journal records, in start order. Lines it doesn't know are
/// skipped; any of the end-of-run spellings marks the run finished.
fn parse_journal(text: &str, id: &str, name: &str) -> Workflow {
    let mut agents: Vec<WorkflowAgent> = Vec::new();
    let mut finished = false;
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let agent_id = str_of(&v, "agentId");
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "started" => {
                if let Some(aid) = agent_id {
                    if !agents.iter().any(|a| a.id == aid) {
                        agents.push(WorkflowAgent {
                            id: aid,
                            label: str_of(&v, "label"),
                            phase: str_of(&v, "phase"),
                            done: false,
                            worktree: None,
                        });
                    }
                }
            }
            "result" | "error" | "failed" | "cancelled" => {
                if let Some(a) = agent_id.and_then(|aid| agents.iter_mut().find(|a| a.id == aid)) {
                    a.done = true;
                }
            }
            "finished" | "completed" | "done" | "stopped" | "returned" => finished = true,
            _ => {}
        }
    }
    Workflow { id: id.into(), name: name.into(), started_at: None, updated_at: None, finished, agents }
}

// --- directories ---------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq)]
struct Place {
    repo: Option<String>,
    worktree: Option<String>,
    branch: Option<String>,
}

/// A cwd's repo, worktree and branch, from one `git rev-parse`. Cached for
/// a while: the sidebar asks every few seconds and a session's directory
/// rarely changes between asks. A jj workspace's detached HEAD is named by
/// `vcs::detached_label` (your branch, else the workspace, else main).
fn resolve_dir(cwd: &str) -> Place {
    static CACHE: Mutex<Option<HashMap<String, (Instant, Place)>>> = Mutex::new(None);
    const TTL: Duration = Duration::from_secs(30);
    if let Some((at, p)) = CACHE.lock().ok().and_then(|c| c.as_ref()?.get(cwd).cloned()) {
        if at.elapsed() < TTL {
            return p;
        }
    }
    let mut place = Command::new("git")
        .args(["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_rev_parse(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();
    if place.branch.is_none() && place.repo.is_some() {
        place.branch = crate::vcs::detached_label(Path::new(cwd));
    }
    if let Ok(mut c) = CACHE.lock() {
        c.get_or_insert_with(HashMap::new).insert(cwd.to_string(), (Instant::now(), place.clone()));
    }
    place
}

/// `--git-common-dir`, `--show-toplevel`, `--abbrev-ref HEAD`, one a line.
/// The common dir is the main worktree's `.git`, so its parent is the repo;
/// a toplevel anywhere else is a linked worktree.
fn parse_rev_parse(out: &str) -> Place {
    let mut lines = out.lines().map(str::trim);
    let (Some(common), Some(top)) = (lines.next(), lines.next()) else { return Place::default() };
    let branch = lines.next().filter(|b| !b.is_empty() && *b != "HEAD").map(str::to_string);
    let common = Path::new(common);
    let repo = if common.file_name().and_then(|n| n.to_str()) == Some(".git") {
        common.parent().map(|p| p.to_string_lossy().into_owned())
    } else {
        // A bare repo's worktrees: the toplevel is all there is to name.
        Some(top.to_string())
    };
    let worktree = (repo.as_deref() != Some(top)).then(|| top.to_string());
    Place { repo, worktree, branch }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_jj_workspaces_agent_is_on_its_bookmark_not_detached() {
        let Some(d) = crate::vcs::fixture::colocated("claude-state") else { return };
        crate::vcs::fixture::jj_in(&d, &["bookmark", "create", "feat", "-r", "@-"]);
        let place = resolve_dir(&d.to_string_lossy());
        assert!(place.repo.is_some(), "{place:?}");
        assert_eq!(place.branch.as_deref(), Some("feat"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn ps_lines_parse_and_claude_is_the_program_not_an_argument() {
        let p = parse_ps("  10     1 -zsh\n  11    10 /Users/h/.local/bin/claude agents --x\n 12 10 vim claude.md\nbad\n");
        assert_eq!(p.len(), 3);
        assert!(is_claude(&p[&11].args));
        assert!(is_agents_client(&p[&11].args));
        assert!(!is_claude(&p[&12].args));
        assert!(is_claude("claude --dangerously-skip-permissions"));
        assert!(!is_agents_client("claude --resume agents-notes"));
    }

    #[test]
    fn a_pane_gets_its_nearest_claude_and_an_exact_session_when_it_has_a_file() {
        let procs = parse_ps(
            "100 1 -zsh\n101 100 claude --x\n102 101 claude -p sub\n200 1 -zsh\n201 200 claude agents\n300 1 -zsh\n301 300 vim\n",
        );
        let s = |pid| ClaudeSession {
            pid,
            session_id: "s".into(),
            name: None,
            kind: None,
            status: None,
            cwd: "/".into(),
            updated_at: None,
            started_at: None,
            job_id: None,
            job_state: None,
            job_detail: None,
            repo: None,
            worktree: None,
            branch: None,
            workflows: vec![],
            waiting_for: None,
            job_needs: None,
            shells: vec![],
            pending: None,
        };
        let panes = match_panes(&procs, &[100, 200, 300], &[s(101)]);
        assert_eq!(
            panes,
            vec![
                PaneClaude { pane_pid: 100, pid: 101, session_pid: Some(101), client: false },
                PaneClaude { pane_pid: 200, pid: 201, session_pid: None, client: true },
            ]
        );
    }

    #[test]
    fn a_journal_counts_started_and_reported_agents() {
        let j = r#"{"type":"launched"}
{"type":"started","agentId":"a1","label":"stream-a","phase":"Streams"}
{"type":"started","agentId":"a2","label":"stream-b","phase":"Streams"}
not json
{"type":"result","agentId":"a2","result":"ok"}
"#;
        let w = parse_journal(j, "wf_1", "audit");
        assert!(!w.finished);
        assert_eq!(w.agents.len(), 2);
        assert_eq!((w.agents[0].label.as_deref(), w.agents[0].done), (Some("stream-a"), false));
        assert!(w.agents[1].done);
        assert!(parse_journal("{\"type\":\"completed\"}", "w", "n").finished);
    }

    #[test]
    fn the_call_in_flight_is_the_last_tool_use_without_a_result() {
        let t = concat!(
            "{\"broken line, cut by the tail\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls\nmore"}}]}}"#, "\n",
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"x"},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"desktop/scripts/build.sh --install\n# more"}}]}}"#, "\n",
        );
        let p = pending_call(t).unwrap();
        assert_eq!((p.tool.as_str(), p.target.as_deref()), ("Bash", Some("desktop/scripts/build.sh --install")));
        let ask = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q","name":"AskUserQuestion","input":{"questions":[{"question":"How far should the release go?","options":[{"label":"TestFlight + spaces"},{"label":"Build only"}]},{"question":"Push main?","options":[]}]}}]}}"#;
        let p = pending_call(ask).unwrap();
        assert_eq!(p.question.as_deref(), Some("How far should the release go?"));
        assert_eq!(p.options, vec!["TestFlight + spaces", "Build only"]);
        assert_eq!(p.more, 1);
        let answered = format!("{ask}\n{}", r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q"}]}}"#);
        assert_eq!(pending_call(&answered), None);
    }

    #[test]
    fn a_jobs_running_shells_are_the_fan_entries_without_an_end() {
        let job: Value = serde_json::from_str(
            r#"{"fan":[{"kind":"shell","label":"build.sh"},{"kind":"shell","label":"old","doneAt":5},{"kind":"workflow","label":"stream-a"}]}"#,
        )
        .unwrap();
        assert_eq!(running_shells(&job), vec!["build.sh"]);
    }

    #[test]
    fn rev_parse_names_the_repo_and_a_linked_worktree() {
        let main = parse_rev_parse("/r/app/.git\n/r/app\nmain\n");
        assert_eq!(main, Place { repo: Some("/r/app".into()), worktree: None, branch: Some("main".into()) });
        let wt = parse_rev_parse("/r/app/.git\n/r/app/.claude/worktrees/fix\nfix-branch\n");
        assert_eq!(wt.repo.as_deref(), Some("/r/app"));
        assert_eq!(wt.worktree.as_deref(), Some("/r/app/.claude/worktrees/fix"));
        assert_eq!(parse_rev_parse("/r/app/.git\n/r/app\nHEAD\n").branch, None);
    }

    #[test]
    fn sessions_and_workflows_read_from_a_claude_dir() {
        let tmp = std::env::temp_dir().join(format!("hut-claude-state-{}", std::process::id()));
        let root = tmp.join(".claude");
        let sid = "abc-123";
        let run = root.join("projects/-x/").join(sid).join("subagents/workflows/wf_9");
        std::fs::create_dir_all(&run).unwrap();
        std::fs::create_dir_all(root.join("projects/-x").join(sid).join("workflows/scripts")).unwrap();
        std::fs::write(root.join("projects/-x").join(sid).join("workflows/scripts/audit-streams-wf_9.js"), "").unwrap();
        std::fs::write(
            run.join("journal.jsonl"),
            "{\"type\":\"started\",\"agentId\":\"a1\",\"label\":\"stream-a\"}\n",
        )
        .unwrap();
        std::fs::write(run.join("agent-a1.meta.json"), r#"{"worktreePath":"/r/app/.worktrees/a"}"#).unwrap();
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        std::fs::create_dir_all(root.join("jobs/j1")).unwrap();
        std::fs::write(root.join("jobs/j1/state.json"), r#"{"state":"working","detail":"1 stream running"}"#).unwrap();
        std::fs::write(
            root.join("sessions/4242.json"),
            format!(r#"{{"pid":4242,"sessionId":"{sid}","cwd":"/nowhere","name":"ed","kind":"bg","status":"busy","jobId":"j1"}}"#),
        )
        .unwrap();
        // A file whose process is gone is skipped.
        std::fs::write(root.join("sessions/4243.json"), r#"{"pid":4243,"sessionId":"x","cwd":"/"}"#).unwrap();
        let procs = parse_ps("4242 1 claude bg-spare\n");
        let got = read_sessions(&root, &procs);
        std::fs::remove_dir_all(&tmp).ok();
        assert_eq!(got.len(), 1);
        let s = &got[0];
        assert_eq!((s.name.as_deref(), s.status.as_deref(), s.job_detail.as_deref()), (Some("ed"), Some("busy"), Some("1 stream running")));
        assert_eq!(s.workflows.len(), 1);
        assert_eq!(s.workflows[0].name, "audit-streams");
        assert_eq!(s.workflows[0].agents[0].worktree.as_deref(), Some("/r/app/.worktrees/a"));
    }
}
