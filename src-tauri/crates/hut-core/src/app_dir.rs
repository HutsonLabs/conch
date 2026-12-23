// The app's own dir under `$HOME`: `~/.conch` (releases through 26.12.15:
// `~/.term-hut`). History, agents, prompts, pane projects, the shell
// integration scripts, the server cache, and in `bin/` the holder binaries
// live shells run from and the `conch`/`th` links their PATH holds.
//
// Read old, write new, without ever splitting the dir in two:
//
// - [`under`] is the one dir every reader and writer uses: `~/.conch` when it
//   exists, else a `~/.term-hut` that is still a real dir (an install not
//   moved yet), else a fresh `~/.conch`.
// - [`migrate`] moves `~/.term-hut` to `~/.conch` once, on the app's own
//   machine at launch, and only while no holder runs there (a holder's shell
//   runs from `bin/` and has it on its PATH). Until it has moved, everything
//   keeps using `~/.term-hut`.
// - Wherever `~/.conch` is the dir, `~/.term-hut` is a link to it, kept
//   permanently: a fresh `under` makes it too. Older builds on the same host
//   (a holder or daemon from before an update, an SSH host's older server, a
//   crontab line, the Claude Code hook in ~/.claude/settings.json, the
//   `~/.term-hut/prompts/…` path a launch line carries) all name the old path
//   and keep working through it.
//
// An SSH host's dir is never moved: its server only resolves it, so a host
// set up by an older release keeps `~/.term-hut`, and a fresh host gets
// `~/.conch` with the link.

use std::path::{Path, PathBuf};

use crate::CoreError;

/// The dir's name under `$HOME`.
pub const NAME: &str = ".conch";

/// Its name through 26.12.15: a link to [`NAME`] once that is the dir.
pub const LEGACY_NAME: &str = ".term-hut";

/// The same resolution as [`under`] for a host-side `sh` script: sets
/// `HUT_APP_DIR` to the dir (creating a fresh `~/.conch` and its link when
/// there is neither).
pub const SHELL_RESOLVE: &str = r#"if [ -e "$HOME/.conch" ]; then HUT_APP_DIR="$HOME/.conch"
elif [ -d "$HOME/.term-hut" ]; then HUT_APP_DIR="$HOME/.term-hut"
else HUT_APP_DIR="$HOME/.conch"; mkdir -p "$HUT_APP_DIR" && { [ -e "$HOME/.term-hut" ] || [ -L "$HOME/.term-hut" ] || ln -s .conch "$HOME/.term-hut"; } 2>/dev/null || true
fi
"#;

/// The app dir under `home` (see the module docs). A fresh one is created,
/// with the `~/.term-hut` link, the first time it is asked for. Best effort:
/// on a home that can't be written the path is still `~/.conch`.
pub fn under(home: &Path) -> PathBuf {
    let new = home.join(NAME);
    if new.exists() {
        return new;
    }
    let old = home.join(LEGACY_NAME);
    if old.is_dir() {
        return old;
    }
    if std::fs::create_dir_all(&new).is_ok() {
        link_legacy(home);
    }
    new
}

/// `~/.term-hut` → `.conch`, unless something is already at the old path.
fn link_legacy(home: &Path) {
    let old = home.join(LEGACY_NAME);
    if std::fs::symlink_metadata(&old).is_err() {
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(NAME, &old);
    }
}

/// What [`migrate`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Migration {
    /// No `~/.term-hut` dir to move (none, or it is already the link).
    Nothing,
    /// `~/.conch` was there first; both are left as they are.
    NewExists,
    /// A holder is running: `~/.term-hut` stays the dir for now.
    HolderLive,
    /// Moved, and `~/.term-hut` links to `~/.conch`.
    Moved,
    /// The rename failed (the error is logged by the caller).
    Failed,
}

/// Move `~/.term-hut` to `~/.conch` once, when `~/.conch` isn't there and no
/// holder runs on this machine (`holders_live`). Leaves the old path a link.
pub fn migrate(home: &Path, holders_live: bool) -> Migration {
    let (old, new) = (home.join(LEGACY_NAME), home.join(NAME));
    if !std::fs::symlink_metadata(&old).is_ok_and(|m| m.is_dir()) {
        if new.is_dir() {
            link_legacy(home);
        }
        return Migration::Nothing;
    }
    if std::fs::symlink_metadata(&new).is_ok() {
        return Migration::NewExists;
    }
    if holders_live {
        return Migration::HolderLive;
    }
    if std::fs::rename(&old, &new).is_err() {
        return Migration::Failed;
    }
    link_legacy(home);
    Migration::Moved
}

