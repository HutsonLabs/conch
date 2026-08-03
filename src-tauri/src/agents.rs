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
    // How to reach the agent's host again (None = local), kept so the send
    // path can probe liveness over the same transport the attachment uses.
    conn: Option<SshConn>,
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

// Process identity, not just pid: pids get recycled (reboot, wraparound), so
// a bare `kill -0 <recorded pid>` can resurrect a dead agent as "live" when an
// unrelated process now owns the number. The spawn script therefore records
// the process *start time* next to the pid (`fp`, one `ps -o lstart=` line —
// second-resolution and stable for the life of the process, identical output
// on macOS and Linux, so the same snippet runs locally and over ssh), and
// every liveness probe re-derives it and compares: pid gone OR fingerprint
// mismatch OR fingerprint never recorded ⇒ dead. A reboot changes every start
// time, so pid reuse across reboots is covered without a separate boot-time
// check. These two lines are prepended to every script that probes liveness.
//
// hut_fp <pid>   → that pid's current start-time fingerprint (empty if gone).
//                  TZ is pinned to UTC because `ps` renders lstart in the
//                  invoking environment's local time: without the pin, a host
//                  timezone change (or a probe running under a different TZ
//                  than the spawn shell) would re-render the same instant as a
//                  different string and spuriously declare a live agent dead.
//                  LC_ALL is pinned to C for the same reason — lstart's day
//                  and month names localize via LC_TIME ("Mon Aug" vs
//                  "lun. août"), so a LANG change between spawn and probe
//                  would false-dead every live agent.
//                  Where `ps -o lstart=` is unsupported (busybox/alpine), fall
//                  back to /proc/<pid>/stat field 22 — starttime in jiffies
//                  since boot: stable for the life of the process, reset by a
//                  reboot, and read with one file access. The `sed` past the
//                  last ')' guards against spaces in the comm field. Whichever
//                  branch works on a host works consistently on that host, so
//                  recorded and probed fingerprints always come from the same
//                  source. (HUT_PROC is a test hook; unset in production.)
// hut_alive <dir>→ exit 0 iff <dir>'s recorded pid is alive AND matches fp
//                  (a non-numeric/missing/0 pid is dead — `kill -0 0` would
//                  signal our own process group and always "succeed"). A
//                  missing fp on a live pid is *backfilled* from the current
//                  process: agents spawned before fingerprints existed must
//                  not be orphaned mid-run, so their first post-upgrade probe
//                  is a one-time kill -0-equivalent adoption (same trust the
//                  old code extended on every probe) and every probe after
//                  that enforces the recorded fingerprint.
const LIVENESS_FNS: &str = r#"hut_fp() {
  hut_r=$(LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//')
  if [ -z "$hut_r" ] && [ -r "${HUT_PROC:-/proc}/$1/stat" ]; then
    hut_r="j$(sed 's/^.*) //' "${HUT_PROC:-/proc}/$1/stat" 2>/dev/null | awk '{print $20}')"
    if [ "$hut_r" = j ]; then hut_r=''; fi
  fi
  printf '%s' "$hut_r"
}
hut_alive() {
  hut_p=$(cat "$1/pid" 2>/dev/null | tr -d ' \n')
  case "$hut_p" in ''|0|*[!0-9]*) return 1;; esac
  kill -0 "$hut_p" 2>/dev/null || return 1
  hut_f=$(cat "$1/fp" 2>/dev/null)
  if [ -z "$hut_f" ]; then hut_fp "$hut_p" > "$1/fp"; hut_f=$(cat "$1/fp" 2>/dev/null); fi
  [ -n "$hut_f" ] && [ "$(hut_fp "$hut_p")" = "$hut_f" ]
}
"#;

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
{fns}AGDIR={dir}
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
hut_fp "$!" > "$AGDIR/fp"
if kill -0 "$!" 2>/dev/null && [ ! -s "$AGDIR/fp" ]; then
  kill "$!" 2>/dev/null || true
  case "$AGDIR" in
    */.term-hut/agents/*) rm -rf "$AGDIR" ;;
  esac
  echo "cannot fingerprint agent process on this host (no 'ps -o lstart=' and no /proc) — refusing to start an untrackable agent" >&2
  exit 1
fi
printf 'HUT_PID %s\n' "$!"
"#,
        fns = LIVENESS_FNS,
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
        r#"{fns}AGDIR={dir}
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
while hut_alive "$AGDIR"; do sleep 2; done
sleep 1
kill "$T1" "$T2" 2>/dev/null || true
"#,
        fns = LIVENESS_FNS,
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
        r#"{fns}root="$HOME/.term-hut/agents"
[ -d "$root" ] || exit 0
now=$(date +%s)
for d in "$root"/*/; do
  [ -f "$d/meta.jsonl" ] || continue
  id=$(basename "$d")
  pid=$(cat "$d/pid" 2>/dev/null | tr -d ' \n'); [ -n "$pid" ] || pid=0
  case "$pid" in *[!0-9]*) pid=0;; esac
  live=false
  hut_alive "$d" && live=true
  sz=$(wc -c < "$d/out.ndjson" 2>/dev/null | tr -d ' '); [ -n "$sz" ] || sz=0
  mt=$(stat -f %m "$d/out.ndjson" 2>/dev/null || stat -c %Y "$d/out.ndjson" 2>/dev/null || echo 0)
  [ -n "$mt" ] || mt=0
  if [ "$live" = false ] && [ $((now - mt)) -gt {prune} ]; then rm -rf "$d"; continue; fi
  printf '{{"id":"%s","live":%s,"pid":%s,"bytes":%s,"mtime":%s,"meta":[' "$id" "$live" "$pid" "$sz" "$mt"
  awk 'NF{{printf "%s%s", sep, $0; sep=","}}' "$d/meta.jsonl"
  printf ']}}\n'
