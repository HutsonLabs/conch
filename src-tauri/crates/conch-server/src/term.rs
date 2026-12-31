// The `term` capability (docs/hut-server-next.html, phase 2 "term cap";
// the messages are `hut_proto::term`'s): the daemon reaches each pane's
// holder (`hold`) in the holders dir (`holders`) and multiplexes it over the
// one hut-proto session. The daemon never owns a PTY: every shell is a
// holder's, which outlives the daemon, so a daemon that dies or is replaced
// costs no shell and no byte.
//
// - `term.spawn` starts a holder as the SSH path does
//   (src-tauri/src/remote/holders.rs `spawn_script`): this very binary's
//   `hold`, the login shell (`$SHELL -l`, integrated when the client asks
//   with `shell_integration`) when no argv is given, the home
//   dir when the cwd is missing or gone, and a pane that already has a live
//   holder is as good as started.
// - `term.attach{pane, from_seq}` connects to the pane's holder and sends
//   it `Attach{from_seq}`; what the holder replays and then pushes goes to
//   the event sink as `term.output` under the holder's own seq (cut into
//   `OUTPUT_CHUNK`s), its `Gap` as `term.gap` and its `Exited` as
//   `term.exited`. From the sink it is an event like a watch's: buffered for
//   replay, and held to the event budget while no client is attached
//   (`ReplayBuffer::trim_events`). Trimming output is safe because the
//   holder still has the bytes: the client sees a jump in seq and asks
//   again (`hut_proto::term`'s gap rule).
// - There is one holder connection per pane, shared by whatever any client
//   sends for it (`term.write`, `term.resize` ride it, attached or not; the
//   last resize wins, as at the holder), and its one stream fans out to
//   every client with the daemon's other events (#53). An attach from a
//   seq at or past where the pane's stream has got to is already served by
//   it. One from an earlier seq (a client that missed output, or a second
//   client arriving) opens a fresh connection in the old one's place from
//   that seq, so one pane still has exactly one stream; a superseded
//   connection's reader stops without pushing anything more. Another client
//   is given output again that it already has, which it drops (output
//   below the seq it has shown is ignored, `hut_proto::term`), and never
//   loses its stream.
// - A holder hangs up a reader that falls behind (`hold`'s `SEND_QUEUE`)
//   rather than stall its shell, and expects it to catch up by attaching
//   again. So a pane's connection that ends with its shell still running
//   is reopened and attached from the seq after the last output it pushed,
//   and the stream goes on unbroken.
// - Every client is told the pane's size, `term.resized`: at once for a
//   `term.resize` it runs, and for one another client made straight at the
//   holder (the app's local attachment, `conch-server attach`) once the
//   holder's `Info`, asked on the pane's connection after output
//   (`hut_proto::term::SizeWatch`), shows a size it didn't know. A client
//   the size isn't its own stops sizing the pane until it is used again
//   (#55, the most recent client sets the size).
// - Every client is told the pane's program status (OSC 7501), `term.status`
//   with its records whole: the holder keeps them in its record, written
//   before the output that changed them, and the daemon reads that record
//   whenever the pane's `Info` comes back (asked after output, as above),
//   pushing it when it differs from what it last pushed; and on every
//   `term.attach`, so a client arriving late hears a `done` from before.
// - `term.snapshot` and `term.kill` use a short connection of their own, so
//   a reply never has to be picked out of the stream. A kill is the app's
//   (src-tauri/src/holders.rs `kill_in`, and the SSH `kill_script`):
//   SIGHUP to the shell's process group, then SIGKILL after `KILL_GRACE`
//   if the same holder is still there.
// - `term.list` answers the live holders of the app's panes, each with the
//   project it was spawned in. A pane's project is kept where the SSH path
//   keeps it (`~/.conch/panes/<id>.project`), so a listing over either sees
//   panes started over the other. The names become a file name, so only the
//   app's own (`hut_core::pty::check_session`) have one.
// - Nothing else is kept about a pane that a new daemon couldn't find again: a
//   daemon restarted under a client finds each holder in the holders dir by
//   pane id at the client's next `term.attach`, which resumes from the
//   client's last seq.
//
// A pane with no live holder is refused with a detail starting `gone:`,
// which the client reads as "this pane's shell has ended".

