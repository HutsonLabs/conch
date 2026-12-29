//! `kit jj adopt [PATH...|--all] [--dry-run] [--json] | status [PATH...|--all] [--json]`: colocate
//! jj in a repo, or say which repos are adopted.
//!
//! Python: kit/bin/jjvcs.py `main`, `adopt_one`, `status_one`, `configure`, `blocked`, `all_repos`.

use std::path::{Path, PathBuf};

use crate::core::integration::integration;
use crate::core::jj::{binary, is_adopted, is_workspace, out, run as jj, sym, workspaces, EXCLUDES};
use crate::core::pyjson::{dumps, Py};
use crate::core::repo::{cwd, py_str, root_of, toplevel};
use crate::core::run::git;
use crate::core::state::home;
use crate::core::worktree::worktrees;
use crate::pyobj;
use crate::Outcome;

/// `kit jj`'s usage (jjvcs.py's docstring).
pub fn usage() -> &'static str {
    include_str!("jj.txt")
}

/// One repo's result: {"repo", "status", "reason", "detail"}.
#[derive(Debug, Clone, PartialEq)]
pub struct Rec {
    pub repo: String,
    pub status: &'static str,
    pub reason: Option<&'static str>,
    pub detail: String,
}

impl Rec {
    fn json(&self) -> Py {
        pyobj! { "repo" => self.repo.as_str(), "status" => self.status, "reason" => self.reason, "detail" => self.detail.as_str() }
    }
}

/// Repos under `base` (~/code; depth 3, as kit reap looks) that opt in with .devkit.toml.
pub fn all_repos(base: Option<&Path>) -> Vec<PathBuf> {
    let base = base.map(Path::to_path_buf).unwrap_or_else(|| home().join("code"));
    let mut found = Vec::new();
    fn walk(p: &Path, depth: usize, found: &mut Vec<PathBuf>) {
        if p.join(".git").is_dir() && p.join(".devkit.toml").is_file() {
            found.push(p.to_path_buf());
        }
        if depth >= 2 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(p) else { return };
        let mut dirs: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .filter(|d| {
                let n = crate::core::repo::name_of(d);
                !n.starts_with('.') && !matches!(n.as_str(), "node_modules" | "Library" | "target")
            })
            .collect();
        dirs.sort();
        for d in dirs {
            walk(&d, depth + 1, found);
        }
    }
    if base.is_dir() {
        walk(&base, 0, &mut found);
    }
    found.sort();
    found
}

/// (slug, detail) when the repo can't be adopted now.
pub fn blocked(root: &Path) -> Option<(&'static str, &'static str)> {
    let gd = git(root, &["rev-parse", "--absolute-git-dir"]).map(PathBuf::from).unwrap_or_else(|| root.join(".git"));
    hut_core::jj::mid_operation(&gd)
}

/// Set jj up in the repo unless it is: agents work in jj workspaces, so a repo starts using jj when it
/// first needs one. Err: why it can't.
pub fn ensure(root: &Path) -> Result<(), String> {
    if binary().is_none() {
        return Err("jj is not installed (Conch installs it with kit: Settings > kit; or `brew install jj`)".into());
    }
    if is_adopted(root) {
        return Ok(());
    }
    let rec = adopt_one(root, false);
    if rec.status == "skipped" {
        return Err(format!("can't set up jj in {}: {}", rec.repo, rec.detail));
    }
    crate::core::sys::eprintln(&format!("kit: {} uses jj now ({})", rec.repo, rec.detail));
    Ok(())
}

