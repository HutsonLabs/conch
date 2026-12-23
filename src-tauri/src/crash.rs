// Panics, written down and kept off the main thread's AppKit frames.
//
// A GUI launch has no terminal, so a panic's message went to a stderr nobody
// reads: the crash report showed only `panic_cannot_unwind` under tao's
// `send_event`, with the cause gone. The hook below appends every panic, on
// any thread, to `<logs>/panic.log` (the same `<logs>` as conch-server's
// `server-<id>.log`; on a phone `<HOME>/logs`, see `panic_dir`) before the
// default hook prints it as before.
//
// `guard` is for the callbacks AppKit calls into (the run loop's event
// handler, menu picks, the global shortcut, window events, deep links). A
// panic there can't unwind through the Objective-C frames above it, so Rust
// aborts the whole app — every tab and shell with it. Caught, it is logged and
// that one event is dropped. A panic on a tokio worker or a plain thread
// already only ends that task or thread; the hook is what makes it visible.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The file panics go to.
const PANIC_LOG: &str = "panic.log";

/// Install the panic hook. Once, first thing in `run`.
pub fn install_hook() {
    let Some(dir) = panic_dir() else { return };
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let message = info.payload_as_str().unwrap_or("Box<dyn Any>");
        let location = info.location().map_or_else(|| "<unknown>".to_owned(), |l| l.to_string());
        let backtrace = std::backtrace::Backtrace::force_capture();
        let entry = format_entry(
            SystemTime::now(),
            thread.name().unwrap_or("<unnamed>"),
            &location,
            message,
            &backtrace.to_string(),
        );
        let _ = append(&dir, &entry);
        default(info);
    }));
}

/// Run an AppKit-called callback; a panic in it is dropped (the hook has
/// logged it) instead of aborting the app. `what` names the callback in the
/// one stderr line left behind.
pub fn guard<R>(what: &str, f: impl FnOnce() -> R) -> Option<R> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => Some(r),
        Err(_) => {
            eprintln!("Conch: {what} panicked; the event was dropped (see {PANIC_LOG})");
            None
        }
    }
}

/// `<logs>`: `~/Library/Logs/Conch` on macOS (through 26.12.15
/// `~/Library/Logs/term-hut`, left alone), `<data>/logs` elsewhere
/// (conch-server's paths::logs_dir). None on a phone, which has no logs to read.
pub(crate) fn logs_dir() -> Option<PathBuf> {
    if cfg!(mobile) {
        return None;
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(target_os = "macos") {
        return Some(home.join("Library/Logs/Conch"));
    }
    let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share"));
    Some(data.join("term-hut/logs"))
}

/// Where `panic.log` goes: `<logs>` on a desktop; on a phone, which has no
/// `<logs>`, `<HOME>/logs` — HOME being the app's private home in its
/// container's Application Support (lib.rs adopt_ios_home), so a crash on
/// the phone still leaves its cause behind for the next launch, a sysdiagnose
/// or the Files-app container view to show.
fn panic_dir() -> Option<PathBuf> {
    if cfg!(mobile) {
        return mobile_panic_dir(std::env::var_os("HOME").map(PathBuf::from));
    }
    logs_dir()
}

fn mobile_panic_dir(home: Option<PathBuf>) -> Option<PathBuf> {
    home.filter(|h| !h.as_os_str().is_empty()).map(|h| h.join("logs"))
}

fn append(dir: &Path, entry: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(PANIC_LOG))?;
    f.write_all(entry.as_bytes())
}

/// One panic, as the log holds it: conch-server's text (thread, location,
/// message, backtrace) under a UTC timestamp and this build's version.
fn format_entry(at: SystemTime, thread: &str, location: &str, message: &str, backtrace: &str) -> String {
    format!(
        "{} Conch {} pid {}\nthread '{thread}' panicked at {location}:\n{message}\n{backtrace}\n\n",
        utc(at),
        env!("CARGO_PKG_VERSION"),
        std::process::id(),
    )
}

/// `2026-10-17T04:45:54Z`.
pub(crate) fn utc(at: SystemTime) -> String {
    let secs = at.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Howard Hinnant's civil_from_days.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// The app's log dir is the server's (`server-<id>.log` beside
    /// `app.log`), and on the Mac it carries the name: ~/Library/Logs/Conch.
    #[test]
    fn the_app_logs_where_the_server_does() {
        let ours = logs_dir().unwrap();
        assert_eq!(ours, conch_server::paths::logs_dir(&conch_server::paths::PathEnv::from_process()));
        if cfg!(target_os = "macos") {
            assert!(ours.ends_with("Library/Logs/Conch"), "{}", ours.display());
        }
    }

    #[test]
    fn a_phone_logs_panics_under_its_private_home() {
        let home = PathBuf::from("/var/mobile/Containers/Data/Application/X/Library/Application Support/home");
        assert_eq!(mobile_panic_dir(Some(home.clone())), Some(home.join("logs")));
        assert_eq!(mobile_panic_dir(Some(PathBuf::new())), None);
        assert_eq!(mobile_panic_dir(None), None);
    }

    #[test]
    fn guard_passes_a_result_through() {
        assert_eq!(guard("test", || 7), Some(7));
    }

    #[test]
    fn guard_drops_a_panic_instead_of_unwinding() {
        let got: Option<()> = guard("test", || panic!("boom"));
        assert_eq!(got, None);
    }

    #[test]
    fn a_poisoned_lock_in_a_guarded_callback_is_dropped_too() {
        let m = std::sync::Arc::new(std::sync::Mutex::new(0));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("poison");
        })
        .join();
        assert_eq!(guard("test", || *m.lock().unwrap()), None);
    }

    #[test]
    fn utc_formats_the_crash_moment() {
        let at = UNIX_EPOCH + Duration::from_secs(1_792_212_354);
        assert_eq!(utc(at), "2026-10-17T04:45:54Z");
        assert_eq!(utc(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        assert_eq!(utc(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn entries_append_with_thread_location_and_message() {
        let dir = std::env::temp_dir().join(format!("termhut-crash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let one = format_entry(UNIX_EPOCH, "main", "src/lib.rs:1:1", "first", "bt");
        let two = format_entry(UNIX_EPOCH, "tokio-rt-worker", "src/ssh.rs:2:2", "second", "bt");
        append(&dir, &one).unwrap();
        append(&dir, &two).unwrap();
        let log = std::fs::read_to_string(dir.join(PANIC_LOG)).unwrap();
        assert!(log.contains("thread 'main' panicked at src/lib.rs:1:1:\nfirst\n"));
        assert!(log.contains("thread 'tokio-rt-worker' panicked at src/ssh.rs:2:2:\nsecond\n"));
        assert!(log.find("first") < log.find("second"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
