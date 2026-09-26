// Answering an agent: acting on its pending prompt without attaching to it —
// the fleet palette's ⌥A / ⌥D — addressed by agent id alone.
//
// A `can_use_tool` permission request is answered by writing a
// `control_response` frame into the agent's control FIFO. These commands
// build that frame in Rust and address the agent by id (+ optional conn),
// holding nothing open in between: read the transcript tail to find the
// pending request, build the frame the CLI expects, and write it into
// $HOME/.term-hut/agents/<id>/in on whichever host owns the agent. That is
// the whole write path to a running agent — nothing else in the app speaks
// the control protocol.
//
// Everything runs as short-lived shell snippets through `sh -c` on this
// machine. An agent on an SSH host is answered by that host's hut-server
// (`hut_core::answers`, the same snippets there), which the command's `conn`
// routes to before anything here runs.

use serde_json::{json, Value};
use crate::agents::{q, run_local};
use crate::ssh::SshConn;

/// How much of out.ndjson's tail the pending-request scan reads. The pending
/// prompt sits at the end of the stream; 64 KiB holds the last few turns of
/// any real session (same cap fleet.rs uses for state derivation).
const OUT_TAIL_CAP: u64 = 64 * 1024;

// Process-identity liveness, verbatim from agents.rs (LIVENESS_FNS is private
// there — the copy is byte-identical so recorded and probed fingerprints can
// never disagree between the two modules; see agents.rs for the full design
// notes on hut_fp/hut_alive).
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

/// The id shape agents.rs enforces, re-checked before an id is interpolated
/// into a shell path here. Same rule, deliberately.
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


// --- phase 1: find the pending request in the transcript tail ----------------

/// Dump the tail of the agent's out.ndjson, base64-armored so arbitrary
/// transcript bytes survive the shell round trip.
fn tail_script(id: &str) -> String {
    format!(
        r#"AGDIR="$HOME/.term-hut/agents/{id}"
[ -d "$AGDIR" ] || {{ echo HUT_MISSING; exit 0; }}
printf 'HUT_TAIL '
tail -c {cap} "$AGDIR/out.ndjson" 2>/dev/null | base64 | tr -d '\n'
printf '\n'
"#,
        cap = OUT_TAIL_CAP,
    )
}

/// Decode tail_script output back into transcript text.
fn parse_tail(out: &str) -> Result<String, String> {
    use base64::Engine;
    if out.lines().any(|l| l.trim() == "HUT_MISSING") {
        return Err("agent not found".into());
    }
    let b64 = out
        .lines()
        .find_map(|l| l.strip_prefix("HUT_TAIL "))
        .ok_or("could not read the agent's transcript")?;
    Ok(base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default())
}

/// Everything a permission answer echoes back from the request it answers.
/// `request_id` is kept as the exact JSON value the CLI sent (number or
/// string) — the response must echo it verbatim.
#[derive(Debug, Clone)]
struct PendingPermission {
    request_id: Value,
    tool_use_id: Option<String>,
    tool_name: String,
    input: Value,
    permission_suggestions: Option<Value>,
}

/// The pending `can_use_tool` request, if the transcript ends on one. Mirrors
/// fleet.rs's read_tail: any later conversation line (assistant / user /
/// system / result, or a different control_request) means the request was
/// dealt with — a mere `control_response` ack or per-token `stream_event`
/// does not. Unparseable lines (including the partial first line a
/// byte-count tail produces) are skipped.
fn pending_permission(tail: &str) -> Option<PendingPermission> {
    let mut pending = None;
    for line in tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["type"].as_str() {
            Some("assistant") | Some("user") | Some("system") | Some("result") => pending = None,
            Some("control_request") => {
                if v["request"]["subtype"] == "can_use_tool" {
                    pending = Some(PendingPermission {
                        request_id: v["request_id"].clone(),
                        tool_use_id: v["request"]["tool_use_id"].as_str().map(str::to_string),
                        tool_name: v["request"]["tool_name"]
                            .as_str()
                            .unwrap_or("tool")
                            .to_string(),
                        input: if v["request"]["input"].is_object() {
                            v["request"]["input"].clone()
                        } else {
                            json!({})
                        },
                        permission_suggestions: v["request"]["permission_suggestions"]
                            .as_array()
                            .map(|a| Value::Array(a.clone())),
                    });
                } else {
                    pending = None;
                }
            }
            // stream_event, control_response, control_cancel_request, unknown:
            // not a statement about where the conversation stands.
            _ => {}
        }
    }
    pending
}

