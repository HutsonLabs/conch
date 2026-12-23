// `conch-server hold`: one shell's holder (docs/hut-server-next.html, "Inside
// a holder"). Small, dumb and slow to change: it makes its own session,
// opens a PTY, runs the shell as its child with `HUT_PANE` set, and serves
// holder protocol v1 (`hut_proto::hold`) on `holders/<pane>.sock` to any
// number of connections, outliving all of them. `holders` says where its
// files are and how others find it.
//
// Every byte the shell prints is numbered (`seq`, a byte offset since the
// holder started) and kept in a bounded buffer, oldest dropped first, so a
// client reattaches with `Attach{from_seq}` and gets exactly what it missed,
// or a `Gap` and then the rest. The same bytes feed a VT parser so
// `Snapshot` can repaint the current screen for a client that can't live
// with a gap.
//
// The VT parser is `vt100`, not `alacritty_terminal`: the holder only needs
// to keep a screen and hand it back as VT bytes, and vt100's
// `state_formatted` does exactly that (contents, attributes, cursor, input
// modes) while alacritty_terminal has no serializer and brings an event loop,
// config and selection machinery a holder never uses. vt100 is one small
// pure crate over `vte`, which keeps the binary that every live shell runs
// from small and its behaviour easy to pin. It doesn't report the alt
// screen in that output, so `Snapshot` adds `?1049h` in front itself.
//
// The same bytes are looked through for program status (OSC 7501,
// `hut_proto::program_status`, #61): the holder keeps the pane's records,
// dropping `working`/`blocked` at each new prompt (OSC 133 `A`), and writes
// them into its record whenever they change, before the output that changed
// them goes to any client, so whoever reads the record after that output
// sees them. Holder v1 itself never carries them. A `?` query is answered on
// the shell's input, queued behind what was typed and never written from
// the reader (see `read_pty`). Nothing is taken out of the output: clients get every
// byte as printed.
//
// Threads: one reads the PTY (buffer, screen, pushes to attached clients),
// one accepts, and each connection has a reader and a writer; a client that
// falls `SEND_QUEUE` frames behind is hung up rather than stalling the shell,
// and catches up by reattaching. The main thread waits for the shell; when
// it exits every attached client gets one `Exited`, the holder lingers a
// moment for a reader still on its way, then removes its socket and lock
// and exits.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hut_proto::hold::{agree, read_frame, write_frame, HoldError, Info, Reply, Request, HOLD_PROTO};
use hut_proto::program_status::{self, Records, Scan, Seen};

use hut_core::pane_io::{Limits, OrderedWriter};

use crate::holders::{self, HolderRecord, HoldersDir, EXIT_PANE_HELD};
use crate::pid_file::PidLock;

/// Default output buffer: enough scrollback to repaint a busy pane.
pub const DEFAULT_BUFFER: usize = 4 * 1024 * 1024;

/// Default time the holder stays after its shell exits, for a reader on
/// its way to collect the last output and `Exited`.
pub const DEFAULT_LINGER: Duration = Duration::from_secs(5);

/// Largest `Output` frame a replay is cut into, far below
/// `MAX_HOLD_FRAME_LEN`.
const REPLAY_CHUNK: usize = 1024 * 1024;

// Most raw output a `Snapshot`'s `tail` carries (and a `term.snapshot` with
// no `max_tail` sends).
use hut_proto::term::MAX_TAIL;

/// The shell's input the holder queues before a connection's `Write`
/// waits (backpressure to that client); the stall time is unused, since
/// nothing here refuses input.
const INPUT_LIMITS: Limits = Limits { cap: 4 * 1024 * 1024, stall: Duration::from_secs(3600) };

/// Frames a connection may have queued before it is hung up.
const SEND_QUEUE: usize = 256;

/// How long, after the shell exits, the holder keeps reading output the
/// shell left in the PTY.
const DRAIN_WAIT: Duration = Duration::from_millis(500);

/// How long the holder gives its writers to flush the last frames.
const FLUSH_WAIT: Duration = Duration::from_millis(500);

