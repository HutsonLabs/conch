//! Running host commands from inside a Flatpak sandbox.
//!
//! term.hut is a terminal, an editor, and a launcher for agents — every one
//! of those is the user's own tooling: their `$SHELL` with their dotfiles,
//! their `git`, their `claude`, the language servers `bunx` fetches, whatever
//! `tmux` they installed through homebrew or nix or mise. None of that exists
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
//! * **The controlling terminal cannot cross either, in either direction.**
//!   The pty is opened in here, so its slave belongs to the sandbox's devpts;
//!   claiming it on this side puts the terminal in a session the shell is not
//!   in, and claiming it on the far side is EPERM because the far side cannot
//!   own a pts from our instance. Either way `tcgetpgrp` fails and the shell
//!   turns job control off. So neither side claims it -- see `wrap_session` --
//!   and the shell sets the foreground group itself, which works.
//!
//! And one thing that does not cross but reads as though it should: `$SHELL`
//! and the rest of this process's environment describe the *runtime*. The
//! shell to run has to be asked of the host, which is what `login_shell` is
//! for.

#[cfg(desktop)]
use portable_pty::CommandBuilder;

/// `/usr/bin/flatpak-spawn`, present in every Flatpak runtime.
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
#[cfg(desktop)]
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
        // NOT `cmd.get_controlling_tty()`, which is `true` and is the thing
        // that breaks job control on the host side.
        //
        // With it true, portable_pty makes *this* process -- the in-sandbox
        // flatpak-spawn -- call setsid() and TIOCSCTTY, so the pty's
        // controlling session is a sandbox session. The shell is on the other
        // side of the portal in a different session, so its tcgetpgrp(0)
        // returns ENOTTY and bash gives up with
        //
        //     cannot set terminal process group (-1): Inappropriate ioctl for device
        //     no job control in this shell
        //
        // -- no ^C, no ^Z, no fg/bg, in a terminal.
        //
        // The host side cannot take the terminal back: the pty slave belongs
        // to the sandbox's devpts instance, and TIOCSCTTY on it from the host
        // is EPERM however it is attempted (`setsid --ctty` included; measured
        // on AlmaLinux 10.2 / flatpak 1.16). So the only arrangement that
        // works is to claim it *nowhere* and let the shell that is actually
        // reading the terminal set the foreground group itself, which it does:
        // with this false, bash comes up with `monitor on` and no complaint.
        //
        // Nothing is lost by not claiming it here. Hangup does not depend on
        // it -- `--watch-bus` above covers the case a signal cannot -- and
        // `sessions_run_on_host` already tells PtySession::hangup not to trust
        // pgids read through this pty.
        out.set_controlling_tty(false);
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

/// Rewrite a fully-built one-shot `Command` to run on the host: the
/// `std::process` counterpart of `wrap_session`, for callers (hut_core's tmux
/// driver) that build their own. cwd and set variables become flags; removed
/// variables, which the portal cannot carry, become `env -u` on the far side
/// -- which is what keeps a host-session `$TMUX` from making tmux refuse to
/// nest. Outside a Flatpak this is the identity function.
pub fn wrap_command(cmd: std::process::Command) -> std::process::Command {
    wrap(cmd, false)
}

/// `wrap_command`, with the host process tied to this side's
/// flatpak-spawn (`--watch-bus`): killing flatpak-spawn — a timeout, a
/// cancelled install — ends the host process too, where a signal alone
/// only reaches it if it can be caught and forwarded. For the
/// language-server tooling (hut_core::toolpath), whose every command is
/// ours to end. Not for tmux: its server outlives the client it was
/// started by.
pub fn wrap_command_watched(cmd: std::process::Command) -> std::process::Command {
    wrap(cmd, true)
}

fn wrap(cmd: std::process::Command, watch: bool) -> std::process::Command {
    if under_flatpak() {
        return host_wrap(cmd, watch);
    }
    cmd
}

/// The Flatpak arm of `wrap_command` / `wrap_command_watched`, whether or not
/// this process is in one: `cmd` as `flatpak-spawn --host` runs it. Pure, so
/// the argv a sandboxed spawn would make is testable anywhere.
pub fn host_wrap(cmd: std::process::Command, watch: bool) -> std::process::Command {
    let mut out = std::process::Command::new(FLATPAK_SPAWN);
    out.arg("--host");
    if watch {
        out.arg("--watch-bus");
    }
    if let Some(dir) = cmd.get_current_dir() {
        let mut flag = std::ffi::OsString::from("--directory=");
        flag.push(dir);
        out.arg(flag);
    }
    let mut unset = Vec::new();
    for (k, v) in cmd.get_envs() {
        match v {
            Some(v) => {
                let mut flag = std::ffi::OsString::from("--env=");
                flag.push(k);
                flag.push("=");
                flag.push(v);
                out.arg(flag);
            }
            None => unset.push(k.to_os_string()),
        }
    }
    out.arg("--");
    if !unset.is_empty() {
        out.arg("env");
        for k in unset {
            out.arg("-u").arg(k);
        }
    }
    out.arg(cmd.get_program()).args(cmd.get_args());
    out
}

/// The user's login shell **on the host**, when there is a host to ask.
///
/// `$SHELL` in this process describes the runtime, not the user: inside the
/// sandbox it is `/bin/sh`, which is nobody's login shell and has no dotfiles
/// on the other side of the portal. A terminal that reads it hands out a bare
/// `sh` prompt to somebody whose shell is zsh -- observed exactly that way.
///
/// The host's passwd database rather than the host's `$SHELL`, because the
/// environment on the far side belongs to whatever session the portal helper
/// happens to be in, and under a systemd unit that is not a login session at
/// all. passwd is the same answer in both.
///
/// Asked once: this is on the pane-spawn path. `None` outside a Flatpak, where
/// the caller's own `$SHELL` was already the right answer.
pub fn login_shell() -> Option<String> {
    #[cfg(target_os = "linux")]
    if under_flatpak() {
        use std::sync::OnceLock;
        static SHELL: OnceLock<Option<String>> = OnceLock::new();
        return SHELL
            .get_or_init(|| {
                let out = command("sh")
                    .arg("-c")
                    .arg(r#"getent passwd "$(id -un)" | cut -d: -f7"#)
                    .output()
                    .ok()?;
                if !out.status.success() {
                    return None;
                }
                let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                // A passwd entry with no shell field, or one naming something
                // that is not a path, is not worth preferring over the
                // caller's fallback.
                if path.starts_with('/') {
                    Some(path)
                } else {
                    None
                }
            })
            .clone();
    }
    None
}