// --- the frame ---------------------------------------------------------------

/// The `control_response` line for one decision, exactly as the attached path
/// writes it: permCard.js builds the doubly-nested envelope, tauri hands it to
/// agent_control as a serde_json::Value, and agent_control writes
/// `format!("{msg}\n")`. Building the same value here yields the same bytes.
/// `toolUseID` is stamped only when the request carried a tool_use_id — an
/// undefined JS field never crosses the invoke boundary either.
fn permission_frame(pending: &PendingPermission, decision: &str) -> Result<String, String> {
    let mut payload = match decision {
        "deny" => json!({ "behavior": "deny", "message": "User rejected this tool call." }),
        "allow" | "always" => {
            let mut p = json!({ "behavior": "allow", "updatedInput": pending.input.clone() });
            if decision == "always" {
                if let Some(s) = &pending.permission_suggestions {
                    p["updatedPermissions"] = s.clone();
                }
            }
            p
        }
        other => return Err(format!("bad decision: {other} (allow | always | deny)")),
    };
    if let Some(tid) = &pending.tool_use_id {
        payload["toolUseID"] = json!(tid);
    }
    let msg = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": pending.request_id,
            "response": payload,
        },
    });
    Ok(msg.to_string())
}

// --- the claim guard ---------------------------------------------------------
//
// Two viewers can see the same stalled prompt and answer it within the same
// second — from two devices, against an agent on a third machine. The CLI
// consumes a permission answer exactly once; a second control_response is at
// best noise and at worst answers a DIFFERENT prompt that arrived in between.
// The guard is an atomic claim file in the agent dir on the agent's OWN host —
// the one filesystem every answering viewer already routes through — keyed by
// the pending request's identity, taken *before* any FIFO write:
//
//   answered.<key>   created O_CREAT|O_EXCL (shell noclobber), content
//                    {"host","at","state"} — "claiming" while the write is in
//                    flight, rewritten to "answered" the moment it lands.
//
// The loser of the race reads the winner's claim back and gets a clean
// structured "already answered from <host>" result — never a second write. A
// NEW prompt has a new request id, hence a new claim file: answering it is
// never blocked by history. A claimer that crashed between claim and write
// leaves a "claiming" file behind; those expire on mtime after a generous
// TTL. "answered" claims never expire — they are the durable record that this
// prompt was dealt with.
//
// Expiry itself must not race: two viewers both seeing a stale claim, both
// removing it, can interleave so one removes the other's FRESH replacement
// (stat → rm is not atomic). The removal is therefore serialized through a
// mkdir lock (`answered.<key>.expire`) and the staleness re-checked inside
// it; the lock has its own short TTL so a claimer that dies holding it cannot
// wedge the prompt forever.

/// How long a "claiming" claim may sit before a crashed claimer is assumed.
/// Generous: the claim-to-write window is milliseconds, so ten minutes of
/// "claiming" means the claimer is gone — while a viewer who lost a race sees
/// the truthful "already answered" for as long as the answer is fresh.
const CLAIM_TTL_SECS: u64 = 600;
/// TTL for the expiry serialization lock — held for one stat + rm.
const CLAIM_LOCK_TTL_SECS: u64 = 60;

/// FNV-1a, for deterministic key digests: the same claim key must map to the
/// same file name from every viewer, every build, every platform (std's
/// DefaultHasher promises none of that).
fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// A claim key as a filesystem-safe name fragment: [A-Za-z0-9-] pass through,
/// every other byte becomes `_xx` hex — injectively, so distinct request ids
/// can never share a claim file — and long keys are capped with a digest.
/// Dots are escaped too: the expiry lock lives at `<claim>.expire`, and a key
/// ending in a literal ".expire" must not be able to collide with it.
fn sanitize_key(key: &str) -> String {
    let mut out = String::new();
    for &b in key.as_bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' => out.push(b as char),
            _ => out.push_str(&format!("_{b:02x}")),
        }
    }
    if out.len() > 100 {
        format!("{}-{:016x}", &out[..64], fnv1a(key))
    } else {
        out
    }
}

