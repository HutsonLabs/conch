//! Where things are: the checkout a path is in, the main checkout, git dirs and kit's state dirs.
//!
//! Python: kit/bin/kit `toplevel`, `root_of`, `state_dir`, `rev`, `is_dirty`, `WORKTREE_DIRS`,
//! `is_agent_worktree`.
//!
//! kit keeps its state under `<git dir>/devkit/`: per checkout in the checkout's own git dir
//! (`.git/worktrees/<name>/devkit/`: the land target, the land lock, sync's lock, so it goes when
//! the worktree goes) and per repo in the common git dir (`.git/devkit/`: verify's result, activity
//! markers, session files, main.seen), shared by every worktree.

use std::path::{Component, Path, PathBuf};

use super::run::{git, git_ok};

/// The manifest every repo describes itself in.
pub const MANIFEST: &str = ".devkit.toml";

/// Where agent worktrees live, under the main checkout. `.claude/worktrees` is the old location,
/// kept while it drains.
pub const WORKTREE_DIRS: [&str; 2] = [".worktrees", ".claude/worktrees"];

/// The top of the checkout `path` is in (`git rev-parse --show-toplevel`), from the nearest
/// existing directory at or above it. None outside git.
pub fn toplevel(path: &Path) -> Option<PathBuf> {
    let mut p = path.to_path_buf();
    if !p.is_dir() {
        p = p.parent().map(Path::to_path_buf).unwrap_or_default();
    }
    while !p.as_os_str().is_empty() && !p.exists() {
        p = p.parent().map(Path::to_path_buf).unwrap_or_default();
    }
    if p.as_os_str().is_empty() {
        p = PathBuf::from(".");
    }
    if !discovery_overridden() {
        return discover(&p).map(|(top, _)| top);
    }
    git(&p, &["rev-parse", "--show-toplevel"]).filter(|t| !t.is_empty()).map(PathBuf::from)
}

// ---------- discovery without spawning git ----------
//
// toplevel, git_dir and common_dir run on every hook, so they find the repository the way git's
// discovery does (the first `.git` up from the directory's physical path; a linked worktree's
// gitdir file and its commondir) instead of spawning `git rev-parse` (hooks/guard/kit.rs does the
// same on strings). With GIT_DIR and friends set, git is asked.

/// Environment that changes git's repository discovery: then ask git itself.
fn discovery_overridden() -> bool {
    ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]
        .iter()
        .any(|k| std::env::var_os(k).is_some())
}

/// A file's first line without its end (git's gitdir and commondir files).
fn read_line(f: &Path) -> Option<String> {
    let t = std::fs::read_to_string(f).ok()?;
    Some(t.lines().next().unwrap_or("").trim_end_matches('\r').to_string())
}

/// `d/commondir` resolved against d, else d itself.
fn common_of(d: &Path) -> PathBuf {
    match read_line(&d.join("commondir")) {
        Some(c) => std::fs::canonicalize(d.join(&c)).unwrap_or_else(|_| d.join(c)),
        None => d.to_path_buf(),
    }
}

/// A directory git accepts as a repository: a HEAD, and objects/ in it or in its commondir.
fn is_git_dir(d: &Path) -> bool {
    d.join("HEAD").is_file() && common_of(d).join("objects").is_dir()
}

/// The git dir `dir/.git` is or names, when it is one; Err when it is a broken one.
fn gitfile_target(dir: &Path) -> Option<Result<PathBuf, ()>> {
    let f = dir.join(".git");
    let meta = std::fs::metadata(&f).ok()?;
    if meta.is_dir() {
        return is_git_dir(&f).then_some(Ok(f));
    }
    let text = std::fs::read_to_string(&f).ok()?;
    let Some(rest) = text.strip_prefix("gitdir: ") else { return Some(Err(())) };
    let target = dir.join(rest.lines().next().unwrap_or("").trim_end_matches('\r'));
    let target = std::fs::canonicalize(&target).unwrap_or(target);
    Some(if is_git_dir(&target) { Ok(target) } else { Err(()) })
}

