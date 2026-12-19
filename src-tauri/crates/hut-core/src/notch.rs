// notch: Claude Code's permission prompts, answered from term.hut's notch
// (the overlay under the MacBook notch, ui/notch.html) for a session on this
// machine or on an SSH host. The idea is Vibe Notch's
// (github.com/farouqaldori/vibe-notch, Apache-2.0, by Farouq Aldori): a
// `PermissionRequest` hook in ~/.claude/settings.json hands the request to
// the app over a Unix socket and prints the answer the app sends back.
//
// Three parts, all here so the app and hut-server run the same code:
//
// - `Broker`: what the hook talks to. The local app runs one; on an SSH host
//   each hut-server daemon runs one. It binds `~/.conch/notch/<pid>.sock`
//   (or `/tmp/hut-notch-<uid>/` when $HOME is too long for a socket path),
//   pushes `notch://ask` for each request, `notch://gone` when it is settled
//   — here, in the terminal, or by the hook going away — and answers a
//   `decide` by writing the decision back down the hook's connection. A
//   daemon with no client attached answers "ask" at once: nobody would see
//   the notch.
// - `run_hook`: `hut-hook hook`, the hook itself (the app's `th hook` or
//   `hut-server hook`, behind the `~/.term-hut/bin/hut-hook` link). It sends
//   the request to every broker on the host and prints the first allow or
//   deny. Nothing listening, or every broker declining, prints nothing:
//   Claude Code's own dialog decides, as without the hook.
// - `install_hook` / `remove_hook`: the link and the settings entry.
//
// The terminal's dialog is up the whole time the hook runs (checked against
// Claude Code 2.1.311): whichever answers first wins, so a slow notch never
// holds up the session. Answering in the terminal does not end the hook,
// though (Esc does, with SIGTERM), so the hook watches the session's own
// ~/.claude/sessions/<pid>.json: once its status has been "waiting" and is
// something else, the prompt was answered there and the hook leaves with no
// decision, which retires the ask in every notch.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::{CoreError, EventSink};

/// A request is waiting: `{ id, sessionId, cwd, tool, target, description, at }`.
pub const ASK_EVENT: &str = "notch://ask";
/// A request is settled: `{ id, by }`, `by` one of allow, deny, terminal.
pub const GONE_EVENT: &str = "notch://gone";

/// The link the hook command runs, under $HOME. Whoever listens last points
/// it at its own binary: the app's on the Mac, the daemon's on a host. It
/// names the app dir by its old name, which is always it (the dir itself or
/// the link to `~/.conch`, `crate::app_dir`): the entry in
/// ~/.claude/settings.json is shared by every release on the machine, and
/// each recognises it by this path.
pub const HOOK_LINK: &str = ".term-hut/bin/hut-hook";
/// The settings entry's command. `$HOME` rather than a path, so the entry is
/// the same on every host; `|| true` so a missing link (Conch gone) costs
/// a failed exec, never an error in the session.
pub const HOOK_COMMAND: &str = "\"$HOME/.term-hut/bin/hut-hook\" hook 2>/dev/null || true";

/// The hook link in `home`'s app dir: the file HOOK_LINK names.
fn hook_link(home: &Path) -> PathBuf {
    crate::app_dir::under(home).join("bin/hut-hook")
}
/// The hook's timeout in seconds. Generous: the terminal answers in parallel,
/// and the hook leaves on its own once it has.
const HOOK_TIMEOUT_S: u64 = 1800;

/// Longest socket path we bind (macOS allows 104).
const MAX_SOCKET_PATH: usize = 100;
/// How long a hook has to send its request once connected.
const REQUEST_WAIT: Duration = Duration::from_secs(5);
/// How often the hook looks at the session's status.
const WATCH_TICK: Duration = Duration::from_millis(400);
/// A session whose status never says "waiting" in this long is one whose
/// dialog the hook can't see; it stops looking and waits for the brokers.
const WAITING_GRACE: Duration = Duration::from_secs(10);

// --- paths ----------------------------------------------------------------------------

fn uid() -> u32 {
    unsafe { libc::getuid() }
}