use std::collections::HashMap;
use std::io;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use hut_core::EventSink;
use hut_proto::hold::{agree, read_frame, write_frame, HoldError, Reply, Request, HOLD_PROTO};
use hut_proto::program_status::StatusRecord;
use hut_proto::term::{self, Attach, Exited, Gap, List, ListArgs, Listed, Output, Pane, Ask, Resize, Resized, SizeWatch, Snapshot, SnapshotArgs, Spawn, Status, Write};
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::holders::{self, HoldersDir, SpawnOpts};
use crate::log::{log, Level};

/// How long a holder may take to answer `Hello` or a `Snapshot`, or to take
/// a write.
const HOLDER_TIMEOUT: Duration = Duration::from_secs(5);

/// Between the SIGHUP that stops a pane and the SIGKILL for a shell that
/// ignored it (src-tauri/src/holders.rs KILL_GRACE).
const KILL_GRACE: Duration = Duration::from_secs(3);

/// The most output one `term.output` carries. A holder's replay comes in
/// pieces of up to 1 MiB; smaller events let the event budget drop the
/// oldest output finely rather than a megabyte at a time.
const OUTPUT_CHUNK: usize = 64 * 1024;

/// The panes' holder connections, all pushing to the daemon's sink.
pub struct Terms {
    dir: HoldersDir,
    sink: Arc<dyn EventSink>,
    links: Mutex<HashMap<String, Arc<Link>>>,
    /// What is known of each pane's size, across its connections.
    sizes: Mutex<HashMap<String, SizeWatch>>,
    /// The program status last pushed for each pane.
    statuses: Mutex<HashMap<String, Vec<StatusRecord>>>,
}

/// One pane's connection to its holder: the write half, shared by every
/// request for the pane; a reader thread holds the read half.
struct Link {
    stream: Mutex<UnixStream>,
    /// Once attached, the seq of the next output byte: where a reattach
    /// picks up. `None` for a connection that only writes.
    next: Mutex<Option<u64>>,
}

impl Link {
    fn send(&self, req: &Request) -> io::Result<()> {
        write_frame(&mut *lock(&self.stream), req)
    }

    /// End the connection; its reader sees EOF and stops.
    fn close(&self) {
        let _ = lock(&self.stream).shutdown(std::net::Shutdown::Both);
    }
}

impl Terms {
    /// No pane connected yet; holders are looked for in `dir`.
    pub fn new(dir: HoldersDir, sink: Arc<dyn EventSink>) -> Terms {
        Terms {
            dir,
            sink,
            links: Mutex::new(HashMap::new()),
            sizes: Mutex::new(HashMap::new()),
            statuses: Mutex::new(HashMap::new()),
        }
    }

    /// Run `term.*` request `cmd` with its args.
    pub fn run(self: &Arc<Self>, cmd: &str, args: &Value) -> Result<Value, RemoteError> {
        match cmd {
            term::SPAWN => self.spawn(parse(cmd, args)?),
            term::LIST => {
                let ListArgs {} = parse(cmd, args)?;
                self.list()
            }
            term::ATTACH => self.attach(parse(cmd, args)?),
            term::WRITE => {
                let Write { pane, bytes } = parse(cmd, args)?;
                self.send(&pane, &Request::Write { bytes })
            }
            term::RESIZE => {
                let Resize { pane, cols, rows } = parse(cmd, args)?;
                let done = self.send(&pane, &Request::Resize { cols, rows })?;
                lock(&self.sizes).entry(pane.clone()).or_default().resized(cols, rows);
                self.push(term::RESIZED, &Resized { pane, cols, rows });
                Ok(done)
            }
            term::SNAPSHOT => {
                let SnapshotArgs { pane, max_tail } = parse(cmd, args)?;
                self.snapshot(&pane, max_tail)
            }
            term::KILL => self.kill(&parse::<Pane>(cmd, args)?.pane),
            _ => Err(bug(format!("unknown command: {cmd}"))),
        }
    }

