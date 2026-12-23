// The app's own log: `<logs>/app.log` (crash.rs's `<logs>`:
// `~/Library/Logs/Conch` on macOS, `~/.local/share/term-hut/logs` on
// Linux), kept to about 5 MB × 3 files (#17).
//
// conch-server logs its side of every remote workspace (`server-<id>.log` on the
// host), but the app logged nothing of its own: a workspace that wedged until
// the user quit left no trace of what the client was waiting on. Now every
// `tracing` event at `info` and up lands here: hut-client's (link state,
// each connect attempt fresh or `--reconnect`, the proxy's exit code, the
// flush result, heartbeat misses, request timeouts), the remote sessions'
// (state transitions with their error, remedies, wake and network-change
// events and what they started or why they didn't), the SSH pool's (dial,
// evict, drop), and the `log` records of the crates that use `log` instead
// (russh, tauri).
//
// `CONCH_LOG` (or `RUST_LOG`) overrides the filter, in `EnvFilter`'s
// syntax: `CONCH_LOG=debug,russh=info`. `TERM_HUT_LOG`, its name through
// 26.12.15, still works (hut_core::env).
//
// "Copy diagnostics" appends the lines about its host ([`tail_matching`]),
// so a bug report carries the app's half of the story with the doctor's.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use tracing_subscriber::EnvFilter;

/// The log's file name in `<logs>`.
const APP_LOG: &str = "app.log";

/// Past this, `app.log` is rotated to `app.log.1`.
const MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Files kept: `app.log`, `app.log.1`, `app.log.2`.
const KEEP: usize = 3;

/// The filter override (then `RUST_LOG`), and the default without one.
const FILTER_ENV: &str = hut_core::env::LOG;
const DEFAULT_FILTER: &str = "info";

/// Where the log is being written, once `init` set it up.
static PATH: OnceLock<PathBuf> = OnceLock::new();

/// Install the app's `tracing` subscriber, writing to `<logs>/app.log`, and
/// route `log` records into it. Once, early in `run`; nothing on a phone
/// (no `<logs>`), and nothing if the file can't be opened (the app runs
/// without its log rather than not at all).
pub fn init() {
    let Some(dir) = crate::crash::logs_dir() else { return };
    let path = dir.join(APP_LOG);
    let file = match Rotating::open(path.clone(), MAX_BYTES, KEEP) {
        Ok(file) => file,
        Err(e) => {
            eprintln!("Conch: no app log at {}: {e}", path.display());
            return;
        }
    };
    let ours = hut_core::env::var(FILTER_ENV);
    let custom = ours.is_some() || std::env::var_os("RUST_LOG").is_some();
    let filter = ours
        .ok_or(())
        .and_then(|f| EnvFilter::try_new(f).map_err(|_| ()))
        .or_else(|_| EnvFilter::try_from_default_env())
        .unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER));
    let subscriber = tracing_subscriber::fmt()
        .with_writer(Mutex::new(file))
        .with_ansi(false)
        .with_env_filter(filter)
        .finish();
    if tracing::subscriber::set_global_default(subscriber).is_err() {
        return;
    }
    let _ = PATH.set(path);
    // `log` records at `info` and up, unless a custom filter may want
    // more: a `log::debug!` that is filtered out anyway costs nothing then.
    let level = if custom { tracing_log::log::LevelFilter::Trace } else { tracing_log::log::LevelFilter::Info };
    let _ = tracing_log::LogTracer::builder().with_max_level(level).init();
    tracing::info!(version = env!("CARGO_PKG_VERSION"), pid = std::process::id(), "Conch started");
}

/// The last `n` lines of the app log naming any of `fields` (`host=box`,
/// `workspace=abc1234`: a `key=value` as `tracing` writes it, matched as a
/// whole value, so `host=box` is not `host=box2`), oldest first, across the
/// current file and the one before it. Empty without a log.
pub fn tail_matching(fields: &[String], n: usize) -> Vec<String> {
    match PATH.get() {
        Some(path) => tail_in(path, fields, n),
        None => Vec::new(),
    }
}

