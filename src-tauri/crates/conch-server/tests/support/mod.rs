//! Shared harness for the conch-server lifecycle tests.
//!
//! Every test gets its own `Home`: a temp dir used as `$HOME`, with the XDG
//! variables and conch-server's own env knobs scrubbed, so nothing touches the
//! user's real `~/.hutsonlabs/conch/server`, `~/Library`, or `~/.local`. Homes live under
//! `/tmp` rather than `$TMPDIR` because macOS's `$TMPDIR` is long enough to
//! push socket paths past the fallback threshold; the fallback tests make
//! long homes on purpose.
//!
//! All I/O with the server goes through reader threads and channels with
//! deadlines, so a server that is unimplemented, wedged, or dead fails the
//! test instead of hanging it. Dropping a `Home` kills any daemon whose pid
//! file it finds, so a failing test doesn't leak a ten-minute daemon; the
//! default idle timeout in tests is also cut to 20 s as a second line.

#![allow(dead_code)]

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_proto::codec::{encode_frame, FrameDecoder};
use hut_proto::envelope::{FlushBufferedMessages, Payload, Ping, Request};
use hut_proto::hello::{Hello, PROTO_VERSION};
use hut_proto::replay::{Receipt, ReplayBuffer};
use hut_proto::Envelope;

pub const BIN: &str = env!("CARGO_BIN_EXE_conch-server");

/// Generous bound for anything that should take milliseconds.
pub const WAIT: Duration = Duration::from_secs(5);

/// Idle timeout for daemons tests start without choosing one, so a daemon a
/// failed test leaks dies on its own.
const TEST_IDLE_MS: &str = "20000";

/// Env vars the harness never lets leak in from the developer's shell.
/// The server's own under both names (`hut_proto::server_env`).
const SCRUBBED: [&str; 19] = [
    "CONCH_KIT",
    "TERM_HUT_KIT",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_STATE_HOME",
    "CONCH_SERVER_FAULT",
    "CONCH_SERVER_IDLE_MS",
    "CONCH_SERVER_EVENT_BUDGET",
    "CONCH_SERVER_SILENCE_MS",
    "CONCH_SERVER_BACKLOG_BYTES",
    "CONCH_SERVER_TAILSCALED",
    "HUT_SERVER_FAULT",
    "HUT_SERVER_IDLE_MS",
    "HUT_SERVER_EVENT_BUDGET",
    "HUT_SERVER_SILENCE_MS",
    "HUT_SERVER_BACKLOG_BYTES",
    "HUT_SERVER_TAILSCALED",
    "CONCH_SERVER_CLAUDE_MODS",
    "HUT_SERVER_CLAUDE_MODS",
];

// ---------------------------------------------------------------------------
// Isolated homes
// ---------------------------------------------------------------------------

pub struct Home {
    dir: tempfile::TempDir,
    home: PathBuf,
    env: Vec<(String, String)>,
    /// Extra dirs (e.g. a fake `$XDG_RUNTIME_DIR`) to sweep for daemons on drop.
    extra_roots: Vec<PathBuf>,
}

impl Home {
    /// A short home under /tmp: socket paths stay well under 100 bytes.
    pub fn new() -> Self {
        let dir = tempfile::Builder::new().prefix("hs").tempdir_in("/tmp").expect("temp home");
        let home = dir.path().to_path_buf();
        // No Claude mods sync at start-up (claude_mods.rs): a host's real
        // `claude` (found on its usual paths whatever HOME says) must not be
        // run by every test's daemon. tests/claude_mods.rs turns it back on.
        let env = vec![("CONCH_SERVER_IDLE_MS".into(), TEST_IDLE_MS.into()), ("CONCH_SERVER_CLAUDE_MODS".into(), "off".into())];
        Self { dir, home, env, extra_roots: Vec::new() }
    }

    /// A home whose path alone is ~120 bytes, so the default state dir's
    /// socket paths are too long to bind.
    pub fn long() -> Self {
        let mut h = Self::new();
        let long = h.dir.path().join("h".repeat(60)).join("o".repeat(60));
        std::fs::create_dir_all(&long).unwrap();
        h.home = long;
        h
    }

    pub fn path(&self) -> &Path {
        &self.home
    }

