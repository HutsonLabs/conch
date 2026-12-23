// `conch-server attach <pane>`: bridge this process's stdio to a pane's holder
// (`hold`), the command at the end of a pane's own SSH channel
// (`Route::SshTerminal`) and what a human runs as
// `ssh -t host conch-server attach p1`. Also `conch-server holders`, the list
// of live holders, and `holders --screen <pane>`, one pane's screen as text.
//
// The bridge (`bridge`) is generic over its stdin and stdout and takes
// resizes from a channel, so it is tested without a TTY; `run` is the thin
// wrapper that puts a terminal stdin in raw mode, turns SIGWINCH into
// resizes, and maps how the bridge ended to an exit status
// (`hut_proto::attach::AttachExit`). Without a TTY (an exec channel with no
// PTY, a pipe) it works the same, minus raw mode, resizes and the detach key.
//
// What it says to the holder: `Hello`, then `Resize` to our terminal's size
// if there is one (the newest client sets the size), then
// - fresh: `Snapshot`, whose screen is painted, then `Attach` from the
//   snapshot's seq, so nothing is missed or doubled;
// - `--from-seq N` (a reconnect): `Attach{N}`, the bytes from N verbatim.
//   If they have fallen out (`Gap`), a `Snapshot` repaints the screen
//   (after `hut_proto::term::REPAINT`, the terminal showing what came
//   before) and output resumes from its seq; replayed bytes it already
//   covers are dropped.
// Then stdin becomes `Write`s and `Output` goes to stdout until the shell
// exits (`Exited`), stdin closes, or the human types the detach key.
//
// stdout carries the pane's bytes only (plus `seq_mark`s with
// `--seq-marks`); anything attach itself has to say is one
// `conch-server attach: …` line on stderr.
//
// The detach key is ssh's escape: `~.` right after a newline (or first
// thing) detaches, `~~` types one `~`. It reads stdin, so nothing a program
// prints can trigger it, and it is only armed when stdin is a terminal;
// `--escape none` disarms it for a client that passes every key through.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hut_proto::attach::{seq_mark, AttachExit};
use hut_proto::hold::{agree, read_frame, write_frame, HoldError, Reply, Request, HOLD_PROTO};

use crate::holders::{self, HoldersDir};

/// How long the holder may take to answer `Hello`.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

/// How a bridge is set up.
#[derive(Debug, Clone, Default)]
pub struct BridgeOpts {
    /// Reattach from this seq instead of painting a snapshot.
    pub from_seq: Option<u64>,
    /// The detach key's escape char; `None` passes every byte through.
    pub escape: Option<u8>,
    /// Put a `seq_mark` on stdout wherever the stream jumps.
    pub seq_marks: bool,
    /// Our terminal's size, sent before attaching.
    pub size: Option<(u16, u16)>,
}

/// How a bridge ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// The shell exited with this status.
    Exited(i32),
    /// The human typed the detach key.
    DetachKey,
    /// stdin closed.
    InputClosed,
    /// stdout could not be written.
    OutputClosed,
    /// No live holder for the pane.
    NotFound(String),
    /// The holder hung up or could not be reached.
    HolderGone(String),
    /// The holder speaks no version we do, or sent an unreadable frame.
    Mismatch(String),
}

impl Ended {
    /// The process exit for this ending.
    pub fn exit(&self) -> AttachExit {
        match self {
            Ended::Exited(_) => AttachExit::Exited,
            Ended::DetachKey | Ended::InputClosed | Ended::OutputClosed => AttachExit::Detached,
            Ended::NotFound(_) => AttachExit::NotFound,
            Ended::HolderGone(_) => AttachExit::HolderGone,
            Ended::Mismatch(_) => AttachExit::ProtocolMismatch,
        }
    }
}

/// The detach key's state machine over stdin.
#[derive(Debug, Clone)]
pub struct Escape {
    ch: u8,
    at_line_start: bool,
    pending: bool,
}

impl Escape {
    pub fn new(ch: u8) -> Self {
        Self { ch, at_line_start: true, pending: false }
    }