/// `link` pointed at `exe`, swapped in atomically when it points elsewhere
/// (the `conch` and `th` links the app and conch-server keep on the PATH).
pub fn swap_link(link: &Path, exe: &Path) -> Result<(), CoreError> {
    if std::fs::read_link(link).is_ok_and(|t| t == exe) {
        return Ok(());
    }
    let dir = link.parent().expect("a link under $HOME has a parent");
    std::fs::create_dir_all(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
    let name = link.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    std::os::unix::fs::symlink(exe, &tmp).map_err(|e| CoreError::Io(format!("linking {}: {e}", tmp.display())))?;
    std::fs::rename(&tmp, link).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::Io(format!("replacing {}: {e}", link.display()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> tempfile_lite::Dir {
        tempfile_lite::Dir::new()
    }

    /// A throwaway `$HOME` (hut-core has no tempfile dependency).
    mod tempfile_lite {
        use std::path::{Path, PathBuf};
        use std::sync::atomic::{AtomicU64, Ordering};

        pub struct Dir(PathBuf);

        impl Dir {
            pub fn new() -> Dir {
                static N: AtomicU64 = AtomicU64::new(0);
                let p = std::env::temp_dir().join(format!("hut-appdir-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
                let _ = std::fs::remove_dir_all(&p);
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
            pub fn path(&self) -> &Path {
                &self.0
            }
        }

        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    fn link_of(p: &Path) -> Option<PathBuf> {
        std::fs::read_link(p).ok()
    }

    #[test]
    fn a_fresh_home_gets_conch_and_the_old_name_as_a_link() {
        let h = home();
        assert_eq!(under(h.path()), h.path().join(".conch"));
        assert!(std::fs::symlink_metadata(h.path().join(".conch")).unwrap().is_dir());
        assert_eq!(link_of(&h.path().join(".term-hut")), Some(PathBuf::from(".conch")));
    }

    #[test]
    fn an_unmoved_term_hut_is_still_the_dir() {
        let h = home();
        std::fs::create_dir_all(h.path().join(".term-hut/history")).unwrap();
        assert_eq!(under(h.path()), h.path().join(".term-hut"));
        assert!(!h.path().join(".conch").exists(), "nothing is split off into a new dir");
    }

    #[test]
    fn the_dir_moves_when_no_holder_runs() {
        let h = home();
        std::fs::create_dir_all(h.path().join(".term-hut/bin")).unwrap();
        std::fs::write(h.path().join(".term-hut/bin/hold-1"), "x").unwrap();
        assert_eq!(migrate(h.path(), false), Migration::Moved);
        assert_eq!(std::fs::read_to_string(h.path().join(".conch/bin/hold-1")).unwrap(), "x");
        assert_eq!(link_of(&h.path().join(".term-hut")), Some(PathBuf::from(".conch")));
        assert_eq!(std::fs::read_to_string(h.path().join(".term-hut/bin/hold-1")).unwrap(), "x", "the old path still works");
        assert_eq!(under(h.path()), h.path().join(".conch"));
        assert_eq!(migrate(h.path(), false), Migration::Nothing, "once");
    }

    #[test]
    fn a_live_holder_keeps_the_old_dir() {
        let h = home();
        std::fs::create_dir_all(h.path().join(".term-hut/bin")).unwrap();
        assert_eq!(migrate(h.path(), true), Migration::HolderLive);
        assert!(std::fs::symlink_metadata(h.path().join(".term-hut")).unwrap().is_dir());
        assert!(!h.path().join(".conch").exists());
        assert_eq!(under(h.path()), h.path().join(".term-hut"), "everything reads the old one meanwhile");
        // The next launch with no holder left moves it.
        assert_eq!(migrate(h.path(), false), Migration::Moved);
    }

    #[test]
    fn a_conch_dir_already_there_is_never_replaced() {
        let h = home();
        for (dir, v) in [(".term-hut", "old"), (".conch", "new")] {
            std::fs::create_dir_all(h.path().join(dir)).unwrap();
            std::fs::write(h.path().join(dir).join("f"), v).unwrap();
        }
        assert_eq!(migrate(h.path(), false), Migration::NewExists);
        assert_eq!(std::fs::read_to_string(h.path().join(".conch/f")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(h.path().join(".term-hut/f")).unwrap(), "old");
        assert_eq!(under(h.path()), h.path().join(".conch"), "the new one wins");
    }

    #[test]
    fn nothing_to_move_still_links_an_existing_conch() {
        let h = home();
        assert_eq!(migrate(h.path(), false), Migration::Nothing);
        assert!(!h.path().join(".conch").exists(), "migrate creates nothing on its own");
        std::fs::create_dir_all(h.path().join(".conch")).unwrap();
        assert_eq!(migrate(h.path(), false), Migration::Nothing);
        assert_eq!(link_of(&h.path().join(".term-hut")), Some(PathBuf::from(".conch")));
    }

    /// The script resolves as `under` does.
    #[test]
    fn the_shell_resolution_matches() {
        let run = |h: &Path| {
            let out = std::process::Command::new("sh")
                .args(["-c", &format!("{SHELL_RESOLVE}printf %s \"$HUT_APP_DIR\"")])
                .env("HOME", h)
                .output()
                .unwrap();
            PathBuf::from(String::from_utf8(out.stdout).unwrap())
        };
        let h = home();
        std::fs::create_dir_all(h.path().join(".term-hut")).unwrap();
        assert_eq!(run(h.path()), h.path().join(".term-hut"));
        assert_eq!(migrate(h.path(), false), Migration::Moved);
        assert_eq!(run(h.path()), h.path().join(".conch"));
        let fresh = home();
        assert_eq!(run(fresh.path()), fresh.path().join(".conch"));
        assert!(fresh.path().join(".conch").is_dir());
        assert_eq!(link_of(&fresh.path().join(".term-hut")), Some(PathBuf::from(".conch")));
    }
}