/// `conch-server hold`'s arguments.
#[derive(Debug, Clone)]
pub struct HoldArgs {
    pub pane: String,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
    pub argv: Vec<OsString>,
    pub cols: u16,
    pub rows: u16,
    pub buffer: usize,
    pub linger: Duration,
    /// The holders dir; `None` is `holders::holders_dir()`.
    pub dir: Option<PathBuf>,
    /// Start a login shell `argv` with shell integration ([`integrate`]).
    pub shell_integration: bool,
}

/// The numbered output buffer: the newest `cap` bytes, `buf[0]` at `start`.
#[derive(Debug)]
pub struct OutputBuffer {
    cap: usize,
    buf: VecDeque<u8>,
    start: u64,
}

impl OutputBuffer {
    pub fn new(cap: usize) -> Self {
        Self { cap: cap.max(1), buf: VecDeque::new(), start: 0 }
    }

    /// The seq the next byte gets.
    pub fn end(&self) -> u64 {
        self.start + self.buf.len() as u64
    }

    /// Append `bytes`, dropping the oldest past the cap; returns their seq.
    pub fn push(&mut self, bytes: &[u8]) -> u64 {
        let seq = self.end();
        self.buf.extend(bytes);
        let over = self.buf.len().saturating_sub(self.cap);
        self.buf.drain(..over);
        self.start += over as u64;
        seq
    }

    /// What `Attach{from_seq}` sends before live output: a `Gap` if
    /// `from_seq` fell out, then the kept bytes from there in chunks of at
    /// most `chunk`. A `from_seq` past the end replays nothing.
    pub fn replay(&self, from_seq: u64, chunk: usize) -> Vec<Reply> {
        let mut out = Vec::new();
        let mut from = from_seq.min(self.end());
        if from < self.start {
            out.push(Reply::Gap { from, to: self.start });
            from = self.start;
        }
        let bytes: Vec<u8> = self.buf.iter().skip((from - self.start) as usize).copied().collect();
        for (i, part) in bytes.chunks(chunk.max(1)).enumerate() {
            out.push(Reply::Output { seq: from + (i * chunk) as u64, bytes: part.to_vec() });
        }
        out
    }

    /// The newest `max` bytes (or all of them).
    pub fn tail(&self, max: usize) -> Vec<u8> {
        self.buf.iter().skip(self.buf.len().saturating_sub(max)).copied().collect()
    }
}

/// The VT bytes that paint `screen` on a fresh terminal of its size.
pub fn screen_vt(screen: &vt100::Screen) -> Vec<u8> {
    let mut vt = Vec::new();
    if screen.alternate_screen() {
        vt.extend_from_slice(b"\x1b[?1049h");
    }
    vt.extend_from_slice(screen.state_formatted().as_bytes());
    vt
}

struct Conn {
    tx: SyncSender<Reply>,
    stream: UnixStream,
    attached: bool,
}

struct State {
    out: OutputBuffer,
    screen: vt100::Parser,
    cols: u16,
    rows: u16,
    exited: Option<i32>,
    conns: HashMap<u64, Conn>,
    next_conn: u64,
    /// The lock and the record in it, rewritten as `attached` changes, as
    /// output moves `activity`, and as the program status changes.
    record: Option<(PidLock, HolderRecord)>,
    /// OSC 7501 / OSC 133 `A` / RIS in the output, and the records kept.
    scan: Scan,
    status: Records,
}

