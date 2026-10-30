// pty: shells on this machine, persistent through tmux (plan,
// "Capabilities": `pty`; SSH terminals keep their tmux-over-SSH-channel
// path, so over the wire only the server's own `pty` cap serves it).
//
// The tmux half (names, finding tmux, the generated config, the attach
// argv, `Tmux`) moved here out of shells.rs, which now calls it. `Ptys` is
// a port of main.rs's pty_spawn local arm for hut-server: the app's local
// terminals do not run through it yet, since theirs also carry the Flatpak
// host-spawn and responsibility-disclaim wrapping this crate has no part
// in. The hangup behavior is the app's (see `supervise`), so a terminal
// ends the same way on either side.
//
// The tmux layout is shells.rs's, unchanged:
//
// - one dedicated server (`tmux -L hut`, a different socket only in tests)
//   started with a generated config (`$HOME/.term-hut/tmux.conf`, `-f`), so
//   the user's own tmux and `~/.tmux.conf` are never involved;
// - one session per project; every pane a window in it, carrying the
//   pane's `hut_…` identity in the window option `@hut`, with
//   remain-on-exit and a pane-died hook that removes the window and its
//   client session;
// - each pane attached through its own grouped client session (in the
//   project's group) pinned to its window. The window and the client
//   session are both named `<project>/<index>` (`term-hut/2`), so
//   `tmux -L hut ls` reads as projects; the client's name is remembered in
//   the window option `@hut_session`. Windows from before `@hut` are named
//   by their identity and are adopted (tagged and renamed) on attach.
//
// - each pane's output piped (`pipe-pane -O`) to its OSC 9/777/99 tap
//   (`osc_tap`), when the caller names a binary for it ([`Tmux::with_tap`]),
//   which hands tmux-dropped messages back to the pane's client. The pipe is
//   reserved for it: a pane has only one.
//
// The tmux server owns the shell, so the shell outlives the pty client, the
// process that spawned it, and hut-server itself. Only names in the `hut_`
// namespace are ever created or killed; a window the user opened in a
// project session is theirs.
//
// A pane without tmux is a plain login shell on the pty.
//
// Output and exit are events per terminal, as in the app:
// `pty://output/<term_id>` { gen, bytes } and `pty://exit/<term_id>` { gen },
// where `gen` is the spawn generation `spawn` returned, so a replaced
// shell's late bytes can be told from its replacement's.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::CoreError;

// Local shells on a pty (`Ptys`): everything below the "terminals" line.
// Off in the iOS/Android app, which has none (see Cargo.toml's `pty`).
#[cfg(feature = "pty")]
use std::collections::HashMap;
#[cfg(feature = "pty")]
use std::io::{Read, Write};
#[cfg(feature = "pty")]
use std::sync::{Arc, Condvar, Mutex};
#[cfg(feature = "pty")]
use std::time::{Duration, Instant};

#[cfg(feature = "pty")]
use crate::sync::LockExt;
#[cfg(feature = "pty")]
use crate::EventSink;
#[cfg(feature = "pty")]
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
#[cfg(feature = "pty")]
use serde_json::json;

/// The socket every term.hut shell lives on: `tmux -L hut`.
pub const SOCKET: &str = "hut";

/// Oldest tmux we drive. 3.2 brought `extended-keys` and
/// `terminal-features`, which the agent-facing half of the config depends
/// on, and `-e` on new-session/new-window, which carries a pane's env.
pub const MIN_VERSION: (u32, u32) = (3, 2);

/// One line per window, tab-separated:
/// `window_id  identity  project  pane_dead  command  cwd`. The identity is the
/// pane's `hut_…` name from `@hut`, or the window's name when it has none
/// (a window from before `@hut`, or one the user opened, which is never
/// `hut_…`). Grouped sessions list every shared window once per session, so
/// the parser (shellReconcile.js) dedupes on the id. `project` is the
/// session group when there is one (every window we create has one) and the
/// session name otherwise. `command` is the pane's foreground program
/// (`pane_current_command`) — the panels give a shell running a known agent
/// or TUI that program's icon (ui/src/agentIcons.js). The cwd stays last: it
/// is the one field that can itself hold a tab.
pub const LIST_FORMAT: &str =
    "#{window_id}\t#{?@hut,#{@hut},#{window_name}}\t#{?session_group,#{session_group},#{session_name}}\t#{pane_dead}\t#{pane_current_command}\t#{pane_current_path}";

/// LIST_FORMAT with what the Shell sessions panel (and `th sessions`) shows
/// on top: `window_id  identity  project  pane_dead  pane_pid
/// window_activity  window_active_clients  command  title  cwd`. A separate format
/// rather than a wider LIST_FORMAT, whose shape the boot reconcile and every
/// remote host's script parse. The cwd stays last for the same reason.
pub const SESSIONS_FORMAT: &str =
    "#{window_id}\t#{?@hut,#{@hut},#{window_name}}\t#{?session_group,#{session_group},#{session_name}}\t#{pane_dead}\t#{pane_pid}\t#{window_activity}\t#{window_active_clients}\t#{pane_current_command}\t#{pane_title}\t#{pane_current_path}";

/// One term.hut shell on a tmux server, as [`Tmux::sessions`] reports it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct TmuxSession {
    /// The window's id (`@3`): stable for the window's life.
    pub window: String,
    /// The pane's identity (`hut_…`), which [`Tmux::kill`] takes.
    pub session: String,
    /// The project session (group) the window belongs to.
    pub project: String,
    /// remain-on-exit is holding a dead pane's window for its hook.
    pub dead: bool,
    /// The shell's pid (the pane's first process).
    pub pid: Option<u32>,
    /// Last output in the window, Unix seconds.
    pub activity: Option<u64>,
    /// Clients showing the window right now: a term.hut tab, or a
    /// `tmux -L hut attach` from some other terminal.
    pub clients: u32,
    /// The pane's foreground program (`zsh` at a prompt, `vim`, `node`…).
    pub command: Option<String>,
    /// The pane's title, as its program set it (OSC 0/2): an agent titles
    /// its task, which the Sessions view (agentSessions.js) names a card by.
    pub title: Option<String>,
    pub cwd: Option<String>,
}

/// Parse SESSIONS_FORMAT output: one entry per window (grouped sessions list
/// each shared window once per session), and only windows in the `hut_`
/// namespace — a window the user opened in a project session is theirs, and
/// not something a "stop" button should be offered for. Malformed lines are
/// skipped.
pub fn parse_sessions(stdout: &str) -> Vec<TmuxSession> {
    let mut out: Vec<TmuxSession> = Vec::new();
    for line in stdout.lines() {
        let f: Vec<&str> = line.splitn(10, '\t').collect();
        let [window, session, project, dead, pid, activity, clients, command, title, cwd] = f[..] else {
            continue;
        };
        if !window.starts_with('@') || check_session(session).is_err() {
            continue;
        }
        if out.iter().any(|s| s.window == window) {
            continue;
        }
        let some = |s: &str| (!s.is_empty()).then(|| s.to_string());
        out.push(TmuxSession {
            window: window.into(),
            session: session.into(),
            project: project.into(),
            dead: dead == "1",
            pid: pid.parse().ok(),
            activity: activity.parse().ok(),
            clients: clients.parse().unwrap_or(0),
            command: some(command),
            title: some(title),
            cwd: some(cwd),
        });
    }
    out
}

// --- names ------------------------------------------------------------------------

