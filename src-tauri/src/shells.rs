//! Persistent shells: the host-side half of the restart-survival ladder.
//!
//! Two independent rungs live here, deliberately, because they fail
//! independently:
//!
//! * **Tier 1 — snapshots.** A scrollback tail per pane under
//!   `$HOME/.term-hut/shells/`, written while the app is alive and replayed
//!   into a fresh shell on the way back in. No dependencies at all, which is
//!   the whole point: it is the rung that catches the fall when every other
//!   one is unavailable.
//!
//! * **Tier 3a — tmux.** The multiplexer everyone already has, or can get with
//!   one package-manager command. It owns the shell in its own server, so the
//!   process, its jobs, and its real scrollback outlive us. term.hut does not
//!   bundle it: it is probed on PATH (and the usual install prefixes) — which
//!   is why Tier 1 has to stand alone. Since #50 shell holders (holders.rs)
//!   are the default and tmux is the legacy backend, no longer offered at
//!   launch.
//!
//! ## How a term.hut pane maps onto tmux
//!
//! One tmux **session per project**, named after the project folder
//! (`term.hut` → `term-hut`), created when the project's first pane opens and
//! reused for as long as it has windows. Every pane is a **window** in that
//! session, named after the pane's durable key (`hut_sh_…`), so a pane that
//! comes back after a restart finds its own window by name.
//!
//! A tmux client shows one window at a time, and two clients on one session
//! show the *same* window — so each pane attaches through its own **grouped
//! session** (`new-session -t <project>`), named the same as its window. The
//! grouped session shares the project's windows but keeps its own current
//! window, which is what lets two panes of one project show two shells.
//!
//! All of it lives on a dedicated server (`tmux -L hut`) with a generated
//! config, so the user's own tmux — its socket, its `~/.tmux.conf`, its
//! sessions — is never touched, and so the styling here always applies.
//! `tmux -L hut attach -t <project>` from any terminal joins a project.
//!
//! The rule that keeps this safe: we only ever create, resize or kill windows
//! and client sessions in the `hut_` namespace. A window the user opened
//! inside a project session is theirs.

use std::path::{Path, PathBuf};
use std::process::Command;

use hut_core::pty::{self as core_pty, Tmux};

// The local tier's tmux (finding it, the generated config, the layout, the
// namespace guards) lives in hut_core::pty, shared with hut-server; the
// commands here are its Tauri face. The SSH tier below rebuilds the same
// layout out of `ssh exec`.
pub use hut_core::pty::{
    parse_version, render_conf, version_ok, Attach, TmuxSession, TmuxStyle, LIST_FORMAT, SOCKET,
};

/// Window and client-session names reach a shell in an argv. Keep them to a
/// shape that cannot mean anything but a name (hut_core::pty::check_session),
/// re-checked here because the frontend's guard is a convenience and this is
/// the boundary.
pub fn check_session(name: &str) -> Result<(), String> {
    core_pty::check_session(name).map_err(|e| e.to_string())
}

/// Project session names come from a folder's basename (shellKeys.js
/// projectSession sanitises it); see hut_core::pty::check_project.
pub fn check_project(name: &str) -> Result<(), String> {
    core_pty::check_project(name).map_err(|e| e.to_string())
}

/// Pane keys reach the filesystem as a snapshot filename. Narrower than
/// check_session: this is a name we minted ourselves.
fn check_pane_key(key: &str) -> Result<(), String> {
    let ok = key.starts_with("sh_")
        && key.len() > 3
        && key.len() <= 64
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad pane key: {key}"))
    }
}

// --- Finding tmux ----------------------------------------------------------

/// `$HOME`, whose `.term-hut` holds the install id, the snapshots and the
/// generated tmux config.
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "no HOME".to_string())
}

/// Absolute path to the `tmux` binary, or None when it isn't installed.
/// Searches beyond `PATH`: a GUI launch's PATH is the bare launchd default,
/// and would call every Homebrew tmux missing.
///
/// Under Flatpak the answer is the HOST's tmux, asked of the host: the
/// sandbox's /usr is the runtime's, so a filesystem probe from in here calls
/// an apt-installed tmux missing however many times the user installs it.
/// Not cached, for the same reason — the install offer re-probes after the
/// user runs the install command.
pub fn tmux_path() -> Option<PathBuf> {
    if crate::hostspawn::under_flatpak() {
        return host_tmux_path();
    }
    core_pty::find_tmux(std::env::var_os("HOME").as_deref().map(Path::new))
}

/// The same search as `find_tmux`, run by the host's `sh`.
fn host_tmux_path() -> Option<PathBuf> {
    let script = format!(
        "for d in {REMOTE_BIN_DIRS}; do \
           if [ -x \"$d/tmux\" ]; then printf %s \"$d/tmux\"; exit 0; fi; \
         done; exit 1"
    );
    let out = crate::hostspawn::command("sh").arg("-c").arg(script).output().ok()?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && path.starts_with('/')).then(|| PathBuf::from(path))
}

/// `$HOME/.term-hut`.
fn hut_dir() -> Result<PathBuf, String> {
    Ok(home()?.join(".term-hut"))
}

/// This machine's tmux server (`tmux -L hut`, configured from `$HOME`),
/// its panes tapped for OSC 9/777/99 by this binary when it can be.
fn local_tmux() -> Result<Tmux, String> {
    let bin = tmux_path().ok_or("tmux is not installed")?;
    let tmux = Tmux::at(bin, SOCKET, &home()?, crate::hostspawn::wrap_command);
    Ok(match local_tap() {
        Some(exe) => tmux.with_tap(exe),
        None => tmux,
    })
}

/// This binary, as each pane's OSC tap (`osc-tap`, lib.rs run; see
/// hut_core::osc_tap), unless the tmux server can't run it for as long as
/// the pane lives: under Flatpak the server is the host's and the binary is
/// in the sandbox, and an AppImage's binary is gone once the app quits
/// (its mount goes with it). Those panes ring their bell and nothing more.
/// Tauri's path rather than std's: after a deb/rpm upgrade Linux reports
/// the running image as "<path> (deleted)".
fn local_tap() -> Option<PathBuf> {
    if crate::hostspawn::under_flatpak() || std::env::var_os("APPIMAGE").is_some() {
        return None;
    }
    tauri::utils::platform::current_exe().ok()
}

/// Is this error tmux's way of saying "nobody is home"? A list against a
/// server that has not been started is an empty list, not a failure.
fn no_server(err: &str) -> bool {
    err.contains("no server running") || err.contains("error connecting to")
}

// --- Probe -----------------------------------------------------------------

#[derive(serde::Serialize, Default)]
pub struct TmuxInfo {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    /// The socket name (`-L`), so the settings row can say how to join a
    /// project from outside the app.
    pub socket: String,
    /// Installed, but older than hut_core::pty::MIN_VERSION.
    pub too_old: bool,
    /// What to tell the user to run. Package manager, never a curl|sh.
    pub install_hint: String,
}

/// The deadline on the remote tmux questions a workspace waits on: the probe
/// (with its config write), list-windows and capture-pane. A wedged tmux
/// server — stuck on a client, or on a hung filesystem under `$HOME` — answers
/// none of them while the SSH link stays perfectly healthy, and an unbounded
/// exec held `hostReady`, and every terminal of the workspace behind it, for
/// the rest of the run (ssh::EXEC_DEADLINE has the general case).
pub(crate) const REMOTE_TMUX_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

/// What decides the install command, as `key<TAB>value` lines: the kernel,
/// every package manager present (searched beyond PATH, which is launchd's
/// bare default for a GUI app), and how this user gets root. In a subshell so
/// the PATH it widens doesn't leak into a script it is prefixed to.
const PKG_PROBE: &str = "( printf 'uname\\t%s\\n' \"$(uname -s)\"; \
     PATH=\"$PATH:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/opt/local/bin:/usr/sbin:/sbin\"; \
     m=; for p in brew port apt-get dnf yum zypper pacman apk xbps-install pkg; do \
       command -v $p >/dev/null 2>&1 && m=\"$m $p\"; \
     done; printf 'pm\\t%s\\n' \"$m\"; \
     [ \"$(id -u)\" = 0 ] && printf 'root\\t1\\n'; \
     for e in sudo doas; do command -v $e >/dev/null 2>&1 && { printf 'elevate\\t%s\\n' $e; break; }; done; \
     true )";

/// The install command for THIS machine (the host's, under Flatpak: the
/// sandbox has no package manager of its own).
pub fn install_hint() -> String {
    match crate::hostspawn::command("sh").arg("-c").arg(PKG_PROBE).output() {
        Ok(out) if out.status.success() => install_hint_from(&String::from_utf8_lossy(&out.stdout)),
        _ => install_hint_for(if cfg!(target_os = "macos") { "Darwin" } else { "Linux" }),
    }
}

/// The install command from PKG_PROBE's answer: the platform's own package
/// manager — Homebrew then MacPorts on a Mac, the distro's anywhere else —
/// run as root only where it needs to be.
fn install_hint_from(out: &str) -> String {
    let uname = parse_field(out, "uname").unwrap_or_default();
    let found = parse_field(out, "pm").unwrap_or_default();
    let found: Vec<&str> = found.split_whitespace().collect();
    let order: &[&str] = if uname == "Darwin" {
        &["brew", "port"]
    } else {
        &["apt-get", "dnf", "yum", "zypper", "pacman", "apk", "xbps-install", "pkg", "brew"]
    };
    let Some(pm) = order.iter().find(|p| found.contains(p)) else {
        return install_hint_for(&uname);
    };
    let cmd = match *pm {
        "brew" => return "brew install tmux".into(),
        "apt-get" => "apt install tmux",
        "dnf" => "dnf install tmux",
        "yum" => "yum install tmux",
        "zypper" => "zypper install tmux",
        "pacman" => "pacman -S tmux",
        "apk" => "apk add tmux",
        "xbps-install" => "xbps-install tmux",
        "pkg" => "pkg install tmux",
        _ => "port install tmux",
    };
    // Root needs no prefix; nor does a host with no sudo or doas (Termux's
    // apt runs as the user, and anywhere else the error says what's wrong).
    match parse_field(out, "elevate") {
        Some(e) if parse_field(out, "root").is_none() => format!("{e} {cmd}"),
        _ => cmd.into(),
    }
}

/// The fallback for a host that could not say: by its `uname -s` alone.
fn install_hint_for(uname: &str) -> String {
    if uname.trim() == "Darwin" {
        "brew install tmux".into()
    } else {
        "sudo apt install tmux".into()
    }
}