/// Where brokers bind, in the order they try: under $HOME, then the
/// short shared fallback.
fn socket_dirs(home: &Path) -> [PathBuf; 2] {
    [crate::app_dir::under(home).join("notch"), PathBuf::from(format!("/tmp/hut-notch-{}", uid()))]
}

/// `dir`, made 0700 if missing. Refused unless it is ours, a real directory
/// and private: the /tmp fallback is a shared place, and a socket someone
/// else planted there must never get a request.
fn private_dir(dir: &Path, create: bool) -> Result<(), CoreError> {
    if create {
        let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir);
    }
    let meta = std::fs::symlink_metadata(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
    if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(CoreError::Refused(format!("{} is not a private directory of ours", dir.display())));
    }
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// --- the broker -----------------------------------------------------------------------

/// The app's (or a daemon's) end of the hooks on its host.
pub struct Broker {
    inner: Arc<Inner>,
}

struct Inner {
    sink: Arc<dyn EventSink>,
    /// Whether anyone would see an ask now.
    live: Box<dyn Fn() -> bool + Send + Sync>,
    /// id → the hook's connection and the ask it made.
    pending: Mutex<HashMap<String, (UnixStream, Value)>>,
    /// The socket bound, once `listen` has.
    bound: Mutex<Option<PathBuf>>,
    seq: AtomicU64,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(path) = self.bound.get_mut().ok().and_then(|b| b.take()) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Broker {
    /// Nothing bound until `listen`. `live` says whether an ask would reach
    /// anyone: always for the app, only while a client is attached for a
    /// daemon.
    pub fn new(sink: Arc<dyn EventSink>, live: impl Fn() -> bool + Send + Sync + 'static) -> Broker {
        Broker {
            inner: Arc::new(Inner {
                sink,
                live: Box::new(live),
                pending: Mutex::new(HashMap::new()),
                bound: Mutex::new(None),
                seq: AtomicU64::new(0),
            }),
        }
    }

    /// Bind the socket if it isn't bound, and return it. Idempotent: the app
    /// calls it for every host each time the notch is switched on or a host
    /// connects.
    pub fn listen(&self, home: &Path) -> Result<PathBuf, CoreError> {
        let mut bound = lock(&self.inner.bound);
        if let Some(path) = bound.as_ref() {
            if path.exists() {
                return Ok(path.clone());
            }
        }
        let name = format!("{}.sock", std::process::id());
        let mut last = CoreError::Io("no socket directory".into());
        for dir in socket_dirs(home) {
            let path = dir.join(&name);
            if path.as_os_str().len() > MAX_SOCKET_PATH {
                continue;
            }
            if let Err(e) = private_dir(&dir, true) {
                last = e;
                continue;
            }
            // A socket left by an earlier process with our pid.
            let _ = std::fs::remove_file(&path);
            match UnixListener::bind(&path) {
                Ok(listener) => {
                    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
                    let weak = Arc::downgrade(&self.inner);
                    std::thread::spawn(move || accept(listener, weak));
                    *bound = Some(path.clone());
                    return Ok(path);
                }
                Err(e) => last = CoreError::Io(format!("binding {}: {e}", path.display())),
            }
        }
        Err(last)
    }

    /// Answer ask `id`. False when it is already settled (answered in the
    /// terminal, or by another window first).
    pub fn decide(&self, id: &str, allow: bool) -> bool {
        let Some((stream, _)) = lock(&self.inner.pending).remove(id) else { return false };
        let behavior = if allow { "allow" } else { "deny" };
        let sent = writeln!(&stream, "{}", json!({ "behavior": behavior })).is_ok();
        let _ = stream.shutdown(std::net::Shutdown::Write);
        self.inner.sink.emit(GONE_EVENT, json!({ "id": id, "by": behavior }));
        sent
    }

    /// The asks still waiting, oldest first: for a notch that opens after
    /// they were pushed.
    pub fn asks(&self) -> Vec<Value> {
        let mut out: Vec<Value> = lock(&self.inner.pending).values().map(|(_, a)| a.clone()).collect();
        out.sort_by_key(|a| a["at"].as_u64().unwrap_or(0));
        out
    }
}

fn accept(listener: UnixListener, inner: Weak<Inner>) {
    for stream in listener.incoming() {
        let Some(inner) = inner.upgrade() else { return };
        let Ok(stream) = stream else { continue };
        std::thread::spawn(move || serve(&inner, stream));
    }
}

/// One hook: read its request, push the ask, then hold the connection until
/// `decide` answers it or the hook goes.
fn serve(inner: &Arc<Inner>, stream: UnixStream) {
    let _ = stream.set_read_timeout(Some(REQUEST_WAIT));
    let mut reader = BufReader::new(&stream);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let Ok(req) = serde_json::from_str::<Value>(&line) else { return };
    if !(inner.live)() {
        let _ = writeln!(&stream, "{}", json!({ "behavior": "ask" }));
        return;
    }
    let id = format!("{}-{}", std::process::id(), inner.seq.fetch_add(1, Ordering::Relaxed));
    let ask = ask_of(&id, &req);
    let Ok(held) = stream.try_clone() else { return };
    lock(&inner.pending).insert(id.clone(), (held, ask.clone()));
    inner.sink.emit(ASK_EVENT, ask);
    // The hook sends nothing more: a read returns only when it has gone.
    let _ = stream.set_read_timeout(None);
    let mut buf = [0u8; 64];
    while matches!((&stream).read(&mut buf), Ok(n) if n > 0) {}
    if lock(&inner.pending).remove(&id).is_some() {
        inner.sink.emit(GONE_EVENT, json!({ "id": id, "by": "terminal" }));
    }
}

/// What the notch shows for a request: the tool and what it acts on, as the
/// Sessions cards describe a pending call (claude_state).
fn ask_of(id: &str, req: &Value) -> Value {
    let s = |k: &str| req.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let input = req.get("tool_input").cloned().unwrap_or(Value::Null);
    let pending = crate::claude_state::describe_call(s("tool_name"), &input);
    json!({
        "id": id,
        "sessionId": s("session_id"),
        "cwd": s("cwd"),
        "tool": pending.tool,
        "target": pending.target,
        "description": input.get("description").and_then(Value::as_str),
        "at": now_ms(),
    })
}

// --- the hook -------------------------------------------------------------------------

/// The hook: `input` is Claude Code's JSON on stdin; the result is what to
/// print, or None for no decision.
pub fn run_hook(home: &Path, input: &str) -> Option<String> {
    let req: Value = serde_json::from_str(input).ok()?;
    if req.get("hook_event_name").and_then(Value::as_str) != Some("PermissionRequest") {
        return None;
    }
    // A question is answered by picking an option, which the notch doesn't
    // offer; the terminal has it.
    if req.get("tool_name").and_then(Value::as_str) == Some("AskUserQuestion") {
        return None;
    }
    let streams = connect_all(home);
    if streams.is_empty() {
        return None;
    }
    let line = format!("{req}\n");
    let (tx, rx) = mpsc::channel::<Option<String>>();
    let mut waiting = 0;
    for s in &streams {
        if (&*s).write_all(line.as_bytes()).is_err() {
            continue;
        }
        let Ok(read) = s.try_clone() else { continue };
        let tx = tx.clone();
        waiting += 1;
        std::thread::spawn(move || {
            let mut answer = String::new();
            let got = BufReader::new(read).read_line(&mut answer).ok().filter(|n| *n > 0);
            let behavior = got.and_then(|_| serde_json::from_str::<Value>(&answer).ok()).and_then(|v| {
                v.get("behavior").and_then(Value::as_str).map(str::to_string)
            });
            let _ = tx.send(behavior);
        });
    }
    drop(tx);
    let mut watch = SessionWatch::find(home);
    let decision = loop {
        if waiting == 0 {
            break None;
        }
        match rx.recv_timeout(WATCH_TICK) {
            Ok(Some(b)) if b == "allow" || b == "deny" => break Some(b),
            Ok(_) => waiting -= 1,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if watch.as_mut().is_some_and(SessionWatch::answered_elsewhere) {
                    break None;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break None,
        }
    };
    // Every other broker sees its connection close and retires the ask.
    for s in &streams {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
    decision.map(|b| decision_output(b == "allow"))
}

/// The hook's stdout for an answer (Claude Code's hooks reference,
/// PermissionRequest).
pub fn decision_output(allow: bool) -> String {
    let decision = if allow {
        json!({ "behavior": "allow" })
    } else {
        json!({ "behavior": "deny", "message": "Denied from the Conch notch" })
    };
    json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": decision } }).to_string()
}

/// A connection to every broker listening on this host. A socket nobody
/// answers on is left from a process that died, and goes.
fn connect_all(home: &Path) -> Vec<UnixStream> {
    let mut out = Vec::new();
    for dir in socket_dirs(home) {
        if private_dir(&dir, false).is_err() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            if path.extension().is_none_or(|x| x != "sock") {
                continue;
            }
            match UnixStream::connect(&path) {
                Ok(s) => out.push(s),
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                    let _ = std::fs::remove_file(&path);
                }
                Err(_) => {}
            }
        }
    }
    out
}

/// The session the hook was run for, by its status file.
struct SessionWatch {
    file: PathBuf,
    started: Instant,
    seen_waiting: bool,
}

impl SessionWatch {
    /// The nearest ancestor with a ~/.claude/sessions/<pid>.json: Claude Code
    /// runs the hook through a shell, so it is the parent or the one above.
    fn find(home: &Path) -> Option<SessionWatch> {
        let dir = home.join(".claude/sessions");
        let mut pid = unsafe { libc::getppid() } as u32;
        for _ in 0..8 {
            if pid <= 1 {
                return None;
            }
            let file = dir.join(format!("{pid}.json"));
            if file.is_file() {
                return Some(SessionWatch { file, started: Instant::now(), seen_waiting: false });
            }
            pid = parent_of(pid)?;
        }
        None
    }