impl State {
    /// Queue `reply` for connection `id`; one too far behind is hung up.
    fn send(&mut self, id: u64, reply: Reply) {
        let Some(conn) = self.conns.get(&id) else {
            return;
        };
        match conn.tx.try_send(reply) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => self.drop_conn(id),
        }
    }

    fn push_attached(&mut self, reply: &Reply) {
        let ids: Vec<u64> = self.conns.iter().filter(|(_, c)| c.attached).map(|(id, _)| *id).collect();
        for id in ids {
            self.send(id, reply.clone());
        }
    }

    fn drop_conn(&mut self, id: u64) {
        if let Some(c) = self.conns.remove(&id) {
            let _ = c.stream.shutdown(std::net::Shutdown::Both);
            self.sync_attached();
        }
    }

    /// Note output at `now` (Unix ms): the record's `activity` is rewritten
    /// once it is `ACTIVITY_STEP` behind, so output costs a file write at
    /// most that often.
    fn note_output(&mut self, now: u64) {
        if let Some((lock, rec)) = &mut self.record {
            if activity_due(rec.activity, now) {
                rec.activity = now;
                if let Ok(json) = serde_json::to_string(rec) {
                    let _ = lock.record(&json);
                }
            }
        }
    }

    /// Look through output for program status; true if a `?` query wants
    /// an answer. A change is written to the record at once.
    fn note_status(&mut self, bytes: &[u8]) -> bool {
        let (mut changed, mut query) = (false, false);
        let (scan, status) = (&mut self.scan, &mut self.status);
        scan.feed(bytes, |seen| {
            if let Seen::Report(body) = &seen {
                query |= program_status::parse_report(body) == Some(program_status::Report::Query);
            }
            changed |= status.on(&seen);
        });
        if changed {
            if let Some((lock, rec)) = &mut self.record {
                rec.status = self.status.list().to_vec();
                if let Ok(json) = serde_json::to_string(rec) {
                    let _ = lock.record(&json);
                }
            }
        }
        query
    }

    /// Rewrite the record if the number of attached clients changed, so
    /// `holders` can list it without connecting.
    fn sync_attached(&mut self) {
        let n = self.conns.values().filter(|c| c.attached).count() as u32;
        if let Some((lock, rec)) = &mut self.record {
            if rec.attached != n {
                rec.attached = n;
                if let Ok(json) = serde_json::to_string(rec) {
                    let _ = lock.record(&json);
                }
            }
        }
    }
}

/// How stale the record's `activity` may get while the shell prints: the
/// idle thresholds that read it (the Shell sessions panel's) are minutes.
pub const ACTIVITY_STEP: Duration = Duration::from_secs(30);

/// Whether output at `now` moves a recorded `activity` of `last` (both Unix
/// ms).
fn activity_due(last: u64, now: u64) -> bool {
    now >= last.saturating_add(ACTIVITY_STEP.as_millis() as u64)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

struct Holder {
    state: Mutex<State>,
    /// The PTY master, for resizes (an ioctl, which never waits).
    master: File,
    /// The shell's input, written in order by a thread of its own: a
    /// program that stops reading its stdin parks that thread only, never
    /// the PTY reader (whose query replies queue here too) nor a
    /// connection's other requests (`Resize`, `Signal`).
    input: OrderedWriter<Vec<u8>>,
    shell_pid: u32,
    pid: u32,
    started: u64,
    start_cwd: String,
    /// Writer threads still running.
    writers: AtomicUsize,
    closing: AtomicBool,
}

/// A terminal dimension for vt100, which refuses zero.
fn nz(v: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(v).unwrap_or(std::num::NonZeroU16::MIN)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Run a holder until its shell exits. Exit code 0 then, `EXIT_PANE_HELD`
/// if the pane already has a live holder, 1 if it could not start.
pub fn run(args: HoldArgs) -> ExitCode {
    // Our own session: no controlling terminal, no SIGHUP when whatever
    // started us (an SSH channel, the app) goes. Fails only if we already
    // lead one, which is as good.
    unsafe { libc::setsid() };
    match start(args) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("conch-server hold: {e}");
            ExitCode::FAILURE
        }
    }
}