    /// A scratch dir inside this home's temp tree (not under `$HOME`).
    pub fn scratch(&self, name: &str) -> PathBuf {
        let p = self.dir.path().join(name);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Set an env var for every command this home builds.
    pub fn set_env(&mut self, k: &str, v: impl AsRef<std::ffi::OsStr>) {
        let v = v.as_ref().to_string_lossy().into_owned();
        self.env.retain(|(ek, _)| ek != k);
        self.env.push((k.into(), v));
    }

    /// Drop `k` from what the binary gets (one of the harness's defaults).
    pub fn unset_env(&mut self, k: &str) {
        self.env.retain(|(ek, _)| ek != k);
    }

    /// Sweep `root` for daemons on drop too.
    pub fn also_sweep(&mut self, root: &Path) {
        self.extra_roots.push(root.to_path_buf());
    }

    /// `<data>`: `~/Library/Application Support/term-hut` on macOS,
    /// `~/.local/share/term-hut` elsewhere (XDG_DATA_HOME is scrubbed).
    pub fn data_dir(&self) -> PathBuf {
        if cfg!(target_os = "macos") {
            self.home.join("Library/Application Support/term-hut")
        } else {
            self.home.join(".local/share/term-hut")
        }
    }

    /// `<logs>`: `~/Library/Logs/Conch` on macOS, `<data>/logs` elsewhere
    /// (Zed's `logs_dir`).
    pub fn logs_dir(&self) -> PathBuf {
        if cfg!(target_os = "macos") {
            self.home.join("Library/Logs/Conch")
        } else {
            self.data_dir().join("logs")
        }
    }

    pub fn state_root(&self) -> PathBuf {
        self.data_dir().join("server_state")
    }

    /// The state dir for an identifier that is already a plain path
    /// component (every identifier the tests use except the escaping ones).
    pub fn state_dir(&self, id: &str) -> PathBuf {
        self.state_root().join(id)
    }

    pub fn pid_file(&self, id: &str) -> PathBuf {
        self.state_dir(id).join("server.pid")
    }

    pub fn log_file(&self, id: &str) -> PathBuf {
        self.logs_dir().join(format!("server-{id}.log"))
    }

    pub fn command(&self) -> Command {
        self.command_of(Path::new(BIN))
    }

    /// `command` running the conch-server binary at `bin` instead: another
    /// copy of it, as another version's install is (#56).
    pub fn command_of(&self, bin: &Path) -> Command {
        let mut cmd = Command::new(bin);
        for k in SCRUBBED {
            cmd.env_remove(k);
        }
        cmd.env("HOME", &self.home);
        for (k, v) in &self.env {
            cmd.env(k, v);
        }
        cmd
    }

    /// Paths for a daemon started directly with `run`, in a short scratch dir.
    pub fn run_paths(&self, name: &str) -> RunPaths {
        let dir = self.scratch(name);
        RunPaths {
            log_file: dir.join("server.log"),
            pid_file: dir.join("server.pid"),
            stdin_socket: dir.join("stdin.sock"),
            stdout_socket: dir.join("stdout.sock"),
            stderr_socket: dir.join("stderr.sock"),
            dir,
        }
    }

    /// Start `conch-server run` directly, stdio null.
    pub fn spawn_run(&self, p: &RunPaths) -> Child {
        self.run_command(p).spawn_locked().expect("spawn conch-server run")
    }

    /// The command `spawn_run` runs, to adjust before spawning.
    pub fn run_command(&self, p: &RunPaths) -> Command {
        let mut cmd = self.command();
        cmd.arg("run")
            .arg("--log-file")
            .arg(&p.log_file)
            .arg("--pid-file")
            .arg(&p.pid_file)
            .arg("--stdin-socket")
            .arg(&p.stdin_socket)
            .arg("--stdout-socket")
            .arg(&p.stdout_socket)
            .arg("--stderr-socket")
            .arg(&p.stderr_socket)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    /// The paths a proxy for `id` uses (the default state dir), for a test
    /// that starts that daemon itself.
    pub fn proxy_paths(&self, id: &str) -> RunPaths {
        let dir = self.state_dir(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(self.logs_dir()).unwrap();
        RunPaths {
            log_file: self.log_file(id),
            pid_file: self.pid_file(id),
            stdin_socket: dir.join("stdin.sock"),
            stdout_socket: dir.join("stdout.sock"),
            stderr_socket: dir.join("stderr.sock"),
            dir,
        }
    }

    /// The daemon pid recorded for `id`, waiting up to `WAIT` for it.
    pub fn daemon_pid(&self, id: &str) -> u32 {
        let path = self.pid_file(id);
        let mut pid = None;
        wait_until(WAIT, || {
            pid = read_pid(&path);
            pid.is_some()
        });
        pid.unwrap_or_else(|| panic!("no pid in {}", path.display()))
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let mut roots = vec![self.dir.path().to_path_buf()];
        roots.extend(self.extra_roots.iter().cloned());
        for root in roots {
            for pid_file in find_named(&root, "server.pid") {
                if let Some(pid) = read_pid(&pid_file) {
                    kill_if_conch_server(pid);
                }
            }
        }
    }
}

pub struct RunPaths {
    pub dir: PathBuf,
    pub log_file: PathBuf,
    pub pid_file: PathBuf,
    pub stdin_socket: PathBuf,
    pub stdout_socket: PathBuf,
    pub stderr_socket: PathBuf,
}

impl RunPaths {
    pub fn sockets(&self) -> [&Path; 3] {
        [&self.stdin_socket, &self.stdout_socket, &self.stderr_socket]
    }
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

pub fn wait_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if cond() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub fn read_pid(path: &Path) -> Option<u32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// State and command line for a pid, or `None` if there is no such process.
///
/// On Linux this reads `/proc` rather than running `ps`: BusyBox `ps` (Alpine,
/// one of the target hosts) has no `-p`, and the suite must run there too.
#[cfg(target_os = "linux")]
fn ps(pid: u32) -> Option<(String, String)> {
    // `<pid> (<comm>) <state> …`; comm may itself contain ") ", so split
    // at the last one.
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let state = stat.rsplit_once(") ")?.1.split_whitespace().next()?.to_string();
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let cmd = String::from_utf8_lossy(&cmdline).replace('\0', " ").trim().to_string();
    Some((state, cmd))
}

/// State and command line for a pid, or `None` if there is no such process.
#[cfg(not(target_os = "linux"))]
fn ps(pid: u32) -> Option<(String, String)> {
    let out = Command::new("ps").args(["-o", "stat=", "-o", "command=", "-p", &pid.to_string()]).output_locked().ok()?;
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || line.is_empty() {
        return None;
    }
    let (stat, cmd) = line.split_once(char::is_whitespace).unwrap_or((&line, ""));
    Some((stat.to_string(), cmd.trim().to_string()))
}

/// Alive and not a zombie.
pub fn pid_alive(pid: u32) -> bool {
    matches!(ps(pid), Some((stat, _)) if !stat.starts_with('Z'))
}

pub fn wait_dead(pid: u32, timeout: Duration) -> bool {
    wait_until(timeout, || !pid_alive(pid))
}

pub fn kill_if_conch_server(pid: u32) {
    if matches!(ps(pid), Some((_, cmd)) if cmd.contains("conch-server") || cmd.contains("conch-server")) {
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
}

pub fn signal(pid: u32, sig: i32) {
    assert_eq!(unsafe { libc::kill(pid as i32, sig) }, 0, "kill({pid}, {sig})");
}

/// Wait for a child to exit, killing it if it hasn't by `timeout`.
/// Starts every child a test binary that uses this module starts.
///
/// On macOS, std makes a child's stdio pipes with `pipe()` and only then
/// marks them close-on-exec, so a child that another test thread starts in
/// between inherits those pipe ends. A proxy's stdin write end kept that way
/// in some long-lived process (another test's daemon, say) means closing
/// ours is no EOF, and the proxy runs on until that process exits
/// (`closing_stdin_ends_the_proxy_without_claiming_the_server_died`, once
/// in a few thousand runs under load). One lock around every spawn closes
/// the window: no fork happens while any pipe is still inheritable.
pub trait SpawnLocked {
    fn spawn_locked(&mut self) -> std::io::Result<Child>;
    /// `output`, spawned under the same lock and waited on outside it.
    fn output_locked(&mut self) -> std::io::Result<std::process::Output>;
}

static SPAWN: Mutex<()> = Mutex::new(());

impl SpawnLocked for Command {
    fn spawn_locked(&mut self) -> std::io::Result<Child> {
        let _held = SPAWN.lock().unwrap_or_else(|e| e.into_inner());
        self.spawn()
    }

    fn output_locked(&mut self) -> std::io::Result<std::process::Output> {
        self.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn_locked()?.wait_with_output()
    }
}

pub fn wait_child(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return Some(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn find_named(root: &Path, name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if e.file_name() == name {
                out.push(e.path());
            }
        }
    }
    out
}

pub fn is_socket(path: &Path) -> bool {
    use std::os::unix::fs::FileTypeExt;
    std::fs::symlink_metadata(path).map(|m| m.file_type().is_socket()).unwrap_or(false)
}

pub fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::symlink_metadata(path).expect("stat").permissions().mode() & 0o777
}

/// The pid of an exited process, for stale pid files.
pub fn dead_pid() -> u32 {
    let mut c = Command::new("true").spawn_locked().unwrap();
    let pid = c.id();
    c.wait().unwrap();
    pid
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/// Decode frames from `r` on a thread; the channel closes at EOF.
fn frame_reader(mut r: impl Read + Send + 'static) -> Receiver<Envelope> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut dec = FrameDecoder::new();
        let mut buf = [0u8; 8192];
        loop {
            match r.read(&mut buf) {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    dec.push(&buf[..n]);
                    while let Ok(Some(env)) = dec.next_frame() {
                        if tx.send(env).is_err() {
                            return;
                        }
                    }
                }
            }
        }
    });
    rx
}

/// Accumulate raw bytes from `r` on a thread; the flag is set at EOF.
fn byte_reader(mut r: impl Read + Send + 'static) -> (Arc<Mutex<Vec<u8>>>, Arc<Mutex<bool>>) {
    let bytes = Arc::new(Mutex::new(Vec::new()));
    let eof = Arc::new(Mutex::new(false));
    let (b, e) = (bytes.clone(), eof.clone());
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match r.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => b.lock().unwrap().extend_from_slice(&buf[..n]),
            }
        }
        *e.lock().unwrap() = true;
    });
    (bytes, eof)
}