done
"#,
        fns = LIVENESS_FNS,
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

// Probe one agent's liveness; prints "HUT_ALIVE true" or "HUT_ALIVE false".
// The send path runs this before writing: the FIFO is held open read-write by
// the app itself, so a raw write to a dead agent's pipe *succeeds* (no EPIPE)
// and the bytes silently vanish — the only way to fail such a send is to ask
// the agent's host whether the process is actually there (same identity check
// as list_script, so a recycled pid can't fake a live agent either).
fn alive_script(id: &str) -> String {
    format!(
        r#"{fns}alive=false
hut_alive {dir} && alive=true
printf 'HUT_ALIVE %s\n' "$alive"
"#,
        fns = LIVENESS_FNS,
        dir = dir_expr(id),
    )
}

// Parse alive_script output.
pub(crate) fn parse_alive(out: &str) -> bool {
    out.lines().any(|l| l.trim() == "HUT_ALIVE true")
}

// Turn a probe outcome into the send verdict. `Ok(None)` means the probe hit
// its deadline: fail closed, but with honest text — we don't know the agent is
// dead, we know we couldn't confirm it's alive. Transport errors pass through
// as themselves (an unreachable host is its own story).
pub(crate) fn probe_verdict(probed: Result<Option<String>, String>) -> Result<(), String> {
    match probed {
        Ok(Some(out)) if parse_alive(&out) => Ok(()),
        Ok(Some(_)) => Err("agent is not running — message not sent".into()),
        Ok(None) => Err("could not verify agent is alive — message not sent".into()),
        Err(e) => Err(e),
    }
}