/// (work tree top, its git dir) for a directory, by git's discovery rules; None outside a work tree.
fn discover(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut p = std::fs::canonicalize(dir).ok()?;
    loop {
        match gitfile_target(&p) {
            Some(Ok(gd)) => return Some((p, gd)),
            Some(Err(())) => return None,
            None => {}
        }
        if is_git_dir(&p) {
            return None; // inside a git dir (or a bare repo): no work tree
        }
        if !p.pop() {
            return None;
        }
    }
}

/// [`toplevel`] of the current directory.
pub fn toplevel_here() -> Option<PathBuf> {
    toplevel(&cwd())
}

/// The process's working directory (`os.getcwd()`).
pub fn cwd() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// The common git dir (`--git-common-dir`, absolute): the main checkout's `.git`.
pub fn common_dir(top: &Path) -> Option<PathBuf> {
    if !discovery_overridden() {
        if let Some((_, gd)) = discover(top) {
            return Some(common_of(&gd));
        }
    }
    git(top, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).map(PathBuf::from)
}

/// The checkout's own git dir (`--git-dir`, absolute): `.git` in the main checkout,
/// `.git/worktrees/<name>` in a linked worktree.
pub fn git_dir(top: &Path) -> Option<PathBuf> {
    if !discovery_overridden() {
        if let Some((_, gd)) = discover(top) {
            return Some(gd);
        }
    }
    git(top, &["rev-parse", "--path-format=absolute", "--git-dir"]).map(PathBuf::from)
}

/// The main checkout: the directory holding the common git dir (kit's `root_of`).
pub fn root_of(top: &Path) -> Option<PathBuf> {
    common_dir(top).and_then(|d| d.parent().map(Path::to_path_buf))
}

/// kit's state dir, created: `<git dir>/devkit` (per checkout), or with `common`
/// `<common git dir>/devkit` (per repo).
pub fn state_dir(top: &Path, common: bool) -> Option<PathBuf> {
    let d = if common { common_dir(top) } else { git_dir(top) }?.join("devkit");
    let _ = std::fs::create_dir(&d);
    Some(d)
}

/// [`state_dir`]`(top, common=true)`, or `<top>/.git/devkit` if git can't say.
pub fn common_state(top: &Path) -> PathBuf {
    state_dir(top, true).unwrap_or_else(|| top.join(".git").join("devkit"))
}

/// The commit `rev` names (`rev-parse -q --verify REV^{commit}`), else None (kit's `rev`).
pub fn rev(root: &Path, r: &str) -> Option<String> {
    git(root, &["rev-parse", "-q", "--verify", &format!("{r}^{{commit}}")]).filter(|s| !s.is_empty())
}

/// Whether `a` is an ancestor of `b`.
pub fn is_ancestor(root: &Path, a: &str, b: &str) -> bool {
    git_ok(root, &["merge-base", "--is-ancestor", a, b])
}

/// Anything in `git status --porcelain` (untracked files count).
pub fn is_dirty(path: &Path) -> bool {
    git(path, &["status", "--porcelain"]).is_some_and(|s| !s.is_empty())
}

/// The current branch, None when detached (or not git).
pub fn current_branch(path: &Path) -> Option<String> {
    git(path, &["branch", "--show-current"]).filter(|b| !b.is_empty())
}

/// Whether the checkout at `top` is on `branch`: git's HEAD attached to it, or, in a jj-colocated
/// checkout (`.jj` at `top`), HEAD detached at `branch`'s commit. jj detaches HEAD at `@-` on
/// every export, so its working copy as a change on top of the branch (`jj new main`, how the
/// main checkout is kept) reads that way; only `kit merge` attaches it again. Whether that change
/// is empty is the dirty check's to say (`git status` compares the files with `@-`).
pub fn on_branch(top: &Path, branch: &str) -> bool {
    match current_branch(top) {
        Some(b) => b == branch,
        None => {
            super::jj::is_adopted(top) && rev(top, "HEAD").is_some_and(|h| Some(h) == rev(top, &format!("refs/heads/{branch}")))
        }
    }
}