/// Frames in, frames out, and a text side channel: what a proxy's stdio or a
/// daemon's three sockets look like to the client.
pub struct Link {
    writer: Option<Box<dyn Write + Send>>,
    frames: Receiver<Envelope>,
    frames_closed: bool,
    side: Arc<Mutex<Vec<u8>>>,
    side_eof: Arc<Mutex<bool>>,
}

impl Link {
    pub fn new(writer: impl Write + Send + 'static, reader: impl Read + Send + 'static, side: impl Read + Send + 'static) -> Self {
        let (side, side_eof) = byte_reader(side);
        Self { writer: Some(Box::new(writer)), frames: frame_reader(reader), frames_closed: false, side, side_eof }
    }

    pub fn send(&mut self, env: &Envelope) {
        self.send_raw(&encode_frame(env).expect("encode"));
    }

    pub fn send_raw(&mut self, bytes: &[u8]) {
        let w = self.writer.as_mut().expect("writer closed");
        w.write_all(bytes).expect("write frame to server");
        w.flush().expect("flush frame to server");
    }

    /// Write, ignoring errors: for writing into a stopped or dying proxy.
    pub fn send_lossy(&mut self, env: &Envelope) {
        if let Some(w) = self.writer.as_mut() {
            let _ = w.write_all(&encode_frame(env).unwrap());
            let _ = w.flush();
        }
    }

