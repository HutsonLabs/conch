//! T2.x: the rotating server log (`conch_server::log`), Zed's `RotatingLogFile`
//! behavior (zed `remote_server/src/server.rs` unit tests, ported).
//!
//! Zed parity: `zed_parity::logs` — "`logs/server-<id>.log`, rotated". The
//! daemon-level half (a real daemon rotating on start, and streaming lines on
//! the stderr socket) is in daemon.rs.

use std::io::Write;
use std::path::{Path, PathBuf};

use conch_server::log::{rotated_log_path, RotatingLogFile, LOG_MAX_BYTES};

mod zed_parity {
    use super::*;

    #[test]
    fn logs() {
        assert_eq!(LOG_MAX_BYTES, 1024 * 1024, "Zed's REMOTE_SERVER_LOG_MAX_BYTES");
        assert_eq!(
            rotated_log_path(Path::new("server-workspace-12.log")),
            PathBuf::from("server-workspace-12.1.log")
        );
    }
}

#[test]
fn opening_rotates_an_existing_oversized_log() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("server-ws.log");
    let rotated = dir.path().join("server-ws.1.log");
    let old = vec![b'x'; LOG_MAX_BYTES as usize];
    std::fs::write(&log, &old).unwrap();

    let _file = RotatingLogFile::open(&log).unwrap();
    assert_eq!(std::fs::read(&rotated).unwrap(), old);
    assert_eq!(std::fs::metadata(&log).unwrap().len(), 0);
}

#[test]
fn opening_appends_to_a_log_under_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("server-ws.log");
    std::fs::write(&log, b"earlier\n").unwrap();

    let mut file = RotatingLogFile::open(&log).unwrap();
    file.write_all(b"later\n").unwrap();
    file.flush().unwrap();
    assert_eq!(std::fs::read(&log).unwrap(), b"earlier\nlater\n");
    assert!(!dir.path().join("server-ws.1.log").exists());
}

#[test]
fn writing_rotates_before_exceeding_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("server-ws.log");
    let rotated = dir.path().join("server-ws.1.log");
    let old = vec![b'x'; LOG_MAX_BYTES as usize - 1];
    std::fs::write(&log, &old).unwrap();

    let mut file = RotatingLogFile::open(&log).unwrap();
    file.write_all(b"yz").unwrap();
    file.flush().unwrap();
    assert_eq!(std::fs::read(&rotated).unwrap(), old);
    assert_eq!(std::fs::read(&log).unwrap(), b"yz");
}

#[test]
fn only_one_rotated_generation_is_kept() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("server-ws.log");
    let rotated = dir.path().join("server-ws.1.log");
    std::fs::write(&rotated, b"oldest").unwrap();
    std::fs::write(&log, vec![b'x'; LOG_MAX_BYTES as usize]).unwrap();

    let _file = RotatingLogFile::open(&log).unwrap();
    assert_eq!(std::fs::read(&rotated).unwrap().len() as u64, LOG_MAX_BYTES, "the older generation is replaced");
    let names: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(names.len(), 2, "{names:?}");
}