fn start(args: HoldArgs) -> std::io::Result<ExitCode> {
    let dir = match &args.dir {
        Some(d) => HoldersDir::at(d),
        None => holders::holders_dir(),
    };
    dir.prepare()?;
    let _ = dir.reap_stale();
    let lock_path = dir.lock_file(&args.pane);
    let Some(pid_lock) = PidLock::acquire(&lock_path)? else {
        eprintln!("conch-server hold: pane {} already has a live holder", args.pane);
        return Ok(ExitCode::from(EXIT_PANE_HELD));
    };
    // Ours now: whatever socket is there is a dead holder's.
    let sock_path = dir.socket(&args.pane);
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path)?;
    std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600))?;

    let cleanup = || {
        let _ = std::fs::remove_file(&sock_path);
        let _ = std::fs::remove_file(&lock_path);
    };
    let (master, mut child, argv) = match spawn_shell(&args) {
        Ok(v) => v,
        Err(e) => {
            cleanup();
            return Err(e);
        }
    };
    let started = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let holder = Arc::new(Holder {
        state: Mutex::new(State {
            out: OutputBuffer::new(args.buffer),
            screen: vt100::Parser::new(nz(args.rows), nz(args.cols), 0),
            cols: args.cols,
            rows: args.rows,
            exited: None,
            conns: HashMap::new(),
            next_conn: 0,
            record: None,
            scan: Scan::default(),
            status: Records::default(),
        }),
        master: master.try_clone()?,
        input: {
            let mut w = master.try_clone()?;
            OrderedWriter::spawn(INPUT_LIMITS, move |bytes: Vec<u8>| w.write_all(&bytes))
        },
        shell_pid: child.id(),
        pid: std::process::id(),
        started,
        start_cwd: args.cwd.to_string_lossy().into_owned(),
        writers: AtomicUsize::new(0),
        closing: AtomicBool::new(false),
    });

    let record = HolderRecord {
        pane: args.pane.clone(),
        pid: holder.pid,
        shell_pid: holder.shell_pid,
        version: env!("CARGO_PKG_VERSION").into(),
        cwd: holder.start_cwd.clone(),
        cmd: argv,
        started,
        attached: 0,
        activity: started,
        status: vec![],
        foreground: None,
        socket: sock_path.clone(),
    };
    {
        let mut st = lock(&holder.state);
        let (file, record) = st.record.insert((pid_lock, record));
        file.record(&serde_json::to_string(record).map_err(std::io::Error::other)?)?;
    }

    let (drained_tx, drained) = mpsc::channel::<()>();
    {
        let holder = holder.clone();
        std::thread::spawn(move || {
            read_pty(master, &holder);
            let _ = drained_tx.send(());
        });
    }
    {
        let holder = holder.clone();
        std::thread::spawn(move || accept_loop(listener, &holder));
    }

    let status = loop {
        match child.wait() {
            Ok(s) => break s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0)),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break 1,
        }
    };
    // Take what the shell printed last. Something it left running in the
    // background may hold the PTY open forever, so only for a moment.
    let _ = drained.recv_timeout(DRAIN_WAIT);
    let readers_at_exit = {
        let mut st = lock(&holder.state);
        st.exited = Some(status);
        st.push_attached(&Reply::Exited { status });
        st.conns.values().filter(|c| c.attached).count()
    };

    // Linger for a reader on its way; done early once every reader that
    // was attached at the exit has gone.
    let deadline = Instant::now() + args.linger;
    while Instant::now() < deadline {
        if readers_at_exit > 0 && lock(&holder.state).conns.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    // Gone from the dir first, so nobody new connects or finds us; then
    // let the writers flush and hang up.
    holder.closing.store(true, Ordering::SeqCst);
    cleanup();
    let conns: Vec<Conn> = lock(&holder.state).conns.drain().map(|(_, c)| c).collect();
    drop(conns);
    let deadline = Instant::now() + FLUSH_WAIT;
    while holder.writers.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    // Dropping the lock is the last thing: until then the pane is ours.
    drop(lock(&holder.state).record.take());
    Ok(ExitCode::SUCCESS)
}

/// The signals a shell starts with at their default disposition (see
/// `spawn_shell`); std already resets SIGPIPE and the mask.
const SHELL_DEFAULT_SIGNALS: [libc::c_int; 11] = [
    libc::SIGHUP,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGTERM,
    libc::SIGTSTP,
    libc::SIGTTIN,
    libc::SIGTTOU,
    libc::SIGCHLD,
    libc::SIGWINCH,
    libc::SIGUSR1,
    libc::SIGUSR2,
];

