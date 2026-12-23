// A fake holder that speaks protocol v1, for testing clients (`conch-server
// attach`, the daemon's holder connections, the app's pane transport) before
// and beside the real `conch-server hold`. Built with the `fake` feature.
//
// Two layers:
// - `FakeHolder`, a plain state machine: feed it a `Request`, get back the
//   `Reply` frames a holder sends; `output` and `exit` play the shell's side.
//   It keeps a bounded output buffer numbered by `seq`, so `Attach` replays,
//   reports `Gap`s, and pushes live output exactly as v1 describes.
// - `serve`, which puts a `FakeHolder` on a Unix socket and runs a script of
//   `Step`s against it on its own thread: wait for a request, print some
//   output, sleep, exit. The newest connection wins, the older one is hung
//   up; after `Exit` it sends `Exited`, hangs up and removes the socket.
//
// It does not run a shell or keep a real screen: `Snapshot`'s `screen_vt`
// is whatever `with_screen` set, and `tail` is the buffered output.

use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::{agree, Info, Reply, Request, HOLD_PROTO};

/// The fake hangs up: a request before `Hello`, or a `Hello` with no version
/// in common.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// The holder's state, minus any socket.
#[derive(Debug, Clone)]
pub struct FakeHolder {
    info: Info,
    screen_vt: Vec<u8>,
    echo: bool,
    capacity: usize,
    /// The newest output, at most `capacity` bytes; `buf[0]` is at `start`.
    buf: VecDeque<u8>,
    start: u64,
    received: Vec<Request>,
    /// Per connection: has it said `Hello`, has it attached.
    greeted: bool,
    attached: bool,
}

impl FakeHolder {
    /// A holder reporting `info` (its `cols`/`rows` are the initial size and
    /// its `exited` is ignored) with nothing printed yet, a 1 MiB buffer and
    /// no echo.
    pub fn new(info: Info) -> Self {
        Self {
            info: Info { exited: None, ..info },
            screen_vt: Vec::new(),
            echo: false,
            capacity: 1024 * 1024,
            buf: VecDeque::new(),
            start: 0,
            received: Vec::new(),
            greeted: false,
            attached: false,
        }
    }

    /// Keep only the newest `bytes` of output; older output becomes a `Gap`.
    pub fn with_capacity(mut self, bytes: usize) -> Self {
        self.capacity = bytes;
        self.trim();
        self
    }

    /// What `Snapshot` returns as `screen_vt`.
    pub fn with_screen(mut self, screen_vt: &[u8]) -> Self {
        self.screen_vt = screen_vt.to_vec();
        self
    }

    /// Echo every `Write` back as output, like a tty in cooked mode.
    pub fn with_echo(mut self, echo: bool) -> Self {
        self.echo = echo;
        self
    }

    /// Output the shell printed before anyone connected.
    pub fn with_output(mut self, bytes: &[u8]) -> Self {
        self.output(bytes);
        self
    }

    /// The `seq` the next output byte gets.
    pub fn seq(&self) -> u64 {
        self.start + self.buf.len() as u64
    }

    /// Every request handled so far, across connections, in order.
    pub fn received(&self) -> &[Request] {
        &self.received
    }

    /// A new connection: it has to say `Hello` and attach again.
    pub fn connect(&mut self) {
        self.greeted = false;
        self.attached = false;
    }

