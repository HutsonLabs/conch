// Secure keyboard entry at password prompts. When the focused shell is
// asking for a password (sudo, ssh, gpg, a keychain unlock), term.hut turns
// on macOS's secure event input (secure_input.rs) so no other process can
// read the keys as they're typed, outlines the pane and shows a lock, and
// turns it off again as soon as the prompt is answered, abandoned or left.
// Ghostty does the same; Terminal.app and iTerm2 have it as a menu toggle,
// which is here too ("Secure keyboard entry" — on until switched off).
//
// The prompt is recognised by its text: the cursor's row, up to the cursor,
// ending in "password:" or the like. That is the only signal there is over
// a shell holder or ssh, where the shell's own terminal (and whether it has echo off)
// is on another side of a pipe.
//
// No DOM and no invoke here: terminals.js hands in the pieces, and
// ui/test/secureInput.test.js drives it with fakes.

/// The prompts that ask for a secret. Anchored at the end: the cursor sits
/// right after the colon, nothing typed (or echoed) yet.
const PROMPT_RE = /(?:password|passphrase|passcode|\bPIN\b)(?:\s+(?:for|of)\b[^:]{0,80})?(?:\s*\([^)]{0,40}\))?\s*:\s*$/i;

/// Is `text` — a row up to the cursor — a password prompt?
export function isPasswordPrompt(text) {
  const t = String(text ?? "");
  if (!t.trim() || t.length > 200) return false;
  return PROMPT_RE.test(t);
}

/// Bytes that end a prompt: Return answers it, ⌃C / ⌃D abandon it.
export const ends = (data) => /[\r\n\x03\x04]/.test(data);

/// The controller. `deps`:
///   setSecure(on)        the backend call; may be async, may reject
///   promptText(pane)     the pane's cursor row up to the cursor, or null
///                        when it can't be read (alternate screen, gone)
///   focused()            the pane that has the keyboard now, or null
///   windowFocused()      whether this window is the key window
///   paint(pane, on)      show / hide the pane's lock and outline
export function createSecureInput({ setSecure, promptText, focused, windowFocused, paint }) {
  let secured = null; // the pane secure input is on for, or null
  let manual = false; // the menu toggle: on for whichever pane is focused
  let on = false; // what was last asked of the backend

  const want = (v) => {
    if (v === on) return;
    on = v;
    Promise.resolve()
      .then(() => setSecure(v))
      .catch(() => {});
  };

  function apply(pane) {
    if (pane === secured) return want(!!pane);
    if (secured) paint(secured, false);
    secured = pane;
    if (pane) paint(pane, true);
    want(!!pane);
  }

  /// Re-decide from scratch for the focused pane: called after output lands,
  /// on focus changes, and when the window gains or loses the keyboard.
  function check() {
    const pane = windowFocused() ? focused() : null;
    if (!pane) return apply(null);
    if (manual) return apply(pane);
    const text = promptText(pane);
    apply(text != null && isPasswordPrompt(text) ? pane : null);
  }

  return {
    check,
    /// `pane` printed something; only its own output can start or end its prompt.
    output(pane) {
      if (pane === secured || pane === focused()) check();
    },
    /// Keys typed into `pane`: Return, ⌃C or ⌃D end the prompt right away,
    /// before the shell's reply arrives — the next keys are not the secret.
    typed(pane, data) {
      if (pane === secured && !manual && ends(data)) apply(null);
    },
    /// A pane went away: never leave secure input on for it.
    closed(pane) {
      if (pane === secured) apply(null);
    },
    /// The menu toggle. Returns the new state.
    toggleManual() {
      manual = !manual;
      check();
      return manual;
    },
    get manual() {
      return manual;
    },
    get active() {
      return secured;
    },
  };
}