/// The commit a detached HEAD is at; None when HEAD is on a branch (or unborn).
pub fn detached_at(top: &Path) -> Option<String> {
    if current_branch(top).is_some() {
        return None;
    }
    rev(top, "HEAD")
}

/// Whether `path` is under one of the main checkout's [`WORKTREE_DIRS`].
pub fn is_agent_worktree(root: &Path, path: &Path) -> bool {
    WORKTREE_DIRS.iter().any(|d| path.starts_with(root.join(d)))
}

/// Python's `Path.resolve()`: symlinks followed as far as the path exists, the rest normalized.
pub fn resolve(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    let abs = if p.is_absolute() { p.to_path_buf() } else { cwd().join(p) };
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => {
                out.push(other.as_os_str());
                if let Ok(real) = std::fs::canonicalize(&out) {
                    out = real;
                }
            }
        }
    }
    out
}

/// `str(Path(p))`: Python's normalized spelling (no trailing slash, no `.` or empty components).
pub fn py_str(p: &Path) -> String {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    let s = out.to_string_lossy().into_owned();
    if s.is_empty() {
        ".".into()
    } else {
        s
    }
}

/// A path's last component as a string (`Path.name`).
pub fn name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Temp repos for tests: a git repo on `main`, and the same made jj-colocated, by jj when it is
/// installed or as jj lays it out (a `.jj` dir, HEAD detached at `@-`) when it isn't.
#[cfg(test)]
pub(crate) mod testrepo {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use crate::core::sys::TempDir;