    /// The prompt was settled outside the hook: the status said "waiting"
    /// and now says something else.
    fn answered_elsewhere(&mut self) -> bool {
        let status = std::fs::read_to_string(&self.file)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("status").and_then(Value::as_str).map(str::to_string));
        match status.as_deref() {
            Some("waiting") => {
                self.seen_waiting = true;
                false
            }
            // The session ended under the hook.
            None => self.seen_waiting || self.started.elapsed() > WAITING_GRACE,
            Some(_) => self.seen_waiting,
        }
    }
}

fn parent_of(pid: u32) -> Option<u32> {
    let out = std::process::Command::new("ps").args(["-o", "ppid=", "-p", &pid.to_string()]).output().ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

// --- installing -----------------------------------------------------------------------

/// Whether an entry in a hooks array is ours.
fn is_ours(entry: &Value) -> bool {
    entry
        .get("hooks")
        .and_then(Value::as_array)
        .is_some_and(|hs| hs.iter().any(|h| h.get("command").and_then(Value::as_str).is_some_and(|c| c.contains(HOOK_LINK) || c.contains(".conch/bin/hut-hook"))))
}

fn our_entry() -> Value {
    json!({ "matcher": "*", "hooks": [{ "type": "command", "command": HOOK_COMMAND, "timeout": HOOK_TIMEOUT_S }] })
}

/// settings.json's text with our PermissionRequest entry in (`on`) or out,
/// every other key and hook kept. None when nothing would change. Content
/// that doesn't parse is refused: a file we can't read back faithfully is
/// never rewritten.
pub fn settings_with_hook(text: &str, on: bool) -> Result<Option<String>, CoreError> {
    let refuse = |why: String| CoreError::Refused(format!("refusing to modify ~/.claude/settings.json: {why}"));
    let mut root: Value = if text.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(text).map_err(|e| refuse(format!("existing content is not valid JSON ({e})")))?
    };
    let obj = root.as_object_mut().ok_or_else(|| refuse("top level is not a JSON object".into()))?;
    let before = obj.get("hooks").cloned();
    let hooks = obj
        .entry("hooks")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| refuse("\"hooks\" is not an object".into()))?;
    for list in hooks.values_mut() {
        if let Some(entries) = list.as_array_mut() {
            entries.retain(|e| !is_ours(e));
        }
    }
    if on {
        hooks
            .entry("PermissionRequest")
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
            .ok_or_else(|| refuse("\"hooks.PermissionRequest\" is not an array".into()))?
            .push(our_entry());
    }
    hooks.retain(|_, v| v.as_array().is_none_or(|a| !a.is_empty()));
    if hooks.is_empty() && before.is_none() {
        obj.remove("hooks");
    }
    if obj.get("hooks").cloned() == before {
        return Ok(None);
    }
    serde_json::to_string_pretty(&root).map(|t| Some(t + "\n")).map_err(|e| CoreError::Io(e.to_string()))
}

