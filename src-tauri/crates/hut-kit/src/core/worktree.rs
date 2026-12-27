//! Worktrees and jj workspaces: listing them, what they hold, whether it's landed, removing them.
//!
//! Python: kit/bin/kit `worktrees`, `git_worktrees`, `integrated`, `patch_ids`, `ahead_count`,
//! `owner`, `owner_of`, `land_target_file`, `land_target`, `ws_target`, `jj_pending`,
//! `jj_unlanded`, `remove_worktree`, `remove_workspace`, `drop_empty_parents`, `worktree_age`,
//! `parse_age`.
//!
//! Agent work happens in `<main checkout>/.worktrees/<name>` on branch `worktree-<name>`, and is
//! done when its content is in the integration branch. In a jj repo (kit jj adopt) new ones are jj
//! workspaces instead: no branch, done when no non-empty change in them is missing from their
//! target (the land-target bookmark, else the integration branch).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use super::integration::integration;
use super::jj;
use super::procs;
use super::repo::{git_dir, is_dirty, rev, WORKTREE_DIRS};
use super::run::{git, git_cmd, run_git, Out};

/// One `git worktree list` entry. A jj workspace is a git worktree too (detached at its `@-`):
/// `jj` is its workspace name and `jj_commit` its working-copy commit.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Worktree {
    pub path: PathBuf,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub locked: bool,
    pub prunable: bool,
    pub detached: bool,
    pub jj: Option<String>,
    pub jj_commit: Option<String>,
}

/// `git worktree list --porcelain`, parsed.
pub fn parse_porcelain(text: &str) -> Vec<Worktree> {
    let mut out: Vec<Worktree> = Vec::new();
    for line in text.lines() {
        let (key, val) = line.split_once(' ').unwrap_or((line, ""));
        if key == "worktree" {
            out.push(Worktree { path: PathBuf::from(val), ..Default::default() });
            continue;
        }
        let Some(cur) = out.last_mut() else { continue };
        match key {
            "HEAD" => cur.head = Some(val.to_string()),
            "branch" => cur.branch = Some(val.strip_prefix("refs/heads/").unwrap_or(val).to_string()),
            "locked" => cur.locked = true,
            "prunable" => cur.prunable = true,
            "detached" => cur.detached = true,
            _ => {}
        }
    }
    out
}

/// Every git worktree of the repo, main checkout first.
pub fn git_worktrees(root: &Path) -> Vec<Worktree> {
    parse_porcelain(&git(root, &["worktree", "list", "--porcelain"]).unwrap_or_default())
}

/// Every worktree, jj workspaces named (a workspace jj forgot but still on disk keeps its
/// directory's name).
pub fn worktrees(root: &Path) -> Vec<Worktree> {
    let mut out = git_worktrees(root);
    if out.iter().any(|w| w.path != root && w.path.join(".jj").is_dir()) {
        let names: Vec<(PathBuf, String, String)> =
            jj::workspaces(root).into_iter().map(|w| (super::repo::resolve(&w.path), w.name, w.commit)).collect();
        for w in out.iter_mut() {
            if w.path != root && jj::is_workspace(&w.path) {
                let real = super::repo::resolve(&w.path);
                match names.iter().find(|(p, _, _)| *p == real) {
                    Some((_, n, c)) => {
                        w.jj = Some(n.clone());
                        w.jj_commit = Some(c.clone());
                    }
                    None => w.jj = Some(super::repo::name_of(&w.path)),
                }
            }
        }
    }
    out
}

/// How many main commits [`integrated`] searches for a squash of the branch.
pub const PATCH_ID_WALK: usize = 500;

fn patch_ids(root: &Path, diff: &[u8]) -> std::collections::HashSet<String> {
    let (_, out, _) = git_cmd(root, &["patch-id", "--stable"]).input(diff.to_vec()).output_bytes();
    String::from_utf8_lossy(&out)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| l.split_whitespace().next().map(str::to_string))
        .collect()
}

/// Why `branch`'s content is already in `target`, or None. Cheapest check first:
/// `same_commit`, `ancestor`, `no_added_changes` (three-dot diff empty), `trees_match`,
/// `merge_adds_nothing` (a simulated merge leaves target's tree as is), `patch_id_match` (the
/// branch's whole diff is one commit on target, within [`PATCH_ID_WALK`]).
pub fn integrated(root: &Path, branch: &str, target: &str) -> Option<&'static str> {
    let b = rev(root, branch)?;
    let t = rev(root, target)?;
    if b == t {
        return Some("same_commit");
    }
    if run_git(root, &["merge-base", "--is-ancestor", &b, &t]).ok() {
        return Some("ancestor");
    }
    let base = git(root, &["merge-base", &t, &b])?;
    if run_git(root, &["diff", "--quiet", "--no-ext-diff", &base, &b]).ok() {
        return Some("no_added_changes");
    }
    let t_tree = git(root, &["rev-parse", &format!("{t}^{{tree}}")]);
    if git(root, &["rev-parse", &format!("{b}^{{tree}}")]) == t_tree {
        return Some("trees_match");
    }
    let mt = run_git(root, &["merge-tree", "--write-tree", &t, &b]);
    if mt.ok() && Some(mt.stdout.split('\n').next().unwrap_or("").to_string()) == t_tree {
        return Some("merge_adds_nothing");
    }
    let (_, diff, _) = git_cmd(root, &["diff", "--no-color", "--no-ext-diff", "--full-index", &base, &b]).output_bytes();
    let mine = patch_ids(root, &diff);
    if !mine.is_empty() {
        let walk = format!("--max-count={PATCH_ID_WALK}");
        let range = format!("{base}..{t}");
        let (_, log, _) =
            git_cmd(root, &["log", "-p", "--no-color", "--no-ext-diff", "--full-index", "--no-merges", &walk, &range])
                .output_bytes();
        if !mine.is_disjoint(&patch_ids(root, &log)) {
            return Some("patch_id_match");
        }
    }
    None
}

