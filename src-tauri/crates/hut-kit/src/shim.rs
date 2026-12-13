//! The Python fallback: a command whose module returns `Outcome::Unported`
//! runs in the Python kit instead, exec'd with the same argv, stdin and env,
//! so its exit code is the Python kit's own.
//!
//! The Python kit is `$KIT_PY`, else the `python-kit` link beside this binary
//! (what `kit install` leaves next to ~/.local/libexec/kit/kit), else
//! `kit/bin/kit` in the nearest ancestor of this binary that has one (a build in `<repo>/src-tauri/target/...`), else
//! the checkout this binary was built from. The interpreter is picked the way
//! kit/install.sh picks it: `$KIT_PYTHON`, then Homebrew's python3, then
//! python3.15 ... python3.11 on PATH, then other python3s, the first that is
//! 3.11 or newer (kit needs tomllib).

use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Runs argv (everything after `kit`) in the Python kit. Returns only when it
/// couldn't (on Unix the process is replaced); the result is the exit code.
pub fn exec(argv: &[OsString]) -> i32 {
    let kit = match kit_py() {
        Ok(kit) => kit,
        Err(e) => {
            eprintln!("kit: {e}");
            return 127;
        }
    };
    let Some(python) = python() else {
        eprintln!("kit: the Python kit needs python3 >= 3.11 (brew install python / apt install python3; or set KIT_PYTHON)");
        return 127;
    };
    let mut cmd = Command::new(&python);
    cmd.arg(&kit).args(argv);
    run(cmd, &python)
}

#[cfg(unix)]
fn run(mut cmd: Command, python: &Path) -> i32 {
    use std::os::unix::process::CommandExt;
    let err = cmd.exec();
    eprintln!("kit: can't run {}: {err}", python.display());
    127
}

#[cfg(not(unix))]
fn run(mut cmd: Command, python: &Path) -> i32 {
    match cmd.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(err) => {
            eprintln!("kit: can't run {}: {err}", python.display());
            127
        }
    }
}

/// The link `kit install` puts beside the installed binary, naming the Python kit.
pub const PYTHON_KIT_LINK: &str = "python-kit";

/// Where the Python kit is (see the module docs).
pub fn kit_py() -> Result<PathBuf, String> {
    let exe = env::current_exe().and_then(fs::canonicalize).ok();
    let found = if let Some(p) = env::var_os("KIT_PY").filter(|p| !p.is_empty()) {
        PathBuf::from(p)
    } else {
        // An installed copy (~/.local/libexec/kit/kit) has a `python-kit` link beside it, made
        // by `kit install`; a build in a checkout finds the checkout's kit/bin/kit above it.
        let installed = exe
            .as_deref()
            .and_then(Path::parent)
            .map(|d| d.join(PYTHON_KIT_LINK))
            .filter(|p| p.is_file());
        let beside = installed.or_else(|| {
            exe.as_deref().and_then(|exe| {
                exe.ancestors()
                    .skip(1)
                    .map(|d| d.join("kit/bin/kit"))
                    .find(|p| p.is_file())
            })
        });
        beside.unwrap_or_else(|| {
            PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../kit/bin/kit"))
        })
    };
    if !found.is_file() {
        return Err(format!(
            "can't find the Python kit at {} (set KIT_PY to kit/bin/kit)",
            found.display()
        ));
    }
    // A KIT_PY pointing back at this binary would exec itself forever.
    if exe.is_some() && fs::canonicalize(&found).ok() == exe {
        return Err(format!(
            "KIT_PY ({}) is this binary, not the Python kit",
            found.display()
        ));
    }
    Ok(found)
}

/// The first python3 that is 3.11 or newer, in kit/install.sh's order but
/// preferring Homebrew's. Returned as found (not resolved), so the Python
/// kit's `sys.executable` is the path it was run by.
pub fn python() -> Option<PathBuf> {
    let mut candidates: Vec<OsString> = Vec::new();
    candidates.extend(env::var_os("KIT_PYTHON").filter(|p| !p.is_empty()));
    candidates.push("/opt/homebrew/bin/python3".into());
    candidates.extend(
        (11..=15)
            .rev()
            .map(|minor| OsString::from(format!("python3.{minor}"))),
    );
    for c in [
        "/home/linuxbrew/.linuxbrew/bin/python3",
        "/usr/local/bin/python3",
        "python3",
    ] {
        candidates.push(c.into());
    }
    candidates
        .iter()
        .filter_map(|c| resolve(c))
        .find(|p| new_enough(p))
}

/// A command name or path to an executable file, the way `command -v` would.
fn resolve(name: &OsStr) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.components().count() > 1 {
        return executable(p).then(|| p.to_path_buf());
    }
    env::split_paths(&env::var_os("PATH")?)
        .map(|d| d.join(p))
        .find(|c| executable(c))
}

fn executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// 3.11 or newer. The version is read from the file name where it has one
/// (`python3.13`, or what `python3` links to, as Homebrew's does), which
/// saves starting an interpreter; otherwise python is asked.
fn new_enough(p: &Path) -> bool {
    let named = [Some(p.to_path_buf()), fs::canonicalize(p).ok()]
        .into_iter()
        .flatten()
        .find_map(|q| minor_of(q.file_name()?.to_str()?));
    match named {
        Some(minor) => minor >= 11,
        None => Command::new(p)
            .args(["-c", "import sys; sys.exit(sys.version_info < (3, 11))"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success()),
    }
}

/// `python3.13` → 13.
fn minor_of(file_name: &str) -> Option<u32> {
    file_name.strip_prefix("python3.")?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minor_from_names() {
        assert_eq!(minor_of("python3.15"), Some(15));
        assert_eq!(minor_of("python3.9"), Some(9));
        assert_eq!(minor_of("python3"), None);
        assert_eq!(minor_of("python3.12-config"), None);
    }

    #[test]
    fn finds_the_python_kit_in_this_checkout() {
        let kit = kit_py().expect("kit/bin/kit");
        assert!(fs::read_to_string(&kit)
            .unwrap()
            .starts_with("#!/usr/bin/env python3"));
    }

    #[test]
    fn resolves_paths_and_names() {
        assert_eq!(
            resolve(OsStr::new("/bin/sh")),
            Some(PathBuf::from("/bin/sh"))
        );
        assert!(resolve(OsStr::new("/nonexistent/python3")).is_none());
        assert!(resolve(OsStr::new("sh")).is_some());
    }
}
