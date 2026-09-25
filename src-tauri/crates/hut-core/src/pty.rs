// pty: shells on this machine, persistent through tmux (plan,
// "Capabilities": `pty`, used by peers; SSH terminals keep their
// tmux-over-SSH-channel path). Moved out of main.rs's pty_spawn local arm
// and shells.rs's local tier.
//
// The tmux layout is shells.rs's, unchanged:
//
// - one dedicated server (`tmux -L hut`, a different socket only in tests)
//   started with a generated config (`$HOME/.term-hut/tmux.conf`, `-f`), so
//   the user's own tmux and `~/.tmux.conf` are never involved;
// - one session per project; every pane a window in it, named after the
//   pane's `hut_…` session name, with remain-on-exit and a pane-died hook
//   that removes the window and its client session;
// - each pane attached through its own grouped client session (named like
//   its window, in the project's group) pinned to its window.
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

use std::path::Path;
use std::sync::Arc;

use crate::{CoreError, EventSink};

/// The socket every term.hut shell lives on: `tmux -L hut`.
pub const SOCKET: &str = "hut";

/// One tmux server: a socket name and the home whose `.term-hut/tmux.conf`
/// configures it (and which the shells inside get as `$HOME`).
pub struct Tmux {
    _private: (),
}

impl Tmux {
    /// tmux on `socket`, configured from `home`. Fails when no tmux binary
    /// is found on PATH or the usual install prefixes.
    pub fn new(socket: &str, home: &Path) -> Result<Tmux, CoreError> {
        let _ = (socket, home);
        todo!("pty: Tmux::new")
    }

    /// Every window on the server, one tab-separated line each:
    /// `window_id  window_name  project  pane_dead  cwd`. No server yet is
    /// an empty string.
    pub fn list(&self) -> Result<String, CoreError> {
        todo!("pty: Tmux::list")
    }

    /// Kill panes' windows and client sessions by name. Names outside the
    /// `hut_` namespace are skipped; names already gone are not an error.
    pub fn kill(&self, sessions: &[String]) -> Result<(), CoreError> {
        let _ = sessions;
        todo!("pty: Tmux::kill")
    }
}

/// Which tmux window a pane lives in.
#[derive(Debug, Clone)]
pub struct TmuxPane {
    /// The project session's name (a sanitized folder name, never `hut_…`).
    pub project: String,
    /// The pane's window and client-session name (`hut_…`).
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
}

/// The live terminals, keyed by term id.
pub struct Ptys {
    _sink: Arc<dyn EventSink>,
}

impl Ptys {
    /// No terminals yet. `tmux` is the server tmux panes live on (None when
    /// tmux isn't installed: then every spawn naming a pane fails).
    pub fn new(tmux: Option<Tmux>, sink: Arc<dyn EventSink>) -> Ptys {
        let _ = (tmux, sink);
        todo!("pty: Ptys::new")
    }

    /// Start `req`'s terminal, replacing and hanging up any live one under
    /// its id. Returns the spawn generation its events carry.
    pub fn spawn(&self, req: SpawnPty) -> Result<u64, CoreError> {
        let _ = req;
        todo!("pty: spawn")
    }

    /// Write keystrokes to a terminal. An unknown id is "no pty session".
    pub fn write(&self, term_id: &str, data: &[u8]) -> Result<(), CoreError> {
        let _ = (term_id, data);
        todo!("pty: write")
    }

    /// Resize a terminal. An unknown id is "no pty session".
    pub fn resize(&self, term_id: &str, cols: u16, rows: u16) -> Result<(), CoreError> {
        let _ = (term_id, cols, rows);
        todo!("pty: resize")
    }

    /// Hang up a terminal's pty. A tmux pane's shell lives on in its
    /// window. An unknown id is a no-op.
    pub fn kill(&self, term_id: &str) {
        let _ = term_id;
        todo!("pty: kill")
    }
}