    fn spawn(&self, s: Spawn) -> Result<Value, RemoteError> {
        check_pane(&s.pane)?;
        // Before the holder: a pane is never listed without the project it
        // was started in.
        if let Some(project) = &s.project {
            record_project(&s.pane, project)?;
        }
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(|| "/".into());
        let cwd = Some(PathBuf::from(&s.cwd)).filter(|c| !s.cwd.is_empty() && c.is_dir()).unwrap_or(home);
        // Integration is for the login shell only: an argv the client
        // chose starts as it said.
        let shell_integration = s.shell_integration && s.argv.is_empty();
        let argv = if s.argv.is_empty() {
            let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into());
            vec![shell, "-l".into()]
        } else {
            s.argv
        };
        let opts = SpawnOpts {
            pane: s.pane,
            cwd,
            env: s.env.into_iter().collect(),
            argv,
            cols: s.cols.max(1),
            rows: s.rows.max(1),
            buffer: None,
            linger: None,
            shell_integration,
        };
        match holders::spawn(&self.dir, &opts, None) {
            Ok(_) => Ok(json!({})),
            // Another holder already has the pane: as good as started.
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(json!({})),
            Err(e) => Err(failed(format!("starting pane {}'s holder: {e}", opts.pane))),
        }
    }

    /// The app's live panes, each with its project.
    fn list(&self) -> Result<Value, RemoteError> {
        let holders = self.dir.list().map_err(|e| failed(format!("listing the holders: {e}")))?;
        let panes = holders
            .into_iter()
            .filter_map(|holder| {
                let project = std::fs::read_to_string(project_file(&holder.pane)?).ok();
                Some(Listed { project: project.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()), holder })
            })
            .collect();
        serde_json::to_value(List { panes }).map_err(|e| bug(format!("a listing doesn't serialize: {e}")))
    }

    /// Attach from `from_seq`: nothing to do if the pane's stream is
    /// already there, else connect afresh to the pane's holder, replacing
    /// any connection it had.
    fn attach(self: &Arc<Self>, a: Attach) -> Result<Value, RemoteError> {
        let streaming = lock(&self.links).get(&a.pane).and_then(|link| *lock(&link.next));
        if streaming.is_none_or(|next| a.from_seq < next) {
            self.attach_from(&a.pane, a.from_seq)?;
        }
        self.tell_status(&a.pane, true);
        Ok(json!({}))
    }

    /// Read the pane's program status off its holder's record and push it
    /// if it changed since the last push, or with `always`, if it has any.
    /// A record that can't be read now is left for the next look.
    fn tell_status(&self, pane: &str, always: bool) {
        let Ok(Some(rec)) = self.dir.lookup(pane) else { return };
        let mut statuses = lock(&self.statuses);
        let known = statuses.get(pane).map_or(&[][..], Vec::as_slice);
        if known == rec.status.as_slice() && !(always && !rec.status.is_empty()) {
            return;
        }
        statuses.insert(pane.to_string(), rec.status.clone());
        drop(statuses);
        self.push(term::STATUS, &Status { pane: pane.into(), records: rec.status });
    }

    fn attach_from(self: &Arc<Self>, pane: &str, from_seq: u64) -> Result<(), RemoteError> {
        let link = self.connect(pane)?;
        *lock(&link.next) = Some(from_seq);
        link.send(&Request::Attach { from_seq }).map_err(|e| failed(format!("attaching to pane {pane}: {e}")))
    }

    /// Send `req` on the pane's connection, opening one if it has none. A
    /// connection that fails is replaced once: its holder may have been
    /// restarted for the pane since.
    fn send(self: &Arc<Self>, pane: &str, req: &Request) -> Result<Value, RemoteError> {
        let existing = lock(&self.links).get(pane).cloned();
        if let Some(link) = existing {
            if link.send(req).is_ok() {
                return Ok(json!({}));
            }
            self.forget(pane, &link);
        }
        let link = self.connect(pane)?;
        link.send(req).map_err(|e| failed(format!("pane {pane}'s holder: {e}")))?;
        Ok(json!({}))
    }

    /// A new connection to the pane's holder, said hello to, with a reader
    /// pushing what it says; it replaces the pane's old one.
    fn connect(self: &Arc<Self>, pane: &str) -> Result<Arc<Link>, RemoteError> {
        // Retired before the new one opens, so the old one's reader, seeing
        // its end, knows it was replaced rather than hung up on.
        if let Some(old) = lock(&self.links).remove(pane) {
            old.close();
        }
        let stream = self.open(pane)?;
        let reader = stream.try_clone().map_err(|e| failed(format!("pane {pane}'s holder: {e}")))?;
        let link = Arc::new(Link { stream: Mutex::new(stream), next: Mutex::new(None) });
        if let Some(old) = lock(&self.links).insert(pane.to_string(), link.clone()) {
            old.close();
        }
        let (terms, pane, mine) = (self.clone(), pane.to_string(), link.clone());
        std::thread::spawn(move || terms.read(reader, &pane, &mine));
        Ok(link)
    }

    /// Connect to the pane's live holder and agree on a protocol.
    fn open(&self, pane: &str) -> Result<UnixStream, RemoteError> {
        check_pane(pane)?;
        let rec = match self.dir.lookup(pane) {
            Ok(Some(rec)) => rec,
            Ok(None) => return Err(gone(pane)),
            Err(e) => return Err(failed(format!("pane {pane}'s holder: {e}"))),
        };
        let mut s = UnixStream::connect(&rec.socket).map_err(|e| match e.kind() {
            // Gone between the lookup and the connect.
            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => gone(pane),
            _ => failed(format!("connecting to pane {pane}'s holder: {e}")),
        })?;
        hello(&mut s).map_err(|e| failed(format!("pane {pane}'s holder: {e}")))?;
        Ok(s)
    }

    /// Push what the holder says on `link` until it hangs up, or until the
    /// link is replaced or closed. An attached link the holder hung up on
    /// before its shell exited is reattached where it stopped.
    fn read(self: &Arc<Self>, mut reader: UnixStream, pane: &str, link: &Arc<Link>) {
        let mut exited = false;
        loop {
            let reply = match read_frame::<Reply>(&mut reader) {
                Ok(Some(r)) => r,
                // A later version's frame kind: skip it and read on.
                Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => continue,
                Ok(None) => break,
                Err(e) => {
                    if self.current(pane, link) {
                        log(Level::Warn, format_args!("pane {pane}'s holder: {e}"));
                    }
                    break;
                }
            };
            // A superseded connection's last frames are its successor's to
            // send, from the seq the client asked for.
            if !self.current(pane, link) {
                return;
            }
            match reply {
                Reply::Output { seq, bytes } => {
                    *lock(&link.next) = Some(seq + bytes.len() as u64);
                    // Output may follow another client's resize: ask.
                    let ask = lock(&self.sizes).entry(pane.into()).or_default().on_output(Instant::now());
                    self.ask_size(pane, link, ask);
                    for (i, piece) in bytes.chunks(OUTPUT_CHUNK).enumerate() {
                        let seq = seq + (i * OUTPUT_CHUNK) as u64;
                        self.push(term::OUTPUT, &Output { pane: pane.into(), seq, bytes: piece.to_vec() });
                    }
                }
                Reply::Gap { from, to } => {
                    *lock(&link.next) = Some(to);
                    self.push(term::GAP, &Gap { pane: pane.into(), from, to });
                }
                Reply::Exited { status } => {
                    exited = true;
                    lock(&self.sizes).remove(pane);
                    lock(&self.statuses).remove(pane);
                    self.push(term::EXITED, &Exited { pane: pane.into(), status });
                }
                Reply::Info(info) => {
                    let news = lock(&self.sizes).entry(pane.into()).or_default().on_info(info.cols, info.rows);
                    if let Some((cols, rows)) = news {
                        self.push(term::RESIZED, &Resized { pane: pane.into(), cols, rows });
                    }
                    // Asked after output: the record has what it changed.
                    self.tell_status(pane, false);
                }
                // Answers this connection never asks for.
                Reply::Hello { .. } | Reply::Snapshot { .. } => {}
            }
        }
        let next = *lock(&link.next);
        match next {
            Some(from_seq) if !exited && self.current(pane, link) => {
                if let Err(e) = self.attach_from(pane, from_seq) {
                    if !e.detail.starts_with("gone:") {
                        log(Level::Warn, format_args!("reattaching pane {pane}: {}", e.detail));
                    }
                    self.forget(pane, link);
                }
            }
            _ => self.forget(pane, link),
        }
    }

    /// Ask the pane's holder its `Info` on `link`, now or after the wait.
    fn ask_size(self: &Arc<Self>, pane: &str, link: &Arc<Link>, ask: Ask) {
        match ask {
            Ask::Now => {
                let _ = link.send(&Request::Info);
            }
            Ask::After(wait) => {
                let (terms, pane, link) = (self.clone(), pane.to_string(), link.clone());
                std::thread::spawn(move || {
                    std::thread::sleep(wait);
                    if let Some(w) = lock(&terms.sizes).get_mut(&pane) {
                        w.ask(Instant::now());
                    }
                    if terms.current(&pane, &link) {
                        let _ = link.send(&Request::Info);
                    }
                });
            }
            Ask::No => {}
        }
    }

    fn push(&self, name: &str, payload: &impl serde::Serialize) {
        match serde_json::to_value(payload) {
            Ok(v) => self.sink.emit(name, v),
            Err(e) => log(Level::Warn, format_args!("{name} doesn't serialize: {e}")),
        }
    }

    /// Whether `link` is still the pane's connection.
    fn current(&self, pane: &str, link: &Arc<Link>) -> bool {
        lock(&self.links).get(pane).is_some_and(|l| Arc::ptr_eq(l, link))
    }

    /// Drop `link` as the pane's connection, if it still is.
    fn forget(&self, pane: &str, link: &Arc<Link>) {
        let mut links = lock(&self.links);
        if links.get(pane).is_some_and(|l| Arc::ptr_eq(l, link)) {
            links.remove(pane);
        }
        link.close();
    }

    /// The holder's snapshot, its tail cut to the last `max_tail` bytes
    /// when asked (the holder sends its whole tail over the local socket;
    /// only the session's copy is cut).
    fn snapshot(&self, pane: &str, max_tail: Option<u64>) -> Result<Value, RemoteError> {
        let mut s = self.open(pane)?;
        let fail = |e: io::Error| failed(format!("pane {pane}'s snapshot: {e}"));
        write_frame(&mut s, &Request::Snapshot).map_err(fail)?;
        s.set_read_timeout(Some(HOLDER_TIMEOUT)).map_err(fail)?;
        loop {
            match read_frame::<Reply>(&mut s) {
                Ok(Some(Reply::Snapshot { cols, rows, screen_vt, tail, seq })) => {
                    let mut snap = Snapshot { cols, rows, screen_vt, tail, seq };
                    snap.cap_tail(max_tail);
                    return serde_json::to_value(snap).map_err(|e| bug(format!("a snapshot doesn't serialize: {e}")));
                }
                Ok(Some(_)) => {}
                Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => {}
                Ok(None) => return Err(gone(pane)),
                Err(e) => return Err(fail(e)),
            }
        }
    }

    /// SIGHUP the pane's shell now, and SIGKILL it after `KILL_GRACE` if
    /// the same holder is still there. A pane with no holder has nothing to
    /// stop.
    fn kill(&self, pane: &str) -> Result<Value, RemoteError> {
        check_pane(pane)?;
        if let Some(file) = project_file(pane) {
            let _ = std::fs::remove_file(file);
        }
        let Ok(Some(rec)) = self.dir.lookup(pane) else {
            return Ok(json!({}));
        };
        match self.signal(pane, libc::SIGHUP) {
            Ok(()) => {}
            Err(e) if e.detail.starts_with("gone:") => return Ok(json!({})),
            Err(e) => return Err(e),
        }
        let (dir, pane) = (self.dir.clone(), pane.to_string());
        std::thread::spawn(move || {
            let deadline = Instant::now() + KILL_GRACE;
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
                match dir.lookup(&pane) {
                    Ok(Some(r)) if r.pid == rec.pid => {}
                    _ => return,
                }
            }
            if let Ok(mut s) = UnixStream::connect(&rec.socket) {
                if hello(&mut s).is_ok() {
                    let _ = write_frame(&mut s, &Request::Signal { sig: libc::SIGKILL });
                }
            }
        });
        Ok(json!({}))
    }

    /// Send `sig` to the pane's shell's process group, over a connection of
    /// its own.
    fn signal(&self, pane: &str, sig: i32) -> Result<(), RemoteError> {
        let mut s = self.open(pane)?;
        write_frame(&mut s, &Request::Signal { sig }).map_err(|e| failed(format!("signalling pane {pane}: {e}")))
    }
}

