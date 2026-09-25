//! T2.10: a panic's record reaches the log file even while another thread is
//! stuck writing to a stalled client (a SIGSTOPped or slow proxy). The
//! crash-loop breaker and "Show server log" both read the panic text from the
//! file, so a stalled stream must never cost the file its record.
//!
//! `ServerLog` is process-wide, so this lives in its own test binary.

use std::io::Write;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use hut_server::log::{Level, ServerLog};

#[test]
fn a_panic_record_reaches_the_file_while_the_stream_is_stalled() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("server-ws.log");
    let log = ServerLog::init(&path).unwrap();

    // A client that never reads: fill its socket buffer so the next stream
    // write blocks until the logger's write timeout.
    let (ours, _client) = UnixStream::pair().unwrap();
    ours.set_nonblocking(true).unwrap();
    let chunk = [b'x'; 4096];
    while (&ours).write(&chunk).is_ok() {}
    ours.set_nonblocking(false).unwrap();
    log.set_stream(Some(ours));

    let stalled = std::thread::spawn(move || log.log(Level::Info, "stuck behind the stalled client"));
    // Let that thread get into its blocked stream write.
    std::thread::sleep(Duration::from_millis(100));

    let start = Instant::now();
    log.log_from_panic("thread 'worker' panicked at src/x.rs:1:1:\nboom");
    let took = start.elapsed();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("panicked") && text.contains("boom"), "panic record in the file after {took:?}:\n{text}");
    stalled.join().unwrap();
}
