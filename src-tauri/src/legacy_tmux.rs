//! Legacy tmux panes: shells that were already running in term.hut's tmux
//! server (`tmux -L hut`) when the app was upgraded to shell holders (#52).
//! This module goes once no pre-upgrade panes remain.
//!
//! Shell holders are the only backend for new panes (holders.rs, and
//! remote::holders on an SSH host). A pane made before the upgrade lives on
//! in its tmux window, on this machine or on a host, until its shell ends,
//! and this is all term.hut still does with it:
//!
//! * list it, beside the holders: the Shell sessions panel (which marks it
//!   "legacy (tmux)", ui/src/legacyTmux.js) and `th sessions`, and the
//!   page's reconcile, which keeps it (and sweeps it like any orphan);
//! * attach a tab to it, through the pane's own grouped client session as
//!   before, its output shown as plain PTY output (no stream fixes, no
//!   generated config, no OSC tap);
//! * watch another install's legacy pane on a host (a termhut://pane link,
//!   crate::Watch), read-only unless typing is allowed;
//! * read its screen (capture-pane, wrapped lines joined) for the Sessions
//!   view's agent cards, as a holder pane's is read from its holder;
//! * stop it: its client session, then its window.
//!
//! It never creates a pane, never reconfigures the server (no config is
//! loaded: `-f /dev/null`, which only a server's start would read), and
//! never ends the server or touches a window outside the `hut_` namespace.
//! When a legacy pane's window is gone its next shell is a holder.
//!
//! The layout it reads is the one the old backend made: one session per
//! project; every pane a window in it, carrying the pane's `hut_…` identity
//! in the window option `@hut` (or, older still, as the window's name); and
//! each pane attached through a grouped client session (`<project>/<n>`,
//! remembered in `@hut_session`) pinned to its window.

use hut_core::pty::PaneSession;

use crate::shells::{check_project, check_session};

use crate::panes::{RemoteAttach, RemotePane};
use crate::ssh::{SshConn, SshManager};

/// The socket the old backend's server listens on.
const SOCKET: &str = "hut";

/// One line per window, tab-separated: `window_id  identity  project
/// pane_dead  command  cwd`, the shape the page's parser
/// (shellReconcile.js parseWindows) reads and holders.rs list_line writes.
/// The identity is `@hut`, or the window's name when it has none.
const LIST_FORMAT: &str = "#{window_id}\t#{?@hut,#{@hut},#{window_name}}\t#{?session_group,#{session_group},#{session_name}}\t#{pane_dead}\t#{pane_current_command}\t#{pane_current_path}";

/// LIST_FORMAT with what the Shell sessions panel shows on top:
/// `window_id  identity  project  pane_dead  pane_pid  window_activity
/// window_active_clients  command  title  cwd`. The cwd stays last: it is
/// the one field that can itself hold a tab.
#[cfg(desktop)]
const SESSIONS_FORMAT: &str = "#{window_id}\t#{?@hut,#{@hut},#{window_name}}\t#{?session_group,#{session_group},#{session_name}}\t#{pane_dead}\t#{pane_pid}\t#{window_activity}\t#{window_active_clients}\t#{pane_current_command}\t#{pane_title}\t#{pane_current_path}";

