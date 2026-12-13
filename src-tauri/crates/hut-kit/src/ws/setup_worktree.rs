//! `kit setup-worktree PATH`: the background half of worktree-create: clone the main checkout's
//! gitignored caches into the new worktree, then sync it.
//!
//! Python: kit/bin/kit `setup_worktree`, `copy_ignored`, `ignored_to_copy`, `ls_ignored`,
//! `clone_cmd`, `INCLUDE`, `NEVER_COPY`. The copy is public so `kit copy-ignored`
//! (sync/copy_ignored.rs) can share it.

use std::io::Write;
use std::path::{Path, PathBuf};

use crate::core::repo::{name_of, py_str, root_of, toplevel, MANIFEST};
use crate::core::run::{git, Cmd};
use crate::Outcome;

/// The file naming what to copy (gitignore syntax; Claude Code desktop reads it too).
pub const INCLUDE: &str = ".worktreeinclude";
/// Never copied, whatever the include file says.
pub const NEVER_COPY: [&str; 3] = [".git", ".worktrees", ".claude/worktrees"];

/// Copy-on-write where the filesystem has it (APFS clonefile, btrfs/XFS reflink), else a copy.
/// `-p` keeps mtimes, so a cloned target/ or node_modules/ stays fresh for the build tool.
pub fn clone_cmd(src: &Path, dst: &Path, system: &str) -> Vec<String> {
    let (s, d) = (py_str(src), py_str(dst));
    match system {
        "Darwin" => vec!["cp".into(), "-cRp".into(), s, d],
        "Linux" => vec!["cp".into(), "-Rp".into(), "--reflink=auto".into(), s, d],
        _ => vec!["cp".into(), "-Rp".into(), s, d],
    }
}

/// `git ls-files -z --others --ignored --directory <exclude args>`, trailing slashes dropped.
pub fn ls_ignored(top: &Path, exclude: &str) -> Vec<String> {
    git(top, &["ls-files", "-z", "--others", "--ignored", "--directory", exclude])
        .unwrap_or_default()
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(|p| p.trim_end_matches('/').to_string())
        .collect()
}

/// Entries of `src` that are gitignored and selected by .worktreeinclude (only `.env` without
/// one), sorted.
pub fn ignored_to_copy(src: &Path) -> Vec<String> {
    let ignored = ls_ignored(src, "--exclude-standard");
    let inc = src.join(INCLUDE);
    let wanted = if inc.is_file() {
        ls_ignored(src, &format!("--exclude-from={}", py_str(&inc)))
    } else if ignored.iter().any(|p| p == ".env") {
        vec![".env".to_string()]
    } else {
        Vec::new()
    };
    let under_ignored = |p: &str| {
        let parts: Vec<&str> = p.split('/').collect();
        (1..=parts.len()).any(|i| ignored.iter().any(|x| *x == parts[..i].join("/")))
    };
    let mut out: Vec<String> = wanted
        .into_iter()
        .filter(|p| under_ignored(p) && !NEVER_COPY.iter().any(|n| p == n || p.starts_with(&format!("{n}/"))))
        .collect();
    out.sort();
    out
}

fn is_symlink(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink())
}

/// Clone `src`'s selected gitignored entries into `dst`, skipping any `dst` already has. The
/// entries copied; failures go to `log`.
pub fn copy_ignored(src: &Path, dst: &Path, log: &mut dyn Write) -> Vec<String> {
    let mut copied = Vec::new();
    for rel in ignored_to_copy(src) {
        let (s, d) = (src.join(&rel), dst.join(&rel));
        if d.exists() || is_symlink(&d) || !(s.exists() || is_symlink(&s)) {
            continue;
        }
        if let Some(parent) = d.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let run = |cmd: Vec<String>| Cmd::new(&cmd[0]).args(&cmd[1..]).output();
        let mut r = run(clone_cmd(&s, &d, crate::core::notify::system()));
        if !r.ok() {
            // No clone support here (or an older cp): a plain copy.
            if d.is_dir() && !is_symlink(&d) {
                let _ = std::fs::remove_dir_all(&d);
            } else if d.exists() || is_symlink(&d) {
                let _ = std::fs::remove_file(&d);
            }
            r = run(clone_cmd(&s, &d, "other"));
        }
        if r.ok() {
            copied.push(rel);
        } else {
            let _ = writeln!(log, "kit: copying {rel}: {}", r.stderr.trim());
        }
    }
    copied
}

/// Clone caches from the main checkout, then sync (when the worktree has a manifest).
pub fn setup_worktree(path: &Path) {
    let Some(top) = toplevel(path) else { return };
    let root = root_of(&top).unwrap_or_else(|| top.clone());
    let copied = copy_ignored(&root, &top, &mut std::io::stderr());
    if !copied.is_empty() {
        println!("kit: {}: cloned {} from {}", name_of(&top), copied.join(", "), py_str(&root));
    }
    if top.join(MANIFEST).is_file() {
        crate::sync::sync::background_sync(&top);
    }
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let Some(path) = args.first() else {
        return crate::help::usage_error("kit setup-worktree", "kit setup-worktree PATH", "name the worktree");
    };
    setup_worktree(&PathBuf::from(path));
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    // kit/tests/test_copy_ignored.py's cases that call the Python directly.
    use super::*;
    use std::process::Command;

    fn repo(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kit-ci-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Command::new("git").args(["init", "-q"]).current_dir(&d).output().unwrap();
        std::fs::canonicalize(&d).unwrap()
    }

    fn write(p: &Path, text: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn clone_commands_per_platform() {
        let (s, d) = (Path::new("/a/x"), Path::new("/b/x"));
        assert_eq!(clone_cmd(s, d, "Darwin"), vec!["cp", "-cRp", "/a/x", "/b/x"]);
        assert_eq!(clone_cmd(s, d, "Linux"), vec!["cp", "-Rp", "--reflink=auto", "/a/x", "/b/x"]);
        assert_eq!(clone_cmd(s, d, "other"), vec!["cp", "-Rp", "/a/x", "/b/x"]);
    }

    #[test]
    fn only_env_without_an_include_file() {
        let src = repo("env");
        write(&src.join(".gitignore"), ".env\ntarget/\nnode_modules/\n");
        write(&src.join(".env"), "K=1\n");
        write(&src.join("target/x"), "x");
        assert_eq!(ignored_to_copy(&src), vec![".env"]);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn the_include_file_selects_ignored_entries_and_never_git_or_worktrees() {
        let src = repo("inc");
        write(&src.join(".gitignore"), ".env\ntarget/\nnode_modules/\n.worktrees/\n");
        write(&src.join(INCLUDE), "target/\nnode_modules/\n.worktrees/\ntracked.txt\n");
        write(&src.join("target/x"), "x");
        write(&src.join("node_modules/m/i.js"), "m");
        write(&src.join(".worktrees/w/f"), "w");
        write(&src.join(".env"), "K=1\n");
        write(&src.join("tracked.txt"), "t");
        assert_eq!(ignored_to_copy(&src), vec!["node_modules", "target"]);
        let dst = repo("inc-dst");
        write(&dst.join("target/keep"), "mine");
        let mut log = Vec::new();
        let copied = copy_ignored(&src, &dst, &mut log);
        assert_eq!(copied, vec!["node_modules"], "target already there: skipped");
        assert_eq!(std::fs::read_to_string(dst.join("node_modules/m/i.js")).unwrap(), "m");
        assert!(!dst.join("target/x").exists());
        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dst);
    }
}