// Which control messages must be liveness-gated before the FIFO write.
// Permission responses (`control_response`) are one-shot answers the agent
// consumes exactly once — swallowed by a dead agent's pipe they leave the tool
// call permanently unanswered, the same silent-loss class as a user turn, so
// they pay the probe. Everything under `control_request` (interrupt,
// initialize, set_permission_mode) stays ungated: interrupt is the panic
// button and must not wait on a probe round trip (the UI already surfaces a
// wedged interrupt on its own timeout), initialize races the spawn it follows,
// and all of them are harmless no-ops against a dead agent.
pub(crate) fn control_needs_liveness(msg: &serde_json::Value) -> bool {
    msg.get("type").and_then(|t| t.as_str()) == Some("control_response")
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
        .insert(
            anchor_id,
            Attached { agent: agent_id, conn: conn.clone(), writer, reader, quiet },
        );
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
                conn: None,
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

#[cfg(test)]
mod liveness_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    // A scratch $HOME with one populated agent dir, unique per test.
    fn temp_home(test: &str) -> PathBuf {
        let h = std::env::temp_dir().join(format!(
            "hut_agents_{}_{}_{}",
            test,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&h).unwrap();
        h
    }

    fn mk_agent_dir(home: &Path, id: &str) -> PathBuf {
        let d = home.join(".term-hut/agents").join(id);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("meta.jsonl"), format!("{{\"agent_id\":\"{id}\"}}\n")).unwrap();
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        std::fs::write(d.join("err.log"), "").unwrap();
        d
    }

    // Run a snippet exactly the way run_script's local arm does, but under a
    // scratch $HOME so the tests never touch the real ~/.term-hut.
    fn sh_home(home: &Path, script: &str) -> (String, String) {
        let out = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("HOME", home)
            .output()
            .expect("run /bin/sh");
        (
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    // The start-time fingerprint of a live pid, as the spawn script records it
    // (TZ and LC_ALL pinned exactly like hut_fp, so the strings compare equal).
    fn lstart_of(pid: u32) -> String {
        let out = Command::new("ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env("TZ", "UTC0")
            .env("LC_ALL", "C")
            .output()
            .expect("run ps");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    // Like sh_home, with extra env (PATH stubs, HUT_PROC test hook).
    fn sh_home_env(home: &Path, script: &str, env: &[(&str, String)]) -> (String, String) {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(script).env("HOME", home);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let out = cmd.output().expect("run /bin/sh");
        (
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    }

    // A PATH prefix dir whose `ps` always fails, simulating a busybox ps with
    // no `-o lstart=` support.
    fn stub_ps_dir(home: &Path) -> String {
        let bin = home.join("stubbin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("ps"), "#!/bin/sh\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(bin.join("ps"), std::fs::Permissions::from_mode(0o755)).unwrap();
        format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default())
    }

    // A fake /proc/<pid>/stat whose starttime (field 22) is 424242 jiffies.
    // The comm field contains a space on purpose — parsers must strip past ')'.
    fn fake_proc(home: &Path, pid: u32) -> String {
        let proc_root = home.join("fakeproc");
        let d = proc_root.join(pid.to_string());
        std::fs::create_dir_all(&d).unwrap();
        let rest = ["0"; 18].join(" ");
        std::fs::write(
            d.join("stat"),
            format!("{pid} (sleep 30) S {rest} 424242 0 0\n"),
        )
        .unwrap();
        proc_root.to_string_lossy().into_owned()
    }

    // A live process that is *not* an agent we launched (stands in for a
    // recycled pid after reboot / wraparound).
    fn unrelated_live_child() -> Child {
        Command::new("/bin/sh")
            .arg("-c")
            .arg("sleep 30")
            .spawn()
            .expect("spawn sleep")
    }

    // A pid that is certainly dead (spawned, exited, reaped).
    fn dead_pid() -> u32 {
        let mut c = Command::new("/bin/sh")
            .arg("-c")
            .arg("exit 0")
            .spawn()
            .expect("spawn");
        let pid = c.id();
        c.wait().expect("wait");
        pid
    }

    fn list_line_for(home: &Path, id: &str) -> String {
        let (out, err) = sh_home(home, &list_script());
        out.lines()
            .find(|l| l.contains(&format!("\"id\":\"{id}\"")))
            .unwrap_or_else(|| panic!("no list line for {id}; stdout={out:?} stderr={err:?}"))
            .to_string()
    }

    fn wait_exit(child: &mut Child, secs: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }

    // Best-effort cleanup of a wedged attach script and its background tails.
    fn kill_attach(child: &mut Child, home: &Path) {
        let _ = child.kill();
        let _ = child.wait();
        let _ = Command::new("pkill")
            .args(["-f", &home.to_string_lossy()])
            .status();
    }

    // --- pid-reuse liveness --------------------------------------------------

    #[test]
    fn missing_fingerprint_is_backfilled_then_enforced() {
        // A pre-upgrade agent has a pid but no fp file. Declaring it dead
        // would orphan a running (token-burning) agent, so the probe adopts
        // it: one kill -0-equivalent check, then a recorded fingerprint that
        // every later probe enforces.
        let home = temp_home("fp_backfill");
        let d = mk_agent_dir(&home, "ag_legacy1");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        let line = list_line_for(&home, "ag_legacy1");
        assert!(
            line.contains("\"live\":true"),
            "a live pre-upgrade agent (no fp yet) must stay reachable: {line}"
        );
        let fp = std::fs::read_to_string(d.join("fp")).unwrap_or_default();
        assert_eq!(
            fp.trim(),
            lstart_of(imp.id()),
            "the probe must backfill fp from the live process"
        );
        // Second check must *use* the fingerprint, not re-backfill: a stale fp
        // on the same live pid now reads dead.
        std::fs::write(d.join("fp"), "Thu Jan  1 00:00:00 1970\n").unwrap();
        let line = list_line_for(&home, "ag_legacy1");
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":false"),
            "once fp exists it must be enforced, not overwritten: {line}"
        );
    }

    #[test]
    fn fingerprint_falls_back_to_proc_when_ps_lacks_lstart() {
        // busybox/alpine: `ps -o lstart=` fails. hut_fp must fall back to
        // /proc/<pid>/stat starttime (jiffies, field 22) so remote Linux
        // agents aren't bricked with an empty fingerprint.
        let home = temp_home("fp_fallback");
        let d = mk_agent_dir(&home, "ag_bb1");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        let env = [
            ("PATH", stub_ps_dir(&home)),
            ("HUT_PROC", fake_proc(&home, imp.id())),
        ];
        let (out, err) = sh_home_env(&home, &alive_script("ag_bb1"), &env);
        let fp = std::fs::read_to_string(d.join("fp")).unwrap_or_default();
        // Stable across probes: a second run against the same fake proc must
        // still agree with the backfilled fp.
        let (out2, _) = sh_home_env(&home, &alive_script("ag_bb1"), &env);
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            parse_alive(&out),
            "fallback fingerprint must keep a live agent live; out={out:?} err={err:?}"
        );
        assert!(
            fp.trim() == "j424242",
            "fp must be the /proc starttime fingerprint, got {fp:?}"
        );
        assert!(parse_alive(&out2), "fallback must be stable across probes; out={out2:?}");
    }

    #[test]
    fn fingerprint_survives_locale_change() {
        // lstart's day/month names localize via LC_TIME ("Mon Aug" vs
        // "lun. août"): a LANG change between spawn and probe must not
        // false-dead a live agent. (Trivially green on hosts without the
        // fr_FR locale, where both renderings collapse to C.)
        let home = temp_home("fp_locale");
        let d = mk_agent_dir(&home, "ag_loc1");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        // Record (via backfill) under the C locale…
        let (out, _) = sh_home_env(&home, &alive_script("ag_loc1"), &[("LC_ALL", "C".into())]);
        assert!(parse_alive(&out), "precondition: live under the recording locale");
        // …then probe under a different one.
        let (out, _) =
            sh_home_env(&home, &alive_script("ag_loc1"), &[("LC_ALL", "fr_FR.UTF-8".into())]);
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            parse_alive(&out),
            "a locale change must not change a live agent's fingerprint"
        );
    }

    #[test]
    fn spawn_fails_loudly_when_fingerprint_unavailable() {
        // No lstart, no /proc: an unfingerprintable agent would be silently
        // bricked (every probe says dead while it burns tokens). Spawn must
        // refuse instead: kill the child, no HUT_PID, a clear stderr.
        let home = temp_home("spawn_nofp");
        let script = spawn_script("ag_pfail1", "/", "/bin/cat", &[], "{\"agent_id\":\"ag_pfail1\"}", &[]);
        let env = [
            ("PATH", stub_ps_dir(&home)),
            ("HUT_PROC", format!("{}/nonexistent", home.display())),
        ];
        let (out, err) = sh_home_env(&home, &script, &env);
        let pid: Option<u32> = std::fs::read_to_string(home.join(".term-hut/agents/ag_pfail1/pid"))
            .ok()
            .and_then(|s| s.trim().parse().ok());
        std::thread::sleep(Duration::from_millis(300));
        let leaked = pid.is_some_and(|p| unsafe { libc::kill(p as i32, 0) } == 0);
        if let Some(p) = pid {
            unsafe { libc::kill(p as i32, libc::SIGKILL) };
        }
        // The failed attempt must not leave a dead-agent row behind: without
        // cleanup every retry adds a corpse dir that agents_list shows (and
        // only prunes after 14 days).
        let debris = home.join(".term-hut/agents/ag_pfail1").exists();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            !out.contains("HUT_PID"),
            "spawn must not report success without a fingerprint: {out:?}"
        );
        assert!(
            err.contains("fingerprint"),
            "spawn must explain the fingerprint failure on stderr: {err:?}"
        );
        assert!(!leaked, "the unfingerprintable child must be killed, not leaked");
        assert!(!debris, "the failed spawn's agent dir must be removed, not left as a corpse");
    }

    // --- probe verdict / control gating (pure seams) -------------------------

    #[test]
    fn probe_verdict_maps_timeout_dead_and_transport_errors() {
        assert!(probe_verdict(Ok(Some("HUT_ALIVE true\n".into()))).is_ok());
        let dead = probe_verdict(Ok(Some("HUT_ALIVE false\n".into()))).unwrap_err();
        assert!(dead.contains("not running"), "dead agent text: {dead}");
        let timeout = probe_verdict(Ok(None)).unwrap_err();
        assert!(
            timeout.contains("could not verify"),
            "a timed-out probe must fail closed with honest text, got: {timeout}"
        );
        let transport = probe_verdict(Err("ssh channel closed".into())).unwrap_err();
        assert!(transport.contains("ssh channel closed"));
    }

    #[test]
    fn control_gate_targets_permission_responses_not_interrupts() {
        // Permission responses (control_response) can be silently swallowed by
        // a dead agent's FIFO exactly like user turns — gate them. Interrupts
        // (control_request) stay ungated for latency.
        let perm = serde_json::json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": 1, "response": {} }
        });
        let intr = serde_json::json!({
            "type": "control_request", "request_id": 2,
            "request": { "subtype": "interrupt" }
        });
        assert!(control_needs_liveness(&perm), "permission responses must be liveness-gated");
        assert!(!control_needs_liveness(&intr), "interrupts must stay ungated");
    }

    #[test]
    fn list_reports_stale_fingerprint_as_dead() {
        let home = temp_home("reuse_stalefp");
        let d = mk_agent_dir(&home, "ag_reuse2");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        std::fs::write(d.join("fp"), "Thu Jan  1 00:00:00 1970\n").unwrap();
        let line = list_line_for(&home, "ag_reuse2");
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":false"),
            "a fingerprint mismatch must read as dead: {line}"
        );
    }

    #[test]
    fn list_reports_matching_fingerprint_as_live() {
        let home = temp_home("fp_match");
        let d = mk_agent_dir(&home, "ag_match1");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        std::fs::write(d.join("fp"), format!("{}\n", lstart_of(imp.id()))).unwrap();
        let line = list_line_for(&home, "ag_match1");
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":true"),
            "a matching fingerprint on a live pid must read as live: {line}"
        );
    }

    #[test]
    fn list_reports_missing_pid_file_as_dead() {
        // `kill -0 0` signals the shell's own process group and always
        // succeeds, so a missing pid file must not fall through to pid=0.
        let home = temp_home("nopid");
        mk_agent_dir(&home, "ag_nopid1");
        let line = list_line_for(&home, "ag_nopid1");
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":false"),
            "an agent dir with no pid file must read as dead: {line}"
        );
    }

    // --- attach exit loop ----------------------------------------------------

    #[test]
    fn attach_exits_when_pid_file_missing() {
        let home = temp_home("attach_nopid");
        mk_agent_dir(&home, "ag_att1");
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(attach_script("ag_att1"))
            .env("HOME", &home)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn attach");
        let exited = wait_exit(&mut child, 8);
        if !exited {
            kill_attach(&mut child, &home);
        }
        let _ = std::fs::remove_dir_all(&home);
        assert!(exited, "attach must terminate when the pid file is missing (kill -0 0 wedge)");
    }

    #[test]
    fn attach_exits_on_pid_reuse() {
        let home = temp_home("attach_reuse");
        let d = mk_agent_dir(&home, "ag_att2");
        let mut imp = unrelated_live_child();
        std::fs::write(d.join("pid"), format!("{}\n", imp.id())).unwrap();
        std::fs::write(d.join("fp"), "Thu Jan  1 00:00:00 1970\n").unwrap();
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(attach_script("ag_att2"))
            .env("HOME", &home)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn attach");
        let exited = wait_exit(&mut child, 8);
        if !exited {
            kill_attach(&mut child, &home);
        }
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            exited,
            "attach must treat a fingerprint mismatch as the agent being gone and exit"
        );
    }

    #[test]
    fn spawned_agent_records_fingerprint_and_reads_live_until_killed() {
        // The real spawn_script, with /bin/cat standing in for claude (it
        // blocks on the FIFO exactly like the CLI does).
        let home = temp_home("spawn_fp");
        let script = spawn_script("ag_spawn1", "/", "/bin/cat", &[], "{\"agent_id\":\"ag_spawn1\"}", &[]);
        let (out, err) = sh_home(&home, &script);
        let pid: u32 = out
            .lines()
            .find_map(|l| l.strip_prefix("HUT_PID "))
            .and_then(|p| p.trim().parse().ok())
            .unwrap_or_else(|| panic!("no HUT_PID; out={out:?} err={err:?}"));
        let fp = std::fs::read_to_string(home.join(".term-hut/agents/ag_spawn1/fp")).unwrap();
        assert!(!fp.trim().is_empty(), "spawn must record a start-time fingerprint");
        assert_eq!(fp.trim(), lstart_of(pid), "recorded fingerprint must be the process start time");
        assert!(
            list_line_for(&home, "ag_spawn1").contains("\"live\":true"),
            "a genuinely live agent must still read live"
        );
        let (alive_out, _) = sh_home(&home, &alive_script("ag_spawn1"));
        assert!(parse_alive(&alive_out), "send gate must pass for a live agent");
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        std::thread::sleep(Duration::from_millis(200));
        let (alive_out, _) = sh_home(&home, &alive_script("ag_spawn1"));
        assert!(!parse_alive(&alive_out), "send gate must fail once the agent is killed");
        assert!(list_line_for(&home, "ag_spawn1").contains("\"live\":false"));
        let _ = std::fs::remove_dir_all(&home);
    }

    // --- send-to-dead rejection ---------------------------------------------

    #[test]
    fn send_to_dead_agent_is_rejected_by_liveness_gate() {
        let home = temp_home("dead_send");
        let d = mk_agent_dir(&home, "ag_dead1");
        assert!(Command::new("mkfifo")
            .arg(d.join("in"))
            .status()
            .unwrap()
            .success());
        let dead = dead_pid();
        std::fs::write(d.join("pid"), format!("{dead}\n")).unwrap();
        std::fs::write(d.join("fp"), "Thu Jan  1 00:00:00 1970\n").unwrap();

        // Open the FIFO exactly as agent_attach does (rw so the write cannot
        // EPIPE, O_NONBLOCK so a full pipe polls). The write *succeeds* — the
        // bytes land in a buffer nobody will ever read — which is exactly why
        // the send path needs an explicit liveness gate.
        let f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(d.join("in"))
            .unwrap();
        {
            use std::os::fd::AsRawFd;
            let fd = f.as_raw_fd();
            unsafe {
                let flags = libc::fcntl(fd, libc::F_GETFL);
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
        }
        let mut w = Writer::Local(f);
        assert!(
            w.write_line("{\"type\":\"user\"}\n", Duration::from_secs(1)).is_ok(),
            "precondition: the raw FIFO write cannot detect a dead agent"
        );

        // The gate must say dead: recorded pid is gone (and the fingerprint
        // could never match a recycled pid).
        let (out, _err) = sh_home(&home, &alive_script("ag_dead1"));
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            !parse_alive(&out),
            "liveness gate must reject a send to a dead agent; probe said: {out:?}"
        );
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

/// The attached agent's id, host, and writer, cloned out so the caller works
/// with the map unlocked. See the note on `Attached::writer`.
fn send_target(
    state: &AgentState,
    anchor_id: &str,
) -> Result<(String, Option<SshConn>, Arc<Mutex<WriterSlot>>), String> {
    let guard = state.attached.lock().unwrap();
    let a = guard.get(anchor_id).ok_or("no agent attached")?;
    Ok((a.agent.clone(), a.conn.clone(), a.writer.clone()))
}

/// How long the pre-send liveness probe may take end to end — a hung remote
/// login shell (or a cold connect to a slow host) must not park agent_send:
/// the FIFO write after the probe is already bounded by WRITE_TIMEOUT, and an
/// unverifiable agent fails closed with honest text rather than hanging.
const ALIVE_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

// Fail a send up front when the agent process is gone. A FIFO write can't do
// this on its own (see alive_script); the probe costs one short exec on the
// agent's host — local `sh -c` or the pooled ssh connection, the latter under
// ALIVE_PROBE_TIMEOUT. Dead-process races are still possible in the
// probe→write gap, but the window shrinks from the attach loop's 2-3s poll to
// milliseconds, and the attach loop's own fingerprint check then surfaces
// claude://exit promptly.
fn ensure_alive(
    ssh_mgr: &ssh::SshManager,
    conn: Option<&SshConn>,
    agent_id: &str,
) -> Result<(), String> {
    let script = alive_script(agent_id);
    let probed: Result<Option<String>, String> = match conn {
        Some(c) => ssh_mgr
            .exec_deadline(c, &format!("\"$SHELL\" -lc {}", q(&script)), ALIVE_PROBE_TIMEOUT)
            .map(|r| r.map(|(out, _, _)| out)),
        None => run_script(ssh_mgr, None, &script).map(|(out, _)| Some(out)),
    };
    probe_verdict(probed)
}

/// Send one user turn to an attached agent. `content`, when present, is a
/// pre-built content-block array (e.g. pasted images + text) and takes
/// precedence over the plain `text` form. Verifies the agent process is
/// actually alive first: a write into the FIFO "succeeds" even when the agent
/// just died (the app holds the read end open), and a silently swallowed
/// message is worse than a visible failure — an Err here propagates through
/// the frontend's deliverTurn, which clears busy, renders the error, and marks
/// the message "not sent".
#[tauri::command(async)]
pub fn agent_send(
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    anchor_id: String,
    text: String,
    content: Option<serde_json::Value>,
) -> Result<(), String> {
    let (agent_id, conn, writer) = send_target(&state, &anchor_id)?;
    ensure_alive(&ssh_mgr, conn.as_ref(), &agent_id)?;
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
/// line. The frontend owns the wire shape; this just delivers it — except
/// that permission responses are liveness-gated like user turns (see
/// control_needs_liveness for which messages pay the probe and why
/// interrupts don't).
#[tauri::command(async)]
pub fn agent_control(
    state: State<'_, AgentState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    anchor_id: String,
    msg: serde_json::Value,
) -> Result<(), String> {
    let (agent_id, conn, writer) = send_target(&state, &anchor_id)?;
    if control_needs_liveness(&msg) {
        ensure_alive(&ssh_mgr, conn.as_ref(), &agent_id)?;
    }
    write_slot(&writer, &format!("{msg}\n"))
}