fn claim_file_name(key: &str) -> String {
    format!("answered.{}", sanitize_key(key))
}

/// Who answered, for the loser's "already answered from <host>" — the
/// hostname of the machine that ran the answer command. (Through a peer
/// daemon that is the daemon's own name: still the honest answer to "which
/// host wrote this".)
fn local_host() -> String {
    let mut buf = [0u8; 256];
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) } == 0;
    if ok {
        buf[buf.len() - 1] = 0;
        let s = unsafe { std::ffi::CStr::from_ptr(buf.as_ptr() as *const libc::c_char) };
        let s = s.to_string_lossy().trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    "unknown-host".into()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// "just now" / "42s ago" / "3m ago" — the loser's message, coarse on purpose.
fn ago(d: u64) -> String {
    if d < 10 {
        "just now".into()
    } else if d < 90 {
        format!("{d}s ago")
    } else if d < 90 * 60 {
        format!("{}m ago", d / 60)
    } else if d < 36 * 3600 {
        format!("{}h ago", d / 3600)
    } else {
        format!("{}d ago", d / 86400)
    }
}

/// The two claim-file bodies one answer attempt can write.
struct Claim {
    file: String,
    claiming: String,
    answered: String,
}

fn claim_for(key: &str) -> Claim {
    let host = local_host();
    let at = now_secs();
    Claim {
        file: claim_file_name(key),
        claiming: json!({ "host": host, "at": at, "state": "claiming" }).to_string(),
        answered: json!({ "host": host, "at": at, "state": "answered" }).to_string(),
    }
}

// --- phase 2: claim, then write the frame into the control FIFO ---------------

/// Liveness-gate, claim, then write one frame into the agent's FIFO — all in
/// one script on the agent's own host, so the probe→claim→write window is as
/// small as a round trip allows and the claim is atomic on the filesystem
/// every answering viewer routes through. The FIFO is opened read-write
/// (`1<>`) exactly like agent_attach opens it: an rw open never blocks
/// waiting for a reader, so a dead-agent race costs a swallowed frame, never
/// a hung shell. A missing FIFO must fail loudly (before the claim — a broken
/// agent must not consume it) rather than let the redirect silently create a
/// regular file nobody reads.
fn deliver_script(id: &str, frame: &str, claim: &Claim) -> String {
    format!(
        r#"{fns}AGDIR="$HOME/.term-hut/agents/{id}"
[ -d "$AGDIR" ] || {{ echo HUT_MISSING; exit 0; }}
if ! hut_alive "$AGDIR"; then echo 'HUT_ALIVE false'; exit 0; fi
echo 'HUT_ALIVE true'
[ -p "$AGDIR/in" ] || {{ echo HUT_NOPIPE; exit 0; }}
claim="$AGDIR/{file}"
hut_mt() {{ stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null; }}
hut_take() {{ ( set -C; printf '%s\n' {claiming} > "$claim" ) 2>/dev/null; }}
hut_answered() {{ grep -q '"state":"answered"' "$claim" 2>/dev/null; }}
if ! hut_take; then
  now=$(date +%s); mt=$(hut_mt "$claim"); [ -n "$mt" ] || mt=$now
  if [ $((now - mt)) -gt {ttl} ] && ! hut_answered; then
    lock="$claim.expire"
    lmt=$(hut_mt "$lock")
    if [ -n "$lmt" ] && [ $((now - lmt)) -gt {lock_ttl} ]; then rm -rf "$lock" 2>/dev/null; fi
    if mkdir "$lock" 2>/dev/null; then
      now2=$(date +%s); mt2=$(hut_mt "$claim"); [ -n "$mt2" ] || mt2=$now2
      if [ $((now2 - mt2)) -gt {ttl} ] && ! hut_answered; then rm -f "$claim"; fi
      rmdir "$lock" 2>/dev/null
    fi
  fi
  if ! hut_take; then
    printf 'HUT_TAKEN %s\n' "$(cat "$claim" 2>/dev/null)"
    exit 0
  fi
fi
printf '%s\n' {frame} 1<> "$AGDIR/in"
printf '%s\n' {answered} > "$claim"
echo HUT_SENT
"#,
        fns = LIVENESS_FNS,
        file = claim.file,
        claiming = q(&claim.claiming),
        answered = q(&claim.answered),
        frame = q(frame),
        ttl = CLAIM_TTL_SECS,
        lock_ttl = CLAIM_LOCK_TTL_SECS,
    )
}

/// Map deliver_script output to the command result. Losing the claim is NOT
/// an error — it is the structured answer "somebody already did this", with
/// who and when. A dead agent is an error with the same honesty agent_send
/// gives it: the frame was not written, and no claim was consumed.
fn parse_deliver(out: &str, err: &str) -> Result<Value, String> {
    for line in out.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("HUT_TAKEN") {
            let info: Value = serde_json::from_str(rest.trim()).unwrap_or(json!({}));
            let host = info["host"].as_str().unwrap_or("another viewer").to_string();
            let at = info["at"].as_u64();
            let when = at
                .map(|t| format!(" {}", ago(now_secs().saturating_sub(t))))
                .unwrap_or_default();
            return Ok(json!({
                "sent": false,
                "alreadyAnswered": { "host": host, "at": at, "state": info["state"] },
                "message": format!("already answered from {host}{when}"),
            }));
        }
        match line {
            "HUT_SENT" => return Ok(json!({ "sent": true })),
            "HUT_MISSING" => return Err("agent not found".into()),
            "HUT_ALIVE false" => {
                return Err("agent is not running — answer not sent".into());
            }
            "HUT_NOPIPE" => {
                return Err("agent input pipe is missing — answer not sent".into());
            }
            _ => {}
        }
    }
    let err = err.trim();
    Err(if err.is_empty() { "answer failed".into() } else { err.to_string() })
}

