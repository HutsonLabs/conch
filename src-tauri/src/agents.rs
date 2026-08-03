// Detached Claude agents. See docs/detached-agents.md for the full design.
//
// A `claude` process no longer lives or dies with the app. It runs `nohup`'d
// behind a FIFO in $HOME/.term-hut/agents/<agent_id>/, writing its NDJSON
// stdout to an append-only out.ndjson. The app *attaches* to that directory
// (replay the file, then follow it) and *detaches* by simply letting go.
//
// The same shell snippets drive local and remote agents — the only difference
// is whether they run through `sh -c` here or `"$SHELL" -lc` over an ssh exec
// channel — so the frontend sees the identical claude:// event stream either
// way and stays transport-agnostic.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::State;

use crate::claude::find_claude;
use crate::ssh::{self, RemoteReader, RemoteWriter, SshConn};

/// Cap on how much of out.ndjson an attach replays (the tail is what matters).
const REPLAY_CAP: u64 = 8 * 1024 * 1024;
/// How long a FIFO/channel write may stall before the agent is called wedged.
/// The pipe only backs up when the agent has stopped draining stdin (we hold
/// the FIFO's read end open ourselves, so a write can never fail fast with
/// EPIPE) — and a live `claude` drains stdin continuously, so ten seconds of
/// no progress means it is gone or stuck, not busy.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Once a writer has wedged, later attempts only probe briefly: fail fast so
/// the user sees the error instead of a hung send, but keep the door open in
/// case the agent comes back and drains the pipe.
const WRITE_RETRY_TIMEOUT: Duration = Duration::from_secs(1);
/// Dead agents untouched for this long are pruned by `agents_list`.
const PRUNE_AFTER_SECS: u64 = 14 * 24 * 60 * 60;

// --- Session bookkeeping ---------------------------------------------------

// The writable end of an attached agent: the FIFO itself locally, or an ssh
// channel running `cat > <fifo>` remotely.
enum Writer {
    Local(std::fs::File),
    Remote(RemoteWriter),
}

// Why a write failed. Timeout is the interesting case: it marks the writer
// wedged so later sends fail fast instead of stalling for the full timeout.
enum WriteErr {
    Timeout,
    Other(String),
}

impl Writer {
    // Write one line, giving up after `timeout`. The local FIFO is opened
    // O_NONBLOCK (see agent_attach), so a full pipe yields WouldBlock and we
    // poll against the deadline instead of parking the thread — a wedged agent
    // costs a bounded wait, never a stuck tokio worker. A timeout mid-line can
    // leave a partial write in the pipe, but by then the agent has stopped
    // reading; that conversation is already lost.
    fn write_line(&mut self, line: &str, timeout: Duration) -> Result<(), WriteErr> {
        match self {
            Writer::Local(f) => {
                let deadline = Instant::now() + timeout;
                let bytes = line.as_bytes();
                let mut off = 0;
                while off < bytes.len() {
                    match f.write(&bytes[off..]) {
                        Ok(0) => return Err(WriteErr::Other("agent input closed".into())),
                        Ok(n) => off += n,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            if Instant::now() >= deadline {
                                return Err(WriteErr::Timeout);
                            }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => return Err(WriteErr::Other(e.to_string())),
                    }
                }
                Ok(())
            }
            Writer::Remote(r) => match r.write_line_timed(line, timeout) {
                Ok(true) => Ok(()),
                Ok(false) => Err(WriteErr::Timeout),
                Err(e) => Err(WriteErr::Other(e)),
            },
        }
    }
}

// The writer plus its wedged flag, together under one lock (the lock already
// serializes writes, so the flag needs no atomics).
struct WriterSlot {
    writer: Writer,
    wedged: bool,
}

// One locked write against a slot, with the timeout scaled down once wedged.
fn write_slot(slot: &Arc<Mutex<WriterSlot>>, line: &str) -> Result<(), String> {
    let mut s = slot.lock().unwrap();
    let timeout = if s.wedged { WRITE_RETRY_TIMEOUT } else { WRITE_TIMEOUT };
    match s.writer.write_line(line, timeout) {
        Ok(()) => {
            s.wedged = false;
            Ok(())
        }
        Err(WriteErr::Timeout) => {
            s.wedged = true;
            Err("agent stopped reading its input (send timed out) — stop or restart it".into())
        }
        Err(WriteErr::Other(e)) => Err(e),
    }
}

