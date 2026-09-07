// AI inline completion: one `claude -p` per request, on behalf of the editor.
//
// The provider is the user's own `claude` binary in headless print mode —
// never an HTTP call of ours. PRODUCT.md: the app "contains zero Anthropic
// auth code"; the CLI reads its own keychain and ~/.claude credentials, and
// we inherit that by spawning it (find_claude, as the fleet does).
//
// Implementation follows in the next commit; this file carries the tests
// that pin down the argv shape and the timeout clamp first.

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_is_headless_text_with_no_tools_and_no_session() {
        let args = complete_args("PROMPT", None);
        // -p first, the prompt right after it, so nothing else can be
        // mistaken for the prompt.
        assert_eq!(&args[..2], ["-p", "PROMPT"]);
        assert!(args.windows(2).any(|w| w == ["--output-format", "text"]));
        // No tools: a completion must never edit files or run commands, and
        // the tool preamble would only slow the answer down.
        assert!(args.windows(2).any(|w| w == ["--tools", ""]));
        // No session on disk: hundreds of one-line completions must not
        // litter `claude --resume`.
        assert!(args.iter().any(|a| a == "--no-session-persistence"));
        assert!(!args.iter().any(|a| a == "--model"));
    }

    #[test]
    fn model_is_passed_only_when_given() {
        let args = complete_args("PROMPT", Some("haiku"));
        assert!(args.windows(2).any(|w| w == ["--model", "haiku"]));
        // An empty model name is "unset", not `--model ""`.
        let args = complete_args("PROMPT", Some(""));
        assert!(!args.iter().any(|a| a == "--model"));
    }

    #[test]
    fn timeout_is_clamped_to_a_sane_band() {
        assert_eq!(clamp_timeout(None), Duration::from_millis(DEFAULT_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(12_000)), Duration::from_millis(12_000));
        assert_eq!(clamp_timeout(Some(0)), Duration::from_millis(MIN_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(10)), Duration::from_millis(MIN_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(u64::MAX)), Duration::from_millis(MAX_TIMEOUT_MS));
    }

    #[test]
    fn a_missing_binary_is_the_typed_error_the_ui_toasts_on() {
        assert_eq!(missing_error(), ERR_MISSING);
        assert_eq!(ERR_MISSING, "claude-missing");
    }

    #[test]
    fn a_dead_child_reports_by_status_and_stderr_tail_never_the_prompt() {
        let msg = failure_message(Some(1), "boom\nsecond line");
        assert!(msg.contains("1"));
        assert!(msg.contains("second line"));
        // Long stderr is trimmed to its tail: the last lines are where the
        // CLI puts the reason.
        let long = (0..50).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let msg = failure_message(Some(2), &long);
        assert!(msg.contains("line 49"));
        assert!(!msg.contains("line 0\n"));
    }
}
