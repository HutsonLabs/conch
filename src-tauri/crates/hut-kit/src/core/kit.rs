//! kit calling kit: detached helpers (`kit setup-worktree`, `kit verify`), and what follows
//! main moving.
//!
//! Python: kit/bin/kit `spawn`, `spawn_verify`, `main_moved`, `after_main_moved`.
//!
//! kit runs itself as this binary ([`exe`]): a ported command runs here, an unported one falls
//! through to the Python kit (crate::shim), so these keep working as the port proceeds.

use std::path::{Path, PathBuf};

use super::config::load;
use super::integration::integration;
use super::repo::{common_state, current_branch, MANIFEST};
use super::run::{git, Cmd};
use super::state::home;

/// This kit binary.
pub fn exe() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("kit"))
}

/// How to run kit as a command line: `[exe]` (what kit's merge tools are given).
pub fn argv() -> Vec<String> {
    vec![exe().to_string_lossy().into_owned()]
}

/// `kit <args>` detached (its own session, stdin closed), output appended to `log` or dropped,
/// so a hook returns at once.
pub fn spawn(args: &[&str], log: Option<&Path>) -> bool {
    Cmd::new(exe()).args(args).spawn_detached(log)
}

/// `kit <args>`, waited for, its output dropped. Its exit code.
pub fn run_quiet(args: &[&str], cwd: &Path) -> i32 {
    Cmd::new(exe()).args(args).cwd(cwd).output().code
}

/// `kit verify ROOT`, detached and niced, with the tool dirs a login shell has on PATH (hooks
/// inherit a thin one). A newer verify supersedes a running one itself.
pub fn spawn_verify(root: &Path) -> bool {
    let h = home();
    let extra = [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/opt/homebrew/opt/rustup/bin"),
        PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
        h.join(".cargo/bin"),
        PathBuf::from("/usr/local/bin"),
        h.join(".local/bin"),
        h.join(".bun/bin"),
    ];
    let mut path: Vec<String> = extra.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    path.push(std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()));
    Cmd::new("nice")
        .args(["-n", "15"])
        .arg(exe())
        .arg("verify")
        .arg(root)
        .env("PATH", path.join(":"))
        .spawn_detached(None)
}

/// Main's sha if it moved since kit last saw it (and records it), else None. Only when the main
/// checkout is on the integration branch.
pub fn main_moved(root: &Path) -> Option<String> {
    let branch = integration(root);
    let sha = git(root, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).filter(|s| !s.is_empty())?;
    if current_branch(root).as_deref() != Some(branch.as_str()) {
        return None;
    }
    let seen = common_state(root).join("main.seen");
    if std::fs::read_to_string(&seen).is_ok_and(|s| s == sha) {
        return None;
    }
    let _ = std::fs::write(&seen, &sha);
    Some(sha)
}

/// What follows main moving: rebuild main's derived files (sync's `locked_sync`, derive only),
/// then verify in the background when [`wants_verify`].
pub fn after_main_moved(root: &Path) {
    if main_moved(root).is_none() {
        return;
    }
    if root.join(MANIFEST).is_file() {
        let _ = crate::sync::sync::locked_sync(root, false, true);
    }
    if wants_verify(root) {
        spawn_verify(root);
    }
}

/// Whether main moving should run `kit verify`: the repo has `[[check]]`s, or a verify state
/// exists that must follow main (checks removed: a verify with none records green for the new
/// sha rather than leaving an old red).
pub fn wants_verify(root: &Path) -> bool {
    load(root).ok().flatten().is_some_and(|m| !m.check.is_empty()) || common_state(root).join("verify.json").is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_follows_main_with_checks_or_a_past_verify() {
        let d = std::env::temp_dir().join(format!("kit-wants-verify-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = std::fs::canonicalize(&d).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&d).output().unwrap();
        assert!(!wants_verify(&d), "no checks, never verified");
        std::fs::write(d.join(MANIFEST), "[[check]]\nname = \"t\"\nrun = \"true\"\n").unwrap();
        assert!(wants_verify(&d));
        std::fs::write(d.join(MANIFEST), "").unwrap();
        assert!(!wants_verify(&d));
        std::fs::write(common_state(&d).join("verify.json"), "{\"status\": \"red\"}").unwrap();
        assert!(wants_verify(&d), "a red state left by removed checks is re-verified");
        std::fs::remove_file(d.join(MANIFEST)).unwrap();
        assert!(wants_verify(&d), "even with the manifest gone");
        let _ = std::fs::remove_dir_all(&d);
    }
}