    /// The bytes to type for `input`, and whether it ended in a detach. An
    /// escape char at a line start is held until the next byte says what it
    /// is.
    pub fn feed(&mut self, input: &[u8]) -> (Vec<u8>, bool) {
        let mut out = Vec::with_capacity(input.len());
        for &b in input {
            if self.pending {
                self.pending = false;
                if b == b'.' {
                    return (out, true);
                }
                out.push(self.ch);
                if b == self.ch {
                    self.at_line_start = false;
                    continue;
                }
            } else if self.at_line_start && b == self.ch {
                self.pending = true;
                continue;
            }
            out.push(b);
            self.at_line_start = b == b'\r' || b == b'\n';
        }
        (out, false)
    }
}

enum Event {
    Reply(Reply),
    /// The holder's side closed, or sent something unreadable.
    HolderEnd(Ended),
    Input(Vec<u8>),
    InputEof,
    Resize(u16, u16),
}

/// Bridge `input` and `output` to the holder on `holder` until the shell
/// exits, input closes, or the detach key (see the module comment).
pub fn bridge(
    holder: UnixStream,
    input: impl Read + Send + 'static,
    output: &mut impl Write,
    resizes: Receiver<(u16, u16)>,
    opts: &BridgeOpts,
) -> Ended {
    let gone = |e: std::io::Error| Ended::HolderGone(format!("writing to the holder: {e}"));
    let mut sock = match holder.try_clone() {
        Ok(s) => s,
        Err(e) => return gone(e),
    };
    let (tx, rx) = mpsc::channel();
    spawn_holder_reader(holder, tx.clone());
    spawn_input_reader(input, tx.clone());
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for (c, r) in resizes {
                if tx.send(Event::Resize(c, r)).is_err() {
                    return;
                }
            }
        });
    }
    drop(tx);

    if let Err(e) = write_frame(&mut sock, &Request::Hello { proto: HOLD_PROTO }) {
        return gone(e);
    }
    let mut escape = opts.escape.map(Escape::new);
    let mut greeted = false;
    let mut attached = false;
    // Waiting for a Snapshot: output until it comes is covered by it.
    let mut awaiting_snapshot = false;
    // Output below this seq is already on the screen.
    let mut floor = 0u64;
    // The seq the next stdout byte is, as far as a byte counter knows.
    let mut written = opts.from_seq;

    loop {
        let ev = if greeted {
            rx.recv().ok()
        } else {
            match rx.recv_timeout(HELLO_TIMEOUT) {
                Ok(ev) => Some(ev),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Ended::HolderGone(format!("the holder did not answer within {HELLO_TIMEOUT:?}"))
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
            }
        };
        let Some(ev) = ev else {
            return Ended::HolderGone("the holder hung up".into());
        };
        let mut send = |req: Request| write_frame(&mut sock, &req).map_err(gone);
        let sent = match ev {
            Event::Reply(Reply::Hello { proto }) if !greeted => {
                if agree(HOLD_PROTO, proto) != Some(proto) {
                    return Ended::Mismatch(format!(
                        "the holder answered protocol {proto}; this attach speaks up to {HOLD_PROTO}"
                    ));
                }
                greeted = true;
                let mut first: Vec<Request> =
                    opts.size.map(|(cols, rows)| Request::Resize { cols, rows }).into_iter().collect();
                match opts.from_seq {
                    Some(from_seq) => {
                        first.push(Request::Attach { from_seq });
                        attached = true;
                    }
                    None => {
                        first.push(Request::Snapshot);
                        awaiting_snapshot = true;
                    }
                }
                first.into_iter().try_for_each(&mut send)
            }
            Event::Reply(_) if !greeted => {
                return Ended::Mismatch("the holder spoke before answering Hello".into());
            }
            Event::Reply(Reply::Snapshot { screen_vt, seq, .. }) if awaiting_snapshot => {
                awaiting_snapshot = false;
                floor = seq;
                // After a `Gap` the terminal shows the pane from before it.
                let mut bytes = if attached { hut_proto::term::REPAINT.to_vec() } else { Vec::new() };
                bytes.extend(screen_vt);
                if opts.seq_marks {
                    bytes.extend(seq_mark(seq));
                }
                written = Some(seq);
                if emit(output, &bytes).is_err() {
                    return Ended::OutputClosed;
                }
                if attached {
                    Ok(())
                } else {
                    attached = true;
                    send(Request::Attach { from_seq: seq })
                }
            }
            Event::Reply(Reply::Gap { .. }) if !awaiting_snapshot => {
                awaiting_snapshot = true;
                send(Request::Snapshot)
            }
            Event::Reply(Reply::Output { seq, bytes }) if !awaiting_snapshot => {
                let end = seq + bytes.len() as u64;
                if end <= floor {
                    continue;
                }
                let start = seq.max(floor);
                let mut out = Vec::new();
                if opts.seq_marks && written != Some(start) {
                    out.extend(seq_mark(start));
                }
                out.extend_from_slice(&bytes[(start - seq) as usize..]);
                written = Some(end);
                if emit(output, &out).is_err() {
                    return Ended::OutputClosed;
                }
                Ok(())
            }
            Event::Reply(Reply::Exited { status }) => {
                let _ = output.flush();
                return Ended::Exited(status);
            }
            // A second Hello, an Info we never asked for, output a pending
            // snapshot covers.
            Event::Reply(_) => Ok(()),
            Event::HolderEnd(ended) => return ended,
            Event::Input(bytes) => {
                let (bytes, detach) = match &mut escape {
                    Some(e) => e.feed(&bytes),
                    None => (bytes, false),
                };
                // Even before the holder answers Hello: it reads our
                // frames in order, so these follow the Hello.
                let r = if bytes.is_empty() { Ok(()) } else { send(Request::Write { bytes }) };
                if detach {
                    return Ended::DetachKey;
                }
                r
            }
            Event::InputEof => return Ended::InputClosed,
            Event::Resize(cols, rows) => send(Request::Resize { cols, rows }),
        };
        if let Err(e) = sent {
            return e;
        }
    }
}

