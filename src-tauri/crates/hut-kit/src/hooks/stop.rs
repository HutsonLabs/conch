//! `kit hook stop`: Stop. The merge gate, then the reply length cap.
//!
//! Python: kit/bin/kit:hook_stop, `RESPONSE_DEFAULTS`, `response_limits`, `cap_reply`.
//!
//! A session running in an agent worktree lands it (hooks/land.rs, worktree kept). Worktrees the
//! session created and isn't in (its subagents') block once while their work is missing from their
//! target: SubagentStop lands them when each agent finishes; `stop_hook_active` lets the retry
//! through as a notice, so it can't loop. A worktree whose agent is still running
//! (`background_tasks`) is skipped, and work left as it was when the session was last told of it
//! is not brought up again. Then the session is marked idle, and a final reply over
//! the limits is saved whole to `<main checkout>/.responses/` (blocking once so the agent replies
//! again in short).
//!
//! Runs on every stop, so git is asked only what the answer needs: the integration branch only
//! when a worktree is in play, `git worktree list` only when the repo has linked worktrees, and
//! the sessions that own them in one `git config` read.

use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::common::{cwd, emit, flag, run_hook, s, s_or_empty, splitlines, strip, toml_truthy, R};
use super::land::{land_here, last_reply, root};
use crate::core::integration::integration;
use crate::core::pyjson::Py;
use crate::core::repo::{common_dir, is_agent_worktree, is_dirty, py_str, resolve, toplevel};
use crate::core::run::run_git;
use crate::core::state::{session_file, set_activity, short_hash, user_config};
use crate::core::worktree::{ahead_count, integrated, jj_unlanded, worktrees, ws_target, Worktree};
use crate::pyobj;
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("stop", hook)
}

/// Whether the repo has linked worktrees at all (`<common dir>/worktrees/` holds one).
fn has_linked_worktrees(root: &Path) -> bool {
    common_dir(root)
        .and_then(|d| std::fs::read_dir(d.join("worktrees")).ok())
        .is_some_and(|mut rd| rd.next().is_some())
}

/// The sessions that created worktrees: (`branch` or `devkitworkspace`, name) → session, from
/// `branch.<b>.claudeSession` and `devkitWorkspace.<name>.claudeSession` (the last value wins, as
/// `git config KEY` reads it).
fn owners(root: &Path) -> HashMap<(String, String), String> {
    let o = run_git(root, &["config", "-z", "--get-regexp", r"^(branch|devkitworkspace)\..*\.claudesession$"]);
    let mut out = HashMap::new();
    for rec in o.stdout.split('\0').filter(|r| !r.is_empty()) {
        let (key, val) = rec.split_once('\n').unwrap_or((rec, ""));
        let Some(rest) = key.strip_suffix(".claudesession") else { continue };
        let Some((section, sub)) = rest.split_once('.') else { continue };
        out.insert((section.to_string(), sub.to_string()), val.to_string());
    }
    out
}

/// The ids of the subagents still running, from Claude Code's `background_tasks`. An agent with
/// worktree isolation runs in `.worktrees/agent-<id>`.
fn running_agents(data: &Py) -> HashSet<String> {
    let Some(Py::List(tasks)) = data.get("background_tasks") else { return HashSet::new() };
    tasks
        .iter()
        .filter(|t| s(t, "type").as_deref() == Some("subagent") && s(t, "status").as_deref() == Some("running"))
        .filter_map(|t| s(t, "id"))
        .collect()
}

/// What a worktree's unlanded work looks like now, to tell whether it changed since.
fn work_state(path: &Path) -> String {
    let head = run_git(path, &["rev-parse", "HEAD"]).stdout;
    let status = run_git(path, &["status", "--porcelain"]).stdout;
    short_hash(&format!("{}\n{head}{status}", py_str(path)))
}

/// Whether the session was already told of all this work (`states`); remembers it as told.
fn told(root: &Path, session: &str, states: &[String]) -> bool {
    if session.is_empty() {
        return false;
    }
    let f = session_file(root, session).with_extension("stop");
    let before = std::fs::read_to_string(&f).unwrap_or_default();
    let known = states.iter().all(|s| before.lines().any(|l| l == s));
    if !known {
        let _ = std::fs::write(&f, states.join("\n") + "\n");
    }
    known
}

