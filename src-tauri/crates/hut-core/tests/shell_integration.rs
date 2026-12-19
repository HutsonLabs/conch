//! Shell integration (Spaces #24): a plain local zsh, bash or fish spawned
//! through `Ptys` with the integration scripts emits the OSC 133 marks and
//! OSC 7 cwd reports ui/src/terminals.js parses, while the user's own
//! startup files still run, and leaves a prompt that already marks itself
//! alone.
//!
//! Each test runs a real shell with its own temp `$HOME` (passed in the
//! spawn's env, so the user's dotfiles are never read) and its own scripts
//! directory. A shell that isn't installed skips its tests.

mod support;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use hut_core::pty::{Ptys, SpawnPty};
use hut_core::shell_integration;

use support::{eventually, Recorder, TempDir};

const WAIT: Duration = Duration::from_secs(15);

const A: &str = "\x1b]133;A\x07";
const B: &str = "\x1b]133;B\x07";
const C: &str = "\x1b]133;C\x07";

/// The shell's binary, or None (and a note) when it isn't installed.
fn find(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let found = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        .map(PathBuf::from)
        .into_iter()
        .chain(std::env::split_paths(&path))
        .map(|d| d.join(name))
        .find(|p| p.is_file());
    if found.is_none() {
        eprintln!("skipped: {name} is not installed");
    }
    found
}

/// One shell under test: its home, its scripts, its terminal.
struct Run {
    home: TempDir,
    _scripts: TempDir,
    ptys: Ptys,
    rec: Arc<Recorder>,
    gen: u64,
}

/// Who starts the shell: this version's launcher (`shell_integration::launch`,
/// both variable names), or one from a release through 26.12.15, which set
/// only `TERM_HUT_SHELL_INTEGRATION` / `TERM_HUT_ZDOTDIR` — an SSH host's
/// older server running the scripts a newer one wrote.
#[derive(Clone, Copy, PartialEq)]
enum Launcher {
    Current,
    Legacy,
}

