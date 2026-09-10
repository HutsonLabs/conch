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
//!   bundle it: it is probed on PATH (and the usual install prefixes) and, when
//!   absent, offered at launch — which is why Tier 1 has to stand alone.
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

use std::path::PathBuf;
use std::process::Command;

/// Window and client-session names reach a shell in an argv. Keep them to a
/// shape that cannot mean anything but a name — the same discipline
/// agents::check_id applies to `ag_` ids, re-applied here because the
/// frontend's guard is a convenience and this is the boundary.
pub fn check_session(name: &str) -> Result<(), String> {
    let ok = name.starts_with("hut_")
        && name.len() > 4
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad session name: {name}"))
    }
}

/// Project session names come from a folder's basename (shellKeys.js
/// projectSession sanitises it). Re-checked here for the same reason as
/// check_session: this is where the string becomes an argv, and on the remote
/// path a shell script. tmux itself forbids `.` and `:` in a session name.
/// The `hut_` prefix is reserved so a project can never collide with a
/// window or client session; a leading `-` would read as a flag.
pub fn check_project(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 48
        && !name.starts_with("hut_")
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(format!("bad project name: {name}"))
    }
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

/// The server every term.hut shell lives on: `tmux -L hut`.
pub const SOCKET: &str = "hut";

/// Oldest tmux we drive. 3.2 brought `extended-keys` and `terminal-features`,
/// which the agent-facing half of the config depends on; Ubuntu 22.04, Debian
/// 12 and every Homebrew ship newer.
pub const MIN_VERSION: (u32, u32) = (3, 2);

/// Where to look beyond `PATH`.
///
/// A GUI app launched from Finder or the Dock does NOT inherit the shell's
/// environment: `PATH` is the bare launchd default (`/usr/bin:/bin:/usr/sbin:
/// /sbin`), with no Homebrew, no nix, no mise. A plain PATH lookup would
/// therefore report "tmux not installed" to every user who has it installed,
/// permanently pinning the app to Tier 1 and — worse — orphaning the windows
/// a previous terminal-launched run created. So the search falls back to the
/// prefixes the documented install methods actually use.
fn extra_bin_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"), // Homebrew, Apple silicon
        PathBuf::from("/usr/local/bin"),    // Homebrew, Intel + manual installs
        PathBuf::from("/run/current-system/sw/bin"), // NixOS
    ];
    if let Some(h) = home {
        dirs.push(h.join(".nix-profile/bin"));
        dirs.push(h.join(".local/share/mise/shims"));
        dirs.push(h.join(".local/bin"));
    }
    dirs
}

/// Absolute path to the `tmux` binary, or None when it isn't installed.
pub fn tmux_path() -> Option<PathBuf> {
    let from_path = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>());
    for dir in from_path.chain(extra_bin_dirs()) {
        let cand = dir.join("tmux");
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// `$HOME/.term-hut`, the directory the install id, the snapshots and the
/// generated tmux config all live under.
fn hut_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("no HOME")?;
    Ok(PathBuf::from(home).join(".term-hut"))
}

/// The generated config, handed to every invocation with `-f` so the server
/// never reads `~/.tmux.conf` — it is ours, not the user's.
fn conf_path() -> Result<PathBuf, String> {
    Ok(hut_dir()?.join("tmux.conf"))
}

/// Make sure a config exists before a server could be started without one:
/// `-f <missing>` is a hard error, and a server started without `-f` would
/// load the user's own config onto our socket. The default style is only
/// ever written here, when the frontend has not styled us yet.
fn ensure_conf(bin: &std::path::Path) -> Result<PathBuf, String> {
    let path = conf_path()?;
    if !path.is_file() {
        let version = probe_version(bin).unwrap_or_default();
        write_conf(&TmuxStyle::default(), &bin.to_string_lossy(), &version)?;
    }
    Ok(path)
}

