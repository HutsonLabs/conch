// Unattached answers: acting on an agent's pending prompt straight from a
// fleet card (05-agent-cards.html), with no attach and no anchor.
//
// The attached path answers a `can_use_tool` permission request by writing a
// `control_response` frame into the agent's control FIFO (permCard.js builds
// the payload, agent_control delivers it). These commands write the SAME
// frames — byte for byte — but address the agent by id (+ optional conn)
// instead of by an attachment: read the transcript tail to find the pending
// request, build the frame the CLI expects, and write it into
// $HOME/.term-hut/agents/<id>/in on whichever host owns the agent.
//
// Everything runs as short-lived shell snippets through the same two
// transports agents.rs uses (`sh -c` locally, a login shell over the pooled
// ssh connection remotely), so local and remote agents are answered
// identically. Peer-hosted agents never reach this module directly: dispatch
// forwards the whole frame to the peer daemon (conn `{kind:"peer",id}` is
// intercepted before the command match), which runs these commands against
// its own local dirs.

use serde_json::{json, Value};
use tauri::State;

use crate::agents::{q, run_local};
use crate::ssh::{self, SshConn};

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

/// Run a snippet on the agent's host — `sh -c` locally, a login shell over the
/// pooled ssh connection remotely (agents.rs's run_script, whose remote arm is
/// private; the local arm is its exported `run_local`).
fn run_on_host(
    ssh_mgr: &ssh::SshManager,
    conn: Option<&SshConn>,
    script: &str,
) -> Result<(String, String), String> {
    match conn {
        Some(c) => {
            let (out, err, _) = ssh_mgr.exec(c, &format!("\"$SHELL\" -lc {}", q(script)))?;
            Ok((out, err))
        }
        None => run_local(script),
    }
}

// --- phase 1: find the pending request in the transcript tail ----------------

/// Dump the tail of the agent's out.ndjson, base64-armored so arbitrary
/// transcript bytes survive the shell round trip (the same armor fleet.rs
/// uses for its snapshot script).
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

/// The user-turn line for a quick reply, exactly as agent_send writes it for
/// an attached conversation: same envelope, same `origin` assertion (this path
/// exists only for a person typing into the card's reply field — see
/// agent_send for why an unclassified turn is not the same as a human one).
fn text_frame(text: &str) -> String {
    json!({
        "type": "user",
        "message": { "role": "user", "content": text },
        "parent_tool_use_id": null,
        "origin": { "kind": "human" }
    })
    .to_string()
}

/// The card's reply field sends one line; an all-whitespace reply is a
/// misclick, not a message. Returns the trimmed text.
fn validate_text(text: &str) -> Result<&str, String> {
    let t = text.trim();
    if t.is_empty() {
        Err("empty reply — nothing sent".into())
    } else {
        Ok(t)
    }
}

// --- phase 2: write the frame into the control FIFO --------------------------

/// Liveness-gate, then write one frame into the agent's FIFO. The gate runs on
/// the agent's own host, in the same script as the write, so the probe→write
/// window is as small as a round trip allows. The FIFO is opened read-write
/// (`1<>`) exactly like agent_attach opens it: an rw open never blocks waiting
/// for a reader, so a dead-agent race costs a swallowed frame, never a hung
/// shell — and the gate in front makes that race milliseconds wide. A missing
/// FIFO must fail loudly rather than let the redirect silently create a
/// regular file nobody reads.
fn deliver_script(id: &str, frame: &str) -> String {
    format!(
        r#"{fns}AGDIR="$HOME/.term-hut/agents/{id}"
[ -d "$AGDIR" ] || {{ echo HUT_MISSING; exit 0; }}
if ! hut_alive "$AGDIR"; then echo 'HUT_ALIVE false'; exit 0; fi
echo 'HUT_ALIVE true'
[ -p "$AGDIR/in" ] || {{ echo HUT_NOPIPE; exit 0; }}
printf '%s\n' {frame} 1<> "$AGDIR/in"
echo HUT_SENT
"#,
        fns = LIVENESS_FNS,
        frame = q(frame),
    )
}

