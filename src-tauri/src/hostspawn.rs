//! Running host commands from inside a Flatpak sandbox.
//!
//! term.hut is a terminal, an editor, and a fleet view over agents — every one
//! of those is the user's own tooling: their `$SHELL` with their dotfiles,
//! their `git`, their `claude`, the language servers `bunx` fetches, whatever
//! `zmx` they installed through homebrew or nix or mise. None of that exists
//! inside a Flatpak runtime, and none of it can be shipped in one: the whole
//! point is that it is *theirs*.
//!
//! So the Flatpak build takes the escape hatch every full-featured terminal on
//! Flathub takes (Ptyxis, Konsole, VSCodium): it holds `--talk-name=
//! org.freedesktop.Flatpak` and runs commands on the host through
//! `flatpak-spawn --host`. That is a sandbox escape, and the listing says so.
//! The alternative — a shell in a box that can see none of the user's machine
//! — is not the app they installed.
//!
//! Everything here is inert outside a Flatpak: `under_flatpak()` is false on
//! every other Linux install and the whole module is `cfg`'d away on macOS, so
//! the deb and the .app take exactly the code path they always did.
//!
//! ## What crosses the boundary, and what doesn't
//!
//! `--host` runs the command in a PID namespace *parallel* to ours, not
//! beneath it, so pids do not mean the same thing on both sides:
//!
//! * The pid we get back is `flatpak-spawn`'s, inside the sandbox — not the
//!   shell's. Signalling it is still the right move: flatpak-spawn forwards
//!   catchable signals to the host process over the portal, and `--watch-bus`
//!   makes the host process exit when flatpak-spawn does, which covers the
//!   SIGKILL case it cannot forward. The hangup ladder in main.rs therefore
//!   works unmodified.
//! * `tcgetpgrp` on the pty master returns a *host* pgid, which is a live pid
//!   of something else entirely in our namespace. Signalling it would hit an
//!   unrelated process, so PtySession::hangup suppresses the foreground-group
//!   arm under Flatpak and relies on the ladder above.
//! * `env_remove` cannot cross: the portal takes variables to set, not to
//!   unset. A host-session variable the caller wanted gone stays.

use portable_pty::CommandBuilder;

/// `/usr/bin/flatpak-spawn`, present in every Flatpak runtime.
#[cfg(target_os = "linux")]
const FLATPAK_SPAWN: &str = "/usr/bin/flatpak-spawn";

/// Are we running inside a Flatpak sandbox?
///
/// `/.flatpak-info` is written into the sandbox root by flatpak itself and is
/// the documented way to detect one. Read once — this is on the pane-spawn
/// path.
#[cfg(target_os = "linux")]
pub fn under_flatpak() -> bool {
    use std::sync::OnceLock;
    static UNDER: OnceLock<bool> = OnceLock::new();
    *UNDER.get_or_init(|| std::path::Path::new("/.flatpak-info").exists())
}

#[cfg(not(target_os = "linux"))]
pub fn under_flatpak() -> bool {
    false
}

/// True when pty sessions are running on the host rather than in this process's
/// namespace — i.e. when pids and pgids seen through the pty are not ours to
/// signal. Named for what callers actually need to know, so the reason a check
/// exists stays legible at the call site.
pub fn sessions_run_on_host() -> bool {
    under_flatpak()
}

/// Rewrite a fully-built session command to run on the host.
///
/// Takes the CommandBuilder *after* the caller has set argv, cwd and env:
/// those have to be translated into `--directory=` and `--env=` flags, because
/// the host process inherits the host session's environment and working
/// directory, not the sandbox's. Outside a Flatpak this is the identity
/// function.
pub fn wrap_session(cmd: CommandBuilder) -> CommandBuilder {
    #[cfg(target_os = "linux")]
    if under_flatpak() {
        let mut out = CommandBuilder::new(FLATPAK_SPAWN);
        out.arg("--host");
        // Without this, killing flatpak-spawn (SIGKILL, or us exiting) leaves
        // the host shell running against a pty nobody reads.
        out.arg("--watch-bus");
        if let Some(dir) = cmd.get_cwd() {
            let mut flag = std::ffi::OsString::from("--directory=");
            flag.push(dir);
            out.arg(flag);
        }
        // Only the caller's own overrides: the rest of the host environment is
        // the user's login session, which is exactly what a terminal should
        // hand its shell.
        for (k, v) in cmd.iter_extra_env_as_str() {
            out.arg(format!("--env={k}={v}"));
        }
        // `--` so a shell whose name starts with a dash can't be read as a
        // flatpak-spawn flag. get_argv() includes argv[0], which is the
        // program itself.
        out.arg("--");
        out.args(cmd.get_argv());
        out.set_controlling_tty(cmd.get_controlling_tty());
        return out;
    }
    cmd
}

/// A one-shot host command: `git`, `ssh-keygen`, a binary-existence probe.
///
/// The Flatpak arm resolves the program through the host's `PATH` rather than
/// the runtime's, which is the whole point — the user's `git` config, their
/// nix profile, their mise shims. Outside a Flatpak this is a plain
/// `Command::new`.
#[allow(dead_code)] // wired in per call site; see docs/plans/flatpak.md
pub fn command<S: AsRef<std::ffi::OsStr>>(prog: S) -> std::process::Command {
    #[cfg(target_os = "linux")]
    if under_flatpak() {
        let mut cmd = std::process::Command::new(FLATPAK_SPAWN);
        cmd.arg("--host").arg("--").arg(prog.as_ref());
        return cmd;
    }
    std::process::Command::new(prog)
}
