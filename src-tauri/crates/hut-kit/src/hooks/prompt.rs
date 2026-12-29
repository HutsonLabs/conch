//! `kit hook prompt`: UserPromptSubmit. What changed among the repo's other sessions, a duplicate
//! of this prompt sent to another session, a hint at the kit command for a chore; then the
//! worktree is marked working. Plain stdout is added to the prompt's context.
//!
//! Python: kit/bin/kit:hook_prompt, duplicate_prompt (DUP_WINDOW, DUP_KEEP, DUP_MIN), INTENTS,
//! intent_hint.

use std::fs::File;
use std::os::fd::AsRawFd;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use sha2::{Digest, Sha256};

use super::common::{cwd, is_space, run_hook_spread, s_or_empty, toml_str, toml_truthy, R};
use super::session_start::context_lines;
use crate::core::pyjson::{self, Py};
use crate::core::repo::{name_of, py_str, root_of, toplevel};
use crate::core::state::{now, set_activity, user_config, user_state};
use crate::pyobj;
use crate::Outcome;

/// Seconds: the same request sent to two sessions within this is probably a mistake.
pub const DUP_WINDOW: f64 = 180.0;
/// Prompts kept in the log.
pub const DUP_KEEP: usize = 200;
/// Shorter prompts (normalized) are never flagged.
pub const DUP_MIN: usize = 20;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook_spread("prompt", hook)
}

fn hook(data: &Py) -> R<()> {
    let mut data = data.clone();
    data.set("hook_event_name", "UserPromptSubmit");
    let top = toplevel(&cwd(&data));
    let mut lines = match &top {
        Some(t) => context_lines(&data, t),
        None => Vec::new(),
    };
    let prompt = s_or_empty(&data, "prompt");
    let session = s_or_empty(&data, "session_id");
    lines.extend(duplicate_prompt(&prompt, &session, top.as_deref()));
    lines.extend(intent_hint(&prompt));
    if !lines.is_empty() {
        println!("{}", lines.join("\n"));
    }
    if let Some(t) = &top {
        set_activity(t, "working", Some(&session)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// `" ".join(prompt.lower().split())`.
fn normalize(prompt: &str) -> String {
    prompt.to_lowercase().split(is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

fn num(v: Option<&Py>) -> Option<f64> {
    match v {
        Some(Py::Int(n)) => Some(*n as f64),
        Some(Py::Float(f)) => Some(*f),
        Some(Py::Bool(b)) => Some(*b as i64 as f64),
        _ => None,
    }
}

/// The same prompt (normalized) sent from another session in the last DUP_WINDOW seconds: a line
/// saying where, else None. Every prompt is logged (hash only) to a user-level, file-locked jsonl.
pub fn duplicate_prompt(prompt: &str, session: &str, top: Option<&Path>) -> Option<String> {
    duplicate_prompt_in(&user_state(), prompt, session, top)
}

/// [`duplicate_prompt`] with the log in `d`.
fn duplicate_prompt_in(d: &Path, prompt: &str, session: &str, top: Option<&Path>) -> Option<String> {
    let norm = normalize(prompt);
    if norm.chars().count() < DUP_MIN {
        return None;
    }
    let h: String = Sha256::digest(norm.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let t = now();
    let f = d.join("prompts.jsonl");
    let lock = File::create(d.join("prompts.lock")).ok()?;
    // SAFETY: flock on a descriptor we own; released when `lock` closes.
    unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) };
    let mut recs: Vec<Py> = std::fs::read_to_string(&f)
        .map(|text| super::common::splitlines(&text).into_iter().filter_map(|l| pyjson::loads(l).ok()).collect())
        .unwrap_or_default();
    if recs.iter().any(|r| !matches!(r, Py::Obj(_))) {
        return None; // Python: AttributeError on .get, the log left as it is
    }
    let hit = recs
        .iter()
        .rev()
        .find(|r| {
            r.get("h") == Some(&Py::from(h.as_str()))
                && r.get("session") != Some(&Py::from(session))
                && t - num(r.get("t")).unwrap_or(0.0) < DUP_WINDOW
        })
        .cloned();
    let repo = top.and_then(root_of).map(|r| py_str(&r)).unwrap_or_default();
    recs.push(pyobj! { "h" => h.as_str(), "session" => session, "repo" => repo, "t" => t });
    let skip = recs.len().saturating_sub(DUP_KEEP);
    let body: String = recs[skip..].iter().map(|r| pyjson::dumps(r) + "\n").collect();
    let tmp = f.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, body).ok()?;
    std::fs::rename(&tmp, &f).ok()?;
    drop(lock);
    let hit = hit?;
    let repo = match hit.get("repo") {
        Some(Py::Str(r)) if !r.is_empty() => name_of(Path::new(r)),
        _ => "another directory".into(),
    };
    let Some(Py::Str(who)) = hit.get("session") else { return None };
    let who: String = who.chars().take(8).collect();
    let who = if who.is_empty() { "?".to_string() } else { who };
    let ago = (t - num(hit.get("t"))?) as i64;
    Some(format!(
        "This exact request was also sent to session {who} in {repo} {ago}s ago; check `kit list` / coordinate before duplicating work."
    ))
}

/// (pattern, hint); the first that matches wins.
static INTENTS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (
            r"\b(cut|make|do|build|create|publish|tag)\s+(a\s+|the\s+)?(new\s+)?release\b|\bship\s+it\b|\brelease\s+(it\s+|this\s+)?now\b|\bbuild\s+and\s+release\b|\bnew\s+release\b",
            "Use `kit release` — it runs the repo's release, waits for Spaces, sets :latest and deploys devices; don't hand-roll it or poll with sleep.",
        ),
        (
            r"\b(clean\s*up|cleanup|purge|prune|delete|remove)\b[^.?!\n]{0,40}\b(branch(es)?|worktrees?|workspaces?)\b|\bmerge\s+and\s+(purge|prune|clean)",
            "Use `kit tidy --land` (`--dry-run` first if unsure).",
        ),
        (
            r"\bpush\b[^.?!\n]{0,20}\bto\s+(main|origin)\b|\b(get|bring)\s+main\s+up\s+to\s+date\b|\bmain\s+and\s+origin\b|\bsync\s+(main|with\s+origin)\b",
            "`kit push` pushes the integration branch from any workspace; `kit tidy` syncs main with origin.",
        ),
        (
            r"\binstall\b[^.?!\n]{0,40}\b(on|to|onto)\s+(my\s+|the\s+)?(apple\s*tv|tv|iphone|ipad|phone|watch|mac|laptop)\b",
            "`kit deploy TARGET` installs a build on a device or Mac ([[device]]); `kit host NAME` for a machine's address.",
        ),
    ]
    .into_iter()
    .map(|(p, h)| (Regex::new(p).expect("intent pattern"), h))
    .collect()
});

