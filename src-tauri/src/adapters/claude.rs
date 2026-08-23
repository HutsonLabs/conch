// The Claude Code adapter: today's stream-json derivation, unchanged.
//
// The five states of the fleet vocabulary — working / waiting-on-you /
// finished / error / exited — read from the agent dir alone, no attach. The
// inputs are the tail of out.ndjson (the CLI's own stream: with
// `--permission-prompt-tool stdio` a pending tool approval is a
// `control_request {subtype:"can_use_tool"}` line sitting unanswered at the
// end; a completed turn is a `result` record carrying the closing text), the
// tail of err.log, and liveness from agents_list. The derivation works on
// *content*, not paths, so the same function serves a local dir read and a
// tail shipped over SSH.
//
// This is the only adapter that can read a permission ask or a token count out
// of a directory, because it is the only one that knows the CLI's wire format.
// Its `Caps` say so, and a card renders accordingly.

use serde_json::{json, Value};

use super::{
    clip, last_stderr_line, AgentAdapter, AgentSnapshot, Caps, DirSnapshot, ToolCall, GONE_NOTE,
};

pub(crate) struct ClaudeAdapter;

impl AgentAdapter for ClaudeAdapter {
    fn capabilities(&self) -> Caps {
        // Everything: the control channel carries permission answers and
        // replies, the stream carries usage and names every tool call.
        Caps { answer_permission: true, reply: true, usage: true, tool_tail: true }
    }

    fn derive(&self, live: bool, snap: &DirSnapshot) -> AgentSnapshot {
        let tail = read_tail(&snap.out_tail);
        let tools = tail.tools.clone();
        let session_id = tail.session_id.clone();
        let (state, detail) = derive_state(live, snap, tail);
        AgentSnapshot { state, detail, tools, session_id }
    }

    /// The CLI's own resume flag. The id is not quoted here — fleet.rs only
    /// ever passes one it has already checked is a bare session id, and a
    /// command line that needs quoting is a command line that needs escaping
    /// rules this doesn't want to own.
    fn resume_command(&self, session_id: &str) -> Option<String> {
        Some(format!("claude --resume {session_id}"))
    }
}

/// The classification of the last significant line of out.ndjson.
enum Sig {
    /// Nothing parseable yet — a freshly spawned agent.
    None,
    /// Mid-turn activity: assistant output, tool results, session init.
    Activity,
    /// A completed turn: the CLI's closing record, with its text.
    Result { is_error: bool, text: String },
    /// An unanswered `can_use_tool` request — the agent is stalled on you.
    Permission { tool: String, command: String },
}

/// What one pass over the tail yields: the last significant line's class, the
/// last assistant text seen anywhere in the window (the question / summary
/// candidate), the recent tool calls the card's activity window draws, and the
/// session id the stream announced.
struct TailRead {
    sig: Sig,
    last_assistant: String,
    tools: Vec<ToolCall>,
    session_id: Option<String>,
}

/// How many recent tool calls ride along on a fleet entry — the card's
/// activity window is five lines (agentCard.js TAIL_LINES), and the overlay
/// reads the agent dir itself for anything older.
const TOOL_TAIL_LINES: usize = 5;

/// The one-line gist of a tool input, mirroring the frontend's `toolHint` so
/// the palette sub-row and the card's tool chips describe a call identically.
fn tool_hint(input: &Value) -> String {
    for key in ["command", "file_path", "path", "pattern", "url", "description"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            return clip(s, 200);
        }
    }
    String::new()
}

/// The text blocks of an assistant message, concatenated.
fn assistant_text(v: &Value) -> String {
    let mut text = String::new();
    if let Some(blocks) = v["message"]["content"].as_array() {
        for b in blocks {
            if b["type"] == "text" {
                if let Some(t) = b["text"].as_str() {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(t);
                }
            }
        }
    }
    text
}

