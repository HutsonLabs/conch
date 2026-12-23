// The server log: `logs/server-<id>.log`, rotated the way Zed rotates its
// remote server log (`RotatingLogFile` in zed `remote_server/src/server.rs`).
// When the file would pass `LOG_MAX_BYTES` it is renamed to
// `server-<id>.1.log` (replacing any older one) and a new file is started, and
// a log already over the limit is rotated when the daemon opens it. One
// rotated generation is kept, so a host's disk never holds more than twice
// the limit per identifier.
//
// `ServerLog` is the daemon's logger on top of it: every record goes to the
// file and down every connected client's stderr socket too (Zed's
// `MultiWrite`), so each client sees the server's log live. Records logged
// while no client is connected (startup, the gap between proxies) are kept,
// up to `BACKLOG_MAX_BYTES`, and handed to the next client before anything
// live, as Zed's (unbounded) channel hands them over. A
// record is one `<utc time> <LEVEL> <message>` line; a panic's backtrace is
// the only multi-line record.
//
// The file and the stream have separate locks, and the file is written
// first: a stalled client can hold the stream for `STREAM_WRITE_TIMEOUT`,
// but never keeps a record (above all a panic's) out of the file that the
// crash-loop breaker and "Show server log" read.

use std::collections::VecDeque;
use std::fmt::Display;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Size at which the log rotates (Zed: 1 MiB).
pub const LOG_MAX_BYTES: u64 = 1024 * 1024;

/// How long a log write may block on a stalled client (a SIGSTOPped proxy)
/// before the stream is dropped; the file still gets every record.
const STREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(1);

/// How many bytes of records logged with no client connected are kept for
/// the next one; the oldest go first. The file keeps them all.
const BACKLOG_MAX_BYTES: usize = 64 * 1024;

/// How long the panic hook waits for each sink's lock. Longer than
/// `STREAM_WRITE_TIMEOUT`, so a thread blocked on a stalled client has let
/// go by then; bounded, so a panic inside a locked write can't hang the hook.
const PANIC_LOCK_WAIT: Duration = Duration::from_millis(1500);

/// `server-<id>.log` → `server-<id>.1.log`.
pub fn rotated_log_path(path: &Path) -> PathBuf {
    path.with_extension("1.log")
}

/// An append-only log file that rotates itself before exceeding
/// `LOG_MAX_BYTES`.
pub struct RotatingLogFile {
    path: PathBuf,
    file: File,
    size_bytes: u64,
}

impl RotatingLogFile {
    /// Open (creating) the log at `path`, rotating it first if it is already
    /// at or over the limit.
    pub fn open(path: &Path) -> std::io::Result<Self> {
        if std::fs::metadata(path).is_ok_and(|m| m.len() >= LOG_MAX_BYTES) {
            rotate_log_file(path)?;
        }
        let file = open_log_file(path)?;
        let size_bytes = file.metadata()?.len();
        Ok(Self { path: path.to_path_buf(), file, size_bytes })
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        self.file.flush()?;
        rotate_log_file(&self.path)?;
        self.file = open_log_file(&self.path)?;
        self.size_bytes = 0;
        Ok(())
    }
}

impl Write for RotatingLogFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.size_bytes.saturating_add(buf.len() as u64) > LOG_MAX_BYTES {
            self.rotate()?;
        }
        self.file.write_all(buf)?;
        self.size_bytes += buf.len() as u64;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

fn open_log_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

