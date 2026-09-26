// lsp_install: language-server discovery and auto-install on the host that
// will run the servers, ported from src-tauri/src/lsp_install.rs for
// hut-server (the app's own copy still serves its local and SSH
// workspaces; until it moves here a fix to one belongs in both).
//
// - `workspace_langs(root)` → { exts: { "py": 12, … }, truncated }: the
//   extension tally the frontend turns into "this workspace needs pyright"
//   (ui/src/lspAutoInstall.js). `git ls-files` first (fast, gitignore-aware);
//   outside a repo an `ignore` walk capped at WALK_CAP. Both skip the dirs
//   nobody wants counted (node_modules, target, .git, vendor).
// - `probe(names)` → one bool per name: would it launch here.
// - `Installs::start(id, server, command)` runs one install command in the
//   host's login shell (`"$SHELL" -lc`, as the app's SSH arm does, so the
//   host's brew and bun dirs are on PATH) and streams it as `lsp://install`
//   events: `{ id, server, state: "running", line }` throttled to ten a
//   second (the pending line is the latest, so a final "Error: …" is never
//   lost), then `{ id, server, state: "done" | "failed", code, detail }`.
//   A duplicate id is refused, and so is a second install while one runs
//   (brew holds a lock; two would fight over it). `cancel` kills the
//   install's process group, and its final event says "cancelled".

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::git::run;
use crate::{lsp, CoreError, EventSink};

/// Directory names never worth counting: dependency trees, build output,
/// git's own store, vendored copies.
pub const SKIP_DIRS: &[&str] = &["node_modules", "target", ".git", "vendor"];

/// The non-git walk's ceiling.
pub const WALK_CAP: usize = 20_000;

/// At most ten output lines a second reach the frontend.
const THROTTLE_GAP: Duration = Duration::from_millis(100);

/// The one event name.
const EVENT: &str = "lsp://install";

// --- the tally ---------------------------------------------------------------------

/// Extension → file count over `paths` (root-relative, '/'-separated),
/// skipping anything under a SKIP_DIRS component and names with no
/// extension (a leading dot is not one).
pub fn tally_exts<'a>(paths: impl IntoIterator<Item = &'a str>) -> BTreeMap<String, usize> {
    let mut out = BTreeMap::new();
    for p in paths {
        let parts: Vec<&str> = p.split('/').collect();
        let Some((name, dirs)) = parts.split_last() else { continue };
        if name.is_empty() || dirs.iter().any(|d| SKIP_DIRS.contains(d)) {
            continue;
        }
        let ext = match name.rfind('.') {
            Some(i) if i > 0 && i + 1 < name.len() => name[i + 1..].to_ascii_lowercase(),
            _ => continue,
        };
        *out.entry(ext).or_insert(0) += 1;
    }
    out
}

/// The extension tally for the workspace at `root`.
pub fn workspace_langs(root: &Path) -> Value {
    // --others --exclude-standard: untracked-but-not-ignored files count
    // too, so a fresh project reads as what it is. A non-repo falls through
    // to the walk.
    if let Ok(o) = run(root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"]) {
        if o.success {
            return json!({ "exts": tally_exts(o.stdout.split('\0')), "truncated": false });
        }
    }
    let mut paths: Vec<String> = Vec::new();
    let mut truncated = false;
    let walker = ignore::WalkBuilder::new(root)
        .require_git(false)
        .filter_entry(|e| {
            let is_dir = e.file_type().is_some_and(|t| t.is_dir());
            !(is_dir && SKIP_DIRS.contains(&e.file_name().to_str().unwrap_or("")))
        })
        .build();
    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if paths.len() >= WALK_CAP {
            truncated = true;
            break;
        }
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        paths.push(rel.to_string_lossy().into_owned());
    }
    json!({ "exts": tally_exts(paths.iter().map(String::as_str)), "truncated": truncated })
}

/// One bool per name: would it launch here (see [`lsp::probe`]).
pub fn probe(names: &[String]) -> Vec<bool> {
    names.iter().map(|n| lsp::probe(n)).collect()
}

// --- running an install ------------------------------------------------------------------