    pub fn close_writer(&mut self) {
        self.writer = None;
    }

    pub fn recv(&mut self, timeout: Duration) -> Option<Envelope> {
        match self.frames.recv_timeout(timeout) {
            Ok(env) => Some(env),
            Err(RecvTimeoutError::Disconnected) => {
                self.frames_closed = true;
                None
            }
            Err(RecvTimeoutError::Timeout) => None,
        }
    }

    /// The next envelope, failing the test if none arrives within `WAIT`.
    pub fn expect(&mut self, what: &str) -> Envelope {
        self.recv(WAIT).unwrap_or_else(|| panic!("no {what} from the server within {WAIT:?}; side channel: {}", self.side_text()))
    }

    /// Everything that arrives until `quiet` passes with nothing new.
    pub fn drain(&mut self, quiet: Duration) -> Vec<Envelope> {
        let mut out = Vec::new();
        while let Some(env) = self.recv(quiet) {
            out.push(env);
        }
        out
    }

    /// True once the frame stream hit EOF.
    pub fn frames_eof(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while !self.frames_closed && Instant::now() < deadline {
            let _ = self.recv(Duration::from_millis(20));
        }
        self.frames_closed
    }

    pub fn side_text(&self) -> String {
        String::from_utf8_lossy(&self.side.lock().unwrap()).into_owned()
    }

    pub fn side_eof(&self, timeout: Duration) -> bool {
        wait_until(timeout, || *self.side_eof.lock().unwrap())
    }

    pub fn wait_side_contains(&self, needle: &str, timeout: Duration) -> bool {
        wait_until(timeout, || self.side_text().contains(needle))
    }

    /// The first complete line on the side channel.
    pub fn first_side_line(&self, timeout: Duration) -> Option<String> {
        let mut line = None;
        wait_until(timeout, || {
            line = self.side_text().split_inclusive('\n').find(|l| l.ends_with('\n')).map(|l| l.trim_end().to_string());
            line.is_some()
        });
        line
    }
}

/// A running `conch-server proxy`.
pub struct Proxy {
    pub child: Child,
    pub link: Link,
}

