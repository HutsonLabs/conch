// pty: shells on this machine (plan, "Capabilities": `pty`), and the names
// and rows every persistent shell shares.
//
// `Ptys` is a port of the app's pty_spawn local arm: a plain login shell on
// a pty. The app's own terminals do not run through it, since theirs also
// carry the Flatpak host-spawn and responsibility-disclaim wrapping this
// crate has no part in, but both share one supervisor (`supervise`, the
// hangup ladder), one reader (`pane_io::pump_output`) and one input writer
// (`local_input`), so a terminal reads, writes and ends the same way on
// either side.
//
// A persistent shell is a shell holder's (`conch-server hold`, conch_server::
// hold): this module only owns the names a pane goes by (`check_session`,
// `check_project`) and the row the Shell sessions panel and `th sessions`
// show for one ([`PaneSession`]).
//
// Output and exit are events per terminal, as in the app:
// `pty://output/<term_id>` { gen, b64 } (pane_io::output_payload) and `pty://exit/<term_id>` { gen },
// where `gen` is the spawn generation `spawn` returned, so a replaced
// shell's late bytes can be told from its replacement's.

use std::path::PathBuf;
use std::process::Command;

use crate::CoreError;

// Local shells on a pty (`Ptys`): everything below the "terminals" line.
// Off in the iOS/Android app, which has none (see Cargo.toml's `pty`).
#[cfg(feature = "pty")]
use std::collections::HashMap;
#[cfg(feature = "pty")]
use std::io::{Read, Write};
#[cfg(feature = "pty")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

#[cfg(feature = "pty")]
use crate::pane_io::{byte_items, output_payload, pump_output, OrderedWriter, INPUT_CHUNK, INPUT_LIMITS};

/// One persistent shell, as the Shell sessions panel (and `th sessions`)
/// shows it: a holder's (the app's holders.rs session_row) or, until none
/// remain, a pre-upgrade one's (the app's legacy module).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PaneSession {
    /// Stable for the shell's life: `@h<pid>` for a holder.
    pub window: String,
    /// The pane's identity (`hut_…`), which a stop takes.
    pub session: String,
    /// The project the pane belongs to.
    pub project: String,
    /// The shell has exited and its row is on its way out.
    pub dead: bool,
    /// The shell's pid.
    pub pid: Option<u32>,
    /// Last output, Unix seconds.
    pub activity: Option<u64>,
    /// Clients showing the shell right now: a term.hut tab, or another
    /// attach.
    pub clients: u32,
    /// The foreground program (`zsh` at a prompt, `vim`, `node`…).
    pub command: Option<String>,
    /// The pane's title, as its program set it (OSC 0/2): an agent titles
    /// its task, which the Shell sessions list (agentSessions.js) names a card by.
    pub title: Option<String>,
    pub cwd: Option<String>,
}

// --- names ------------------------------------------------------------------------

/// A pane's identity reaches an argv, a socket name (a holder's) and, on
/// the SSH path, a shell script. Keep it to a shape that cannot mean
/// anything but a name, in the `hut_` namespace.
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

/// Project names come from a folder's basename (shellKeys.js
/// projectSession sanitises it): no `.` or `:` (names a pre-upgrade server
/// kept, which still have to match), the `hut_` prefix reserved so a
/// project can never collide with a pane, and no leading `-`, which would
/// read as a flag.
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

/// Rewrites a fully-built command before it runs. The identity everywhere
/// but a Flatpak, where a host tool has to cross the sandbox (the app's
/// `hostspawn::wrap_command`).
pub type Wrap = fn(Command) -> Command;

/// The identity [`Wrap`].
pub fn direct(cmd: Command) -> Command {
    cmd
}
// --- terminals -------------------------------------------------------------------------

/// What `Ptys::spawn` starts.
#[derive(Debug, Clone)]
pub struct SpawnPty {
    /// The caller's id for the terminal; a live one is replaced.
    pub term_id: String,
    /// Working directory; `$HOME` when None or empty.
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// The login shell to run.
    pub shell: Option<String>,
    /// Variables the shell needs from us (the IDE port, a UTF-8 LANG).
    pub env: Vec<(String, String)>,
    /// The shell-integration scripts' directory (`shell_integration::dir`),
    /// or None for none.
    pub integration: Option<PathBuf>,
}

/// Grace the process groups get to honor SIGHUP before SIGTERM, and then
/// SIGTERM before SIGKILL: a shell (or a TUI in front of it) that ignores
/// HUP must not outlive its terminal forever.
#[cfg(feature = "pty")]
pub const HUP_GRACE: Duration = Duration::from_secs(3);
#[cfg(feature = "pty")]
pub const TERM_GRACE: Duration = Duration::from_secs(2);

