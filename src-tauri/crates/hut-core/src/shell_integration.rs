// shell_integration: OSC 133 command marks and OSC 7 cwd reports for a
// local shell that doesn't already send them, without touching a dotfile.
//
// The UI reads both (ui/src/terminals.js): 133 A/B/C/D delimit a prompt,
// the typed command, its run and its exit (`133;D;<status>`), which is what
// command blocks, exit chips and prompt jump stand on; `7;file://host/path`
// is the shell's own word on its cwd. Until now they came only from a snippet
// the user pasted into ~/.zshrc. Here a local shell gets them on spawn:
//
// - zsh: `ZDOTDIR` points at a shim directory whose `.zshenv` puts the
//   user's ZDOTDIR back (so .zprofile, .zshrc, .zlogin and every nested zsh
//   are theirs), sources their `.zshenv`, and defers the hooks to the first
//   prompt, after .zshrc has run.
// - bash: `--rcfile` a script that reads what a login bash would
//   (/etc/profile, then the first of ~/.bash_profile, ~/.bash_login,
//   ~/.profile; bash ignores --rcfile in a login shell, so the login half is
//   done by hand) and then adds a PROMPT_COMMAND and a DEBUG-trap preexec.
// - fish: `XDG_DATA_DIRS` gains a directory whose fish/vendor_conf.d holds a
//   script with fish_prompt / fish_preexec / fish_postexec handlers. The
//   script takes its entry back off XDG_DATA_DIRS.
//
// Any other shell is spawned as before (`-l`), and so is everything when the
// setting is off (`dir` None).
//
// The guard is `CONCH_SHELL_INTEGRATION` (the scripts' directory): each
// script installs only when it is set and unsets it as it does, so a script
// sourced twice installs once and a nested shell (which may still find
// ZDOTDIR's successor or XDG_DATA_DIRS pointing our way) installs nothing.
// And a prompt that already marks itself is left alone: a PS1 or
// PROMPT_COMMAND carrying `133;`, or the zsh snippet's own `_th_precmd`.
//
// Releases through 26.12.15 named the guard `TERM_HUT_SHELL_INTEGRATION` and
// zsh's saved ZDOTDIR `TERM_HUT_ZDOTDIR` (crate::env). The scripts live in
// one dir per host that every version writes, and an SSH host's server can
// be older or newer than the app, so the scripts on disk may be another
// version's than the launcher's: a launch sets both names, and the scripts
// take either (the new one first) and unset both.
//
// A local holder's shell gets the same: the holder is handed the integrated
// shell's argv and environment. A remote one (an SSH host's, or one the
// daemon's `term.spawn` starts) gets it from its holder: `conch-server hold
// --shell-integration` installs these scripts under the host's own HOME and
// calls [`launch`] there (conch_server::hold::integrate), since only the host
// knows its shell and environment.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::CoreError;

/// The variable the scripts take as their go-ahead (and consume). Set
/// under its old name too (`crate::env::names`).
pub const GUARD: &str = crate::env::SHELL_INTEGRATION;

/// zsh's shim directory restores the user's ZDOTDIR from this, when they had
/// one; without it the shim unsets ZDOTDIR. Set under its old name too.
pub const ZDOTDIR_SAVE: &str = crate::env::ZDOTDIR;

/// fish's search path when XDG_DATA_DIRS is unset (the XDG spec's default).
const XDG_DATA_DIRS_DEFAULT: &str = "/usr/local/share:/usr/share";

const ZSHENV: &str = include_str!("shell_integration/zshenv");
const BASH_RC: &str = include_str!("shell_integration/term-hut.bash");
const FISH_CONF: &str = include_str!("shell_integration/term-hut.fish");

/// The shells we know how to integrate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Zsh,
    Bash,
    Fish,
}

/// Which shell `path` is, by its basename (a login shell's `-zsh` too).
pub fn detect(path: &str) -> Option<Shell> {
    let name = Path::new(path).file_name()?.to_str()?;
    match name.trim_start_matches('-') {
        "zsh" => Some(Shell::Zsh),
        "bash" => Some(Shell::Bash),
        "fish" => Some(Shell::Fish),
        _ => None,
    }
}