/// Repo-level jj config and git excludes; safe to repeat. The integration branch.
pub fn configure(root: &Path) -> String {
    let target = integration(root);
    jj(root, &["config", "set", "--repo", "revset-aliases.\"trunk()\"", &format!("bookmarks(exact:{})", sym(&target))], false, &[]);
    let has_origin = git(root, &["remote"]).unwrap_or_default().split_whitespace().any(|r| r == "origin");
    if has_origin && git(root, &["rev-parse", "-q", "--verify", &format!("refs/remotes/origin/{target}")]).is_some_and(|s| !s.is_empty()) {
        jj(root, &["bookmark", "track", &format!("{target}@origin")], false, &[]); // already tracked: harmless error
    }
    if let Some(ex) = git(root, &["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).map(PathBuf::from) {
        let text = std::fs::read_to_string(&ex).unwrap_or_default();
        let have: Vec<&str> = text.lines().collect();
        let missing: Vec<&str> = EXCLUDES.iter().copied().filter(|e| !have.contains(e)).collect();
        if !missing.is_empty() {
            if let Some(d) = ex.parent() {
                let _ = std::fs::create_dir_all(d);
            }
            let sep = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
            let _ = std::fs::write(&ex, format!("{text}{sep}{}\n", missing.join("\n")));
        }
    }
    target
}

/// The integration branch changed (`kit epic start|stop`, `kit main`): point `trunk()` at it. Nothing in a repo
/// without jj.
pub fn follow(root: &Path) {
    if is_adopted(root) && binary().is_some() {
        configure(root);
    }
}

const SUBMODULES_NOTE: &str = "; submodules: gitlinks are kept, but jj ignores submodule checkouts (a workspace starts with them empty: `git submodule update --init`; bump a gitlink with git)";

fn top_of(path: &Path) -> Option<PathBuf> {
    if path.exists() {
        toplevel(path)
    } else {
        None
    }
}

/// Adopt one repo.
pub fn adopt_one(path: &Path, dry_run: bool) -> Rec {
    let mut rec = Rec { repo: py_str(path), status: "skipped", reason: None, detail: String::new() };
    let Some(top) = top_of(path) else {
        rec.reason = Some("not-a-repo");
        rec.detail = "not a git checkout".into();
        return rec;
    };
    let root = root_of(&top).unwrap_or(top);
    rec.repo = py_str(&root);
    if binary().is_none() {
        rec.reason = Some("no-jj");
        rec.detail = "jj is not installed (brew install jj)".into();
        return rec;
    }
    let subs = git(&root, &["config", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.path$"]).is_some_and(|s| !s.is_empty());
    let note = if subs { SUBMODULES_NOTE } else { "" };
    if is_adopted(&root) {
        if !dry_run {
            configure(&root);
        }
        rec.status = "already";
        rec.detail = format!("trunk() = {}{note}", integration(&root));
        return rec;
    }
    if let Some((slug, detail)) = blocked(&root) {
        rec.reason = Some(slug);
        rec.detail = detail.into();
        return rec;
    }
    if let Some(why) = hut_core::jj::old_git(&crate::core::jj::Tools, &root) {
        rec.reason = Some("old-git");
        rec.detail = why;
        return rec;
    }
    if dry_run {
        rec.status = "adopted";
        rec.detail = format!("would colocate jj; trunk() = {}{note}", integration(&root));
        return rec;
    }
    if let Err(e) = hut_core::jj::colocate(&crate::core::jj::Tools, &root) {
        rec.reason = Some("jj-init-failed");
        rec.detail = format!("jj git init --colocate: {}", e.to_string().chars().take(300).collect::<String>());
        return rec;
    }
    let target = configure(&root);
    rec.status = "adopted";
    rec.detail = format!("trunk() = {target}{note}");
    rec
}

/// One repo's adoption status.
pub fn status_one(path: &Path) -> Rec {
    let mut rec = Rec { repo: py_str(path), status: "not-adopted", reason: None, detail: String::new() };
    let Some(top) = top_of(path) else {
        rec.status = "skipped";
        rec.reason = Some("not-a-repo");
        rec.detail = "not a git checkout".into();
        return rec;
    };
    let root = root_of(&top).unwrap_or(top);
    rec.repo = py_str(&root);
    if !is_adopted(&root) {
        let legacy = worktrees(&root).iter().filter(|w| w.path != root).count();
        rec.detail = format!("git only; {legacy} git worktree(s)");
        return rec;
    }
    if binary().is_none() {
        rec.status = "adopted";
        rec.reason = Some("no-jj");
        rec.detail = "adopted, but jj is not installed here".into();
        return rec;
    }
    let target = integration(&root);
    let mut ws: Vec<String> = workspaces(&root).into_iter().map(|w| w.name).filter(|n| n != "default").collect();
    let legacy = worktrees(&root).iter().filter(|w| w.path != root && !is_workspace(&w.path)).count();
    let trunk = out(&root, &["config", "get", "revset-aliases.\"trunk()\""], false).unwrap_or_default().trim().to_string();
    let n = ws.len();
    ws.sort();
    let names = if ws.is_empty() { String::new() } else { format!(": {}", ws.join(", ")) };
    rec.status = "adopted";
    rec.detail = format!(
        "trunk() = {} ({target}); {n} jj workspace(s){names}; {legacy} git worktree(s) from before jj",
        if trunk.is_empty() { "?" } else { &trunk }
    );
    rec
}

pub fn run(_cmd: &str, argv: &[String]) -> Outcome {
    let first = argv.first().map(String::as_str);
    if !matches!(first, Some("adopt" | "status")) {
        let help = matches!(first, Some("-h" | "--help"));
        if help || first.is_none() {
            println!("{}", usage());
        } else {
            eprintln!("{}", usage());
        }
        return Outcome::Exit(if help { 0 } else { 2 });
    }
    let cmd = first.unwrap_or_default();
    let rest = &argv[1..];
    let known: &[&str] = if cmd == "adopt" { &["--all", "--dry-run", "--json"] } else { &["--all", "--json"] };
    let flags: Vec<&str> = rest.iter().map(String::as_str).filter(|a| a.starts_with('-')).collect();
    let paths: Vec<&str> = rest.iter().map(String::as_str).filter(|a| !a.starts_with('-')).collect();
    let has = |f: &str| flags.contains(&f);
    if flags.iter().any(|f| !known.contains(f)) || (has("--all") && !paths.is_empty()) {
        eprintln!(
            "kit jj {cmd}: usage: kit jj {cmd} [PATH...|--all]{} [--json]",
            if cmd == "adopt" { " [--dry-run]" } else { "" }
        );
        return Outcome::Exit(2);
    }
    let targets: Vec<PathBuf> = if has("--all") {
        all_repos(None)
    } else if paths.is_empty() {
        vec![cwd()]
    } else {
        paths.iter().map(|p| expand_user(p)).collect()
    };
    let (as_json, dry) = (has("--json"), has("--dry-run"));
    let mut code = 0;
    for t in targets {
        let rec = if cmd == "adopt" { adopt_one(&t, dry) } else { status_one(&t) };
        if rec.status == "skipped" {
            code = 1;
            eprintln!("kit jj {cmd}: {}: {}: {}", rec.repo, rec.reason.unwrap_or(""), rec.detail);
        }
        if as_json {
            println!("{}", dumps(&rec.json()));
        } else if rec.status != "skipped" {
            let verb = if cmd == "adopt" && rec.status == "adopted" {
                if dry {
                    "would adopt"
                } else {
                    "adopted"
                }
            } else {
                rec.status
            };
            println!("{}: {verb}: {}", rec.repo, rec.detail);
        }
    }
    Outcome::Exit(code)
}

/// `Path(p).expanduser()`.
fn expand_user(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(p),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_is_jjvcs_docstring() {
        assert!(usage().starts_with("kit jj: jj (Jujutsu) as the working layer over git"));
        assert!(usage().trim_end().ends_with("bump is recorded with git, not jj."));
    }

    #[test]
    fn records_as_json() {
        let r = Rec { repo: "/r".into(), status: "skipped", reason: Some("no-jj"), detail: "x".into() };
        assert_eq!(dumps(&r.json()), r#"{"repo": "/r", "status": "skipped", "reason": "no-jj", "detail": "x"}"#);
    }

    #[test]
    fn all_repos_finds_opted_in_repos_two_levels_down() {
        let base = std::env::temp_dir().join(format!("kit-allrepos-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for (d, opt) in [("a", true), ("b", false), ("org/c", true), ("org/x/d", true), ("org/x/d2/e", true), (".hidden/f", true), ("node_modules/g", true)] {
            let p = base.join(d);
            std::fs::create_dir_all(p.join(".git")).unwrap();
            if opt {
                std::fs::write(p.join(".devkit.toml"), "").unwrap();
            }
        }
        let found: Vec<String> = all_repos(Some(&base)).iter().map(|p| p.strip_prefix(&base).unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(found, vec!["a", "org/c"], "org/x is depth 2: looked at, not into");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_rebase_or_merge_blocks_adoption() {
        let dir = std::env::temp_dir().join(format!("kit-blocked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).output().unwrap();
        assert_eq!(blocked(&dir), None);
        std::fs::write(dir.join(".git/MERGE_HEAD"), "x").unwrap();
        assert_eq!(blocked(&dir).map(|b| b.0), Some("mid-merge"));
        std::fs::create_dir_all(dir.join(".git/rebase-merge")).unwrap();
        assert_eq!(blocked(&dir).map(|b| b.0), Some("mid-rebase"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