fn emit(output: &mut impl Write, bytes: &[u8]) -> std::io::Result<()> {
    output.write_all(bytes)?;
    output.flush()
}

fn spawn_holder_reader(mut holder: UnixStream, tx: Sender<Event>) {
    std::thread::spawn(move || loop {
        let ev = match read_frame::<Reply>(&mut holder) {
            Ok(Some(r)) => Event::Reply(r),
            // A later version's frame kind: skip it and read on.
            Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                Event::HolderEnd(Ended::Mismatch(format!("unreadable frame from the holder: {e}")))
            }
            Ok(None) => Event::HolderEnd(Ended::HolderGone("the holder hung up".into())),
            Err(e) => Event::HolderEnd(Ended::HolderGone(format!("reading from the holder: {e}"))),
        };
        let last = matches!(ev, Event::HolderEnd(_));
        if tx.send(ev).is_err() || last {
            return;
        }
    });
}

fn spawn_input_reader(mut input: impl Read + Send + 'static, tx: Sender<Event>) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let ev = match input.read(&mut buf) {
                Ok(0) => Event::InputEof,
                Ok(n) => Event::Input(buf[..n].to_vec()),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => Event::InputEof,
            };
            let last = matches!(ev, Event::InputEof);
            if tx.send(ev).is_err() || last {
                return;
            }
        }
    });
}

/// Connect to `pane`'s live holder in `dir`.
pub fn connect(dir: &HoldersDir, pane: &str) -> Result<UnixStream, Ended> {
    let rec = match dir.lookup(pane) {
        Ok(Some(rec)) => rec,
        Ok(None) => return Err(Ended::NotFound(format!("no holder for pane {pane}"))),
        Err(e) => return Err(Ended::HolderGone(format!("pane {pane}'s holder: {e}"))),
    };
    UnixStream::connect(&rec.socket).map_err(|e| Ended::HolderGone(format!("connecting to pane {pane}'s holder: {e}")))
}

/// Pane `pane`'s screen as plain text (hut_core::screen), with up to
/// `history` lines above it: `Hello` and one `Snapshot`, nothing that
/// attaches, sizes, writes to or signals the pane.
pub fn screen(dir: &HoldersDir, pane: &str, history: u32) -> Result<String, Ended> {
    let mut s = connect(dir, pane)?;
    let gone = |e: std::io::Error| Ended::HolderGone(format!("reading pane {pane}'s screen: {e}"));
    s.set_read_timeout(Some(HELLO_TIMEOUT)).map_err(gone)?;
    write_frame(&mut s, &Request::Hello { proto: HOLD_PROTO }).map_err(gone)?;
    loop {
        match read_frame::<Reply>(&mut s) {
            Ok(Some(Reply::Hello { proto })) => {
                if agree(HOLD_PROTO, proto) != Some(proto) {
                    return Err(Ended::Mismatch(format!(
                        "the holder answered protocol {proto}; this read speaks up to {HOLD_PROTO}"
                    )));
                }
                write_frame(&mut s, &Request::Snapshot).map_err(gone)?;
            }
            Ok(Some(Reply::Snapshot { cols, rows, screen_vt, tail, .. })) => {
                return Ok(hut_core::screen::screen_text(cols, rows, &screen_vt, &tail, history));
            }
            Ok(Some(_)) => {}
            Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => {}
            Ok(None) => return Err(Ended::HolderGone("the holder hung up".into())),
            Err(e) => return Err(gone(e)),
        }
    }
}