/// A tmux invocation with the environment pinned and the socket chosen.
///
/// `TMUX` is the one that matters: if this process was itself started from
/// inside a tmux (a `th` launch from a tmux window, say) the variable is
/// inherited, and every client we start would refuse with "sessions should be
/// nested with care". Clearing it makes our server exactly what we think.
fn tmux_cmd() -> Result<Command, String> {
    let bin = tmux_path().ok_or("tmux is not installed")?;
    let conf = ensure_conf(&bin)?;
    let mut cmd = Command::new(bin);
    cmd.env_remove("TMUX");
    cmd.env_remove("TMUX_PANE");
    cmd.arg("-L").arg(SOCKET).arg("-f").arg(conf);
    Ok(cmd)
}

fn run_tmux(args: &[&str]) -> Result<String, String> {
    let out = tmux_cmd()?.args(args).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("tmux {} failed", args.join(" ")) } else { err });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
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
    /// Installed, but older than MIN_VERSION.
    pub too_old: bool,
    /// What to tell the user to run. Package manager, never a curl|sh.
    pub install_hint: String,
}

/// Parse `tmux -V`: `tmux 3.7c`, `tmux next-3.8`, `tmux 3.3a` — the word after
/// the name, or None when the output isn't tmux's at all.
pub fn parse_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    let rest = line.strip_prefix("tmux")?;
    // `tmux_bin<TAB>…` from the remote probe starts the same way; only a
    // whitespace-separated second word is a version.
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some(rest.split_whitespace().next()?.to_string())
}

/// `major.minor` out of a version string, tolerating the `next-` prefix of a
/// development build and the letter suffix of a point release.
fn version_pair(v: &str) -> Option<(u32, u32)> {
    let v = v.strip_prefix("next-").unwrap_or(v);
    let mut it = v.split('.');
    let major: u32 = it.next()?.parse().ok()?;
    let minor_s = it.next().unwrap_or("0");
    let digits: String = minor_s.chars().take_while(|c| c.is_ascii_digit()).collect();
    let minor: u32 = if digits.is_empty() { 0 } else { digits.parse().ok()? };
    Some((major, minor))
}

pub fn version_ok(v: &str) -> bool {
    version_pair(v).map(|p| p >= MIN_VERSION).unwrap_or(false)
}

fn probe_version(bin: &std::path::Path) -> Option<String> {
    let out = Command::new(bin).arg("-V").output().ok()?;
    parse_version(&String::from_utf8_lossy(&out.stdout))
}

/// The install command for THIS machine.
pub fn install_hint() -> String {
    if cfg!(target_os = "macos") {
        "brew install tmux".into()
    } else {
        "sudo apt install tmux".into()
    }
}

/// The install command for a remote host, from its `uname -s`.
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
    let version = probe_version(&bin);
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

/// The handful of theme tokens the config is painted with, as `#rrggbb`. The
/// frontend reads them off the active theme and re-sends on every switch, so
/// the status line inside a pane follows the chrome around it.
#[derive(serde::Deserialize, serde::Serialize, Clone, Debug)]
pub struct TmuxStyle {
    pub bg: String,
    pub fg: String,
    pub accent: String,
    pub muted: String,
    pub border: String,
    /// Show the one-line status bar at all. Off makes tmux invisible.
    #[serde(default = "default_true")]
    pub status: bool,
}

fn default_true() -> bool {
    true
}