// The reading end: a local `sh` child running the attach script, or the ssh
// channel running the same script. Dropping/closing either stops the stream
// without touching the agent process.
enum Reader {
    Local(Child),
    Remote(RemoteReader),
}

impl Reader {
    fn close(&mut self) {
        match self {
            Reader::Local(c) => {
                let _ = c.kill();
                let _ = c.wait();
            }
            Reader::Remote(r) => r.close(),
        }
    }
}

// One attached agent, keyed by anchor id.
struct Attached {
    // Which agent this attachment is streaming, so a bulk stop/clear can let go
    // of exactly the agents it kills and leave the others streaming.
    agent: String,
    // Behind its own lock, and handed out as a clone, so a write never holds
    // the map. A FIFO write blocks once the pipe fills and the agent has
    // stopped draining it (we hold the read end open ourselves, so it can
    // never fail fast with EPIPE) — with the map locked, that one wedged
    // agent would block every other conversation's prompts too.
    writer: Arc<Mutex<WriterSlot>>,
    reader: Reader,
    // Set before we tear the reader down on purpose, so a deliberate detach
    // doesn't surface to the UI as the agent having exited.
    quiet: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct AgentState {
    // anchor id -> attached agent
    attached: Mutex<HashMap<String, Attached>>,
    // Bumped per attach so the frontend can ignore the exit of a stream it
    // already replaced (resume / restart / re-attach).
    gen: AtomicU64,
}

// --- Shell snippets --------------------------------------------------------

// Single-quote for a POSIX shell (close, escape, reopen).
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// Agent ids reach a shell in a path; keep them to a shape that cannot mean
// anything but a directory name.
fn check_id(id: &str) -> Result<(), String> {
    let ok = id.starts_with("ag_")
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad agent id: {id}"))
    }
}

fn dir_expr(id: &str) -> String {
    format!("\"$HOME/.term-hut/agents/{id}\"")
}

fn path_expr(id: &str, sub: &str) -> String {
    format!("\"$HOME/.term-hut/agents/{id}/{sub}\"")
}

// Create the agent dir + FIFO, write the launcher, and nohup it. Echoes
// "HUT_PID <pid>" on success. `claude_bin` is an absolute path when we already
// resolved one (local); empty means "resolve it from PATH on the host".
fn spawn_script(
    id: &str,
    cwd: &str,
    claude_bin: &str,
    args: &[String],
    meta: &str,
    env: &[(String, String)],
) -> String {
    let argv = args.iter().map(|a| q(a)).collect::<Vec<_>>().join(" ");
    let exports = env
        .iter()
        .map(|(k, v)| format!("export {k}={}\n", q(v)))
        .collect::<String>();
    format!(
        r#"set -e
AGDIR={dir}
HUT_CWD={cwd}
HUT_CLAUDE={bin}
mkdir -p "$AGDIR"
[ -p "$AGDIR/in" ] || mkfifo "$AGDIR/in"
: >> "$AGDIR/out.ndjson"
: >> "$AGDIR/err.log"
printf '%s\n' {meta} >> "$AGDIR/meta.jsonl"
if [ -z "$HUT_CLAUDE" ]; then HUT_CLAUDE=$(command -v claude || true); fi
if [ -z "$HUT_CLAUDE" ]; then echo "claude CLI not found on PATH" >&2; exit 1; fi
cat > "$AGDIR/run.sh" <<'HUT_RUN_EOF'
cd "$HUT_CWD" 2>/dev/null || true
exec 0<>"$AGDIR/in"
exec "$HUT_CLAUDE" "$@" >>"$AGDIR/out.ndjson" 2>>"$AGDIR/err.log"
HUT_RUN_EOF
export AGDIR HUT_CWD HUT_CLAUDE
{exports}nohup sh "$AGDIR/run.sh" {argv} >/dev/null 2>&1 &
printf '%s\n' "$!" > "$AGDIR/pid"
printf 'HUT_PID %s\n' "$!"
"#,
        dir = dir_expr(id),
        cwd = q(cwd),
        bin = q(claude_bin),
        meta = q(meta),
    )
}