    /// Answer one request.
    pub fn handle(&mut self, req: &Request) -> Result<Vec<Reply>, Refused> {
        self.received.push(req.clone());
        if !self.greeted {
            let Request::Hello { proto } = req else { return Err(Refused) };
            let proto = agree(HOLD_PROTO, *proto).ok_or(Refused)?;
            self.greeted = true;
            return Ok(vec![Reply::Hello { proto }]);
        }
        Ok(match req {
            Request::Hello { .. } => return Err(Refused),
            Request::Attach { from_seq } => {
                self.attached = true;
                let mut out = Vec::new();
                let mut from = (*from_seq).min(self.seq());
                if from < self.start {
                    out.push(Reply::Gap { from, to: self.start });
                    from = self.start;
                }
                let skip = (from - self.start) as usize;
                if skip < self.buf.len() {
                    out.push(Reply::Output { seq: from, bytes: self.buf.iter().skip(skip).copied().collect() });
                }
                out.extend(self.info.exited.map(|status| Reply::Exited { status }));
                out
            }
            Request::Write { bytes } if self.echo => self.output(bytes),
            Request::Write { .. } | Request::Signal { .. } => vec![],
            Request::Resize { cols, rows } => {
                self.info.cols = *cols;
                self.info.rows = *rows;
                vec![]
            }
            Request::Snapshot => vec![Reply::Snapshot {
                cols: self.info.cols,
                rows: self.info.rows,
                screen_vt: self.screen_vt.clone(),
                tail: self.buf.iter().copied().collect(),
                seq: self.seq(),
            }],
            Request::Info => vec![Reply::Info(self.info.clone())],
        })
    }

    /// The shell prints `bytes`: buffered, and pushed if a client is attached.
    pub fn output(&mut self, bytes: &[u8]) -> Vec<Reply> {
        let seq = self.seq();
        self.buf.extend(bytes);
        self.trim();
        if self.attached && !bytes.is_empty() {
            vec![Reply::Output { seq, bytes: bytes.to_vec() }]
        } else {
            vec![]
        }
    }

    /// The shell exits with `status`.
    pub fn exit(&mut self, status: i32) -> Vec<Reply> {
        self.info.exited = Some(status);
        if self.attached {
            vec![Reply::Exited { status }]
        } else {
            vec![]
        }
    }

    fn trim(&mut self) {
        let over = self.buf.len().saturating_sub(self.capacity);
        self.buf.drain(..over);
        self.start += over as u64;
    }
}

/// One step of a `serve` script.
pub enum Step {
    /// Wait (up to 10 s, else the script panics) for a request matching the
    /// predicate, received after the one the previous `Await` matched.
    Await(Box<dyn Fn(&Request) -> bool + Send>),
    /// The shell prints these bytes.
    Output(Vec<u8>),
    Sleep(Duration),
    /// The shell exits: `Exited` to the attached client, hang up, stop
    /// listening, remove the socket. Later steps still run.
    Exit(i32),
}

impl Step {
    pub fn await_request(f: impl Fn(&Request) -> bool + Send + 'static) -> Step {
        Step::Await(Box::new(f))
    }
}

#[cfg(unix)]
pub use served::{serve, Served};

#[cfg(unix)]
mod served {
    use std::os::unix::net::{UnixListener, UnixStream};

    use super::*;
    use crate::hold::{read_frame, write_frame, HoldError};

    /// How long an `Await` step waits before failing the script.
    const AWAIT_TIMEOUT: Duration = Duration::from_secs(10);

    struct State {
        holder: FakeHolder,
        /// The current connection and its number.
        conn: Option<(u64, UnixStream)>,
        next_conn: u64,
        stopped: bool,
    }

    type Shared = Arc<(Mutex<State>, Condvar)>;

    fn lock(shared: &Shared) -> MutexGuard<'_, State> {
        shared.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    impl State {
        fn send(&mut self, replies: Vec<Reply>) {
            if let Some((_, s)) = &mut self.conn {
                for r in &replies {
                    if write_frame(s, r).is_err() {
                        break;
                    }
                }
            }
        }

        fn hang_up(&mut self) {
            if let Some((_, s)) = self.conn.take() {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            self.holder.connect();
        }
    }

    /// A fake holder listening on a socket. Dropping it stops it.
    pub struct Served {
        path: PathBuf,
        shared: Shared,
        script: Option<JoinHandle<()>>,
        accept: Option<JoinHandle<()>>,
    }

    /// Listen on `path` (replacing a stale socket there) as `holder`, and
    /// run `script` against it on its own thread.
    pub fn serve(path: impl AsRef<Path>, holder: FakeHolder, script: Vec<Step>) -> io::Result<Served> {
        let path = path.as_ref().to_path_buf();
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path)?;
        let shared: Shared = Arc::new((
            Mutex::new(State { holder, conn: None, next_conn: 0, stopped: false }),
            Condvar::new(),
        ));
        let accept = {
            let shared = shared.clone();
            std::thread::spawn(move || accept_loop(listener, shared))
        };
        let script = {
            let shared = shared.clone();
            let path = path.clone();
            std::thread::spawn(move || run_script(script, &shared, &path))
        };
        Ok(Served { path, shared, script: Some(script), accept: Some(accept) })
    }

