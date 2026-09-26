// answers: acting on a detached agent's pending prompt from its fleet card,
// addressed by agent id alone, ported from src-tauri/src/answers.rs for
// hut-server (the app's copy still serves its local and SSH agents; until
// it moves here a fix to one belongs in both).
//
// A `can_use_tool` permission request is answered by writing the CLI's
// `control_response` frame into the agent's FIFO; a free-text reply is the
// user turn the composer writes. Nothing is held open in between: the
// pending request is read from the transcript tail, the frame is built
// here, and one shell snippet on the agent's host checks liveness, takes
// the claim and writes the frame.
//
// The claim guard: two viewers can click the same "waiting on you" card
// within a second, from two devices. The CLI consumes a permission answer
// once; a second one is noise at best and answers a different prompt at
// worst. So before any FIFO write the snippet creates `answered.<key>` in
// the agent dir with noclobber (atomic on the one filesystem every viewer's
// answer goes through), keyed by the prompt's identity. The loser reads the
// winner's claim back and gets "already answered from <host>", never a
// second write. A new prompt has a new key, so history never blocks it. A
// claimer that died between claim and write leaves "claiming", which
// expires after CLAIM_TTL_SECS; the expiry is serialized through a mkdir
// lock and re-checked inside it, so two viewers can't both remove a claim
// and one of them remove the other's fresh replacement. "answered" claims
// never expire.

use serde_json::{json, Value};

use crate::agents::{check_id, q, read_tail, Host, AGENTS_DIR, LIVENESS_FNS, OUT_TAIL_CAP};
use crate::CoreError;

/// How long a "claiming" claim may sit before its claimer is assumed dead.
/// The claim-to-write window is milliseconds; ten minutes means gone.
const CLAIM_TTL_SECS: u64 = 600;

/// TTL for the expiry lock, held for one stat and rm.
const CLAIM_LOCK_TTL_SECS: u64 = 60;

// --- the pending prompt -------------------------------------------------------------

/// The tail of agent `id`'s transcript; an agent with no dir is not found.
fn transcript_tail(host: &Host, id: &str) -> Result<String, CoreError> {
    let dir = host.home.join(AGENTS_DIR).join(id);
    if !dir.is_dir() {
        return Err(CoreError::NotFound("agent not found".into()));
    }
    Ok(read_tail(&dir.join("out.ndjson"), OUT_TAIL_CAP))
}

/// Everything a permission answer echoes from the request it answers.
/// `request_id` is the exact JSON the CLI sent (number or string): the
/// response must echo it verbatim.
#[derive(Debug, Clone)]
struct PendingPermission {
    request_id: Value,
    tool_use_id: Option<String>,
    tool_name: String,
    input: Value,
    permission_suggestions: Option<Value>,
}

/// The pending `can_use_tool` request, if the transcript ends on one. Any
/// later conversation line (assistant, user, system, result, or another
/// control_request) means it was dealt with; a `control_response` ack or a
/// `stream_event` does not. Unparseable lines (the partial first line of a
/// byte-capped tail among them) are skipped.
fn pending_permission(tail: &str) -> Option<PendingPermission> {
    let mut pending = None;
    for line in tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["type"].as_str() {
            Some("assistant") | Some("user") | Some("system") | Some("result") => pending = None,
            Some("control_request") => {
                pending = (v["request"]["subtype"] == "can_use_tool").then(|| PendingPermission {
                    request_id: v["request_id"].clone(),
                    tool_use_id: v["request"]["tool_use_id"].as_str().map(str::to_string),
                    tool_name: v["request"]["tool_name"].as_str().unwrap_or("tool").to_string(),
                    input: if v["request"]["input"].is_object() { v["request"]["input"].clone() } else { json!({}) },
                    permission_suggestions: v["request"]["permission_suggestions"]
                        .as_array()
                        .map(|a| Value::Array(a.clone())),
                });
            }
            _ => {}
        }
    }
    pending
}

// --- the frames ---------------------------------------------------------------------

/// The `control_response` line for one decision, byte for byte what the
/// attached path writes. `toolUseID` is stamped only when the request
/// carried one.
fn permission_frame(pending: &PendingPermission, decision: &str) -> Result<String, CoreError> {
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
        other => return Err(bad_decision(other)),
    };
    if let Some(tid) = &pending.tool_use_id {
        payload["toolUseID"] = json!(tid);
    }
    let msg = json!({
        "type": "control_response",
        "response": { "subtype": "success", "request_id": pending.request_id, "response": payload },
    });
    Ok(msg.to_string())
}

fn bad_decision(decision: &str) -> CoreError {
    CoreError::Invalid(format!("bad decision: {decision} (allow | always | deny)"))
}

/// The user turn for a quick reply, as the composer writes it, with the
/// `origin` that says a person typed it.
fn text_frame(text: &str) -> String {
    json!({
        "type": "user",
        "message": { "role": "user", "content": text },
        "parent_tool_use_id": null,
        "origin": { "kind": "human" }
    })
    .to_string()
}

// --- the claim ----------------------------------------------------------------------

/// FNV-1a: the same key must name the same claim file from every viewer,
/// build and platform.
fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// A claim key as a file-name fragment: `[A-Za-z0-9-]` pass, every other
/// byte becomes `_xx` (injective, so two keys never share a file; dots too,
/// so no key can end in the lock's ".expire"), and a long key is capped
/// with a digest.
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

/// This machine's hostname, for the loser's "already answered from <host>".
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
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// "just now" / "42s ago" / "3m ago": coarse on purpose.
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

/// The claim file and the two bodies one answer can write to it.
struct Claim {
    file: String,
    claiming: String,
    answered: String,
}