/// The seam between a terminal and its child's supervisor thread
/// ([`supervise`]). [`Supervision::hangup`] records the request (with the
/// foreground group captured while the master was still live) and returns
/// at once; the supervisor, the sole owner of the child, sees the
/// escalation through off the caller's thread. The one implementation for
/// both this crate's [`Ptys`] and the app's local terminals.
#[cfg(feature = "pty")]
#[derive(Default)]
pub struct Supervision {
    state: Mutex<SupervisionState>,
    cv: Condvar,
    /// Which rungs of the ladder were actually sent (for tests).
    sent_term: AtomicBool,
    sent_kill: AtomicBool,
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

#[cfg(feature = "pty")]
impl Supervision {
    /// Hang up: SIGHUP the foreground group `fg` (a TUI, if one is running;
    /// None when it can't be signalled honestly, as under Flatpak) and the
    /// shell's own group, unless the shell is already reaped, and hand the
    /// rest of the ladder to the supervisor. Never waits.
    pub fn hangup(&self, fg: Option<libc::pid_t>, shell_pid: Option<u32>) {
        if let Some(pg) = fg {
            unsafe { libc::killpg(pg, libc::SIGHUP) };
        }
        let mut st = self.state.lock_unpoisoned();
        if let Some(pid) = shell_pid.map(|p| p as libc::pid_t) {
            // Never the group of a reaped child: its pid may be someone
            // else's by now.
            if !st.reaped && fg != Some(pid) {
                unsafe { libc::killpg(pid, libc::SIGHUP) };
            }
        }
        if st.hangup.is_none() {
            st.hangup = Some(fg);
            self.cv.notify_all();
        }
    }

    /// Whether the ladder reached SIGTERM.
    pub fn sent_term(&self) -> bool {
        self.sent_term.load(Ordering::SeqCst)
    }