/// An executable that starts `shell` the way a 26.12.15 launcher did, with
/// the scripts in `scripts`. Its name is no shell's, so the pty spawns it
/// unintegrated and it does the old launcher's part itself.
fn legacy_launcher(dir: &Path, shell: &Path, scripts: &Path) -> PathBuf {
    let (s, sh) = (scripts.display(), shell.display());
    let body = match shell_integration::detect(&sh.to_string()).expect("a shell we integrate") {
        shell_integration::Shell::Zsh => format!("export TERM_HUT_SHELL_INTEGRATION='{s}' ZDOTDIR='{s}/zsh'\nexec '{sh}' -l"),
        shell_integration::Shell::Bash => {
            format!("export TERM_HUT_SHELL_INTEGRATION='{s}'\nexec '{sh}' --rcfile '{s}/bash/term-hut.bash' -i")
        }
        shell_integration::Shell::Fish => {
            format!("export TERM_HUT_SHELL_INTEGRATION='{s}' XDG_DATA_DIRS='{s}/xdg:/usr/local/share:/usr/share'\nexec '{sh}' -l")
        }
    };
    let path = dir.join("old-launcher");
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

impl Run {
    /// Spawn `shell` with `home`'s dotfiles (written by `dotfiles` first).
    fn start(shell: &Path, dotfiles: &[(&str, &str)]) -> Run {
        Run::start_by(Launcher::Current, shell, dotfiles)
    }

    fn start_by(launcher: Launcher, shell: &Path, dotfiles: &[(&str, &str)]) -> Run {
        let home = TempDir::new("si-home");
        for (rel, body) in dotfiles {
            let p = home.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
        }
        let scripts = TempDir::new("si-scripts");
        shell_integration::install(scripts.path()).unwrap();
        let (shell, integration) = match launcher {
            Launcher::Current => (shell.to_path_buf(), Some(scripts.path().to_path_buf())),
            Launcher::Legacy => (legacy_launcher(home.path(), shell, scripts.path()), None),
        };
        let rec = Recorder::new();
        let ptys = Ptys::new(rec.sink());
        let gen = ptys
            .spawn(SpawnPty {
                term_id: "t1".into(),
                cwd: Some(home.path().to_string_lossy().into_owned()),
                cols: 120,
                rows: 40,
                shell: Some(shell.to_string_lossy().into_owned()),
                env: vec![
                    ("HOME".into(), home.path().to_string_lossy().into_owned()),
                    ("XDG_CONFIG_HOME".into(), home.join(".config").to_string_lossy().into_owned()),
                    // No ZDOTDIR of the developer's leaks in.
                    ("ZDOTDIR".into(), String::new()),
                    ("BASH_SILENCE_DEPRECATION_WARNING".into(), "1".into()),
                ],
                integration,
            })
            .unwrap();
        Run { home, _scripts: scripts, ptys, rec, gen }
    }

    fn output(&self) -> String {
        let bytes: Vec<u8> = self
            .rec
            .named("pty://output/t1")
            .iter()
            .filter(|p| p["gen"] == self.gen)
            .flat_map(|p| hut_core::pane_io::output_bytes(p).unwrap())
            .collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn saw(&self, needle: &str) -> bool {
        eventually(WAIT, || self.output().contains(needle))
    }

    fn count(&self, needle: &str) -> usize {
        self.output().matches(needle).count()
    }

    fn run(&self, cmd: &str) {
        self.ptys.write("t1", format!("{cmd}\n").as_bytes()).unwrap();
    }
}

/// The common assertions, once the shell's startup files have printed
/// `rc-ran-42`: marks around commands, exits on D, OSC 7 for the cwd, and
/// the guard consumed (a nested shell doesn't inherit it).
fn assert_integrated(r: &Run) {
    assert!(r.saw("rc-ran-42"), "the user's startup file didn't run: {:?}", r.output());
    assert!(r.saw(B), "no prompt mark: {:?}", r.output());
    assert!(r.output().contains(A), "{:?}", r.output());
    let home = r.home.path().to_string_lossy().into_owned();
    assert!(r.output().contains("\x1b]7;file://"), "no OSC 7: {:?}", r.output());
    assert!(r.output().contains(&format!("{home}\x07")), "OSC 7 lacks the cwd: {:?}", r.output());

    r.run("false");
    assert!(r.saw("\x1b]133;D;1\x07"), "no D with false's status: {:?}", r.output());
    assert!(r.output().contains(C), "{:?}", r.output());

    r.run("cd / && echo \"guard[$CONCH_SHELL_INTEGRATION$TERM_HUT_SHELL_INTEGRATION]-$((6*7))\"");
    assert!(r.saw("guard[]-42"), "the guard leaked to the shell's children: {:?}", r.output());
    assert!(r.saw("\x1b]133;D;0\x07"), "{:?}", r.output());
    assert!(r.saw("/\x07\x1b]133;A"), "OSC 7 didn't follow the cd: {:?}", r.output());
    // One A per prompt: the startup prompt, after false, after cd.
    assert!(eventually(WAIT, || r.count(A) >= 3), "{:?}", r.output());
    assert!(eventually(WAIT, || r.count(A) == r.count(B)), "{:?}", r.output());
    // A bare Enter runs nothing: no C, no D.
    let (c, d) = (r.count(C), r.count("\x1b]133;D;"));
    r.run("");
    assert!(eventually(WAIT, || r.count(A) >= 4), "{:?}", r.output());
    assert_eq!((r.count(C), r.count("\x1b]133;D;")), (c, d), "{:?}", r.output());
}

// --- zsh -------------------------------------------------------------------------

#[test]
fn zsh_emits_marks_and_cwd_and_runs_the_users_files() {
    let Some(zsh) = find("zsh") else { return };
    let r = Run::start(
        &zsh,
        &[
            (".zshenv", "export TH_ENV=env-ok\n"),
            (".zshrc", "PS1='zsh$ '\necho rc-ran-$((40+2))\n"),
        ],
    );
    assert_integrated(&r);
    // .zshenv ran too, and ZDOTDIR is the user's (unset) again.
    r.run("echo \"$TH_ENV zd[$ZDOTDIR]\"");
    assert!(r.saw("env-ok zd[]"), "{:?}", r.output());
}

#[test]
fn zsh_with_its_own_marks_is_left_alone() {
    let Some(zsh) = find("zsh") else { return };
    // The snippet the UI hands out defines _th_precmd.
    let rc = "_th_precmd() { printf '\\e]133;A;mine\\a' }\nprecmd_functions+=(_th_precmd)\necho rc-ran-$((40+2))\n";
    let r = Run::start(&zsh, &[(".zshrc", rc)]);
    assert!(r.saw("rc-ran-42"), "{:?}", r.output());
    assert!(r.saw("133;A;mine"), "{:?}", r.output());
    r.run("echo done-$((1+1))");
    assert!(r.saw("done-2"), "{:?}", r.output());
    assert!(r.saw("133;A;mine"), "{:?}", r.output());
    assert!(!r.output().contains(A) && !r.output().contains(B), "double marks: {:?}", r.output());
}

// --- bash ------------------------------------------------------------------------

#[test]
fn bash_emits_marks_and_cwd_and_runs_the_users_files() {
    let Some(bash) = find("bash") else { return };
    let r = Run::start(
        &bash,
        &[
            // What a login bash reads; it sources .bashrc, as most do.
            (".bash_profile", "export TH_PROFILE=profile-ok\n. ~/.bashrc\n"),
            (".bashrc", "PS1='bash$ '\nPROMPT_COMMAND='TH_PC=pc-ok;'\necho rc-ran-$((40+2))\n"),
        ],
    );
    assert_integrated(&r);
    // The user's PROMPT_COMMAND (with its trailing `;`) still runs.
    r.run("echo \"$TH_PROFILE $TH_PC\"");
    assert!(r.saw("profile-ok pc-ok"), "{:?}", r.output());
}

#[test]
fn bash_with_its_own_marks_is_left_alone() {
    let Some(bash) = find("bash") else { return };
    let rc = "PROMPT_COMMAND='printf \"\\e]133;A;mine\\a\"'\necho rc-ran-$((40+2))\n";
    let r = Run::start(&bash, &[(".bash_profile", rc)]);
    assert!(r.saw("rc-ran-42"), "{:?}", r.output());
    assert!(r.saw("133;A;mine"), "{:?}", r.output());
    r.run("echo done-$((1+1))");
    assert!(r.saw("done-2"), "{:?}", r.output());
    assert!(!r.output().contains(A) && !r.output().contains(C), "double marks: {:?}", r.output());
}

// --- fish ------------------------------------------------------------------------

#[test]
fn fish_emits_marks_and_cwd_and_runs_the_users_files() {
    let Some(fish) = find("fish") else { return };
    let r = Run::start(
        &fish,
        &[(".config/fish/config.fish", "function fish_prompt; echo -n 'fish> '; end\necho rc-ran-(math 40 + 2)\n")],
    );
    assert!(r.saw("rc-ran-42"), "the user's config.fish didn't run: {:?}", r.output());
    assert!(r.saw(B), "no prompt mark: {:?}", r.output());
    assert!(r.output().contains("\x1b]7;file://"), "no OSC 7: {:?}", r.output());
    r.run("false");
    assert!(r.saw("\x1b]133;D;1"), "no D with false's status: {:?}", r.output());
    r.run("echo \"guard[$CONCH_SHELL_INTEGRATION$TERM_HUT_SHELL_INTEGRATION]-\"(math 6 '*' 7)");
    assert!(r.saw("guard[]-42"), "the guard leaked: {:?}", r.output());
    // The scripts' directory is off XDG_DATA_DIRS again.
    r.run("string join , -- $XDG_DATA_DIRS; echo xdg-done");
    assert!(r.saw("xdg-done"), "{:?}", r.output());
    assert!(!r.output().contains("si-scripts"), "{:?}", r.output());
}

// --- an older launcher ------------------------------------------------------------
//
// The scripts on a host are whichever version wrote them last, and an SSH
// host's server can be older than the app: these scripts still install for a
// launcher that sets only the TERM_HUT_* names, and consume them.

#[test]
fn zsh_integrates_for_a_launcher_that_sets_only_the_old_names() {
    let Some(zsh) = find("zsh") else { return };
    let r = Run::start_by(Launcher::Legacy, &zsh, &[(".zshrc", "PS1='zsh$ '\necho rc-ran-$((40+2))\n")]);
    assert_integrated(&r);
    r.run("echo \"zd[$ZDOTDIR]\"");
    assert!(r.saw("zd[]"), "{:?}", r.output());
}

#[test]
fn bash_integrates_for_a_launcher_that_sets_only_the_old_names() {
    let Some(bash) = find("bash") else { return };
    let r = Run::start_by(Launcher::Legacy, &bash, &[(".bash_profile", "PS1='bash$ '\necho rc-ran-$((40+2))\n")]);
    assert_integrated(&r);
}

#[test]
fn fish_integrates_for_a_launcher_that_sets_only_the_old_names() {
    let Some(fish) = find("fish") else { return };
    let r = Run::start_by(
        Launcher::Legacy,
        &fish,
        &[(".config/fish/config.fish", "function fish_prompt; echo -n 'fish> '; end\necho rc-ran-(math 40 + 2)\n")],
    );
    assert!(r.saw("rc-ran-42"), "{:?}", r.output());
    assert!(r.saw(B), "no prompt mark: {:?}", r.output());
    r.run("echo \"guard[$CONCH_SHELL_INTEGRATION$TERM_HUT_SHELL_INTEGRATION]-\"(math 6 '*' 7)");
    assert!(r.saw("guard[]-42"), "the guard leaked: {:?}", r.output());
}