fn hook(data: &Py) -> R<()> {
    let cwd: PathBuf = s(data, "cwd")
        .or_else(|| std::env::var("CLAUDE_PROJECT_DIR").ok().filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd(data));
    let session = s_or_empty(data, "session_id");
    let Some(top) = toplevel(&cwd) else { return Ok(()) };
    let root = root(&top)?;
    let target_cell: OnceCell<String> = OnceCell::new();
    let target = || target_cell.get_or_init(|| integration(&root)).clone();
    let here = resolve(&cwd);
    let mut notes: Vec<String> = Vec::new();
    if top != root && is_agent_worktree(&root, &top) {
        let out = land_here(data, &top, &root, &target(), false)?;
        if let Some(out) = out {
            if out.get("decision").is_some_and(|d| *d == Py::from("block")) {
                emit(&out);
                return Ok(());
            }
            if let Some(Py::Str(m)) = out.get("systemMessage") {
                notes.push(m.clone());
            }
        }
    }
    // onto: the targets of the worktrees listed (a workspace's may be a feature bookmark).
    let mut pending: Vec<String> = Vec::new();
    let mut states: Vec<String> = Vec::new();
    let running = running_agents(data);
    let mut onto: BTreeSet<String> = BTreeSet::new();
    if has_linked_worktrees(&root) {
        let owned: OnceCell<HashMap<(String, String), String>> = OnceCell::new();
        let owner_of = |w: &Worktree| -> Option<String> {
            let map = owned.get_or_init(|| owners(&root));
            match (&w.jj, &w.branch) {
                (Some(name), _) => map.get(&("devkitworkspace".into(), name.clone())).cloned(),
                (None, Some(b)) => map.get(&("branch".into(), b.clone())).cloned(),
                (None, None) => None,
            }
        };
        for w in worktrees(&root) {
            let path = &w.path;
            if (w.branch.is_none() && w.jj.is_none()) || !is_agent_worktree(&root, path) || !path.is_dir() || *path == top {
                continue;
            }
            let agent = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_prefix("agent-"));
            if agent.is_some_and(|a| running.contains(a)) {
                continue;
            }
            if !(here.starts_with(path) || (!session.is_empty() && owner_of(&w).as_deref() == Some(session.as_str()))) {
                continue;
            }
            let t = target();
            let (why, its) = if w.jj.is_some() {
                let resolved = ws_target(&root, &w, &t);
                let its = resolved.1.clone().unwrap_or_else(|| resolved.0.clone());
                (jj_unlanded(&root, &w, &t, Some(resolved)), its)
            } else {
                let branch = w.branch.clone().unwrap_or_default();
                let mut why = Vec::new();
                if is_dirty(path) {
                    why.push("uncommitted changes".to_string());
                }
                if integrated(&root, &branch, &t).is_none() {
                    why.push(format!("{} commit(s) not in {t}", ahead_count(&root, &branch, &t)));
                }
                (why, t.clone())
            };
            if !why.is_empty() {
                let label = w.branch.clone().unwrap_or_else(|| format!("{}@", w.jj.clone().unwrap_or_default()));
                pending.push(format!("  {label} ({}) at {}", why.join(", "), py_str(path)));
                onto.insert(its);
                states.push(work_state(path));
            }
        }
    }
    let retry = flag(data, "stop_hook_active");
    if !pending.is_empty() && !retry && told(&root, &session, &states) {
        pending.clear();
    }
    // What the messages name (only built when something is pending).
    let where_ = || if onto.is_empty() { target() } else { onto.iter().cloned().collect::<Vec<_>>().join(", ") };
    if !pending.is_empty() && !retry {
        let where_ = where_();
        let lands = if onto.len() < 2 { where_.as_str() } else { "its target" };
        emit(&pyobj! { "decision" => "block", "reason" => format!(
            "kit: your worktree work isn't in {where_} yet. Each worktree subagent's work lands in \
             {lands} (and its worktree goes) when the agent finishes; otherwise commit, then run `kit merge` in the \
             worktree — or, if the work isn't finished (waiting on the user, or its agents are still \
             running), say so in one line and stop:\n{}", pending.join("\n")) });
        return Ok(());
    }
    set_activity(&top, "idle", Some(&session)).map_err(|e| e.to_string())?;
    if !pending.is_empty() {
        notes.push(format!("Worktree work not yet in {}:\n{}", where_(), pending.join("\n")));
    }
    if let Some(out) = cap_reply(data, &root) {
        if out.get("decision").is_some() {
            emit(&out);
            return Ok(());
        }
        if let Some(Py::Str(m)) = out.get("systemMessage") {
            notes.push(m.clone());
        }
    }
    if !notes.is_empty() {
        emit(&pyobj! { "systemMessage" => notes.join("\n") });
    }
    Ok(())
}

// ---------- reply length cap ----------

