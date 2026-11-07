//! The pane transport seam: every place the app spawns, attaches, writes to,
//! resizes, lists or kills a persistent shell goes through a [`PaneBackend`].
//!
//! A pane is a shell that outlives the app (shells.rs, Tier 3a). Today one
//! backend holds them, tmux (`tmux -L hut`, shells::TmuxPanes); the shell
//! holders (`hut-server hold`, docs/hut-server-next.html) are the next, for
//! local panes (#42) and for remote ones (#43, where Route::SshTerminal's
//! channel runs `hut-server attach` instead of a tmux client). Callers name
//! the operation, never the backend:
//!
//! * spawn + attach: `local_attach` hands back the command a local PTY runs
//!   to show the pane (creating it first), `remote_attach` the `sh` an SSH
//!   PTY channel execs (Route::SshTerminal, ssh.rs spawn_pty). Either way the
//!   result is one process on one PTY whose bytes we forward, so the
//!   generations, gates and replay downstream don't know which backend it is.
//! * write / resize: bytes and winsize to that attached PTY ([`PaneIo`]).
//! * list / kill: the Sessions view, the orphan sweep, closing a pane and
//!   `th sessions`, locally and over `ssh exec`.
//!
//! Which backend: the `terminal.backend` setting ("tmux" | "holder", default
//! tmux), pushed by the page (terminalBackend.js) the way shell integration
//! is. Until #42 / #43 land there is no holder backend, so "holder" resolves
//! to tmux and says so in the log.

use std::sync::atomic::{AtomicU8, Ordering};

use crate::ssh::{SshConn, SshManager};
use crate::PtyGrid;

pub(crate) use hut_core::pty::TmuxSession;

/// The `terminal.backend` setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BackendKind {
    Tmux,
    Holder,
}

impl BackendKind {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "tmux" => Ok(BackendKind::Tmux),
            "holder" => Ok(BackendKind::Holder),
            other => Err(format!("unknown terminal backend {other:?} (tmux or holder)")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            BackendKind::Tmux => "tmux",
            BackendKind::Holder => "holder",
        }
    }
}

/// A local pane to spawn (if missing) and attach to.
#[cfg(desktop)]
pub(crate) struct LocalPane<'a> {
    /// The pane's durable identity (`hut_…`, shells::check_session).
    pub session: &'a str,
    /// The project it belongs to (shells::check_project).
    pub project: &'a str,
    pub cwd: Option<&'a str>,
    /// The login shell a new pane starts.
    pub shell: &'a str,
    /// Environment the pane's shell needs from us that it would not inherit
    /// (a pane outlives this launch): the IDE port, LANG, the pane id.
    pub inherit: &'a [(String, String)],
}

/// A remote pane, attached over an SSH PTY channel (Route::SshTerminal).
pub(crate) struct RemotePane<'a> {
    pub session: &'a str,
    pub project: &'a str,
    pub cwd: Option<&'a str>,
    /// Another term.hut's pane, watched rather than owned (crate::Watch).
    pub watch: crate::Watch,
}