/// Is tmux installed, and which one. Never errors: "not installed" is an
/// ordinary answer that puts the ladder on Tier 1, not a failure.
#[tauri::command(async)]
pub fn tmux_probe() -> TmuxInfo {
    let hint = install_hint();
    let Some(bin) = tmux_path() else {
        return TmuxInfo { install_hint: hint, socket: SOCKET.into(), ..Default::default() };
    };
    let version = core_pty::probe_version_via(&bin, crate::hostspawn::wrap_command);
    let ok = version.as_deref().map(version_ok).unwrap_or(false);
    TmuxInfo {
        // A binary that will not report a version is a binary we should not
        // hand a live shell to: treat it as absent rather than guess.
        available: ok,
        too_old: version.is_some() && !ok,
        path: Some(bin.to_string_lossy().into_owned()),
        version,
        socket: SOCKET.into(),
        install_hint: hint,
    }
}

// --- Style: the generated config -------------------------------------------

/// (Re)paint the config from the active theme and, when a server is already
/// running, load it live so open panes follow a theme switch. A no-op when
/// tmux is not installed: there is nothing to style.
#[tauri::command(async)]
pub fn tmux_style(style: TmuxStyle) -> Result<(), String> {
    let Ok(tmux) = local_tmux() else { return Ok(()) };
    let version = core_pty::probe_version_via(tmux.bin(), crate::hostspawn::wrap_command).unwrap_or_default();
    core_pty::write_conf(&home()?, &style, &tmux.bin().to_string_lossy(), &version)
        .map_err(|e| e.to_string())?;
    tmux.reload().map_err(|e| e.to_string())
}

// --- Shell integration: OSC 133 / OSC 7 for plain shells -------------------

/// The `shellIntegration` setting, as the page last sent it (at launch,
/// before the first spawn, and on every change). On until told otherwise.
static SHELL_INTEGRATION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Turn shell integration (hut_core::shell_integration) on or off for the
/// plain login shells spawned from now on. A shell already running keeps
/// what it started with.
#[tauri::command]
pub fn shell_integration(enabled: bool) {
    SHELL_INTEGRATION.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

/// How a local login shell starts (plain, or a new tmux window's through
/// prepare_local): integrated when the setting is on
/// and the scripts could be written under `$HOME/.term-hut`, `-l` and
/// nothing more otherwise. Not under Flatpak, where the shell runs on the
/// host and the sandbox's `$HOME` and environment aren't its.
pub fn plain_launch(shell: &str) -> hut_core::shell_integration::Launch {
    use hut_core::shell_integration as si;
    let dir = if SHELL_INTEGRATION.load(std::sync::atomic::Ordering::Relaxed) && !crate::hostspawn::under_flatpak() {
        home().ok().map(|h| si::dir(&h)).filter(|d| si::install(d).is_ok())
    } else {
        None
    };
    si::launch(shell, dir.as_deref(), |k| std::env::var(k).ok())
}

// --- Windows: list, kill, prepare ------------------------------------------

/// Every window on our server, raw (hut_core::pty::Tmux::list's format).
/// Parsed in JS, where the parser is unit-tested against captured output.
/// No server yet is an empty list.
#[tauri::command(async)]
pub fn tmux_list() -> Result<String, String> {
    crate::panes::backend().list_raw()
}

/// Every term.hut shell on our server, parsed, with what the Shell sessions
/// panel (shellSessionsUi.js) and `th sessions` show: project, pid, cwd,
/// foreground program, last activity, attached clients. Stopping one is
/// tmux_kill with its `session`. Panes in shell holders are listed beside
/// tmux's whichever `terminal.backend` is set (panes::list_every).
#[tauri::command(async)]
pub fn tmux_sessions() -> Result<Vec<TmuxSession>, String> {
    crate::panes::list_every()
}

/// `th sessions` / `th sessions kill`: the same list and kill, from a shell.
pub fn cli_sessions() -> Result<Vec<TmuxSession>, String> {
    tmux_sessions()
}

/// Kill panes' windows (and their client sessions) by name — the orphan
/// sweep, closing a pane, ⌘R, and the Shell sessions panel's Stop.
///
/// Takes an explicit list rather than a "kill everything" flag: a bulk
/// action can then only ever reach what the caller actually enumerated.
/// Names outside our namespace are skipped, so even a caller that lost its
/// mind cannot make this collect a window the user created. A pane in a
/// shell holder is stopped there, whichever `terminal.backend` is set
/// (panes::kill_every).
#[tauri::command(async)]
pub fn tmux_kill(sessions: Vec<String>) -> Result<(), String> {
    crate::panes::kill_every(&sessions)
}

/// A pane's exact text from tmux's own history (hut_core::pty::Tmux::capture):
/// what a command block falls back to when tmux dropped some of its rows on
/// the way to the outer screen. `history`: how many lines above the screen
/// to read (terminals.js fetchExact sizes it to the block); none, all.
#[tauri::command(async)]
pub fn tmux_capture(session: String, history: Option<u32>) -> Result<String, String> {
    check_session(&session)?;
    local_tmux()?.capture(&session, history).map_err(|e| e.to_string())
}

/// The same capture on a remote host — the same slice of it, so a big
/// history never crosses the SSH channel whole.
#[tauri::command(async)]
pub fn tmux_capture_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    session: String,
    history: Option<u32>,
) -> Result<String, String> {
    let body = remote_capture_body(&session, history)?;
    let (out, err, code) = ssh_mgr.exec_within(&conn, &remote_tmux(&body), REMOTE_TMUX_DEADLINE)?;
    if code != 0 {
        let err = err.trim();
        return Err(if err.is_empty() { "tmux capture-pane failed".into() } else { err.to_string() });
    }
    Ok(out)
}

/// The script behind tmux_capture_remote: find the window by `@hut` (or, from
/// before it, by name) and print its screen and `history` lines above it
/// (core_pty::capture_start, as locally), wrapped lines joined.
fn remote_capture_body(session: &str, history: Option<u32>) -> Result<String, String> {
    check_session(session)?;
    let s = sh_quote(session);
    // "-" or "-<digits>": nothing to quote.
    let start = core_pty::capture_start(history);
    Ok(format!(
        "W=$(T list-windows -a -F '#{{window_id}} #{{?@hut,#{{@hut}},-}} #{{window_name}}' \
           | awk -v id={s} '$2 == id || ($2 == \"-\" && $3 == id) {{ print $1; exit }}'); \
         case \"$W\" in @[0-9]*) ;; *) echo 'no tmux window' >&2; exit 1 ;; esac; \
         T capture-pane -p -J -S {start} -E - -t \"$W\""
    ))
}

/// Before a pane's client attaches: make sure the project session and the
/// pane's window exist, and learn where its client attaches
/// (hut_core::pty::Tmux::prepare).
pub fn prepare_local(
    project: &str,
    session: &str,
    cwd: Option<&str>,
    shell: Option<&str>,
    env: &[(String, String)],
) -> Result<Attach, String> {
    // A new window starts the shell integrated, as a plain one would be
    // (plain_launch; its variables ride the argv, see tmux_command); an
    // existing window keeps the shell it has.
    let command = match shell.filter(|s| !s.is_empty()) {
        Some(sh) => hut_core::shell_integration::tmux_command(sh, &plain_launch(sh)),
        None => Vec::new(),
    };
    local_tmux()?.prepare(project, session, cwd, shell, env, &command).map_err(|e| e.to_string())
}

/// A UTF-8 locale for the shells we start, or `None` when the environment
/// already carries one and nothing needs doing.
///
/// A launchd daemon (which is what the app is — see the LaunchAgent) has no
/// `LANG` or `LC_*` at all, and neither `/etc/zprofile` nor `~/.zshrc` sets
/// one; Terminal.app and iTerm inject it themselves. Without it zsh refuses
/// `\u` escapes, tmux's client draws `_` for every glyph, and every TUI
/// falls back to ASCII. So the terminal does what the other terminals do:
/// hands the shell a UTF-8 locale. The system's own region when that locale
/// exists, else the universal fallbacks.
pub fn utf8_locale() -> Option<String> {
    for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(v) = std::env::var(key) {
            if !v.is_empty() {
                let lower = v.to_ascii_lowercase();
                if lower.contains("utf-8") || lower.contains("utf8") {
                    return None;
                }
                // Something else is set on purpose; not ours to override.
                if key == "LC_ALL" {
                    return None;
                }
            }
        }
    }
    static CHOSEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    Some(CHOSEN.get_or_init(pick_utf8_locale).clone())
}

fn pick_utf8_locale() -> String {
    let installed: Vec<String> = Command::new("locale")
        .arg("-a")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).lines().map(|l| l.trim().to_string()).collect())
        .unwrap_or_default();
    let mut candidates: Vec<String> = Vec::new();
    #[cfg(target_os = "macos")]
    if let Ok(o) = Command::new("defaults").args(["read", "-g", "AppleLocale"]).output() {
        // "en_GB" or "en_GB@rg=uszzzz": the region tag is not a POSIX locale.
        let region = String::from_utf8_lossy(&o.stdout).trim().to_string();
        let region = region.split('@').next().unwrap_or("").to_string();
        if !region.is_empty() {
            candidates.push(format!("{region}.UTF-8"));
        }
    }
    candidates.push("en_US.UTF-8".into());
    candidates.push("C.UTF-8".into());
    candidates
        .iter()
        .find(|c| installed.iter().any(|i| i.eq_ignore_ascii_case(c)))
        .cloned()
        .unwrap_or_else(|| "en_US.UTF-8".into())
}

/// The client's argv, after the binary: attach the pane's grouped session
/// and pin it to the pane's window (hut_core::pty::attach_args), on our
/// socket with our config.
pub fn attach_args(project: &str, attach: &Attach) -> Result<Vec<String>, String> {
    core_pty::attach_args(SOCKET, &core_pty::conf_path(&home()?), project, attach)
        .map_err(|e| e.to_string())
}

// --- Tier 3a, remote: tmux on the far side of an SSH connection ------------
//
// Everything above assumes the shell is a child of this process. A remote
// anchor's shell is a russh channel instead, and the same ladder applies to
// it — but every rung has to be rebuilt out of `ssh exec`, because there is no
// filesystem and no PATH we can inspect from here.
//
// Two things are different from the local case and both are load-bearing:
//
// * **PATH.** `channel.exec` runs the user's shell NON-interactively and
//   NON-login, so `~/.zshrc`/`~/.bash_profile` never run and PATH is whatever
//   sshd handed down — typically `/usr/bin:/bin:/usr/sbin:/sbin`. A bare
//   `tmux` would therefore be "not installed" on hosts that plainly have it,
//   the same trap `hut_core::pty::find_tmux` exists to dodge locally. So every remote
//   invocation resolves the binary itself, over the same prefix list.
//
// * **Ownership.** A remote host can be shared by several term.hut installs.
//   Window names are scoped by the minting install's id (shellKeys.js) and
//   the sweep is scoped with them; nothing here needs to know that beyond
//   passing names through unread. What this DOES enforce is the `hut_`
//   namespace, exactly as the local commands do.