fn tail_in(path: &Path, fields: &[String], n: usize) -> Vec<String> {
    let mut lines = std::collections::VecDeque::with_capacity(n + 1);
    for file in [rotated(path, 1), path.to_path_buf()] {
        let Ok(file) = File::open(&file) else { continue };
        for line in BufReader::new(file).lines().map_while(Result::ok) {
            if fields.iter().any(|field| has_field(&line, field)) {
                lines.push_back(line);
                if lines.len() > n {
                    lines.pop_front();
                }
            }
        }
    }
    lines.into()
}

/// Whether `line` holds `field` as a whole `key=value`: not followed by
/// more of a value.
fn has_field(line: &str, field: &str) -> bool {
    line.match_indices(field).any(|(at, _)| {
        let before = line[..at].chars().next_back();
        let after = line[at + field.len()..].chars().next();
        !before.is_some_and(|c| c.is_alphanumeric() || c == '_')
            && !after.is_some_and(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '@'))
    })
}

/// `app.log.<k>`.
fn rotated(path: &Path, k: usize) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{k}"));
    PathBuf::from(name)
}

/// A file that rotates once it would grow past `max`: `app.log` becomes
/// `app.log.1`, which becomes `app.log.2`, and so on to `keep` files. Each
/// `tracing` event is one write, so no line is split across two files.
struct Rotating {
    path: PathBuf,
    max: u64,
    keep: usize,
    file: File,
    len: u64,
}

impl Rotating {
    fn open(path: PathBuf, max: u64, keep: usize) -> std::io::Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let len = file.metadata()?.len();
        Ok(Self { path, max, keep, file, len })
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        for k in (1..self.keep).rev() {
            let from = if k == 1 { self.path.clone() } else { rotated(&self.path, k - 1) };
            if from.exists() {
                std::fs::rename(&from, rotated(&self.path, k))?;
            }
        }
        if self.keep <= 1 {
            let _ = std::fs::remove_file(&self.path);
        }
        self.file = OpenOptions::new().create(true).append(true).open(&self.path)?;
        self.len = 0;
        Ok(())
    }
}

impl Write for Rotating {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.len > 0 && self.len + buf.len() as u64 > self.max {
            // A failed rotation keeps writing to the file it has: a log
            // that grows is better than one that stops.
            let _ = self.rotate();
        }
        let n = self.file.write(buf)?;
        self.len += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-applog-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_log_rotates_past_its_size_and_keeps_three_files() {
        let dir = dir("rotate");
        let path = dir.join(APP_LOG);
        let mut log = Rotating::open(path.clone(), 100, 3).unwrap();
        for i in 0..20 {
            log.write_all(format!("line {i:02} {}\n", "x".repeat(30)).as_bytes()).unwrap();
        }
        let mut names: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["app.log", "app.log.1", "app.log.2"]);
        for name in &names {
            let len = std::fs::metadata(dir.join(name)).unwrap().len();
            assert!(len <= 100, "{name}: {len}");
        }
        let newest = std::fs::read_to_string(&path).unwrap();
        assert!(newest.ends_with(&format!("line 19 {}\n", "x".repeat(30))), "{newest}");
        // Every line whole, in one file.
        for name in &names {
            let text = std::fs::read_to_string(dir.join(name)).unwrap();
            assert!(text.lines().all(|l| l.starts_with("line ") && l.len() == 38), "{text}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_hosts_lines_are_its_own_newest_last_across_the_rotation() {
        let dir = dir("tail");
        let path = dir.join(APP_LOG);
        std::fs::write(
            rotated(&path, 1),
            "t1 INFO first connect host=box attempt=1\nt2 INFO first connect host=box2\nt3 WARN link ended workspace=abc1234 reason=Heartbeat\n",
        )
        .unwrap();
        std::fs::write(&path, "t4 INFO ssh: dialed host=box key=me@box:22\nt5 INFO other host=boxer\nt6 INFO state host=box state=\"connected\"\n").unwrap();
        let fields = ["host=box".to_string(), "workspace=abc1234".to_string()];
        let lines = tail_in(&path, &fields, 200);
        let at: Vec<&str> = lines.iter().map(|l| &l[..2]).collect();
        assert_eq!(at, ["t1", "t3", "t4", "t6"], "{lines:?}");
        assert_eq!(tail_in(&path, &fields, 2).iter().map(|l| &l[..2]).collect::<Vec<_>>(), ["t4", "t6"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
