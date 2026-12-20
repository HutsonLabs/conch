// agents: detached agents on this machine (plan, "Capabilities": `agents`),
// from src-tauri/src/agents.rs and new_agent.rs.
// See docs/detached-agents.md for the design. The app's local list runs
// through here; its spawn and the new-agent launch still run the app's own
// copies of the same snippets.
//
// An agent is a process in a directory: `~/.conch/agents/<id>/` (`app_dir`)
// holds the FIFO it reads (`in`), its NDJSON stream (`out.ndjson`),
// `err.log`, `meta.jsonl` (JSON patches, merged last-wins), and `pid` +
// `fp` (the process start-time fingerprint, so a recycled pid never reads
// as a live agent). Spawned agents are nohup'd and outlive their spawner.
// The shell snippets are the app's, run here through `/bin/sh` with the
// host's `HOME` and `PATH`, so the directory an SSH host and the laptop
// write is the same shape.
//
// `new_agent_launch` is the new-agent dialog's seam: it writes the opening
// prompt under `~/.term-hut/prompts/` (the app dir's, by either name) and runs the printed
// `conch agent run …` line verbatim (`th agent run …` too), after refusing
// anything that isn't one.

use std::io::Read;
use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::CoreError;

/// Where agent dirs live, under the app dir (`crate::app_dir`).
pub const AGENTS_DIR: &str = "agents";

/// Where opening prompts live, under the app dir.
pub const PROMPT_DIR: &str = "prompts";

/// Dead agents untouched for this long are pruned by `list`.
const PRUNE_AFTER_SECS: u64 = 14 * 24 * 60 * 60;

/// The runtime a dir declares when nobody said otherwise.
const DEFAULT_RUNTIME: &str = "claude";

/// The machine's environment the agent scripts run in: the home whose
/// app dir they use, and the PATH that resolves `claude` and `th`.
#[derive(Debug, Clone)]
pub struct Host {
    pub home: PathBuf,
    pub path: String,
}

impl Host {
    /// This process's `$HOME` and `$PATH`.
    pub fn current() -> Result<Host, CoreError> {
        let home = std::env::var_os("HOME").ok_or_else(|| CoreError::Io("no HOME".into()))?;
        let path = std::env::var("PATH").unwrap_or_default();
        Ok(Host { home: PathBuf::from(home), path })
    }

    /// Run a short-lived snippet through `/bin/sh` with this host's HOME and
    /// PATH, answering (stdout, stderr).
    pub(crate) fn run(&self, script: &str) -> Result<(String, String), CoreError> {
        let out = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .env("HOME", &self.home)
            .env("PATH", &self.path)
            .output()?;
        Ok((
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        ))
    }
}

// --- shell snippets ---------------------------------------------------------------

/// Single-quote for a POSIX shell (close, escape, reopen).
pub(crate) fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// Process identity, not just pid: pids get recycled (reboot, wraparound), so
// a bare `kill -0 <recorded pid>` can resurrect a dead agent as "live" when an
// unrelated process now owns the number. The spawn script therefore records
// the process *start time* next to the pid (`fp`, one `ps -o lstart=` line —
// second-resolution and stable for the life of the process, identical output
// on macOS and Linux), and every liveness probe re-derives it and compares:
// pid gone OR fingerprint mismatch ⇒ dead. A reboot changes every start time,
// so pid reuse across reboots is covered without a separate boot-time check.
//
// hut_fp <pid>   → that pid's current start-time fingerprint (empty if gone).
//                  TZ and LC_ALL are pinned because `ps` renders lstart in
//                  the invoking environment's timezone and locale: without
//                  the pins a TZ or LANG change between spawn and probe would
//                  re-render the same instant as a different string and
//                  declare every live agent dead. Where `ps -o lstart=` is
//                  unsupported (busybox/alpine), fall back to
//                  /proc/<pid>/stat field 22 — starttime in jiffies since
//                  boot. The `sed` past the last ')' guards against spaces in
//                  the comm field. (HUT_PROC is a test hook.)
// hut_alive <dir>→ exit 0 iff <dir>'s recorded pid is alive AND matches fp
//                  (a non-numeric/missing/0 pid is dead — `kill -0 0` would
//                  signal our own process group and always "succeed"). A
//                  missing fp on a live pid is *backfilled* once from the
//                  current process, so agents spawned before fingerprints
//                  existed aren't orphaned mid-run; every probe after that
//                  enforces the recorded fingerprint.
pub(crate) const LIVENESS_FNS: &str = r#"hut_fp() {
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

