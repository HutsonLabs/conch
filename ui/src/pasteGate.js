// Paste-safety decision. A paste's bytes go straight to the PTY, and a shell
// executes every newline it receives — so a multi-line clipboard (or a huge
// one-liner, which is usually a mis-copy) deserves a stop with a preview
// before anything is sent. This module is the pure rule; the dialog that acts
// on it lives in pasteConfirm.js and the wiring in terminals.js.
//
// Bracketed paste doesn't change the rule: it protects a readline that opts in,
// but the confirmation wraps *before* the write, so it also covers programs
// that never turned bracketed paste on (a REPL, a password prompt, cat).

/// A single line longer than this is treated as suspicious even without a
/// newline in it.
export const PASTE_CONFIRM_CHARS = 1000;

/// Decide whether `text` needs a confirmation stop before being pasted.
/// `sessionOverride` is the per-shell "don't ask again" flag: it suppresses
/// the stop but not the diagnosis, so callers can still see what it was.
/// Returns { confirm, reason, lineCount } — reason is "multiline", "long" or
/// null, and lineCount counts what the shell would see (a trailing newline is
/// a second line: it's the one that executes immediately).
export function needsConfirm(text, sessionOverride = false) {
  const s = String(text ?? "");
  const breaks = s.match(/\r\n|\r|\n/g);
  const lineCount = (breaks?.length ?? 0) + 1;
  const reason =
    lineCount > 1 ? "multiline" : s.length > PASTE_CONFIRM_CHARS ? "long" : null;
  return { confirm: !!reason && !sessionOverride, reason, lineCount };
}