/// A hint at the kit command for a chore the prompt asks for, else None.
pub fn intent_hint(prompt: &str) -> Option<String> {
    let text = prompt.to_lowercase();
    for (re, hint) in INTENTS.iter() {
        if re.is_match(&text) {
            return Some(hint.to_string());
        }
    }
    hosts_hint(&text, &user_config("hosts.toml"))
}

/// The hint for copying or installing to a machine hosts.toml names (or an alias of one).
fn hosts_hint(text: &str, cfg: &toml::Table) -> Option<String> {
    let empty = toml::Table::new();
    let hosts = match cfg.get("host") {
        None => &empty,
        Some(toml::Value::Table(t)) => t,
        Some(v) if !toml_truthy(v) => &empty,
        Some(_) => return None, // Python: .items() on a non-dict fails
    };
    let mut names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for (name, h) in hosts {
        names.insert(name.to_lowercase());
        let aliases = match h {
            toml::Value::Table(t) => t.get("aliases"),
            v if !toml_truthy(v) => None,
            _ => return None, // Python: .get on a non-dict fails
        };
        match aliases {
            None => {}
            Some(toml::Value::Array(a)) => names.extend(a.iter().map(|x| toml_str(x).to_lowercase())),
            Some(toml::Value::String(s)) => names.extend(s.chars().map(|c| c.to_lowercase().collect::<String>())),
            Some(toml::Value::Table(t)) => names.extend(t.keys().map(|k| k.to_lowercase())),
            Some(_) => return None,
        }
    }
    if names.is_empty() {
        return None;
    }
    let alts: Vec<String> = names.iter().map(|n| regex::escape(n)).collect();
    let re = Regex::new(&format!(
        r"\b(copy|scp|rsync|send|install|deploy)\b[^.?!\n]{{0,60}}\b(to|on|onto)\s+(my\s+|the\s+)?({})\b",
        alts.join("|")
    ))
    .ok()?;
    re.is_match(text)
        .then(|| "`kit deploy TARGET` / `kit host NAME` (user@address from hosts.toml) — never guess user@ip.".to_string())
}