/// Open a PTY of the requested size and start the shell on it, in its own
/// session with the PTY as its controlling terminal. Returns the master,
/// the child and the argv it runs.
fn spawn_shell(args: &HoldArgs) -> std::io::Result<(File, std::process::Child, Vec<String>)> {
    let mut ws = libc::winsize { ws_row: args.rows.max(1), ws_col: args.cols.max(1), ws_xpixel: 0, ws_ypixel: 0 };
    let (mut m, mut s) = (-1, -1);
    if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), &mut ws) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let master = unsafe { OwnedFd::from_raw_fd(m) };
    let slave = unsafe { OwnedFd::from_raw_fd(s) };
    // Neither end may leak into the shell beyond its stdio.
    for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }

    let argv: Vec<OsString> = if args.argv.is_empty() {
        vec![std::env::var_os("SHELL").filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into())]
    } else {
        args.argv.clone()
    };
    let (argv, integration_env) = if args.shell_integration { integrate(argv, &args.env) } else { (argv, Vec::new()) };
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .current_dir(&args.cwd)
        .env("TERM", "xterm-256color")
        .env("TERM_PROGRAM", "Conch")
        .env("HUT_PANE", &args.pane)
        .envs(args.env.iter().map(|(k, v)| (k, v)))
        .envs(integration_env)
        .env("PATH", shell_path(&args.env))
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            // stdin is the slave by now: make it our controlling terminal.
            if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            // Default signal handling, whatever whoever started the holder
            // ignored (a script's background job ignores SIGINT and SIGQUIT,
            // nohup SIGHUP): an ignore survives exec, and in the shell it
            // would leave ^C, ^\ and a pane's stop (SIGHUP) reaching nothing.
            for sig in SHELL_DEFAULT_SIGNALS {
                libc::signal(sig, libc::SIG_DFL);
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    // The Command (and its slave copies) is dropped here, so the master sees
    // EOF once the shell and its children close the slave.
    drop(cmd);
    let argv = argv.iter().map(|a| a.to_string_lossy().into_owned()).collect();
    Ok((File::from(master), child, argv))
}

/// `argv` with term.hut's shell integration (hut_core::shell_integration,
/// what a local shell gets): when it is a login shell (`<shell>` or
/// `<shell> -l`) that is zsh, bash or fish, and the scripts can be written
/// in its app dir (`~/.conch`, hut_core::app_dir), its args and the variables to add for it.
/// Anything else (a command, another shell, no writable HOME) comes back as
/// it was. The holder does this rather than its spawner because a remote
/// host's shell, HOME and environment are only known here. The scripts
/// leave a prompt that already sends OSC 133 alone, so dotfiles that do it
/// themselves aren't doubled.
pub fn integrate(argv: Vec<OsString>, env: &[(OsString, OsString)]) -> (Vec<OsString>, Vec<(OsString, OsString)>) {
    use hut_core::shell_integration as si;
    let login = match &argv[..] {
        [_] => true,
        [_, l] => l == "-l",
        _ => false,
    };
    let Some(shell) = argv.first().and_then(|s| s.to_str()).filter(|_| login).map(str::to_owned) else {
        return (argv, Vec::new());
    };
    if si::detect(&shell).is_none() {
        return (argv, Vec::new());
    }
    let getenv = |k: &str| {
        env.iter()
            .rev()
            .find(|(ek, _)| ek == k)
            .map(|(_, v)| v.clone())
            .or_else(|| std::env::var_os(k))
            .and_then(|v| v.into_string().ok())
    };
    let dir = getenv("HOME")
        .filter(|h| !h.is_empty())
        .map(|h| si::dir(std::path::Path::new(&h)))
        .filter(|d| si::install(d).is_ok());
    let Some(dir) = dir else { return (argv, Vec::new()) };
    let launch = si::launch(&shell, Some(&dir), getenv);
    let argv = std::iter::once(shell.into()).chain(launch.args.into_iter().map(OsString::from)).collect();
    let env = launch.env.into_iter().map(|(k, v)| (k.into(), v.into())).collect();
    (argv, env)
}