/// Say `Hello` and wait for the holder's, then bound writes so a wedged
/// holder can't hold a request forever.
fn hello(s: &mut UnixStream) -> io::Result<()> {
    s.set_read_timeout(Some(HOLDER_TIMEOUT))?;
    s.set_write_timeout(Some(HOLDER_TIMEOUT))?;
    write_frame(s, &Request::Hello { proto: HOLD_PROTO })?;
    match read_frame::<Reply>(s)? {
        Some(Reply::Hello { proto }) if agree(HOLD_PROTO, proto) == Some(proto) => {}
        other => return Err(io::Error::other(format!("the holder did not say hello ({other:?})"))),
    }
    s.set_read_timeout(None)
}

fn parse<T: DeserializeOwned>(cmd: &str, args: &Value) -> Result<T, RemoteError> {
    serde_json::from_value(args.clone()).map_err(|e| bug(format!("{cmd}: bad args: {e}")))
}

fn check_pane(pane: &str) -> Result<(), RemoteError> {
    if pane.is_empty() {
        return Err(bug("a term request names no pane".into()));
    }
    Ok(())
}

/// Where `pane`'s project is kept (src-tauri/src/remote/holders.rs
/// `spawn_script`): `None` for a pane that isn't the app's.
fn project_file(pane: &str) -> Option<PathBuf> {
    hut_core::pty::check_session(pane).ok()?;
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
    Some(hut_core::app_dir::under(&PathBuf::from(home)).join("panes").join(format!("{pane}.project")))
}

