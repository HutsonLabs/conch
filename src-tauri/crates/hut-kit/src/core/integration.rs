//! The integration branch: the branch agent work lands on, from one place for every command.
//!
//! Python: kit/bin/kit `integration`, `integration_source`, `detected_integration`, `flow`,
//! `home_branch`, `active_epic`, `origin_owner`, `pin_main`'s reads.
//!
//! The main flow's order (a pin for this clone, `main =` in `.devkit.toml`, the cached
//! `devkit.main`, origin/HEAD, a local main then master, else main) is hut_core's
//! [`hut_core::vcs::integration_source`], which term.hut uses too; kit asks it to cache what it
//! detects. The epic flow (main moves only by pull request; work lands on the active epic's
//! branch) is kit's own and is decided here first.

use std::path::Path;

use hut_core::vcs::IntegrationSource;

use super::config::load_or_default;
use super::repo::{rev, root_of};
use super::run::git;
use super::state::user_config;

/// A Jira epic key, the name of an epic's branch (`QF-123`).
pub fn is_epic_key(s: &str) -> bool {
    let b = s.as_bytes();
    let Some(dash) = s.rfind('-') else { return false };
    let (key, num) = (&b[..dash], &b[dash + 1..]);
    key.len() >= 2
        && key[0].is_ascii_uppercase()
        && key[1..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_')
        && !num.is_empty()
        && num.iter().all(u8::is_ascii_digit)
}

/// Whether `branch` is an epic's: named for a Jira key, or marked by `kit epic start` (a repo with no
/// tracker names its epics freely).
pub fn is_epic_branch(root: &Path, branch: &str) -> bool {
    is_epic_key(branch)
        || (!branch.is_empty() && git(root, &["config", &format!("branch.{branch}.devkitEpicSummary")]).is_some_and(|s| !s.is_empty()))
}

/// The owner (org or user) in origin's URL, lowercased, or "".
pub fn origin_owner(root: &Path) -> String {
    let url = git(root, &["remote", "get-url", "origin"]).unwrap_or_default();
    let re = regex::Regex::new(r"[:/]([^/:]+)/[^/]+?(?:\.git)?/?$").expect("owner regex");
    re.captures(url.trim()).map(|c| c[1].to_lowercase()).unwrap_or_default()
}

/// "main" (kit lands and pushes main itself) or "epic" (main moves only by pull request).
/// `flow =` in the main checkout's .devkit.toml; else "epic" when origin's owner is listed in
/// `owners` in ~/.config/devkit/epics.toml; else "main".
pub fn flow(top: &Path) -> String {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    if let Some(f) = load_or_default(&root).flow.filter(|f| f == "main" || f == "epic") {
        return f;
    }
    let owners: Vec<String> = user_config("epics.toml")
        .get("owners")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|o| o.as_str().map(str::to_string).unwrap_or_else(|| o.as_integer().map(|n| n.to_string()).unwrap_or_default()).to_lowercase()).collect())
        .unwrap_or_default();
    if !owners.is_empty() && owners.contains(&origin_owner(&root)) {
        "epic".into()
    } else {
        "main".into()
    }
}

/// Whether the repo is in the epic flow.
pub fn is_epic_flow(top: &Path) -> bool {
    flow(top) == "epic"
}

/// The branch the main checkout stays on: the integration branch, except in the epic flow, where
/// it is main (origin's default) while work lands on the epic.
pub fn home_branch(top: &Path) -> String {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    if flow(&root) != "epic" {
        return integration(&root);
    }
    if let Some(m) = load_or_default(&root).main.filter(|m| !m.is_empty()) {
        return m;
    }
    if let Some(h) = git(&root, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]) {
        if let Some(b) = h.strip_prefix("origin/") {
            return b.to_string();
        }
    }
    if rev(&root, "refs/heads/master").is_some() && rev(&root, "refs/heads/main").is_none() {
        "master".into()
    } else {
        "main".into()
    }
}

/// The epic this clone works on (epic flow, pinned by `kit epic start`), or None.
pub fn active_epic(top: &Path) -> Option<String> {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    if flow(&root) != "epic" {
        return None;
    }
    let pinned = git(&root, &["config", "devkit.mainPinned"]).filter(|p| !p.is_empty())?;
    (is_epic_branch(&root, &pinned) && rev(&root, &format!("refs/heads/{pinned}")).is_some()).then_some(pinned)
}

/// Whether worktree work lands as a draft PR (`[land] pr = true` in the main checkout's
/// .devkit.toml) instead of moving the integration branch: `kit merge` pushes the branch to origin
/// and opens the PR (ws/merge.rs), and nothing moves the local integration branch.
pub fn lands_by_pr(top: &Path) -> bool {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    load_or_default(&root).land.and_then(|l| l.pr).unwrap_or(false)
}

/// The integration branch (kit's `integration`).
pub fn integration(top: &Path) -> String {
    integration_source(top).0
}

/// (branch, where it came from), in `kit main`'s words.
pub fn integration_source(top: &Path) -> (String, String) {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    if flow(&root) == "epic" {
        if let Some(epic) = active_epic(&root) {
            return (epic, "the active epic (kit epic start)".into());
        }
        return (home_branch(&root), "epic flow, no active epic: `kit epic start KEY` (or --new)".into());
    }
    let (name, source) = hut_core::vcs::integration_source(&root, true);
    let words = match source {
        IntegrationSource::Manifest => ".devkit.toml",
        other => other.describe(),
    };
    (name, words.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epic_keys() {
        assert!(is_epic_key("QF-123"));
        assert!(is_epic_key("A1_B-9"));
        assert!(!is_epic_key("Q-1"));
        assert!(!is_epic_key("qf-1"));
        assert!(!is_epic_key("QF-"));
        assert!(!is_epic_key("QF-12a"));
        assert!(!is_epic_key("main"));
    }

    #[test]
    fn origin_owner_from_urls() {
        // The same regex the Python uses, on the shapes origin takes.
        let parse = |url: &str| {
            let dir = std::env::temp_dir().join(format!("kit-owner-{}", std::process::id()));
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).output();
            let _ = std::process::Command::new("git").args(["remote", "remove", "origin"]).current_dir(&dir).output();
            let _ = std::process::Command::new("git").args(["remote", "add", "origin", url]).current_dir(&dir).output();
            let o = origin_owner(&dir);
            let _ = std::fs::remove_dir_all(&dir);
            o
        };
        assert_eq!(parse("git@github.com:HutsonLabs/term.hut.git"), "hutsonlabs");
        assert_eq!(parse("https://spaces.example/Owner/repo/"), "owner");
        assert_eq!(parse("ssh://git@host:2222/Org/r.git"), "org");
    }
}