/// The `lsp://install` payloads.
enum InstallState<'a> {
    Running { line: &'a str },
    Done,
    Failed { code: Option<i32>, detail: Option<&'a str> },
}

fn install_event(id: &str, server: &str, state: InstallState) -> Value {
    match state {
        InstallState::Running { line } => json!({ "id": id, "server": server, "state": "running", "line": line }),
        InstallState::Done => json!({ "id": id, "server": server, "state": "done", "code": 0, "detail": null }),
        InstallState::Failed { code, detail } => {
            json!({ "id": id, "server": server, "state": "failed", "code": code, "detail": detail })
        }
    }
}

/// At most one line per `gap`; a line arriving inside the gap waits as the
/// pending one (replacing any earlier), so the latest line always gets out.
struct LineThrottle {
    gap: Duration,
    last: Option<Instant>,
    pending: Option<String>,
}

impl LineThrottle {
    fn new(gap: Duration) -> Self {
        Self { gap, last: None, pending: None }
    }

    fn open(&self, now: Instant) -> bool {
        self.last.is_none_or(|l| now.duration_since(l) >= self.gap)
    }

    fn push(&mut self, line: String, now: Instant) -> Option<String> {
        if self.open(now) {
            self.last = Some(now);
            self.pending = None;
            Some(line)
        } else {
            self.pending = Some(line);
            None
        }
    }

    /// The pending line, once the gap has passed.
    fn due(&mut self, now: Instant) -> Option<String> {
        if self.pending.is_some() && self.open(now) {
            self.last = Some(now);
            self.pending.take()
        } else {
            None
        }
    }

    /// Whatever is pending, unconditionally (the command is over).
    fn flush(&mut self) -> Option<String> {
        self.pending.take()
    }
}

/// One install in flight.
struct Running {
    cancelled: bool,
    /// The install's process group, killed whole on cancel.
    pgid: Option<i32>,
}

/// The installs in flight on this host, by id, reporting to one sink.
pub struct Installs {
    sink: Arc<dyn EventSink>,
    running: Arc<Mutex<HashMap<String, Running>>>,
}

impl Installs {
    pub fn new(sink: Arc<dyn EventSink>) -> Installs {
        Installs { sink, running: Arc::default() }
    }

    /// Run `command` in the host's login shell as install `id` of `server`,
    /// streaming it as `lsp://install` events; returns once it has started.
    pub fn start(&self, id: &str, server: &str, command: &str) -> Result<(), CoreError> {
        {
            let mut g = self.running.lock().unwrap();
            if g.contains_key(id) {
                return Err(CoreError::Refused(format!("install {id} is already running")));
            }
            if !g.is_empty() {
                return Err(CoreError::Refused("an install is already running on this host".into()));
            }
            g.insert(id.to_string(), Running { cancelled: false, pgid: None });
        }
        let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let spawned = Command::new(&shell)
            .arg("-lc")
            .arg(command)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Homebrew's installer prompts for Return unless told not to.
            .env("NONINTERACTIVE", "1")
            .env("HOMEBREW_NO_ENV_HINTS", "1")
            .process_group(0)
            .spawn();
        let mut child = match spawned {
            Ok(c) => c,
            Err(e) => {
                self.running.lock().unwrap().remove(id);
                return Err(CoreError::Process(format!("{shell}: {e}")));
            }
        };
        if let Some(r) = self.running.lock().unwrap().get_mut(id) {
            let pgid = child.id() as i32;
            r.pgid = Some(pgid);
            // A cancel that came while the spawn was under way found no
            // group to kill; it is killed now, before any of it runs long.
            if r.cancelled {
                unsafe { libc::kill(-pgid, libc::SIGTERM) };
            }
        }

        let (tx, rx) = mpsc::channel::<String>();
        let mut readers = Vec::new();
        let out = child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>);
        let err = child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>);
        for pipe in [out, err].into_iter().flatten() {
            let tx = tx.clone();
            readers.push(std::thread::spawn(move || {
                for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                    let _ = tx.send(line);
                }
            }));
        }
        drop(tx);

        let (sink, running) = (self.sink.clone(), self.running.clone());
        let (id, server) = (id.to_string(), server.to_string());
        std::thread::spawn(move || {
            let last = pump_lines(&rx, &id, &server, sink.as_ref());
            for r in readers {
                let _ = r.join();
            }
            let code = child.wait().ok().and_then(|s| s.code());
            let cancelled = running.lock().unwrap().remove(&id).is_some_and(|r| r.cancelled);
            let state = if cancelled {
                InstallState::Failed { code, detail: Some("cancelled") }
            } else if code == Some(0) {
                InstallState::Done
            } else {
                InstallState::Failed { code, detail: last.as_deref() }
            };
            sink.emit(EVENT, install_event(&id, &server, state));
        });
        Ok(())
    }

    /// Kill install `id` (its whole process group); false when there is
    /// none by that id.
    pub fn cancel(&self, id: &str) -> bool {
        let mut g = self.running.lock().unwrap();
        let Some(r) = g.get_mut(id) else { return false };
        r.cancelled = true;
        if let Some(pgid) = r.pgid {
            unsafe { libc::kill(-pgid, libc::SIGTERM) };
        }
        true
    }
}

/// Drain `rx` through the throttle into `sink` until the readers hang up;
/// the last line seen (throttled or not) is the failure detail.
fn pump_lines(rx: &mpsc::Receiver<String>, id: &str, server: &str, sink: &dyn EventSink) -> Option<String> {
    let mut throttle = LineThrottle::new(THROTTLE_GAP);
    let mut last: Option<String> = None;
    let emit = |line: &str| sink.emit(EVENT, install_event(id, server, InstallState::Running { line }));
    loop {
        match rx.recv_timeout(THROTTLE_GAP) {
            Ok(line) => {
                if line.trim().is_empty() {
                    continue;
                }
                last = Some(line.clone());
                if let Some(l) = throttle.push(line, Instant::now()) {
                    emit(&l);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(l) = throttle.due(Instant::now()) {
                    emit(&l);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if let Some(l) = throttle.flush() {
        emit(&l);
    }
    last
}