/// One pass over the out.ndjson tail. Unparseable lines (including the
/// partial first line a byte-count tail can produce) are skipped; so are the
/// line types that say nothing about where the *conversation* stands —
/// per-token `stream_event` deltas, and `control_response` acks, which a mere
/// re-attach appends (initialize) and which must not flip a finished agent
/// back to working.
fn read_tail(out_tail: &str) -> TailRead {
    let mut sig = Sig::None;
    let mut last_assistant = String::new();
    let mut tools: Vec<ToolCall> = vec![];
    let mut session_id: Option<String> = None;
    for line in out_tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["type"].as_str() {
            Some("assistant") => {
                let text = assistant_text(&v);
                if !text.is_empty() {
                    last_assistant = text;
                }
                collect_tool_uses(&v, &mut tools);
                sig = Sig::Activity;
            }
            Some("user") => {
                settle_tool_results(&v, &mut tools);
                sig = Sig::Activity;
            }
            Some("system") => {
                // `init` opens a session and names it. A *resumed* session
                // opens a second one with a new id, so the last init line in
                // the window is the id that would be resumed next — and a
                // window that clipped every init line lifts nothing, which is
                // a fallback for the caller, not a failure here.
                if v["subtype"] == "init" {
                    if let Some(id) = v["session_id"].as_str() {
                        session_id = Some(id.to_string());
                    }
                }
                sig = Sig::Activity;
            }
            Some("result") => {
                // The turn is over: nothing can still be in flight, whatever
                // the stream did or didn't say about the last result block.
                for t in tools.iter_mut() {
                    t.running = false;
                }
                sig = Sig::Result {
                    is_error: v["is_error"].as_bool().unwrap_or(false)
                        || v["subtype"].as_str().is_some_and(|s| s != "success"),
                    text: v["result"].as_str().unwrap_or_default().to_string(),
                }
            }
            Some("control_request") => {
                if v["request"]["subtype"] == "can_use_tool" {
                    sig = Sig::Permission {
                        tool: v["request"]["tool_name"].as_str().unwrap_or("tool").to_string(),
                        command: tool_hint(&v["request"]["input"]),
                    };
                } else {
                    sig = Sig::Activity;
                }
            }
            // stream_event, control_response, control_cancel_request, unknown:
            // not a statement about the conversation's position.
            _ => {}
        }
    }
    if tools.len() > TOOL_TAIL_LINES {
        tools.drain(..tools.len() - TOOL_TAIL_LINES);
    }
    TailRead { sig, last_assistant, tools, session_id }
}

/// Append the tool_use blocks of one assistant message, oldest first. A call
/// starts out running: the tail is read forwards, so the result that settles
/// it (if any) is still ahead of us.
fn collect_tool_uses(v: &Value, tools: &mut Vec<ToolCall>) {
    let Some(blocks) = v["message"]["content"].as_array() else { return };
    for b in blocks {
        if b["type"] != "tool_use" {
            continue;
        }
        tools.push(ToolCall {
            id: b["id"].as_str().unwrap_or_default().to_string(),
            tool: b["name"].as_str().unwrap_or("tool").to_string(),
            arg: tool_hint(&b["input"]),
            running: true,
        });
    }
}

/// Settle the calls a user message carries results for. A result whose
/// tool_use landed before the window starts has nothing to settle — the id
/// simply doesn't match, and the line is dropped.
fn settle_tool_results(v: &Value, tools: &mut [ToolCall]) {
    let Some(blocks) = v["message"]["content"].as_array() else { return };
    for b in blocks {
        if b["type"] != "tool_result" {
            continue;
        }
        let Some(id) = b["tool_use_id"].as_str() else { continue };
        for t in tools.iter_mut().filter(|t| t.id == id) {
            t.running = false;
        }
    }
}