    impl Served {
        pub fn path(&self) -> &Path {
            &self.path
        }

        /// Every request the holder has handled, in order.
        pub fn received(&self) -> Vec<Request> {
            lock(&self.shared).holder.received().to_vec()
        }

        /// Wait for the script to finish; a failed script panics here.
        pub fn finish(mut self) {
            if let Some(script) = self.script.take() {
                if let Err(p) = script.join() {
                    std::panic::resume_unwind(p);
                }
            }
        }
    }

    impl Drop for Served {
        fn drop(&mut self) {
            stop(&self.shared, &self.path);
            if let Some(accept) = self.accept.take() {
                let _ = accept.join();
            }
        }
    }

    /// Hang up, stop accepting and remove the socket. Idempotent.
    fn stop(shared: &Shared, path: &Path) {
        let was_stopped = {
            let mut st = lock(shared);
            st.hang_up();
            std::mem::replace(&mut st.stopped, true)
        };
        shared.1.notify_all();
        if !was_stopped {
            // Wake the blocked accept so it sees `stopped`.
            let _ = UnixStream::connect(path);
            let _ = std::fs::remove_file(path);
        }
    }

    fn accept_loop(listener: UnixListener, shared: Shared) {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let mut st = lock(&shared);
            if st.stopped {
                return;
            }
            let Ok(writer) = stream.try_clone() else { continue };
            st.hang_up();
            let id = st.next_conn;
            st.next_conn += 1;
            st.conn = Some((id, writer));
            drop(st);
            let shared = shared.clone();
            std::thread::spawn(move || read_loop(stream, id, &shared));
        }
    }

    fn read_loop(mut stream: UnixStream, id: u64, shared: &Shared) {
        loop {
            let req = match read_frame::<Request>(&mut stream) {
                Ok(Some(req)) => req,
                // A later version's frame: skip it, as a real v1 holder does.
                Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => continue,
                Ok(None) | Err(_) => break,
            };
            let mut st = lock(shared);
            if st.conn.as_ref().map(|c| c.0) != Some(id) {
                return;
            }
            match st.holder.handle(&req) {
                Ok(replies) => st.send(replies),
                Err(Refused) => st.hang_up(),
            }
            drop(st);
            shared.1.notify_all();
        }
        let mut st = lock(shared);
        if st.conn.as_ref().map(|c| c.0) == Some(id) {
            st.hang_up();
        }
    }

    fn run_script(script: Vec<Step>, shared: &Shared, path: &Path) {
        let mut cursor = 0;
        for step in script {
            match step {
                Step::Await(pred) => {
                    let deadline = Instant::now() + AWAIT_TIMEOUT;
                    let mut st = lock(shared);
                    loop {
                        let seen = st.holder.received();
                        if let Some(i) = seen[cursor..].iter().position(&pred) {
                            cursor += i + 1;
                            break;
                        }
                        let left = deadline.saturating_duration_since(Instant::now());
                        assert!(!left.is_zero(), "fake holder: no matching request within {AWAIT_TIMEOUT:?}");
                        st = shared.1.wait_timeout(st, left).unwrap_or_else(|p| p.into_inner()).0;
                    }
                }
                Step::Output(bytes) => {
                    let mut st = lock(shared);
                    let replies = st.holder.output(&bytes);
                    st.send(replies);
                }
                Step::Sleep(d) => std::thread::sleep(d),
                Step::Exit(status) => {
                    {
                        let mut st = lock(shared);
                        let replies = st.holder.exit(status);
                        st.send(replies);
                    }
                    stop(shared, path);
                }
            }
        }
    }
}
