//! Commands kit doesn't have built in: `kit foo` runs the file `foo` of the repo's or the user's commands.
//!
//! Looked up in `<checkout>/.kit/commands`, then `~/.config/devkit/commands`; `foo.ts` or `foo.js` runs with Bun,
//! `foo` (executable) as it is. A built-in command always wins, so a file can add a name, never change one. The
//! file gets the arguments, kit's own path in `$KIT` and the checkout in `$KIT_ROOT`, and its exit code is kit's.

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::core::{repo, state, sys};

const EXTENSIONS: &[&str] = &["ts", "js", ""];

fn dirs(cwd: &Path) -> Vec<PathBuf> {
    let repo = repo::toplevel(cwd).map(|t| t.join(".kit").join("commands"));
    repo.into_iter().chain([state::config_home().join("devkit").join("commands")]).collect()
}

fn is_name(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
}

fn is_executable(f: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    f.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn find_in(dirs: &[PathBuf], name: &str) -> Option<PathBuf> {
    if !is_name(name) {
        return None;
    }
    dirs.iter().flat_map(|d| EXTENSIONS.iter().map(move |e| (d, e))).find_map(|(d, e)| {
        let f = if e.is_empty() { d.join(name) } else { d.join(format!("{name}.{e}")) };
        (if e.is_empty() { is_executable(&f) } else { f.is_file() }).then_some(f)
    })
}

/// The names the files in `dirs` answer to, sorted.
fn names_in(dirs: &[PathBuf]) -> Vec<String> {
    let mut names: Vec<String> = dirs
        .iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flatten()
        .filter_map(|e| Some(e.ok()?.path().file_stem()?.to_string_lossy().into_owned()))
        .filter(|n| crate::command(n).is_none() && find_in(dirs, n).is_some())
        .collect();
    names.sort();
    names.dedup();
    names
}

/// The commands `kit` has here besides its own.
pub fn names() -> Vec<String> {
    names_in(&dirs(&repo::cwd()))
}

/// Runs `kit <name> <args>` from its file: the exit code, or None when there is no such file.
pub fn run(name: &str, args: &[String]) -> Option<i32> {
    let cwd = repo::cwd();
    let file = find_in(&dirs(&cwd), name)?;
    let mut c = if file.extension().is_some() {
        let Some(bun) = bun() else {
            sys::eprintln(&format!("kit {name}: {} needs Bun (https://bun.sh)", file.display()));
            return Some(127);
        };
        let mut c = Command::new(bun);
        c.arg(&file);
        c
    } else {
        Command::new(&file)
    };
    c.args(args);
    if let Ok(kit) = std::env::current_exe() {
        c.env("KIT", kit);
    }
    if let Some(root) = repo::toplevel(&cwd) {
        c.env("KIT_ROOT", root);
    }
    Some(match c.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(e) => {
            sys::eprintln(&format!("kit {name}: {}: {e}", file.display()));
            126
        }
    })
}

/// Bun on PATH, or where its installer puts it (hooks and CI have short PATHs).
fn bun() -> Option<PathBuf> {
    sys::which("bun").or_else(|| Some(sys::expanduser("~/.bun/bin/bun")).filter(|p| p.is_file()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_repos_file_comes_before_the_users_and_built_ins_are_not_listed() {
        use std::os::unix::fs::PermissionsExt;
        let t = std::env::temp_dir().join(format!("kit-commands-{}", std::process::id()));
        let (repo, user) = (t.join("repo"), t.join("user"));
        for (f, x) in [("repo/hello.ts", false), ("user/hello.ts", false), ("user/plain", true), ("user/notes", false), ("user/merge.ts", false)] {
            let f = t.join(f);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(&f, "").unwrap();
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(if x { 0o755 } else { 0o644 })).unwrap();
        }
        let dirs = [repo.clone(), user.clone()];
        assert_eq!(find_in(&dirs, "hello"), Some(repo.join("hello.ts")));
        assert_eq!(find_in(&dirs, "plain"), Some(user.join("plain")));
        for no in ["notes", "nope", "../repo/hello", "", "-x"] {
            assert_eq!(find_in(&dirs, no), None, "{no}");
        }
        assert_eq!(names_in(&dirs), ["hello", "plain"]);
        let _ = std::fs::remove_dir_all(&t);
    }
}