/// Whether `home`'s settings carry our hook.
pub fn hook_installed(home: &Path) -> bool {
    std::fs::read_to_string(home.join(".claude/settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.pointer("/hooks/PermissionRequest").and_then(Value::as_array).cloned())
        .is_some_and(|a| a.iter().any(is_ours))
}

/// Point the link at `exe` and put the hook in `home`'s settings.
pub fn install_hook(home: &Path, exe: &Path) -> Result<(), CoreError> {
    link_hook(home, exe)?;
    edit_settings(home, true)
}

/// Take the hook out of `home`'s settings and remove the link.
pub fn remove_hook(home: &Path) -> Result<(), CoreError> {
    edit_settings(home, false)?;
    let _ = std::fs::remove_file(hook_link(home));
    Ok(())
}

/// The link, swapped in atomically when it points elsewhere.
fn link_hook(home: &Path, exe: &Path) -> Result<(), CoreError> {
    swap_link(&hook_link(home), exe)
}

/// `link` pointed at `exe`, swapped in atomically when it points elsewhere
/// (the hook's, osc_tap's LINK, and hut-server's `th`).
pub fn swap_link(link: &Path, exe: &Path) -> Result<(), CoreError> {
    if std::fs::read_link(link).is_ok_and(|t| t == exe) {
        return Ok(());
    }
    let dir = link.parent().expect("a link under $HOME has a parent");
    std::fs::create_dir_all(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
    let name = link.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    std::os::unix::fs::symlink(exe, &tmp).map_err(|e| CoreError::Io(format!("linking {}: {e}", tmp.display())))?;
    std::fs::rename(&tmp, link).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::Io(format!("replacing {}: {e}", link.display()))
    })
}

/// Read-modify-write settings.json, one at a time in this process (hut-server
/// serves each request on its own thread), through a temp file and a rename,
/// keeping the file's permissions.
fn edit_settings(home: &Path, on: bool) -> Result<(), CoreError> {
    edit_json_file(&home.join(".claude/settings.json"), on, |text| settings_with_hook(text, on))
}

/// Read-modify-write a Claude Code JSON file (settings.json): `edit` gets the
/// current text ("" when the file is missing) and answers the new text, or
/// None for no change. A missing file is created (with its directory) only
/// when `create`; otherwise a missing file is left missing. Edits are
/// serialized across this process — the notch's hook and the theme
/// (claude_skin) share the one lock, so neither loses the other's write — and
/// land through a temp file and a rename, keeping the file's permissions.
pub fn edit_json_file(
    file: &Path,
    create: bool,
    edit: impl FnOnce(&str) -> Result<Option<String>, CoreError>,
) -> Result<(), CoreError> {
    static EDITS: Mutex<()> = Mutex::new(());
    let _one_at_a_time = lock(&EDITS);
    let dir = file.parent().ok_or_else(|| CoreError::Io(format!("{}: no parent directory", file.display())))?;
    let (text, perms) = match std::fs::read_to_string(file) {
        Ok(t) => (t, std::fs::metadata(file)?.permissions()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Ok(());
            }
            std::fs::create_dir_all(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
            (String::new(), std::fs::Permissions::from_mode(0o644))
        }
        Err(e) => return Err(CoreError::Io(format!("reading {}: {e}", file.display()))),
    };
    let Some(updated) = edit(&text)? else { return Ok(()) };
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!("{name}.hut-tmp-{}", std::process::id()));
    let failed = |what: String, e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::Io(format!("{what}: {e}"))
    };
    std::fs::write(&tmp, &updated).map_err(|e| failed(format!("writing {}", tmp.display()), e))?;
    std::fs::set_permissions(&tmp, perms).map_err(|e| failed(format!("setting permissions on {}", tmp.display()), e))?;
    std::fs::rename(&tmp, file).map_err(|e| failed(format!("replacing {}", file.display()), e))
}