/// Parse SESSIONS_FORMAT output: one row per window (grouped sessions list
/// each shared window once per session), and only windows in the `hut_`
/// namespace. Malformed lines are skipped.
#[cfg_attr(not(desktop), allow(dead_code))]
fn parse_sessions(stdout: &str) -> Vec<PaneSession> {
    let mut out: Vec<PaneSession> = Vec::new();
    for line in stdout.lines() {
        let f: Vec<&str> = line.splitn(10, '\t').collect();
        let [window, session, project, dead, pid, activity, clients, command, title, cwd] = f[..] else {
            continue;
        };
        if !window.starts_with('@') || check_session(session).is_err() || out.iter().any(|s| s.window == window) {
            continue;
        }
        let some = |s: &str| (!s.is_empty()).then(|| s.to_string());
        out.push(PaneSession {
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

/// A pane's client session as the server names it: `<project>/<index>`, or
/// the pane's identity. Read back out of `@hut_session`, which anyone on the
/// server can set, so it is checked before it reaches an argv, and so a
/// tampered option can never aim a kill at a project session (no `/`).
#[cfg_attr(not(desktop), allow(dead_code))]
fn check_client(name: &str) -> bool {
    match name.rsplit_once('/') {
        Some((project, index)) => {
            check_project(project).is_ok()
                && !index.is_empty()
                && index.len() <= 6
                && index.chars().all(|c| c.is_ascii_digit())
        }
        None => check_session(name).is_ok(),
    }
}

#[cfg_attr(not(desktop), allow(dead_code))]
fn check_window_id(id: &str) -> bool {
    id.len() > 1 && id.starts_with('@') && id[1..].chars().all(|c| c.is_ascii_digit())
}

/// Is this error tmux's way of saying "nobody is home"? No server is no
/// legacy panes. That includes a server on its way out: after a
/// `kill-server` (or a SIGTERM) it closes every new connection until it has
/// finished, and the client says "server exited unexpectedly" (every time
/// right after one on Debian's tmux 3.3a).
#[cfg_attr(not(desktop), allow(dead_code))]
fn no_server(err: &str) -> bool {
    err.contains("no server running") || err.contains("error connecting to") || err.contains("server exited unexpectedly")
}

/// Where a tmux binary may be, as a `sh` word list: `$PATH`, then the usual
/// install prefixes (a GUI launch's PATH, and an `ssh exec`'s, have none of
/// them).
const BIN_DIRS: &str = concat!(
    "$(printf %s \"$PATH\" | tr : ' ') ",
    "/opt/homebrew/bin /usr/local/bin /run/current-system/sw/bin ",
    "\"$HOME/.nix-profile/bin\" \"$HOME/.local/share/mise/shims\" \"$HOME/.local/bin\"",
);

/// capture-pane's `-S` for the screen and `history` lines above it.
fn capture_start(history: u32) -> String {
    if history == 0 {
        "0".into()
    } else {
        format!("-{history}")
    }
}

/// Pick the window whose identity is `session` out of `#{window_id}
/// #{@hut} #{window_name}` lines (tab-separated).
#[cfg_attr(not(desktop), allow(dead_code))]
fn window_of(listing: &str, session: &str) -> Option<String> {
    listing.lines().find_map(|line| {
        let f: Vec<&str> = line.splitn(3, '\t').collect();
        let [id, hut, name] = f[..] else { return None };
        let ours = hut == session || (hut.is_empty() && name == session);
        (ours && check_window_id(id)).then(|| id.to_string())
    })
}

// --- This machine -------------------------------------------------------------------

#[cfg(desktop)]
pub(crate) use local::{capture, kill, list, list_raw, local_attach};

#[cfg(desktop)]
mod local {
    use std::path::PathBuf;
    use std::process::Command;

    use super::*;
    use crate::panes::LocalPane;

    /// The binary, or None when it isn't installed (then nothing is
    /// legacy). Looked up once per process: every pane listing asks (the
    /// agent sessions poll every few seconds), and under Flatpak each
    /// lookup is a host `sh`. A tmux installed after launch can't have
    /// legacy panes of ours anyway: they are from before the migration.
    fn tmux_path() -> Option<PathBuf> {
        static PATH: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
        PATH.get_or_init(find_tmux).clone()
    }

    /// The lookup behind tmux_path. Under Flatpak, the host's, asked of the
    /// host: the sandbox has none, and the server ran there.
    fn find_tmux() -> Option<PathBuf> {
        if crate::hostspawn::under_flatpak() {
            let script = format!(
                "for d in {BIN_DIRS}; do if [ -x \"$d/tmux\" ]; then printf %s \"$d/tmux\"; exit 0; fi; done; exit 1"
            );
            let out = crate::hostspawn::command("sh").arg("-c").arg(script).output().ok()?;
            let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
            return (out.status.success() && path.starts_with('/')).then(|| PathBuf::from(path));
        }
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let mut dirs: Vec<PathBuf> =
            std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/run/current-system/sw/bin"].map(PathBuf::from));
        if let Some(h) = &home {
            dirs.extend([".nix-profile/bin", ".local/share/mise/shims", ".local/bin"].map(|d| h.join(d)));
        }
        dirs.into_iter().map(|d| d.join("tmux")).find(|p| p.is_file())
    }

    /// The old backend's server: a binary and a socket name (another one
    /// only in tests).
    pub(super) struct Server {
        pub bin: PathBuf,
        pub socket: String,
    }

    impl Server {
        /// This machine's, or None without tmux.
        pub fn local() -> Option<Server> {
            Some(Server { bin: tmux_path()?, socket: SOCKET.into() })
        }

        /// The global flags every invocation starts with: `-u` (a daemon
        /// has no locale, and tmux then prints a format's tab as `_`), the
        /// socket, and no config to load.
        fn flags(&self) -> Vec<String> {
            ["-u", "-L", &self.socket, "-f", "/dev/null"].map(String::from).to_vec()
        }

        /// Run one command on the server. An inherited `$TMUX` makes a
        /// client refuse to nest, so it is cleared.
        fn run(&self, args: &[&str]) -> Result<String, String> {
            let mut cmd = Command::new(&self.bin);
            cmd.env_remove("TMUX").env_remove("TMUX_PANE").args(self.flags()).args(args);
            let out = crate::hostspawn::wrap_command(cmd).output().map_err(|e| e.to_string())?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(if err.is_empty() { format!("tmux {} failed", args.join(" ")) } else { err });
            }
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        }

        /// A listing, or nothing when no server runs.
        fn listing(&self, format: &str) -> Result<String, String> {
            match self.run(&["list-windows", "-a", "-F", format]) {
                Err(e) if no_server(&e) => Ok(String::new()),
                other => other,
            }
        }

        pub fn list_raw(&self) -> Result<String, String> {
            self.listing(LIST_FORMAT)
        }

        pub fn sessions(&self) -> Result<Vec<PaneSession>, String> {
            self.listing(SESSIONS_FORMAT).map(|s| parse_sessions(&s))
        }

        /// Stop panes by identity: each one's client session first (an
        /// attached tab then sees its client exit), then its window, by id.
        /// Names outside the namespace are skipped; names already gone are
        /// the state we wanted.
        pub fn kill(&self, sessions: &[String]) -> Result<(), String> {
            let names: Vec<&String> = sessions.iter().filter(|n| check_session(n).is_ok()).collect();
            if names.is_empty() {
                return Ok(());
            }
            let listing = self.listing("#{window_id}\t#{@hut}\t#{@hut_session}\t#{window_name}")?;
            let mut windows: Vec<&str> = Vec::new();
            let mut clients: Vec<String> = names.iter().map(|n| n.to_string()).collect();
            for line in listing.lines() {
                let mut f = line.splitn(4, '\t');
                let (Some(id), Some(hut), Some(client), Some(name)) = (f.next(), f.next(), f.next(), f.next()) else {
                    continue;
                };
                let ours = names.iter().any(|n| *n == hut || (hut.is_empty() && *n == name));
                if !ours || windows.contains(&id) || !check_window_id(id) {
                    continue;
                }
                windows.push(id);
                if check_client(client) && !clients.iter().any(|c| c == client) {
                    clients.push(client.to_string());
                }
            }
            for c in &clients {
                let _ = self.run(&["kill-session", "-t", &format!("={c}")]);
            }
            for id in windows {
                let _ = self.run(&["kill-window", "-t", id]);
            }
            Ok(())
        }

        /// `session`'s screen and `history` lines above it, wrapped lines
        /// joined, or None when it has no window here.
        pub fn capture(&self, session: &str, history: u32) -> Result<Option<String>, String> {
            check_session(session)?;
            let listing = self.listing("#{window_id}\t#{@hut}\t#{window_name}")?;
            let Some(window) = window_of(&listing, session) else { return Ok(None) };
            let start = capture_start(history);
            self.run(&["capture-pane", "-p", "-J", "-S", &start, "-E", "-", "-t", &window]).map(Some)
        }

        /// The argv (after the binary) that attaches `session`'s window in
        /// `project`, or None when it has no window here. Through the pane's
        /// own grouped client session, created in the project's group if it
        /// went (a session, never a window), pinned to the window by id.
        pub fn attach_args(&self, session: &str, project: &str) -> Result<Option<Vec<String>>, String> {
            check_session(session)?;
            check_project(project)?;
            let exact = format!("={project}");
            let rows = match self.run(&["list-windows", "-t", &exact, "-F", "#{window_id}\t#{@hut}\t#{@hut_session}\t#{window_name}"]) {
                Ok(rows) => rows,
                // No server, or no such project: not a legacy pane.
                Err(_) => return Ok(None),
            };
            let found = rows.lines().find_map(|line| {
                let f: Vec<&str> = line.splitn(4, '\t').collect();
                let [id, hut, client, name] = f[..] else { return None };
                (hut == session || (hut.is_empty() && name == session)).then(|| (id.to_string(), client.to_string()))
            });
            let Some((window, client)) = found else { return Ok(None) };
            if !check_window_id(&window) {
                return Err(format!("bad window id: {window}"));
            }
            let client = if check_client(&client) { client } else { session.to_string() };
            let mut args = self.flags();
            args.extend(
                ["new-session", "-A", "-s", &client, "-t", &exact, ";", "select-window", "-t", &format!("={client}:{window}")]
                    .map(String::from),
            );
            Ok(Some(args))
        }
    }

    /// This machine's legacy panes, as LIST_FORMAT lines: nothing without
    /// tmux, without a server, or when it won't answer.
    pub(crate) fn list_raw() -> String {
        Server::local().and_then(|s| s.list_raw().ok()).unwrap_or_default()
    }

    /// This machine's legacy panes, as the Shell sessions panel's rows.
    pub(crate) fn list() -> Vec<PaneSession> {
        Server::local().and_then(|s| s.sessions().ok()).unwrap_or_default()
    }

    /// `session`'s screen (and `history` lines above it) when it is a
    /// legacy pane here, else None.
    pub(crate) fn capture(session: &str, history: u32) -> Option<String> {
        Server::local()?.capture(session, history).ok().flatten()
    }

    /// Stop those of `sessions` that are legacy panes here.
    pub(crate) fn kill(sessions: &[String]) -> Result<(), String> {
        match Server::local() {
            Some(s) => s.kill(sessions),
            None => Ok(()),
        }
    }

    /// What shows `pane` when it is a legacy pane here: its client, for a
    /// PTY of ours. None when it isn't one (then it is a holder's).
    pub(crate) fn local_attach(pane: &LocalPane<'_>) -> Result<Option<portable_pty::CommandBuilder>, String> {
        let Some(server) = Server::local() else { return Ok(None) };
        let Some(args) = server.attach_args(pane.session, pane.project)? else { return Ok(None) };
        let mut cmd = if crate::hostspawn::under_flatpak() {
            // env_remove below cannot cross to the host (see hostspawn), so
            // the unset happens over there.
            let mut cmd = portable_pty::CommandBuilder::new("env");
            cmd.args(["-u", "TMUX", "-u", "TMUX_PANE"]);
            cmd.arg(server.bin.as_os_str());
            cmd
        } else {
            crate::disclaim::session_command(server.bin.as_os_str())
        };
        cmd.args(args);
        cmd.env_remove("TMUX");
        cmd.env_remove("TMUX_PANE");
        cmd.env("SHELL", pane.shell);
        Ok(Some(cmd))
    }
}

// --- A host ---------------------------------------------------------------------------

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Wrap `body` in what every remote invocation needs: clear `TMUX`, resolve
/// the binary into `$TMUXBIN` (exit 127 without one), and define `T` as an
/// invocation on the old socket with no config to load.
fn remote(body: &str) -> String {
    format!(
        "unset TMUX TMUX_PANE; TMUXBIN=; \
         for d in {BIN_DIRS}; do \
           if [ -x \"$d/tmux\" ]; then TMUXBIN=\"$d/tmux\"; break; fi; \
         done; \
         if [ -z \"$TMUXBIN\" ]; then echo 'tmux not installed' >&2; exit 127; fi; \
         T() {{ \"$TMUXBIN\" -u -L {SOCKET} -f /dev/null \"$@\"; }}; \
         {body}"
    )
}

/// The script that lists a host's legacy panes (LIST_FORMAT lines), for
/// remote::holders' listing to run after the holders'. Exits 127 on a host
/// without tmux and fails with no server; the caller reads either as none.
pub(crate) fn remote_list_script() -> String {
    remote(&format!("T list-windows -a -F {}", sh_quote(LIST_FORMAT)))
}

/// The script that stops `sessions` on a host, as `Server::kill` does
/// here, or None when no name is ours.
fn remote_kill_body(sessions: &[String]) -> Option<String> {
    let names: Vec<&String> = sessions.iter().filter(|n| check_session(n).is_ok()).collect();
    if names.is_empty() {
        return None;
    }
    let quoted = names.iter().map(|n| sh_quote(n)).collect::<Vec<_>>().join(" ");
    // The `case` is check_client's shape, so a tampered `@hut_session`
    // cannot aim this at a project.
    Some(format!(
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
    ))
}

/// Stop those of `sessions` that are legacy panes on `conn`'s host. Best
/// effort, like any stop: a pane that is already gone is what was asked.
pub(crate) fn kill_remote(ssh: &SshManager, conn: &SshConn, sessions: &[String]) {
    if let Some(body) = remote_kill_body(sessions) {
        let _ = ssh.exec_within(conn, &remote(&body), crate::shells::REMOTE_PANE_DEADLINE);
    }
}

/// The script that prints `session`'s screen (and `history` lines above
/// it) on a host, as `Server::capture` does here; exits 1 when it has no
/// window.
fn remote_capture_body(session: &str, history: u32) -> Result<String, String> {
    check_session(session)?;
    let s = sh_quote(session);
    // "0" or "-<digits>": nothing to quote.
    let start = capture_start(history);
    Ok(format!(
        "W=$(T list-windows -a -F '#{{window_id}} #{{?@hut,#{{@hut}},-}} #{{window_name}}' 2>/dev/null \
           | awk -v id={s} '$2 == id || ($2 == \"-\" && $3 == id) {{ print $1; exit }}'); \
         case \"$W\" in @[0-9]*) ;; *) echo 'no such pane' >&2; exit 1 ;; esac; \
         T capture-pane -p -J -S {start} -E - -t \"$W\""
    ))
}

/// `session`'s screen on `conn`'s host when it is a legacy pane there,
/// else None.
pub(crate) fn capture_remote(ssh: &SshManager, conn: &SshConn, session: &str, history: u32) -> Option<String> {
    let body = remote_capture_body(session, history).ok()?;
    let (out, _, code) = ssh.exec_within(conn, &remote(&body), crate::shells::REMOTE_PANE_DEADLINE).ok()?;
    (code == 0).then_some(out)
}

/// The `sh` an SSH PTY channel execs to show a host's legacy pane: find
/// the window whose identity is `session` in the project's session and
/// attach it through the pane's client session (created in the project's
/// group if it went: a session, never a window), pinned to the window. A
/// window that has gone says so and exits 3.
fn remote_attach_cmd(session: &str, project: &str) -> Result<String, String> {
    check_session(session)?;
    check_project(project)?;
    // Both guards limit their names to [A-Za-z0-9_-]; quoted anyway, so the
    // guard is visibly the reason this is safe. What tmux hands back ($W,
    // $C) is only ever used double-quoted.
    let (s, proj_exact) = (sh_quote(session), sh_quote(&format!("={project}")));
    Ok(remote(&format!(
        "set -- $(T list-windows -t {proj_exact} -F '#{{window_id}} #{{?@hut,#{{@hut}},-}} #{{?@hut_session,#{{@hut_session}},-}} #{{window_name}}' 2>/dev/null \
           | awk -v id={s} '$2 == id || ($2 == \"-\" && $4 == id) {{ print $1, $3; exit }}'); \
         if [ -z \"$1\" ]; then printf '\\r\\nThat shell has ended.\\r\\n'; exit 3; fi; \
         W=\"$1\"; C=\"$2\"; \
         case \"$C\" in hut_*|?*/[0-9]*) ;; *) C={s} ;; esac; \
         exec \"$TMUXBIN\" -u -L {SOCKET} -f /dev/null new-session -A -s \"$C\" -t {proj_exact} \\; select-window -t \"=$C:$W\""
    )))
}

/// Watch another term.hut's legacy pane on this host (a termhut://pane
/// link followed on another device): find the window whose `@hut` is
/// `session` — `hut_<their install>_<pane key>`, which this install never
/// sweeps or kills — and attach it through a throwaway session of our own
/// in the project's group (`view_<pid>`, gone when we detach). Always
/// `ignore-size`, so a watcher never reflows the owner's window, and
/// `read-only` unless `writable`. A shell that has ended says so, exit 3.
fn remote_watch_cmd(session: &str, project: &str, writable: bool) -> Result<String, String> {
    check_session(session)?;
    check_project(project)?;
    let (s, proj_exact) = (sh_quote(session), sh_quote(&format!("={project}")));
    let flags = if writable { "ignore-size" } else { "read-only,ignore-size" };
    Ok(remote(&format!(
        "set -- $(T list-windows -t {proj_exact} -F '#{{window_id}} #{{?@hut,#{{@hut}},-}}' 2>/dev/null \
           | awk -v id={s} '$2 == id {{ print $1; exit }}'); \
         if [ -z \"$1\" ]; then printf '\\r\\nThat shell has ended.\\r\\n'; exit 3; fi; \
         W=\"$1\"; V=\"view_$$\"; \
         T new-session -d -s \"$V\" -t {proj_exact} \\; set-option -t \"$V\" destroy-unattached on \\; select-window -t \"=$V:$W\"; \
         exec \"$TMUXBIN\" -u -L {SOCKET} -f /dev/null attach-session -f {flags} -t \"=$V\""
    )))
}

/// What an SSH PTY channel execs to show `pane`, a legacy pane on its host
/// (remote::holders decided it is one), or another install's, watched.
pub(crate) fn remote_attach(pane: &RemotePane<'_>) -> Result<RemoteAttach, String> {
    let cmd = match pane.watch {
        crate::Watch::Own => remote_attach_cmd(pane.session, pane.project)?,
        w => remote_watch_cmd(pane.session, pane.project, w == crate::Watch::Writable)?,
    };
    Ok(RemoteAttach::plain(cmd))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// One window listed by its project session and again by a grouped
    /// client session, a user's own window, and a cwd with a tab in it.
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
            PaneSession {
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
        assert_eq!(s[1].cwd.as_deref(), Some("/tmp/a\tb"));
    }

    #[test]
    fn client_names_are_a_project_index_or_an_identity() {
        assert!(check_client("term-hut/2"));
        assert!(check_client("hut_sh_abc"));
        assert!(!check_client("term-hut"), "a project session");
        assert!(!check_client("term-hut/x"));
        assert!(!check_client("a;b/1"));
        assert!(check_window_id("@7") && !check_window_id("7") && !check_window_id("@7;id"));
    }

    /// No server, a socket nobody answers on, and a server that is ending
    /// (it hangs up on a new client) are all no legacy panes; any other
    /// error is still one.
    #[test]
    fn a_server_that_is_gone_or_going_is_no_server() {
        assert!(no_server("no server running on /tmp/tmux-501/hut"));
        assert!(no_server("error connecting to /tmp/tmux-501/hut (Connection refused)"));
        assert!(no_server("server exited unexpectedly"));
        assert!(!no_server("can't find window: @9"));
    }

    /// The scripts are shell scripts, so the guards do real work: a name
    /// that got past them would be interpolated into `sh`.
    #[test]
    fn a_capture_reads_the_screen_or_as_many_lines_above_as_asked() {
        assert_eq!(capture_start(0), "0");
        assert_eq!(capture_start(240), "-240");
        let listing = "@1\thut_sh_a\tproj/1\n@2\t\thut_sh_old\n@x\thut_sh_bad\tw\n";
        assert_eq!(window_of(listing, "hut_sh_a"), Some("@1".into()));
        assert_eq!(window_of(listing, "hut_sh_old"), Some("@2".into()), "named, from before @hut");
        assert_eq!(window_of(listing, "hut_sh_bad"), None, "not a window id");
        assert_eq!(window_of(listing, "hut_sh_none"), None);
        assert!(remote_capture_body("mine", 0).is_err());
        assert!(remote_capture_body("hut_x;rm -rf ~", 0).is_err());
        let body = remote_capture_body("hut_x_sh_a", 3).unwrap();
        assert!(body.contains("capture-pane -p -J -S -3 -E - -t \"$W\""), "{body}");
    }

    #[test]
    fn remote_scripts_refuse_anything_outside_the_namespace() {
        for (s, p) in [("dev", "proj"), ("hut_a;id", "proj"), ("hut_a$(id)", "proj"), ("hut_a'b", "proj"), ("", "proj"), ("hut_sh_a", "p;id"), ("hut_sh_a", "")] {
            assert!(remote_attach_cmd(s, p).is_err(), "{s} {p}");
            assert!(remote_watch_cmd(s, p, false).is_err(), "{s} {p}");
        }
        assert_eq!(remote_kill_body(&["dev".into(), "hut_a;id".into()]), None);
    }

    #[test]
    fn a_watch_is_read_only_unless_asked_and_never_resizes() {
        let ro = remote_watch_cmd("hut_k3f9x2m1p0qa_sh_abc123", "term-hut", false).unwrap();
        assert!(ro.contains("-v id='hut_k3f9x2m1p0qa_sh_abc123'"));
        assert!(ro.contains("attach-session -f read-only,ignore-size"));
        assert!(ro.contains("destroy-unattached on"));
        assert!(!ro.contains("kill-"), "a watcher ends nothing");
        let rw = remote_watch_cmd("hut_k3f9x2m1p0qa_sh_abc123", "term-hut", true).unwrap();
        assert!(rw.contains("attach-session -f ignore-size -t"));
    }

    /// Every script: `$TMUX` cleared, the binary searched beyond a bare
    /// PATH, no config loaded, and a distinct status without tmux.
    #[test]
    fn the_preamble_finds_tmux_and_loads_no_config() {
        let cmd = remote_attach_cmd("hut_sh_a", "p").unwrap();
        assert!(cmd.contains("unset TMUX TMUX_PANE"));
        assert!(cmd.contains("/opt/homebrew/bin") && cmd.contains("$HOME/.local/bin"));
        assert!(cmd.contains("-L hut -f /dev/null"));
        assert!(cmd.contains("exit 127"));
        assert!(cmd.contains("exec \"$TMUXBIN\" -u -L hut -f /dev/null new-session -A -s \"$C\" -t '=p' \\; select-window -t \"=$C:$W\""));
    }

    // --- Against a live server ---------------------------------------------------------

    fn tmux() -> Option<PathBuf> {
        ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"].map(PathBuf::from).into_iter().find(|p| p.is_file())
    }

    /// A scratch server (never `-L hut`), torn down with its socket file.
    struct Scratch {
        bin: PathBuf,
        socket: String,
        home: PathBuf,
        _one: std::sync::MutexGuard<'static, ()>,
    }

    /// One scratch server at a time.
    static LIVE: std::sync::Mutex<()> = std::sync::Mutex::new(());

    impl Scratch {
        fn new(tag: &str) -> Option<Scratch> {
            let Some(bin) = tmux() else {
                eprintln!("skipped: no tmux");
                return None;
            };
            let socket = format!("hutlegacy-{tag}-{}", std::process::id());
            let home = std::env::temp_dir().join(format!("hut-legacy-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&home);
            std::fs::create_dir_all(&home).unwrap();
            let one = LIVE.lock().unwrap_or_else(|p| p.into_inner());
            Some(Scratch { bin, socket, home, _one: one })
        }

        fn ctl(&self, args: &[&str]) -> String {
            let out = Command::new(&self.bin)
                .env_remove("TMUX")
                .args(["-L", &self.socket, "-f", "/dev/null"])
                .args(args)
                .env("HOME", &self.home)
                .env("SHELL", "/bin/sh")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }

        /// The old backend's layout, made by hand: a pane's window in the
        /// project's session, tagged and named, and its client session.
        fn old_pane(&self, project: &str, id: &str, client: &str) -> String {
            if !self.ctl(&["list-sessions", "-F", "#{session_name}"]).lines().any(|l| l == project) {
                self.ctl(&["new-session", "-d", "-s", project, "-n", "first", "sh"]);
            }
            let w = self.ctl(&["new-window", "-d", "-P", "-F", "#{window_id}", "-t", &format!("={project}:"), "-n", client, "sh"]);
            self.ctl(&["set-option", "-w", "-t", &w, "@hut", id]);
            self.ctl(&["set-option", "-w", "-t", &w, "@hut_session", client]);
            self.ctl(&["new-session", "-d", "-s", client, "-t", &format!("={project}")]);
            w
        }

        fn windows(&self) -> Vec<String> {
            let mut w: Vec<String> =
                self.ctl(&["list-windows", "-a", "-F", "#{window_name}"]).lines().map(str::to_string).collect();
            w.sort();
            w.dedup();
            w
        }

        fn sh(&self, shell: &str, script: &str) -> (String, i32) {
            let script = script.replace(&format!("-L {SOCKET} "), &format!("-L {} ", self.socket));
            let out = Command::new(shell).arg("-c").arg(script).env("HOME", &self.home).output().unwrap();
            (String::from_utf8_lossy(&out.stdout).trim().to_string(), out.status.code().unwrap_or(-1))
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            self.ctl(&["kill-server"]);
            let _ = std::fs::remove_dir_all(&self.home);
            // kill-server leaves the socket file: every run would add one.
            let dir = std::env::var_os("TMUX_TMPDIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"));
            let _ = std::fs::remove_file(dir.join(format!("tmux-{}", unsafe { libc::getuid() })).join(&self.socket));
        }
    }

    /// This machine's half on a scratch server: a legacy pane is listed,
    /// attached through its own client session, and stopped with it; a
    /// user's window and other panes stay; nothing is created.
    #[cfg(desktop)]
    #[test]
    fn local_panes_list_attach_and_stop_without_making_any() {
        let Some(srv) = Scratch::new("local") else { return };
        let a = srv.old_pane("proj", "hut_sh_a", "proj/1");
        srv.old_pane("proj", "hut_sh_b", "proj/2");
        srv.ctl(&["new-window", "-d", "-t", "=proj:", "-n", "mine", "sh"]);
        let server = local::Server { bin: srv.bin.clone(), socket: srv.socket.clone() };

        let raw = server.list_raw().unwrap();
        assert!(raw.lines().any(|l| l.starts_with(&format!("{a}\thut_sh_a\tproj\t0\t"))), "{raw}");
        let rows = server.sessions().unwrap();
        assert_eq!(rows.iter().map(|r| r.session.as_str()).collect::<Vec<_>>(), ["hut_sh_a", "hut_sh_b"]);

        let before = srv.windows();
        let args = server.attach_args("hut_sh_a", "proj").unwrap().expect("a legacy pane");
        let tail: Vec<&str> = args.iter().map(String::as_str).skip(5).collect();
        assert_eq!(&args[..5], ["-u", "-L", srv.socket.as_str(), "-f", "/dev/null"]);
        assert_eq!(tail, ["new-session", "-A", "-s", "proj/1", "-t", "=proj", ";", "select-window", "-t", &format!("=proj/1:{a}")]);
        assert_eq!(server.attach_args("hut_sh_none", "proj").unwrap(), None, "no window: a holder's");
        assert_eq!(server.attach_args("hut_sh_a", "other").unwrap(), None);
        assert_eq!(srv.windows(), before, "looking never makes a window");

        // Its screen, read; a pane with no window has none here.
        srv.ctl(&["send-keys", "-t", &a, "echo captured-$((3*4))", "Enter"]);
        let found = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            server.capture("hut_sh_a", 0).unwrap().is_some_and(|t| t.lines().any(|l| l == "captured-12"))
        });
        assert!(found, "the capture never showed the output: {:?}", server.capture("hut_sh_a", 0));
        assert_eq!(server.capture("hut_sh_none", 0).unwrap(), None);
        assert!(server.capture("mine", 0).is_err(), "outside the namespace");
        assert_eq!(srv.windows(), before, "reading never makes a window");

        server.kill(&["hut_sh_b".into(), "mine".into()]).unwrap();
        assert_eq!(srv.windows(), ["first", "mine", "proj/1"]);
        let sessions = srv.ctl(&["list-sessions", "-F", "#{session_name}"]);
        assert!(!sessions.lines().any(|l| l == "proj/2") && sessions.lines().any(|l| l == "proj/1"), "{sessions}");

        // No server: nothing listed, nothing to stop.
        srv.ctl(&["kill-server"]);
        assert_eq!(server.list_raw().unwrap(), "");
        assert!(server.sessions().unwrap().is_empty());
        server.kill(&["hut_sh_a".into()]).unwrap();
    }

    /// A host's half, the scripts run for real under sh (and zsh, a common
    /// login shell): the listing, the attach (everything but its final
    /// exec), a gone window, and the stop.
    #[test]
    fn remote_scripts_on_a_live_server() {
        for shell in ["/bin/sh", "/bin/zsh"] {
            if Path::new(shell).exists() {
                remote_scripts_on(shell);
            }
        }
    }

    fn remote_scripts_on(shell: &str) {
        let tag = shell.rsplit('/').next().unwrap();
        let Some(srv) = Scratch::new(&format!("remote-{tag}")) else { return };
        let a = srv.old_pane("proj", "hut_x_sh_a", "proj/1");
        srv.old_pane("proj", "hut_x_sh_b", "proj/2");
        srv.ctl(&["new-window", "-d", "-t", "=proj:", "-n", "mine", "sh"]);
        let before = srv.windows();

        let (listed, code) = srv.sh(shell, &remote_list_script());
        assert_eq!(code, 0, "{listed}");
        assert!(listed.lines().any(|l| l.starts_with(&format!("{a}\thut_x_sh_a\tproj\t0\t"))), "{listed}");

        let attach = |id: &str| {
            let cmd = remote_attach_cmd(id, "proj").unwrap();
            let cut = cmd.find("exec \"$TMUXBIN\"").unwrap();
            srv.sh(shell, &format!("{}echo \"$C $W\"", &cmd[..cut]))
        };
        assert_eq!(attach("hut_x_sh_a"), (format!("proj/1 {a}"), 0));
        let (gone, code) = attach("hut_x_sh_none");
        assert_eq!(code, 3, "{gone}");
        assert!(gone.contains("That shell has ended."), "{gone}");
        assert_eq!(srv.windows(), before, "attaching never makes a window");

        srv.ctl(&["send-keys", "-t", &a, "echo captured-$((3*4))", "Enter"]);
        let capture = |id: &str| srv.sh(shell, &remote(&remote_capture_body(id, 0).unwrap()));
        let found = (0..100).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            capture("hut_x_sh_a").0.lines().any(|l| l == "captured-12")
        });
        assert!(found, "the capture never showed the output: {:?}", capture("hut_x_sh_a"));
        assert_eq!(capture("hut_x_sh_none").1, 1);
        assert_eq!(srv.windows(), before, "reading never makes a window");

        let (_, code) = srv.sh(shell, &remote(&remote_kill_body(&["hut_x_sh_b".into(), "mine".into()]).unwrap()));
        assert_eq!(code, 0);
        assert_eq!(srv.windows(), ["first", "mine", "proj/1"]);
        let sessions = srv.ctl(&["list-sessions", "-F", "#{session_name}"]);
        assert!(!sessions.lines().any(|l| l == "proj/2") && sessions.lines().any(|l| l == "proj/1"), "{sessions}");
    }
}