    /// Whether the ladder reached SIGKILL.
    pub fn sent_kill(&self) -> bool {
        self.sent_kill.load(Ordering::SeqCst)
    }
}

/// Own `child` for its whole life: reap it (no zombies), and once a hangup
/// is requested, see that the shell's group AND the foreground group both
/// die, escalating SIGTERM after `hup_grace` then SIGKILL after
/// `term_grace` more for whatever ignores HUP ([`HUP_GRACE`],
/// [`TERM_GRACE`] in production; tests run a short ladder). The foreground
/// group matters on its own: a TUI in its own group that ignores HUP keeps
/// the slave open after its shell has gone, and with it the reader thread
/// and the master forever. The thread is bound to THIS child only: a
/// respawn on the same terminal gets its own, so an escalation can never
/// outlive its child and signal a slot's replacement.
///
/// Signal safety: the shell's group is only signalled while the child is
/// unreaped (`try_wait` said so), so its pid can't have been reused. A
/// foreground group of its own is signalled only while `killpg(pg, 0)` says
/// it still has members, within the few seconds the ladder lasts.
#[cfg(feature = "pty")]
pub fn supervise(
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    shell_pid: Option<u32>,
    sup: Arc<Supervision>,
    hup_grace: Duration,
    term_grace: Duration,
) {
    std::thread::spawn(move || {
        let shell_pg = shell_pid.map(|p| p as libc::pid_t);
        let mut hangup_at: Option<(Instant, Option<libc::pid_t>)> = None;
        loop {
            // try_wait is the identity-safe liveness check: it can only
            // answer for OUR child (std caches the status after the reap).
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
            if elapsed >= hup_grace && !sup.sent_term.swap(true, Ordering::SeqCst) {
                signal(libc::SIGTERM);
            }
            // Not ChildKiller::kill(): portable-pty's unix impl sends
            // SIGHUP, the very signal being ignored.
            if elapsed >= hup_grace + term_grace && !sup.sent_kill.swap(true, Ordering::SeqCst) {
                signal(libc::SIGKILL);
            }
            // SIGKILL can't be refused; a group that still reads alive well
            // past it (an unkillable D-state process) is left, not spun on.
            if sup.sent_kill() && elapsed >= hup_grace + term_grace + Duration::from_secs(2) {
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
    /// The terminal's input, written in order off the caller's thread.
    input: OrderedWriter<Vec<u8>>,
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
        self.sup.hangup(self.master.process_group_leader(), self.shell_pid);
    }
}

/// The live terminals, keyed by term id.
#[cfg(feature = "pty")]
pub struct Ptys {
    sink: Arc<dyn EventSink>,
    terms: Arc<Mutex<HashMap<String, Term>>>,
    gen: AtomicU64,
}

#[cfg(feature = "pty")]
impl Ptys {
    /// No terminals yet.
    pub fn new(sink: Arc<dyn EventSink>) -> Ptys {
        Ptys { sink, terms: Arc::new(Mutex::new(HashMap::new())), gen: AtomicU64::new(0) }
    }

    /// Start `req`'s terminal, replacing and hanging up any live one under
    /// its id. Returns the spawn generation its events carry.
    pub fn spawn(&self, req: SpawnPty) -> Result<u64, CoreError> {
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
        let mut cmd = CommandBuilder::new(&shell);
        cmd.args(&launch.args);
        cmd.env("TERM", "xterm-256color");
        cmd.env("TERM_PROGRAM", "Conch");
        for (k, v) in req.env.iter().chain(&launch.env) {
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
        supervise(child, shell_pid, sup.clone(), HUP_GRACE, TERM_GRACE);

        let input = local_input(writer.clone());
        self.terms.lock_unpoisoned().insert(req.term_id.clone(), Term { gen, master: pair.master, input, shell_pid, sup });
        self.pump(&req.term_id, gen, reader, writer);
        Ok(gen)
    }

    /// Forward the pty's raw bytes (never a lossy string: a UTF-8 sequence
    /// split across reads must arrive whole once joined), batched, then the
    /// exit (`pane_io::pump_output`).
    ///
    /// The pump also keeps the terminal's writer alive until the read side
    /// ends, which is when no process has the slave open any more. The
    /// writer's last drop types `\n` and VEOF into the pty (portable-pty's
    /// Drop, to hang up a canonical-mode shell), and a client that has not
    /// yet acted on its SIGHUP would read those as C-j C-d and hand them to
    /// whatever it shows. Held here, the last drop comes after the client
    /// has gone.
    fn pump(&self, term_id: &str, gen: u64, reader: Box<dyn Read + Send>, writer: Arc<Mutex<Box<dyn Write + Send>>>) {
        let (sink, exit_sink) = (self.sink.clone(), self.sink.clone());
        let terms = self.terms.clone();
        let term_id = term_id.to_string();
        let out_event = format!("pty://output/{term_id}");
        pump_output(
            reader,
            writer,
            move |bytes| sink.emit(&out_event, output_payload(gen, bytes)),
            move || {
                // The terminal is over: forget it, unless a respawn already
                // took its id.
                {
                    let mut g = terms.lock_unpoisoned();
                    if g.get(&term_id).is_some_and(|t| t.gen == gen) {
                        g.remove(&term_id);
                    }
                }
                exit_sink.emit(&format!("pty://exit/{term_id}"), json!({ "gen": gen }));
            },
        );
    }

    /// Queue keystrokes for a terminal, in order; a write the shell isn't
    /// reading never blocks the caller (`pane_io::OrderedWriter`). An
    /// unknown id is "no pty session".
    pub fn write(&self, term_id: &str, data: &[u8]) -> Result<(), CoreError> {
        let g = self.terms.lock_unpoisoned();
        let t = g.get(term_id).ok_or(CoreError::NoSession)?;
        t.input.try_push(byte_items(data, INPUT_CHUNK)).map_err(|e| CoreError::Io(e.to_string()))
    }

    /// Resize a terminal. An unknown id is "no pty session".
    pub fn resize(&self, term_id: &str, cols: u16, rows: u16) -> Result<(), CoreError> {
        let g = self.terms.lock_unpoisoned();
        let t = g.get(term_id).ok_or(CoreError::NoSession)?;
        t.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(pty_err)
    }

    /// Hang up a terminal's pty. An unknown id is a no-op.
    pub fn kill(&self, term_id: &str) {
        let t = self.terms.lock_unpoisoned().remove(term_id);
        if let Some(t) = t {
            t.hangup();
        }
    }
}

#[cfg(feature = "pty")]
impl Drop for Ptys {
    /// Every terminal is hung up.
    fn drop(&mut self) {
        let all: Vec<Term> = self.terms.lock_unpoisoned().drain().map(|(_, t)| t).collect();
        for t in all {
            t.hangup();
        }
    }
}

/// A local pty's input: `writer` written in order, chunk by chunk, on a
/// thread of its own (`pane_io::OrderedWriter`). The app's local terminals
/// use the same.
#[cfg(feature = "pty")]
pub fn local_input(writer: Arc<Mutex<Box<dyn Write + Send>>>) -> OrderedWriter<Vec<u8>> {
    OrderedWriter::spawn(INPUT_LIMITS, move |chunk: Vec<u8>| {
        let mut w = writer.lock_unpoisoned();
        w.write_all(&chunk)?;
        w.flush()
    })
}

#[cfg(feature = "pty")]
fn pty_err(e: impl std::fmt::Display) -> CoreError {
    CoreError::Io(e.to_string())
}