/// Commits on `branch` not on `target` (`rev-list --count target..branch`; 0 on error).
pub fn ahead_count(root: &Path, branch: &str, target: &str) -> i64 {
    git(root, &["rev-list", "--count", &format!("{target}..{branch}")]).and_then(|n| n.parse().ok()).unwrap_or(0)
}

/// The session that created a branch's worktree (`branch.<b>.claudeSession`).
pub fn owner(root: &Path, branch: Option<&str>) -> Option<String> {
    let b = branch?;
    git(root, &["config", &format!("branch.{b}.claudeSession")])
}

/// The session that created a worktree: its branch's, or for a jj workspace its name's
/// (`devkitWorkspace.<name>.claudeSession`).
pub fn owner_of(root: &Path, w: &Worktree) -> Option<String> {
    match &w.jj {
        Some(name) => git(root, &["config", &format!("devkitWorkspace.{name}.claudeSession")]),
        None => owner(root, w.branch.as_deref()),
    }
}

/// The land-target file's name, in a worktree's own `<git dir>/devkit/`.
pub const LAND_TARGET: &str = hut_core::land::LAND_TARGET;

/// `<path's git dir>/devkit/land-target`; None outside git.
pub fn land_target_file(path: &Path) -> Option<PathBuf> {
    git_dir(path).map(|d| d.join("devkit").join(LAND_TARGET))
}

/// (bookmark, pinned): what a jj workspace at `path` lands on: its land-target file's bookmark
/// (pinned), else the integration branch.
pub fn land_target(root: &Path, path: &Path) -> (String, bool) {
    let name = land_target_file(path)
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|t| hut_core::land::parse_target(&t));
    match name {
        Some(n) => (n, true),
        None => (integration(root), false),
    }
}

/// (target, missing) for a worktree: a jj workspace with a land-target file lands on that
/// bookmark; everything else on `default`. A file naming a bookmark that doesn't exist gives
/// (default, Some(name)): its work is measured against default, and kit merge refuses it.
pub fn ws_target(root: &Path, w: &Worktree, default: &str) -> (String, Option<String>) {
    if w.jj.is_none() || !w.path.is_dir() {
        return (default.to_string(), None);
    }
    let (name, pinned) = land_target(root, &w.path);
    if !pinned || name == default {
        return (default.to_string(), None);
    }
    if jj::bookmark_exists(root, &name) {
        (name, None)
    } else {
        (default.to_string(), Some(name))
    }
}

/// A jj workspace's changes not in `target` (from its last snapshot).
pub fn jj_pending(root: &Path, w: &Worktree, target: &str) -> Vec<jj::Change> {
    try_jj_pending(root, w, target).unwrap_or_default()
}

/// [`jj_pending`], Err when jj can't say.
fn try_jj_pending(root: &Path, w: &Worktree, target: &str) -> Result<Vec<jj::Change>, String> {
    let at = match (&w.jj_commit, &w.jj) {
        (Some(c), _) => c.clone(),
        (None, Some(name)) => format!("{}@", jj::sym(name)),
        (None, None) => "@".into(),
    };
    jj::try_pending(root, target, &at)
}

/// Why a jj workspace still holds work: empty when everything in it is in its target
/// (`resolved`: [`ws_target`]'s answer, when the caller has it).
pub fn jj_unlanded(root: &Path, w: &Worktree, target: &str, resolved: Option<(String, Option<String>)>) -> Vec<String> {
    let mut why = Vec::new();
    let (target, missing) = resolved.unwrap_or_else(|| ws_target(root, w, target));
    if let Some(m) = missing {
        why.push(format!("land target {m} is not a bookmark"));
    }
    if is_dirty(&w.path) {
        why.push("uncommitted changes".into());
    }
    match try_jj_pending(root, w, &target) {
        Ok(work) if work.is_empty() => {}
        Ok(work) => why.push(format!("{} change(s) not in {target}", work.len())),
        Err(e) => why.push(format!("changes jj can't compare with {target} ({})", e.lines().next().unwrap_or(""))),
    }
    why
}