    /// git in `dir` with no user or system config; stdout, trimmed. Panics if git fails.
    pub fn git(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .args(["-c", "user.name=kit test", "-c", "user.email=kit@test.invalid", "-c", "advice.detachedHead=false"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// Write `file` and commit it on the current HEAD (git); the new commit.
    pub fn commit(dir: &Path, file: &str, text: &str, msg: &str) -> String {
        std::fs::write(dir.join(file), text).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-q", "-m", msg]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// jj in `dir` with only the test's identity for config; stdout, trimmed. None when jj isn't
    /// installed. Panics if jj fails.
    pub fn jj(dir: &Path, args: &[&str]) -> Option<String> {
        let bin = crate::core::jj::binary()?;
        let cfg = dir.parent().unwrap_or(dir).join("jj-test-config.toml");
        std::fs::write(&cfg, "user.name = \"kit test\"\nuser.email = \"kit@test.invalid\"\n").unwrap();
        let o = Command::new(bin)
            .args(["--no-pager", "--color=never"])
            .args(args)
            .current_dir(dir)
            .env("JJ_CONFIG", &cfg)
            .output()
            .unwrap();
        assert!(o.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        Some(String::from_utf8_lossy(&o.stdout).trim().to_string())
    }

    /// `<tmp>/repo`, a git repo on `main` with one commit.
    pub fn repo(prefix: &str) -> (TempDir, PathBuf) {
        let t = TempDir::new(prefix).unwrap();
        let root = std::fs::canonicalize(&t.0).unwrap().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        commit(&root, "f", "a\n", "initial");
        (t, root)
    }

    /// Make `root` jj-colocated with the working copy on top of `main` and git's HEAD detached at
    /// it, as jj leaves the main checkout: by jj (`real`, false when jj isn't installed), else as jj lays it out (a
    /// `.jj` dir, HEAD detached at main). Whether jj did it.
    pub fn colocate(root: &Path, real: bool) -> bool {
        if real && jj(root, &["git", "init", "--colocate"]).is_some() {
            // Right after init jj leaves HEAD on main; once @ has been anywhere else, its exports
            // detach HEAD for good, also back on top of main (the main checkout's usual state).
            jj(root, &["new"]);
            jj(root, &["new", "main"]);
            return true;
        }
        std::fs::create_dir_all(root.join(".jj")).unwrap();
        std::fs::write(root.join(".jj/.gitignore"), "/*\n").unwrap();
        git(root, &["checkout", "-q", "--detach", "main"]);
        false
    }

    /// Move the working copy past main: a described change on top of it, then an empty `@` (jj),
    /// or a commit on a detached HEAD (the simulated layout).
    pub fn move_past_main(root: &Path, real: bool) {
        std::fs::write(root.join("g"), "side\n").unwrap();
        if real {
            jj(root, &["commit", "-m", "side work"]);
        } else {
            commit(root, "g", "side\n", "side work");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plain git: on main only with HEAD attached to it.
    #[test]
    fn on_branch_in_git_needs_head_on_the_branch() {
        let (_t, root) = testrepo::repo("kit-repo-");
        assert!(on_branch(&root, "main") && !on_branch(&root, "other"));
        assert_eq!(detached_at(&root), None);
        testrepo::git(&root, &["checkout", "-q", "--detach", "main"]);
        assert!(!on_branch(&root, "main"), "a detached HEAD outside jj isn't main, even at main's commit");
        assert!(detached_at(&root).is_some());
    }

    /// jj-colocated (by jj, and simulated): HEAD detached at main's commit (`@` on top of main) is
    /// on main, and an empty `@` is clean; edits in `@` are dirty; detached past main isn't main.
    #[test]
    fn on_branch_in_jj_takes_head_detached_at_the_branch() {
        for real in [true, false] {
            let (_t, root) = testrepo::repo("kit-repo-jj-");
            if testrepo::colocate(&root, real) != real {
                continue; // no jj installed: the simulated pass covers it
            }
            assert_eq!(current_branch(&root), None, "jj detaches HEAD (real jj: {real})");
            assert!(on_branch(&root, "main"), "real jj: {real}");
            assert!(!on_branch(&root, "other"));
            assert!(!is_dirty(&root), "an empty @ is clean (real jj: {real})");
            std::fs::write(root.join("f"), "edited\n").unwrap();
            if real {
                testrepo::jj(&root, &["status"]);
            }
            assert!(is_dirty(&root), "edits in @ are dirty (real jj: {real})");
            assert!(on_branch(&root, "main"), "still on top of main (real jj: {real})");
            std::fs::write(root.join("f"), "a\n").unwrap();
            testrepo::move_past_main(&root, real);
            assert!(detached_at(&root).is_some());
            assert!(!on_branch(&root, "main"), "HEAD detached past main isn't main (real jj: {real})");
        }
    }

    #[test]
    fn python_path_spelling() {
        assert_eq!(py_str(Path::new("/a/b/")), "/a/b");
        assert_eq!(py_str(Path::new("/a/./b//c")), "/a/b/c");
        assert_eq!(py_str(Path::new("a/../b")), "a/../b");
    }

    #[test]
    fn agent_worktrees_are_under_the_worktree_dirs() {
        let root = Path::new("/r");
        assert!(is_agent_worktree(root, Path::new("/r/.worktrees/x")));
        assert!(is_agent_worktree(root, Path::new("/r/.claude/worktrees/x/y")));
        assert!(!is_agent_worktree(root, Path::new("/r/.worktreesx/x")));
        assert!(!is_agent_worktree(root, Path::new("/r")));
    }

    #[test]
    fn resolve_keeps_missing_tails() {
        let t = std::env::temp_dir();
        let r = resolve(&t.join("kit-nope-xyz/./a/../b"));
        assert!(r.ends_with("kit-nope-xyz/b"), "{r:?}");
    }
}