/// Derive the state and its detail. Liveness outranks the transcript: a dead
/// process can no longer wait on anyone or work, however its stream ends —
/// only a closing result (finished) or an error survives death, everything
/// else is `exited` ("process gone — transcript kept").
fn derive_state(live: bool, snap: &DirSnapshot, tail: TailRead) -> (&'static str, Value) {
    if live {
        match tail.sig {
            Sig::Permission { tool, command } => (
                "waiting-on-you",
                json!({ "reason": "permission", "tool": tool, "command": command }),
            ),
            Sig::Result { is_error: true, text } => ("error", error_detail(text, snap)),
            Sig::Result { is_error: false, text } => {
                if tail.last_assistant.trim_end().ends_with('?') {
                    (
                        "waiting-on-you",
                        json!({ "reason": "question", "question": clip(&tail.last_assistant, 500) }),
                    )
                } else {
                    let summary = if text.is_empty() { tail.last_assistant } else { text };
                    ("finished", json!({ "summary": clip(&summary, 500) }))
                }
            }
            Sig::Activity | Sig::None => ("working", Value::Null),
        }
    } else {
        match tail.sig {
            Sig::Result { is_error: false, text } => {
                let summary = if text.is_empty() { tail.last_assistant } else { text };
                ("finished", json!({ "summary": clip(&summary, 500) }))
            }
            Sig::Result { is_error: true, text } => ("error", error_detail(text, snap)),
            _ => match last_stderr_line(&snap.err_tail) {
                Some(line) => ("error", json!({ "message": line })),
                None => ("exited", json!({ "note": GONE_NOTE })),
            },
        }
    }
}

