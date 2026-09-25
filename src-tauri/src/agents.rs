// Detached agents. See docs/detached-agents.md for the full design.
//
// An agent is a process in a directory, and this file is runtime-neutral about
// which process that is: every dir declares its runtime in meta.jsonl
// (`{"runtime":"claude"}`), so a reader knows how to interpret the output it
// finds there (adapters/). What lives here is spawn, list, stop, forget and
// prune — the lifecycle, not the conversation.
//
// A spawned process no longer lives or dies with the app. It runs `nohup`'d
// behind a FIFO in $HOME/.term-hut/agents/<agent_id>/, writing its NDJSON
// stdout to an append-only out.ndjson. Nothing here holds that stream open:
// readers derive state from the directory on demand (fleet.rs, agent_context.rs)
// and writers address an agent by id, opening the FIFO for one line and letting
// go again (answers.rs).
//
// The same shell snippets drive local and remote agents — the only difference
// is whether they run through `sh -c` here or `"$SHELL" -lc` over an ssh exec
// channel — so a caller never has to know which host an agent is on. This
// machine's list, stop and forget go through hut_core::agents, the copy
// hut-server runs on a remote host; the ssh arm and the headless spawn
// (`th agent run`) still run the snippets below.

use std::process::Command;

use tauri::State;

use crate::ssh::{self, SshConn};

/// Dead agents untouched for this long are pruned by `agents_list`.
const PRUNE_AFTER_SECS: u64 = 14 * 24 * 60 * 60;

// --- Shell snippets --------------------------------------------------------

// Single-quote for a POSIX shell (close, escape, reopen).
pub(crate) fn q(s: &str) -> String {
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

// Create the agent dir + FIFO, write the launcher, and nohup it. Echoes
// "HUT_PID <pid>" on success. `claude_bin` is an absolute path when we already
// resolved one (local); empty means "resolve it from PATH on the host".
//
// The host provenance patch is appended by the script, not baked into `meta`
// in Rust, because the two run on different machines for an ssh spawn: the
// agent's host is wherever this script executes, and the GUI machine's
// hostname would be a lie. `tr -cd` clamps it to JSON-safe characters so a
// hostile hostname cannot corrupt meta.jsonl.
//
// CLAUDE_CODE_ENABLE_TODO_TOOLS: CLI 2.1.233 withdrew TodoWrite/Task* from
// Opus 4.8 / Sonnet 5 / Fable 5 and newer models by default, which would
// silently blank the inline checklist and the docked todo strip for agents on
// those models. The variable is the CLI's own opt-back-in and a no-op on
// older CLIs and models, so it is exported unconditionally
// (claude-2.1.237-protocol-notes.md §2).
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

// --- Running a snippet on either host --------------------------------------

// Run a short-lived snippet on an ssh host and return (stdout, stderr),
// through a login shell so the host's PATH is loaded. This machine's agents
// go through hut_core::agents (the same snippets, the same code hut-server
// runs on a remote), and `run_local` below.
fn run_script(
    ssh_mgr: &ssh::SshManager,
    conn: &SshConn,
    script: &str,
) -> Result<(String, String), String> {
    let (out, err, _) = ssh_mgr.exec(conn, &format!("\"$SHELL\" -lc {}", q(script)))?;
    Ok((out, err))
}

/// This machine, as hut_core::agents sees it: our `$HOME` and `$PATH`.
fn local_host() -> Result<hut_core::agents::Host, String> {
    hut_core::agents::Host::current().map_err(|e| e.to_string())
}

/// A snippet through `sh -c` on this machine: no SshManager, no Tauri — the
/// runner `th agent run` hands to [`spawn_with`] when the app never starts.
pub fn run_local(script: &str) -> Result<(String, String), String> {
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

// --- Headless spawn --------------------------------------------------------
// Everything between a spawn request and a running detached agent, with no
// Tauri app and no SshManager in sight: `th agent run` (cron's entrypoint)
// builds a SpawnParams and hands spawn_with a plain local runner, while the
// GUI's agent_spawn command below wraps the same function around run_script's
// two transports. One arg contract, one meta shape, one script — factored so
// the two paths cannot drift.

/// Everything a spawn needs, free of Tauri types.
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
    /// Absolute path when the caller already resolved one; empty means
    /// "resolve from PATH on the host" (the spawn script's `command -v`).
    pub claude_bin: String,
    /// Extra env exported to the agent for its lifetime (IDE integration).
    pub env: Vec<(String, String)>,
    /// Run provenance: who initiated this spawn — `"user"` (someone in the
    /// GUI or at a shell) or `"cron"` (an unattended scheduler; the CLI's
    /// heuristic decides, see cli.rs detect_started_by). Written into the
    /// spawn-time meta so any device can render "started by cron" without
    /// attaching.
    pub started_by: String,
    /// Which runtime this agent runs — the name an adapter is chosen by when
    /// the fleet reads the dir later (adapters::adapter_for). Empty is
    /// `claude`, which is also what every dir written before the field
    /// existed means.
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
            runtime: crate::adapters::DEFAULT_RUNTIME.into(),
        }
    }
}

