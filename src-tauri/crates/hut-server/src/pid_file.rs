// The daemon's pid file, and how anyone else tells whether a daemon is alive.
//
// Zed writes its pid to `server.pid` and treats "a process with that pid
// exists" as "the daemon is running", killing it on a fresh connect. After a
// crash and pid reuse that is some unrelated process, which Zed would then
// kill. We deviate, pending the coordinator's sign-off (it is not yet in the
// plan's "Deviations from Zed" table): the daemon holds an exclusive `flock`
// on its pid file for its whole life, and the file only counts while that
// lock is held. The kernel drops the lock the
// moment the daemon dies, however it dies, so a leftover pid file is always
// recognisable as stale, a second daemon for the same file is refused, and a
// proxy only ever kills the process that really is this identifier's daemon.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, Instant};

/// How long `acquire` retries a held lock: long enough to ride out a proxy's
/// momentary probe, short enough that a second daemon fails fast.
const ACQUIRE_WAIT: Duration = Duration::from_millis(200);

/// How long a reader waits for a freshly locked file to get its pid.
const PID_WRITE_WAIT: Duration = Duration::from_millis(500);

/// A pid file this process owns; the lock lasts as long as the value.
pub struct PidLock {
    file: File,
}

impl PidLock {
    /// Lock `path` and record our pid in it. `Ok(None)` means another live
    /// daemon holds it, in which case the file is left untouched.
    ///
    /// The pid goes in at once, over whatever a dead predecessor left, and
    /// only then is the tail cut: a file that is locked but empty can't be
    /// told apart from one whose daemon is about to write, so a reader waits
    /// on it and then gives up, and a fresh connect couldn't kill a daemon
    /// that stalled there (say on a hung NFS mount while removing its stale
    /// sockets). A reader that catches the moment between the write and the
    /// cut sees our pid, its newline, and the old tail, which doesn't parse,
    /// so it reads again rather than taking a wrong pid.
    pub fn acquire(path: &Path) -> std::io::Result<Option<PidLock>> {
        let deadline = Instant::now() + ACQUIRE_WAIT;
        loop {
            let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
            if flock(&file, libc::LOCK_EX | libc::LOCK_NB) {
                // A proxy may have unlinked this (stale) file between our open
                // and our lock; a lock on an unlinked inode guards nothing.
                if !same_file(&file, path) {
                    continue;
                }
                let mut lock = PidLock { file };
                lock.record_pid()?;
                return Ok(Some(lock));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Write our pid (and a newline, which keeps a longer old pid's tail
    /// from parsing) over the start of the file, then cut what is left.
    fn record_pid(&mut self) -> std::io::Result<()> {
        self.record("")
    }

    /// Rewrite the file as our pid's line followed by `rest` (a holder's
    /// record, for listers that don't connect). `holder` reads only the
    /// first line; a reader catching the rewrite half done sees our pid
    /// line and a torn `rest`, which it must retry.
    pub fn record(&mut self, rest: &str) -> std::io::Result<()> {
        self.file.rewind()?;
        write!(self.file, "{}\n{rest}", std::process::id())?;
        self.file.flush()?;
        let len = self.file.stream_position()?;
        self.file.set_len(len)
    }
}

/// The pid of the live daemon holding `path`, or `None` if no daemon holds
/// it (the file is missing, or stale).
pub fn holder(path: &Path) -> std::io::Result<Option<u32>> {
    probe(path, false)
}

/// `holder`, but a stale pid file is removed (Zed's `check_pid_file`).
pub fn clear_stale(path: &Path) -> std::io::Result<Option<u32>> {
    probe(path, true)
}

fn probe(path: &Path, remove_stale: bool) -> std::io::Result<Option<u32>> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    // A shared lock succeeds exactly when no daemon holds the exclusive one.
    if flock(&file, libc::LOCK_SH | libc::LOCK_NB) {
        if remove_stale && same_file(&file, path) {
            std::fs::remove_file(path)?;
        }
        return Ok(None);
    }
    // Held: the daemon writes its pid as it locks (an older build wrote it
    // a moment later), so a missing or half-replaced one is worth a wait.
    let deadline = Instant::now() + PID_WRITE_WAIT;
    loop {
        let mut text = String::new();
        file.rewind()?;
        file.read_to_string(&mut text)?;
        if let Some(pid) = parse_pid(&text) {
            return Ok(Some(pid));
        }
        if Instant::now() >= deadline {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{} is locked but holds no pid", path.display()),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The pid a locked file names: the whole (trimmed) text, as a daemon
/// writes it, or the first line when more follows it (a holder's record).
fn parse_pid(text: &str) -> Option<u32> {
    text.trim().parse().ok().or_else(|| text.split_once('\n')?.0.parse().ok())
}

pub(crate) fn flock(file: &File, op: libc::c_int) -> bool {
    unsafe { libc::flock(file.as_raw_fd(), op) == 0 }
}

/// Whether `path` still names the inode `file` has open.
pub(crate) fn same_file(file: &File, path: &Path) -> bool {
    match (file.metadata(), std::fs::metadata(path)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}