fn record_project(pane: &str, project: &str) -> Result<(), RemoteError> {
    hut_core::pty::check_project(project).map_err(|e| bug(e.to_string()))?;
    let file = project_file(pane).ok_or_else(|| bug(format!("pane {pane:?} can't have a project")))?;
    let write = || {
        file.parent().map_or(Ok(()), std::fs::create_dir_all)?;
        std::fs::write(&file, project)
    };
    write().map_err(|e| failed(format!("recording pane {pane}'s project: {e}")))
}

fn bug(detail: String) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics).with_detail(detail)
}

fn failed(detail: String) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(detail)
}

/// The pane has no live holder: its shell has ended.
fn gone(pane: &str) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(format!("gone: pane {pane} has no holder"))
}

/// Lock, ignoring poisoning, as hut-core's locks do (#13).
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::holders::HolderRecord;
    use crate::pid_file::PidLock;
    use hut_proto::hold::fake::{serve, FakeHolder, Step};
    use hut_proto::hold::Info;

    type Pushed = Arc<Mutex<Vec<(String, Value)>>>;

    /// A holders dir with a fake holder for pane `p1` running `script`: its
    /// lock held (by this process) and its record written, as `hold` does.
    fn fake_pane(script: Vec<Step>) -> (tempfile::TempDir, HoldersDir, PidLock, hut_proto::hold::fake::Served) {
        let tmp = tempfile::Builder::new().prefix("ht").tempdir_in("/tmp").unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        dir.prepare().unwrap();
        let mut lock = PidLock::acquire(&dir.lock_file("p1")).unwrap().expect("the lock");
        let rec = HolderRecord {
            pane: "p1".into(),
            pid: std::process::id(),
            shell_pid: std::process::id(),
            version: "test".into(),
            cwd: "/".into(),
            cmd: vec!["sh".into()],
            started: 0,
            attached: 0,
            activity: 0,
            status: vec![],
            foreground: None,
            socket: PathBuf::new(),
        };
        lock.record(&serde_json::to_string(&rec).unwrap()).unwrap();
        let served = serve(dir.socket("p1"), FakeHolder::new(Info { cols: 80, rows: 24, ..Info::default() }), script).unwrap();
        (tmp, dir, lock, served)
    }

    fn outputs(pushed: &Pushed) -> Vec<Output> {
        lock(pushed).iter().filter(|(n, _)| n == term::OUTPUT).map(|(_, v)| serde_json::from_value(v.clone()).unwrap()).collect()
    }

    fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !f() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// A holder hangs up a reader that falls behind (here: another
    /// connection takes its place, which the fake hangs it up for); the
    /// daemon reattaches from the next byte, so the stream goes on with
    /// nothing lost or repeated.
    #[test]
    fn term_a_holder_that_hangs_up_is_reattached_where_it_stopped() {
        let script = vec![
            Step::await_request(|r| *r == Request::Attach { from_seq: 0 }),
            Step::Output(b"abc".to_vec()),
            Step::await_request(|r| *r == Request::Attach { from_seq: 3 }),
            Step::Output(b"def".to_vec()),
        ];
        let (_tmp, dir, _lock, served) = fake_pane(script);
        let pushed: Pushed = Arc::default();
        let sink = {
            let pushed = pushed.clone();
            move |name: &str, v: Value| lock(&pushed).push((name.to_string(), v))
        };
        let terms = Arc::new(Terms::new(dir.clone(), Arc::new(sink)));
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 0 })).unwrap();
        wait_for("abc", || outputs(&pushed).len() == 1);

        // The newest connection wins: the daemon's is hung up.
        let intruder = UnixStream::connect(dir.socket("p1")).unwrap();
        wait_for("def", || outputs(&pushed).len() == 2);
        drop(intruder);
        let got: Vec<(u64, Vec<u8>)> = outputs(&pushed).into_iter().map(|o| (o.seq, o.bytes)).collect();
        assert_eq!(got, [(0, b"abc".to_vec()), (3, b"def".to_vec())]);
        served.finish();
    }

    /// Another client attaching (#53) must not cost the first its stream:
    /// an attach at or past where the pane's stream has got to is already
    /// served by it, and one from an earlier seq replays from there on the
    /// one stream (clients drop output below what they have shown), so
    /// every client's `from_seq` is honoured without a second holder
    /// connection.
    #[test]
    fn term_a_second_clients_attach_never_takes_the_stream_away() {
        let script = vec![
            Step::Output(b"abcdef".to_vec()),
            Step::await_request(|r| *r == Request::Attach { from_seq: 0 }),
            Step::await_request(|r| *r == Request::Attach { from_seq: 2 }),
            Step::Output(b"g".to_vec()),
        ];
        let (_tmp, dir, _lock, served) = fake_pane(script);
        let pushed: Pushed = Arc::default();
        let sink = {
            let pushed = pushed.clone();
            move |name: &str, v: Value| lock(&pushed).push((name.to_string(), v))
        };
        let terms = Arc::new(Terms::new(dir, Arc::new(sink)));
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 0 })).unwrap();
        wait_for("abcdef", || outputs(&pushed).len() == 1);
        // Where the stream is now: nothing to replay, nothing to reopen.
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 6 })).unwrap();
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 2 })).unwrap();
        wait_for("cdef then g", || outputs(&pushed).len() == 3);
        std::thread::sleep(Duration::from_millis(100));
        let got: Vec<(u64, Vec<u8>)> = outputs(&pushed).into_iter().map(|o| (o.seq, o.bytes)).collect();
        assert_eq!(got, [(0, b"abcdef".to_vec()), (2, b"cdef".to_vec()), (6, b"g".to_vec())]);
        let attaches: Vec<Request> =
            served.received().into_iter().filter(|r| matches!(r, Request::Attach { .. })).collect();
        assert_eq!(attaches, [Request::Attach { from_seq: 0 }, Request::Attach { from_seq: 2 }]);
        served.finish();
    }

    /// A superseded connection pushes nothing more: a second attach is the
    /// pane's one stream, from where it asked.
    #[test]
    fn term_a_reattach_replaces_the_panes_stream() {
        let script = vec![
            Step::Output(b"abc".to_vec()),
            Step::await_request(|r| *r == Request::Attach { from_seq: 0 }),
            Step::await_request(|r| *r == Request::Attach { from_seq: 1 }),
            Step::Output(b"d".to_vec()),
        ];
        let (_tmp, dir, _lock, served) = fake_pane(script);
        let pushed: Pushed = Arc::default();
        let sink = {
            let pushed = pushed.clone();
            move |name: &str, v: Value| lock(&pushed).push((name.to_string(), v))
        };
        let terms = Arc::new(Terms::new(dir, Arc::new(sink)));
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 0 })).unwrap();
        wait_for("abc", || outputs(&pushed).len() == 1);
        terms.run(term::ATTACH, &json!({ "pane": "p1", "from_seq": 1 })).unwrap();
        wait_for("bc then d", || outputs(&pushed).len() == 3);
        std::thread::sleep(Duration::from_millis(100));
        let got: Vec<(u64, Vec<u8>)> = outputs(&pushed).into_iter().map(|o| (o.seq, o.bytes)).collect();
        assert_eq!(got, [(0, b"abc".to_vec()), (1, b"bc".to_vec()), (3, b"d".to_vec())]);
        served.finish();
    }
}