impl Proxy {
    pub fn spawn(home: &Home, id: &str, reconnect: bool) -> Self {
        Self::spawn_generation(home, id, reconnect, None)
    }

    /// `spawn`, passing `--generation` when given.
    pub fn spawn_generation(home: &Home, id: &str, reconnect: bool, generation: Option<u64>) -> Self {
        Self::spawn_attempt(home, id, reconnect, generation, None)
    }

    /// `spawn`, passing `--generation` and `--client` when given.
    pub fn spawn_attempt(home: &Home, id: &str, reconnect: bool, generation: Option<u64>, client: Option<&str>) -> Self {
        Self::spawn_with(home, id, reconnect, generation, client, &[])
    }

    /// `spawn_attempt` with `extra` arguments (`--replace`).
    pub fn spawn_with(
        home: &Home,
        id: &str,
        reconnect: bool,
        generation: Option<u64>,
        client: Option<&str>,
        extra: &[&str],
    ) -> Self {
        let mut cmd = home.command();
        cmd.args(["proxy", "--identifier", id]);
        cmd.args(extra);
        if reconnect {
            cmd.arg("--reconnect");
        }
        if let Some(generation) = generation {
            cmd.args(["--generation", &generation.to_string()]);
        }
        if let Some(client) = client {
            cmd.args(["--client", client]);
        }
        Self::from_command(cmd)
    }

    /// Spawn `cmd`, a `proxy` command line built by the caller, with its
    /// stdio wired to a `Link`.
    pub fn from_command(mut cmd: Command) -> Self {
        let mut child =
            cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn_locked().expect("spawn proxy");
        let stdin: ChildStdin = child.stdin.take().unwrap();
        let link = Link::new(stdin, child.stdout.take().unwrap(), child.stderr.take().unwrap());
        Self { child, link }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn wait(&mut self, timeout: Duration) -> Option<ExitStatus> {
        wait_child(&mut self.child, timeout)
    }

    /// The proxy's exit code, failing the test if it doesn't exit in time.
    pub fn exit_code(&mut self, timeout: Duration) -> Option<i32> {
        let status = self.wait(timeout).unwrap_or_else(|| {
            panic!("proxy still running after {timeout:?}; stderr: {}", self.link.side_text())
        });
        status.code()
    }

    pub fn kill9(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A direct connection to a daemon's three sockets, as a proxy makes: each
/// starts with the same opener.
pub fn connect(p: &RunPaths) -> Link {
    let [stdin, stdout, stderr] = connect_raw(p);
    Link::new(stdin, stdout, stderr)
}

/// `connect`'s three sockets, unwrapped.
pub fn connect_raw(p: &RunPaths) -> [UnixStream; 3] {
    assert!(
        wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))),
        "daemon sockets never appeared in {}",
        p.dir.display()
    );
    let token = conch_server::opener::new_token();
    p.sockets().map(|path| socket_with(path, &token))
}

/// One connection to a daemon socket, carrying `token`'s opener,
/// as each of a proxy's three does.
pub fn socket_with(path: &Path, token: &conch_server::opener::Token) -> UnixStream {
    socket_with_generation(path, token, 0)
}

/// `socket_with` for the client's attempt `generation`.
pub fn socket_with_generation(path: &Path, token: &conch_server::opener::Token, generation: u64) -> UnixStream {
    socket_as(path, token, generation, 0)
}

/// `socket_with` for client `client`'s attempt `generation`.
pub fn socket_as(path: &Path, token: &conch_server::opener::Token, generation: u64, client: u64) -> UnixStream {
    let mut s = UnixStream::connect(path).unwrap_or_else(|e| panic!("connect {}: {e}", path.display()));
    let attempt = conch_server::opener::Attempt { generation, client, fresh: false };
    s.write_all(&conch_server::opener::encode(token, attempt)).expect("write the opener");
    s
}

/// `connect_raw` as client `client`'s attempt `generation`.
pub fn connect_raw_as(p: &RunPaths, client: u64, generation: u64) -> [UnixStream; 3] {
    assert!(
        wait_until(WAIT, || p.sockets().iter().all(|s| is_socket(s))),
        "daemon sockets never appeared in {}",
        p.dir.display()
    );
    let token = conch_server::opener::new_token();
    p.sockets().map(|path| socket_as(path, &token, generation, client))
}

/// `connect` as client `client`'s attempt `generation`.
pub fn connect_as(p: &RunPaths, client: u64, generation: u64) -> Link {
    let [stdin, stdout, stderr] = connect_raw_as(p, client, generation);
    Link::new(stdin, stdout, stderr)
}

// ---------------------------------------------------------------------------
// The client's side of the protocol
// ---------------------------------------------------------------------------

