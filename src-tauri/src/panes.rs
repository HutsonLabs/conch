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
//! holder since #50), pushed by the page (terminalBackend.js) the way shell
//! integration is. "holder" holds local panes in holders
//! (holders::HolderPanes, #42) and a host's in holders there
//! (remote::holders, #43); a phone, whose setting panel does not offer it,
//! defaults to tmux (and, told "holder", falls back to it whole and says so
//! in the log). An explicit "tmux" is honored until the setting goes (#52).
//!
//! The setting decides what a NEW pane is created in. A pane that already
//! exists keeps the backend it was created in: under "holder", a pane with
//! no holder but a tmux window (made before the setting changed) is listed,
//! attached and stopped through tmux, here and on a host. And a live
//! terminal remembers the backend it was attached by (its PtyKind: a holder
//! attachment is `PtyKind::Holder`), so a setting changed under it never
//! sends its keystrokes to the other backend.

use std::sync::atomic::{AtomicU8, Ordering};

use crate::ssh::{SshConn, SshManager};
use crate::PtyGrid;

pub(crate) use hut_core::pty::TmuxSession;

/// The `terminal.backend` setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BackendKind {
    // The discriminants are CONFIGURED's values.
    Tmux = 0,
    Holder = 1,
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
    /// The tab's size, for a pane the backend has to create.
    pub size: PtyGrid,
}

/// What shows a local pane: a command on a PTY of ours (tmux's client), or
/// a holder's socket the app speaks to itself (holders::Attachment).
#[cfg(desktop)]
pub(crate) enum LocalAttach {
    Pty(portable_pty::CommandBuilder),
    Holder(std::sync::Arc<crate::holders::Attachment>),
}

/// A remote pane, attached over an SSH PTY channel (Route::SshTerminal).
pub(crate) struct RemotePane<'a> {
    pub session: &'a str,
    pub project: &'a str,
    pub cwd: Option<&'a str>,
    /// Another term.hut's pane, watched rather than owned (crate::Watch).
    pub watch: crate::Watch,
    /// The tab's size, for a pane the backend has to create.
    pub size: PtyGrid,
}

/// What an SSH PTY channel execs to show a remote pane.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RemoteAttach {
    /// The `sh` the channel execs.
    pub cmd: String,
    /// A pane in a shell holder: `cmd` is its `hut-server attach
    /// --seq-marks`, and the pane is shown by remote::term, over the
    /// workspace's session when it advertises `term` and over `cmd`'s
    /// channel when not (#48).
    #[cfg_attr(not(desktop), allow(dead_code))]
    pub holder: Option<HeldPane>,
}

/// A host's holder pane, as remote::term reaches it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(desktop), allow(dead_code))]
pub(crate) struct HeldPane {
    /// The host's installed hut-server.
    pub bin: String,
    /// The pane id, its holder's name.
    pub pane: String,
}

impl RemoteAttach {
    /// A command whose output is the pane's bytes as they are.
    pub fn plain(cmd: String) -> Self {
        RemoteAttach { cmd, holder: None }
    }
}