/// The error card's message: the result's own text when it has one, else the
/// last stderr line, else a generic note.
fn error_detail(result_text: String, snap: &DirSnapshot) -> Value {
    let message = if !result_text.is_empty() {
        clip(&result_text, 500)
    } else {
        last_stderr_line(&snap.err_tail).unwrap_or_else(|| "agent reported an error".into())
    };
    json!({ "message": message })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fleet::local_snapshot;
    use std::path::{Path, PathBuf};

    /// A scratch agent dir, unique per test, shaped like agents.rs makes them.
    fn fixture_dir(test: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut_claude_{}_{}_{}",
            test,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn write_out(dir: &Path, lines: &[Value]) {
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(dir.join("out.ndjson"), text).unwrap();
    }

    fn derive_dir(dir: &Path, live: bool) -> (String, Value) {
        let snap = local_snapshot(dir).expect("fixture dir snapshots");
        let (state, detail) = derive_state(live, &snap, read_tail(&snap.out_tail));
        let _ = std::fs::remove_dir_all(dir);
        (state.to_string(), detail)
    }

    fn assistant(text: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "text", "text": text } ] } })
    }

    fn tool_use() -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "tool_use", "name": "Bash",
                           "input": { "command": "git log --oneline" } } ] } })
    }

    fn result_ok(text: &str) -> Value {
        json!({ "type": "result", "subtype": "success", "is_error": false, "result": text })
    }

    // --- the tool tail the card's activity window draws ---------------------

    fn tool_call(id: &str, name: &str, cmd: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "tool_use", "id": id, "name": name,
                           "input": { "command": cmd } } ] } })
    }

    fn tool_done(id: &str) -> Value {
        json!({ "type": "user", "message": { "role": "user",
            "content": [ { "type": "tool_result", "tool_use_id": id, "content": "ok" } ] } })
    }

    #[test]
    fn the_tool_tail_carries_the_gist_of_each_call_and_marks_the_unsettled_one() {
        let lines = [tool_call("t1", "Bash", "cargo test"), tool_done("t1"),
                     tool_call("t2", "Bash", "cargo clippy")];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let tail = read_tail(&text);
        assert_eq!(tail.tools.len(), 2);
        assert_eq!(tail.tools[0].tool, "Bash");
        assert_eq!(tail.tools[0].arg, "cargo test");
        assert!(!tail.tools[0].running, "a settled call is not running");
        assert!(tail.tools[1].running, "the call with no result is still in flight");
    }

    #[test]
    fn a_closing_result_settles_every_call_and_the_tail_keeps_only_the_last_five() {
        let mut lines: Vec<Value> =
            (0..8).map(|i| tool_call(&format!("t{i}"), "Read", &format!("f{i}.rs"))).collect();
        lines.push(result_ok("done"));
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let tail = read_tail(&text);
        assert_eq!(tail.tools.len(), TOOL_TAIL_LINES);
        assert_eq!(tail.tools[0].arg, "f3.rs", "oldest lines slide out the top");
        assert!(tail.tools.iter().all(|t| !t.running), "a finished turn has nothing in flight");
    }

    // --- the session id the stream announces ---------------------------------

    fn init(session_id: &str) -> Value {
        json!({ "type": "system", "subtype": "init", "session_id": session_id })
    }

    #[test]
    fn the_last_init_line_names_the_session_a_resume_would_pick_up() {
        // Resuming opens a fresh session with a fresh id and says so in a
        // second init line; the earlier id is spent.
        let lines = [init("s-first"), assistant("working"), init("s-second")];
        let snap = DirSnapshot {
            out_tail: lines.iter().map(|l| format!("{l}\n")).collect(),
            ..Default::default()
        };
        assert_eq!(ClaudeAdapter.derive(true, &snap).session_id.as_deref(), Some("s-second"));
    }

    #[test]
    fn a_window_with_no_init_line_lifts_no_session_id_rather_than_guessing() {
        // The tail is byte-clipped: a long-running agent's init line scrolled
        // out hours ago. Nothing else in the stream names the session.
        let snap = DirSnapshot {
            out_tail: format!("{}\n{}\n", tool_use(), result_ok("done")),
            ..Default::default()
        };
        assert_eq!(ClaudeAdapter.derive(true, &snap).session_id, None);
    }

    // --- the five states, from fixture dirs ---------------------------------

    #[test]
    fn mid_turn_activity_is_working() {
        let d = fixture_dir("working");
        write_out(&d, &[
            json!({ "type": "system", "subtype": "init", "session_id": "s1" }),
            assistant("Reading the release history first."),
            tool_use(),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "tool_result", "content": "ok" } ] } }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "working");
        assert_eq!(detail, Value::Null);
    }

    #[test]
    fn an_unanswered_permission_request_is_waiting_on_you_with_tool_and_command() {
        let d = fixture_dir("perm");
        write_out(&d, &[
            assistant("Applying the migration next."),
            json!({ "type": "control_request", "request_id": 7, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "cargo sqlx migrate run" } } }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "waiting-on-you");
        assert_eq!(detail["reason"], "permission");
        // The palette sub-row composes exactly these two fields:
        // "Bash cargo sqlx migrate run is waiting for permission".
        assert_eq!(detail["tool"], "Bash");
        assert_eq!(detail["command"], "cargo sqlx migrate run");
    }

    #[test]
    fn an_answered_permission_request_is_no_longer_waiting() {
        // The answer rides stdin (invisible here), but the tool's execution is
        // not: any activity after the request means it was dealt with.
        let d = fixture_dir("perm_answered");
        write_out(&d, &[
            json!({ "type": "control_request", "request_id": 7, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "cargo sqlx migrate run" } } }),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "tool_result", "content": "20 rows" } ] } }),
        ]);
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "working");
    }

    #[test]
    fn a_closing_question_is_waiting_on_you_as_a_question() {
        let d = fixture_dir("question");
        let q = "Rotate the prod-shaped fixtures too, or staging only?";
        write_out(&d, &[assistant(q), result_ok(q)]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "waiting-on-you");
        assert_eq!(detail["reason"], "question");
        assert_eq!(detail["question"], q);
    }

    #[test]
    fn a_closing_summary_is_finished() {
        let d = fixture_dir("finished");
        let summary = "Deduped the overnight crash reports into 3 findings.";
        write_out(&d, &[assistant(summary), result_ok(summary)]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], summary);
    }

    #[test]
    fn an_error_result_is_error_with_its_text() {
        let d = fixture_dir("err_result");
        write_out(&d, &[
            assistant("Running shard 3."),
            json!({ "type": "result", "subtype": "error_during_execution",
                    "is_error": true, "result": "stopped on an error in shard 3" }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "error");
        assert_eq!(detail["message"], "stopped on an error in shard 3");
    }

    #[test]
    fn a_dead_agent_with_stderr_is_error_with_the_last_line_verbatim() {
        let d = fixture_dir("err_stderr");
        write_out(&d, &[assistant("Launching the eval."), tool_use()]);
        std::fs::write(
            d.join("err.log"),
            "warning: something benign\nCUDA error: out of memory (allocating 4.2 GiB on device 0)\n",
        )
        .unwrap();
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "error");
        assert_eq!(
            detail["message"],
            "CUDA error: out of memory (allocating 4.2 GiB on device 0)",
            "the last stderr line, verbatim"
        );
    }

    #[test]
    fn a_dead_agent_with_a_clean_transcript_is_exited_not_alarming() {
        let d = fixture_dir("exited");
        write_out(&d, &[assistant("Editing the webhooks guide."), tool_use()]);
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "exited");
        assert_eq!(detail["note"], "process gone — transcript kept");
    }

    #[test]
    fn a_dead_agent_that_finished_stays_finished() {
        // The process exiting after its closing summary is the happy path of
        // a one-shot agent, not an "exited" alarm.
        let d = fixture_dir("dead_finished");
        write_out(&d, &[result_ok("All 41 files triaged.")]);
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], "All 41 files triaged.");
    }

    #[test]
    fn a_dead_agent_cannot_be_waiting_on_you() {
        // A pending permission on a dead process can never be answered;
        // showing "waiting on you" would invite a click that goes nowhere.
        let d = fixture_dir("dead_perm");
        write_out(&d, &[
            json!({ "type": "control_request", "request_id": 3, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "rm -rf build" } } }),
        ]);
        let (state, _) = derive_dir(&d, false);
        assert_eq!(state, "exited");
    }

    // --- robustness ----------------------------------------------------------

    #[test]
    fn a_reattach_control_response_does_not_flip_finished_back_to_working() {
        // Re-attaching sends initialize; the CLI's control_response ack lands
        // in out.ndjson AFTER the closing result. It is not conversation.
        let d = fixture_dir("ctrl_resp");
        write_out(&d, &[
            result_ok("Done."),
            json!({ "type": "control_response", "response": {
                "subtype": "success", "request_id": 1, "response": {} } }),
        ]);
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "finished");
    }

    #[test]
    fn a_tail_cut_mid_line_still_derives() {
        let d = fixture_dir("cut");
        let mut text = String::from(r#"ge","content":[{"type":"text","te"#);
        text.push('\n');
        text.push_str(&format!("{}\n", result_ok("Survived the cut.")));
        std::fs::write(d.join("out.ndjson"), text).unwrap();
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], "Survived the cut.");
    }

    #[test]
    fn an_empty_or_missing_stream_is_working_while_live() {
        // Freshly spawned: the dir exists, out.ndjson is empty.
        let d = fixture_dir("fresh");
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "working");
    }

    #[test]
    fn permission_hint_falls_back_through_the_tool_input_keys() {
        assert_eq!(tool_hint(&json!({ "command": "cargo test" })), "cargo test");
        assert_eq!(tool_hint(&json!({ "file_path": "src/main.rs" })), "src/main.rs");
        assert_eq!(tool_hint(&json!({ "questions": [] })), "", "unknown shapes stay empty");
    }

    // --- the adapter face over those functions --------------------------------

    #[test]
    fn the_adapter_hands_back_the_same_state_and_the_tool_tail_together() {
        let lines = [tool_call("t1", "Bash", "cargo test"),
                     json!({ "type": "control_request", "request": {
                         "subtype": "can_use_tool", "tool_name": "Bash",
                         "input": { "command": "cargo test" } } })];
        let snap = DirSnapshot {
            out_tail: lines.iter().map(|l| format!("{l}\n")).collect(),
            ..Default::default()
        };
        let got = ClaudeAdapter.derive(true, &snap);
        assert_eq!(got.state, "waiting-on-you");
        assert_eq!(got.detail["tool"], "Bash");
        assert_eq!(got.tools.len(), 1, "the tail rides along with the state");
        assert!(got.tools[0].running);
    }

    #[test]
    fn an_exit_code_is_ignored_here_the_transcript_is_the_authority() {
        // A generic runtime's launcher writes exit_code; the CLI's own stream
        // already says how the turn ended, and must keep outranking it.
        let snap = DirSnapshot {
            out_tail: format!("{}\n", result_ok("All 41 files triaged.")),
            exit_code: Some(9),
            ..Default::default()
        };
        let got = ClaudeAdapter.derive(false, &snap);
        assert_eq!(got.state, "finished");
        assert_eq!(got.detail["summary"], "All 41 files triaged.");
    }
}