/// The prefix list, as a `sh` word list. Mirrors `hut_core::pty::find_tmux` — the same
/// install methods put tmux in the same places on a Linux box as on this Mac —
/// with `$PATH` itself searched first so a host that already resolves `tmux`
/// wins immediately.
const REMOTE_BIN_DIRS: &str = concat!(
    "$(printf %s \"$PATH\" | tr : ' ') ",
    "/opt/homebrew/bin /usr/local/bin /run/current-system/sw/bin ",
    "\"$HOME/.nix-profile/bin\" \"$HOME/.local/share/mise/shims\" \"$HOME/.local/bin\"",
);

/// Wrap `body` in the preamble every remote tmux call needs: clear `TMUX`
/// (see hut_core::pty::Tmux), resolve the binary into `$TMUXBIN`, point `$HUTCONF` at
/// the generated config (an empty one when it has not been written yet, so
/// the user's `~/.tmux.conf` never loads onto our socket), define `T` as the
/// invocation, and bail with a distinctive status when the host hasn't got
/// tmux.
///
/// `T` is `-u` like the attach and the local client: an exec channel usually
/// has no UTF-8 locale (no LANG from PAM on a Mac, none sent by russh), and
/// without one tmux prints a format's tabs as `_`, so `list-windows` came back
/// as one field per line and no persisted pane was ever found live.
///
/// `unset` rather than `env -u`: this string is interpreted by whatever
/// `/bin/sh`-alike the host runs, and `unset` is in every one of them.
fn remote_tmux(body: &str) -> String {
    format!(
        "unset TMUX TMUX_PANE; TMUXBIN=; \
         for d in {dirs}; do \
           if [ -x \"$d/tmux\" ]; then TMUXBIN=\"$d/tmux\"; break; fi; \
         done; \
         if [ -z \"$TMUXBIN\" ]; then echo 'tmux not installed' >&2; exit 127; fi; \
         HUTCONF=\"$HOME/.term-hut/tmux.conf\"; \
         if [ ! -f \"$HUTCONF\" ]; then HUTCONF=/dev/null; fi; \
         T() {{ \"$TMUXBIN\" -u -L {sock} -f \"$HUTCONF\" \"$@\"; }}; \
         {body}",
        dirs = REMOTE_BIN_DIRS,
        sock = SOCKET,
        body = body,
    )
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The phone's size policy (docs/mobile.md, "tmux size policy"): a phone
/// client is `ignore-size` (tmux ≥ 3.2, which MIN_VERSION already requires)
/// exactly while a desktop client is on the same project session group, so
/// a desktop's pane never reflows to phone width; alone, a phone sizes the
/// window to fit itself.
///
/// Phone clients are known by pid: the attach `exec`s tmux in place of the
/// shell, so the shell's `$$` is the client's pid, recorded in the server
/// option `@hut_phone_clients` before the exec. Whatever isn't listed there
/// is a desktop (or browser) client, whose attach is untouched. Two global
/// hooks (index 87, clear of anything the config sets) rerun the policy for
/// the group whenever any client attaches or detaches, so the order of
/// attaches doesn't matter: a desktop arriving later flips the phones already
/// on its group to ignore-size, and its leaving flips them back. They act on
/// phone clients only and are installed by the first phone attach. The
/// phone in use lifts its own ignore-size with the claim key (hut_core::pty
/// CLAIM_KEY), so the window then fits it until the desktop claims it back.
///
/// `phone-size.sh` args: tmux binary, attach|detach, session group, session
/// name (an ungrouped session is its own group). run-shell provides $TMUX,
/// so the binary reaches the same `-L hut` server.
const PHONE_SIZE_SH: &str = r#"B=$1 M=$2 G=${3:-$4}
[ -n "$G" ] || exit 0
P=" $("$B" show-options -sqv @hut_phone_clients) "
if [ "$M" = detach ]; then
  live=" $("$B" list-clients -F '#{client_pid}' | tr '\n' ' ') "
  keep=
  for x in $P; do case "$live" in *" $x "*) keep="$keep $x" ;; esac; done
  "$B" set-option -s @hut_phone_clients "$keep"
  P=" $keep "
fi
"$B" list-clients -F '#{client_pid}|#{client_name}|#{session_group}|#{session_name}' |
  awk -F'|' -v g="$G" -v p="$P" '($3 == g || $4 == g) { if (index(p, " " $1 " ")) ph[$2] = 1; else d = 1 }
    END { for (c in ph) print (d ? "ignore-size" : "!ignore-size") "|" c }' |
  while IFS='|' read -r f c; do "$B" refresh-client -t "$c" -f "$f"; done
"#;

/// The mobile attach's prelude: install phone-size.sh and its hooks, record
/// this client's pid as a phone, and set `$F` to `-f ignore-size` when a
/// non-phone client is already on the project's group (so the first frame is
/// right without waiting for the hook). Empty on desktop.
fn mobile_client_flags(project_quoted: &str) -> String {
    if cfg!(mobile) {
        phone_prelude(project_quoted)
    } else {
        String::new()
    }
}

/// [`mobile_client_flags`]'s body, built on every target so desktop tests
/// can check the script.
fn phone_prelude(project_quoted: &str) -> String {
    let hook = |event: &str, mode: &str| {
        format!(
            "T set-hook -g '{event}[87]' \"run-shell -b \\\"sh '$PHONESH' '$TMUXBIN' {mode} '#{{session_group}}' '#{{session_name}}'\\\"\"; "
        )
    };
    let mut s = String::from(
        "PHONESH=\"$HOME/.term-hut/phone-size.sh\"; mkdir -p \"$HOME/.term-hut\" && \
         cat > \"$PHONESH.tmp\" <<'HUT_PHONE_EOF'\n",
    );
    s.push_str(PHONE_SIZE_SH);
    s.push_str("HUT_PHONE_EOF\nmv -f \"$PHONESH.tmp\" \"$PHONESH\"; ");
    s.push_str(&hook("client-attached", "attach"));
    s.push_str(&hook("client-detached", "detach"));
    s.push_str("PH=\" $(T show-options -sqv @hut_phone_clients 2>/dev/null) \"; T set-option -s @hut_phone_clients \"$PH$$\"; ");
    s.push_str(&format!(
        "F=; if T list-clients -F '#{{client_pid}}|#{{session_group}}|#{{session_name}}' 2>/dev/null \
           | awk -F'|' -v g={project_quoted} -v p=\"$PH\" '($2 == g || $3 == g) && !index(p, \" \" $1 \" \") {{ f = 1 }} END {{ exit !f }}'; \
         then F='-f ignore-size'; fi; "
    ));
    s
}

/// The remote spawn command: `cd` into the anchor, make sure the project
/// session and the pane's window exist and are named, then hand the
/// channel's PTY to the pane's client. `exec` so the client IS the channel's
/// process — nothing sits between them to swallow a signal or an exit.
///
/// The naming is hut_core::pty::Tmux::prepare's, in `sh`: the window is
/// found by its `@hut` (or, from before that option, by being named the
/// identity), created under the identity when missing, and on its first
/// attach tagged and renamed `<project>/<index>`, the name its client
/// session gets too. `awk` picks the row — it is on every host `sh` is.
///
/// Public because ssh.rs builds the PTY, not this module; the string is built
/// here so the namespace guards and the resolution logic stay in one file.
pub fn remote_attach_cmd(
    session: &str,
    project: &str,
    cwd: Option<&str>,
) -> Result<String, String> {
    check_session(session)?;
    check_project(project)?;
    // Both guards limit their names to [A-Za-z0-9_-], so neither can carry a
    // quote, a space, or a metacharacter. Quoted anyway: the guard is the
    // reason this is safe, and the quotes are what make that obvious to the
    // next reader who widens the guard. What tmux hands back ($W, $C) is
    // only ever used double-quoted.
    let (s, p) = (sh_quote(session), sh_quote(project));
    let proj_exact = sh_quote(&format!("={project}"));
    let proj_target = sh_quote(&format!("={project}:"));
    let s_exact = sh_quote(&format!("={session}"));
    let dir_flag = match cwd.filter(|s| !s.is_empty()) {
        Some(dir) => format!(" -c {}", sh_quote(dir)),
        None => String::new(),
    };
    let cd = match cwd.filter(|s| !s.is_empty()) {
        Some(dir) => format!("cd {} 2>/dev/null; ", sh_quote(dir)),
        None => String::new(),
    };
    let body = format!(
        "{cd}\
         if ! T has-session -t {proj_exact} 2>/dev/null; then \
           T new-session -d -s {p} -n {s}{dir_flag}; \
         fi; \
         set -- $(T list-windows -t {proj_exact} -F '#{{window_id}} #{{window_index}} #{{?@hut,#{{@hut}},-}} #{{?@hut_session,#{{@hut_session}},-}} #{{window_name}}' \
           | awk -v id={s} '$3 == id || ($3 == \"-\" && $5 == id) {{ print $1, $2, $4; exit }}'); \
         if [ -z \"$1\" ]; then \
           set -- $(T new-window -d -P -F '#{{window_id}} #{{window_index}} -' -t {proj_target} -n {s}{dir_flag}); \
         fi; \
         W=\"$1\"; C=\"$3\"; \
         case \"$C\" in hut_*|?*/[0-9]*) ;; *) \
           C={p}/\"$2\"; \
           if T has-session -t \"=$C\" 2>/dev/null; then C={s}; fi; \
           if [ \"$C\" != {s} ] && T has-session -t {s_exact} 2>/dev/null; then T rename-session -t {s_exact} \"$C\"; fi; \
           T set-option -w -t \"$W\" @hut {s}; \
           T set-option -w -t \"$W\" @hut_session \"$C\"; \
           T rename-window -t \"$W\" \"$C\"; \
         esac; \
         T set-option -w -t \"$W\" remain-on-exit on; \
         {tap}\
         {size_probe}\
         exec \"$TMUXBIN\" -u -L {sock} -f \"$HUTCONF\" new-session -A{client_flags} -s \"$C\" -t {proj_exact} \\; \
           select-window -t \"=$C:$W\"",
        sock = SOCKET,
        tap = remote_tap(),
        size_probe = mobile_client_flags(&p),
        // `$F` unquoted: empty, or the two words `-f ignore-size`.
        client_flags = if cfg!(mobile) { " $F" } else { "" },
    );
    Ok(remote_tmux(&body))
}