/// (enabled, max_lines, max_chars): the defaults (on, 40, 4000), then
/// ~/.config/devkit/responses.toml, then `$KIT_RESPONSE_MAX_LINES` / `_CHARS`. None where the
/// Python would raise (a value `int()` can't take): no cap.
pub fn response_limits() -> Option<(bool, i64, i64)> {
    let cfg = user_config("responses.toml");
    let enabled = match cfg.get("enabled") {
        None => true,
        Some(v) => toml_truthy(v),
    };
    let mut lines = cfg.get("max_lines").map_or(Some(40), toml_int);
    let mut chars = cfg.get("max_chars").map_or(Some(4000), toml_int);
    for (slot, env) in [(&mut lines, "KIT_RESPONSE_MAX_LINES"), (&mut chars, "KIT_RESPONSE_MAX_CHARS")] {
        let v = std::env::var(env).unwrap_or_default();
        let t = strip(&v);
        if !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()) {
            *slot = t.parse().ok();
        }
    }
    if !enabled {
        return Some((false, 0, 0));
    }
    Some((true, lines?, chars?))
}

/// `int(v)`.
fn toml_int(v: &toml::Value) -> Option<i64> {
    match v {
        toml::Value::Integer(n) => Some(*n),
        toml::Value::Float(f) if f.is_finite() => Some(f.trunc() as i64),
        toml::Value::Boolean(b) => Some(*b as i64),
        toml::Value::String(s) => strip(s).replace('_', "").parse().ok(),
        _ => None,
    }
}

/// `time.strftime('%Y%m%d-%H%M%S')`, local time.
fn local_stamp() -> String {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as libc::time_t);
    // SAFETY: localtime_r fills the tm we own.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm) };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

/// A final reply over the limits is saved whole to `<root>/.responses/<time>-<session>.md`; the
/// first time, the hook blocks so the agent replies again in short with the path. The hook output,
/// or None when the reply fits (or anything fails: the cap is a courtesy).
pub fn cap_reply(data: &Py, root: &Path) -> Option<Py> {
    let (enabled, max_lines, max_chars) = response_limits()?;
    if !enabled {
        return None;
    }
    let reply = last_reply(data);
    let text = strip(&reply);
    let (lines, chars) = (splitlines(text).len() as i64, text.chars().count() as i64);
    if lines <= max_lines && chars <= max_chars {
        return None;
    }
    let d = root.join(".responses");
    if let Err(e) = std::fs::create_dir(&d) {
        if !d.is_dir() || e.kind() != std::io::ErrorKind::AlreadyExists {
            return None;
        }
    }
    let ignore = d.join(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, "*\n").ok()?;
    }
    let session = s(data, "session_id").unwrap_or_else(|| "session".into());
    let stem = format!("{}-{}", local_stamp(), super::common::head(&session, 8));
    let mut path = d.join(format!("{stem}.md"));
    let mut n = 1;
    while path.exists() {
        n += 1;
        path = d.join(format!("{stem}-{n}.md"));
    }
    std::fs::write(&path, format!("{text}\n")).ok()?;
    let over = if lines > max_lines {
        format!("{lines} lines (limit {max_lines})")
    } else {
        format!("{chars} characters (limit {max_chars})")
    };
    let p = py_str(&path);
    if flag(data, "stop_hook_active") {
        return Some(pyobj! { "systemMessage" => format!("kit: that reply was {over}; it's saved in full at {p}") });
    }
    Some(pyobj! { "decision" => "block", "reason" => format!(
        "kit: your reply was {over}; it's saved in full at {p}. Reply again in at most {max_lines} \
         lines: the outcome, anything the user must act on, and the path {p}. Don't repeat the content.") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toml_values_as_int_reads_them() {
        assert_eq!(toml_int(&toml::Value::Integer(7)), Some(7));
        assert_eq!(toml_int(&toml::Value::Float(7.9)), Some(7));
        assert_eq!(toml_int(&toml::Value::String(" 12 ".into())), Some(12));
        assert_eq!(toml_int(&toml::Value::String("x".into())), None);
        assert!(!toml_truthy(&toml::Value::Boolean(false)) && toml_truthy(&toml::Value::Integer(2)));
    }

    #[test]
    fn stamp_shape() {
        let s = local_stamp();
        assert_eq!(s.len(), 15);
        assert_eq!(&s[8..9], "-");
    }

    #[test]
    fn owners_from_config() {
        let dir = std::env::temp_dir().join(format!("kit-owners-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let g = |args: &[&str]| std::process::Command::new("git").args(args).current_dir(&dir).output().unwrap();
        g(&["init", "-q"]);
        g(&["config", "branch.worktree-Feat.claudeSession", "s1"]);
        g(&["config", "devkitWorkspace.a.claudeSession", "s2"]);
        let o = owners(&dir);
        assert_eq!(o.get(&("branch".into(), "worktree-Feat".into())).map(String::as_str), Some("s1"));
        assert_eq!(o.get(&("devkitworkspace".into(), "a".into())).map(String::as_str), Some("s2"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