/// `conch-server holders --screen <pane>`: [`screen`] on stdout. Exits as
/// attach does when the pane has no holder or it can't be read.
pub fn print_screen(dir: Option<PathBuf>, pane: &str, history: u32) -> ExitCode {
    let dir = dir.map(HoldersDir::at).unwrap_or_else(holders::holders_dir);
    match screen(&dir, pane, history) {
        Ok(text) => {
            println!("{text}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            let why = match &e {
                Ended::NotFound(m) | Ended::HolderGone(m) | Ended::Mismatch(m) => m.clone(),
                other => format!("{other:?}"),
            };
            eprintln!("conch-server holders: {why}");
            ExitCode::from(e.exit().code() as u8)
        }
    }
}

/// `conch-server attach`'s arguments.
#[derive(Debug, Clone)]
pub struct AttachArgs {
    pub pane: String,
    pub from_seq: Option<u64>,
    /// The detach key's escape char (`None`: off); armed only on a TTY.
    pub escape: Option<u8>,
    pub seq_marks: bool,
    /// The holders dir; `None` is `holders::holders_dir()`.
    pub dir: Option<PathBuf>,
}

/// Run `conch-server attach`; the exit status is the process's.
pub fn run(args: AttachArgs) -> ExitCode {
    let dir = args.dir.map(HoldersDir::at).unwrap_or_else(holders::holders_dir);
    let ended = match connect(&dir, &args.pane) {
        Err(e) => e,
        Ok(stream) => {
            let tty = unsafe { libc::isatty(0) == 1 };
            let raw = if tty { RawMode::enter() } else { None };
            let resizes = if tty { watch_resizes() } else { mpsc::channel().1 };
            let opts = BridgeOpts {
                from_seq: args.from_seq,
                escape: args.escape.filter(|_| tty),
                seq_marks: args.seq_marks,
                size: if tty { window_size() } else { None },
            };
            let mut stdout = std::io::stdout().lock();
            let ended = bridge(stream, std::io::stdin(), &mut stdout, resizes, &opts);
            if ended == Ended::DetachKey {
                // Leave the human's terminal as a shell expects it: main
                // screen, no mouse reporting, no bracketed paste, cursor on.
                let _ =
                    emit(&mut stdout, b"\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h");
            }
            drop(raw);
            ended
        }
    };
    let why = match &ended {
        Ended::Exited(_) | Ended::InputClosed | Ended::OutputClosed => None,
        Ended::DetachKey => Some(format!("detached from {}", args.pane)),
        Ended::NotFound(m) | Ended::HolderGone(m) | Ended::Mismatch(m) => Some(m.clone()),
    };
    if let Some(why) = why {
        // A raw terminal would not return the carriage itself.
        eprint!("\r\nconch-server attach: {why}\r\n");
    }
    ExitCode::from(ended.exit().code() as u8)
}

/// stdin's terminal in raw mode until dropped.
struct RawMode(libc::termios);

impl RawMode {
    fn enter() -> Option<RawMode> {
        let mut t: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(0, &mut t) } != 0 {
            return None;
        }
        let saved = t;
        unsafe { libc::cfmakeraw(&mut t) };
        (unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) } == 0).then_some(RawMode(saved))
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        unsafe { libc::tcsetattr(0, libc::TCSAFLUSH, &self.0) };
    }
}

/// stdin's terminal size as `(cols, rows)`.
fn window_size() -> Option<(u16, u16)> {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    (unsafe { libc::ioctl(0, libc::TIOCGWINSZ, &mut ws) } == 0 && ws.ws_col > 0 && ws.ws_row > 0)
        .then_some((ws.ws_col, ws.ws_row))
}

/// The write end of the SIGWINCH self-pipe.
static WINCH_PIPE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_winch(_: libc::c_int) {
    let fd = WINCH_PIPE.load(Ordering::Relaxed);
    if fd >= 0 {
        unsafe { libc::write(fd, [0u8].as_ptr().cast(), 1) };
    }
}

