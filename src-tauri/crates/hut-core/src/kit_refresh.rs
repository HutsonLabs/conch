//! Keeping an installed `kit` (crates/hut-kit) at the version Conch ships. The app and conch-server
//! each carry a kit; when one starts, [`refresh`] has it run `kit install --refresh`, which updates a
//! kit that is installed on the host and older, in the profile it was installed with. A host where
//! kit isn't installed is left alone: turning it on is the person's (Settings, or `conch-server
//! kit install --profile generic` on a remote host).
//!
//! `kit install` and `claude plugin …` both rewrite `~/.claude/settings.json`, so this takes the
//! Claude mods' lock (claude_mods.rs), and callers run it before that sync.

use std::path::{Path, PathBuf};
use std::time::Duration;

const LIMIT: Duration = Duration::from_secs(120);

/// Whether `kit install` has been run for `home` (and not undone), as
/// `~/.config/devkit/installed.json` says. None when it can't be told: the
/// file, or the home, can't be read, or it isn't kit's JSON. What undoes
/// something for want of kit acts on `Some(false)` alone.
pub fn known(home: &Path) -> Option<bool> {
    let text = match std::fs::read_to_string(home.join(".config/devkit/installed.json")) {
        Ok(t) => t,
        // kit deletes the file with its last profile.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && home.is_dir() => return Some(false),
        Err(_) => return None,
    };
    let v = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    Some(!v["profiles"].as_array()?.is_empty())
}

/// Whether kit is known to be installed for `home` ([`known`]).
pub fn installed(home: &Path) -> bool {
    known(home) == Some(true)
}

/// Have the kit `bin` gives (asked for only when one is installed) update the installed one. What it
/// said it did; None when there was nothing to do.
pub fn refresh(home: &Path, env: &[(String, String)], bin: impl FnOnce() -> Result<PathBuf, String>) -> Result<Option<String>, String> {
    if !installed(home) {
        return Ok(None);
    }
    let bin = bin()?;
    let _lock = crate::claude_mods::host_lock(home);
    let out = crate::claude_mods::run(&bin, &["install", "--refresh"], env, Some(home), LIMIT)?;
    match out.code {
        Some(0) => Ok(Some(out.stdout.trim().to_string()).filter(|s| !s.is_empty())),
        None => Err("kit install --refresh took too long and was stopped".into()),
        Some(c) => Err(format!("kit install --refresh exited {c}: {}", out.stderr.trim())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn fake(dir: &Path, body: &str) -> PathBuf {
        let bin = dir.join("kit");
        std::fs::write(&bin, format!("#!/bin/sh\necho \"$*\" >> \"$HOME/calls\"\n{body}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        bin
    }

    fn home(profiles: &str) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join(".config/devkit")).unwrap();
        std::fs::write(t.path().join(".config/devkit/installed.json"), format!(r#"{{"profiles": {profiles}}}"#)).unwrap();
        t
    }

    fn env(t: &tempfile::TempDir) -> Vec<(String, String)> {
        vec![("HOME".into(), t.path().display().to_string()), ("PATH".into(), "/usr/bin:/bin".into())]
    }

    #[test]
    fn an_installed_kit_is_refreshed() {
        let t = home(r#"["generic"]"#);
        let bin = fake(t.path(), "echo 'kit: updated 1 to 2'");
        assert_eq!(refresh(t.path(), &env(&t), || Ok(bin)), Ok(Some("kit: updated 1 to 2".into())));
        assert_eq!(std::fs::read_to_string(t.path().join("calls")).unwrap(), "install --refresh\n");
        let quiet = fake(t.path(), "");
        assert_eq!(refresh(t.path(), &env(&t), || Ok(quiet)), Ok(None));
        let bad = fake(t.path(), "echo nope >&2; exit 3");
        assert_eq!(refresh(t.path(), &env(&t), || Ok(bad)), Err("kit install --refresh exited 3: nope".into()));
    }

    #[test]
    fn only_a_missing_record_or_an_empty_one_is_no_kit() {
        assert_eq!(known(home(r#"["ops"]"#).path()), Some(true));
        assert_eq!(known(home("[]").path()), Some(false));
        let t = tempfile::tempdir().unwrap();
        assert_eq!(known(t.path()), Some(false));
        assert_eq!(known(&t.path().join("unmounted")), None);
        assert_eq!(known(home("null").path()), None);
        assert_eq!(known(home("broken").path()), None);
        // Something there that can't be read as a file.
        std::fs::create_dir_all(t.path().join(".config/devkit/installed.json")).unwrap();
        assert_eq!(known(t.path()), None);
    }

    #[test]
    fn a_host_without_kit_is_left_alone() {
        for t in [tempfile::tempdir().unwrap(), home("[]"), home("broken")] {
            assert_eq!(refresh(t.path(), &env(&t), || panic!("no kit is looked for")), Ok(None));
            assert!(!t.path().join(".conch").exists());
        }
    }
}