/// Window and client-session names reach an argv (and, on the SSH path, a
/// shell script). Keep them to a shape that cannot mean anything but a
/// name, in the `hut_` namespace.
pub fn check_session(name: &str) -> Result<(), CoreError> {
    let ok = name.starts_with("hut_")
        && name.len() > 4
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad session name: {name}")))
    }
}

/// Project session names come from a folder's basename (shellKeys.js
/// projectSession sanitises it). tmux itself forbids `.` and `:` in a
/// session name; the `hut_` prefix is reserved so a project can never
/// collide with a window or client session; a leading `-` would read as a
/// flag.
pub fn check_project(name: &str) -> Result<(), CoreError> {
    let ok = !name.is_empty()
        && name.len() <= 48
        && !name.starts_with("hut_")
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad project name: {name}")))
    }
}

/// A pane's client session, as named on the server: `<project>/<index>`,
/// or the pane's `hut_…` identity when that name was taken (and for
/// sessions from before the rename). Read back out of `@hut_session`, which
/// anyone on the server can set, so it is checked like any other name
/// before it reaches an argv — and, just as much, so a tampered option can
/// never point a kill at a project session (which never has a `/`).
pub fn check_client(name: &str) -> Result<(), CoreError> {
    let ok = match name.rsplit_once('/') {
        Some((project, index)) => {
            check_project(project).is_ok()
                && !index.is_empty()
                && index.len() <= 6
                && index.chars().all(|c| c.is_ascii_digit())
        }
        None => check_session(name).is_ok(),
    };
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad client session name: {name}")))
    }
}

/// Where a pane's client attaches: its grouped client session and its
/// window's id (`@7`), which [`Tmux::prepare`] resolves from the identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attach {
    pub client: String,
    pub window: String,
}

fn check_window_id(id: &str) -> Result<(), CoreError> {
    let ok = id.len() > 1 && id.starts_with('@') && id[1..].chars().all(|c| c.is_ascii_digit());
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad window id: {id}")))
    }
}

// --- finding tmux -------------------------------------------------------------------

/// Where to look beyond `PATH`. A GUI app launched from Finder, or a server
/// started over a non-login ssh exec, has a bare PATH with no Homebrew, nix
/// or mise, so a plain PATH lookup would call an installed tmux missing.
fn extra_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),          // Homebrew, Apple silicon
        PathBuf::from("/usr/local/bin"),             // Homebrew, Intel + manual installs
        PathBuf::from("/run/current-system/sw/bin"), // NixOS
    ];
    if let Some(h) = home {
        dirs.push(h.join(".nix-profile/bin"));
        dirs.push(h.join(".local/share/mise/shims"));
        dirs.push(h.join(".local/bin"));
    }
    dirs
}

/// Absolute path to the `tmux` binary: PATH first, then the usual install
/// prefixes (some under `home`). None when it isn't installed.
pub fn find_tmux(home: Option<&Path>) -> Option<PathBuf> {
    let from_path = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>());
    from_path.chain(extra_bin_dirs(home)).map(|d| d.join("tmux")).find(|p| p.is_file())
}

/// Parse `tmux -V`: `tmux 3.7c`, `tmux next-3.8`, `tmux 3.3a`, giving the
/// word after the name, or None when the output isn't tmux's at all.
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

/// `major.minor` out of a version string, tolerating the `next-` prefix of
/// a development build and the letter suffix of a point release.
fn version_pair(v: &str) -> Option<(u32, u32)> {
    let v = v.strip_prefix("next-").unwrap_or(v);
    let mut it = v.split('.');
    let major: u32 = it.next()?.parse().ok()?;
    let minor_s = it.next().unwrap_or("0");
    let digits: String = minor_s.chars().take_while(|c| c.is_ascii_digit()).collect();
    let minor: u32 = if digits.is_empty() { 0 } else { digits.parse().ok()? };
    Some((major, minor))
}

/// At least [`MIN_VERSION`].
pub fn version_ok(v: &str) -> bool {
    version_pair(v).map(|p| p >= MIN_VERSION).unwrap_or(false)
}

/// `tmux -V` of `bin`, parsed.
pub fn probe_version(bin: &Path) -> Option<String> {
    probe_version_via(bin, direct)
}

/// [`probe_version`], run through `wrap` (see [`Wrap`]).
pub fn probe_version_via(bin: &Path, wrap: Wrap) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg("-V");
    let out = wrap(cmd).output().ok()?;
    parse_version(&String::from_utf8_lossy(&out.stdout))
}

/// Rewrites a fully-built tmux invocation before it runs. The identity
/// everywhere but a Flatpak, where tmux is the host's and every call has to
/// cross the sandbox (the app's `hostspawn::wrap_command`).
pub type Wrap = fn(Command) -> Command;

/// The identity [`Wrap`].
pub fn direct(cmd: Command) -> Command {
    cmd
}

// --- the generated config ------------------------------------------------------------