/// Watch another term.hut's shell on this host (a termhut://pane link
/// followed on another device, docs/mockups/ipad-parity): find the window
/// whose `@hut` is `session` — `hut_<their install>_<pane key>`, which this
/// install never creates, sweeps or kills — in the project's session, and
/// attach to it through a session of our own grouped with the project's
/// (`view_<pid>`, gone when we detach: destroy-unattached). Never creates a
/// window: a shell that has ended says so and exits 3.
///
/// `ignore-size` always — a watcher must never reflow the owner's window to
/// its own size — and `read-only` unless `writable` (the viewer's "Allow
/// typing"). Both are tmux ≥ 3.2 client flags, which MIN_VERSION requires.
pub fn remote_watch_cmd(session: &str, project: &str, writable: bool) -> Result<String, String> {
    check_session(session)?;
    check_project(project)?;
    let (s, proj_exact) = (sh_quote(session), sh_quote(&format!("={project}")));
    let body = format!(
        "set -- $(T list-windows -t {proj_exact} -F '#{{window_id}} #{{?@hut,#{{@hut}},-}}' 2>/dev/null \
           | awk -v id={s} '$2 == id {{ print $1; exit }}'); \
         if [ -z \"$1\" ]; then printf '\\r\\nThat shell has ended.\\r\\n'; exit 3; fi; \
         W=\"$1\"; V=\"view_$$\"; \
         T new-session -d -s \"$V\" -t {proj_exact} \\; set-option -t \"$V\" destroy-unattached on \\; select-window -t \"=$V:$W\"; \
         exec \"$TMUXBIN\" -u -L {sock} -f \"$HUTCONF\" attach-session -f {flags} -t \"=$V\"",
        sock = SOCKET,
        flags = if writable { "ignore-size" } else { "read-only,ignore-size" },
    );
    Ok(remote_tmux(&body))
}

/// The remote attach's OSC 9/777/99 tap (hut_core::osc_tap), the local
/// one's (Tmux::prepare) in `sh`: on a window whose pane has no pipe yet,
/// pipe its output to `hut-server osc-tap`, found through the link the
/// daemon keeps (osc_tap::LINK) — a hut-server's name carries its version
/// and its directory is a setting, so the link is the one fixed place. No
/// link (no hut-server on this host, or none started since it learned the
/// tap) leaves the pane bell-only, and the next attach tries again.
///
/// The pipe command is single-quoted, so `$HOME` waits for the `sh -c` tmux
/// runs it with, and `#{pane_tty}` is tmux's to expand.
fn remote_tap() -> String {
    use hut_core::osc_tap::{LINK, SUBCOMMAND};
    format!(
        "if [ -x \"$HOME/{LINK}\" ] && [ \"$(T display-message -p -t \"$W\" '#{{pane_pipe}}' 2>/dev/null)\" = 0 ]; then \
           T pipe-pane -O -t \"$W\" 'exec \"$HOME/{LINK}\" {SUBCOMMAND} \"#{{pane_tty}}\"'; \
         fi; "
    )
}

/// The heredoc that writes the generated config on a remote host. Unquoted
/// delimiter on purpose: `$TMUXBIN` inside the body is meant to expand to the
/// path the preamble resolved, which is the one thing the pane-died hook has
/// to know. `render_conf` guarantees nothing else in the file would.
fn remote_write_conf(style: &TmuxStyle, version: &str) -> String {
    let body = render_conf(style, "$TMUXBIN", version);
    format!(
        "mkdir -p \"$HOME/.term-hut\" && cat > \"$HOME/.term-hut/tmux.conf.tmp\" <<HUT_EOF\n\
         {body}\n\
         HUT_EOF\n\
         mv -f \"$HOME/.term-hut/tmux.conf.tmp\" \"$HOME/.term-hut/tmux.conf\""
    )
}

/// Write the config (remote_write_conf) and load it into the server already
/// running there, if one is — one an older term.hut started keeps its old
/// settings otherwise. The file is named outright: the preamble's
/// `$HUTCONF` was settled before this wrote it, and is /dev/null on a host
/// that had none. Best effort, never failing.
fn remote_write_and_load_conf(style: &TmuxStyle, version: &str) -> String {
    let write = remote_write_conf(style, version);
    format!(
        "{write} && HUTCONF=\"$HOME/.term-hut/tmux.conf\"; \
         T source-file \"$HOME/.term-hut/tmux.conf\" 2>/dev/null; true"
    )
}

/// Is tmux installed on the remote, and where — and, when it is, write the
/// config there so the first window looks like the app. Never an error for
/// "no": a host without tmux is an ordinary host, and its panes ride Tier 1
/// exactly as a local host without tmux does.
///
/// A host we cannot REACH is an error, though, not "unavailable". The UI
/// caches a definite answer for the whole run (shellPersist.js hostReady),
/// and a probe that failed because Wi-Fi was down at launch used to be
/// cached as "no tmux": persistent shells stayed off for that host, and
/// every reconnect read "new shell", until a restart. Only an answer from
/// the host itself — the script ran and said no tmux, or too old a one — is
/// "unavailable"; a dial failure, a lost connection or a timeout is an Err
/// the UI can retry on.
///
/// Every answer is logged against the host (#17): "persistent shells are off
/// on build-box" is otherwise a report nobody can explain after the fact,
/// since the UI caches the answer and never asks again.
#[tauri::command(async)]
pub fn tmux_probe_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    style: TmuxStyle,
) -> Result<TmuxInfo, String> {
    let probed = probe_remote(&ssh_mgr, &conn, &style);
    log_remote_probe(&conn.host, &probed);
    probed.map(|(info, _)| info)
}

/// What the app log says of a remote tmux probe: `available` (path and
/// version), `unavailable` with why (no tmux, too old, or a version it would
/// not name, with the script's exit status and first stderr line), or
/// `unreachable` with the transport's error, which the UI retries.
fn log_remote_probe(host: &str, probed: &Result<(TmuxInfo, String), String>) {
    match probed {
        Ok((info, _)) if info.available => tracing::info!(
            host = %host,
            result = "available",
            path = info.path.as_deref().unwrap_or(""),
            version = info.version.as_deref().unwrap_or(""),
            "tmux probe"
        ),
        Ok((info, why)) => tracing::info!(
            host = %host,
            result = "unavailable",
            reason = %why,
            version = info.version.as_deref().unwrap_or(""),
            "tmux probe"
        ),
        Err(e) => tracing::warn!(host = %host, result = "unreachable", reason = %e, "tmux probe"),
    }
}

/// `tmux_probe_remote`'s work: the answer, and in words why tmux isn't
/// available when it isn't (empty when it is).
fn probe_remote(
    ssh_mgr: &crate::ssh::SshManager,
    conn: &crate::ssh::SshConn,
    style: &TmuxStyle,
) -> Result<(TmuxInfo, String), String> {
    // The package facts go ahead of the preamble: it exits before the body
    // on a host without tmux, which is exactly the host that needs the hint.
    let script = format!(
        "{PKG_PROBE}; {}",
        remote_tmux("printf 'tmux_bin\\t%s\\n' \"$TMUXBIN\"; \"$TMUXBIN\" -V")
    );
    let unavailable = |hint: String| TmuxInfo {
        install_hint: hint,
        socket: SOCKET.into(),
        ..Default::default()
    };
    // `?`: no answer from the host (see above). Any exit status is one.
    let (out, err, code) = ssh_mgr.exec_within(conn, &script, REMOTE_TMUX_DEADLINE)?;
    let hint = install_hint_from(&out);
    if code != 0 {
        let first = err.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
        let why = format!("not found (exit {code}{}{first})", if first.is_empty() { "" } else { ": " });
        return Ok((unavailable(hint), why));
    }
    let version = out.lines().find_map(parse_version);
    let ok = version.as_deref().map(version_ok).unwrap_or(false);
    let why = match &version {
        _ if ok => String::new(),
        Some(v) => format!("too old ({v})"),
        None => "it did not name its version".to_string(),
    };
    if ok {
        // Best effort: a config that failed to land costs styling, not the
        // shell — the preamble falls back to an empty config.
        // And loaded into a server already running there — one an older
        // term.hut started — as tmux_style does locally at every launch, so
        // the panes about to attach get today's settings, not that server's.
        let body = remote_write_and_load_conf(style, version.as_deref().unwrap_or(""));
        let _ = ssh_mgr.exec_within(conn, &remote_tmux(&body), REMOTE_TMUX_DEADLINE);
    }
    let info = TmuxInfo {
        // Same rule as the local probe: a binary that will not name its
        // version is one we should not hand a live shell to.
        available: ok,
        too_old: version.is_some() && !ok,
        path: parse_field(&out, "tmux_bin"),
        version,
        socket: SOCKET.into(),
        install_hint: hint,
    };
    Ok((info, why))
}

/// Repaint a remote host's config after a theme switch, live when its server
/// is running. Best effort, like the write in the probe.
#[tauri::command(async)]
pub fn tmux_style_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    style: TmuxStyle,
) -> Result<(), String> {
    let probe = remote_tmux("\"$TMUXBIN\" -V");
    let (out, _e, code) = ssh_mgr.exec(&conn, &probe)?;
    if code != 0 {
        return Ok(());
    }
    let version = parse_version(&out).unwrap_or_default();
    let body = remote_write_and_load_conf(&style, &version);
    ssh_mgr.exec(&conn, &remote_tmux(&body))?;
    Ok(())
}

/// `list-windows -a` on the remote. Same output, same parser
/// (shellReconcile.js) — the only difference is the transport. No server
/// yet is an empty list, as locally.
#[tauri::command(async)]
pub fn tmux_list_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
) -> Result<String, String> {
    crate::panes::backend().list_remote(&ssh_mgr, &conn)
}

/// The script that lists a host's tmux windows (list_remote_tmux's), for a
/// caller that runs it inside a script of its own (remote::holders, which
/// lists the panes made before `terminal.backend` became "holder"). Exits
/// 127 on a host without tmux.
pub(crate) fn remote_list_script() -> String {
    remote_tmux(&format!("T list-windows -a -F {}", sh_quote(LIST_FORMAT)))
}

/// tmux_list_remote's body (TmuxPanes::list_remote).
fn list_remote_tmux(ssh_mgr: &crate::ssh::SshManager, conn: &crate::ssh::SshConn) -> Result<String, String> {
    let (out, err, code) = ssh_mgr.exec_within(conn, &remote_list_script(), REMOTE_TMUX_DEADLINE)?;
    if code != 0 {
        let err = err.trim();
        if no_server(err) {
            return Ok(String::new());
        }
        return Err(if err.is_empty() { "tmux list-windows failed".into() } else { err.to_string() });
    }
    Ok(out)
}

/// The remote orphan sweep and the remote half of closing a pane.
///
/// Names are re-checked against our namespace here for the same reason the
/// local one does it — this is the boundary where a persisted string becomes
/// an argv — and the check matters *more* remotely, since the argv is
/// interpolated into a shell script rather than passed as an exec array.
#[tauri::command(async)]
pub fn tmux_kill_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    sessions: Vec<String>,
) -> Result<(), String> {
    crate::panes::backend().kill_remote(&ssh_mgr, &conn, &sessions)
}