/// Move `path` over its rotated name; either file may be missing.
fn rotate_log_file(path: &Path) -> std::io::Result<()> {
    let rotated = rotated_log_path(path);
    for result in [std::fs::remove_file(&rotated), std::fs::rename(path, &rotated)] {
        match result {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

/// Severity of a log record.
#[derive(Debug, Clone, Copy)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }
}

/// Where records go on the clients' side.
struct StreamSink {
    /// The connected clients' stderr sockets, each under its connection's
    /// key.
    streams: Vec<(u64, UnixStream)>,
    /// Records logged while no stream was connected, oldest first.
    backlog: VecDeque<String>,
    backlog_bytes: usize,
}

impl StreamSink {
    fn write(&mut self, record: &str) {
        if self.streams.is_empty() {
            self.backlog_bytes += record.len();
            self.backlog.push_back(record.to_owned());
            while self.backlog_bytes > BACKLOG_MAX_BYTES {
                let Some(old) = self.backlog.pop_front() else { break };
                self.backlog_bytes -= old.len();
            }
            return;
        }
        // A stream that fails (or stalls past its timeout) is dropped; the
        // others carry on.
        self.streams.retain_mut(|(_, stream)| stream.write_all(record.as_bytes()).is_ok());
    }
}

/// The daemon's process-wide logger: the rotating file plus the clients'
/// stderr sockets, each behind its own lock.
pub struct ServerLog {
    file: Mutex<RotatingLogFile>,
    stream: Mutex<StreamSink>,
}

static SERVER_LOG: OnceLock<ServerLog> = OnceLock::new();

impl ServerLog {
    /// Open the log file and make it the process's logger. Only the first
    /// call installs a logger.
    pub fn init(path: &Path) -> std::io::Result<&'static ServerLog> {
        let file = RotatingLogFile::open(path)?;
        Ok(SERVER_LOG.get_or_init(|| ServerLog {
            file: Mutex::new(file),
            stream: Mutex::new(StreamSink { streams: Vec::new(), backlog: VecDeque::new(), backlog_bytes: 0 }),
        }))
    }

    /// The installed logger, if `init` has run.
    pub fn get() -> Option<&'static ServerLog> {
        SERVER_LOG.get()
    }

    /// Start streaming records to a client's connection `key`, beginning
    /// with the backlog of records logged while none was connected.
    pub fn add_stream(&self, key: u64, mut stream: UnixStream) {
        let mut sink = lock(&self.stream);
        let _ = stream.set_write_timeout(Some(STREAM_WRITE_TIMEOUT));
        let backlog: String = sink.backlog.drain(..).collect();
        sink.backlog_bytes = 0;
        if stream.write_all(backlog.as_bytes()).is_ok() {
            sink.streams.push((key, stream));
        }
    }

    /// Stop streaming to connection `key`.
    pub fn remove_stream(&self, key: u64) {
        lock(&self.stream).streams.retain(|(k, _)| *k != key);
    }

    /// Write one record to both sinks.
    pub fn log(&self, level: Level, message: impl Display) {
        let record = format_record(level, message);
        // Nowhere to report a failing log file; the stream still gets it.
        let _ = lock(&self.file).write_all(record.as_bytes());
        lock(&self.stream).write(&record);
    }

    /// Write a record from the panic hook. The panicking thread may already
    /// hold a lock (or have poisoned it), so this never blocks for long: each
    /// sink it can't lock within `PANIC_LOCK_WAIT` is skipped rather than
    /// deadlocking the hook.
    pub fn log_from_panic(&self, message: impl Display) {
        let record = format_record(Level::Error, message);
        if let Some(mut file) = try_lock_for(&self.file, PANIC_LOCK_WAIT) {
            let _ = file.write_all(record.as_bytes());
        }
        if let Some(mut sink) = try_lock_for(&self.stream, PANIC_LOCK_WAIT) {
            sink.write(&record);
        }
    }
}

fn format_record(level: Level, message: impl Display) -> String {
    format!("{} {} {message}\n", utc_timestamp(SystemTime::now()), level.as_str())
}

/// Lock, ignoring poisoning: a panicked writer leaves nothing half-updated
/// that matters more than the next record.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// `lock`, giving up after `wait`.
fn try_lock_for<T>(m: &Mutex<T>, wait: Duration) -> Option<MutexGuard<'_, T>> {
    let deadline = Instant::now() + wait;
    loop {
        match m.try_lock() {
            Ok(guard) => return Some(guard),
            Err(TryLockError::Poisoned(p)) => return Some(p.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(TryLockError::WouldBlock) => return None,
        }
    }
}

/// Log to the installed `ServerLog`; a no-op before `init`.
pub fn log(level: Level, message: impl Display) {
    if let Some(l) = ServerLog::get() {
        l.log(level, message);
    }
}

/// `2026-09-25T14:03:07.123Z`, without pulling in a date crate.
fn utc_timestamp(t: SystemTime) -> String {
    let since = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Howard Hinnant's days-to-civil conversion.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        since.subsec_millis()
    )
}