fn claim_for(key: &str) -> Claim {
    let (host, at) = (local_host(), now_secs());
    Claim {
        file: format!("answered.{}", sanitize_key(key)),
        claiming: json!({ "host": host, "at": at, "state": "claiming" }).to_string(),
        answered: json!({ "host": host, "at": at, "state": "answered" }).to_string(),
    }
}

/// Liveness-gate, claim, then write one frame into the FIFO, in one
/// snippet. The FIFO is opened read-write (`1<>`), which never blocks for a
/// reader, so a dead-agent race costs a swallowed frame, never a hung
/// shell. A missing FIFO fails before the claim, rather than letting the
/// redirect create a regular file nobody reads.
fn deliver_script(id: &str, frame: &str, claim: &Claim) -> String {
    format!(
        r#"{fns}AGDIR="$HOME/{agents}/{id}"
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
        agents = AGENTS_DIR,
        file = claim.file,
        claiming = q(&claim.claiming),
        answered = q(&claim.answered),
        frame = q(frame),
        ttl = CLAIM_TTL_SECS,
        lock_ttl = CLAIM_LOCK_TTL_SECS,
    )
}

/// The snippet's output as the command's result. Losing the claim is not an
/// error: it is "somebody already did this", with who and when. A dead
/// agent is: the frame was not written, and no claim was taken.
fn parse_deliver(out: &str, err: &str) -> Result<Value, CoreError> {
    for line in out.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("HUT_TAKEN") {
            let info: Value = serde_json::from_str(rest.trim()).unwrap_or(json!({}));
            let host = info["host"].as_str().unwrap_or("another viewer").to_string();
            let at = info["at"].as_u64();
            let when = at.map(|t| format!(" {}", ago(now_secs().saturating_sub(t)))).unwrap_or_default();
            return Ok(json!({
                "sent": false,
                "alreadyAnswered": { "host": host, "at": at, "state": info["state"] },
                "message": format!("already answered from {host}{when}"),
            }));
        }
        match line {
            "HUT_SENT" => return Ok(json!({ "sent": true })),
            "HUT_MISSING" => return Err(CoreError::NotFound("agent not found".into())),
            "HUT_ALIVE false" => return Err(CoreError::Refused("agent is not running — answer not sent".into())),
            "HUT_NOPIPE" => return Err(CoreError::Refused("agent input pipe is missing — answer not sent".into())),
            _ => {}
        }
    }
    let err = err.trim();
    Err(CoreError::Process(if err.is_empty() { "answer failed".into() } else { err.to_string() }))
}

/// Deliver `frame` to agent `id` through the claim for `claim_key`.
fn deliver(host: &Host, id: &str, claim_key: &str, frame: &str) -> Result<Value, CoreError> {
    let (out, err) = host.run(&deliver_script(id, frame, &claim_for(claim_key)))?;
    parse_deliver(&out, &err)
}

/// A permission answer's claim key: the request id as the CLI minted it (a
/// number and its string are the same request, and the same claim).
fn request_id_key(rid: &Value) -> String {
    match rid {
        Value::String(s) => format!("req-{s}"),
        other => format!("req-{other}"),
    }
}

/// A text reply's claim key: the identity of the last conversation line of
/// the tail (for a question, the closing `result`): its uuid, else the
/// message id, else a digest of the line. Every viewer reading the same
/// stalled transcript derives the same key.
fn text_claim_key(tail: &str) -> String {
    let mut last: Option<String> = None;
    for line in tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if matches!(v["type"].as_str(), Some("assistant" | "user" | "system" | "result" | "control_request")) {
            last = Some(
                v["uuid"]
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| v["message"]["id"].as_str().map(str::to_string))
                    .unwrap_or_else(|| format!("h{:016x}", fnv1a(line))),
            );
        }
    }
    match last {
        Some(id) => format!("txt-{id}"),
        None => "txt-empty".into(),
    }
}

// --- commands -----------------------------------------------------------------------

/// Answer agent `id`'s pending tool-permission request with `decision`
/// (allow | always | deny). `request_id`, when the card knows it, guards
/// against the prompt having changed since the card was drawn. Answers
/// `{ sent, requestId, tool, decision }`, or `sent: false` with who
/// answered first.
pub fn answer_permission(
    host: &Host,
    id: &str,
    decision: &str,
    request_id: Option<&Value>,
) -> Result<Value, CoreError> {
    check_id(id)?;
    if !matches!(decision, "allow" | "always" | "deny") {
        return Err(bad_decision(decision));
    }
    let pending = pending_permission(&transcript_tail(host, id)?)
        .ok_or_else(|| CoreError::Refused("no pending permission request — it may already be answered".into()))?;
    if request_id.is_some_and(|rid| *rid != pending.request_id) {
        return Err(CoreError::Refused("the pending request changed — refresh and try again".into()));
    }
    let frame = permission_frame(&pending, decision)?;
    let mut result = deliver(host, id, &request_id_key(&pending.request_id), &frame)?;
    if let Some(o) = result.as_object_mut() {
        o.insert("requestId".into(), pending.request_id.clone());
        o.insert("tool".into(), Value::String(pending.tool_name));
        o.insert("decision".into(), Value::String(decision.to_string()));
    }
    Ok(result)
}

/// Send agent `id` a one-line reply (trimmed; all-whitespace is refused),
/// claimed on the question it answers.
pub fn answer_text(host: &Host, id: &str, text: &str) -> Result<Value, CoreError> {
    check_id(id)?;
    let text = text.trim();
    if text.is_empty() {
        return Err(CoreError::Invalid("empty reply — nothing sent".into()));
    }
    let key = text_claim_key(&transcript_tail(host, id)?);
    deliver(host, id, &key, &text_frame(text))
}