#[cfg(test)]
mod tests {
    // kit/tests/test_context.py's IntentTest and DuplicateTest.test_log_is_trimmed, which call the
    // Python in-process.
    use super::*;

    fn hint(t: &str) -> String {
        intent_hint(t).unwrap_or_default()
    }

    #[test]
    fn release() {
        for t in ["cut a new release", "OK ship it", "Build and release v2", "release now please",
                  "can you cut a release of bear browser"] {
            assert!(hint(t).contains("kit release"), "{t}");
        }
    }

    #[test]
    fn cleanup() {
        for t in ["clean up the merged branches", "purge old worktrees", "merge and purge",
                  "prune all the stale branches and worktrees"] {
            assert!(hint(t).contains("kit tidy --land"), "{t}");
        }
    }

    #[test]
    fn sync() {
        for t in ["push to main", "get main up to date", "make sure main and origin agree", "push it all to origin"] {
            assert!(hint(t).contains("kit push"), "{t}");
        }
    }

    #[test]
    fn device() {
        for t in ["install on my appletv", "install the build on the iphone", "install it to my apple tv"] {
            assert!(hint(t).contains("kit deploy"), "{t}");
        }
    }

    #[test]
    fn ordinary_prompts_get_nothing() {
        for t in ["fix the release notes typo in the README", "why is the build red?", "rename main.rs",
                  "the release page looks off", "what's the update?"] {
            assert_eq!(hint(t), "", "{t}");
        }
    }

    #[test]
    fn normalized_like_python() {
        assert_eq!(normalize("  Start the  DESIGN\tsite\n"), "start the design site");
    }

    #[test]
    fn copy_to_a_named_host() {
        let cfg: toml::Table = toml::from_str(
            "[host.m1pro64]\nuser = \"hutson\"\naddrs = [\"100.1.1.1\"]\naliases = [\"laptop\"]\n[host.nas]\nuser = \"x\"\n",
        )
        .unwrap();
        let h = |t: &str| hosts_hint(&t.to_lowercase(), &cfg).unwrap_or_default();
        assert!(h("copy the app to the laptop").contains("kit host NAME"));
        assert!(h("scp the dmg to m1pro64").contains("kit host NAME"));
        assert_eq!(h("copy the text to the clipboard"), "");
        assert_eq!(hosts_hint("copy it to the laptop", &toml::Table::new()), None);
    }

    #[test]
    fn the_duplicate_log() {
        let d = std::env::temp_dir().join(format!("kit-prompt-dup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        for i in 0..DUP_KEEP + 20 {
            assert_eq!(duplicate_prompt_in(&d, &format!("a long enough prompt number {i}"), "s", None), None);
        }
        let log = d.join("prompts.jsonl");
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), DUP_KEEP, "trimmed");
        let text = "Start the design site and give me the tailscale ip:port";
        assert_eq!(duplicate_prompt_in(&d, text, "aaaaaaaa-1111", None), None);
        assert_eq!(duplicate_prompt_in(&d, text, "aaaaaaaa-1111", None), None, "same session");
        let out = duplicate_prompt_in(&d, "  start the design site and give me the TAILSCALE ip:port ", "bbbb", None).unwrap();
        assert!(out.starts_with("This exact request was also sent to session aaaaaaaa in another directory 0s ago"), "{out}");
        assert!(out.ends_with("check `kit list` / coordinate before duplicating work."));
        assert_eq!(duplicate_prompt_in(&d, "what's the update?", "x", None), None, "short");
        // old entries don't count
        let old: String = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|l| {
                let mut r = pyjson::loads(l).unwrap();
                let t = match r.get("t") { Some(Py::Float(f)) => *f, _ => 0.0 };
                r.set("t", t - 600.0);
                pyjson::dumps(&r) + "\n"
            })
            .collect();
        std::fs::write(&log, old).unwrap();
        assert_eq!(duplicate_prompt_in(&d, text, "s3", None), None);
        let _ = std::fs::remove_dir_all(&d);
    }
}