/// Agent ids reach a shell in a path; keep them to a shape that cannot mean
/// anything but a directory name.
fn valid_id(id: &str) -> bool {
    id.starts_with("ag_") && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub(crate) fn check_id(id: &str) -> Result<(), CoreError> {
    if valid_id(id) {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad agent id: {id}")))
    }
}

/// Env names are spliced into the spawn script as `export NAME=…` (only the
/// value is quoted), so a name must be a plain shell variable name:
/// `[A-Za-z_][A-Za-z0-9_]*`. Anything else would be shell structure.
fn check_env_name(name: &str) -> Result<(), CoreError> {
    let mut chars = name.chars();
    let ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid(format!("bad env name: {name}")))
    }
}

/// The agent's dir, for a script that ran [`app_dir::SHELL_RESOLVE`].
///
/// [`app_dir::SHELL_RESOLVE`]: crate::app_dir::SHELL_RESOLVE
fn dir_expr(id: &str) -> String {
    format!("\"$HUT_APP_DIR/{AGENTS_DIR}/{id}\"")
}

// Create the agent dir + FIFO, write the launcher, and nohup it. Echoes
// "HUT_PID <pid>" on success. `claude_bin` is an absolute path when already
// resolved; empty means "resolve it from PATH on the host".
//
// The host provenance patch is appended by the script, not baked into `meta`,
// because the agent's host is wherever this script executes. `tr -cd` clamps
// it to JSON-safe characters so a hostile hostname cannot corrupt meta.jsonl.
//
// CLAUDE_CODE_ENABLE_TODO_TOOLS: CLI 2.1.233 withdrew TodoWrite/Task* from
// newer models by default, which would silently blank the inline checklist
// for agents on those models. The variable is the CLI's own opt-back-in and a
// no-op on older CLIs and models, so it is exported unconditionally.
fn spawn_script(
    id: &str,
    cwd: &str,
    claude_bin: &str,
    args: &[String],
    meta: &str,
    env: &[(String, String)],
) -> String {
    let argv = args.iter().map(|a| q(a)).collect::<Vec<_>>().join(" ");
    let exports = env.iter().map(|(k, v)| format!("export {k}={}\n", q(v))).collect::<String>();
    format!(
        r#"set -e
{fns}{app_dir}AGDIR={dir}
HUT_CWD={cwd}
HUT_CLAUDE={bin}
mkdir -p "$AGDIR"
[ -p "$AGDIR/in" ] || mkfifo "$AGDIR/in"
: >> "$AGDIR/out.ndjson"
: >> "$AGDIR/err.log"
printf '%s\n' {meta} >> "$AGDIR/meta.jsonl"
HUT_HOST=$(hostname -s 2>/dev/null || uname -n 2>/dev/null || echo unknown)
printf '{{"host":"%s"}}\n' "$(printf '%s' "$HUT_HOST" | tr -cd 'A-Za-z0-9._-')" >> "$AGDIR/meta.jsonl"
if [ -z "$HUT_CLAUDE" ]; then HUT_CLAUDE=$(command -v claude || true); fi
if [ -z "$HUT_CLAUDE" ]; then echo "claude CLI not found on PATH" >&2; exit 1; fi
cat > "$AGDIR/run.sh" <<'HUT_RUN_EOF'
cd "$HUT_CWD" 2>/dev/null || true
exec 0<>"$AGDIR/in"
exec "$HUT_CLAUDE" "$@" >>"$AGDIR/out.ndjson" 2>>"$AGDIR/err.log"
HUT_RUN_EOF
export AGDIR HUT_CWD HUT_CLAUDE
export CLAUDE_CODE_ENABLE_TODO_TOOLS=1
{exports}nohup sh "$AGDIR/run.sh" {argv} >/dev/null 2>&1 &
printf '%s\n' "$!" > "$AGDIR/pid"
hut_fp "$!" > "$AGDIR/fp"
if kill -0 "$!" 2>/dev/null && [ ! -s "$AGDIR/fp" ]; then
  kill "$!" 2>/dev/null || true
  case "$AGDIR" in
    */.conch/agents/*|*/.term-hut/agents/*) rm -rf "$AGDIR" ;;
  esac
  echo "cannot fingerprint agent process on this host (no 'ps -o lstart=' and no /proc) — refusing to start an untrackable agent" >&2
  exit 1
fi
printf 'HUT_PID %s\n' "$!"
"#,
        fns = LIVENESS_FNS,
        app_dir = crate::app_dir::SHELL_RESOLVE,
        dir = dir_expr(id),
        cwd = q(cwd),
        bin = q(claude_bin),
        meta = q(meta),
    )
}

// One NDJSON line per agent: liveness, size, last activity, and every
// meta.jsonl patch as an array for the caller to merge. Also prunes long-dead
// agent dirs; the rm only ever sees a path the glob produced.
fn list_script() -> String {
    format!(
        r#"{fns}{app_dir}root="$HUT_APP_DIR/{agents}"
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
  # GNU/busybox first: GNU `stat -f` is --file-system and succeeds, printing
  # filesystem info that kills the arithmetic below; BSD rejects -c instead.
  mt=$(stat -c %Y "$d/out.ndjson" 2>/dev/null || stat -f %m "$d/out.ndjson" 2>/dev/null || echo 0)
  case "$mt" in ''|*[!0-9]*) mt=0;; esac
  if [ "$live" = false ] && [ $((now - mt)) -gt {prune} ]; then rm -rf "$d"; continue; fi
  printf '{{"id":"%s","live":%s,"pid":%s,"bytes":%s,"mtime":%s,"meta":[' "$id" "$live" "$pid" "$sz" "$mt"
  awk 'NF{{printf "%s%s", sep, $0; sep=","}}' "$d/meta.jsonl"
  printf ']}}\n'
done
"#,
        fns = LIVENESS_FNS,
        app_dir = crate::app_dir::SHELL_RESOLVE,
        agents = AGENTS_DIR,
        prune = PRUNE_AFTER_SECS,
    )
}

// --- spawn --------------------------------------------------------------------------

/// Everything a spawn needs (agents.rs SpawnParams, unchanged).
#[derive(Debug, Clone)]
pub struct SpawnParams {
    pub agent_id: String,
    pub cwd: String,
    pub permission_mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub resume: Option<String>,
    pub fork: bool,
    pub label: Option<String>,
    pub cross_session_inbound: Option<String>,
    /// Absolute path when already resolved; empty means "resolve `claude`
    /// from the host's PATH".
    pub claude_bin: String,
    /// Extra env exported to the agent for its lifetime.
    pub env: Vec<(String, String)>,
    /// Who initiated the spawn: "user" or "cron".
    pub started_by: String,
    /// The runtime the dir declares; empty is "claude".
    pub runtime: String,
}

impl Default for SpawnParams {
    fn default() -> Self {
        SpawnParams {
            agent_id: String::new(),
            cwd: String::new(),
            permission_mode: None,
            model: None,
            effort: None,
            resume: None,
            fork: false,
            label: None,
            cross_session_inbound: None,
            claude_bin: String::new(),
            env: Vec::new(),
            started_by: "user".into(),
            runtime: DEFAULT_RUNTIME.into(),
        }
    }
}

/// A fresh agent id: `ag_` + millis in base36 + 6 random base36 chars.
pub fn mint_agent_id() -> String {
    fn base36(mut n: u128) -> String {
        const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
        if n == 0 {
            return "0".into();
        }
        let mut s = Vec::new();
        while n > 0 {
            s.push(D[(n % 36) as usize]);
            n /= 36;
        }
        s.reverse();
        String::from_utf8(s).unwrap()
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    // Entropy from the kernel; the clock's nanos as a last resort.
    let mut b = [0u8; 8];
    let rand = std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut b))
        .map(|_| u64::from_le_bytes(b) as u128)
        .unwrap_or(now.subsec_nanos() as u128);
    let mut tail = base36(rand);
    tail.truncate(6);
    format!("ag_{}{}", base36(now.as_millis()), tail)
}

// The exact `claude` argv for a spawn, identical on every transport and
// every caller. Errors are the pre-flight validations that must fail before
// any script reaches a shell.
fn spawn_args(p: &SpawnParams) -> Result<Vec<String>, CoreError> {
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        // Depth-2+ subagent activity is only forwarded when asked for.
        "--forward-subagent-text".into(),
        // Echo every user turn back on stdout, so out.ndjson holds both
        // sides of the conversation.
        "--replay-user-messages".into(),
        "--permission-mode".into(),
        p.permission_mode.as_deref().unwrap_or("default").into(),
    ];
    // Empty = "whatever the CLI would pick on its own".
    if let Some(m) = p.model.as_deref().filter(|s| !s.is_empty()) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = p.effort.as_deref().filter(|s| !s.is_empty()) {
        args.push("--effort".into());
        args.push(e.into());
    }
    // Cross-session inbound policy: rides `--settings`, which outranks the
    // CLI's default. Pinned to the CLI's enum, since it is interpolated into
    // JSON a shell later carries.
    if let Some(v) = p.cross_session_inbound.as_deref().filter(|s| !s.is_empty()) {
        if !matches!(v, "accept" | "hold" | "refuse") {
            return Err(CoreError::Invalid(format!("bad crossSessionInbound value: {v}")));
        }
        args.push("--settings".into());
        args.push(format!(r#"{{"crossSessionInbound":"{v}"}}"#));
    }
    // Tool-permission checks over the stdin/stdout control channel, so they
    // land in out.ndjson rather than being resolved inside the process.
    args.push("--permission-prompt-tool".into());
    args.push("stdio".into());
    if let Some(id) = p.resume.as_deref().filter(|s| !s.is_empty()) {
        args.push("--resume".into());
        args.push(id.into());
        if p.fork {
            args.push("--fork-session".into());
        }
    }
    Ok(args)
}

// The meta.jsonl line written at spawn: the identity any device reads without
// attaching, and (with the host patch the script appends) the run's
// provenance.
fn spawn_meta(p: &SpawnParams) -> String {
    json!({
        "agent_id": p.agent_id,
        "cwd": p.cwd,
        "label": p.label.clone().unwrap_or_default(),
        "permission_mode": p.permission_mode.clone().unwrap_or_else(|| "default".into()),
        "model": p.model.clone().unwrap_or_default(),
        "started_by": p.started_by,
        "runtime": if p.runtime.trim().is_empty() { DEFAULT_RUNTIME } else { p.runtime.trim() },
        "started_at": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    })
    .to_string()
}

/// Spawn a detached agent on `host`. Returns its pid. Ids, env names and
/// options are validated before any script runs.
pub fn spawn(host: &Host, p: &SpawnParams) -> Result<u32, CoreError> {
    check_id(&p.agent_id)?;
    for (k, _) in &p.env {
        check_env_name(k)?;
    }
    let args = spawn_args(p)?;
    let script = spawn_script(&p.agent_id, &p.cwd, &p.claude_bin, &args, &spawn_meta(p), &p.env);
    let (out, err) = host.run(&script)?;
    let pid = out
        .lines()
        .find_map(|l| l.strip_prefix("HUT_PID "))
        .and_then(|p| p.trim().parse::<u32>().ok());
    match pid {
        Some(p) if p > 0 => Ok(p),
        _ => Err(script_failure(&err, "agent failed to start")),
    }
}

/// Write the opening user turn into agent `agent_id`'s FIFO under `home`'s app
/// dir, one NDJSON line, with no `origin`: only a human-typed prompt may claim
/// `{"kind":"human"}`. `conch agent run` (the app's CLI and conch-server's)
/// calls it right after [`spawn`].
///
/// Not the GUI's read-write open: a FIFO's buffered bytes die with its last
/// open descriptor, and the caller exits right after the write, so a prompt
/// written before the agent's own `exec 0<>` would vanish. A write-only open
/// only succeeds once a reader holds the other end (the agent, which then
/// keeps the pipe alive), and is made nonblocking and polled against a
/// deadline (ENXIO: no reader yet), so an agent that died at birth can't
/// wedge the caller.
pub fn deliver_prompt(home: &std::path::Path, agent_id: &str, prompt: &str) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let fifo = crate::app_dir::under(home).join(AGENTS_DIR).join(agent_id).join("in");
    let msg = json!({
        "type": "user",
        "message": { "role": "user", "content": prompt },
        "parent_tool_use_id": null,
    });
    let line = format!("{msg}\n");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut f = loop {
        match std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(&fifo) {
            Ok(f) => break f,
            Err(e) => {
                if std::time::Instant::now() >= deadline {
                    return Err(format!("agent started but never opened its input — prompt not delivered: {e}"));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    };
    // The fd stays O_NONBLOCK, so a prompt larger than the pipe buffer polls
    // in bounded steps instead of parking on an agent that stopped draining.
    let bytes = line.as_bytes();
    let mut off = 0;
    while off < bytes.len() {
        match f.write(&bytes[off..]) {
            Ok(0) => return Err("agent input closed before the prompt was delivered".into()),
            Ok(n) => off += n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err("agent stopped reading its input — prompt not delivered".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(format!("prompt could not be delivered: {e}")),
        }
    }
    Ok(())
}

/// The two lines `conch agent run` prints (docs/mockups/agentic-os/
/// 04-unattended.html): where the agent lives, then that the shell is free to
/// go. `app` is the app dir's name under `~` (`.conch`, or `.term-hut`).
pub fn spawn_report(agent_id: &str, pid: u32, app: &str) -> [String; 2] {
    [
        format!("{agent_id} · spawned · pid {pid} · ~/{app}/agents/{agent_id}/"),
        "✓ detached — it keeps running after this shell exits".into(),
    ]
}

/// Who started a spawn, for its meta's provenance: `cron` when `CRON` is set
/// or the process has neither a tty on 0/1/2 nor `$TERM` (cron's bare
/// environment), else `user`. Ties go to `user`.
pub fn detect_started_by(any_tty: bool, term_set: bool, cron_env: bool) -> &'static str {
    if cron_env || (!any_tty && !term_set) {
        "cron"
    } else {
        "user"
    }
}

/// A script's own error line when it printed one, `fallback` otherwise.
fn script_failure(stderr: &str, fallback: &str) -> CoreError {
    let err = stderr.trim();
    CoreError::Process(if err.is_empty() { fallback.to_string() } else { err.to_string() })
}

// --- list, stop, forget --------------------------------------------------------------

/// Every agent on `host`, live or dead, newest stream first: one
/// `{ id, live, pid, bytes, mtime, meta, turns, midTurn }` row each, `meta`
/// merged last-wins, `turns`/`midTurn` from its stream
/// (`history::turn_state`: an agent between turns is idle). Dead agents
/// untouched for 14 days are pruned on the way.
pub fn list(host: &Host) -> Result<Vec<Value>, CoreError> {
    let (out, _) = host.run(&list_script())?;
    let dir = crate::app_dir::under(&host.home).join(AGENTS_DIR);
    let mut agents: Vec<Value> = out
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .map(|mut v| {
            v["meta"] = merge_meta(v.get("meta"));
            if let Some(id) = v.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) {
                let (turns, mid) = crate::history::turn_state(&dir.join(id).join("out.ndjson"));
                v["turns"] = json!(turns);
                v["midTurn"] = json!(mid);
            }
            v
        })
        .collect();
    agents.sort_by_key(|a| std::cmp::Reverse(a["mtime"].as_u64().unwrap_or(0)));
    Ok(agents)
}

/// Last-wins merge of one agent's meta.jsonl patches into the single meta
/// object the frontend renders.
fn merge_meta(meta: Option<&Value>) -> Value {
    let mut acc = serde_json::Map::new();
    for patch in meta.and_then(Value::as_array).into_iter().flatten() {
        if let Some(obj) = patch.as_object() {
            acc.extend(obj.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
    }
    Value::Object(acc)
}

// --- new_agent_launch --------------------------------------------------------------------

/// The new-agent dialog's launch.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRequest {
    /// The dialog's printed `th agent run …` line, run verbatim.
    pub command: String,
    pub prompt: String,
    /// `~/.term-hut/prompts/<slug>.md`.
    pub prompt_path: String,
    /// Stage the prompt file and run nothing (the scheduled path).
    #[serde(default)]
    pub write_only: bool,
}

/// What a launch reports back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchReport {
    /// Parsed from `th agent run`'s report; None when write-only.
    pub agent_id: Option<String>,
    pub pid: Option<u32>,
    /// The CLI's stdout lines, verbatim.
    pub report: Vec<String>,
}

/// Accept exactly the shapes ui/src/newAgent.js's assembler emits and
/// nothing with more power: a `conch agent run` (or `th agent run`) prefix, bare tokens from the
/// assembler's bare set, and double-quoted strings whose `$ ` \` " \\` are
/// backslash-escaped. Everything a shell would treat as structure is
/// refused outside (and unescaped inside) those quotes, so the string handed
/// to `sh -c` can only ever run the one command it prints as.
fn validate_command(command: &str) -> Result<(), String> {
    let c = command.trim();
    if agent_run_args(c).is_none() {
        return Err("not a `conch agent run` command".into());
    }
    let mut chars = c.chars();
    let mut in_dq = false;
    while let Some(ch) = chars.next() {
        if in_dq {
            match ch {
                '\\' => {
                    if chars.next().is_none() {
                        return Err("dangling backslash in command".into());
                    }
                }
                '"' => in_dq = false,
                '$' | '`' => return Err("unescaped shell expansion in command".into()),
                _ => {}
            }
        } else {
            match ch {
                '"' => in_dq = true,
                ' ' => {}
                _ if ch.is_ascii_alphanumeric() => {}
                '@' | '%' | '_' | '+' | '=' | ':' | ',' | '.' | '/' | '~' | '-' => {}
                _ => return Err(format!("refusing shell metacharacter {ch:?} in command")),
            }
        }
    }
    if in_dq {
        return Err("unterminated quote in command".into());
    }
    Ok(())
}

/// The CLI's names, newest first: the dialog writes `conch agent run …`
/// since 27.1, and `th agent run …` lines (users' crontabs, a dialog from an
/// older app) are accepted forever.
pub const CLI_NAMES: [&str; 2] = ["conch", "th"];

/// What follows `conch agent run ` (or `th agent run `) in `command`, or None
/// when it is neither.
pub fn agent_run_args(command: &str) -> Option<&str> {
    CLI_NAMES.iter().find_map(|n| command.strip_prefix(n)?.strip_prefix(" agent run "))
}

/// The shell prelude a host runs a launch line under: a host whose CLI
/// predates `conch` has only `th` on PATH, so there `conch` is a function
/// that runs `th`. The printed line itself still runs verbatim.
pub const CONCH_FALLBACK: &str = "command -v conch >/dev/null 2>&1 || conch() { th \"$@\"; }";

/// `~/.term-hut/prompts/<slug>.md` (what the dialog writes, which every
/// release reads) or `~/.conch/prompts/<slug>.md`, slug in [a-z0-9-]: the
/// only places a launch will ever write. The app dir name and the slug.
pub fn validate_prompt_path(p: &str) -> Result<(&'static str, &str), String> {
    let (name, rest) = [crate::app_dir::LEGACY_NAME, crate::app_dir::NAME]
        .into_iter()
        .find_map(|name| Some((name, p.strip_prefix("~/")?.strip_prefix(name)?.strip_prefix("/prompts/")?)))
        .ok_or_else(|| format!("prompt path must be ~/.term-hut/prompts/<slug>.md, got {p}"))?;
    let slug = rest.strip_suffix(".md").ok_or_else(|| format!("prompt path must be ~/.term-hut/prompts/<slug>.md, got {p}"))?;
    if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err(format!("prompt file name must be a [a-z0-9-] slug, got {slug:?}"));
    }
    Ok((name, slug))
}

/// The file a launch's prompt path names under `home`, exactly where the
/// launch line will read it. The app dir is resolved first, so on a fresh
/// home `~/.term-hut` is already the link to `~/.conch` (`app_dir::under`).
pub fn prompt_file(home: &std::path::Path, prompt_path: &str) -> Result<PathBuf, String> {
    let (name, slug) = validate_prompt_path(prompt_path)?;
    crate::app_dir::under(home);
    Ok(home.join(name).join(PROMPT_DIR).join(format!("{slug}.md")))
}

/// Pull (agent_id, pid) out of `th agent run`'s report, whose first line is
/// `<id> · spawned · pid <pid> · <dir>`.
fn parse_spawn(out: &str) -> (Option<String>, Option<u32>) {
    let Some(line) = out.lines().map(str::trim).find(|l| l.contains(" · spawned · ")) else {
        return (None, None);
    };
    let id = line.split(" · ").next().map(str::to_string).filter(|s| !s.is_empty());
    let pid = line
        .split(" · ")
        .find_map(|part| part.strip_prefix("pid "))
        .and_then(|p| p.trim().parse::<u32>().ok());
    (id, pid)
}

/// Write the prompt, then (unless write-only) run the command on `host`.
pub fn new_agent_launch(host: &Host, req: &LaunchRequest) -> Result<LaunchReport, CoreError> {
    validate_command(&req.command).map_err(CoreError::Refused)?;
    let file = prompt_file(&host.home, &req.prompt_path).map_err(CoreError::Refused)?;
    if req.prompt.trim().is_empty() {
        // The CLI's own refusal, verbatim.
        return Err(CoreError::Refused("the prompt is empty — the agent would sit idle forever".into()));
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(&file, &req.prompt)?;
    if req.write_only {
        return Ok(LaunchReport {
            agent_id: None,
            pid: None,
            report: vec![format!("prompt written to {}", req.prompt_path)],
        });
    }
    // The printed line, verbatim, through `sh`: `~` and the quoted label
    // mean exactly what they would in a terminal or a crontab. TERM is
    // pinned when absent: the CLI reads "no TTY and no TERM" as cron, and
    // this launch is the user's.
    let (out, err) =
        host.run(&format!("export TERM=\"${{TERM:-dumb}}\"; {CONCH_FALLBACK}; {}", req.command.trim()))?;
    let (agent_id, pid) = parse_spawn(&out);
    if agent_id.is_none() {
        return Err(script_failure(&err, "agent failed to start"));
    }
    let report = out.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    Ok(LaunchReport { agent_id, pid, report })
}

// The liveness fingerprint the listing enforces, driven through the listing
// script itself under a scratch $HOME with the environment a case needs (a
// `ps` without `lstart`, a fake /proc, another locale), which `Host::run`
// doesn't pass through.
#[cfg(test)]
mod app_dir_tests {
    use super::*;

    /// The agent dir is the host's app dir by whichever name it has, and the
    /// rm guard after a failed fingerprint accepts both.
    #[test]
    fn the_spawn_scripts_resolve_the_app_dir_and_guard_both_names() {
        let s = spawn_script("ag_x", "/w", "", &[], "{}", &[]);
        assert!(s.contains(crate::app_dir::SHELL_RESOLVE), "{s}");
        assert!(s.contains("AGDIR=\"$HUT_APP_DIR/agents/ag_x\""), "{s}");
        assert!(s.contains("*/.conch/agents/*|*/.term-hut/agents/*) rm -rf \"$AGDIR\" ;;"), "{s}");
        assert!(list_script().contains("root=\"$HUT_APP_DIR/agents\""));
    }

    #[test]
    fn a_prompt_path_under_either_name_is_written_where_it_names() {
        let home = std::env::temp_dir().join(format!("hut-pp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let old = prompt_file(&home, "~/.term-hut/prompts/a-b.md").unwrap();
        assert_eq!(old, home.join(".term-hut/prompts/a-b.md"));
        assert_eq!(prompt_file(&home, "~/.conch/prompts/a-b.md").unwrap(), home.join(".conch/prompts/a-b.md"));
        // Fresh: resolving made ~/.conch, and the old name is its link.
        assert!(std::fs::symlink_metadata(home.join(".term-hut")).unwrap().file_type().is_symlink());
        assert!(prompt_file(&home, "~/.conch/agents/x.md").is_err());
        let _ = std::fs::remove_dir_all(&home);
    }
}

#[cfg(test)]
mod liveness_tests {
    use super::*;
    use std::path::Path;
    use std::process::Child;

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
        let d = crate::app_dir::under(home).join("agents").join(id);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("meta.jsonl"), format!("{{\"agent_id\":\"{id}\"}}\n")).unwrap();
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        std::fs::write(d.join("err.log"), "").unwrap();
        d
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

    // Run a snippet under a scratch $HOME with extra env (PATH stubs, the
    // HUT_PROC test hook, a locale).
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

    // One agent's row out of list_script — the only surface the liveness
    // fingerprint has left, so every probe assertion below reads it.
    fn list_line_env(home: &Path, id: &str, env: &[(&str, String)]) -> String {
        let (out, err) = sh_home_env(home, &list_script(), env);
        out.lines()
            .find(|l| l.contains(&format!("\"id\":\"{id}\"")))
            .unwrap_or_else(|| panic!("no list line for {id}; stdout={out:?} stderr={err:?}"))
            .to_string()
    }

    fn list_line_for(home: &Path, id: &str) -> String {
        list_line_env(home, id, &[])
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
        let line = list_line_env(&home, "ag_bb1", &env);
        let fp = std::fs::read_to_string(d.join("fp")).unwrap_or_default();
        // Stable across probes: a second run against the same fake proc must
        // still agree with the backfilled fp.
        let line2 = list_line_env(&home, "ag_bb1", &env);
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":true"),
            "fallback fingerprint must keep a live agent live: {line}"
        );
        assert!(
            fp.trim() == "j424242",
            "fp must be the /proc starttime fingerprint, got {fp:?}"
        );
        assert!(
            line2.contains("\"live\":true"),
            "fallback must be stable across probes: {line2}"
        );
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
        let line = list_line_env(&home, "ag_loc1", &[("LC_ALL", "C".into())]);
        assert!(line.contains("\"live\":true"), "precondition: live under the recording locale");
        // …then probe under a different one.
        let line = list_line_env(&home, "ag_loc1", &[("LC_ALL", "fr_FR.UTF-8".into())]);
        let _ = imp.kill();
        let _ = imp.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            line.contains("\"live\":true"),
            "a locale change must not change a live agent's fingerprint: {line}"
        );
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
}