// --- The pane backend ------------------------------------------------------

/// tmux as a [`crate::panes::PaneBackend`]: the only one until the holders
/// land (#42, #43). Everything above and below is its implementation; the
/// Tauri commands in this file go through crate::panes::backend() rather
/// than straight to it, so a holder backend slots in behind the same names.
pub struct TmuxPanes;

impl crate::panes::PaneBackend for TmuxPanes {
    fn kind(&self) -> crate::panes::BackendKind {
        crate::panes::BackendKind::Tmux
    }

    /// Persistent shell (Tier 3a): a tmux client pinned to this pane's
    /// window in the project's session, rather than a login shell directly.
    /// tmux spawns the login shell itself inside its own server.
    #[cfg(desktop)]
    fn local_attach(&self, pane: &crate::panes::LocalPane<'_>) -> Result<crate::panes::LocalAttach, String> {
        // Checked again here even though the frontend checks: this is
        // the boundary where a string becomes an argv.
        check_session(pane.session)?;
        check_project(pane.project)?;
        let bin = tmux_path().ok_or("tmux is not installed")?;
        // Project session and window first, so the client below has
        // something to pin itself to.
        let attach = prepare_local(pane.project, pane.session, pane.cwd, Some(pane.shell), pane.inherit)?;
        let mut cmd = if crate::hostspawn::under_flatpak() {
            // env_remove below cannot cross to the host (see
            // hostspawn), so the unset happens over there.
            let mut cmd = portable_pty::CommandBuilder::new("env");
            cmd.args(["-u", "TMUX", "-u", "TMUX_PANE"]);
            cmd.arg(bin.as_os_str());
            cmd
        } else {
            crate::disclaim::session_command(bin.as_os_str())
        };
        cmd.args(attach_args(pane.project, &attach)?);
        // See tmux_cmd — an inherited $TMUX makes every client refuse to nest.
        cmd.env_remove("TMUX");
        cmd.env_remove("TMUX_PANE");
        cmd.env("SHELL", pane.shell);
        Ok(crate::panes::LocalAttach::Pty(cmd))
    }

    fn remote_attach(
        &self,
        _ssh: &crate::ssh::SshManager,
        _conn: &crate::ssh::SshConn,
        pane: &crate::panes::RemotePane<'_>,
    ) -> Result<crate::panes::RemoteAttach, String> {
        let cmd = match pane.watch {
            crate::Watch::Own => remote_attach_cmd(pane.session, pane.project, pane.cwd)?,
            // Another term.hut's window, watched (crate::Watch).
            w => remote_watch_cmd(pane.session, pane.project, w == crate::Watch::Writable)?,
        };
        Ok(crate::panes::RemoteAttach::plain(cmd))
    }

    fn list_raw(&self) -> Result<String, String> {
        local_tmux()?.list().map_err(|e| e.to_string())
    }

    fn list(&self) -> Result<Vec<TmuxSession>, String> {
        local_tmux()?.sessions().map_err(|e| e.to_string())
    }

    fn kill(&self, sessions: &[String]) -> Result<(), String> {
        if !sessions.iter().any(|n| check_session(n).is_ok()) {
            return Ok(());
        }
        local_tmux()?.kill(sessions).map_err(|e| e.to_string())
    }

    fn list_remote(&self, ssh: &crate::ssh::SshManager, conn: &crate::ssh::SshConn) -> Result<String, String> {
        list_remote_tmux(ssh, conn)
    }

    fn kill_remote(&self, ssh: &crate::ssh::SshManager, conn: &crate::ssh::SshConn, sessions: &[String]) -> Result<(), String> {
        let Some(body) = remote_kill_body(sessions) else {
            return Ok(());
        };
        let _ = ssh.exec(conn, &remote_tmux(&body));
        Ok(())
    }
}

/// The script behind tmux_kill_remote, or None when no name is ours.
fn remote_kill_body(sessions: &[String]) -> Option<String> {
    let names: Vec<&String> = sessions.iter().filter(|n| check_session(n).is_ok()).collect();
    if names.is_empty() {
        return None;
    }
    let quoted = names.iter().map(|n| sh_quote(n)).collect::<Vec<_>>().join(" ");
    // As locally (hut_core::pty::Tmux::kill): a window is ours by its `@hut`
    // or, from before that option, by its name; its client session goes
    // first, then the window by id, and a name that has already gone away is
    // the state we were trying to reach anyway. The `case` is check_client's
    // shape, so a tampered `@hut_session` cannot aim this at a project.
    let body = format!(
        "T list-windows -a -F '#{{window_id}} #{{?@hut,#{{@hut}},-}} #{{?@hut_session,#{{@hut_session}},-}} #{{window_name}}' 2>/dev/null | \
         while read -r id hut client name; do \
           for n in {quoted}; do \
             if [ \"$hut\" = \"$n\" ] || {{ [ \"$hut\" = - ] && [ \"$name\" = \"$n\" ]; }}; then \
               case \"$client\" in hut_*|?*/[0-9]*) T kill-session -t \"=$client\" 2>/dev/null ;; esac; \
               T kill-session -t \"=$n\" 2>/dev/null; \
               T kill-window -t \"$id\" 2>/dev/null; \
             fi; \
           done; \
         done; true"
    );
    Some(body)
}

/// One `key<TAB>value` line out of a probe's output. Split on the FIRST tab
/// and trim, so a value with tabs of its own still reads whole.
fn parse_field(stdout: &str, want: &str) -> Option<String> {
    for line in stdout.lines() {
        let mut it = line.splitn(2, '\t');
        let key = it.next().unwrap_or("").trim();
        let val = it.next().unwrap_or("").trim();
        if key == want && !val.is_empty() {
            return Some(val.to_string());
        }
    }
    None
}

// --- Install identity ------------------------------------------------------

/// A short, stable id for this term.hut install, minted once and kept in
/// `$HOME/.term-hut/install-id`.
///
/// It exists only so remote window names can say who minted them (rule 3 in
/// shellReconcile.js). Deliberately NOT in uistate: localStorage is per
/// webview and a served browser page keeps its own, so two clients of one
/// install would claim different identities and sweep each other's windows —
/// the exact failure this is meant to prevent, moved one level down.
///
/// Lowercase alphanumeric, matching INSTALL_ID_RE in shellKeys.js.
#[tauri::command(async)]
pub fn install_id() -> Result<String, String> {
    let dir = hut_dir()?;
    let path = dir.join("install-id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let id = existing.trim().to_string();
        if is_install_id(&id) {
            return Ok(id);
        }
    }
    let id = mint_install_id();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Best-effort write: an id we could not persist still works for this run,
    // and failing the call would take remote persistence down with it.
    let _ = std::fs::write(&path, &id);
    Ok(id)
}

fn is_install_id(id: &str) -> bool {
    (4..=24).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// 12 base-36 characters from the system clock and the process id. Not a
/// cryptographic identity — it only has to differ between machines sharing a
/// remote host, and a collision costs a swept window, not a security hole.
fn mint_install_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mixed = (nanos as u64) ^ ((std::process::id() as u64) << 32);
    let mut n = mixed;
    let mut out = String::new();
    while out.len() < 12 {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            n = mixed.rotate_left(17) | 1;
        }
    }
    out
}

// --- Tier 1: scrollback snapshots ------------------------------------------

/// `$HOME/.term-hut/shells`, beside the agents directory the same reasoning
/// put there: state that belongs to the host and outlives any one client.
/// (Explicitly NOT uistate — that is the webview's localStorage, which a
/// served browser page keeps its own copy of and which never sees the disk.)
fn shells_dir() -> Result<PathBuf, String> {
    Ok(hut_dir()?.join("shells"))
}

fn snapshot_path(pane_key: &str) -> Result<PathBuf, String> {
    check_pane_key(pane_key)?;
    Ok(shells_dir()?.join(format!("{pane_key}.json")))
}