// Replay out.ndjson (minus per-token stream_event deltas) then follow it, with
// stderr on fd 2. Ends when the agent process is gone, which is what turns
// into claude://exit.
fn attach_script(id: &str) -> String {
    format!(
        r#"AGDIR={dir}
[ -d "$AGDIR" ] || {{ echo "term.hut: agent not found" >&2; exit 1; }}
sz=$(wc -c < "$AGDIR/out.ndjson" 2>/dev/null | tr -d ' ')
[ -n "$sz" ] || sz=0
start=1
if [ "$sz" -gt {cap} ]; then start=$((sz - {cap})); fi
if [ "$sz" -gt 0 ]; then
  tail -c +$start "$AGDIR/out.ndjson" 2>/dev/null | head -c $((sz - start + 1)) \
    | grep -v '"type":"stream_event"' || true
fi
printf '{{"type":"hut_replay_end"}}\n'
tail -c +$((sz + 1)) -f "$AGDIR/out.ndjson" 2>/dev/null &
T1=$!
tail -n 20 -f "$AGDIR/err.log" >&2 &
T2=$!
PID=$(cat "$AGDIR/pid" 2>/dev/null | tr -d ' \n')
[ -n "$PID" ] || PID=0
while kill -0 "$PID" 2>/dev/null; do sleep 2; done
sleep 1
kill "$T1" "$T2" 2>/dev/null || true
"#,
        dir = dir_expr(id),
        cap = REPLAY_CAP,
    )
}

fn writer_script(id: &str) -> String {
    format!("cat > {}", path_expr(id, "in"))
}

