// Agent runtimes, behind one seam.
//
// An agent in the fleet is "a long-running process in a directory doing work
// on a repo" — not, by construction, a Claude Code session. What differs
// between runtimes is only how the directory's bytes turn into a state: the
// `claude` adapter parses the CLI's stream-json NDJSON, a `generic` adapter
// reads process liveness, an exit code and the last lines of stdout/stderr.
// Everything else about an agent dir — where it lives, how it is spawned,
// stopped, listed, pruned, tailed over SSH — is runtime-neutral and stays in
// agents.rs / fleet.rs.
//
// The runtime is declared in meta.jsonl at spawn (`{"runtime":"claude"}`).
// Dirs written before the field existed have no `runtime`, so **absent means
// `claude`** and their fleet entries derive exactly as they always did. An
// *unknown* runtime falls to `generic` rather than to the Claude parser:
// pointing a stream-json reader at some other program's stdout would invent
// states nobody can honor.
//
// `Caps` is how a card stays honest. A generic runtime cannot be asked for
// permission and reports no token usage, so those verbs are *absent* on its
// card rather than present and dead. Adding a runtime (Codex, Aider, a plain
// script) is a file here plus a command template in settings.

use serde_json::{json, Value};

pub(crate) mod claude;
pub(crate) mod generic;

/// The runtime an agent dir is assumed to be when meta.jsonl doesn't say.
pub(crate) const DEFAULT_RUNTIME: &str = "claude";

/// What a state derivation reads: the two file tails, the optional heartbeat
/// stamp (unix seconds) an agent-side writer may keep next to them, and the
/// optional exit status a runtime's launcher may record when the process ends.
/// Content, not paths — the same struct serves a local dir read and a tail
/// shipped over SSH.
#[derive(Default, Debug)]
pub(crate) struct DirSnapshot {
    pub(crate) out_tail: String,
    pub(crate) err_tail: String,
    pub(crate) heartbeat: Option<u64>,
    pub(crate) exit_code: Option<i32>,
}

/// One tool call seen in the window: what was called, its one-line gist, and
/// whether its result had come back by the end of the tail. `id` is the
/// stream's own tool_use id, kept only long enough to match the result.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ToolCall {
    pub(crate) id: String,
    pub(crate) tool: String,
    pub(crate) arg: String,
    pub(crate) running: bool,
}

/// What an adapter can honestly offer the UI. Every flag is a *removal* rule:
/// false means no surface offers that affordance for the agent at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Caps {
    /// A pending tool approval can be answered from here (the FIFO control
    /// channel), so the fleet palette may offer allow / deny.
    pub(crate) answer_permission: bool,
    /// A free-text turn can be sent back to the agent.
    pub(crate) reply: bool,
    /// The runtime reports token counts, so the usage rings mean something.
    pub(crate) usage: bool,
    /// The transcript names individual tool calls, so the activity window is
    /// a list of calls rather than raw output.
    pub(crate) tool_tail: bool,
}

impl Caps {
    /// The shape a fleet entry carries, camelCase like every other field.
    pub(crate) fn json(&self) -> Value {
        json!({
            "answerPermission": self.answer_permission,
            "reply": self.reply,
            "usage": self.usage,
            "toolTail": self.tool_tail,
        })
    }
}

/// One derivation: the fleet state, its detail object, the tool calls the
/// card's activity window draws (empty for runtimes that don't name them),
/// and the session id the runtime's own stream announced, if it announces one
/// at all.
///
/// The id is lifted here rather than recorded at spawn because only the
/// runtime mints it, and only its transcript says what it is: an agent
/// started by cron or `th agent run` has nobody attached to notice. It is a
/// best-effort read of a clipped tail — absent is normal, and the caller
/// keeps whatever meta already knew.
pub(crate) struct AgentSnapshot {
    pub(crate) state: &'static str,
    pub(crate) detail: Value,
    pub(crate) tools: Vec<ToolCall>,
    pub(crate) session_id: Option<String>,
}