/// The shell's PATH: the app dir's `bin` (`~/.conch/bin`, where the daemon links `conch` and `th`,
/// ctl.rs) in front of the one it would have had, `env`'s over ours, unless
/// it is on it already. A login shell's profile may still rebuild PATH.
fn shell_path(env: &[(OsString, OsString)]) -> OsString {
    let get = |k: &str| env.iter().rev().find(|(ek, _)| ek == k).map(|(_, v)| v.clone()).or_else(|| std::env::var_os(k));
    let path = get("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    let Some(home) = get("HOME").filter(|h| !h.is_empty()) else { return path };
    let bin = hut_core::app_dir::under(std::path::Path::new(&home)).join("bin");
    if std::env::split_paths(&path).any(|p| p == bin) {
        return path;
    }
    let mut out = bin.into_os_string();
    if !path.is_empty() {
        out.push(":");
        out.push(&path);
    }
    out
}

/// Read the PTY until it closes: number, keep, parse and push every byte.
fn read_pty(mut master: File, holder: &Holder) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match master.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // EIO: every slave fd is closed.
            Err(_) => return,
        };
        let bytes = &buf[..n];
        let mut st = lock(&holder.state);
        let seq = st.out.push(bytes);
        st.screen.process(bytes);
        let query = st.note_status(bytes);
        st.push_attached(&Reply::Output { seq, bytes: bytes.to_vec() });
        st.note_output(now_ms());
        drop(st);
        // Queued, never written here: a write blocked on a program that
        // isn't reading its stdin must not stop this thread draining the
        // output that program may be blocked on in turn.
        if query {
            holder.input.push_control(program_status::QUERY_REPLY.to_vec(), |_| false);
        }
    }
}

fn accept_loop(listener: UnixListener, holder: &Arc<Holder>) {
    for stream in listener.incoming() {
        if holder.closing.load(Ordering::SeqCst) {
            return;
        }
        let Ok(stream) = stream else { continue };
        let (Ok(reader), Ok(writer)) = (stream.try_clone(), stream.try_clone()) else {
            continue;
        };
        let (tx, rx) = mpsc::sync_channel::<Reply>(SEND_QUEUE);
        let id = {
            let mut st = lock(&holder.state);
            let id = st.next_conn;
            st.next_conn += 1;
            st.conns.insert(id, Conn { tx, stream, attached: false });
            id
        };
        holder.writers.fetch_add(1, Ordering::SeqCst);
        {
            let holder = holder.clone();
            std::thread::spawn(move || {
                let mut writer = writer;
                for reply in rx {
                    if write_frame(&mut writer, &reply).is_err() {
                        break;
                    }
                }
                let _ = writer.shutdown(std::net::Shutdown::Both);
                holder.writers.fetch_sub(1, Ordering::SeqCst);
            });
        }
        let holder = holder.clone();
        std::thread::spawn(move || {
            serve(reader, id, &holder);
            lock(&holder.state).drop_conn(id);
        });
    }
}