/// The attached PTY of a live terminal: what write and resize reach. A local
/// write goes through the writer (its own lock, taken with the sessions map
/// released), a local resize through the master (one ioctl, under it).
pub(crate) enum PaneIo<'a> {
    #[cfg(desktop)]
    LocalWriter(&'a std::sync::Mutex<Box<dyn std::io::Write + Send>>),
    #[cfg(desktop)]
    LocalMaster(&'a (dyn portable_pty::MasterPty + Send)),
    Remote(&'a crate::ssh::RemotePty),
}

/// One way of holding persistent shells. Every method is the whole
/// operation, guards included: the names reaching here come from the page,
/// and this is the boundary where they become an argv or a script.
pub(crate) trait PaneBackend: Send + Sync {
    fn kind(&self) -> BackendKind;

    /// Make sure the pane exists (creating it in `cwd` with `shell`) and
    /// return the command whose PTY shows it.
    #[cfg(desktop)]
    fn local_attach(&self, pane: &LocalPane<'_>) -> Result<portable_pty::CommandBuilder, String>;

    /// The `sh` an SSH PTY channel execs to create (if missing) and show a
    /// remote pane, or to watch someone else's.
    fn remote_attach(&self, pane: &RemotePane<'_>) -> Result<String, String>;

    /// This machine's panes, raw, for the page's parser (shellReconcile.js).
    fn list_raw(&self) -> Result<String, String>;
    /// This machine's panes, parsed (the Sessions view, `th sessions`).
    fn list(&self) -> Result<Vec<TmuxSession>, String>;
    /// Stop these panes. Names outside our namespace are skipped.
    fn kill(&self, sessions: &[String]) -> Result<(), String>;

    /// A host's panes, raw, as list_raw.
    fn list_remote(&self, ssh: &SshManager, conn: &SshConn) -> Result<String, String>;
    /// Stop these panes on a host.
    fn kill_remote(&self, ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String>;

    /// Keystrokes to an attached pane. Every backend so far attaches through
    /// a PTY, so this is the PTY's write.
    fn write(&self, io: PaneIo<'_>, data: &[u8]) -> Result<(), String> {
        match io {
            #[cfg(desktop)]
            PaneIo::LocalWriter(w) => {
                use std::io::Write;
                w.lock().unwrap().write_all(data).map_err(|e| e.to_string())
            }
            #[cfg(desktop)]
            PaneIo::LocalMaster(_) => Err("a pane is written through its writer".into()),
            PaneIo::Remote(remote) => remote.write(data),
        }
    }

    /// A new size for an attached pane, pixels included (see PtyGrid).
    fn resize(&self, io: PaneIo<'_>, size: PtyGrid) -> Result<(), String> {
        match io {
            #[cfg(desktop)]
            PaneIo::LocalMaster(m) => m.resize(size.pty_size()).map_err(|e| e.to_string()),
            #[cfg(desktop)]
            PaneIo::LocalWriter(_) => Err("a pane is resized through its master".into()),
            PaneIo::Remote(remote) => remote.resize(size),
        }
    }
}

static TMUX: crate::shells::TmuxPanes = crate::shells::TmuxPanes;

/// The `terminal.backend` setting as the page last sent it; tmux until then.
static CONFIGURED: AtomicU8 = AtomicU8::new(0);

fn configured() -> BackendKind {
    match CONFIGURED.load(Ordering::Relaxed) {
        1 => BackendKind::Holder,
        _ => BackendKind::Tmux,
    }
}

/// The backend a setting gets, and the log line when that is not the one
/// it asked for.
pub(crate) fn resolve(kind: BackendKind) -> (&'static dyn PaneBackend, Option<String>) {
    match kind {
        BackendKind::Tmux => (&TMUX, None),
        // No holder backend yet (#42 local, #43 remote).
        BackendKind::Holder => (
            &TMUX,
            Some("terminal.backend = \"holder\" is not available in this build yet; panes use tmux".into()),
        ),
    }
}

/// The backend new and live panes use.
pub(crate) fn backend() -> &'static dyn PaneBackend {
    resolve(configured()).0
}

/// Record the setting. Returns the fallback line it logged, if any.
fn set_configured(kind: BackendKind) -> Option<String> {
    let before = CONFIGURED.swap(kind as u8, Ordering::Relaxed);
    let (_, fallback) = resolve(kind);
    if let Some(why) = &fallback {
        // Once per change, not per spawn.
        if before != kind as u8 {
            tracing::warn!(backend = kind.as_str(), "{why}");
        }
    }
    fallback
}

/// The page's copy of `terminal.backend`, at launch before the first spawn
/// and on every change. Panes already attached keep theirs.
#[tauri::command]
pub(crate) fn terminal_backend(backend: String) -> Result<(), String> {
    set_configured(BackendKind::parse(&backend)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_parses_and_rejects_anything_else() {
        assert_eq!(BackendKind::parse("tmux"), Ok(BackendKind::Tmux));
        assert_eq!(BackendKind::parse("holder"), Ok(BackendKind::Holder));
        assert!(BackendKind::parse("screen").is_err());
    }

    #[test]
    fn tmux_resolves_to_tmux_quietly() {
        let (b, why) = resolve(BackendKind::Tmux);
        assert_eq!(b.kind(), BackendKind::Tmux);
        assert_eq!(why, None);
    }

    #[test]
    fn holder_falls_back_to_tmux_with_a_log_line() {
        let (b, why) = resolve(BackendKind::Holder);
        assert_eq!(b.kind(), BackendKind::Tmux);
        assert!(why.as_deref().is_some_and(|w| w.contains("holder") && w.contains("tmux")), "{why:?}");
        // Through the command, as the page sets it: logged, and new panes
        // still get tmux.
        let logged = set_configured(BackendKind::Holder);
        assert!(logged.is_some());
        assert_eq!(backend().kind(), BackendKind::Tmux);
        assert_eq!(set_configured(BackendKind::Tmux), None);
        assert_eq!(backend().kind(), BackendKind::Tmux);
    }
}
