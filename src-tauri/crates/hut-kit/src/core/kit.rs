//! kit calling kit: detached helpers (`kit setup-worktree`, `kit verify`), and what follows
//! main moving.
//!
//! Python: kit/bin/kit `spawn`, `spawn_verify`, `main_moved`, `after_main_moved`.
//!
//! kit runs itself as this binary ([`exe`]). [`kit_dir`] finds the checkout's `kit/` directory
//! (skills, workflows, templates, trace's client files) that install links from, or writes out the
//! copy this binary carries (core/data.rs) where there is no checkout.

use std::path::{Path, PathBuf};

use super::config::load;
use super::integration::integration;
use super::repo::{common_state, on_branch, MANIFEST};
use super::run::{git, Cmd};
use super::state::home;

/// This kit binary.
pub fn exe() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("kit"))
}

/// The link `kit install` puts beside the installed binary, naming the checkout's `kit/` dir.
pub const KIT_DIR_LINK: &str = "kit-dir";
/// The link installs before the port finished left there: the Python kit, `<kit>/bin/kit`.
pub const LEGACY_PYTHON_KIT_LINK: &str = "python-kit";

/// `KIT_DIR`'s value for the files this binary carries, whatever checkout is around.
pub const EMBEDDED: &str = "embedded";

fn is_kit(d: &Path) -> bool {
    d.join("install.sh").is_file() && d.join("standard").is_dir()
}

/// The directory with kit's files that is already on this machine: `$KIT_DIR`, else the `kit-dir`
/// link beside this binary (an installed copy; an older install's `python-kit` link works too), else
/// the nearest ancestor of this binary with `kit/install.sh` (a build in
/// `<repo>/src-tauri/target/...`), else, in a debug build, the checkout it was built from.
pub fn find_kit_dir() -> Result<Option<PathBuf>, String> {
    if let Some(d) = std::env::var_os("KIT_DIR").filter(|d| !d.is_empty()) {
        if d == EMBEDDED {
            return Ok(None);
        }
        let d = PathBuf::from(d);
        return if is_kit(&d) { Ok(Some(d)) } else { Err(format!("KIT_DIR={} is not a kit checkout's kit/ directory", d.display())) };
    }
    let exe = std::env::current_exe().and_then(std::fs::canonicalize).ok();
    let beside = exe.as_deref().and_then(Path::parent).and_then(|bin| {
        let link = std::fs::canonicalize(bin.join(KIT_DIR_LINK)).ok();
        let legacy = || {
            let py = std::fs::canonicalize(bin.join(LEGACY_PYTHON_KIT_LINK)).ok()?;
            Some(py.parent()?.parent()?.to_path_buf())
        };
        link.or_else(legacy).filter(|d| is_kit(d))
    });
    Ok(beside.or_else(|| exe.as_deref().and_then(|e| e.ancestors().skip(1).map(|d| d.join("kit")).find(|d| is_kit(d)))).or_else(|| {
        let built = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../kit"));
        if !cfg!(debug_assertions) {
            return None;
        }
        std::fs::canonicalize(built).ok().filter(|d| is_kit(d))
    }))
}

/// kit's files: [`find_kit_dir`], else the ones this binary carries, written out once per version.
pub fn kit_dir() -> Result<PathBuf, String> {
    if let Some(d) = find_kit_dir()? {
        return Ok(d);
    }
    let h = home();
    match super::data::current(&h) {
        Some(d) => Ok(d),
        None => super::data::write(&h).map_err(|e| format!("{}: {e}", super::data::dir(&h).display())),
    }
}

/// kit's files for an install into `home`: a checkout (this binary's, else the one the last install
/// read, while it is there), else the ones this binary carries, written afresh.
pub fn kit_dir_for_install(home: &Path) -> Result<PathBuf, String> {
    let own = std::fs::canonicalize(super::data::dir(home)).ok();
    let checkout = |d: &PathBuf| std::fs::canonicalize(d).ok() != own;
    if let Some(d) = find_kit_dir()?.filter(|d| own.is_none() || checkout(d)) {
        return Ok(d);
    }
    let last = home.join(".local").join("libexec").join("kit").join(KIT_DIR_LINK);
    if let Some(d) = std::fs::canonicalize(last).ok().filter(|d| is_kit(d) && checkout(d)) {
        return Ok(d);
    }
    super::data::write(home).map_err(|e| format!("{}: {e}", super::data::dir(home).display()))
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

/// PATH with the tool dirs a login shell has (hooks inherit a thin one), for a repo's own commands.
pub fn tool_path() -> String {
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
    path.join(":")
}

/// `kit verify ROOT`, detached and niced. A newer verify supersedes a running one itself. It runs in
/// ROOT, not where the landing did: a worktree's removal stops what runs in it (core::procs::reap).
pub fn spawn_verify(root: &Path) -> bool {
    Cmd::new("nice")
        .args(["-n", "15"])
        .arg(exe())
        .arg("verify")
        .arg(root)
        .cwd(root)
        .env("PATH", tool_path())
        .spawn_detached(None)
}

/// Main's sha if it moved since kit last saw it (and records it), else None. Only when the main
/// checkout is on the integration branch ([`on_branch`]: in a jj checkout, `@` on top of it).
pub fn main_moved(root: &Path) -> Option<String> {
    let branch = integration(root);
    let sha = git(root, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).filter(|s| !s.is_empty())?;
    if !on_branch(root, &branch) {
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

/// `secret.get(name)` through `kit secret get NAME` (this binary): the value, or Err with
/// secret.Missing's message ("no secret 'spaces'"). The value is never printed or logged.
pub fn secret_get(name: &str) -> Result<String, String> {
    let o = Cmd::new(exe()).args(["secret", "get", name]).output();
    if o.code == 127 {
        return Err(format!("no secret '{name}' (kit secret didn't run)"));
    }
    if o.ok() {
        return Ok(o.stdout.trim_end().to_string());
    }
    let e = o.stderr.trim();
    let e = e.strip_prefix("kit secret: ").unwrap_or(e);
    let e = e.split(". Store it with: ").next().unwrap_or(e);
    Err(if e.is_empty() { format!("no secret '{name}'") } else { e.to_string() })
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

    /// test_integration_branch's test_main_moved_follows_it (it called the Python in-process).
    #[test]
    fn main_moved_follows_the_integration_branch() {
        let d = std::env::temp_dir().join(format!("kit-main-moved-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = std::fs::canonicalize(&d).unwrap();
        let git = |args: &[&str]| {
            let o = std::process::Command::new("git").args(args).current_dir(&d).env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
            assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        };
        git(&["init", "-q", "-b", "master"]);
        std::fs::write(d.join(MANIFEST), "\n").unwrap();
        git(&["add", "-A"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
        assert!(main_moved(&d).is_some(), "master is the integration branch here, and it is new to kit");
        assert!(main_moved(&d).is_none(), "seen now");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A jj main checkout (HEAD detached at main, `@` on top of it) follows main too; a plain git
    /// checkout with HEAD detached doesn't.
    #[test]
    fn main_moved_follows_main_under_jj() {
        use crate::core::repo::testrepo;
        let (_t, root) = testrepo::repo("kit-main-moved-jj-");
        testrepo::git(&root, &["checkout", "-q", "--detach", "main"]);
        assert!(main_moved(&root).is_none(), "plain git, detached: not on main");
        testrepo::colocate(&root, false);
        assert!(main_moved(&root).is_some(), "jj's @ on top of main is on main");
        assert!(main_moved(&root).is_none(), "seen now");
    }
}