impl Default for TmuxStyle {
    /// Catppuccin Mocha, the app's default theme (themes.js).
    fn default() -> Self {
        TmuxStyle {
            bg: "#181825".into(),
            fg: "#cdd6f4".into(),
            accent: "#cba6f7".into(),
            muted: "#a6adc8".into(),
            border: "#45475a".into(),
            status: true,
        }
    }
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

impl TmuxStyle {
    /// A style with every colour that would not survive a config line
    /// replaced by the default's. Colours are interpolated into the file, so
    /// this is the boundary that keeps a stray token from becoming syntax.
    fn sanitised(&self) -> TmuxStyle {
        let d = TmuxStyle::default();
        let pick = |v: &str, dflt: String| if is_hex_color(v) { v.to_string() } else { dflt };
        TmuxStyle {
            bg: pick(&self.bg, d.bg),
            fg: pick(&self.fg, d.fg),
            accent: pick(&self.accent, d.accent),
            muted: pick(&self.muted, d.muted),
            border: pick(&self.border, d.border),
            status: self.status,
        }
    }
}

/// The whole config. `tmux_bin` is interpolated into the one hook that has
/// to call tmux back (see below); it is an absolute path locally and the
/// literal `$TMUXBIN` remotely, where the file is written through an
/// unquoted heredoc that expands it. That is why NOTHING else in here may
/// contain `$`, a backtick or a backslash — `conf_is_heredoc_safe` pins it.
///
/// What the settings are for, in three groups:
///
/// * **Fidelity for TUIs** — `claude`, `nvim`, `lazygit` and friends. True
///   colour and hyperlinks through to the outer terminal; OSC 52 so a copy
///   inside the pane reaches the clipboard; `allow-passthrough` so wrapped
///   OSC 7 / OSC 133 from a shell integration snippet reach term.hut's cwd
///   and command-span trackers; `extended-keys` so Shift+Enter and friends
///   arrive as the distinct keys Claude Code binds; a 10 ms escape delay
///   instead of the 500 ms default that makes every Esc in a TUI feel stuck;
///   focus events for editors that reload on focus.
///
/// * **Windows belong to panes** — names are ours and programs may not
///   rename them (the window name IS the pane's identity); each window is
///   sized to the one client showing it; a client whose session dies
///   detaches rather than hopping to another pane's window; the outer title
///   follows the inner program's, so the tab is named the way it would be
///   without tmux. The `pane-died` hook is the load-bearing one: when a
///   shell exits, its window stays (remain-on-exit, set per window when it
///   is created) just long enough for the hook to kill the pane's client
///   session — so the pane sees an exit, not another pane's window — and
///   then the window itself.
///
/// * **Looks like the app** — a single quiet status line in the theme's
///   colours: project on the left, prefix indicator and running command on
///   the right, no window list (each pane shows exactly one).
pub fn render_conf(style: &TmuxStyle, tmux_bin: &str, version: &str) -> String {
    let s = style.sanitised();
    let has = |maj: u32, min: u32| version_pair(version).map(|p| p >= (maj, min)).unwrap_or(false);
    let mut out = String::new();
    out.push_str(
        "# term.hut — generated tmux configuration. Rewritten at every launch and\n\
         # theme change, so put your own overrides in ~/.term-hut/tmux.local.conf\n\
         # (sourced last). Lives on its own server (tmux -L hut), so ~/.tmux.conf\n\
         # is untouched and does not apply here.\n\n",
    );
    out.push_str("# --- Fidelity for TUIs and agents -----------------------------------------\n");
    out.push_str("set -g default-terminal \"tmux-256color\"\n");
    // Full lists rather than `-a` appends: the file is re-sourced live on
    // every theme switch, and appends would stack a copy per switch.
    out.push_str(
        "set -s terminal-features \"xterm*:clipboard:ccolour:cstyle:focus:title:RGB:hyperlinks:usstyle:extkeys,screen*:title,rxvt*:ignorefkeys\"\n",
    );
    out.push_str("set -s extended-keys on\n");
    out.push_str("set -s escape-time 10\n");
    out.push_str("set -g focus-events on\n");
    out.push_str("set -g set-clipboard on\n");
    if has(3, 3) {
        out.push_str("set -g allow-passthrough on\n");
    }
    out.push_str("set -g history-limit 50000\n");
    out.push_str("set -g mouse on\n");
    out.push_str("set -g bell-action any\n");
    out.push_str("set -g visual-bell off\n\n");

    out.push_str("# --- Windows belong to term.hut panes ---------------------------------------\n");
    out.push_str("set -g allow-rename off\n");
    out.push_str("set -wg automatic-rename off\n");
    out.push_str("set -g window-size latest\n");
    out.push_str("set -g detach-on-destroy on\n");
    out.push_str("set -g exit-empty on\n");
    out.push_str("set -g set-titles on\n");
    out.push_str("set -g set-titles-string \"#{pane_title}\"\n");
    out.push_str(
        "set -g update-environment \"DISPLAY KRB5CCNAME SSH_ASKPASS SSH_AUTH_SOCK SSH_AGENT_PID SSH_CONNECTION WINDOWID XAUTHORITY CLAUDE_CODE_SSE_PORT ENABLE_IDE_INTEGRATION\"\n",
    );
    out.push_str(&format!(
        "set-hook -g pane-died 'run-shell \"case #{{q:window_name}} in hut_*) \
         {bin} -S #{{socket_path}} kill-session -t =#{{q:window_name}} 2>/dev/null ;; esac; \
         {bin} -S #{{socket_path}} kill-window -t #{{window_id}}\"'\n\n",
        bin = tmux_bin
    ));

    out.push_str("# --- Looks like the app -----------------------------------------------------\n");
    out.push_str(&format!("set -g status {}\n", if s.status { "on" } else { "off" }));
    out.push_str("set -g status-position bottom\n");
    out.push_str("set -g status-interval 5\n");
    out.push_str("set -g status-justify left\n");
    out.push_str("set -g status-left-length 48\n");
    out.push_str("set -g status-right-length 48\n");
    out.push_str(&format!("set -g status-style \"bg={},fg={}\"\n", s.bg, s.muted));
    out.push_str(&format!(
        "set -g status-left \"#[fg={},bold] #{{?session_group,#{{session_group}},#S}} #[fg={},nobold]\"\n",
        s.accent, s.muted
    ));
    out.push_str(&format!(
        "set -g status-right \"#{{?client_prefix,#[fg={},bold]prefix #[fg={},nobold],}}#{{pane_current_command}} \"\n",
        s.accent, s.muted
    ));
    out.push_str("set -g window-status-format \"\"\n");
    out.push_str("set -g window-status-current-format \"\"\n");
    out.push_str("set -g window-status-separator \"\"\n");
    out.push_str(&format!("set -g message-style \"bg={},fg={}\"\n", s.border, s.fg));
    out.push_str(&format!("set -g message-command-style \"bg={},fg={}\"\n", s.border, s.fg));
    out.push_str(&format!("set -g mode-style \"bg={},fg={}\"\n", s.accent, s.bg));
    out.push_str(&format!("set -g copy-mode-match-style \"bg={},fg={}\"\n", s.muted, s.bg));
    out.push_str(&format!("set -g copy-mode-current-match-style \"bg={},fg={}\"\n", s.accent, s.bg));
    out.push_str(&format!("set -g pane-border-style \"fg={}\"\n", s.border));
    out.push_str(&format!("set -g pane-active-border-style \"fg={}\"\n", s.accent));
    out.push_str(&format!("set -g display-panes-colour \"{}\"\n", s.muted));
    out.push_str(&format!("set -g display-panes-active-colour \"{}\"\n", s.accent));
    out.push_str(&format!("set -g clock-mode-colour \"{}\"\n\n", s.accent));

    out.push_str("# Yours, if present.\n");
    out.push_str("source-file -q ~/.term-hut/tmux.local.conf\n");
    out
}

/// Write the config atomically: a client can start at any moment, and one
/// that reads a half-written file would start a server with half a config.
fn write_conf(style: &TmuxStyle, tmux_bin: &str, version: &str) -> Result<PathBuf, String> {
    let path = conf_path()?;
    let dir = path.parent().ok_or("no parent")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("tmux.conf.tmp");
    std::fs::write(&tmp, render_conf(style, tmux_bin, version)).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(path)
}

/// (Re)paint the config from the active theme and, when a server is already
/// running, load it live so open panes follow a theme switch. A no-op when
/// tmux is not installed — there is nothing to style.
#[tauri::command(async)]
pub fn tmux_style(style: TmuxStyle) -> Result<(), String> {
    let Some(bin) = tmux_path() else { return Ok(()) };
    let version = probe_version(&bin).unwrap_or_default();
    let path = write_conf(&style, &bin.to_string_lossy(), &version)?;
    // Sourcing into a server that is not running is not an error worth
    // reporting; the next server start reads the file anyway.
    match run_tmux(&["source-file", &path.to_string_lossy()]) {
        Ok(_) => Ok(()),
        Err(e) if no_server(&e) => Ok(()),
        Err(e) => Err(e),
    }
}

// --- Windows: list, kill, prepare ------------------------------------------

/// One line per window on the server, tab-separated:
/// `window_id  window_name  project  pane_dead  cwd`. Grouped sessions list
/// every shared window once per session, so the parser (shellReconcile.js)
/// dedupes on the id. `project` is the session group when there is one
/// (every window we create has one) and the session name otherwise.
const LIST_FORMAT: &str =
    "#{window_id}\t#{window_name}\t#{?session_group,#{session_group},#{session_name}}\t#{pane_dead}\t#{pane_current_path}";

/// Every window on our server, raw. Parsed in JS, where the parser is
/// unit-tested against captured output — this side just runs the command.
/// No server yet is an empty list.
#[tauri::command(async)]
pub fn tmux_list() -> Result<String, String> {
    match run_tmux(&["list-windows", "-a", "-F", LIST_FORMAT]) {
        Ok(s) => Ok(s),
        Err(e) if no_server(&e) => Ok(String::new()),
        Err(e) => Err(e),
    }
}

/// Kill panes' windows (and their client sessions) by name — the orphan
/// sweep, closing a pane, and ⌘R.
///
/// Takes an explicit list rather than a "kill everything" flag, the same
/// discipline agents_stop_all follows: a bulk action can then only ever reach
/// what the caller actually enumerated. Every name is re-checked against our
/// namespace here, so even a caller that lost its mind cannot make this
/// collect a window the user created.
#[tauri::command(async)]
pub fn tmux_kill(sessions: Vec<String>) -> Result<(), String> {
    let names: Vec<String> = sessions
        .into_iter()
        .filter(|n| check_session(n).is_ok())
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    // The client session first, so a pane still attached sees its client
    // exit rather than hop to another window; a name that has already gone
    // away makes tmux exit nonzero, and that is the state we wanted anyway.
    for n in &names {
        let _ = run_tmux(&["kill-session", "-t", &format!("={n}")]);
    }
    // Windows are killed by id: a name-only target resolves against "the
    // current session", which for a command-line client is whichever was
    // used last — not necessarily the project this window is in.
    let listing = match run_tmux(&["list-windows", "-a", "-F", "#{window_id}\t#{window_name}"]) {
        Ok(s) => s,
        Err(e) if no_server(&e) => return Ok(()),
        Err(e) => return Err(e),
    };
    let mut seen = std::collections::HashSet::new();
    for line in listing.lines() {
        let mut it = line.split('\t');
        let (Some(id), Some(name)) = (it.next(), it.next()) else { continue };
        if names.iter().any(|n| n == name) && seen.insert(id.to_string()) {
            let _ = run_tmux(&["kill-window", "-t", id]);
        }
    }
    Ok(())
}

/// Before a pane's client attaches: make sure the project session and the
/// pane's window exist, in that order. Idempotent — a re-attach after a
/// restart finds both already there and touches nothing but the option.
///
/// `shell` and `env` are what the shell inside the window needs from us and
/// would otherwise not get. The server outlives this launch and is started
/// from whatever environment the app has (a Finder launch: no `$SHELL`, no
/// IDE port), so the shell is pinned as `default-shell` and the variables go
/// on the window itself (`-e`, tmux 3.2+) rather than being inherited.
pub fn prepare_local(
    project: &str,
    session: &str,
    cwd: Option<&str>,
    shell: Option<&str>,
    env: &[(String, String)],
) -> Result<(), String> {
    check_project(project)?;
    check_session(session)?;
    let cwd = cwd.filter(|s| !s.is_empty());
    let shell = shell.filter(|s| !s.is_empty());
    let exact = format!("={project}");
    let target = format!("={project}:");
    let window = format!("={project}:={session}");
    let pairs: Vec<String> = env.iter().map(|(k, v)| format!("{k}={v}")).collect();
    let with_env = |args: &mut Vec<String>| {
        for kv in &pairs {
            args.push("-e".into());
            args.push(kv.clone());
        }
        if let Some(dir) = cwd {
            args.push("-c".into());
            args.push(dir.into());
        }
    };
    let has_session = run_tmux(&["has-session", "-t", &exact]).is_ok();
    if !has_session {
        // May start the server, which reads `$SHELL` for its default shell:
        // hand it the resolved one rather than whatever launchd left us.
        let mut args: Vec<String> =
            ["new-session", "-d", "-s", project, "-n", session].map(String::from).to_vec();
        with_env(&mut args);
        let mut cmd = tmux_cmd()?;
        if let Some(sh) = shell {
            cmd.env("SHELL", sh);
        }
        let out = cmd.args(&args).output().map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
    } else {
        let names = run_tmux(&["list-windows", "-t", &exact, "-F", "#{window_name}"])?;
        if !names.lines().any(|n| n == session) {
            let mut args: Vec<String> =
                ["new-window", "-d", "-t", &target, "-n", session].map(String::from).to_vec();
            with_env(&mut args);
            let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
            run_tmux(&refs)?;
        }
    }
    // Per window, not global: the user's own windows in a project session
    // keep tmux's ordinary close-on-exit.
    run_tmux(&["set-option", "-w", "-t", &window, "remain-on-exit", "on"])?;
    if let Some(sh) = shell {
        let _ = run_tmux(&["set-option", "-g", "default-shell", sh]);
    }
    Ok(())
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
/// (creating it in the project's group the first time) and pin it to the
/// pane's window. The `;` is tmux's own command separator, passed as one
/// argv element so no shell is involved.
///
/// `-u` is load-bearing. tmux decides whether the terminal it draws on can
/// take UTF-8 from the CLIENT's locale (`LC_ALL`/`LC_CTYPE`/`LANG`), and a
/// client launched by a launchd daemon has none of them, so without the flag
/// every non-ASCII cell — prompt glyphs, box drawing, arrows, accents — is
/// painted as `_`. The webview always speaks UTF-8, so the flag is simply
/// the truth.
pub fn attach_args(project: &str, session: &str) -> Result<Vec<String>, String> {
    check_project(project)?;
    check_session(session)?;
    let conf = conf_path()?;
    Ok(vec![
        "-u".into(),
        "-L".into(),
        SOCKET.into(),
        "-f".into(),
        conf.to_string_lossy().into_owned(),
        "new-session".into(),
        "-A".into(),
        "-s".into(),
        session.into(),
        "-t".into(),
        format!("={project}"),
        ";".into(),
        "select-window".into(),
        "-t".into(),
        format!("={session}:={session}"),
    ])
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
//   the same trap `extra_bin_dirs` exists to dodge locally. So every remote
//   invocation resolves the binary itself, over the same prefix list.
//
// * **Ownership.** A remote host can be shared by several term.hut installs.
//   Window names are scoped by the minting install's id (shellKeys.js) and
//   the sweep is scoped with them; nothing here needs to know that beyond
//   passing names through unread. What this DOES enforce is the `hut_`
//   namespace, exactly as the local commands do.

/// The prefix list, as a `sh` word list. Mirrors `extra_bin_dirs` — the same
/// install methods put tmux in the same places on a Linux box as on this Mac —
/// with `$PATH` itself searched first so a host that already resolves `tmux`
/// wins immediately.
const REMOTE_BIN_DIRS: &str = concat!(
    "$(printf %s \"$PATH\" | tr : ' ') ",
    "/opt/homebrew/bin /usr/local/bin /run/current-system/sw/bin ",
    "\"$HOME/.nix-profile/bin\" \"$HOME/.local/share/mise/shims\" \"$HOME/.local/bin\"",
);

/// Wrap `body` in the preamble every remote tmux call needs: clear `TMUX`
/// (see `tmux_cmd`), resolve the binary into `$TMUXBIN`, point `$HUTCONF` at
/// the generated config (an empty one when it has not been written yet, so
/// the user's `~/.tmux.conf` never loads onto our socket), define `T` as the
/// invocation, and bail with a distinctive status when the host hasn't got
/// tmux.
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
         T() {{ \"$TMUXBIN\" -L {sock} -f \"$HUTCONF\" \"$@\"; }}; \
         {body}",
        dirs = REMOTE_BIN_DIRS,
        sock = SOCKET,
        body = body,
    )
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The remote spawn command: `cd` into the anchor, make sure the project
/// session and the pane's window exist, then hand the channel's PTY to the
/// pane's client. `exec` so the client IS the channel's process — nothing
/// sits between them to swallow a signal or an exit.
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
    // next reader who widens the guard.
    let (s, p) = (sh_quote(session), sh_quote(project));
    let proj_exact = sh_quote(&format!("={project}"));
    let proj_target = sh_quote(&format!("={project}:"));
    let window = sh_quote(&format!("={project}:={session}"));
    let pin = sh_quote(&format!("={session}:={session}"));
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
         elif ! T list-windows -t {proj_exact} -F '#{{window_name}}' | grep -qx {s}; then \
           T new-window -d -t {proj_target} -n {s}{dir_flag}; \
         fi; \
         T set-option -w -t {window} remain-on-exit on; \
         exec \"$TMUXBIN\" -u -L {sock} -f \"$HUTCONF\" new-session -A -s {s} -t {proj_exact} \\; \
           select-window -t {pin}",
        sock = SOCKET,
    );
    Ok(remote_tmux(&body))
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

/// Is tmux installed on the remote, and where — and, when it is, write the
/// config there so the first window looks like the app. Never an error for
/// "no": a host without tmux is an ordinary host, and its panes ride Tier 1
/// exactly as a local host without tmux does. A host we cannot REACH is also
/// reported as unavailable — a probe is not the place to surface a dead
/// connection, and the spawn that follows will report it properly.
#[tauri::command(async)]
pub fn tmux_probe_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    style: TmuxStyle,
) -> TmuxInfo {
    let script =
        remote_tmux("printf 'tmux_bin\\t%s\\n' \"$TMUXBIN\"; printf 'uname\\t%s\\n' \"$(uname -s)\"; \"$TMUXBIN\" -V");
    let unavailable = |hint: String| TmuxInfo {
        install_hint: hint,
        socket: SOCKET.into(),
        ..Default::default()
    };
    let Ok((out, _err, code)) = ssh_mgr.exec(&conn, &script) else {
        return unavailable(install_hint_for(""));
    };
    let hint = install_hint_for(&parse_field(&out, "uname").unwrap_or_default());
    if code != 0 {
        return unavailable(hint);
    }
    let version = out.lines().find_map(parse_version);
    let ok = version.as_deref().map(version_ok).unwrap_or(false);
    if ok {
        // Best effort: a config that failed to land costs styling, not the
        // shell — the preamble falls back to an empty config.
        let write = remote_write_conf(&style, version.as_deref().unwrap_or(""));
        let _ = ssh_mgr.exec(&conn, &remote_tmux(&write));
    }
    TmuxInfo {
        // Same rule as the local probe: a binary that will not name its
        // version is one we should not hand a live shell to.
        available: ok,
        too_old: version.is_some() && !ok,
        path: parse_field(&out, "tmux_bin"),
        version,
        socket: SOCKET.into(),
        install_hint: hint,
    }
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
    let write = remote_write_conf(&style, &version);
    let body = format!("{write}; T source-file \"$HUTCONF\" 2>/dev/null; true");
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
    let ls = format!("T list-windows -a -F {}", sh_quote(LIST_FORMAT));
    let (out, err, code) = ssh_mgr.exec(&conn, &remote_tmux(&ls))?;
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
    let names: Vec<String> = sessions
        .into_iter()
        .filter(|n| check_session(n).is_ok())
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    let quoted = names.iter().map(|n| sh_quote(n)).collect::<Vec<_>>().join(" ");
    // As locally: client sessions first, then windows by id, and a name that
    // has already gone away is the state we were trying to reach anyway.
    let body = format!(
        "for n in {quoted}; do T kill-session -t \"=$n\" 2>/dev/null; done; \
         T list-windows -a -F '#{{window_id}} #{{window_name}}' 2>/dev/null | \
         while read -r id name; do \
           for n in {quoted}; do \
             if [ \"$n\" = \"$name\" ]; then T kill-window -t \"$id\" 2>/dev/null; fi; \
           done; \
         done; true"
    );
    let _ = ssh_mgr.exec(&conn, &remote_tmux(&body));
    Ok(())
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
            "bg=#101010,fg=#888888",
            "fg=#ff00aa,bold",
            "source-file -q ~/.term-hut/tmux.local.conf",
        ] {
            assert!(conf.contains(want), "missing {want:?} in:\n{conf}");
        }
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
        let args = attach_args("term-hut", "hut_sh_abc123").unwrap();
        let s: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        // `-u` first: a daemon-launched client has no locale to infer UTF-8
        // from and would otherwise draw every glyph as `_`.
        assert_eq!(&s[..3], &["-u", "-L", "hut"]);
        assert_eq!(s[3], "-f");
        assert!(s[4].ends_with("/.term-hut/tmux.conf"));
        assert_eq!(
            &s[5..],
            &["new-session", "-A", "-s", "hut_sh_abc123", "-t", "=term-hut", ";",
              "select-window", "-t", "=hut_sh_abc123:=hut_sh_abc123"]
        );
        assert!(attach_args("term.hut", "hut_sh_abc123").is_err());
        assert!(attach_args("term-hut", "dev").is_err());
    }

    // --- Remote (SSH) half --------------------------------------------------

    /// The remote spawn string is a SHELL SCRIPT, not an exec array, so the
    /// namespace guards are doing more work here than they do locally: a name
    /// that got past them would be interpolated straight into `sh`.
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
        assert!(cmd.contains("T new-window -d -t '=term-hut:' -n 'hut_k3f9x2m1p0qa_sh_abc123' -c '/srv/repo'"));
        assert!(cmd.contains("T set-option -w -t '=term-hut:=hut_k3f9x2m1p0qa_sh_abc123' remain-on-exit on"));
        assert!(cmd.contains(
            "exec \"$TMUXBIN\" -u -L hut -f \"$HUTCONF\" new-session -A -s 'hut_k3f9x2m1p0qa_sh_abc123' -t '=term-hut' \\; select-window -t '=hut_k3f9x2m1p0qa_sh_abc123:=hut_k3f9x2m1p0qa_sh_abc123'"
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
        assert!(cmd.contains("new-session -A -s 'hut_sh_abc123' -t '=p'"));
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
}