pub fn our_hello() -> Payload {
    Payload::Hello(Hello { proto: PROTO_VERSION, build: env!("CARGO_PKG_VERSION").into(), caps: vec![], ..Default::default() })
}

pub fn ping() -> Payload {
    Payload::Ping(Ping {})
}

pub fn request(cmd: &str) -> Payload {
    Payload::Request(Request { cmd: cmd.into(), args: b"{}".to_vec() })
}

/// The client end of a session: Zed's seq/ack bookkeeping via hut-proto's
/// replay buffer.
pub struct Session {
    pub replay: ReplayBuffer,
}

impl Session {
    pub fn new() -> Self {
        Self { replay: ReplayBuffer::new(1024) }
    }

    /// Stamp a buffered outgoing message.
    pub fn stamp(&mut self, payload: Payload) -> Envelope {
        self.replay.send(Envelope { payload: Some(payload), ..Default::default() }).expect("replay buffer full")
    }

    /// Account for an incoming message; true if it is new.
    pub fn accept(&mut self, env: &Envelope) -> bool {
        self.replay.receive(env) == Receipt::Deliver
    }

    /// Zed's resync request: an unbuffered `FlushBufferedMessages` carrying
    /// `id` and our current ack.
    pub fn flush_request(&self, id: u32) -> Envelope {
        Envelope {
            id,
            responding_to: None,
            ack_id: Some(self.replay.max_received()),
            payload: Some(Payload::FlushBufferedMessages(FlushBufferedMessages::default())),
        }
    }
}

/// Send our Hello and return the server's, checking it answers ours.
pub fn handshake(link: &mut Link, s: &mut Session) -> Hello {
    let hello = s.stamp(our_hello());
    link.send(&hello);
    let reply = link.expect("Hello reply");
    assert!(s.accept(&reply));
    assert_eq!(reply.responding_to, Some(hello.id), "the server's Hello answers ours");
    match reply.payload {
        Some(Payload::Hello(h)) => h,
        other => panic!("expected Hello, got {other:?}"),
    }
}