/// `<home>/.conch/shell-integration` (the app dir, `crate::app_dir`).
pub fn dir(home: &Path) -> PathBuf {
    crate::app_dir::under(home).join("shell-integration")
}

/// `dir`'s files, relative to it, with their contents.
fn files() -> [(&'static str, &'static str); 3] {
    [
        ("zsh/.zshenv", ZSHENV),
        ("bash/term-hut.bash", BASH_RC),
        ("xdg/fish/vendor_conf.d/term-hut.fish", FISH_CONF),
    ]
}

/// Write the scripts under `dir`. A file already holding the right bytes is
/// left alone; one that doesn't is replaced atomically, since a shell can
/// start reading it at any moment.
pub fn install(dir: &Path) -> Result<(), CoreError> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    for (rel, body) in files() {
        let path = dir.join(rel);
        if std::fs::read(&path).is_ok_and(|b| b == body.as_bytes()) {
            continue;
        }
        let parent = path.parent().expect("a script has a parent");
        std::fs::create_dir_all(parent)?;
        let tmp = parent.join(format!(".tmp.{}.{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        std::fs::write(&tmp, body)?;
        std::fs::rename(&tmp, &path)?;
    }
    Ok(())
}

/// How to start `shell`: its args after the binary, and the variables to
/// set on top of what it inherits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// The login shell `shell`, integrated through the scripts in `dir` (see
/// [`install`]) when there is one and the shell is one we know. `getenv`
/// reads the environment the shell will inherit (for the ZDOTDIR and
/// XDG_DATA_DIRS it already has).
pub fn launch(shell: &str, dir: Option<&Path>, getenv: impl Fn(&str) -> Option<String>) -> Launch {
    let plain = Launch { args: vec!["-l".into()], env: vec![] };
    let (Some(dir), Some(kind)) = (dir, detect(shell)) else { return plain };
    let s = |p: PathBuf| p.to_string_lossy().into_owned();
    let both = |name: &str, value: &str| crate::env::names(name).into_iter().map(|n| (n.to_string(), value.to_string())).collect::<Vec<_>>();
    let mut env = both(GUARD, &s(dir.to_path_buf()));
    let args = match kind {
        Shell::Zsh => {
            if let Some(z) = getenv("ZDOTDIR").filter(|v| !v.is_empty()) {
                env.extend(both(ZDOTDIR_SAVE, &z));
            }
            env.push(("ZDOTDIR".into(), s(dir.join("zsh"))));
            vec!["-l".into()]
        }
        Shell::Bash => vec!["--rcfile".into(), s(dir.join("bash/term-hut.bash")), "-i".into()],
        Shell::Fish => {
            let rest = getenv("XDG_DATA_DIRS")
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| XDG_DATA_DIRS_DEFAULT.into());
            env.push(("XDG_DATA_DIRS".into(), format!("{}:{rest}", s(dir.join("xdg")))));
            vec!["-l".into()]
        }
    };
    Launch { args, env }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIR: &str = "/h/.conch/shell-integration";

    fn none(_: &str) -> Option<String> {
        None
    }

    fn env_of(l: &Launch, k: &str) -> Option<String> {
        l.env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
    }

    #[test]
    fn detects_shells_by_basename() {
        assert_eq!(detect("/bin/zsh"), Some(Shell::Zsh));
        assert_eq!(detect("-zsh"), Some(Shell::Zsh));
        assert_eq!(detect("/opt/homebrew/bin/bash"), Some(Shell::Bash));
        assert_eq!(detect("/usr/local/bin/fish"), Some(Shell::Fish));
        assert_eq!(detect("/bin/sh"), None);
        assert_eq!(detect("/usr/bin/nu"), None);
        assert_eq!(detect("/bin/zsh-5.9"), None);
    }

    #[test]
    fn off_or_unknown_is_the_plain_login_shell() {
        let plain = Launch { args: vec!["-l".into()], env: vec![] };
        assert_eq!(launch("/bin/zsh", None, none), plain);
        assert_eq!(launch("/bin/sh", Some(Path::new(DIR)), none), plain);
    }

    #[test]
    fn zsh_gets_the_zdotdir_shim() {
        let l = launch("/bin/zsh", Some(Path::new(DIR)), none);
        assert_eq!(l.args, ["-l"]);
        assert_eq!(env_of(&l, "ZDOTDIR").as_deref(), Some("/h/.conch/shell-integration/zsh"));
        assert_eq!(env_of(&l, GUARD).as_deref(), Some(DIR));
        assert_eq!(env_of(&l, "TERM_HUT_SHELL_INTEGRATION").as_deref(), Some(DIR), "for an older script on disk");
        assert_eq!(env_of(&l, ZDOTDIR_SAVE), None, "no ZDOTDIR of the user's to put back");
    }

    #[test]
    fn zsh_keeps_the_users_zdotdir_for_the_shim_to_restore() {
        let l = launch("/bin/zsh", Some(Path::new(DIR)), |k| (k == "ZDOTDIR").then(|| "/h/.config/zsh".into()));
        assert_eq!(env_of(&l, ZDOTDIR_SAVE).as_deref(), Some("/h/.config/zsh"));
        assert_eq!(env_of(&l, "TERM_HUT_ZDOTDIR").as_deref(), Some("/h/.config/zsh"), "for an older shim on disk");
        assert_eq!(env_of(&l, "ZDOTDIR").as_deref(), Some("/h/.conch/shell-integration/zsh"));
    }

    #[test]
    fn bash_gets_the_rcfile() {
        let l = launch("/bin/bash", Some(Path::new(DIR)), none);
        assert_eq!(l.args, ["--rcfile", "/h/.conch/shell-integration/bash/term-hut.bash", "-i"]);
        let guard = |n: &str| (n.to_string(), DIR.to_string());
        assert_eq!(l.env, [guard("CONCH_SHELL_INTEGRATION"), guard("TERM_HUT_SHELL_INTEGRATION")]);
    }

    #[test]
    fn fish_gets_a_vendor_conf_dir_in_front_of_xdg_data_dirs() {
        let l = launch("/usr/local/bin/fish", Some(Path::new(DIR)), none);
        assert_eq!(l.args, ["-l"]);
        assert_eq!(
            env_of(&l, "XDG_DATA_DIRS").as_deref(),
            Some("/h/.conch/shell-integration/xdg:/usr/local/share:/usr/share")
        );
        let l = launch("fish", Some(Path::new(DIR)), |k| (k == "XDG_DATA_DIRS").then(|| "/nix/share".into()));
        assert_eq!(env_of(&l, "XDG_DATA_DIRS").as_deref(), Some("/h/.conch/shell-integration/xdg:/nix/share"));
        assert_eq!(env_of(&l, GUARD).as_deref(), Some(DIR));
    }

    #[test]
    fn install_writes_every_script_where_launch_points() {
        let dir = std::env::temp_dir().join(format!("hut-si-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        install(&dir).unwrap();
        assert!(dir.join("zsh/.zshenv").is_file());
        assert!(dir.join("bash/term-hut.bash").is_file());
        assert!(dir.join("xdg/fish/vendor_conf.d/term-hut.fish").is_file());
        // A stale script is replaced, a current one left as it is.
        std::fs::write(dir.join("zsh/.zshenv"), "old").unwrap();
        install(&dir).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("zsh/.zshenv")).unwrap(), ZSHENV);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every script emits the sequences the UI parses, and honors the guard.
    #[test]
    fn scripts_speak_the_uis_sequences() {
        for (name, body) in [("zsh", ZSHENV), ("bash", BASH_RC), ("fish", FISH_CONF)] {
            for needle in ["133;A", "133;B", "133;C", "133;D;", "7;file://", GUARD, "TERM_HUT_SHELL_INTEGRATION"] {
                assert!(body.contains(needle), "{name} script lacks {needle}");
            }
        }
    }
}