/// Mint a fresh agent id, same shape as the frontend's (ui/src/agents.js):
/// `ag_` + millis in base36 + 6 random base36 chars. The CLI needs a handle
/// before the spawned CLI ever reports a session_id, exactly like the GUI.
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
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // Entropy from the same well the web token uses; nanos as a last resort.
    let rand = crate::cli::random_hex()
        .ok()
        .and_then(|h| u128::from_str_radix(&h[..16], 16).ok())
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos() as u128)
                .unwrap_or(0)
        });
    let mut tail = base36(rand);
    tail.truncate(6);
    format!("ag_{}{}", base36(ms), tail)
}

// The exact `claude` argv for a spawn, identical on every transport and every
// caller. Errors are the pre-flight validations that must fail before any
// script reaches a shell.
fn spawn_args(p: &SpawnParams) -> Result<Vec<String>, String> {
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        // Depth-2+ subagent activity is only forwarded when asked for
        // (CLI 2.1.219+); without this a nested Task's messages never reach
        // out.ndjson at all, so no reader of the dir can ever show them.
        "--forward-subagent-text".into(),
        // Echo every user turn back on stdout, so out.ndjson holds the
        // user's side of the conversation and not just the agent's. Without
        // it every reader of the dir — the fleet's state derivation, the
        // transcript view — sees answers to questions it cannot show.
        "--replay-user-messages".into(),
        "--permission-mode".into(),
        p.permission_mode.as_deref().unwrap_or("default").into(),
    ];
    // Empty string = "whatever the CLI would pick on its own", so the picker's
    // default option stays a true passthrough rather than pinning a model.
    if let Some(m) = p.model.as_deref().filter(|s| !s.is_empty()) {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(e) = p.effort.as_deref().filter(|s| !s.is_empty()) {
        args.push("--effort".into());
        args.push(e.into());
    }
    // Cross-session inbound policy (CLI 2.1.224). A held peer message has no
    // stream-json surface — the approval card is TUI-only — so in a detached
    // agent it parks until dialogExpiry and silently drops. When the user
    // picked a policy it rides `--settings` (flagSettings), which outranks the
    // CLI's mode-parity default. Values are pinned to the CLI's enum: they are
    // interpolated into JSON that a shell later carries.
    if let Some(v) = p.cross_session_inbound.as_deref().filter(|s| !s.is_empty()) {
        if !matches!(v, "accept" | "hold" | "refuse") {
            return Err(format!("bad crossSessionInbound value: {v}"));
        }
        args.push("--settings".into());
        args.push(format!(r#"{{"crossSessionInbound":"{v}"}}"#));
    }
    // `stdio` routes tool-permission checks over the stdin/stdout control
    // channel as can_use_tool control_requests: they land in out.ndjson,
    // where a fleet card can surface them and answers.rs can answer them by
    // writing back into the FIFO. Without this flag the CLI resolves
    // permissions locally and nobody outside the process ever sees them.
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

// The meta.jsonl line written at spawn — the identity any device reads
// without attaching. `started_by` + `started_at` here and the host patch the
// spawn script appends (spawn_script) are the run's provenance: enough for a
// card to say "started by cron · ran 22m" from the directory alone.
fn spawn_meta(p: &SpawnParams) -> String {
    serde_json::json!({
        "agent_id": p.agent_id,
        "cwd": p.cwd,
        "label": p.label.clone().unwrap_or_default(),
        "permission_mode": p.permission_mode.clone().unwrap_or_else(|| "default".into()),
        "model": p.model.clone().unwrap_or_default(),
        "started_by": p.started_by,
        // Declared at spawn so no later reader has to guess from the bytes.
        "runtime": if p.runtime.trim().is_empty() {
            crate::adapters::DEFAULT_RUNTIME
        } else {
            p.runtime.trim()
        },
        "started_at": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    })
    .to_string()
}

/// Spawn a detached agent through `run` (a script runner for whatever host the
/// agent should live on — [`run_local`] for the CLI, run_script's transports
/// for the GUI). Returns the agent's pid. The whole spawn path lives here so a
/// headless caller and the tauri command below cannot diverge.
pub fn spawn_with(
    p: &SpawnParams,
    run: impl FnOnce(&str) -> Result<(String, String), String>,
) -> Result<u32, String> {
    check_id(&p.agent_id)?;
    let args = spawn_args(p)?;
    let script = spawn_script(&p.agent_id, &p.cwd, &p.claude_bin, &args, &spawn_meta(p), &p.env);
    let (out, err) = run(&script)?;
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

#[cfg(test)]
mod liveness_tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::Child;
    use std::time::Duration;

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
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            list_line_for(&home, "ag_spawn1").contains("\"live\":false"),
            "a killed agent must read dead on the very next list"
        );
        let _ = std::fs::remove_dir_all(&home);
    }
}

// The headless spawn path: spawn_with + a plain runner must produce the exact
// agent-dir contract the GUI path produces, with no Tauri app anywhere. These
// run under a scratch $HOME (the runner closure pins it), so they never touch
// the real ~/.term-hut.
#[cfg(test)]
mod headless_spawn_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn temp_home(test: &str) -> PathBuf {
        let h = std::env::temp_dir().join(format!(
            "hut_headless_{}_{}_{}",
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

    // A runner with $HOME pinned — exactly run_local plus the env override.
    fn home_runner(home: &Path) -> impl FnOnce(&str) -> Result<(String, String), String> + '_ {
        move |script: &str| {
            let out = Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .env("HOME", home)
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ))
        }
    }

    // A claude stand-in that swallows the real argv (a bare /bin/cat would
    // die on `-p`) and then blocks on the FIFO exactly like the CLI does.
    fn stub_claude(home: &Path) -> String {
        let p = home.join("claude-stub");
        std::fs::write(&p, "#!/bin/sh\nexec /bin/cat\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn spawn_with_builds_the_full_agent_dir_and_a_live_detached_process() {
        let home = temp_home("dir");
        let p = SpawnParams {
            agent_id: "ag_headless1".into(),
            cwd: "/".into(),
            label: Some("nightly triage".into()),
            permission_mode: Some("acceptEdits".into()),
            claude_bin: stub_claude(&home),
            ..Default::default()
        };
        let pid = spawn_with(&p, home_runner(&home)).expect("headless spawn");
        let d = home.join(".term-hut/agents/ag_headless1");
        // The layout every reader of an agent dir expects: FIFO in,
        // out.ndjson, err.log, meta.jsonl, pid, fp.
        use std::os::unix::fs::FileTypeExt;
        let fifo = std::fs::metadata(d.join("in")).expect("in exists");
        assert!(fifo.file_type().is_fifo(), "in must be a FIFO");
        assert!(d.join("out.ndjson").exists());
        assert!(d.join("err.log").exists());
        let recorded: u32 = std::fs::read_to_string(d.join("pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(recorded, pid, "returned pid must be the recorded one");
        assert!(
            !std::fs::read_to_string(d.join("fp")).unwrap().trim().is_empty(),
            "spawn must fingerprint the process"
        );
        // The runner has long returned; the agent is nohup'd and still alive.
        assert_eq!(unsafe { libc::kill(pid as i32, 0) }, 0, "agent must outlive the spawn call");
        // Meta written at spawn, readable without attaching.
        let meta: serde_json::Value = serde_json::from_str(
            std::fs::read_to_string(d.join("meta.jsonl")).unwrap().lines().next().unwrap(),
        )
        .unwrap();
        assert_eq!(meta["agent_id"], "ag_headless1");
        assert_eq!(meta["label"], "nightly triage");
        assert_eq!(meta["permission_mode"], "acceptEdits");
        assert!(meta["started_at"].as_u64().unwrap() > 0);
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn spawn_args_pins_the_cli_contract() {
        // The wire argv the GUI path has always produced, now shared with the
        // CLI: any drift here changes what an unattended agent can do.
        let p = SpawnParams { agent_id: "ag_args1".into(), ..Default::default() };
        let args = spawn_args(&p).unwrap();
        let expected: Vec<String> = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
            "--verbose",
            "--forward-subagent-text",
            "--replay-user-messages",
            "--permission-mode",
            "default",
            "--permission-prompt-tool",
            "stdio",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(args, expected);
    }

    #[test]
    fn spawn_script_reenables_todo_tools() {
        // CLI 2.1.233 turned TodoWrite/Task* off on newer models; the strip
        // and inline checklist die without this export. Pinned so a template
        // rewrite can't drop it silently.
        let s = spawn_script("ag_todo1", "/", "/bin/true", &[], "{}", &[]);
        assert!(
            s.contains("export CLAUDE_CODE_ENABLE_TODO_TOOLS=1"),
            "spawn script must opt agents back into todo/task tools"
        );
    }

    #[test]
    fn spawn_args_carries_mode_model_effort_and_resume() {
        let p = SpawnParams {
            agent_id: "ag_args2".into(),
            permission_mode: Some("acceptEdits".into()),
            model: Some("opus".into()),
            effort: Some("high".into()),
            resume: Some("sess-1".into()),
            fork: true,
            ..Default::default()
        };
        let args = spawn_args(&p).unwrap();
        let has_pair = |k: &str, v: &str| {
            args.windows(2).any(|w| w[0] == k && w[1] == v)
        };
        assert!(has_pair("--permission-mode", "acceptEdits"));
        assert!(has_pair("--model", "opus"));
        assert!(has_pair("--effort", "high"));
        assert!(has_pair("--resume", "sess-1"));
        assert!(args.contains(&"--fork-session".to_string()));
    }

    #[test]
    fn spawn_with_validates_before_any_script_runs() {
        // A bad id or a bad cross-session policy must fail in Rust, never
        // reach a shell. The runner panics if called to prove it.
        let never = |_: &str| -> Result<(String, String), String> {
            panic!("validation must reject before the runner is invoked")
        };
        let bad_id = SpawnParams { agent_id: "no-prefix".into(), ..Default::default() };
        assert!(spawn_with(&bad_id, never).unwrap_err().contains("bad agent id"));
        let bad_csi = SpawnParams {
            agent_id: "ag_ok1".into(),
            cross_session_inbound: Some("maybe".into()),
            ..Default::default()
        };
        assert!(spawn_with(&bad_csi, never)
            .unwrap_err()
            .contains("crossSessionInbound"));
    }

    #[test]
    fn spawn_with_reports_the_scripts_stderr_on_failure() {
        // No claude on PATH and no resolved binary: the script's own error
        // must reach the caller, not a generic "failed to start".
        let home = temp_home("nobin");
        let p = SpawnParams {
            agent_id: "ag_nobin1".into(),
            cwd: "/".into(),
            ..Default::default()
        };
        let err = spawn_with(&p, |script| {
            let out = Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .env("HOME", &home)
                // Core utils but no claude (it lives in ~/.local/bin,
                // /usr/local/bin or /opt/homebrew/bin, never /bin:/usr/bin).
                .env("PATH", "/usr/bin:/bin")
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ))
        })
        .unwrap_err();
        let _ = std::fs::remove_dir_all(&home);
        assert!(err.contains("claude CLI not found"), "got: {err}");
    }

    #[test]
    fn provenance_roundtrips_from_spawn_to_an_unattached_reader() {
        // The #24 contract end to end: spawn writes started_by/started_at in
        // meta and the script appends the executing host's name; list_script
        // + merge_meta — the exact path agents_list serves cards from — must
        // hand all three back without anyone ever attaching.
        let home = temp_home("prov");
        let p = SpawnParams {
            agent_id: "ag_prov1".into(),
            cwd: "/".into(),
            claude_bin: stub_claude(&home),
            started_by: "cron".into(),
            ..Default::default()
        };
        let pid = spawn_with(&p, home_runner(&home)).expect("spawn");
        let (out, err) = Command::new("/bin/sh")
            .arg("-c")
            .arg(list_script())
            .env("HOME", &home)
            .output()
            .map(|o| {
                (
                    String::from_utf8_lossy(&o.stdout).into_owned(),
                    String::from_utf8_lossy(&o.stderr).into_owned(),
                )
            })
            .unwrap();
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        let _ = std::fs::remove_dir_all(&home);
        let row: serde_json::Value = serde_json::from_str(
            out.lines()
                .find(|l| l.contains("ag_prov1"))
                .unwrap_or_else(|| panic!("no list row; out={out:?} err={err:?}")),
        )
        .unwrap();
        let meta = merge_meta(row.get("meta"));
        assert_eq!(meta["started_by"], "cron", "provenance must survive the list: {meta}");
        assert!(meta["started_at"].as_u64().unwrap() > 0);
        let host = meta["host"].as_str().unwrap_or_default();
        assert!(
            !host.is_empty(),
            "the spawn script must record the executing host's name: {meta}"
        );
        assert!(
            host.chars().all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)),
            "host must be clamped to JSON-safe characters: {host:?}"
        );
    }

    #[test]
    fn a_gui_shaped_spawn_defaults_its_provenance_to_user() {
        // agent_spawn pins "user" explicitly; the default agrees, so no
        // as-yet-unlabeled caller can accidentally claim cron.
        let p = SpawnParams::default();
        assert_eq!(p.started_by, "user");
        assert!(spawn_meta(&p).contains(r#""started_by":"user""#));
    }

    #[test]
    fn minted_ids_pass_the_shell_safety_gate_and_do_not_collide() {
        let a = mint_agent_id();
        let b = mint_agent_id();
        assert!(check_id(&a).is_ok(), "minted id must be spawnable: {a}");
        assert!(a.starts_with("ag_"));
        assert_ne!(a, b, "two mints in a row must differ");
    }
}

// --- Commands --------------------------------------------------------------

fn core_err(e: hut_core::CoreError) -> String {
    e.to_string()
}

/// Kill an agent's process. Only ever user-initiated.
#[tauri::command(async)]
pub fn agent_stop(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    agents_stop_all(ssh_mgr, vec![agent_id], conn)
}

/// Kill an agent (if alive) and delete its directory.
#[tauri::command(async)]
pub fn agent_forget(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    agents_clear_all(ssh_mgr, vec![agent_id], conn)
}

/// Kill a whole list of agents in one round trip, keeping their directories (so
/// their recorded output stays readable). The frontend passes the ids it is
/// showing for one host, so a bulk stop never reaches agents on another.
#[tauri::command(async)]
pub fn agents_stop_all(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_ids: Vec<String>,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let Some(conn) = conn else {
        return hut_core::agents::stop(&local_host()?, &agent_ids).map_err(core_err);
    };
    for id in &agent_ids {
        check_id(id)?;
    }
    if agent_ids.is_empty() {
        return Ok(());
    }
    run_script(&ssh_mgr, &conn, &bulk_script(&agent_ids, stop_script))?;
    Ok(())
}

/// Kill a whole list of agents and delete their directories.
#[tauri::command(async)]
pub fn agents_clear_all(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_ids: Vec<String>,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let Some(conn) = conn else {
        return hut_core::agents::forget(&local_host()?, &agent_ids).map_err(core_err);
    };
    for id in &agent_ids {
        check_id(id)?;
    }
    if agent_ids.is_empty() {
        return Ok(());
    }
    run_script(&ssh_mgr, &conn, &bulk_script(&agent_ids, forget_script))?;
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
    let Some(conn) = conn else {
        return hut_core::agents::list(&local_host()?).map_err(core_err);
    };
    let (out, _) = run_script(&ssh_mgr, &conn, &list_script())?;
    let mut agents = Vec::new();
    for line in out.lines() {
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        v["meta"] = merge_meta(v.get("meta"));
        agents.push(v);
    }
    agents.sort_by_key(|a| std::cmp::Reverse(a["mtime"].as_u64().unwrap_or(0)));
    Ok(agents)
}

// Last-wins merge of one agent's meta.jsonl patch array into the single meta
// object the frontend renders. This is how the spawn-time provenance line and
// the script-appended host patch become one record without anyone attaching.
fn merge_meta(meta: Option<&serde_json::Value>) -> serde_json::Value {
    meta.and_then(|m| m.as_array())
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
        .unwrap_or_else(|| serde_json::json!({}))
}


