//! The merge gate Stop and SubagentStop share: an agent worktree's work lands in its target.
//!
//! Python: kit/bin/kit `LAND_BLOCKS`, `land_blocks`, `rebase_branch`, `land_here`,
//! `land_workspace`, `last_reply`.
//!
//! `kit merge` runs in-process (ws/merge.rs), from the main checkout as the Python's subprocess
//! did; only the epic flow, which ws/merge.rs leaves to the Python kit, runs `kit merge` as a
//! process.

use std::path::Path;
use std::time::Duration;

use super::common::{flag, head, s, s_or_empty, splitlines, strip, is_space, R};
use crate::core::jj;
use crate::core::kit::exe;
use crate::core::pyjson::{self, Py};
use crate::core::repo::{common_state, git_dir, is_dirty, name_of, py_str, root_of};
use crate::core::run::{git, Cmd};
use crate::core::state::short_hash;
use crate::core::worktree::{ahead_count, integrated, remove_worktree, ws_target, Worktree};
use crate::pyobj;
use crate::ws::merge::{merge, MergeOpts};

/// Blocks per session and branch before a stuck landing lets the agent finish anyway.
pub const LAND_BLOCKS: i64 = 3;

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
    for line in splitlines(&text) {
        let Ok(e) = pyjson::loads(line) else { continue };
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

/// `kit merge [-m MSG] [--keep] NAME` from the main checkout: (exit code, `(stderr or
/// stdout).strip()`).
fn kit_merge(root: &Path, name: &str, message: Option<String>, keep: bool) -> (i32, String) {
    let opts = MergeOpts {
        branch: Some(name.to_string()),
        message: message.clone(),
        keep,
        cwd: Some(root.to_path_buf()),
        ..Default::default()
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    if let Some(code) = merge(root, &opts, &mut out, &mut err) {
        let pick = if err.is_empty() { out } else { err };
        return (code, strip(&String::from_utf8_lossy(&pick)).to_string());
    }
    // The epic flow: the Python kit's (through this binary).
    let mut args: Vec<String> = vec!["merge".into()];
    if let Some(m) = message {
        args.extend(["-m".into(), m]);
    }
    if keep {
        args.push("--keep".into());
    }
    args.push(name.into());
    let o = Cmd::new(exe()).args(&args).cwd(root).timeout(Duration::from_secs(100)).output();
    (o.code, o.words().trim_matches(is_space).to_string())
}

fn block(reason: String) -> Py {
    pyobj! { "decision" => "block", "reason" => reason }
}

fn note(msg: String) -> Py {
    pyobj! { "systemMessage" => msg }
}

/// Stop/SubagentStop for an agent worktree: its work always lands in the integration branch
/// (`target`). Uncommitted changes block once for a commit with a real message; then (or when
/// clean) `kit merge` runs, removing the worktree when `remove` is set (a subagent that is done),
/// else keeping it (a session still running in it). A failed merge blocks, at most LAND_BLOCKS
/// times. The hook output, or None.
pub fn land_here(data: &Py, top: &Path, root: &Path, target: &str, remove: bool) -> R<Option<Py>> {
    if top != root && jj::is_workspace(top) {
        return Ok(land_workspace(data, root, target, top, remove));
    }
    let branch = git(top, &["branch", "--show-current"]);
    let rebasing = if branch.as_deref().is_none_or(str::is_empty) { rebase_branch(top) } else { None };
    let Some(branch) = branch.filter(|b| !b.is_empty()).or_else(|| rebasing.clone()).filter(|b| !b.is_empty()) else {
        return Ok(None);
    };
    if branch == target {
        return Ok(None);
    }
    let key = s(data, "agent_id").or_else(|| s(data, "session_id")).unwrap_or_default();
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
    let (code, why) = kit_merge(root, &branch, message, !remove);
    if code == 0 {
        land_blocks(root, &key, &branch, false, true);
        let kept = if remove { String::new() } else { format!(" (kept {tops})") };
        return Ok(Some(note(format!("kit: landed {branch} in {target}{kept}"))));
    }
    if land_blocks(root, &key, &branch, true, false) > LAND_BLOCKS {
        return Ok(Some(note(format!(
            "kit: {branch} still isn't in {target} (kit merge failed {LAND_BLOCKS} times):\n{why}"
        ))));
    }
    Ok(Some(block(format!(
        "kit: landing {branch} in {target} failed. Fix it in {tops} (resolve the conflict, commit), and \
         finish again; kit retries `kit merge`.\n{why}"
    ))))
}

/// [`land_here`] for a jj workspace, on its own target (ws_target). Nothing is ever uncommitted in
/// jj, so the one block is for changes with no description; then `kit merge` lands it.
fn land_workspace(data: &Py, root: &Path, target: &str, top: &Path, remove: bool) -> Option<Py> {
    let name = jj::workspace_name(top, Some(root)).unwrap_or_else(|| name_of(top));
    let key = s(data, "agent_id").or_else(|| s(data, "session_id")).unwrap_or_default();
    let w = Worktree { path: top.to_path_buf(), jj: Some(name.clone()), ..Default::default() };
    let (land_on, missing) = ws_target(root, &w, target);
    jj::snapshot(top);
    let work = jj::pending(top, &land_on, "@");
    let target = missing.unwrap_or_else(|| land_on.clone());
    let tops = py_str(top);
    if work.is_empty() {
        if remove {
            remove_worktree(root, top, &mut std::io::sink());
        }
        return None;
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
    let (code, why) = kit_merge(root, &name, message, !remove);
    if code == 0 {
        land_blocks(root, &key, &name, false, true);
        let kept = if remove { String::new() } else { format!(" (kept {tops})") };
        return Some(note(format!("kit: landed {name}@ in {target}{kept}")));
    }
    if land_blocks(root, &key, &name, true, false) > LAND_BLOCKS {
        return Some(note(format!("kit: {name}@ still isn't in {target} (kit merge failed {LAND_BLOCKS} times):\n{why}")));
    }
    Some(block(format!(
        "kit: landing {name}@ in {target} failed. Fix it in {tops} as below, then finish again; kit retries \
         `kit merge`.\n{why}"
    )))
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
        assert_eq!(last_reply(&pyobj! {}), "");
        let _ = std::fs::remove_dir_all(&dir);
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
