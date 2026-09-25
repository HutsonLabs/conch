// The server log: `logs/server-<id>.log`, rotated the way Zed rotates its
// remote server log (`RotatingLogFile` in zed `remote_server/src/server.rs`).
// When the file would pass `LOG_MAX_BYTES` it is renamed to
// `server-<id>.1.log` (replacing any older one) and a new file is started, and
// a log already over the limit is rotated when the daemon opens it. One
// rotated generation is kept, so a host's disk never holds more than twice
// the limit per identifier.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Size at which the log rotates (Zed: 1 MiB).
pub const LOG_MAX_BYTES: u64 = 1024 * 1024;

/// `server-<id>.log` → `server-<id>.1.log`.
pub fn rotated_log_path(path: &Path) -> PathBuf {
    let _ = path;
    todo!("C2.x: rotated log path")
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
        let _ = path;
        todo!("C2.x: open rotating log")
    }
}

impl Write for RotatingLogFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _ = (buf, &self.path, &self.file, self.size_bytes);
        todo!("C2.x: rotating write")
    }

    fn flush(&mut self) -> std::io::Result<()> {
        todo!("C2.x: rotating flush")
    }
}