/// Ping and expect an `Ack` answering it; pushed events that arrive first
/// are accepted and dropped.
pub fn ping_ok(link: &mut Link, s: &mut Session) {
    let p = s.stamp(ping());
    link.send(&p);
    let reply = loop {
        let env = link.expect("Ack to Ping");
        if matches!(env.payload, Some(Payload::Event(_))) {
            s.accept(&env);
            continue;
        }
        break env;
    };
    assert!(s.accept(&reply));
    assert_eq!(reply.responding_to, Some(p.id));
    assert!(matches!(reply.payload, Some(Payload::Ack(_))), "Ping is answered with Ack, got {:?}", reply.payload);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// A dispatch command with JSON args, as the client's router sends it.
pub fn request_with(cmd: &str, args: &serde_json::Value) -> Payload {
    Payload::Request(Request { cmd: cmd.into(), args: serde_json::to_vec(args).unwrap() })
}

/// Run one command and wait for its reply: the decoded JSON result, or the
/// `Error` payload. Events the server pushes meanwhile are accepted (so
/// they are acknowledged) and dropped; `Client` keeps them.
pub fn call(
    link: &mut Link,
    s: &mut Session,
    cmd: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, hut_proto::envelope::ErrorPayload> {
    let req = s.stamp(request_with(cmd, &args));
    link.send(&req);
    let reply = loop {
        let env = link.expect(&format!("reply to {cmd}"));
        if matches!(env.payload, Some(Payload::Event(_))) {
            s.accept(&env);
            continue;
        }
        break env;
    };
    assert!(s.accept(&reply));
    assert_eq!(reply.responding_to, Some(req.id), "{cmd}: the reply answers the request");
    reply_result(cmd, reply)
}

/// A reply envelope's JSON result or `Error` payload.
pub fn reply_result(
    cmd: &str,
    reply: Envelope,
) -> Result<serde_json::Value, hut_proto::envelope::ErrorPayload> {
    match reply.payload {
        Some(Payload::Response(r)) => Ok(serde_json::from_slice(&r.result)
            .unwrap_or_else(|e| panic!("{cmd}: result is not JSON ({e}): {:?}", String::from_utf8_lossy(&r.result)))),
        Some(Payload::Error(e)) => Err(e),
        other => panic!("{cmd}: expected Response or Error, got {other:?}"),
    }
}

/// The repo root of term.hut.
fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

/// Seed the conformance suite's repo (docker/sshd-test/seed-repo.sh, the
/// same tree the sshd fixture and hut-core's suites use) at `dir`.
pub fn seed_repo(dir: &Path) {
    let out = Command::new("/bin/sh")
        .arg(repo_root().join("docker/sshd-test/seed-repo.sh"))
        .arg(dir)
        .output_locked()
        .expect("run seed-repo.sh");
    assert!(out.status.success(), "seed-repo.sh failed: {}", String::from_utf8_lossy(&out.stderr));
}

/// Run a shell snippet in `dir` with a fixed git identity, panicking on
/// failure; returns stdout.
pub fn sh(dir: &Path, script: &str) -> String {
    let out = Command::new("/bin/sh")
        .args(["-c", script])
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@hut.test")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@hut.test")
        .output_locked()
        .expect("spawn sh");
    assert!(out.status.success(), "sh failed: {script}\n{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

// ---------------------------------------------------------------------------
// A client that keeps pushed events (Phase 6)
// ---------------------------------------------------------------------------

/// A pushed event as the client received it.
#[derive(Debug, Clone)]
pub struct Pushed {
    pub name: String,
    pub payload: serde_json::Value,
    /// When it arrived, for the latency bounds.
    pub at: Instant,
}

/// The client end of a session over a real `conch-server proxy`, for the
/// capabilities that push: replies and events arrive interleaved, and this
/// sorts them. Events are accepted (so the next send acknowledges them) and
/// kept until a test takes them. Every hole in the incoming ids is recorded:
/// hut-client reads one as a lost frame and drops the link, so a server that
/// leaves one is broken even if each message arrives.
pub struct Client {
    pub proxy: Proxy,
    pub s: Session,
    pub events: Vec<Pushed>,
    /// Replies that arrived while waiting for something else.
    replies: Vec<Envelope>,
    /// `(expected id, received id)` for every hole in the incoming ids.
    pub gaps: Vec<(u32, u32)>,
    /// The highest id this client stamped, so a flush can take the next.
    last_sent: u32,
}

impl Client {
    /// A fresh `proxy` for `id` (starting its daemon), handshaken.
    pub fn connect(home: &Home, id: &str) -> Self {
        Self::over(Proxy::spawn(home, id, false))
    }

    /// Client `client`'s fresh connect for `id` at attempt `generation`,
    /// handshaken: another device (or the same one again) on the daemon.
    pub fn connect_as(home: &Home, id: &str, client: &str, generation: u64) -> Self {
        Self::over(Proxy::spawn_attempt(home, id, false, Some(generation), Some(client)))
    }

    /// A fresh session over `proxy`, handshaken.
    pub fn over(proxy: Proxy) -> Self {
        let mut c = Self {
            proxy,
            s: Session::new(),
            events: Vec::new(),
            replies: Vec::new(),
            gaps: Vec::new(),
            last_sent: 0,
        };
        let hello = c.send(our_hello());
        let reply = c.wait_reply(hello, WAIT);
        assert!(matches!(reply.payload, Some(Payload::Hello(_))), "expected Hello, got {reply:?}");
        c
    }

    /// Stamp and send; the message's id.
    pub fn send(&mut self, payload: Payload) -> u32 {
        let env = self.s.stamp(payload);
        self.last_sent = env.id;
        self.proxy.link.send(&env);
        env.id
    }

    /// Stamp and write into a proxy that may be gone.
    pub fn send_lossy(&mut self, payload: Payload) -> u32 {
        let env = self.s.stamp(payload);
        self.last_sent = env.id;
        self.proxy.link.send_lossy(&env);
        env.id
    }

    /// The next non-event envelope within `timeout`, keeping every event
    /// that arrives first. Duplicates are dropped.
    fn pump(&mut self, timeout: Duration) -> Option<Envelope> {
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let env = self.proxy.link.recv(left)?;
            let expected = self.s.replay.max_received() + 1;
            if env.id > expected {
                self.gaps.push((expected, env.id));
            }
            if !self.s.accept(&env) {
                continue;
            }
            match env.payload {
                Some(Payload::Event(ev)) => {
                    let payload = serde_json::from_slice(&ev.payload)
                        .unwrap_or_else(|e| panic!("event {} payload is not JSON: {e}", ev.name));
                    self.events.push(Pushed { name: ev.name, payload, at: Instant::now() });
                }
                _ => return Some(env),
            }
        }
    }

    /// The reply to message `to`, failing the test after `timeout`.
    pub fn wait_reply(&mut self, to: u32, timeout: Duration) -> Envelope {
        if let Some(i) = self.replies.iter().position(|e| e.responding_to == Some(to)) {
            return self.replies.remove(i);
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.pump(left) {
                Some(env) if env.responding_to == Some(to) => return env,
                Some(env) => self.replies.push(env),
                None => panic!(
                    "no reply to message {to} within {timeout:?}; stderr: {}",
                    self.proxy.link.side_text()
                ),
            }
        }
    }

    /// Run a command: its JSON result or its `Error` payload.
    pub fn call(
        &mut self,
        cmd: &str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, hut_proto::envelope::ErrorPayload> {
        let id = self.send(request_with(cmd, &args));
        let reply = self.wait_reply(id, WAIT);
        reply_result(cmd, reply)
    }

    pub fn ok(&mut self, cmd: &str, args: serde_json::Value) -> serde_json::Value {
        let shown = args.to_string();
        self.call(cmd, args).unwrap_or_else(|e| panic!("{cmd} {shown} failed: {e:?}"))
    }

    pub fn err(&mut self, cmd: &str, args: serde_json::Value) -> hut_proto::envelope::ErrorPayload {
        let shown = args.to_string();
        match self.call(cmd, args) {
            Ok(v) => panic!("{cmd} {shown} succeeded ({v}) but should have failed"),
            Err(e) => e,
        }
    }

    /// Take the first kept or arriving event matching `pred`, waiting up to
    /// `timeout`.
    pub fn wait_event(&mut self, timeout: Duration, pred: impl Fn(&Pushed) -> bool) -> Option<Pushed> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(i) = self.events.iter().position(&pred) {
                return Some(self.events.remove(i));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            if let Some(env) = self.pump(left.min(Duration::from_millis(20))) {
                self.replies.push(env);
            }
        }
    }

    /// Keep receiving until `quiet` passes with nothing new.
    pub fn settle(&mut self, quiet: Duration) {
        loop {
            let before = self.events.len() + self.replies.len();
            if let Some(env) = self.pump(quiet) {
                self.replies.push(env);
            }
            if self.events.len() + self.replies.len() == before {
                return;
            }
        }
    }

    /// Remove and return every kept event matching `pred`.
    pub fn take_events(&mut self, pred: impl Fn(&Pushed) -> bool) -> Vec<Pushed> {
        let (taken, kept) = std::mem::take(&mut self.events).into_iter().partition(|e| pred(e));
        self.events = kept;
        taken
    }

    /// Drop every kept event and reply.
    pub fn forget(&mut self) {
        self.events.clear();
        self.replies.clear();
    }

    /// Replies that arrived while the client waited for something else.
    pub fn stray_replies(&self) -> &[Envelope] {
        &self.replies
    }

    /// kill -9 the proxy; the daemon lives on.
    pub fn kill_proxy(&mut self) {
        self.proxy.kill9();
    }

    /// Attach a `proxy --reconnect` and run Zed's resync: an unbuffered
    /// `FlushBufferedMessages`, then our unacknowledged messages again. The
    /// server answers the flush with an `Ack` and then resends its own,
    /// which is returned once that resend has been received too (a `Ping`
    /// sent after the flush is answered behind it).
    pub fn reconnect(&mut self, home: &Home, id: &str) -> hut_proto::envelope::Ack {
        self.resume_over(Proxy::spawn(home, id, true))
    }

    /// `reconnect` as client `client`'s attempt `generation`.
    pub fn reconnect_as(&mut self, home: &Home, id: &str, client: &str, generation: u64) -> hut_proto::envelope::Ack {
        self.resume_over(Proxy::spawn_attempt(home, id, true, Some(generation), Some(client)))
    }

    /// Zed's resync over `proxy`, a `--reconnect` one (see `reconnect`).
    pub fn resume_over(&mut self, proxy: Proxy) -> hut_proto::envelope::Ack {
        self.proxy = proxy;
        let flush = self.s.flush_request(self.last_sent + 1);
        self.proxy.link.send(&flush);
        for resend in self.s.replay.flush() {
            self.proxy.link.send(&resend);
        }
        let reply = self.wait_reply(flush.id, WAIT);
        let ack = match reply.payload {
            Some(Payload::Ack(ack)) => ack,
            other => panic!("the flush is answered with Ack, got {other:?}"),
        };
        let barrier = self.send(ping());
        self.wait_reply(barrier, WAIT);
        ack
    }
}

/// The fixture's stub language server (docker/sshd-test/stub-lsp.py).
pub fn stub_lsp() -> PathBuf {
    repo_root().join("docker/sshd-test/stub-lsp.py")
}

/// The fixture's stub `th` (docker/sshd-test/stub-th.sh).
pub fn stub_th() -> PathBuf {
    repo_root().join("docker/sshd-test/stub-th.sh")
}

/// Write an executable script.
pub fn script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}
