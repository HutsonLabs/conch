// The generic adapter: the honest floor every runtime can stand on.
//
// What any long-running process in a directory tells you without speaking a
// protocol: whether it is still alive (agents_list' pid + fingerprint probe),
// when it last wrote (heartbeat / mtime, handled by the caller), how it ended
// (an `exit_code` file its launcher records), and what its last lines of
// stdout and stderr say. That is enough for four of the six card faces —
// working, finished, error, exited — and deliberately not enough for the two
// that require a conversation: a generic runtime is never `waiting-on-you`,
// because nothing here could answer it.
//
// The exit code is *optional* on purpose. Claude agents' run.sh `exec`s the
// CLI (so the recorded pid stays the one `agent_stop` kills) and records no
// status; a runtime whose launcher does record one gets the sharper reading,
// and one that doesn't degrades to the stderr/silence rule below. No adapter
// is entitled to assume the file is there.

use serde_json::{json, Value};

use super::{clip, last_stderr_line, AgentAdapter, AgentSnapshot, Caps, DirSnapshot, GONE_NOTE};

/// How much of a stdout line survives into a card summary — the same 500 the
/// Claude adapter clips its summaries to.
const SUMMARY_CAP: usize = 500;

pub(crate) struct GenericAdapter;

impl AgentAdapter for GenericAdapter {
    fn capabilities(&self) -> Caps {
        // Nothing to answer, nothing to reply to, no token counts, and output
        // that is text rather than a list of named tool calls.
        Caps { answer_permission: false, reply: false, usage: false, tool_tail: false }
    }

    fn derive(&self, live: bool, snap: &DirSnapshot) -> AgentSnapshot {
        let (state, detail) = if live {
            // A live process is working. Without a protocol there is no such
            // thing as "stalled on a question" to distinguish it from.
            ("working", Value::Null)
        } else {
            match snap.exit_code {
                Some(0) => (
                    "finished",
                    json!({ "summary": clip(&last_out_line(&snap.out_tail), SUMMARY_CAP) }),
                ),
                Some(code) => (
                    "error",
                    json!({
                        "message": last_stderr_line(&snap.err_tail)
                            .unwrap_or_else(|| format!("exited with status {code}"))
                    }),
                ),
                // No recorded status: stderr is the only evidence of trouble,
                // and its absence is quiet, never alarming.
                None => match last_stderr_line(&snap.err_tail) {
                    Some(line) => ("error", json!({ "message": line })),
                    None => ("exited", json!({ "note": GONE_NOTE })),
                },
            }
        };
        // No protocol, no announced session: a generic agent's stdout is
        // text, and an id invented from it would be a guess.
        AgentSnapshot { state, detail, tools: vec![], session_id: None }
    }
}

/// The last non-empty line of stdout — a generic runtime's closing word.
fn last_out_line(out_tail: &str) -> String {
    out_tail
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or_default()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(out: &str, err: &str, exit: Option<i32>) -> DirSnapshot {
        DirSnapshot {
            out_tail: out.into(),
            err_tail: err.into(),
            heartbeat: None,
            exit_code: exit,
        }
    }

    #[test]
    fn a_live_process_is_working_whatever_it_printed() {
        let got = GenericAdapter.derive(true, &snap("building…\n", "warning: unused\n", None));
        assert_eq!(got.state, "working");
        assert_eq!(got.detail, Value::Null);
        assert!(got.tools.is_empty(), "no protocol, no named tool calls");
    }

    #[test]
    fn a_clean_exit_is_finished_with_its_last_line_as_the_summary() {
        let got = GenericAdapter.derive(false, &snap("step 1\nmigrated 41 rows\n\n", "", Some(0)));
        assert_eq!(got.state, "finished");
        assert_eq!(got.detail["summary"], "migrated 41 rows");
    }

    #[test]
    fn a_nonzero_exit_is_an_error_and_says_what_it_can() {
        let with_stderr = GenericAdapter.derive(false, &snap("", "boom: no such table\n", Some(2)));
        assert_eq!(with_stderr.state, "error");
        assert_eq!(with_stderr.detail["message"], "boom: no such table");

        // Silent failure still names the status rather than shrugging.
        let quiet = GenericAdapter.derive(false, &snap("ran\n", "", Some(2)));
        assert_eq!(quiet.state, "error");
        assert_eq!(quiet.detail["message"], "exited with status 2");
    }

    #[test]
    fn without_a_recorded_status_stderr_decides_and_silence_is_quiet() {
        let noisy = GenericAdapter.derive(false, &snap("", "fatal: not a git repository\n", None));
        assert_eq!(noisy.state, "error");
        assert_eq!(noisy.detail["message"], "fatal: not a git repository");

        let silent = GenericAdapter.derive(false, &snap("all done\n", "", None));
        assert_eq!(silent.state, "exited");
        assert_eq!(silent.detail["note"], "process gone — transcript kept");
    }

    #[test]
    fn a_generic_runtime_is_never_waiting_on_you() {
        // The exact bytes that make the Claude adapter say waiting-on-you.
        let ask = r#"{"type":"control_request","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"rm -rf build"}}}"#;
        assert_eq!(GenericAdapter.derive(true, &snap(ask, "", None)).state, "working");
        assert_eq!(GenericAdapter.derive(false, &snap(ask, "", None)).state, "exited");
    }

    #[test]
    fn a_generic_runtime_announces_no_session_id() {
        // Even handed the exact line the CLI opens a session with: this
        // adapter does not speak that protocol, and says nothing rather than
        // lifting an id it has no grounds to believe.
        let init = r#"{"type":"system","subtype":"init","session_id":"s-first"}"#;
        assert_eq!(GenericAdapter.derive(true, &snap(init, "", None)).session_id, None);
    }

    #[test]
    fn a_long_closing_line_is_clipped_like_every_other_summary() {
        let line = "x".repeat(SUMMARY_CAP + 20);
        let got = GenericAdapter.derive(false, &snap(&line, "", Some(0)));
        let summary = got.detail["summary"].as_str().unwrap();
        assert_eq!(summary.chars().count(), SUMMARY_CAP + 1, "clipped, with the ellipsis");
        assert!(summary.ends_with('…'));
    }
}