/// Answer one connection's requests until it hangs up or breaks the
/// protocol.
fn serve(mut stream: UnixStream, id: u64, holder: &Holder) {
    let mut greeted = false;
    loop {
        let req = match read_frame::<Request>(&mut stream) {
            Ok(Some(r)) => r,
            // A later version's frame kind: skip it and read on.
            Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => continue,
            Ok(None) | Err(_) => return,
        };
        if !greeted {
            let Request::Hello { proto } = req else {
                return;
            };
            let Some(proto) = agree(HOLD_PROTO, proto) else {
                return;
            };
            lock(&holder.state).send(id, Reply::Hello { proto });
            greeted = true;
            continue;
        }
        match req {
            Request::Hello { .. } => return,
            Request::Attach { from_seq } => {
                let mut st = lock(&holder.state);
                let mut replies = st.out.replay(from_seq, REPLAY_CHUNK);
                replies.extend(st.exited.map(|status| Reply::Exited { status }));
                if let Some(c) = st.conns.get_mut(&id) {
                    c.attached = true;
                }
                st.sync_attached();
                for r in replies {
                    st.send(id, r);
                }
            }
            Request::Write { bytes } => {
                // A failed write means the shell is gone; its exit is on the
                // way. Past the input cap this waits (the client then waits
                // on its socket); the program not reading never reaches the
                // reader thread.
                if lock(&holder.state).exited.is_none() {
                    let n = bytes.len();
                    holder.input.push_wait(vec![(bytes, n)]);
                }
            }
            Request::Resize { cols, rows } => {
                let (cols, rows) = (cols.max(1), rows.max(1));
                let mut st = lock(&holder.state);
                st.cols = cols;
                st.rows = rows;
                st.screen.screen_mut().set_size(nz(rows), nz(cols));
                let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
                unsafe { libc::ioctl(holder.master.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) };
            }
            Request::Snapshot => {
                let mut st = lock(&holder.state);
                let reply = Reply::Snapshot {
                    cols: st.cols,
                    rows: st.rows,
                    screen_vt: screen_vt(st.screen.screen()),
                    tail: st.out.tail(MAX_TAIL),
                    seq: st.out.end(),
                };
                st.send(id, reply);
            }
            Request::Signal { sig } => {
                if lock(&holder.state).exited.is_none() {
                    unsafe { libc::killpg(holder.shell_pid as libc::pid_t, sig) };
                }
            }
            Request::Info => {
                let mut st = lock(&holder.state);
                let info = Info {
                    pid: holder.pid,
                    shell_pid: holder.shell_pid,
                    version: env!("CARGO_PKG_VERSION").into(),
                    cwd: if st.exited.is_none() { shell_cwd(holder.shell_pid) } else { None }
                        .unwrap_or_else(|| holder.start_cwd.clone()),
                    cols: st.cols,
                    rows: st.rows,
                    started: holder.started,
                    exited: st.exited,
                };
                st.send(id, Reply::Info(info));
            }
        }
    }
}

/// The shell's current directory, where the OS will say.
#[cfg(target_os = "macos")]
pub(crate) fn shell_cwd(pid: u32) -> Option<String> {
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    let got =
        unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut info).cast(), size) };
    if got != size {
        return None;
    }
    let path = unsafe { std::ffi::CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast()) };
    Some(path.to_string_lossy().into_owned()).filter(|p| !p.is_empty())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn shell_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hold_activity_moves_once_a_step_behind() {
        let step = ACTIVITY_STEP.as_millis() as u64;
        assert!(!activity_due(1_000, 1_000));
        assert!(!activity_due(1_000, 1_000 + step - 1));
        assert!(activity_due(1_000, 1_000 + step));
        assert!(activity_due(0, step));
    }

    #[test]
    fn hold_buffer_numbers_bytes_and_drops_the_oldest() {
        let mut b = OutputBuffer::new(4);
        assert_eq!(b.push(b"ab"), 0);
        assert_eq!(b.push(b"cdef"), 2);
        assert_eq!(b.end(), 6);
        assert_eq!(b.tail(10), b"cdef");
        assert_eq!(
            b.replay(0, 64),
            vec![Reply::Gap { from: 0, to: 2 }, Reply::Output { seq: 2, bytes: b"cdef".to_vec() }]
        );
        assert_eq!(b.replay(3, 64), vec![Reply::Output { seq: 3, bytes: b"def".to_vec() }]);
        assert_eq!(b.replay(6, 64), vec![]);
        assert_eq!(b.replay(99, 64), vec![]);
    }

    #[test]
    fn hold_replay_is_chunked_below_the_frame_limit() {
        let mut b = OutputBuffer::new(100);
        b.push(b"0123456789");
        assert_eq!(
            b.replay(1, 4),
            vec![
                Reply::Output { seq: 1, bytes: b"1234".to_vec() },
                Reply::Output { seq: 5, bytes: b"5678".to_vec() },
                Reply::Output { seq: 9, bytes: b"9".to_vec() },
            ]
        );
    }
}