/// Write a pane's scrollback snapshot. `json` is opaque here — the shape is
/// owned and validated by shellRestore.js — so this stays a dumb key/value
/// store and the format can change without touching Rust.
///
/// Written to a temp file and renamed, because the moment this most needs to
/// be correct is a save racing an app quit: a half-written file is exactly
/// what you would find, and parseSnapshot would then throw away history that
/// was fine a moment earlier.
#[tauri::command(async)]
pub fn shell_snapshot_save(pane_key: String, json: String) -> Result<(), String> {
    let path = snapshot_path(&pane_key)?;
    let dir = path.parent().ok_or("no parent")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{pane_key}.json.tmp"));
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Read a pane's snapshot, or None when there isn't one (or it is
/// unreadable). Never an error: a missing snapshot means "empty shell", which
/// is exactly what the app did before Tier 1 existed.
#[tauri::command(async)]
pub fn shell_snapshot_load(pane_key: String) -> Option<String> {
    let path = snapshot_path(&pane_key).ok()?;
    std::fs::read_to_string(path).ok()
}

/// Delete the snapshots of panes that no longer exist.
///
/// `keep` is the full set of live pane keys, so this is a sweep rather than a
/// delete-by-id: a pane closed while the app was not running leaves a file
/// nothing will ever ask for again, and without a sweep the directory grows
/// without bound. Only files matching our own naming are ever removed.
#[tauri::command(async)]
pub fn shell_snapshot_prune(keep: Vec<String>) -> Result<u32, String> {
    let dir = shells_dir()?;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(0); // nothing written yet
    };
    let keep: std::collections::HashSet<String> = keep.into_iter().collect();
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(key) = name.strip_suffix(".json") else { continue };
        if check_pane_key(key).is_err() || keep.contains(key) {
            continue;
        }
        if std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The phone's attach prelude parses as a shell script under sh (and zsh,
    /// a common login shell), and carries phone-size.sh verbatim in its
    /// heredoc. (Its behaviour against real tmux clients — phone alone, a
    /// desktop joining, the desktop leaving — was checked by hand on 3.7c.)
    #[test]
    fn phone_prelude_is_a_valid_script() {
        let script = remote_tmux(&format!("{}exec true", phone_prelude("'proj'")));
        assert!(script.contains(&format!("<<'HUT_PHONE_EOF'\n{PHONE_SIZE_SH}HUT_PHONE_EOF\n")));
        for shell in ["/bin/sh", "/bin/zsh"] {
            if !Path::new(shell).exists() {
                continue;
            }
            let out = std::process::Command::new(shell).arg("-n").arg("-c").arg(&script).output().unwrap();
            assert!(out.status.success(), "{shell}: {}", String::from_utf8_lossy(&out.stderr));
        }
        let out = std::process::Command::new("/bin/sh").arg("-n").arg("-c").arg(PHONE_SIZE_SH).output().unwrap();
        assert!(out.status.success(), "phone-size.sh: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// The argv guard. `check_session` is the last thing standing between a
    /// persisted string and a command line.
    #[test]
    fn check_session_holds_the_namespace_and_the_argv() {
        assert!(check_session("hut_sh_abc123").is_ok());
        assert!(check_session("hut_LEGACY_7").is_ok());
        assert!(check_session("dev").is_err()); // the user's own window
        assert!(check_session("hut_").is_err());
        assert!(check_session("hut_a b").is_err());
        assert!(check_session("hut_a;id").is_err());
        assert!(check_session("hut_a$(id)").is_err());
        assert!(check_session("hut_a/../b").is_err());
        assert!(check_session("hut_a\nb").is_err());
        assert!(check_session("--force").is_err());
        assert!(check_session(&format!("hut_{}", "a".repeat(200))).is_err());
    }

    /// Project names are folder basenames after sanitising; the guard pins
    /// what shellKeys.js projectSession is allowed to produce.
    #[test]
    fn check_project_accepts_sanitised_folder_names_only() {
        assert!(check_project("term-hut").is_ok());
        assert!(check_project("my_app2").is_ok());
        assert!(check_project("a").is_ok());
        assert!(check_project("").is_err());
        assert!(check_project("term.hut").is_err()); // tmux rejects '.'
        assert!(check_project("a:b").is_err()); // and ':'
        assert!(check_project("a b").is_err());
        assert!(check_project("a;id").is_err());
        assert!(check_project("-flag").is_err());
        assert!(check_project("hut_sh_abc123").is_err()); // reserved for windows
        assert!(check_project(&"a".repeat(49)).is_err());
    }

    /// Pane keys become filenames; traversal must be impossible by shape.
    #[test]
    fn check_pane_key_cannot_escape_the_shells_dir() {
        assert!(check_pane_key("sh_abc123").is_ok());
        assert!(check_pane_key("../agents/ag_x").is_err());
        assert!(check_pane_key("sh_../x").is_err());
        assert!(check_pane_key("ag_abc123").is_err()); // an agent, not a shell
        assert!(check_pane_key("sh_").is_err());
        assert!(snapshot_path("../../etc/passwd").is_err());
    }

    /// The frontend mints `hut_<paneKey>` (shellKeys.js sessionName); this
    /// pins that the two shapes agree, since only Rust guards the argv.
    #[test]
    fn the_frontends_session_shape_passes_the_argv_guard() {
        assert!(check_session("hut_sh_abc123").is_ok());
        assert!(check_pane_key("sh_abc123").is_ok());
    }

    #[test]
    fn parse_version_reads_tmux_v() {
        assert_eq!(parse_version("tmux 3.7c\n").as_deref(), Some("3.7c"));
        assert_eq!(parse_version("tmux 3.2a").as_deref(), Some("3.2a"));
        assert_eq!(parse_version("tmux next-3.8").as_deref(), Some("next-3.8"));
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("tmux"), None);
        assert_eq!(parse_version("zsh: command not found"), None);
    }

    #[test]
    fn version_floor_is_3_2() {
        assert!(version_ok("3.2"));
        assert!(version_ok("3.2a"));
        assert!(version_ok("3.7c"));
        assert!(version_ok("next-3.8"));
        assert!(!version_ok("3.1c"));
        assert!(!version_ok("3.0a"));
        assert!(!version_ok("2.9"));
        assert!(!version_ok("garbage"));
    }

    // --- The generated config -----------------------------------------------

    /// The remote write is an UNQUOTED heredoc so `$TMUXBIN` expands. That
    /// only stays safe while nothing else in the file is shell syntax.
    #[test]
    fn conf_is_heredoc_safe() {
        let conf = render_conf(&TmuxStyle::default(), "$TMUXBIN", "3.7c");
        let stripped = conf.replace("$TMUXBIN", "");
        assert!(!stripped.contains('$'), "a $ other than TMUXBIN would expand");
        assert!(!stripped.contains('`'));
        assert!(!stripped.contains('\\'));
        assert!(!conf.contains("HUT_EOF"));
    }

    /// The settings that put a pane's scrollback in term.hut's terminal, and
    /// the cues terminals.js reads back (tmuxStream.js mirrors the
    /// characters: keep them in step).
    #[test]
    fn conf_hands_scrollback_and_the_mouse_to_term_hut() {
        let conf = render_conf(&TmuxStyle::default(), "/usr/bin/tmux", "3.7c");
        for want in [
            "set -s terminal-overrides \"xterm*:smcup@:rmcup@:indn@\"",
            "set -g mouse off",
            "set -g status-position bottom",
            "set -g set-titles on",
            "set -g set-titles-string \"#{?alternate_on,\u{2063},}#{pane_title}\"",
            "set -s user-keys[90] \"\u{10FFFD}\"",
            "set -s user-keys[91] \"\u{10FFFC}\"",
            "bind -n User90 refresh-client",
            "bind -n User91 copy-mode",
            "set -s user-keys[92] \"\u{10FFFB}\"",
            "bind -n User92 { refresh-client -f !ignore-size ; set -gF window-size \"#{window-size}\" }",
        ] {
            assert!(conf.contains(want), "missing {want:?} in:\n{conf}");
        }
        assert!(!conf.contains("mouse on"));
        // Full values, never `-a` appends: the file is re-sourced live.
        assert!(!conf.contains("set -ga") && !conf.contains("set -sa"));
    }

    #[test]
    fn remote_capture_names_only_our_windows() {
        assert!(remote_capture_body("mine", None).is_err());
        assert!(remote_capture_body("hut_x;rm -rf ~", None).is_err());
        let body = remote_capture_body("hut_x_sh_a", None).unwrap();
        assert!(body.contains("-v id='hut_x_sh_a'"), "{body}");
        assert!(body.contains("capture-pane -p -J -S - -E -"), "{body}");
        // Bounded the way the local capture is (core_pty::capture_start).
        let few = remote_capture_body("hut_x_sh_a", Some(240)).unwrap();
        assert!(few.contains("capture-pane -p -J -S -240 -E - -t \"$W\""), "{few}");
        let past = remote_capture_body("hut_x_sh_a", Some(u32::MAX)).unwrap();
        assert!(past.contains("capture-pane -p -J -S - -E -"), "{past}");
    }

    /// The probe's (and a theme switch's) write loads the file it just
    /// wrote, by its path — `$HUTCONF` was settled by the preamble before
    /// the heredoc ran, and is /dev/null on a host that had no config.
    #[test]
    fn remote_conf_load_sources_the_file_it_wrote() {
        let s = remote_write_and_load_conf(&TmuxStyle::default(), "3.7c");
        let (write, load) = s.split_once("\nHUT_EOF\n").unwrap();
        assert!(write.contains("<<HUT_EOF\n"));
        assert!(!load.contains("HUT_EOF"));
        assert!(load.contains("T source-file \"$HOME/.term-hut/tmux.conf\""), "{load}");
        assert!(!load.contains("source-file \"$HUTCONF\""), "{load}");
        // The heredoc body is still the bare config: nothing in it expands
        // but $TMUXBIN (conf_is_heredoc_safe).
        let body = &write[write.find("<<HUT_EOF\n").unwrap() + "<<HUT_EOF\n".len()..];
        assert!(!body.replace("$TMUXBIN", "").contains('$'));
    }

    #[test]
    fn conf_carries_the_agent_facing_settings_and_the_style() {
        let style = TmuxStyle {
            bg: "#101010".into(),
            fg: "#eeeeee".into(),
            accent: "#ff00aa".into(),
            muted: "#888888".into(),
            border: "#333333".into(),
            status: true,
        };
        let conf = render_conf(&style, "/opt/homebrew/bin/tmux", "3.7c");
        for want in [
            "extended-keys on",
            "escape-time 10",
            "focus-events on",
            "allow-passthrough on",
            "set-clipboard on",
            "allow-rename off",
            "window-size latest",
            "set-hook -g pane-died",
            "/opt/homebrew/bin/tmux -S #{socket_path} kill-session -t =#{q:window_name}",
            "kill-window -t #{window_id}",
            "status on",
            // The status line on the terminal's own (transparent) background;
            // the style's bg is the ink on accent fills.
            "status-style \"bg=default,fg=#888888\"",
            "copy-mode-match-style \"bg=#888888,fg=#101010\"",
            "fg=#ff00aa,bold",
            "source-file -q ~/.term-hut/tmux.local.conf",
        ] {
            assert!(conf.contains(want), "missing {want:?} in:\n{conf}");
        }
    }

    /// tmux before 3.4 (Debian bookworm's 3.3a) splits a #{?...} on every
    /// comma in its branches, `#[fg=..,bold]` included, and prints the
    /// leftovers ("bold]prefix ,zsh") — so the prefix indicator spells each
    /// attribute in its own #[].
    #[test]
    fn the_prefix_indicator_has_no_comma_inside_its_conditional() {
        let conf = render_conf(&TmuxStyle::default(), "/usr/bin/tmux", "3.3a");
        let right = conf.lines().find(|l| l.starts_with("set -g status-right ")).expect("status-right");
        let cond = "#{?client_prefix,#[fg=#b297d8]#[bold]prefix #[fg=#a6a6a6]#[nobold],}";
        assert!(right.contains(cond), "{right}");
        // Its branches: exactly the one separating comma and the trailing one.
        assert_eq!(cond.matches(',').count(), 2);
    }

    /// `allow-passthrough` is a 3.3 option and an unknown option is a config
    /// error tmux shows the user on first attach.
    #[test]
    fn conf_gates_options_on_the_probed_version() {
        let old = render_conf(&TmuxStyle::default(), "/usr/bin/tmux", "3.2a");
        assert!(!old.contains("allow-passthrough"));
        let new = render_conf(&TmuxStyle::default(), "/usr/bin/tmux", "3.3a");
        assert!(new.contains("allow-passthrough on"));
    }

    #[test]
    fn conf_refuses_to_interpolate_a_bad_colour() {
        let style = TmuxStyle {
            bg: "\"; run-shell id; #".into(),
            ..TmuxStyle::default()
        };
        let conf = render_conf(&style, "/usr/bin/tmux", "3.7c");
        assert!(!conf.contains("run-shell id"));
        assert!(conf.contains(&TmuxStyle::default().bg));
        let off = render_conf(&TmuxStyle { status: false, ..TmuxStyle::default() }, "/usr/bin/tmux", "3.7c");
        assert!(off.contains("set -g status off"));
    }

    // --- Locale ---------------------------------------------------------------

    /// Whatever the machine has, the pick is a UTF-8 locale: that is the one
    /// property everything downstream (zsh's `\u`, tmux's client, TUIs) keys on.
    #[test]
    fn locale_pick_is_utf8() {
        let l = pick_utf8_locale();
        assert!(l.to_ascii_lowercase().contains("utf-8"), "{l}");
    }

    // --- Local argv ---------------------------------------------------------

    #[test]
    fn attach_args_pin_the_client_to_its_own_window() {
        let at = |client: &str, window: &str| Attach { client: client.into(), window: window.into() };
        let args = attach_args("term-hut", &at("term-hut/2", "@7")).unwrap();
        let s: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        // `-u` first: a daemon-launched client has no locale to infer UTF-8
        // from and would otherwise draw every glyph as `_`.
        assert_eq!(&s[..3], &["-u", "-L", "hut"]);
        assert_eq!(s[3], "-f");
        assert!(s[4].ends_with("/.term-hut/tmux.conf"));
        assert_eq!(
            &s[5..],
            &["new-session", "-A", "-s", "term-hut/2", "-t", "=term-hut", ";",
              "select-window", "-t", "=term-hut/2:@7"]
        );
        // A client that kept its identity name (its project name was taken).
        assert!(attach_args("term-hut", &at("hut_sh_abc123", "@7")).is_ok());
        assert!(attach_args("term.hut", &at("term-hut/2", "@7")).is_err());
        assert!(attach_args("term-hut", &at("dev", "@7")).is_err());
        // A client session named like a project would attach to the project.
        assert!(attach_args("term-hut", &at("term-hut", "@7")).is_err());
        assert!(attach_args("term-hut", &at("term-hut/x", "@7")).is_err());
        assert!(attach_args("term-hut", &at("term-hut/2", "7")).is_err());
        assert!(attach_args("term-hut", &at("term-hut/2", "@7;id")).is_err());
    }

    // --- Remote (SSH) half --------------------------------------------------

    /// The remote spawn string is a SHELL SCRIPT, not an exec array, so the
    /// namespace guards are doing more work here than they do locally: a name
    /// that got past them would be interpolated straight into `sh`.
    /// Watching another install's shell (a termhut://pane link followed on
    /// another device): the same guards, never a new window, always
    /// ignore-size, read-only unless asked, through a throwaway session.
    #[test]
    fn remote_watch_attaches_without_creating_or_resizing() {
        assert!(remote_watch_cmd("hut_a;id", "proj", false).is_err());
        assert!(remote_watch_cmd("hut_sh_abc123", "p;id", false).is_err());
        let ro = remote_watch_cmd("hut_k3f9x2m1p0qa_sh_abc123", "term-hut", false).unwrap();
        assert!(ro.contains("-v id='hut_k3f9x2m1p0qa_sh_abc123'"));
        assert!(ro.contains("attach-session -f read-only,ignore-size"));
        assert!(ro.contains("destroy-unattached on"));
        assert!(ro.contains("That shell has ended."));
        assert!(!ro.contains("new-window"), "a watcher never makes the window");
        assert!(!ro.contains("kill-"), "nor ends anything");
        let rw = remote_watch_cmd("hut_k3f9x2m1p0qa_sh_abc123", "term-hut", true).unwrap();
        assert!(rw.contains("attach-session -f ignore-size -t"));
    }

    #[test]
    fn remote_attach_refuses_anything_outside_the_namespace() {
        assert!(remote_attach_cmd("dev", "proj", None).is_err());
        assert!(remote_attach_cmd("hut_a;id", "proj", None).is_err());
        assert!(remote_attach_cmd("hut_a$(id)", "proj", None).is_err());
        assert!(remote_attach_cmd("hut_a b", "proj", None).is_err());
        assert!(remote_attach_cmd("hut_a'b", "proj", None).is_err());
        assert!(remote_attach_cmd("", "proj", None).is_err());
        assert!(remote_attach_cmd("hut_sh_abc123", "p;id", None).is_err());
        assert!(remote_attach_cmd("hut_sh_abc123", "a b", None).is_err());
        assert!(remote_attach_cmd("hut_sh_abc123", "", None).is_err());
    }

    #[test]
    fn remote_attach_builds_the_project_then_execs_the_client_in_the_anchor() {
        let cmd =
            remote_attach_cmd("hut_k3f9x2m1p0qa_sh_abc123", "term-hut", Some("/srv/repo")).unwrap();
        assert!(cmd.contains("cd '/srv/repo' 2>/dev/null"));
        assert!(cmd.contains("T has-session -t '=term-hut' 2>/dev/null"));
        assert!(cmd.contains("T new-session -d -s 'term-hut' -n 'hut_k3f9x2m1p0qa_sh_abc123' -c '/srv/repo'"));
        assert!(cmd.contains("-t '=term-hut:' -n 'hut_k3f9x2m1p0qa_sh_abc123' -c '/srv/repo'"));
        assert!(cmd.contains("T set-option -w -t \"$W\" @hut 'hut_k3f9x2m1p0qa_sh_abc123'"));
        assert!(cmd.contains("C='term-hut'/\"$2\""));
        assert!(cmd.contains("T set-option -w -t \"$W\" remain-on-exit on"));
        // The tap: only through the daemon's link, only on a window with no
        // pipe, and its command left for tmux's `sh -c` to expand.
        assert!(cmd.contains("if [ -x \"$HOME/.term-hut/bin/hut-tap\" ] && [ \"$(T display-message -p -t \"$W\" '#{pane_pipe}' 2>/dev/null)\" = 0 ]; then"));
        assert!(cmd.contains("T pipe-pane -O -t \"$W\" 'exec \"$HOME/.term-hut/bin/hut-tap\" osc-tap \"#{pane_tty}\"'; fi; "));
        assert!(cmd.contains(
            "exec \"$TMUXBIN\" -u -L hut -f \"$HUTCONF\" new-session -A -s \"$C\" -t '=term-hut' \\; select-window -t \"=$C:$W\""
        ));
        // The hazards the preamble exists for: a PATH that a non-login `exec`
        // never populated, an inherited $TMUX that would refuse to nest, and
        // the user's own ~/.tmux.conf loading onto our socket.
        assert!(cmd.contains("unset TMUX TMUX_PANE"));
        assert!(cmd.contains("/opt/homebrew/bin"));
        assert!(cmd.contains("$HOME/.local/bin"));
        assert!(cmd.contains("HUTCONF=/dev/null"));
        assert!(cmd.contains("exit 127"));
    }

    /// A cwd is user data — it comes from an anchor path — so unlike the
    /// names it can legitimately contain a quote.
    #[test]
    fn remote_attach_escapes_a_quote_in_the_path() {
        let cmd = remote_attach_cmd("hut_sh_abc123", "p", Some("/srv/it's here")).unwrap();
        assert!(cmd.contains("cd '/srv/it'\\''s here'"));
        assert!(cmd.contains("-c '/srv/it'\\''s here'"));
        assert!(!cmd.contains("it's here'"));
    }

    #[test]
    fn remote_attach_without_a_cwd_just_attaches() {
        let cmd = remote_attach_cmd("hut_sh_abc123", "p", None).unwrap();
        assert!(!cmd.contains("cd '"));
        assert!(!cmd.contains(" -c "));
        assert!(cmd.contains("new-session -A -s \"$C\" -t '=p'"));
        // An empty cwd is the same as none, not a `cd ''`.
        let empty = remote_attach_cmd("hut_sh_abc123", "p", Some("")).unwrap();
        assert!(!empty.contains("cd '"));
    }

    /// The remote config write expands exactly one variable.
    #[test]
    fn remote_conf_write_expands_only_tmuxbin() {
        let s = remote_write_conf(&TmuxStyle::default(), "3.7c");
        assert!(s.starts_with("mkdir -p \"$HOME/.term-hut\" && cat > "));
        assert!(s.contains("<<HUT_EOF\n"));
        assert!(s.contains("\nHUT_EOF\nmv -f"));
        assert!(s.contains("$TMUXBIN -S #{socket_path} kill-session"));
    }

    #[test]
    fn remote_kill_quotes_every_name_and_never_fails_the_caller() {
        // Exercised through the body builder indirectly: the names are quoted
        // with sh_quote, which is what makes the loop safe.
        assert_eq!(sh_quote("hut_sh_a"), "'hut_sh_a'");
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
    }

    /// The remote scripts, run for real: `sh` against a scratch tmux server
    /// under a temp home, with the final `exec` of the client swapped for
    /// an echo of where it would attach (there is no terminal to attach).
    ///
    /// Under zsh too, when there is one: `ssh exec` runs the remote user's
    /// login shell, not `/bin/sh`.
    #[test]
    fn remote_scripts_name_adopt_and_kill_on_a_live_server() {
        for shell in ["/bin/sh", "/bin/zsh"] {
            if std::path::Path::new(shell).exists() {
                remote_scripts_on(shell);
            }
        }
    }

    fn remote_scripts_on(shell: &str) {
        let Some(bin) = core_pty::find_tmux(None) else {
            eprintln!("skipped: no tmux");
            return;
        };
        let tag = shell.rsplit('/').next().unwrap();
        let home = std::env::temp_dir().join(format!("hut-remote-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".term-hut")).unwrap();
        std::fs::write(
            home.join(".term-hut/tmux.conf"),
            render_conf(&TmuxStyle::default(), &bin.to_string_lossy(), "3.4"),
        )
        .unwrap();
        let sock = format!("hutremote-{tag}-{}", std::process::id());
        let on_scratch = |script: String| script.replace(&format!("-L {SOCKET} "), &format!("-L {sock} "));
        let sh = |script: &str| {
            let out = std::process::Command::new(shell)
                .arg("-c")
                .arg(script)
                .env("HOME", &home)
                .env("SHELL", "/bin/sh")
                .output()
                .unwrap();
            (String::from_utf8_lossy(&out.stdout).trim().to_string(), out.status.success())
        };
        let ctl = |args: &[&str]| {
            let out = std::process::Command::new(&bin).arg("-L").arg(&sock).args(args).output().unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        // Everything but the exec, then say where the client would go.
        let attach = |id: &str| {
            let cmd = on_scratch(remote_attach_cmd(id, "proj", Some("/tmp")).unwrap());
            let cut = cmd.find("exec \"$TMUXBIN\"").unwrap();
            let (out, ok) = sh(&format!("{}echo \"$C $W\"", &cmd[..cut]));
            assert!(ok, "attach script failed for {id}: {out}");
            let (c, w) = out.split_once(' ').unwrap();
            // Stand in for the client: its grouped session, showing its window.
            ctl(&["new-session", "-d", "-A", "-s", c, "-t", "=proj", ";", "select-window", "-t", &format!("={c}:{w}")]);
            (c.to_string(), w.to_string())
        };

        let (c1, w1) = attach("hut_x_sh_a");
        assert_eq!(c1, "proj/1");
        let (c2, _) = attach("hut_x_sh_b");
        assert_eq!(c2, "proj/2");
        // Idempotent: the same pane lands on the same window and client.
        assert_eq!(attach("hut_x_sh_a"), (c1.clone(), w1.clone()));
        assert_eq!(ctl(&["show-options", "-w", "-t", &w1, "-v", "@hut"]), "hut_x_sh_a");
        // A window from before `@hut`, and its client, are adopted.
        ctl(&["new-window", "-d", "-t", "=proj:", "-n", "hut_x_sh_old"]);
        ctl(&["new-session", "-d", "-s", "hut_x_sh_old", "-t", "=proj"]);
        let (c3, _) = attach("hut_x_sh_old");
        assert_eq!(c3, "proj/3");

        // No hut-server link on this host: no tap, the pane is bell-only.
        let pipe = |w: &str| ctl(&["display-message", "-p", "-t", w, "#{pane_pipe}"]);
        assert_eq!(pipe(&w1), "0");
        // With one (a stand-in that says how it was started), the next
        // attach pipes the pane to it, once, with the pane's own tty.
        let tap = home.join(hut_core::osc_tap::LINK);
        std::fs::create_dir_all(tap.parent().unwrap()).unwrap();
        std::fs::write(&tap, "#!/bin/sh\necho \"$@\" >> \"$HOME/tapped\"\nexec cat >/dev/null\n").unwrap();
        std::fs::set_permissions(&tap, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        assert_eq!(attach("hut_x_sh_a"), (c1.clone(), w1.clone()));
        assert_eq!(attach("hut_x_sh_a"), (c1.clone(), w1.clone()));
        assert_eq!(pipe(&w1), "1");
        let tty = ctl(&["display-message", "-p", "-t", &w1, "#{pane_tty}"]);
        let tapped = (0..50).find_map(|_| {
            std::thread::sleep(std::time::Duration::from_millis(50));
            std::fs::read_to_string(home.join("tapped")).ok().filter(|t| !t.is_empty())
        });
        assert_eq!(tapped.as_deref(), Some(format!("osc-tap {tty}\n").as_str()));
        let sessions = ctl(&["list-sessions", "-F", "#{session_name}"]);
        assert!(!sessions.lines().any(|l| l == "hut_x_sh_old"), "{sessions}");

        // The generated config loads whole (an option tmux rejects stops
        // nothing, so check the late ones landed) and the capture finds a's
        // window by its `@hut` and reads its text.
        assert_eq!(ctl(&["show-options", "-g", "-v", "mouse"]), "off");
        assert!(ctl(&["list-keys", "-T", "root"]).contains("refresh-client"), "no refresh key");
        let keys = ctl(&["list-keys", "-T", "root"]);
        assert!(
            keys.lines().any(|l| l.contains("User92") && l.contains("refresh-client -f !ignore-size")),
            "no claim key"
        );
        ctl(&["send-keys", "-t", &w1, "echo captured-$((3*4))", "Enter"]);
        let cap = on_scratch(remote_tmux(&remote_capture_body("hut_x_sh_a", None).unwrap()));
        let found = (0..50).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            sh(&cap).0.lines().any(|l| l == "captured-12")
        });
        assert!(found, "capture never showed the output: {:?}", sh(&cap));
        // Bounded: the screen and 3 lines above it — the old output, scrolled
        // up by a screenful and more, is not in it; the newest is.
        ctl(&["send-keys", "-t", &w1, "clear; echo old-$((2*3)); seq 1 80; echo new-$((4*4))", "Enter"]);
        let few = on_scratch(remote_tmux(&remote_capture_body("hut_x_sh_a", Some(3)).unwrap()));
        let all = on_scratch(remote_tmux(&remote_capture_body("hut_x_sh_a", None).unwrap()));
        let found = (0..50).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            sh(&few).0.lines().any(|l| l == "new-16") && sh(&all).0.lines().any(|l| l == "old-6")
        });
        assert!(found, "{:?}", sh(&all));
        assert!(!sh(&few).0.lines().any(|l| l == "old-6"), "{:?}", sh(&few));
        assert!(!sh(&on_scratch(remote_tmux(&remote_capture_body("hut_x_sh_none", None).unwrap()))).1);

        // A host with a server running and no config file yet (an older
        // term.hut started it from a config it never wrote here, or the file
        // went): the probe's write lands the file and loads it — not the
        // preamble's /dev/null stand-in.
        std::fs::remove_file(home.join(".term-hut/tmux.conf")).unwrap();
        ctl(&["set", "-g", "mouse", "on"]);
        ctl(&["set", "-g", "set-titles-string", "stale"]);
        let (_, ok) = sh(&on_scratch(remote_tmux(&remote_write_and_load_conf(&TmuxStyle::default(), "3.7c"))));
        assert!(ok);
        assert!(home.join(".term-hut/tmux.conf").exists());
        assert_eq!(ctl(&["show-options", "-g", "-v", "mouse"]), "off");
        assert_ne!(ctl(&["show-options", "-g", "-v", "set-titles-string"]), "stale");

        // Kill: b's window and client go; a user's window stays.
        ctl(&["new-window", "-d", "-t", "=proj:", "-n", "mine"]);
        let kill = remote_kill_body(&["hut_x_sh_b".into(), "mine".into()]).unwrap();
        let (_, ok) = sh(&on_scratch(remote_tmux(&kill)));
        assert!(ok);
        let windows = ctl(&["list-windows", "-t", "=proj", "-F", "#{window_name}"]);
        assert_eq!(windows.lines().collect::<Vec<_>>(), ["proj/1", "proj/3", "mine"], "{windows}");
        let sessions = ctl(&["list-sessions", "-F", "#{session_name}"]);
        assert!(!sessions.lines().any(|l| l == "proj/2"), "{sessions}");
        assert!(sessions.lines().any(|l| l == "proj/1"), "{sessions}");

        ctl(&["kill-server"]);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Pins the shape shellKeys.js's INSTALL_ID_RE expects. A mismatch would
    /// mean every remote name silently falls back to the unscoped shape,
    /// which is the shared-host hazard the id exists to remove.
    #[test]
    fn minted_install_ids_match_the_frontends_shape() {
        for _ in 0..64 {
            let id = mint_install_id();
            assert!(is_install_id(&id), "bad id: {id}");
            assert_eq!(id.len(), 12);
            assert!(id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        }
        assert!(!is_install_id("abc")); // too short
        assert!(!is_install_id("ABCDEF")); // uppercase
        assert!(!is_install_id(&"a".repeat(25))); // too long
        assert!(!is_install_id("ab-cdef")); // separator
    }

    /// The remote probe reports the path it resolved and the host's kernel on
    /// lines of their own, ahead of `tmux -V`.
    #[test]
    fn parse_field_reads_the_probes_extra_lines() {
        let out = "tmux_bin\t/home/h/.local/bin/tmux\nuname\tLinux\ntmux 3.3a\n";
        assert_eq!(parse_field(out, "tmux_bin").as_deref(), Some("/home/h/.local/bin/tmux"));
        assert_eq!(parse_field(out, "uname").as_deref(), Some("Linux"));
        assert_eq!(out.lines().find_map(parse_version).as_deref(), Some("3.3a"));
        assert_eq!(parse_field(out, "nope"), None);
        assert_eq!(install_hint_for("Darwin"), "brew install tmux");
        assert_eq!(install_hint_for("Linux"), "sudo apt install tmux");
    }

    /// The hint names the host's own package manager, with sudo only where
    /// it is needed and available.
    #[test]
    fn install_hint_follows_the_package_manager() {
        let hint = |uname: &str, pm: &str, extra: &str| {
            install_hint_from(&format!("uname\t{uname}\npm\t {pm}\n{extra}"))
        };
        let sudo = "elevate\tsudo\n";
        assert_eq!(hint("Linux", "dnf yum", sudo), "sudo dnf install tmux");
        assert_eq!(hint("Linux", "yum", sudo), "sudo yum install tmux");
        assert_eq!(hint("Linux", "apt-get", sudo), "sudo apt install tmux");
        assert_eq!(hint("Linux", "zypper", sudo), "sudo zypper install tmux");
        assert_eq!(hint("Linux", "pacman", sudo), "sudo pacman -S tmux");
        assert_eq!(hint("Linux", "apk", "elevate\tdoas\n"), "doas apk add tmux");
        assert_eq!(hint("Linux", "xbps-install", sudo), "sudo xbps-install tmux");
        assert_eq!(hint("FreeBSD", "pkg", sudo), "sudo pkg install tmux");
        // The distro's manager over a Linuxbrew beside it; brew alone needs no sudo.
        assert_eq!(hint("Linux", "brew dnf", sudo), "sudo dnf install tmux");
        assert_eq!(hint("Linux", "brew", sudo), "brew install tmux");
        // Root, or no way to become it (Termux): no prefix.
        assert_eq!(hint("Linux", "dnf", &format!("root\t1\n{sudo}")), "dnf install tmux");
        assert_eq!(hint("Linux", "apt-get", ""), "apt install tmux");
        // A Mac: Homebrew, else MacPorts — never a stray apt-get.
        assert_eq!(hint("Darwin", "brew port", sudo), "brew install tmux");
        assert_eq!(hint("Darwin", "port", sudo), "sudo port install tmux");
        // Nothing recognised: the uname fallback.
        assert_eq!(hint("Darwin", "", sudo), "brew install tmux");
        assert_eq!(hint("Linux", "", sudo), "sudo apt install tmux");
    }

    /// The probe itself runs under sh and answers in the shape parsed above.
    #[test]
    fn pkg_probe_runs() {
        let out = std::process::Command::new("sh").arg("-c").arg(PKG_PROBE).output().unwrap();
        assert!(out.status.success());
        let out = String::from_utf8_lossy(&out.stdout);
        assert!(parse_field(&out, "uname").is_some(), "{out}");
        assert!(!install_hint_from(&out).is_empty());
    }
}

/// Run inside the Flatpak against the host's tmux: `flatpak run
/// --command=<this test binary> com.hutsonlabs.termhut --ignored
/// host_tmux`. The sandbox's own filesystem has no tmux, so every step
/// passing means it went through the host.
#[cfg(test)]
mod flatpak_host {
    use super::*;

    #[test]
    #[ignore = "needs a Flatpak sandbox and tmux on the host"]
    fn host_tmux_is_found_and_driven() {
        assert!(crate::hostspawn::under_flatpak(), "run this inside the Flatpak");
        let info = tmux_probe();
        assert!(info.available, "probe: path={:?} version={:?}", info.path, info.version);
        let tmux = local_tmux().unwrap();
        let at = tmux.prepare("fp-test", "hut_fptest", Some("/tmp"), Some("/bin/sh"), &[], &[]).unwrap();
        assert_eq!(at.client, "fp-test/1");
        assert!(tmux_list().unwrap().contains("hut_fptest"));
        tmux_kill(vec!["hut_fptest".into()]).unwrap();
        assert!(!tmux_list().unwrap().contains("hut_fptest"));
    }
}