/// Map deliver_script output to the command result. A dead agent is an error
/// with the same honesty agent_send gives it — the frame was NOT written, so
/// the prompt is still answerable once the agent (or a resumed successor)
/// isn't.
fn parse_deliver(out: &str, err: &str) -> Result<Value, String> {
    for line in out.lines() {
        match line.trim() {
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

/// Deliver one frame to an unattached agent on whichever host owns it.
fn deliver(
    ssh_mgr: &ssh::SshManager,
    conn: Option<&SshConn>,
    agent_id: &str,
    frame: &str,
) -> Result<Value, String> {
    let (out, err) = run_on_host(ssh_mgr, conn, &deliver_script(agent_id, frame))?;
    parse_deliver(&out, &err)
}

// --- commands ----------------------------------------------------------------

/// Answer an unattached agent's pending tool-permission request — the fleet
/// card's allow once / always / deny, addressed by agent id + optional conn
/// (`null` local, `{host,user?,port?}` ssh; peer conns are forwarded whole by
/// dispatch and never reach here). The pending request is read from the
/// transcript tail on the agent's host; `request_id`, when the caller knows
/// which request it is answering, guards against the prompt having changed
/// between the card render and the click.
#[tauri::command(async)]
pub fn agent_answer_permission(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    decision: String,
    request_id: Option<Value>,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    check_id(&agent_id)?;
    if !matches!(decision.as_str(), "allow" | "always" | "deny") {
        return Err(format!("bad decision: {decision} (allow | always | deny)"));
    }
    let (out, _) = run_on_host(&ssh_mgr, conn.as_ref(), &tail_script(&agent_id))?;
    let tail = parse_tail(&out)?;
    let pending = pending_permission(&tail)
        .ok_or("no pending permission request — it may already be answered")?;
    if let Some(rid) = &request_id {
        if *rid != pending.request_id {
            return Err("the pending request changed — refresh and try again".into());
        }
    }
    let frame = permission_frame(&pending, &decision)?;
    let mut result = deliver(&ssh_mgr, conn.as_ref(), &agent_id, &frame)?;
    if let Some(o) = result.as_object_mut() {
        o.insert("requestId".into(), pending.request_id.clone());
        o.insert("tool".into(), Value::String(pending.tool_name.clone()));
        o.insert("decision".into(), Value::String(decision));
    }
    Ok(result)
}

/// Send a one-line free-text reply to an unattached agent — the question
/// face's `reply — ↵ sends without opening`. Same addressing and transports
/// as agent_answer_permission; the frame is the same user turn agent_send
/// writes, so the CLI treats the couch reply exactly like a composer turn.
#[tauri::command(async)]
pub fn agent_answer_text(
    ssh_mgr: State<'_, ssh::SshManager>,
    agent_id: String,
    text: String,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    check_id(&agent_id)?;
    let frame = text_frame(validate_text(&text)?);
    deliver(&ssh_mgr, conn.as_ref(), &agent_id, &frame)
}

// --- tests -------------------------------------------------------------------

#[cfg(test)]
mod frame_tests {
    use super::*;

    fn pending(request_id: Value) -> PendingPermission {
        PendingPermission {
            request_id,
            tool_use_id: Some("toolu_01".into()),
            tool_name: "Bash".into(),
            input: json!({ "command": "cargo sqlx migrate run" }),
            permission_suggestions: None,
        }
    }

    /// What the ATTACHED path writes for the same answer: permCard.js's msg,
    /// deserialized at the invoke boundary and formatted by agent_control as
    /// `format!("{msg}\n")` (minus the newline, which deliver_script appends).
    fn attached_bytes(request_id: Value, payload: Value) -> String {
        json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": payload },
        })
        .to_string()
    }

    #[test]
    fn allow_frame_is_byte_identical_to_the_attached_path() {
        let p = pending(json!(7));
        let frame = permission_frame(&p, "allow").unwrap();
        let expected = attached_bytes(
            json!(7),
            json!({
                "behavior": "allow",
                "updatedInput": { "command": "cargo sqlx migrate run" },
                "toolUseID": "toolu_01",
            }),
        );
        assert_eq!(frame, expected, "the CLI must not be able to tell the two paths apart");
    }

    #[test]
    fn deny_frame_carries_the_attached_paths_exact_message() {
        let p = pending(json!(7));
        let frame = permission_frame(&p, "deny").unwrap();
        let expected = attached_bytes(
            json!(7),
            json!({
                "behavior": "deny",
                "message": "User rejected this tool call.",
                "toolUseID": "toolu_01",
            }),
        );
        assert_eq!(frame, expected);
        assert!(!frame.contains("updatedInput"), "a deny echoes no input back");
    }

    #[test]
    fn always_frame_includes_the_permission_suggestions_when_present() {
        let mut p = pending(json!(3));
        p.permission_suggestions = Some(json!([
            { "type": "addRules", "rules": [ { "toolName": "Bash" } ], "behavior": "allow",
              "destination": "localSettings" }
        ]));
        let frame = permission_frame(&p, "always").unwrap();
        let expected = attached_bytes(
            json!(3),
            json!({
                "behavior": "allow",
                "updatedInput": { "command": "cargo sqlx migrate run" },
                "updatedPermissions": [
                    { "type": "addRules", "rules": [ { "toolName": "Bash" } ],
                      "behavior": "allow", "destination": "localSettings" }
                ],
                "toolUseID": "toolu_01",
            }),
        );
        assert_eq!(frame, expected);
    }

    #[test]
    fn always_without_suggestions_degrades_to_a_plain_allow() {
        // permCard.js only attaches updatedPermissions when the request offered
        // an array of suggestions; an "always" without them is an allow.
        let frame = permission_frame(&pending(json!(3)), "always").unwrap();
        assert!(!frame.contains("updatedPermissions"), "no invented rules: {frame}");
        assert!(frame.contains(r#""behavior":"allow""#));
    }

    #[test]
    fn a_missing_tool_use_id_is_omitted_not_null() {
        // In JS, `payload.toolUseID = undefined` never crosses the invoke
        // boundary; a JSON null here would be a different frame.
        let mut p = pending(json!(1));
        p.tool_use_id = None;
        let frame = permission_frame(&p, "allow").unwrap();
        assert!(!frame.contains("toolUseID"), "got {frame}");
    }

    #[test]
    fn a_request_with_no_input_answers_with_an_empty_updated_input() {
        // permCard.js: `updatedInput: updatedInput ?? req.input ?? {}`.
        let mut p = pending(json!(1));
        p.input = json!({});
        let frame = permission_frame(&p, "allow").unwrap();
        assert!(frame.contains(r#""updatedInput":{}"#), "got {frame}");
    }

    #[test]
    fn string_request_ids_are_echoed_verbatim() {
        // The CLI mints its ids; whether it sent 7 or "req_7", the response
        // must echo the same JSON value or the CLI cannot correlate it.
        let frame = permission_frame(&pending(json!("req_7")), "allow").unwrap();
        assert!(frame.contains(r#""request_id":"req_7""#), "got {frame}");
        let frame = permission_frame(&pending(json!(7)), "allow").unwrap();
        assert!(frame.contains(r#""request_id":7"#), "got {frame}");
    }

    #[test]
    fn an_unknown_decision_is_rejected_before_any_frame_exists() {
        let err = permission_frame(&pending(json!(1)), "yolo").unwrap_err();
        assert!(err.contains("bad decision"), "got {err}");
    }
}

#[cfg(test)]
mod text_frame_tests {
    use super::*;

    #[test]
    fn the_reply_frame_is_byte_identical_to_agent_sends_user_turn() {
        // What agent_send writes for `text` with no content blocks: the same
        // json! construction, so the CLI cannot tell a card reply from a
        // composer turn (origin asserted human and all — prompt-expansion
        // passes gated on isHumanTypedPrompt must fire for couch replies too).
        let text = "staging only";
        let attached = json!({
            "type": "user",
            "message": { "role": "user", "content": Value::String(text.into()) },
            "parent_tool_use_id": null,
            "origin": { "kind": "human" }
        })
        .to_string();
        assert_eq!(text_frame(text), attached);
    }

    #[test]
    fn replies_are_trimmed_and_empty_ones_are_refused() {
        assert_eq!(validate_text("  staging only \n").unwrap(), "staging only");
        assert!(validate_text("   \n").is_err(), "a misclick must not cost a user turn");
        assert!(validate_text("").is_err());
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;

    fn perm_request(id: u64, tool: &str, command: &str) -> String {
        json!({ "type": "control_request", "request_id": id, "request": {
            "subtype": "can_use_tool", "tool_name": tool, "tool_use_id": format!("toolu_{id}"),
            "input": { "command": command } } })
        .to_string()
    }

    #[test]
    fn the_trailing_permission_request_is_found_with_all_its_fields() {
        let tail = format!(
            "{}\n{}\n",
            json!({ "type": "assistant", "message": { "role": "assistant",
                "content": [ { "type": "text", "text": "Applying the migration next." } ] } }),
            perm_request(7, "Bash", "cargo sqlx migrate run"),
        );
        let p = pending_permission(&tail).expect("pending request");
        assert_eq!(p.request_id, json!(7));
        assert_eq!(p.tool_name, "Bash");
        assert_eq!(p.tool_use_id.as_deref(), Some("toolu_7"));
        assert_eq!(p.input["command"], "cargo sqlx migrate run");
        assert!(p.permission_suggestions.is_none());
    }

    #[test]
    fn permission_suggestions_ride_along_when_the_request_offers_them() {
        let line = json!({ "type": "control_request", "request_id": 9, "request": {
            "subtype": "can_use_tool", "tool_name": "Bash", "tool_use_id": "toolu_9",
            "input": { "command": "cargo test" },
            "permission_suggestions": [ { "type": "addRules" } ] } });
        let p = pending_permission(&format!("{line}\n")).expect("pending");
        assert_eq!(p.permission_suggestions, Some(json!([ { "type": "addRules" } ])));
    }

    #[test]
    fn an_answered_request_is_no_longer_pending() {
        // Any conversation line after the request means it was dealt with —
        // the tool ran (tool_result user line), or the turn closed (result).
        let after_tool = format!(
            "{}\n{}\n",
            perm_request(7, "Bash", "cargo test"),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "tool_result", "content": "ok" } ] } }),
        );
        assert!(pending_permission(&after_tool).is_none());
        let after_result = format!(
            "{}\n{}\n",
            perm_request(7, "Bash", "cargo test"),
            json!({ "type": "result", "subtype": "success", "is_error": false, "result": "Done." }),
        );
        assert!(pending_permission(&after_result).is_none());
    }

    #[test]
    fn acks_and_token_deltas_do_not_clear_a_pending_request() {
        // A re-attach appends initialize acks; token deltas stream constantly.
        // Neither says anything about the conversation's position.
        let tail = format!(
            "{}\n{}\n{}\n",
            perm_request(7, "Bash", "cargo test"),
            json!({ "type": "control_response", "response": {
                "subtype": "success", "request_id": 1, "response": {} } }),
            json!({ "type": "stream_event", "event": { "type": "content_block_delta" } }),
        );
        let p = pending_permission(&tail).expect("still pending");
        assert_eq!(p.request_id, json!(7));
    }

    #[test]
    fn only_the_latest_request_pends_and_other_subtypes_never_do() {
        let tail = format!(
            "{}\n{}\n",
            perm_request(7, "Bash", "old"),
            perm_request(8, "Edit", "new"),
        );
        let p = pending_permission(&tail).expect("pending");
        assert_eq!(p.request_id, json!(8), "the newest request is the one on screen");

        let other = json!({ "type": "control_request", "request_id": 9, "request": {
            "subtype": "hook_callback" } });
        assert!(pending_permission(&format!("{other}\n")).is_none());
    }

    #[test]
    fn garbage_and_partial_lines_are_skipped() {
        let tail = format!(
            "ge\",\"content\":[{{\"type\":\"te\n{}\nnot json at all\n",
            perm_request(4, "Bash", "ls"),
        );
        let p = pending_permission(&tail).expect("pending survives the cut");
        assert_eq!(p.request_id, json!(4));
    }

    #[test]
    fn an_empty_tail_has_nothing_pending() {
        assert!(pending_permission("").is_none());
    }
}

#[cfg(test)]
mod fifo_tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    // A scratch $HOME with one populated agent dir, unique per test — the
    // fixture pattern agents.rs's own tests use.
    fn temp_home(test: &str) -> PathBuf {
        let h = std::env::temp_dir().join(format!(
            "hut_answers_{}_{}_{}",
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

    fn lstart_of(pid: u32) -> String {
        let out = Command::new("ps")
            .args(["-o", "lstart=", "-p", &pid.to_string()])
            .env("TZ", "UTC0")
            .env("LC_ALL", "C")
            .output()
            .expect("run ps");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// An agent dir with a real FIFO and a live (sleeping) process recorded as
    /// its pid, fingerprint and all — alive to every probe.
    pub(super) fn live_agent_dir(home: &Path, id: &str) -> (PathBuf, Child) {
        let d = home.join(".term-hut/agents").join(id);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("meta.jsonl"), format!("{{\"agent_id\":\"{id}\"}}\n")).unwrap();
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        std::fs::write(d.join("err.log"), "").unwrap();
        assert!(Command::new("mkfifo").arg(d.join("in")).status().unwrap().success());
        let child = Command::new("/bin/sh")
            .arg("-c")
            .arg("sleep 30")
            .spawn()
            .expect("spawn sleep");
        std::fs::write(d.join("pid"), format!("{}\n", child.id())).unwrap();
        std::fs::write(d.join("fp"), format!("{}\n", lstart_of(child.id()))).unwrap();
        (d, child)
    }

    /// A reader on the far side of the FIFO, standing in for the CLI: drains
    /// the pipe into got.txt until every writer has closed.
    fn fifo_reader(dir: &Path) -> Child {
        Command::new("/bin/sh")
            .arg("-c")
            .arg(format!(
                "cat < {} > {}",
                q(&dir.join("in").to_string_lossy()),
                q(&dir.join("got.txt").to_string_lossy()),
            ))
            .stdout(Stdio::null())
            .spawn()
            .expect("spawn fifo reader")
    }

    fn wait_got(dir: &Path, reader: &mut Child, secs: u64) -> String {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < deadline {
            if reader.try_wait().unwrap().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = reader.kill();
        let _ = reader.wait();
        std::fs::read_to_string(dir.join("got.txt")).unwrap_or_default()
    }

    #[test]
    fn the_tail_script_round_trips_transcript_bytes() {
        let home = temp_home("tail_rt");
        let (d, mut live) = live_agent_dir(&home, "ag_tail1");
        let line = json!({ "type": "control_request", "request_id": 7, "request": {
            "subtype": "can_use_tool", "tool_name": "Bash", "tool_use_id": "toolu_7",
            "input": { "command": "cargo test — naïve UTF-8 ✓" } } });
        std::fs::write(d.join("out.ndjson"), format!("{line}\n")).unwrap();
        let (out, err) = sh_home(&home, &tail_script("ag_tail1"));
        let _ = live.kill();
        let _ = live.wait();
        let tail = parse_tail(&out).unwrap_or_else(|e| panic!("{e}; out={out:?} err={err:?}"));
        let _ = std::fs::remove_dir_all(&home);
        let p = pending_permission(&tail).expect("pending request survives the round trip");
        assert_eq!(p.request_id, json!(7));
        assert_eq!(p.input["command"], "cargo test — naïve UTF-8 ✓");
    }

    #[test]
    fn a_missing_agent_dir_reads_as_agent_not_found() {
        let home = temp_home("tail_missing");
        let (out, _) = sh_home(&home, &tail_script("ag_gone1"));
        let err = parse_tail(&out).unwrap_err();
        let _ = std::fs::remove_dir_all(&home);
        assert_eq!(err, "agent not found");
    }

    #[test]
    fn a_permission_answer_reaches_a_fixture_fifo_reader_byte_for_byte() {
        // End to end: the frame written through deliver_script is exactly what
        // a CLI blocked on the FIFO would read — one NDJSON line, newline
        // terminated, byte-identical to the attached path's write.
        let home = temp_home("e2e_perm");
        let (d, mut live) = live_agent_dir(&home, "ag_e2e1");
        let mut reader = fifo_reader(&d);
        let p = PendingPermission {
            request_id: json!(7),
            tool_use_id: Some("toolu_7".into()),
            tool_name: "Bash".into(),
            input: json!({ "command": "cargo sqlx migrate run" }),
            permission_suggestions: None,
        };
        let frame = permission_frame(&p, "allow").unwrap();
        let (out, err) = sh_home(&home, &deliver_script("ag_e2e1", &frame));
        let got = wait_got(&d, &mut reader, 8);
        let _ = live.kill();
        let _ = live.wait();
        let _ = std::fs::remove_dir_all(&home);
        let result = parse_deliver(&out, &err).expect("delivery reports success");
        assert_eq!(result["sent"], true);
        assert_eq!(
            got,
            format!("{frame}\n"),
            "the reader must see exactly the one frame line"
        );
    }

    #[test]
    fn a_dead_agent_is_refused_before_any_fifo_write() {
        let home = temp_home("e2e_dead");
        let (d, mut live) = live_agent_dir(&home, "ag_dead1");
        // Kill the recorded process: the fingerprint can no longer match.
        let _ = live.kill();
        let _ = live.wait();
        std::thread::sleep(Duration::from_millis(100));
        let frame = permission_frame(
            &PendingPermission {
                request_id: json!(1),
                tool_use_id: None,
                tool_name: "Bash".into(),
                input: json!({}),
                permission_suggestions: None,
            },
            "deny",
        )
        .unwrap();
        let (out, err) = sh_home(&home, &deliver_script("ag_dead1", &frame));
        // The FIFO must be empty: open it read-write (never blocks), flip it
        // non-blocking, and expect the read to find nothing at all.
        let leftovers = {
            use std::io::Read;
            use std::os::fd::AsRawFd;
            let mut f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(d.join("in"))
                .expect("open fifo");
            unsafe {
                let flags = libc::fcntl(f.as_raw_fd(), libc::F_GETFL);
                libc::fcntl(f.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK);
            }
            let mut buf = [0u8; 1];
            match f.read(&mut buf) {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => 0,
                Err(_) => 0,
            }
        };
        let verdict = parse_deliver(&out, &err).unwrap_err();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            verdict.contains("not running"),
            "a dead agent must refuse the answer: {verdict}"
        );
        assert_eq!(leftovers, 0, "nothing may be written into a dead agent's pipe");
    }

    #[test]
    fn a_missing_fifo_fails_loudly_instead_of_writing_a_regular_file() {
        // `> in` on a missing FIFO would create a regular file and "succeed";
        // the frame would sit there forever, unread, reported as sent.
        let home = temp_home("e2e_nopipe");
        let (d, mut live) = live_agent_dir(&home, "ag_nopipe1");
        std::fs::remove_file(d.join("in")).unwrap();
        let (out, err) = sh_home(&home, &deliver_script("ag_nopipe1", "{\"x\":1}"));
        let verdict = parse_deliver(&out, &err).unwrap_err();
        let debris = d.join("in").exists();
        let _ = live.kill();
        let _ = live.wait();
        let _ = std::fs::remove_dir_all(&home);
        assert!(verdict.contains("pipe is missing"), "got {verdict}");
        assert!(!debris, "the redirect must not have minted a fake FIFO");
    }

    #[test]
    fn deliver_outcomes_map_to_results_and_errors() {
        assert_eq!(parse_deliver("HUT_ALIVE true\nHUT_SENT\n", "").unwrap()["sent"], true);
        assert!(parse_deliver("HUT_MISSING\n", "").unwrap_err().contains("not found"));
        assert!(parse_deliver("HUT_ALIVE false\n", "").unwrap_err().contains("not running"));
        assert!(parse_deliver("HUT_NOPIPE", "").is_err());
        let opaque = parse_deliver("", "sh: boom").unwrap_err();
        assert_eq!(opaque, "sh: boom", "stderr is the story when there is no verdict");
    }

    #[test]
    fn a_text_reply_reaches_a_fixture_fifo_reader_byte_for_byte() {
        let home = temp_home("e2e_text");
        let (d, mut live) = live_agent_dir(&home, "ag_e2e2");
        let mut reader = fifo_reader(&d);
        let frame = text_frame("staging only — don't touch the prod-shaped set");
        let (out, err) = sh_home(&home, &deliver_script("ag_e2e2", &frame));
        let got = wait_got(&d, &mut reader, 8);
        let _ = live.kill();
        let _ = live.wait();
        let _ = std::fs::remove_dir_all(&home);
        let result = parse_deliver(&out, &err).expect("delivery reports success");
        assert_eq!(result["sent"], true);
        assert_eq!(got, format!("{frame}\n"));
    }

    #[test]
    fn a_reply_with_shell_hostile_text_survives_the_quoting() {
        // The reply is interpolated into a shell script; quotes, dollars and
        // backslashes must come out the other side untouched.
        let home = temp_home("e2e_quoting");
        let (d, mut live) = live_agent_dir(&home, "ag_quote1");
        let mut reader = fifo_reader(&d);
        let frame = text_frame(r#"yes — run `rm -rf "$TMP"` and it's fine \o/ '"#);
        let (out, err) = sh_home(&home, &deliver_script("ag_quote1", &frame));
        let got = wait_got(&d, &mut reader, 8);
        let _ = live.kill();
        let _ = live.wait();
        let _ = std::fs::remove_dir_all(&home);
        parse_deliver(&out, &err).expect("delivery reports success");
        assert_eq!(got, format!("{frame}\n"));
        let v: Value = serde_json::from_str(got.trim()).expect("still valid NDJSON");
        assert_eq!(v["message"]["content"], r#"yes — run `rm -rf "$TMP"` and it's fine \o/ '"#);
    }

    #[test]
    fn only_safe_ids_reach_a_script() {
        assert!(check_id("ag_x2c81mfq0d").is_ok());
        assert!(check_id("ag_$(reboot)").is_err());
        assert!(check_id("notagent").is_err());
        assert!(check_id(&format!("ag_{}", "a".repeat(80))).is_err());
    }
}
