//! The pane transport seam: every place the app spawns, attaches, writes to,
//! resizes, lists or kills a persistent shell goes through a [`PaneBackend`].
//!
//! A pane is a shell that outlives the app, held by a shell holder
//! (`conch-server hold`, docs/hut-server-next.html): this machine's by
//! holders::HolderPanes (#42), an SSH host's by remote::holders (#43), whose
//! channel runs `conch-server attach` (Route::SshTerminal) or which
//! remote::term shows over the workspace's session (#48). Holders are the
//! only backend for new panes (#52); a phone, which has no local shell,
//! holds its hosts' panes the same way ([`RemoteOnly`]). Callers name the
//! operation, never the backend:
//!
//! * spawn + attach: `local_attach` hands back what shows a local pane
//!   (creating it first), `remote_attach` the `sh` an SSH PTY channel execs.
//!   Either way the result is one stream of the pane's bytes we forward, so
//!   the generations, gates and replay downstream don't know which it is.
//! * write / resize: bytes and winsize to that attached pane ([`PaneIo`]).
//! * list / kill: the Shell sessions list, the orphan sweep, closing a pane and
//!   `th sessions`, locally and over `ssh exec`.
//!
//! A pane made before the upgrade, still in term.hut's old tmux server, is
//! listed, attached (as plain PTY output) and stopped through
//! legacy_tmux.rs until it ends; nothing makes a new one there.

use crate::ssh::{SshConn, SshManager};
use crate::PtyGrid;

pub(crate) use hut_core::pty::PaneSession;
use hut_proto::holders::HolderRecord;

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

/// What shows a local pane: a holder's socket the app speaks to itself
/// (holders::Attachment), or, for a legacy pane, a command on a PTY of ours
/// (legacy_tmux.rs).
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
    /// A pane in a shell holder: `cmd` is its `conch-server attach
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
    /// The host's installed conch-server.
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
/// write is queued to the pane's writer thread (it never waits), a local
/// resize goes through the master (one ioctl, which never waits either).
pub(crate) enum PaneIo<'a> {
    #[cfg(desktop)]
    LocalInput(&'a hut_core::pane_io::OrderedWriter<Vec<u8>>),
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
    /// Make sure the pane exists (creating it in `cwd` with `shell`) and
    /// return what shows it: an attachment to its holder, or the command a
    /// PTY of ours runs.
    #[cfg(desktop)]
    fn local_attach(&self, pane: &LocalPane<'_>) -> Result<LocalAttach, String>;

    /// What an SSH PTY channel execs to create (if missing) and show a
    /// remote pane, or to watch someone else's. Called before the channel
    /// opens: a backend may run its own `ssh exec`s on `conn` first (the
    /// holders install conch-server and start the pane's holder).
    fn remote_attach(&self, ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String>;

    /// This machine's panes, raw, for the page's parser (shellReconcile.js).
    fn list_raw(&self) -> Result<String, String>;
    /// This machine's panes, parsed (the Shell sessions list, `th sessions`).
    fn list(&self) -> Result<Vec<PaneSession>, String>;
    /// Stop these panes. Names outside our namespace are skipped.
    fn kill(&self, sessions: &[String]) -> Result<(), String>;

    /// A host's panes, raw, as list_raw.
    fn list_remote(&self, ssh: &SshManager, conn: &SshConn) -> Result<String, String>;
    /// Stop these panes on a host.
    fn kill_remote(&self, ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String>;

    /// Keystrokes to an attached pane: queued for the PTY's writer thread,
    /// or a holder's `Write` frames queued for its connection's (neither
    /// waits; both refuse input once the pane stops taking it), or a
    /// remote's channel send.
    fn write(&self, io: PaneIo<'_>, data: &[u8]) -> Result<(), String> {
        match io {
            #[cfg(desktop)]
            PaneIo::LocalInput(w) => {
                use hut_core::pane_io::{byte_items, INPUT_CHUNK};
                w.try_push(byte_items(data, INPUT_CHUNK)).map_err(|e| e.to_string())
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
            PaneIo::LocalInput(_) => Err("a pane is resized through its master".into()),
            #[cfg(desktop)]
            PaneIo::Holder(h) => h.resize(size),
            PaneIo::Remote(remote) => remote.resize(size),
        }
    }
}

#[cfg(desktop)]
static HOLDERS: crate::holders::HolderPanes = crate::holders::HolderPanes;
#[cfg(mobile)]
static HOLDERS: RemoteOnly = RemoteOnly;

/// The backend: holders, for every pane.
pub(crate) fn backend() -> &'static dyn PaneBackend {
    &HOLDERS
}

/// Every pane on this machine: the Shell sessions panel, the Sessions
/// view's idle count, the idle auto-stop and `th sessions`.
pub(crate) fn list_every() -> Result<Vec<PaneSession>, String> {
    backend().list()
}

/// Stop panes, wherever on this machine they are held.
pub(crate) fn kill_every(sessions: &[String]) -> Result<(), String> {
    backend().kill(sessions)
}

/// A phone's backend: no local shells, a host's panes in holders there
/// (remote::holders), as on the desktop.
#[cfg(mobile)]
pub(crate) struct RemoteOnly;

#[cfg(mobile)]
impl PaneBackend for RemoteOnly {
    fn remote_attach(&self, ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String> {
        crate::remote::holders::remote_attach(ssh, conn, pane)
    }

    fn list_raw(&self) -> Result<String, String> {
        Ok(String::new())
    }

    fn list(&self) -> Result<Vec<PaneSession>, String> {
        Ok(Vec::new())
    }

    fn kill(&self, _sessions: &[String]) -> Result<(), String> {
        Ok(())
    }

    fn list_remote(&self, ssh: &SshManager, conn: &SshConn) -> Result<String, String> {
        crate::remote::holders::list_remote(ssh, conn)
    }

    fn kill_remote(&self, ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String> {
        crate::remote::holders::kill_remote(ssh, conn, sessions)
    }
}

/// One holder as a listing line, the shape the page's parser
/// (shellReconcile.js parseWindows) reads: an id (`@h<pid>`, unique while
/// the holder lives), the pane, its project, never dead (a holder whose
/// shell is gone leaves the listing), the foreground program when the
/// listing could say it (empty otherwise), and the directory the shell
/// started in.
pub(crate) fn list_line(rec: &HolderRecord, project: Option<&str>) -> String {
    let clean = |s: &str| s.replace(['\t', '\n'], " ");
    format!(
        "@h{}\t{}\t{}\t0\t{}\t{}",
        rec.pid,
        rec.pane,
        clean(project.unwrap_or("")),
        clean(rec.foreground.as_deref().unwrap_or("")),
        clean(&rec.cwd)
    )
}

/// One holder as the Shell sessions panel's and `th sessions`' row. A
/// holder at its prompt is idle by the same rules as any row
/// (shellSessions.js); a record that keeps no last output (an older
/// holder's) has none.
pub(crate) fn session_row(rec: &HolderRecord, project: Option<String>, on_host: bool) -> PaneSession {
    PaneSession {
        window: format!("@h{}", rec.pid),
        session: rec.pane.clone(),
        project: project.unwrap_or_default(),
        dead: false,
        // A host pid under Flatpak, which nothing here may signal.
        pid: (!on_host).then_some(rec.shell_pid),
        activity: (rec.activity > 0).then_some(rec.activity / 1000),
        clients: rec.attached,
        command: rec.foreground.clone(),
        title: None,
        cwd: Some(rec.cwd.clone()),
    }
}

/// `conch-server attach --seq-marks`'s marks (hut_proto::attach::seq_mark,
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