/// The terminal's new size after every SIGWINCH.
fn watch_resizes() -> Receiver<(u16, u16)> {
    let (tx, rx) = mpsc::channel();
    let mut fds = [-1; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return rx;
    }
    unsafe { libc::fcntl(fds[1], libc::F_SETFL, libc::O_NONBLOCK) };
    WINCH_PIPE.store(fds[1], Ordering::Relaxed);
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = on_winch as *const () as usize;
        sa.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut sa.sa_mask);
        libc::sigaction(libc::SIGWINCH, &sa, std::ptr::null_mut());
    }
    let read_fd = fds[0];
    std::thread::spawn(move || {
        let mut last = window_size();
        let mut b = [0u8; 64];
        loop {
            let n = unsafe { libc::read(read_fd, b.as_mut_ptr().cast(), b.len()) };
            if n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if n <= 0 {
                return;
            }
            let now = window_size();
            if let Some(size) = now.filter(|_| now != last) {
                last = now;
                if tx.send(size).is_err() {
                    return;
                }
            }
        }
    });
    rx
}

/// `conch-server holders`: the live holders in `dir`, as a table or (with
/// `json`) a JSON array of `HolderRecord`s.
pub fn list(dir: Option<PathBuf>, json: bool) -> ExitCode {
    let dir = dir.map(HoldersDir::at).unwrap_or_else(holders::holders_dir);
    let recs = match dir.list() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("conch-server holders: {}: {e}", dir.dir.display());
            return ExitCode::FAILURE;
        }
    };
    if json {
        match serde_json::to_string(&recs) {
            Ok(s) => println!("{s}"),
            Err(e) => {
                eprintln!("conch-server holders: {e}");
                return ExitCode::FAILURE;
            }
        }
        return ExitCode::SUCCESS;
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let rows: Vec<[String; 7]> = recs
        .iter()
        .map(|r| {
            [
                r.pane.clone(),
                r.pid.to_string(),
                r.version.clone(),
                r.attached.to_string(),
                age(now.saturating_sub(r.started)),
                r.cwd.clone(),
                r.cmd.join(" "),
            ]
        })
        .collect();
    let head = ["PANE", "PID", "VERSION", "ATTACHED", "AGE", "CWD", "CMD"].map(String::from);
    let mut widths = head.clone().map(|h| h.len());
    for row in &rows {
        for (w, cell) in widths.iter_mut().zip(row) {
            *w = (*w).max(cell.chars().count());
        }
    }
    for row in std::iter::once(&head).chain(&rows) {
        let cells: Vec<String> = row.iter().zip(widths).map(|(c, w)| format!("{c:<w$}")).collect();
        println!("{}", cells.join("  ").trim_end());
    }
    ExitCode::SUCCESS
}

/// An age in milliseconds as `45s`, `12m`, `3h05m` or `2d04h`.
fn age(ms: u64) -> String {
    let s = ms / 1000;
    match s {
        0..60 => format!("{s}s"),
        60..3600 => format!("{}m", s / 60),
        3600..86400 => format!("{}h{:02}m", s / 3600, s % 3600 / 60),
        _ => format!("{}d{:02}h", s / 86400, s % 86400 / 3600),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_escape_detaches_only_at_a_line_start() {
        let mut e = Escape::new(b'~');
        assert_eq!(e.feed(b"~."), (vec![], true));
        let mut e = Escape::new(b'~');
        assert_eq!(e.feed(b"ls~.\n"), (b"ls~.\n".to_vec(), false));
        assert_eq!(e.feed(b"~"), (vec![], false), "held until the next byte");
        assert_eq!(e.feed(b"~x"), (b"~x".to_vec(), false), "`~~` types one `~`");
        let mut e = Escape::new(b'~');
        assert_eq!(e.feed(b"~a\r~."), (b"~a\r".to_vec(), true));
    }

    #[test]
    fn attach_age_reads_at_a_glance() {
        assert_eq!(age(45_000), "45s");
        assert_eq!(age(12 * 60_000), "12m");
        assert_eq!(age((3 * 3600 + 5 * 60) * 1000), "3h05m");
        assert_eq!(age((2 * 86400 + 4 * 3600) * 1000), "2d04h");
    }
}