pub(crate) trait AgentAdapter: Sync {
    fn capabilities(&self) -> Caps;
    fn derive(&self, live: bool, snap: &DirSnapshot) -> AgentSnapshot;

    /// The command line that picks this agent's session back up in a terminal,
    /// given the session id its meta records — what ↵ in the fleet palette runs.
    ///
    /// It belongs to the runtime and to nobody else: `--resume` is one CLI's
    /// spelling, and a runtime that cannot be resumed at all (the generic
    /// floor, whose agent may have been a shell script) says so by returning
    /// None, and the palette says there is nothing to resume rather than
    /// running a line that would fail.
    fn resume_command(&self, _session_id: &str) -> Option<String> {
        None
    }
}

/// The adapter for a declared runtime. Absent/empty is `claude` (every dir
/// that predates the field); anything unrecognized is `generic`.
pub(crate) fn adapter_for(runtime: &str) -> &'static dyn AgentAdapter {
    match runtime.trim() {
        "" | "claude" => &claude::ClaudeAdapter,
        _ => &generic::GenericAdapter,
    }
}

/// Front-clip to at most `max` characters, on a char boundary.
pub(crate) fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// The last non-empty stderr line, verbatim — the error card's headline.
pub(crate) fn last_stderr_line(err_tail: &str) -> Option<String> {
    err_tail.lines().rev().map(str::trim).find(|l| !l.is_empty()).map(str::to_string)
}

/// The note an agent whose process is gone but whose transcript says nothing
/// alarming carries. Shared so no adapter invents a second wording for it.
pub(crate) const GONE_NOTE: &str = "process gone — transcript kept";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dir_with_no_runtime_field_is_a_claude_dir() {
        // The migration story for every agent dir on disk today: absent means
        // claude, and so does the explicit spelling.
        let snap = DirSnapshot {
            out_tail: r#"{"type":"result","subtype":"success","is_error":false,"result":"done"}"#
                .into(),
            ..Default::default()
        };
        let absent = adapter_for("").derive(true, &snap);
        let explicit = adapter_for("claude").derive(true, &snap);
        assert_eq!(absent.state, explicit.state);
        assert_eq!(absent.detail, explicit.detail);
        assert_eq!(absent.state, "finished");
    }

    #[test]
    fn an_unknown_runtime_falls_to_generic_not_to_the_claude_parser() {
        // A claude-shaped stream under someone else's runtime name must not
        // be read as one: no can_use_tool, no waiting-on-you.
        let snap = DirSnapshot {
            out_tail: r#"{"type":"control_request","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf build"}}}"#
                .into(),
            ..Default::default()
        };
        assert_eq!(adapter_for("claude").derive(true, &snap).state, "waiting-on-you");
        assert_eq!(adapter_for("codex").derive(true, &snap).state, "working");
        assert!(!adapter_for("codex").capabilities().answer_permission);
    }

    #[test]
    fn only_a_runtime_that_can_be_resumed_offers_a_command() {
        assert_eq!(
            adapter_for("claude").resume_command("abc-123"),
            Some("claude --resume abc-123".to_string())
        );
        // The generic floor knows how to watch a process, not how to restart
        // a conversation inside it.
        assert_eq!(adapter_for("generic").resume_command("abc-123"), None);
        assert_eq!(adapter_for("codex").resume_command("abc-123"), None);
    }

    #[test]
    fn capabilities_serialize_camel_case_for_the_palette() {
        // Only what a surface still reads: the fleet palette's answer keys.
        // The card's reply field, usage rings and activity window went with
        // the dashboard, and so did the flags that gated them.
        let caps = adapter_for("claude").capabilities();
        assert_eq!(caps.json(), json!({ "answerPermission": true }));
        assert_eq!(
            adapter_for("generic").capabilities().json(),
            json!({ "answerPermission": false })
        );
    }

    #[test]
    fn clip_counts_characters_not_bytes() {
        assert_eq!(clip("naïve", 10), "naïve");
        assert_eq!(clip("naïve", 3), "naï…");
    }
}
