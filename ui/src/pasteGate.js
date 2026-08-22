// Paste-safety decision. A paste's bytes go straight to the PTY, and a shell
// executes every newline it receives — so a multi-line clipboard (or a huge
// one-liner, which is usually a mis-copy) deserves a stop with a preview
// before anything is sent. This module is the pure rule; the dialog that acts
// on it lives in pasteConfirm.js and the wiring in terminals.js.
//
// Bracketed paste is what decides whether that danger is real. A program that
// has turned DECSET 2004 on (every modern zsh/bash/fish line editor, and every
// full-screen TUI — Claude's included) is telling us it will *insert* the
// bytes between the \e[200~ … \e[201~ markers rather than act on them: the
// newlines land in an edit buffer, nothing runs, and the user still gets to
// look before pressing Enter. Stopping there asked the user to confirm a thing
// that could not go wrong, on every multi-line paste, which is the common case.
//
// So the gate now aims at what it was always for: the programs that never
// opted in — a bare `cat`, a password prompt, a REPL, a shell whose line
// editor is off — where term.paste() falls back to sending \n→\r raw and the
// receiver really does execute each line as it arrives.

/// A single line longer than this is treated as suspicious even without a
/// newline in it.
export const PASTE_CONFIRM_CHARS = 1000;

/// Decide whether `text` needs a confirmation stop before being pasted.
///
/// `opts.sessionOverride` is the per-shell "don't ask again" flag and
/// `opts.bracketed` is whether the foreground program has bracketed paste on.
/// Both suppress the stop but neither blinds the diagnosis, so callers can
/// still see what it was. A bare boolean is read as `sessionOverride`.
///
/// Returns { confirm, reason, lineCount } — reason is "multiline", "long" or
/// null, and lineCount counts what a non-bracketed receiver would see (a
/// trailing newline is a second line: it's the one that executes immediately).
export function needsConfirm(text, opts = {}) {
  const { sessionOverride = false, bracketed = false } =
    typeof opts === "boolean" ? { sessionOverride: opts } : (opts ?? {});
  const s = String(text ?? "");
  const breaks = s.match(/\r\n|\r|\n/g);
  const lineCount = (breaks?.length ?? 0) + 1;
  const reason =
    lineCount > 1 ? "multiline" : s.length > PASTE_CONFIRM_CHARS ? "long" : null;
  return { confirm: !!reason && !sessionOverride && !bracketed, reason, lineCount };
}