/// Seconds since the worktree was created (its admin dir's `gitdir` file is written then); 0
/// when unknown.
pub fn worktree_age(path: &Path) -> f64 {
    let Some(admin) = git_dir(path) else { return 0.0 };
    std::fs::metadata(admin.join("gitdir"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map_or(0.0, |d| d.as_secs_f64())
}

/// `30m`, `12h`, `1d`, `90s`, `120` → seconds.
pub fn parse_age(text: &str) -> Result<i64, String> {
    let t = text.trim();
    let digits: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
    let unit = &t[digits.len()..];
    let mult = match unit {
        "" | "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86400,
        _ => 0,
    };
    match digits.parse::<i64>() {
        Ok(n) if mult > 0 => Ok(n * mult),
        _ => Err(format!("bad age {}: use e.g. 30m, 12h, 1d", super::pyrepr(text))),
    }
}

/// Remove the empty parent directories a worktree name with `/` leaves under the worktree dirs.
pub fn drop_empty_parents(root: &Path, path: &Path) {
    for d in WORKTREE_DIRS {
        let base = root.join(d);
        let mut p = path.parent().map(Path::to_path_buf);
        while let Some(dir) = p {
            if dir == base || !dir.starts_with(&base) {
                break;
            }
            if std::fs::remove_dir(&dir).is_err() {
                break;
            }
            p = dir.parent().map(Path::to_path_buf);
        }
    }
}

/// Remove a clean worktree, and its branch once integrated. False (and kept) when dirty or git
/// refuses; why goes to `log`. A jj workspace goes through [`remove_workspace`].
pub fn remove_worktree(root: &Path, path: &Path, log: &mut dyn Write) -> bool {
    if path != root && jj::is_workspace(path) {
        return remove_workspace(root, path, log);
    }
    if is_dirty(path) {
        let _ = writeln!(log, "kit: {} has uncommitted changes, kept", path.display());
        return false;
    }
    let branch = super::repo::current_branch(path);
    reap_note(path, log);
    let r = run_git(root, &["worktree", "remove", &path.to_string_lossy()]);
    if !r.ok() {
        let _ = writeln!(log, "kit: git worktree remove {}: {}", path.display(), r.stderr.trim());
        return false;
    }
    drop_empty_parents(root, path);
    if let Some(b) = branch {
        let target = integration(root);
        if integrated(root, &b, &target).is_some() {
            run_git(root, &["branch", "-D", &b]);
        } else {
            let _ = writeln!(log, "kit: branch {b} is not merged into {target}, kept");
        }
    }
    true
}

/// [`remove_worktree`] for a jj workspace: kept while it holds work not in its target; else jj
/// forgets it (which drops its git worktree too) and the directory goes.
pub fn remove_workspace(root: &Path, path: &Path, log: &mut dyn Write) -> bool {
    let target = integration(root);
    let real = super::repo::resolve(path);
    let Some(name) = jj::workspaces(root).into_iter().find(|w| super::repo::resolve(&w.path) == real).map(|w| w.name)
    else {
        let _ = writeln!(log, "kit: {} is not a workspace jj knows, kept", path.display());
        return false;
    };
    let w = Worktree { path: path.to_path_buf(), jj: Some(name.clone()), ..Default::default() };
    let why = jj_unlanded(root, &w, &target, None);
    if !why.is_empty() {
        let _ = writeln!(log, "kit: {} has {}, kept", path.display(), why.join(" and "));
        return false;
    }
    reap_note(path, log);
    let r: Out = jj::run(root, &["workspace", "forget", &name], false, &[]);
    if !r.ok() {
        let _ = writeln!(log, "kit: jj workspace forget {name}: {}", r.stderr.trim());
        return false;
    }
    let _ = std::fs::remove_dir_all(path);
    run_git(root, &["worktree", "prune"]);
    run_git(root, &["config", "--remove-section", &format!("devkitWorkspace.{name}")]);
    drop_empty_parents(root, path);
    true
}

fn reap_note(path: &Path, log: &mut dyn Write) {
    let stopped = procs::reap(path, 3.0);
    if !stopped.is_empty() {
        let list: Vec<String> = stopped.iter().map(i32::to_string).collect();
        let _ = writeln!(log, "kit: stopped {} process(es) left running in {}: [{}]", stopped.len(), path.display(), list.join(", "));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn porcelain() {
        let text = "worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/.worktrees/a\nHEAD def\ndetached\nlocked reason\n\nworktree /gone\nHEAD 123\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n";
        let w = parse_porcelain(text);
        assert_eq!(w.len(), 3);
        assert_eq!(w[0].branch.as_deref(), Some("main"));
        assert!(w[1].detached && w[1].locked && w[1].branch.is_none());
        assert!(w[2].prunable);
        assert_eq!(w[2].head.as_deref(), Some("123"));
    }

    #[test]
    fn ages() {
        assert_eq!(parse_age("30m"), Ok(1800));
        assert_eq!(parse_age(" 2h "), Ok(7200));
        assert_eq!(parse_age("1d"), Ok(86400));
        assert_eq!(parse_age("45"), Ok(45));
        assert_eq!(parse_age("0"), Ok(0));
        assert_eq!(parse_age("1w"), Err("bad age '1w': use e.g. 30m, 12h, 1d".into()));
        assert!(parse_age("").is_err());
        assert!(parse_age("m").is_err());
    }
}