/// The attached PTY of a live terminal: what write and resize reach. A local
/// write goes through the writer (its own lock, taken with the sessions map
/// released), a local resize through the master (one ioctl, under it).
pub(crate) enum PaneIo<'a> {
    #[cfg(desktop)]
    LocalWriter(&'a std::sync::Mutex<Box<dyn std::io::Write + Send>>),
    #[cfg(desktop)]
    LocalMaster(&'a (dyn portable_pty::MasterPty + Send)),
    /// A local pane attached over its holder's socket.
    #[cfg(desktop)]
    Holder(&'a crate::holders::Attachment),
    Remote(&'a crate::ssh::RemotePty),
}

/// One way of holding persistent shells. Every method is the whole
/// operation, guards included: the names reaching here come from the page,
/// and this is the boundary where they become an argv or a script.
pub(crate) trait PaneBackend: Send + Sync {
    fn kind(&self) -> BackendKind;

    /// Make sure the pane exists (creating it in `cwd` with `shell`) and
    /// return what shows it: the command a PTY of ours runs, or an
    /// attachment to its holder.
    #[cfg(desktop)]
    fn local_attach(&self, pane: &LocalPane<'_>) -> Result<LocalAttach, String>;

    /// What an SSH PTY channel execs to create (if missing) and show a
    /// remote pane, or to watch someone else's. Called before the channel
    /// opens: a backend may run its own `ssh exec`s on `conn` first (the
    /// holders install hut-server and start the pane's holder).
    fn remote_attach(&self, ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String>;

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

    /// Keystrokes to an attached pane: the PTY's write, or a holder's
    /// `Write`.
    fn write(&self, io: PaneIo<'_>, data: &[u8]) -> Result<(), String> {
        match io {
            #[cfg(desktop)]
            PaneIo::LocalWriter(w) => {
                use std::io::Write;
                w.lock().unwrap().write_all(data).map_err(|e| e.to_string())
            }
            #[cfg(desktop)]
            PaneIo::LocalMaster(_) => Err("a pane is written through its writer".into()),
            #[cfg(desktop)]
            PaneIo::Holder(h) => h.write(data),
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
            #[cfg(desktop)]
            PaneIo::Holder(h) => h.resize(size),
            PaneIo::Remote(remote) => remote.resize(size),
        }
    }
}

static TMUX: crate::shells::TmuxPanes = crate::shells::TmuxPanes;
#[cfg(desktop)]
static HOLDER: crate::holders::HolderPanes = crate::holders::HolderPanes;

/// What a pane gets before the page has said (the first spawn of a page
/// that never pushes the setting, `th sessions`): holders, except on a
/// phone, which has none.
const DEFAULT: BackendKind = if cfg!(mobile) { BackendKind::Tmux } else { BackendKind::Holder };

/// The `terminal.backend` setting as the page last sent it; DEFAULT until
/// then.
static CONFIGURED: AtomicU8 = AtomicU8::new(DEFAULT as u8);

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
        // Local panes in holders, and a host's in holders there.
        #[cfg(desktop)]
        BackendKind::Holder => (&HOLDER, None),
        // A phone has only remote panes; its settings don't offer holders.
        #[cfg(mobile)]
        BackendKind::Holder => (
            &TMUX,
            Some("terminal.backend = \"holder\" is not available on this device yet; panes use tmux".into()),
        ),
    }
}

/// The backend new panes use.
pub(crate) fn backend() -> &'static dyn PaneBackend {
    resolve(configured()).0
}

/// The backend a live terminal was attached by, whatever the setting says
/// now.
pub(crate) fn of(kind: BackendKind) -> &'static dyn PaneBackend {
    resolve(kind).0
}

/// Every pane on this machine, in either backend, whatever the setting:
/// the Shell sessions panel, the Sessions view's idle count, the idle
/// auto-stop and `th sessions` (which runs in a process the page never sent
/// the setting to). The setting only decides where a new pane goes; a pane
/// made under the other one is still running and still needs listing and
/// stopping. The holders' backend lists both (its holders, then the tmux
/// windows); a phone has no local panes but tmux's.
pub(crate) fn list_every() -> Result<Vec<TmuxSession>, String> {
    #[cfg(desktop)]
    return HOLDER.list();
    #[cfg(mobile)]
    return TMUX.list();
}

/// Stop panes in whichever backend holds them, whatever the setting: under
/// "holder" the holders' backend already does both; under tmux, a pane
/// still in a holder from when the setting was "holder" is stopped there,
/// and the rest go to tmux as before (skipped when tmux isn't installed, as
/// when only holders ever ran).
pub(crate) fn kill_every(sessions: &[String]) -> Result<(), String> {
    #[cfg(desktop)]
    if configured() == BackendKind::Tmux {
        crate::holders::kill_held(sessions)?;
        if crate::shells::tmux_path().is_none() {
            return Ok(());
        }
    }
    backend().kill(sessions)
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

/// `hut-server attach --seq-marks`'s marks (hut_proto::attach::seq_mark,
/// `ESC ] 7707 ; seq=N BEL`) taken out of a channel's output, chunk by chunk:
/// a mark split across two reads is held until it is whole. What's left is
/// the pane's bytes. A mark says the next byte is holder output `N`, so
/// counting the bytes after it, `seq` is where this attach would reattach
/// from (`--from-seq`); None before the first mark (a snapshot's screen).
#[derive(Debug, Default)]
pub(crate) struct SeqMarks {
    held: Vec<u8>,
    seq: Option<u64>,
}

/// A seq mark up to its digits.
const SEQ_MARK_HEAD: &[u8] = b"\x1b]7707;seq=";

/// More digits than a u64 has: not a mark.
const SEQ_MARK_DIGITS: usize = 20;

impl SeqMarks {
    /// Marks for an attach that starts at `seq` (`--from-seq`, which marks
    /// only where the stream jumps), or unknown until the first mark.
    pub fn at(seq: Option<u64>) -> Self {
        SeqMarks { held: Vec::new(), seq }
    }

    /// `input` without its marks (and without the start of one it ends in).
    pub fn feed(&mut self, input: &[u8]) -> Vec<u8> {
        let data = if self.held.is_empty() {
            std::borrow::Cow::Borrowed(input)
        } else {
            let mut d = std::mem::take(&mut self.held);
            d.extend_from_slice(input);
            std::borrow::Cow::Owned(d)
        };
        let mut out = Vec::with_capacity(data.len());
        let mut i = 0;
        while i < data.len() {
            if data[i] == 0x1b {
                let rest = &data[i..];
                let n = rest.len().min(SEQ_MARK_HEAD.len());
                if rest[..n] == SEQ_MARK_HEAD[..n] {
                    if n < SEQ_MARK_HEAD.len() {
                        self.held = rest.to_vec();
                        break;
                    }
                    let digits = &rest[n..];
                    match digits.iter().position(|b| !b.is_ascii_digit()) {
                        None if digits.len() <= SEQ_MARK_DIGITS => {
                            self.held = rest.to_vec();
                            break;
                        }
                        Some(d) if d > 0 && d <= SEQ_MARK_DIGITS && digits[d] == 0x07 => {
                            self.seq = std::str::from_utf8(&digits[..d]).ok().and_then(|t| t.parse().ok());
                            i += n + d + 1;
                            continue;
                        }
                        // Not a mark after all: the bytes are the pane's.
                        _ => {}
                    }
                }
            }
            out.push(data[i]);
            if let Some(seq) = &mut self.seq {
                *seq += 1;
            }
            i += 1;
        }
        out
    }

    /// The holder seq of the next byte, once a mark has said.
    pub fn seq(&self) -> Option<u64> {
        self.seq
    }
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
    fn holders_are_the_default_and_an_explicit_tmux_is_honored() {
        // Nothing set yet (the page hasn't pushed it, or never will: `th
        // sessions`, a served page's first spawn): holders.
        assert_eq!(configured(), BackendKind::Holder);
        assert_eq!(backend().kind(), BackendKind::Holder);
        let (b, why) = resolve(BackendKind::Holder);
        assert_eq!(b.kind(), BackendKind::Holder);
        assert_eq!(why, None);
        // A config.toml that says tmux still gets tmux, and back.
        assert_eq!(set_configured(BackendKind::Tmux), None);
        assert_eq!(backend().kind(), BackendKind::Tmux);
        assert_eq!(set_configured(BackendKind::Holder), None);
        assert_eq!(backend().kind(), BackendKind::Holder);
    }

    #[test]
    fn seq_marks_come_out_of_the_stream_and_say_where_it_is() {
        let mark = |n: u64| hut_proto::attach::seq_mark(n);
        let mut m = SeqMarks::default();
        // A snapshot's screen, then the mark for its seq, then live output.
        let first = [b"SCREEN".as_slice(), &mark(100), b"abc"].concat();
        assert_eq!(m.feed(&first), b"SCREENabc");
        assert_eq!(m.seq(), Some(103));
        // A mark split across reads, anywhere in it, is held until whole.
        let jump = [b"de".as_slice(), &mark(200), b"xyz"].concat();
        for cut in 0..jump.len() {
            let mut m = SeqMarks { seq: Some(103), ..Default::default() };
            let mut out = m.feed(&jump[..cut]);
            out.extend(m.feed(&jump[cut..]));
            assert_eq!(out, b"dexyz", "cut at {cut}");
            assert_eq!(m.seq(), Some(203), "cut at {cut}");
        }
        // Other escapes, and OSCs that only look like the start of one, pass.
        let mut m = SeqMarks::default();
        assert_eq!(m.feed(b"\x1b[31mred\x1b]7707;title\x07\x1b]0;t\x07"), b"\x1b[31mred\x1b]7707;title\x07\x1b]0;t\x07");
        assert_eq!(m.seq(), None);
        assert_eq!(m.feed(b"\x1b]7707;seq=12x"), b"\x1b]7707;seq=12x");
    }
}