// One NDJSON line per agent: liveness, size, last activity, and every
// meta.jsonl patch as an array for the caller to merge. Also prunes long-dead
// agent dirs — the rm only ever sees a path the glob produced.
fn list_script() -> String {
    format!(
        r#"root="$HOME/.term-hut/agents"
[ -d "$root" ] || exit 0
now=$(date +%s)
for d in "$root"/*/; do
  [ -f "$d/meta.jsonl" ] || continue
  id=$(basename "$d")
  pid=$(cat "$d/pid" 2>/dev/null | tr -d ' \n'); [ -n "$pid" ] || pid=0
  live=false
  kill -0 "$pid" 2>/dev/null && live=true
  sz=$(wc -c < "$d/out.ndjson" 2>/dev/null | tr -d ' '); [ -n "$sz" ] || sz=0
  mt=$(stat -f %m "$d/out.ndjson" 2>/dev/null || stat -c %Y "$d/out.ndjson" 2>/dev/null || echo 0)
  [ -n "$mt" ] || mt=0
  if [ "$live" = false ] && [ $((now - mt)) -gt {prune} ]; then rm -rf "$d"; continue; fi
  printf '{{"id":"%s","live":%s,"pid":%s,"bytes":%s,"mtime":%s,"meta":[' "$id" "$live" "$pid" "$sz" "$mt"
  awk 'NF{{printf "%s%s", sep, $0; sep=","}}' "$d/meta.jsonl"
  printf ']}}\n'
done
"#,
        prune = PRUNE_AFTER_SECS,
    )
}

// These two are per-agent snippets rather than whole scripts: a bulk stop/clear
// concatenates one per agent so N agents still cost a single round trip. Hence
// no `exit 0` — the caller appends it.
fn stop_script(id: &str) -> String {
    format!(
        r#"AGDIR={dir}
pid=$(cat "$AGDIR/pid" 2>/dev/null | tr -d ' \n')
[ -n "$pid" ] && kill "$pid" 2>/dev/null
"#,
        dir = dir_expr(id)
    )
}

fn forget_script(id: &str) -> String {
    format!(
        r#"AGDIR={dir}
pid=$(cat "$AGDIR/pid" 2>/dev/null | tr -d ' \n')
[ -n "$pid" ] && kill "$pid" 2>/dev/null
case "$AGDIR" in
  */.term-hut/agents/*) rm -rf "$AGDIR" ;;
esac
"#,
        dir = dir_expr(id)
    )
}

// One script for a whole list of agents. `each` is stop_script or forget_script.
fn bulk_script(ids: &[String], each: fn(&str) -> String) -> String {
    let mut s = String::new();
    for id in ids {
        s.push_str(&each(id));
    }
    s.push_str("exit 0\n");
    s
}

fn patch_script(id: &str, json: &str) -> String {
    format!(
        "mkdir -p {dir} && printf '%s\\n' {json} >> {meta}",
        dir = dir_expr(id),
        json = q(json),
        meta = path_expr(id, "meta.jsonl")
    )
}

// --- Running a snippet on either host --------------------------------------

// Run a short-lived snippet and return (stdout, stderr). Local goes through
// `sh -c`; remote through a login shell so the host's PATH is loaded.
fn run_script(
    ssh_mgr: &ssh::SshManager,
    conn: Option<&SshConn>,
    script: &str,
) -> Result<(String, String), String> {
    match conn {
        Some(c) => {
            let (out, err, _) = ssh_mgr.exec(c, &format!("\"$SHELL\" -lc {}", q(script)))?;
            Ok((out, err))
        }
        None => {
            let out = Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ))
        }
    }
}

// --- Commands --------------------------------------------------------------

/// Spawn a detached agent. Returns its pid. The caller mints `agent_id` (it
/// needs a handle before the CLI reports a session_id) and attaches separately.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn agent_spawn(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    cwd: Option<String>,
    permission_mode: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    resume: Option<String>,
    fork: Option<bool>,
    label: Option<String>,
    conn: Option<SshConn>,
) -> Result<u32, String> {
    check_id(&agent_id)?;

    // The exact CLI arg contract, identical on both transports.
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        "--permission-mode".into(),
        permission_mode.as_deref().unwrap_or("default").into(),
    ];
    // Empty string = "whatever the CLI would pick on its own", so the picker's
    // default option stays a true passthrough rather than pinning a model.
    if let Some(m) = model.as_deref().filter(|s| !s.is_empty()) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = effort.as_deref().filter(|s| !s.is_empty()) {
        args.push("--effort".into());
        args.push(e.into());
    }
    // `stdio` routes tool-permission checks over the stdin/stdout control
    // channel as can_use_tool control_requests, which the chat panel answers
    // inline. Without this flag the CLI resolves permissions locally.
    args.push("--permission-prompt-tool".into());
    args.push("stdio".into());
    if let Some(id) = resume.as_deref().filter(|s| !s.is_empty()) {
        args.push("--resume".into());
        args.push(id.into());
        if fork == Some(true) {
            args.push("--fork-session".into());
        }
    }

    let cwd = cwd.unwrap_or_default();
    let meta = serde_json::json!({
        "agent_id": agent_id,
        "cwd": cwd,
        "label": label.unwrap_or_default(),
        "permission_mode": permission_mode.unwrap_or_else(|| "default".into()),
        "model": model.unwrap_or_default(),
        "started_at": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    })
    .to_string();

    // IDE integration: the env is exported at spawn so the agent gets
    // mcp__ide__* tools for the life of this attachment. Both the local port
    // and the remote reverse-forward die with the app, so a re-attached agent
    // loses them (documented in docs/detached-agents.md).
    let mut env: Vec<(String, String)> = Vec::new();
    let claude_bin = match &conn {
        Some(c) => {
            if let Some(p) = ssh_mgr.ide_forward(c) {
                env.push(("ENABLE_IDE_INTEGRATION".into(), "true".into()));
                env.push(("CLAUDE_CODE_SSE_PORT".into(), p.to_string()));
            }
            String::new() // resolved from the remote PATH
        }
        None => find_claude()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };

    let script = spawn_script(&agent_id, &cwd, &claude_bin, &args, &meta, &env);
    let (out, err) = run_script(&ssh_mgr, conn.as_ref(), &script)?;
    let pid = out
        .lines()
        .find_map(|l| l.strip_prefix("HUT_PID "))
        .and_then(|p| p.trim().parse::<u32>().ok());
    match pid {
        Some(p) if p > 0 => Ok(p),
        _ => Err(if err.trim().is_empty() {
            "agent failed to start".into()
        } else {
            err.trim().to_string()
        }),
    }
}

/// Attach to an agent: replay its stream, then follow it live. Returns the
/// attach generation, which tags every event so the frontend can drop the tail
/// of a stream it has already replaced.
#[tauri::command(async)]
pub fn agent_attach(
    app: tauri::AppHandle,
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    anchor_id: String,
    agent_id: String,
    conn: Option<SshConn>,
) -> Result<u64, String> {
    check_id(&agent_id)?;
    // Close outside the map lock: a remote close can block on a dead ssh
    // connection, and holding the map meanwhile would stall every other
    // conversation's commands too.
    let old = state.attached.lock().unwrap().remove(&anchor_id);
    if let Some(mut old) = old {
        old.quiet.store(true, Ordering::SeqCst);
        old.reader.close();
    }
    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let quiet = Arc::new(AtomicBool::new(false));
    let script = attach_script(&agent_id);

    let (reader, writer) = match &conn {
        Some(c) => {
            let reader = ssh_mgr.agent_reader(
                app.clone(),
                c,
                &format!("\"$SHELL\" -lc {}", q(&script)),
                anchor_id.clone(),
                my_gen,
                quiet.clone(),
            )?;
            let writer = ssh_mgr.agent_writer(c, &writer_script(&agent_id))?;
            (Reader::Remote(reader), Writer::Remote(writer))
        }
        None => {
            // Open the FIFO before starting the reader, so a missing agent dir
            // fails cleanly instead of leaving an orphaned reader behind.
            // Opening a FIFO read-write never blocks, which also sidesteps the
            // "no reader yet" race a write-only open would hit.
            let fifo = std::env::var("HOME")
                .map(|h| format!("{h}/.term-hut/agents/{agent_id}/in"))
                .map_err(|e| e.to_string())?;
            let f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&fifo)
                .map_err(|e| format!("cannot open agent input: {e}"))?;
            // Non-blocking, so a full pipe surfaces as WouldBlock and
            // write_line can enforce WRITE_TIMEOUT instead of blocking
            // forever. (We never read this fd, so the flag costs nothing.)
            {
                use std::os::fd::AsRawFd;
                let fd = f.as_raw_fd();
                unsafe {
                    let flags = libc::fcntl(fd, libc::F_GETFL);
                    if flags >= 0 {
                        libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
                    }
                }
            }

            let mut child = Command::new("/bin/sh")
                .arg("-c")
                .arg(&script)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("failed to attach: {e}"))?;
            let stdout = child.stdout.take().ok_or("no stdout")?;
            let stderr = child.stderr.take().ok_or("no stderr")?;

            let app_out = app.clone();
            let id_out = anchor_id.clone();
            let quiet_out = quiet.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if line.trim().is_empty() {
                        continue;
                    }
                    let _ = crate::web::emit_all(&app_out, 
                        "claude://message",
                        serde_json::json!({ "anchorId": id_out, "data": line }),
                    );
                }
                if !quiet_out.load(Ordering::SeqCst) {
                    let _ = crate::web::emit_all(&app_out, 
                        "claude://exit",
                        serde_json::json!({ "anchorId": id_out, "gen": my_gen }),
                    );
                }
            });

            let app_err = app.clone();
            let id_err = anchor_id.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    let _ = crate::web::emit_all(&app_err, 
                        "claude://stderr",
                        serde_json::json!({ "anchorId": id_err, "data": line }),
                    );
                }
            });

            (Reader::Local(child), Writer::Local(f))
        }
    };

    let writer = Arc::new(Mutex::new(WriterSlot { writer, wedged: false }));
    // Re-lock to insert. If a concurrent attach raced us to this anchor, the
    // last insert wins the slot and the displaced reader is closed quietly
    // (the gen tag already lets the frontend drop the loser's stream).
    let displaced = state
        .attached
        .lock()
        .unwrap()
        .insert(anchor_id, Attached { agent: agent_id, writer, reader, quiet });
    if let Some(mut prev) = displaced {
        prev.quiet.store(true, Ordering::SeqCst);
        prev.reader.close();
    }
    Ok(my_gen)
}

/// Stop streaming an agent but leave it running. This is what quitting the app
/// (and switching a conversation off a live agent) does.
#[tauri::command(async)]
pub fn agent_detach(state: State<'_, AgentState>, anchor_id: String) -> Result<(), String> {
    // Remove under the lock, close outside it: a remote reader's close blocks
    // on the ssh channel, and resume calls this first — holding the map across
    // that would stall every other agent command for the duration.
    let removed = state.attached.lock().unwrap().remove(&anchor_id);
    if let Some(mut a) = removed {
        a.quiet.store(true, Ordering::SeqCst);
        a.reader.close();
    }
    Ok(())
}

/// Detach only the attachments whose anchor `is_owned` disclaims — the GUI
/// boot reap: a booting webview owned nothing, but a web client's attachment
/// (its live claude://message stream) is not the GUI's to sever. Detaching is
/// quiet either way; no agent process is touched.
pub fn detach_unowned(state: &AgentState, is_owned: impl Fn(&str) -> bool) {
    let drained: Vec<Attached> = {
        let mut guard = state.attached.lock().unwrap();
        let anchors: Vec<String> =
            guard.keys().filter(|k| !is_owned(k)).cloned().collect();
        anchors.into_iter().filter_map(|k| guard.remove(&k)).collect()
    };
    for mut a in drained {
        a.quiet.store(true, Ordering::SeqCst);
        a.reader.close();
    }
}

/// Detach every attached agent without killing any of them (app shutdown).
pub fn detach_all(state: &AgentState) {
    let drained: Vec<Attached> = {
        let mut guard = state.attached.lock().unwrap();
        guard.drain().map(|(_, a)| a).collect()
    };
    for mut a in drained {
        a.quiet.store(true, Ordering::SeqCst);
        a.reader.close();
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Insert a real (inert) attachment under `anchor`: a sleeping child as
    /// the reader and /dev/null as the writer, so detach paths in tests
    /// exercise the same close/kill machinery as production attachments.
    pub(crate) fn attach_dummy(state: &AgentState, anchor: &str) {
        let child = Command::new("/bin/sh")
            .arg("-c")
            .arg("sleep 30")
            .spawn()
            .expect("spawn test reader");
        let f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")
            .expect("open /dev/null");
        state.attached.lock().unwrap().insert(
            anchor.to_string(),
            Attached {
                agent: format!("ag_test_{}", anchor.replace('-', "_")),
                writer: Arc::new(Mutex::new(WriterSlot {
                    writer: Writer::Local(f),
                    wedged: false,
                })),
                reader: Reader::Local(child),
                quiet: Arc::new(AtomicBool::new(false)),
            },
        );
    }

    /// The anchors currently attached, sorted, for assertions.
    pub(crate) fn attached_anchors(state: &AgentState) -> Vec<String> {
        let mut v: Vec<String> = state.attached.lock().unwrap().keys().cloned().collect();
        v.sort();
        v
    }
}

/// Kill an agent's process, then detach. Only ever user-initiated.
#[tauri::command(async)]
pub fn agent_stop(
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    anchor_id: String,
    agent_id: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    check_id(&agent_id)?;
    let removed = state.attached.lock().unwrap().remove(&anchor_id);
    if let Some(mut a) = removed {
        a.quiet.store(true, Ordering::SeqCst);
        a.reader.close();
    }
    run_script(&ssh_mgr, conn.as_ref(), &bulk_script(&[agent_id], stop_script))?;
    Ok(())
}

/// Kill an agent (if alive) and delete its directory.
#[tauri::command(async)]
pub fn agent_forget(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    check_id(&agent_id)?;
    run_script(&ssh_mgr, conn.as_ref(), &bulk_script(&[agent_id], forget_script))?;
    Ok(())
}

// Let go of the attachments streaming any of `ids`, quietly (a deliberate stop
// must not surface as "the agent died"). Attachments to agents that aren't in
// the list — including ones on other hosts — keep streaming.
fn detach_ids(state: &AgentState, ids: &[String]) {
    let removed: Vec<Attached> = {
        let mut guard = state.attached.lock().unwrap();
        let anchors: Vec<String> = guard
            .iter()
            .filter(|(_, a)| ids.contains(&a.agent))
            .map(|(k, _)| k.clone())
            .collect();
        anchors.into_iter().filter_map(|k| guard.remove(&k)).collect()
    };
    for mut a in removed {
        a.quiet.store(true, Ordering::SeqCst);
        a.reader.close();
    }
}

/// Kill a whole list of agents in one round trip, keeping their directories (so
/// their recorded output stays re-attachable). The frontend passes the ids it is
/// showing for one host, so a bulk stop never reaches agents on another.
#[tauri::command(async)]
pub fn agents_stop_all(
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_ids: Vec<String>,
    conn: Option<SshConn>,
) -> Result<(), String> {
    for id in &agent_ids {
        check_id(id)?;
    }
    if agent_ids.is_empty() {
        return Ok(());
    }
    detach_ids(&state, &agent_ids);
    run_script(&ssh_mgr, conn.as_ref(), &bulk_script(&agent_ids, stop_script))?;
    Ok(())
}

/// Kill a whole list of agents and delete their directories.
#[tauri::command(async)]
pub fn agents_clear_all(
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_ids: Vec<String>,
    conn: Option<SshConn>,
) -> Result<(), String> {
    for id in &agent_ids {
        check_id(id)?;
    }
    if agent_ids.is_empty() {
        return Ok(());
    }
    detach_ids(&state, &agent_ids);
    run_script(&ssh_mgr, conn.as_ref(), &bulk_script(&agent_ids, forget_script))?;
    Ok(())
}

/// Append a patch to an agent's meta.jsonl (session id, title, …). Cheap
/// append rather than read-modify-write, so it costs one round trip remotely.
#[tauri::command(async)]
pub fn agent_meta_patch(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    patch: serde_json::Value,
    conn: Option<SshConn>,
) -> Result<(), String> {
    check_id(&agent_id)?;
    run_script(
        &ssh_mgr,
        conn.as_ref(),
        &patch_script(&agent_id, &patch.to_string()),
    )?;
    Ok(())
}

/// Every agent on a host, live or dead — the source of truth for the agents
/// view, so any device that can reach the host sees the same list. Each entry's
/// meta.jsonl patches are merged last-wins into a single `meta` object.
#[tauri::command(async)]
pub fn agents_list(
    ssh_mgr: State<'_, ssh::SshManager>,
    conn: Option<SshConn>,
) -> Result<Vec<serde_json::Value>, String> {
    let (out, _) = run_script(&ssh_mgr, conn.as_ref(), &list_script())?;
    let mut agents = Vec::new();
    for line in out.lines() {
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let merged = v
            .get("meta")
            .and_then(|m| m.as_array())
            .map(|patches| {
                let mut acc = serde_json::Map::new();
                for p in patches {
                    if let Some(obj) = p.as_object() {
                        for (k, val) in obj {
                            acc.insert(k.clone(), val.clone());
                        }
                    }
                }
                serde_json::Value::Object(acc)
            })
            .unwrap_or_else(|| serde_json::json!({}));
        v["meta"] = merged;
        agents.push(v);
    }
    agents.sort_by_key(|a| std::cmp::Reverse(a["mtime"].as_u64().unwrap_or(0)));
    Ok(agents)
}

/// The one attached agent's writer, taken as a clone so the caller writes with
/// the map unlocked. See the note on `Attached::writer`.
fn writer_for(state: &AgentState, anchor_id: &str) -> Result<Arc<Mutex<WriterSlot>>, String> {
    let guard = state.attached.lock().unwrap();
    let a = guard.get(anchor_id).ok_or("no agent attached")?;
    Ok(a.writer.clone())
}

/// Send one user turn to an attached agent. `content`, when present, is a
/// pre-built content-block array (e.g. pasted images + text) and takes
/// precedence over the plain `text` form.
#[tauri::command(async)]
pub fn agent_send(
    state: State<'_, AgentState>,
    anchor_id: String,
    text: String,
    content: Option<serde_json::Value>,
) -> Result<(), String> {
    let writer = writer_for(&state, &anchor_id)?;
    let content = content.unwrap_or(serde_json::Value::String(text));
    let msg = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": content },
        "parent_tool_use_id": null
    });
    write_slot(&writer, &format!("{msg}\n"))
}

/// Write a raw control message (interrupt, permission response,
/// set_permission_mode, initialize, …) to an attached agent as one NDJSON
/// line. The frontend owns the wire shape; this just delivers it.
#[tauri::command(async)]
pub fn agent_control(
    state: State<'_, AgentState>,
    anchor_id: String,
    msg: serde_json::Value,
) -> Result<(), String> {
    let writer = writer_for(&state, &anchor_id)?;
    write_slot(&writer, &format!("{msg}\n"))
}