/// The handful of theme tokens the config is painted with, as `#rrggbb`.
/// The frontend reads them off the active theme and re-sends on every
/// switch, so the status line inside a pane follows the chrome around it.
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
    /// Default, the app's built-in theme (themes.js): mantle, text, accent,
    /// subtext0 and surface1, for a page that sent no style.
    fn default() -> Self {
        TmuxStyle {
            bg: "#1a1a1a".into(),
            fg: "#e0e0e0".into(),
            accent: "#b297d8".into(),
            muted: "#a6a6a6".into(),
            border: "#3d3d3d".into(),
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

/// Prefixed to the outer title while the pane's program is on tmux's
/// alternate screen (`#{alternate_on}`). U+2063 INVISIBLE SEPARATOR: no title
/// starts with it, and another terminal attached to the server shows nothing.
/// terminals.js strips it (tmuxStream.js ALT_MARK).
pub const ALT_MARK: char = '\u{2063}';

/// `user-keys` slots and the sequences behind them: noncharacter-adjacent
/// private-use code points no keyboard produces. term.hut writes them into
/// the client's input (tmuxStream.js REFRESH_KEY / COPY_MODE_KEY). High
/// slots, out of the way of a user's own `user-keys` in tmux.local.conf.
pub const REFRESH_USER_KEY: u32 = 90;
pub const REFRESH_KEY: char = '\u{10FFFD}';
pub const COPY_MODE_USER_KEY: u32 = 91;
pub const COPY_MODE_KEY: char = '\u{10FFFC}';
pub const CLAIM_USER_KEY: u32 = 92;
pub const CLAIM_KEY: char = '\u{10FFFB}';

/// How much history tmux keeps per pane (render_conf's `history-limit`), and
/// so the deepest a capture can read. Generous: a long agent session prints
/// a lot, and tmux allocates it per line as lines arrive, not up front.
pub const HISTORY_LIMIT: u32 = 200_000;

/// `capture-pane -S` for the last `history` lines above the screen (`-N`),
/// or every line tmux kept (`-`) when unbounded or past what it keeps.
pub fn capture_start(history: Option<u32>) -> String {
    match history {
        Some(n) if n < HISTORY_LIMIT => format!("-{n}"),
        _ => "-".into(),
    }
}

/// The whole config. `tmux_bin` is interpolated into the one hook that has
/// to call tmux back (see below); it is an absolute path locally and the
/// literal `$TMUXBIN` remotely, where the file is written through an
/// unquoted heredoc that expands it. That is why NOTHING else in here may
/// contain `$`, a backtick or a backslash (shells.rs `conf_is_heredoc_safe`
/// pins it).
///
/// What the settings are for, in four groups:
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
/// * **Scrollback belongs to term.hut** — tmux draws on the outer terminal's
///   main screen and scrolls it with line feeds, so the lines a pane scrolls
///   off pile up in term.hut's scrollback, where command blocks, ⌘↑ prompt
///   jumps and ⌘F work exactly as in a plain shell; the wheel is term.hut's
///   unless the program in the pane asks for the mouse; and a full-screen
///   program flags the title so term.hut can give it the alternate screen
///   (tmuxStream.js). tmux's own history stays the exact record — it drops
///   lines from the outer screen when one read scrolls a pane by more than
///   its height — and the copy-mode key opens it.
///
/// * **Windows belong to panes** — names are ours and programs may not
///   rename them (the pane's identity lives in `@hut`, and the name matches
///   the client session's, `<project>/<index>`, numbered from 1); each window is
///   sized to the one client showing it; a client whose session dies
///   detaches rather than hopping to another pane's window; the outer title
///   follows the inner program's, so the tab is named the way it would be
///   without tmux. The `pane-died` hook is the load-bearing one: when a
///   shell exits, its window stays (remain-on-exit, set per window when it
///   is created) just long enough for the hook to kill the pane's client
///   session (`@hut_session`, or the window's own name for a window from
///   before that option) — so the pane sees an exit, not another pane's
///   window — and then the window itself. Its `case` patterns are
///   check_client's shape, so a tampered option cannot aim it at a project.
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
    // `progressbar`: tmux 3.7 reads a pane's OSC 9;4 progress report
    // itself and re-emits it only to a terminal with this feature, so
    // without it the tab never sees curl's or cargo's bar (oscSignals.js).
    // An older tmux takes the unknown name silently: no version gate.
    out.push_str(
        "set -s terminal-features \"xterm*:clipboard:ccolour:cstyle:focus:title:RGB:hyperlinks:usstyle:extkeys:progressbar,screen*:title,rxvt*:ignorefkeys\"\n",
    );
    out.push_str("set -s extended-keys on\n");
    out.push_str("set -s escape-time 10\n");
    out.push_str("set -g focus-events on\n");
    out.push_str("set -g set-clipboard on\n");
    if has(3, 3) {
        out.push_str("set -g allow-passthrough on\n");
    }
    out.push_str(&format!("set -g history-limit {HISTORY_LIMIT}\n"));
    // `current`, not `any`: every pane's client session is grouped with the
    // project's, so with `any` one pane's bell rang in every pane's client.
    // This way it reaches only the pane it came from, where term.hut marks
    // the tab (terminals.js onBell) — Claude Code rings when it finishes or
    // wants input.
    out.push_str("set -g bell-action current\n");
    out.push_str("set -g visual-bell off\n\n");

    out.push_str("# --- Scrollback belongs to term.hut ------------------------------------------\n");
    // The outer terminal never switches to its alternate screen (smcup@
    // rmcup@), and tmux scrolls it with line feeds rather than SU (indn@), so
    // every line that scrolls off a pane lands in term.hut's own scrollback,
    // where command blocks, prompt jumps and find can reach it.
    out.push_str("set -s terminal-overrides \"xterm*:smcup@:rmcup@:indn@\"\n");
    // The wheel and drags belong to term.hut: tmux asks for the mouse only
    // when the program in the pane does (vim, Claude Code), and passes it on.
    out.push_str("set -g mouse off\n");
    // A full-screen program in the pane (vim, less) flags the outer title
    // with ALT_MARK, which is term.hut's cue to put its own terminal on the
    // alternate screen for as long as the program runs.
    out.push_str(&format!(
        "set -g set-titles-string \"#{{?alternate_on,{ALT_MARK},}}#{{pane_title}}\"\n"
    ));
    // Two keys nobody can type, for term.hut to send: repaint this client
    // (after it switches screens), and enter copy mode (tmux's exact history).
    out.push_str(&format!("set -s user-keys[{REFRESH_USER_KEY}] \"{REFRESH_KEY}\"\n"));
    out.push_str(&format!("set -s user-keys[{COPY_MODE_USER_KEY}] \"{COPY_MODE_KEY}\"\n"));
    out.push_str(&format!("bind -n User{REFRESH_USER_KEY} refresh-client\n"));
    out.push_str(&format!("bind -n User{COPY_MODE_USER_KEY} copy-mode\n"));
    // A third: "this client is the one in use" — size its window to it. A
    // phone attaches ignore-size while a desktop is on the project
    // (shells.rs PHONE_SIZE_SH) and sends this when its terminal comes to
    // the front, so a TUI (Claude Code) redraws at the phone's width; the
    // desktop sends it when its window is focused and takes the size back.
    // The keypress makes the client `latest`, but tmux sizes the window
    // before the binding clears ignore-size; re-setting window-size to its
    // own value (-F) has tmux recalculate with the flag gone.
    out.push_str(&format!("set -s user-keys[{CLAIM_USER_KEY}] \"{CLAIM_KEY}\"\n"));
    out.push_str(&format!(
        "bind -n User{CLAIM_USER_KEY} {{ refresh-client -f !ignore-size ; set -gF window-size \"#{{window-size}}\" }}\n"
    ));
    out.push_str("\n");

    out.push_str("# --- Windows belong to term.hut panes ---------------------------------------\n");
    out.push_str("set -g allow-rename off\n");
    out.push_str("set -g base-index 1\n");
    out.push_str("set -wg automatic-rename off\n");
    out.push_str("set -g window-size latest\n");
    out.push_str("set -g detach-on-destroy on\n");
    out.push_str("set -g exit-empty on\n");
    out.push_str("set -g set-titles on\n");
    out.push_str(
        "set -g update-environment \"DISPLAY KRB5CCNAME SSH_ASKPASS SSH_AUTH_SOCK SSH_AGENT_PID SSH_CONNECTION WINDOWID XAUTHORITY CLAUDE_CODE_SSE_PORT ENABLE_IDE_INTEGRATION\"\n",
    );
    out.push_str(&format!(
        "set-hook -g pane-died 'run-shell \"case #{{q:@hut_session}} in hut_*|?*/[0-9]*) \
         {bin} -S #{{socket_path}} kill-session -t =#{{q:@hut_session}} 2>/dev/null ;; esac; \
         case #{{q:window_name}} in hut_*) \
         {bin} -S #{{socket_path}} kill-session -t =#{{q:window_name}} 2>/dev/null ;; esac; \
         {bin} -S #{{socket_path}} kill-window -t #{{window_id}}\"'\n\n",
        bin = tmux_bin
    ));

    out.push_str("# --- Looks like the app -----------------------------------------------------\n");
    out.push_str(&format!("set -g status {}\n", if s.status { "on" } else { "off" }));
    // Bottom is load-bearing: tmux scrolls a pane inside a region that stops
    // above the status line, and xterm keeps a scrolled-off line only when
    // that region starts at the top row.
    out.push_str("set -g status-position bottom\n");
    out.push_str("set -g status-interval 5\n");
    out.push_str("set -g status-justify left\n");
    out.push_str("set -g status-left-length 48\n");
    out.push_str("set -g status-right-length 48\n");
    // bg=default, not s.bg: tmux then emits SGR 49 and xterm leaves the
    // status row on the terminal's own (transparent) background, so the line
    // sits on whatever surface the pane does — the desktop's glass or solid
    // panel, the phone's and the quick terminal's mantle — instead of a strip
    // in one fixed colour. s.bg stays the ink on accent fills below.
    out.push_str(&format!("set -g status-style \"bg=default,fg={}\"\n", s.muted));
    out.push_str(&format!(
        "set -g status-left \"#[fg={},bold] #{{?session_group,#{{session_group}},#S}} #[fg={},nobold]\"\n",
        s.accent, s.muted
    ));
    // No comma inside a #{?...} branch: tmux before 3.4 splits the
    // conditional on the comma in `#[fg=..,bold]` and prints the rest
    // ("bold]prefix ,zsh" on Debian bookworm's 3.3a). One attribute per #[].
    out.push_str(&format!(
        "set -g status-right \"#{{?client_prefix,#[fg={}]#[bold]prefix #[fg={}]#[nobold],}}#{{pane_current_command}} \"\n",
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

    // prefix r: try an edit to tmux.local.conf without restarting term.hut.
    out.push_str(
        "bind r { source-file ~/.term-hut/tmux.conf ; display-message \"tmux config reloaded\" }\n\n",
    );
    // Not a setting: the one tmux feature term.hut keeps for itself.
    out.push_str(
        "# pipe-pane is term.hut's: each pane's pipe is the tap that brings its\n\
         # OSC 9/777/99 messages to the tab. A pipe of your own replaces it.\n\n",
    );
    out.push_str("# Yours, if present.\n");
    out.push_str("source-file -q ~/.term-hut/tmux.local.conf\n");
    out
}

/// `<home>/.term-hut/tmux.conf`, the file every invocation hands tmux with
/// `-f`, so the server never reads `~/.tmux.conf`.
pub fn conf_path(home: &Path) -> PathBuf {
    home.join(".term-hut/tmux.conf")
}

/// Write the config under `home` atomically: a client can start at any
/// moment, and one that reads a half-written file would start a server with
/// half a config. Safe to call concurrently; the last write wins whole.
pub fn write_conf(home: &Path, style: &TmuxStyle, tmux_bin: &str, version: &str) -> Result<PathBuf, CoreError> {
    let path = conf_path(home);
    let dir = path.parent().expect("conf_path has a parent");
    std::fs::create_dir_all(dir)?;
    // A temp name of its own per write: concurrent first spawns each write
    // the config, and a shared temp would let one rename another's
    // half-written file into place (or find it already renamed away).
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = dir.join(format!("tmux.conf.{}.{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&tmp, render_conf(style, tmux_bin, version))?;
    std::fs::rename(&tmp, &path)?;
    Ok(path)
}

/// The tail of a `new-session` / `new-window` that creates a pane's window:
/// its variables (`-e`, on the window, since the server outlives the spawn),
/// its directory (`-c`), and last the shell `command` it starts, when there
/// is one. tmux execs a command of more than one word directly, with no
/// `sh -c` in between, so nothing in it is ever re-parsed.
pub fn window_args(args: &mut Vec<String>, env: &[(String, String)], cwd: Option<&str>, command: &[String]) {
    for (k, v) in env {
        args.push("-e".into());
        args.push(format!("{k}={v}"));
    }
    if let Some(dir) = cwd {
        args.push("-c".into());
        args.push(dir.into());
    }
    args.extend(command.iter().cloned());
}

/// The client's argv, after the binary: attach the pane's grouped session
/// (creating it in the project's group the first time) and pin it to the
/// pane's window, by id — `=<client>:@<n>` selects that window in the
/// client's own session, whatever the window happens to be called. The `;` is tmux's own command separator, passed as one
/// argv element so no shell is involved.
///
/// `-u` is load-bearing. tmux decides whether the terminal it draws on can
/// take UTF-8 from the CLIENT's locale, and a client launched by a daemon
/// has none, so without the flag every non-ASCII cell is painted as `_`.
/// The webview always speaks UTF-8, so the flag is simply the truth.
pub fn attach_args(socket: &str, conf: &Path, project: &str, attach: &Attach) -> Result<Vec<String>, CoreError> {
    check_project(project)?;
    check_client(&attach.client)?;
    check_window_id(&attach.window)?;
    Ok(vec![
        "-u".into(),
        "-L".into(),
        socket.into(),
        "-f".into(),
        conf.to_string_lossy().into_owned(),
        "new-session".into(),
        "-A".into(),
        "-s".into(),
        attach.client.clone(),
        "-t".into(),
        format!("={project}"),
        ";".into(),
        "select-window".into(),
        "-t".into(),
        format!("={}:{}", attach.client, attach.window),
    ])
}

/// Is this error tmux's way of saying "nobody is home"? A list against a
/// server that has not been started is an empty list, not a failure.
fn no_server(err: &str) -> bool {
    err.contains("no server running") || err.contains("error connecting to")
}

// --- one tmux server -------------------------------------------------------------------

/// One tmux server: a socket name and the home whose `.term-hut/tmux.conf`
/// configures it (and which the shells inside get as `$HOME`).
pub struct Tmux {
    bin: PathBuf,
    socket: String,
    home: PathBuf,
    wrap: Wrap,
    /// The binary each pane's OSC tap runs (`osc_tap`), if any.
    tap: Option<PathBuf>,
}

impl Tmux {
    /// tmux on `socket`, configured from `home`. Fails when no tmux binary
    /// is found on PATH or the usual install prefixes.
    pub fn new(socket: &str, home: &Path) -> Result<Tmux, CoreError> {
        let bin = find_tmux(Some(home)).ok_or_else(|| CoreError::NotInstalled("tmux".into()))?;
        Ok(Tmux::at(bin, socket, home, direct))
    }

    /// tmux at `bin`, found by the caller, with every invocation passed
    /// through `wrap` — for a binary this process cannot run directly.
    pub fn at(bin: PathBuf, socket: &str, home: &Path, wrap: Wrap) -> Tmux {
        Tmux { bin, socket: socket.to_string(), home: home.to_path_buf(), wrap, tap: None }
    }

    /// Give each pane's window an OSC 9/777/99 tap (`osc_tap`) run by `exe`,
    /// which must answer `osc-tap <tty>` — this process's own binary,
    /// usually. A path the tmux server can exec: under a sandbox whose
    /// binaries it can't reach, leave it off and panes stay bell-only.
    pub fn with_tap(mut self, exe: PathBuf) -> Tmux {
        self.tap = Some(exe);
        self
    }

    /// The binary this drives.
    pub fn bin(&self) -> &Path {
        &self.bin
    }

    /// Make sure a config exists before a server could be started without
    /// one: `-f <missing>` is a hard error, and a server started without
    /// `-f` would load the user's own config onto our socket. The default
    /// style is only ever written here, when nothing has styled us yet.
    fn ensure_conf(&self) -> Result<PathBuf, CoreError> {
        let path = conf_path(&self.home);
        if path.is_file() {
            return Ok(path);
        }
        let version = probe_version_via(&self.bin, self.wrap).unwrap_or_default();
        write_conf(&self.home, &TmuxStyle::default(), &self.bin.to_string_lossy(), &version)
    }

    /// A tmux invocation on our socket and config, with the environment
    /// pinned. `TMUX` is cleared: inherited (this process started from
    /// inside a tmux), it makes every client refuse to nest. `HOME` is set:
    /// the server takes its environment from whichever invocation starts
    /// it, and the shells inside must see this home. `-u` for the same
    /// reason as in [`attach_args`]: launched from Finder there is no
    /// locale, and tmux then prints a `-F` tab as `_`.
    fn command(&self) -> Result<Command, CoreError> {
        let conf = self.ensure_conf()?;
        let mut cmd = Command::new(&self.bin);
        cmd.env_remove("TMUX").env_remove("TMUX_PANE").env("HOME", &self.home);
        cmd.arg("-u").arg("-L").arg(&self.socket).arg("-f").arg(conf);
        Ok(cmd)
    }

    fn run_cmd(&self, mut cmd: Command, args: &[&str]) -> Result<String, CoreError> {
        cmd.args(args);
        let out = (self.wrap)(cmd).output()?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(CoreError::Process(if err.is_empty() {
                format!("tmux {} failed", args.join(" "))
            } else {
                err
            }));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn run(&self, args: &[&str]) -> Result<String, CoreError> {
        self.run_cmd(self.command()?, args)
    }

    /// Every window on the server, one tab-separated line each:
    /// `window_id  window_name  project  pane_dead  command  cwd`. No server yet is
    /// an empty string.
    pub fn list(&self) -> Result<String, CoreError> {
        match self.run(&["list-windows", "-a", "-F", LIST_FORMAT]) {
            Err(CoreError::Process(e)) if no_server(&e) => Ok(String::new()),
            other => other,
        }
    }

    /// Every term.hut shell on the server, parsed ([`parse_sessions`]). No
    /// server yet is an empty list.
    pub fn sessions(&self) -> Result<Vec<TmuxSession>, CoreError> {
        match self.run(&["list-windows", "-a", "-F", SESSIONS_FORMAT]) {
            Err(CoreError::Process(e)) if no_server(&e) => Ok(Vec::new()),
            other => other.map(|s| parse_sessions(&s)),
        }
    }

    /// Kill panes' windows and client sessions by identity (`hut_…`).
    /// Names outside the namespace are skipped; names already gone are not
    /// an error. A window matches by its `@hut`, or — from before `@hut` —
    /// by being named the identity; its client session is the one in its
    /// `@hut_session`, or the identity itself for those older ones.
    pub fn kill(&self, sessions: &[String]) -> Result<(), CoreError> {
        let names: Vec<&String> = sessions.iter().filter(|n| check_session(n).is_ok()).collect();
        if names.is_empty() {
            return Ok(());
        }
        let listing = match self.run(&[
            "list-windows",
            "-a",
            "-F",
            "#{window_id}\t#{@hut}\t#{@hut_session}\t#{window_name}",
        ]) {
            Ok(s) => s,
            Err(CoreError::Process(e)) if no_server(&e) => return Ok(()),
            Err(e) => return Err(e),
        };
        let mut windows: Vec<&str> = Vec::new();
        let mut clients: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        for line in listing.lines() {
            let mut f = line.splitn(4, '\t');
            let (Some(id), Some(hut), Some(client), Some(name)) = (f.next(), f.next(), f.next(), f.next()) else {
                continue;
            };
            let ours = names.iter().any(|n| *n == hut || (hut.is_empty() && *n == name));
            if !ours || windows.contains(&id) {
                continue;
            }
            windows.push(id);
            if check_client(client).is_ok() && !clients.iter().any(|c| c == client) {
                clients.push(client.to_string());
            }
        }
        // The client session first, so a pane still attached sees its
        // client exit rather than hop to another window; a name that has
        // already gone makes tmux exit nonzero, which is the state we wanted.
        for c in &clients {
            let _ = self.run(&["kill-session", "-t", &format!("={c}")]);
        }
        // Windows by id: a name-only target resolves against "the current
        // session", which for a command-line client is whichever was used
        // last, not necessarily the project this window is in.
        for id in windows {
            let _ = self.run(&["kill-window", "-t", id]);
        }
        Ok(())
    }

    /// A pane's text — its screen and the last `history` lines of tmux's
    /// history above it (every line it kept when `None`), wrapped lines
    /// joined — by identity (`hut_…`, matched as [`Tmux::kill`] does). The
    /// exact record of what the shell printed, for a command block whose
    /// rows tmux dropped from the outer screen (tmuxStream.js). Read-only.
    pub fn capture(&self, session: &str, history: Option<u32>) -> Result<String, CoreError> {
        check_session(session)?;
        let listing = self.run(&["list-windows", "-a", "-F", "#{window_id}\t#{@hut}\t#{window_name}"])?;
        let id = listing
            .lines()
            .find_map(|line| {
                let mut f = line.splitn(3, '\t');
                let (id, hut, name) = (f.next()?, f.next()?, f.next()?);
                (hut == session || (hut.is_empty() && name == session)).then(|| id.to_string())
            })
            .ok_or_else(|| CoreError::Process(format!("no tmux window for {session}")))?;
        check_window_id(&id)?;
        let start = capture_start(history);
        self.run(&["capture-pane", "-p", "-J", "-S", &start, "-E", "-", "-t", &id])
    }

    /// Load the config into a running server (a theme switch); no server
    /// is nothing to do, since the next one reads the file anyway.
    pub fn reload(&self) -> Result<(), CoreError> {
        let conf = conf_path(&self.home);
        match self.run(&["source-file", &conf.to_string_lossy()]) {
            Err(CoreError::Process(e)) if no_server(&e) => Ok(()),
            other => other.map(|_| ()),
        }
    }

    /// Before a pane's client attaches: make sure the project session and
    /// the pane's window exist, in that order, and name them. Idempotent: a
    /// re-attach finds both already there and touches nothing but the
    /// option. Returns where the client attaches (see [`attach_args`]).
    ///
    /// `session` is the pane's identity (`hut_…`). A new window is created
    /// under that name, then tagged with it (`@hut`) and renamed after its
    /// place in the project (`term-hut/2`), which is also what its client
    /// session is called. A window from before the tag, still named by its
    /// identity, gets the same treatment on its first attach here, and its
    /// client session (named by the identity too) is renamed to match.
    ///
    /// `shell` and `env` are what the shell inside the window needs from us
    /// and would otherwise not get. The server outlives this spawn and is
    /// started from whatever environment we have (a Finder launch: no
    /// `$SHELL`, no IDE port), so the shell is pinned as `default-shell` and
    /// the variables go on the window itself (`-e`) rather than being
    /// inherited.
    ///
    /// `command` is the shell a NEW window starts, argv and all (the shell
    /// integration's, see `shell_integration::tmux_command`); empty leaves
    /// it to tmux's default-shell as a login shell. A window that already
    /// exists keeps the shell it has.
    pub fn prepare(
        &self,
        project: &str,
        session: &str,
        cwd: Option<&str>,
        shell: Option<&str>,
        env: &[(String, String)],
        command: &[String],
    ) -> Result<Attach, CoreError> {
        check_project(project)?;
        check_session(session)?;
        let cwd = cwd.filter(|s| !s.is_empty());
        let shell = shell.filter(|s| !s.is_empty());
        let exact = format!("={project}");
        let with_env = |args: &mut Vec<String>| window_args(args, env, cwd, command);
        if self.run(&["has-session", "-t", &exact]).is_err() {
            // May start the server, which reads `$SHELL` for its default
            // shell: hand it the resolved one.
            let mut args: Vec<String> =
                ["new-session", "-d", "-s", project, "-n", session].map(String::from).to_vec();
            with_env(&mut args);
            let mut cmd = self.command()?;
            if let Some(sh) = shell {
                cmd.env("SHELL", sh);
            }
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            self.run_cmd(cmd, &refs)?;
        }
        let rows = self.run(&[
            "list-windows",
            "-t",
            &exact,
            "-F",
            "#{window_id}\t#{window_index}\t#{@hut}\t#{@hut_session}\t#{window_name}",
        ])?;
        let found = rows.lines().find_map(|line| {
            let f: Vec<&str> = line.splitn(5, '\t').collect();
            let [id, index, hut, client, name] = f[..] else { return None };
            (hut == session || (hut.is_empty() && name == session))
                .then(|| (id.to_string(), index.to_string(), client.to_string()))
        });
        let (window, index, client) = match found {
            Some(w) => w,
            None => {
                let target = format!("={project}:");
                let mut args: Vec<String> = [
                    "new-window",
                    "-d",
                    "-P",
                    "-F",
                    "#{window_id}\t#{window_index}",
                    "-t",
                    &target,
                    "-n",
                    session,
                ]
                .map(String::from)
                .to_vec();
                with_env(&mut args);
                let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = self.run(&refs)?;
                let (id, index) = out.trim().split_once('\t').ok_or_else(|| {
                    CoreError::Process(format!("tmux new-window printed {out:?}"))
                })?;
                (id.to_string(), index.to_string(), String::new())
            }
        };
        check_window_id(&window)?;
        let client = if check_client(&client).is_ok() {
            client
        } else {
            // First attach of this window: name it after its place in the
            // project. The name is taken only by a client whose window has
            // gone without its hook running; the identity is never taken.
            let want = format!("{project}/{index}");
            let free = check_client(&want).is_ok()
                && self.run(&["has-session", "-t", &format!("={want}")]).is_err();
            let name = if free { want } else { session.to_string() };
            if name != session && self.run(&["has-session", "-t", &format!("={session}")]).is_ok() {
                // A client from before the rename, still attached or not.
                self.run(&["rename-session", "-t", &format!("={session}"), &name])?;
            }
            self.run(&["set-option", "-w", "-t", &window, "@hut", session])?;
            self.run(&["set-option", "-w", "-t", &window, "@hut_session", &name])?;
            self.run(&["rename-window", "-t", &window, &name])?;
            name
        };
        // Per window, not global: the user's own windows in a project
        // session keep tmux's ordinary close-on-exit.
        self.run(&["set-option", "-w", "-t", &window, "remain-on-exit", "on"])?;
        if let Some(exe) = &self.tap {
            self.tap_window(&window, exe);
        }
        if let Some(sh) = shell {
            let _ = self.run(&["set-option", "-g", "default-shell", sh]);
        }
        Ok(Attach { client, window })
    }

    /// Start the window's tap unless its pane already has a pipe: a new
    /// window, one from before the tap, or one whose tap has gone get one
    /// here, at every attach; a live one is never replaced. Best effort — a
    /// window without a tap still rings its bell, so nothing here can fail
    /// the attach.
    fn tap_window(&self, window: &str, exe: &Path) {
        let piped = self.run(&["display-message", "-p", "-t", window, "#{pane_pipe}"]);
        if piped.is_ok_and(|p| p.trim() == "0") {
            let _ = self.run(&["pipe-pane", "-O", "-t", window, &crate::osc_tap::pipe_command(exe)]);
        }
    }

    /// The pane's client, ready for a pty: the grouped session pinned to
    /// the pane's window (see [`attach_args`]).
    #[cfg(feature = "pty")]
    fn client(&self, project: &str, attach: &Attach) -> Result<CommandBuilder, CoreError> {
        let conf = self.ensure_conf()?;
        let mut cmd = CommandBuilder::new(&self.bin);
        cmd.args(attach_args(&self.socket, &conf, project, attach)?);
        cmd.env_remove("TMUX");
        cmd.env_remove("TMUX_PANE");
        cmd.env("HOME", &self.home);
        Ok(cmd)
    }
}

// --- terminals -------------------------------------------------------------------------

/// Which tmux window a pane lives in.
#[derive(Debug, Clone)]
pub struct TmuxPane {
    /// The project session's name (a sanitized folder name, never `hut_…`).
    pub project: String,
    /// The pane's identity (`hut_…`), which its window carries in `@hut`.
    pub session: String,
}

/// What `Ptys::spawn` starts.
#[derive(Debug, Clone)]
pub struct SpawnPty {
    /// The caller's id for the terminal; a live one is replaced.
    pub term_id: String,
    /// Working directory; `$HOME` when None or empty.
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// The login shell to run (tmux's default-shell for a tmux pane).
    pub shell: Option<String>,
    /// Variables the shell needs from us (the IDE port, a UTF-8 LANG);
    /// set on the tmux window too, since the server outlives this spawn.
    pub env: Vec<(String, String)>,
    /// The tmux window to attach, or None for a plain login shell.
    pub tmux: Option<TmuxPane>,
    /// The shell-integration scripts' directory (`shell_integration::dir`),
    /// or None for none. A tmux pane's shell gets it only when its window
    /// is new: an existing window keeps the shell it started with.
    pub integration: Option<PathBuf>,
}

/// Grace the process groups get to honor SIGHUP before SIGTERM, and then
/// SIGTERM before SIGKILL: a shell (or a TUI in front of it) that ignores
/// HUP must not outlive its terminal forever.
#[cfg(feature = "pty")]
const HUP_GRACE: Duration = Duration::from_secs(3);
#[cfg(feature = "pty")]
const TERM_GRACE: Duration = Duration::from_secs(2);

/// The seam between a terminal and its child's supervisor thread. `hangup`
/// records the request (with the foreground group captured while the
/// master was still live) and returns at once; the supervisor, the sole
/// owner of the child, sees the escalation through off the caller's thread.
#[cfg(feature = "pty")]
#[derive(Default)]
struct Supervision {
    state: Mutex<SupervisionState>,
    cv: Condvar,
}

#[cfg(feature = "pty")]
#[derive(Default)]
struct SupervisionState {
    /// Set once by `hangup`: Some(foreground group at hangup time, if any).
    hangup: Option<Option<libc::pid_t>>,
    /// Set once the child is reaped. From then its pid may be reused, so
    /// nothing may signal the shell's group again.
    reaped: bool,
}

/// Own `child` for its whole life: reap it (no zombies), and once a hangup
/// is requested, see that the shell's group AND the foreground group both
/// die, escalating SIGTERM then SIGKILL for whatever ignores HUP. The
/// foreground group matters on its own: a TUI in its own group that ignores
/// HUP keeps the slave open after its shell has gone, and with it the
/// reader thread and the master forever.
///
/// Signal safety: the shell's group is only signalled while the child is
/// unreaped (`try_wait` said so), so its pid can't have been reused. A
/// foreground group of its own is signalled only while `killpg(pg, 0)` says
/// it still has members, within the few seconds the ladder lasts.
#[cfg(feature = "pty")]
fn supervise(mut child: Box<dyn portable_pty::Child + Send + Sync>, shell_pid: Option<u32>, sup: Arc<Supervision>) {
    std::thread::spawn(move || {
        let shell_pg = shell_pid.map(|p| p as libc::pid_t);
        let mut hangup_at: Option<(Instant, Option<libc::pid_t>)> = None;
        let (mut sent_term, mut sent_kill) = (false, false);
        loop {
            let exited = !matches!(child.try_wait(), Ok(None));
            {
                let mut st = sup.state.lock_unpoisoned();
                if exited {
                    st.reaped = true;
                }
                if hangup_at.is_none() {
                    if let Some(fg) = st.hangup {
                        hangup_at = Some((Instant::now(), fg));
                    }
                }
            }
            let Some((t0, fg)) = hangup_at else {
                if exited {
                    return; // a natural exit: nothing to escalate
                }
                let st = sup.state.lock_unpoisoned();
                let _ = sup.cv.wait_timeout(st, Duration::from_millis(100));
                continue;
            };
            // When the foreground group is the shell's own, its liveness is
            // the child's: the instant after the reap that pgid is reusable.
            let fg_alive = match fg {
                Some(pg) if Some(pg) == shell_pg => !exited,
                Some(pg) => unsafe { libc::killpg(pg, 0) == 0 },
                None => false,
            };
            if exited && !fg_alive {
                return;
            }
            let elapsed = t0.elapsed();
            let signal = |sig| {
                if !exited {
                    if let Some(pg) = shell_pg {
                        unsafe { libc::killpg(pg, sig) };
                    }
                }
                if fg_alive {
                    if let Some(pg) = fg.filter(|pg| Some(*pg) != shell_pg) {
                        unsafe { libc::killpg(pg, sig) };
                    }
                }
            };
            if elapsed >= HUP_GRACE && !sent_term {
                sent_term = true;
                signal(libc::SIGTERM);
            }
            if elapsed >= HUP_GRACE + TERM_GRACE && !sent_kill {
                sent_kill = true;
                signal(libc::SIGKILL);
            }
            // SIGKILL can't be refused; a group that still reads alive well
            // past it (an unkillable D-state process) is left, not spun on.
            if sent_kill && elapsed >= HUP_GRACE + TERM_GRACE + Duration::from_secs(2) {
                return;
            }
            let st = sup.state.lock_unpoisoned();
            let _ = sup.cv.wait_timeout(st, Duration::from_millis(50));
        }
    });
}

/// One live terminal.
#[cfg(feature = "pty")]
struct Term {
    gen: u64,
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    shell_pid: Option<u32>,
    sup: Arc<Supervision>,
}

#[cfg(feature = "pty")]
impl Term {
    /// Hang up: SIGHUP the foreground group (a TUI, if one is running) and
    /// the shell's own group, and hand the rest of the ladder to the
    /// supervisor. Dropping the master alone can't do this: the reader
    /// holds a dup of it, so the kernel never sees the last reference close.
    ///
    /// Dropping this Term never writes into the pty: the reader thread
    /// holds the writer until the slave is closed (see `pump`).
    fn hangup(self) {
        let fg = self.master.process_group_leader();
        if let Some(pg) = fg {
            unsafe { libc::killpg(pg, libc::SIGHUP) };
        }
        let mut st = self.sup.state.lock_unpoisoned();
        if let Some(pid) = self.shell_pid.map(|p| p as libc::pid_t) {
            // Never the group of a reaped child: its pid may be someone
            // else's by now.
            if !st.reaped && fg != Some(pid) {
                unsafe { libc::killpg(pid, libc::SIGHUP) };
            }
        }
        if st.hangup.is_none() {
            st.hangup = Some(fg);
            self.sup.cv.notify_all();
        }
    }
}

/// The live terminals, keyed by term id.
#[cfg(feature = "pty")]
pub struct Ptys {
    tmux: Option<Tmux>,
    sink: Arc<dyn EventSink>,
    terms: Arc<Mutex<HashMap<String, Term>>>,
    gen: AtomicU64,
}

#[cfg(feature = "pty")]
impl Ptys {
    /// No terminals yet. `tmux` is the server tmux panes live on (None when
    /// tmux isn't installed: then every spawn naming a pane fails).
    pub fn new(tmux: Option<Tmux>, sink: Arc<dyn EventSink>) -> Ptys {
        Ptys { tmux, sink, terms: Arc::new(Mutex::new(HashMap::new())), gen: AtomicU64::new(0) }
    }

    /// Start `req`'s terminal, replacing and hanging up any live one under
    /// its id. Returns the spawn generation its events carry.
    pub fn spawn(&self, req: SpawnPty) -> Result<u64, CoreError> {
        // Names are checked before anything runs: this is where they
        // become an argv.
        let tmux = match &req.tmux {
            Some(pane) => {
                check_session(&pane.session)?;
                check_project(&pane.project)?;
                Some((self.tmux.as_ref().ok_or_else(|| CoreError::NotInstalled("tmux".into()))?, pane))
            }
            None => None,
        };
        let gen = self.gen.fetch_add(1, Ordering::SeqCst) + 1;
        let old = self.terms.lock_unpoisoned().remove(&req.term_id);
        if let Some(old) = old {
            old.hangup();
        }

        let shell = req
            .shell
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "/bin/sh".into());
        let cwd = req.cwd.as_deref().filter(|s| !s.is_empty());
        // What the shell's environment will hold: the request's variables
        // over ours. Scripts that can't be written leave the shell as it was.
        let getenv = |k: &str| {
            let ours = || std::env::var(k).ok();
            req.env.iter().rev().find(|(n, _)| n == k).map(|(_, v)| v.clone()).or_else(ours)
        };
        let dir = req.integration.as_deref().filter(|d| crate::shell_integration::install(d).is_ok());
        let launch = crate::shell_integration::launch(&shell, dir, getenv);
        // The variables that only the shell itself needs (on a tmux pane,
        // they go on its window instead).
        let mut shell_env: &[(String, String)] = &launch.env;
        let mut cmd = match tmux {
            Some((tmux, pane)) => {
                // Project session and window first, so the client has
                // something to pin itself to. A new window starts the
                // integrated shell (its variables in the argv, see
                // tmux_command); an existing one keeps the one it has.
                let command = crate::shell_integration::tmux_command(&shell, &launch);
                let attach = tmux.prepare(&pane.project, &pane.session, cwd, Some(&shell), &req.env, &command)?;
                let mut cmd = tmux.client(&pane.project, &attach)?;
                cmd.env("SHELL", &shell);
                shell_env = &[];
                cmd
            }
            None => {
                let mut cmd = CommandBuilder::new(&shell);
                cmd.args(&launch.args);
                cmd
            }
        };
        cmd.env("TERM", "xterm-256color");
        cmd.env("TERM_PROGRAM", "term.hut");
        for (k, v) in req.env.iter().chain(shell_env) {
            cmd.env(k, v);
        }
        match cwd {
            Some(dir) => cmd.cwd(dir),
            None => {
                if let Some(home) = std::env::var_os("HOME") {
                    cmd.cwd(home);
                }
            }
        }

        let pair = native_pty_system()
            .openpty(PtySize { rows: req.rows, cols: req.cols, pixel_width: 0, pixel_height: 0 })
            .map_err(pty_err)?;
        let child = pair.slave.spawn_command(cmd).map_err(pty_err)?;
        let shell_pid = child.process_id();
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(pty_err)?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer().map_err(pty_err)?));

        // The supervisor owns the child: it reaps it and, on hangup, sees
        // the escalation through (see `supervise`).
        let sup = Arc::new(Supervision::default());
        supervise(child, shell_pid, sup.clone());

        self.terms.lock_unpoisoned().insert(
            req.term_id.clone(),
            Term { gen, master: pair.master, writer: writer.clone(), shell_pid, sup },
        );
        self.pump(&req.term_id, gen, reader, writer);
        Ok(gen)
    }

    /// Forward the pty's raw bytes (never a lossy string: a UTF-8 sequence
    /// split across reads must arrive whole once joined), then the exit.
    ///
    /// The pump also keeps the terminal's writer alive until the read side
    /// ends, which is when no process has the slave open any more. The
    /// writer's last drop types `\n` and VEOF into the pty (portable-pty's
    /// Drop, to hang up a canonical-mode shell), and while a tmux client is
    /// still attached the tmux server reads those as C-j C-d and hands them
    /// to the pane: the shell exits, and with exit-empty the whole server.
    /// Held here, the last drop comes after the client has gone, so a
    /// hangup or a drop of every terminal never reaches a pane's shell.
    fn pump(&self, term_id: &str, gen: u64, mut reader: Box<dyn Read + Send>, writer: Arc<Mutex<Box<dyn Write + Send>>>) {
        let sink = self.sink.clone();
        let terms = self.terms.clone();
        let term_id = term_id.to_string();
        std::thread::spawn(move || {
            let out_event = format!("pty://output/{term_id}");
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => sink.emit(&out_event, json!({ "gen": gen, "bytes": buf[..n].to_vec() })),
                }
            }
            drop(writer);
            // The terminal is over: forget it, unless a respawn already
            // took its id.
            {
                let mut g = terms.lock_unpoisoned();
                if g.get(&term_id).is_some_and(|t| t.gen == gen) {
                    g.remove(&term_id);
                }
            }
            sink.emit(&format!("pty://exit/{term_id}"), json!({ "gen": gen }));
        });
    }

    /// Write keystrokes to a terminal. An unknown id is "no pty session".
    pub fn write(&self, term_id: &str, data: &[u8]) -> Result<(), CoreError> {
        // Written with the map unlocked: a write parked on tty backpressure
        // must stall only its own terminal.
        let writer = self.terms.lock_unpoisoned().get(term_id).map(|t| t.writer.clone());
        let writer = writer.ok_or(CoreError::NoSession)?;
        let mut w = writer.lock_unpoisoned();
        w.write_all(data).and_then(|_| w.flush())?;
        Ok(())
    }

    /// Resize a terminal. An unknown id is "no pty session".
    pub fn resize(&self, term_id: &str, cols: u16, rows: u16) -> Result<(), CoreError> {
        let g = self.terms.lock_unpoisoned();
        let t = g.get(term_id).ok_or(CoreError::NoSession)?;
        t.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(pty_err)
    }

    /// Hang up a terminal's pty. A tmux pane's shell lives on in its
    /// window. An unknown id is a no-op.
    pub fn kill(&self, term_id: &str) {
        let t = self.terms.lock_unpoisoned().remove(term_id);
        if let Some(t) = t {
            t.hangup();
        }
    }
}

#[cfg(feature = "pty")]
impl Drop for Ptys {
    /// Every terminal is hung up; tmux panes' shells live on in the server.
    fn drop(&mut self) {
        let all: Vec<Term> = self.terms.lock_unpoisoned().drain().map(|(_, t)| t).collect();
        for t in all {
            t.hangup();
        }
    }
}

#[cfg(feature = "pty")]
fn pty_err(e: impl std::fmt::Display) -> CoreError {
    CoreError::Io(e.to_string())
}

#[cfg(test)]
mod conf_tests {
    use super::*;

    /// tmux forwards a pane's OSC 9;4 progress report only to an outer
    /// terminal with the `progressbar` feature, so the `xterm*` entry (the
    /// one term.hut's clients match) carries it, for every tmux version: an
    /// unknown feature name is accepted silently by an older one.
    #[test]
    fn terminal_features_forward_progress() {
        for version in ["3.2a", "3.7c", ""] {
            let conf = render_conf(&TmuxStyle::default(), "/usr/bin/tmux", version);
            let line = conf.lines().find(|l| l.starts_with("set -s terminal-features ")).expect("terminal-features");
            let xterm = line
                .trim_start_matches("set -s terminal-features ")
                .trim_matches('"')
                .split(',')
                .find(|e| e.starts_with("xterm*:"))
                .expect("an xterm* entry");
            assert!(xterm.split(':').any(|f| f == "progressbar"), "{version}: {line}");
        }
    }
}

#[cfg(test)]
mod sessions_tests {
    use super::*;

    /// One window listed by its project session and again by a grouped
    /// client session, a user's own window, and a cwd with a tab in it.
    /// The pane's title is the program's own (OSC 0/2): an agent's task.
    #[test]
    fn parse_sessions_dedupes_windows_and_skips_the_users_own() {
        let out = "@1\thut_sh_a\tproj\t0\t4242\t1792548985\t1\tvim\t\u{2733} Fix the backoff\t/home/u/proj\n\
                   @1\thut_sh_a\tproj/1\t0\t4242\t1792548985\t1\tvim\t\u{2733} Fix the backoff\t/home/u/proj\n\
                   @2\tmine\tproj\t0\t4300\t1792548900\t0\tzsh\tmac.local\t/home/u\n\
                   @3\thut_sh_b\tother\t1\t\t\t\t\t\t/tmp/a\tb\n\
                   garbage\n";
        let s = parse_sessions(out);
        assert_eq!(s.len(), 2);
        assert_eq!(
            s[0],
            TmuxSession {
                window: "@1".into(),
                session: "hut_sh_a".into(),
                project: "proj".into(),
                dead: false,
                pid: Some(4242),
                activity: Some(1792548985),
                clients: 1,
                command: Some("vim".into()),
                title: Some("\u{2733} Fix the backoff".into()),
                cwd: Some("/home/u/proj".into()),
            }
        );
        assert!(s[1].dead);
        assert_eq!((s[1].pid, s[1].activity, s[1].clients, s[1].command.as_deref()), (None, None, 0, None));
        assert_eq!(s[1].title, None);
        assert_eq!(s[1].cwd.as_deref(), Some("/tmp/a\tb"));
    }

    /// A new window carries the integrated shell's variables and argv:
    /// variables and directory as options, the command last, word by word.
    #[test]
    fn window_args_carry_the_integrated_shell() {
        let dir = std::path::Path::new("/h/.term-hut/shell-integration");
        let launch = crate::shell_integration::launch("/bin/zsh", Some(dir), |_| None);
        let command = crate::shell_integration::tmux_command("/bin/zsh", &launch);
        let env = vec![("LANG".to_string(), "en_US.UTF-8".to_string())];
        let mut args: Vec<String> = ["new-window", "-d", "-n", "hut_sh_a"].map(String::from).to_vec();
        window_args(&mut args, &env, Some("/w"), &command);
        assert_eq!(
            args,
            [
                "new-window",
                "-d",
                "-n",
                "hut_sh_a",
                "-e",
                "LANG=en_US.UTF-8",
                "-c",
                "/w",
                "/usr/bin/env",
                "TERM_HUT_SHELL_INTEGRATION=/h/.term-hut/shell-integration",
                "ZDOTDIR=/h/.term-hut/shell-integration/zsh",
                "/bin/zsh",
                "-l",
            ]
        );
    }

    /// Off (or an unknown shell), a new window is what it always was:
    /// tmux's default-shell, no command of ours.
    #[test]
    fn window_args_without_integration_leave_the_shell_to_tmux() {
        let launch = crate::shell_integration::launch("/bin/zsh", None, |_| None);
        assert!(crate::shell_integration::tmux_command("/bin/zsh", &launch).is_empty());
        let mut args: Vec<String> = vec!["new-window".into()];
        window_args(&mut args, &[], None, &[]);
        assert_eq!(args, ["new-window"]);
    }

    /// The format asks for what the parser reads, the title before the cwd
    /// (which stays last: it may hold a tab).
    #[test]
    fn sessions_format_matches_the_parser() {
        let f: Vec<&str> = SESSIONS_FORMAT.split('\t').collect();
        assert_eq!(f.len(), 10);
        assert_eq!(f[8], "#{pane_title}");
        assert_eq!(f[9], "#{pane_current_path}");
    }
}