/// Deliver one frame to an unattached agent through the claim guard:
/// `claim_key` names the specific pending prompt this frame answers, and
/// exactly one delivery per key ever reaches the FIFO.
fn deliver(agent_id: &str, claim_key: &str, frame: &str) -> Result<Value, String> {
    let claim = claim_for(claim_key);
    let (out, err) = run_local(&deliver_script(agent_id, frame, &claim))?;
    parse_deliver(&out, &err)
}

// --- claim keys --------------------------------------------------------------

/// The claim key for a permission answer: the pending request's id, rendered
/// the way the CLI minted it (a number and the string of that number are the
/// same request on the wire, and must be the same claim).
fn request_id_key(rid: &Value) -> String {
    match rid {
        Value::String(s) => format!("req-{s}"),
        Value::Number(n) => format!("req-{n}"),
        other => format!("req-{other}"),
    }
}

// --- commands ----------------------------------------------------------------

/// Answer an unattached agent's pending tool-permission request — the fleet
/// palette's allow once / deny (`always` too, for any caller that offers it),
/// addressed by agent id on this machine
/// (a remote `conn` is its hut-server's). The pending request is read from
/// the transcript tail; `request_id`, when the caller knows
/// which request it is answering, guards against the prompt having changed
/// between the render and the answer.
#[tauri::command(async)]
pub fn agent_answer_permission(
    agent_id: String,
    decision: String,
    request_id: Option<Value>,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    check_id(&agent_id)?;
    if !matches!(decision.as_str(), "allow" | "always" | "deny") {
        return Err(format!("bad decision: {decision} (allow | always | deny)"));
    }
    let (out, _) = run_local(&tail_script(&agent_id))?;
    let tail = parse_tail(&out)?;
    let pending = pending_permission(&tail)
        .ok_or("no pending permission request — it may already be answered")?;
    if let Some(rid) = &request_id {
        if *rid != pending.request_id {
            return Err("the pending request changed — refresh and try again".into());
        }
    }
    let frame = permission_frame(&pending, &decision)?;
    let key = request_id_key(&pending.request_id);
    let mut result = deliver(&agent_id, &key, &frame)?;
    if let Some(o) = result.as_object_mut() {
        o.insert("requestId".into(), pending.request_id.clone());
        o.insert("tool".into(), Value::String(pending.tool_name.clone()));
        o.insert("decision".into(), Value::String(decision));
    }
    Ok(result)
}
