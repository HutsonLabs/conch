// The compose line over the phone keyboard (docs/mobile.md "Typing"): at a
// shell prompt, a real text field — autocorrect off, the system's cursor,
// selection and dictation — whose line is sent to the shell on Return. xterm's
// own hidden textarea is a poor place to edit a long command with a thumb.
//
// Pure: when the line shows, what Return sends, and its own short history.
// mobileUi.js owns the field.

/// Whether the compose line belongs on screen for the focused shell. Only at
/// a prompt the shell told us about (OSC 133, `integrated`), with nothing
/// running and no full-screen program (vim, a TUI) — those get their keys
/// straight through, the key row and the keyboard only.
export function composeVisible({ integrated = false, running = false, fullScreen = false } = {}) {
  return !!integrated && !running && !fullScreen;
}

/// What Return sends for the field's `text`: the line, then a carriage return
/// written separately (terminals.js runCommandInShell does exactly that, so
/// bracketed paste can't swallow the Enter). An empty field still sends the
/// Return — it is the shell's own "new prompt".
export function composeSubmit(text) {
  const line = String(text ?? "").replace(/\r?\n/g, " ").replace(/\s+$/, "");
  return { line, enter: true };
}

/// Up/Down through what was sent from this field, newest first, like a
/// shell's own history. `draft` is what was typed before stepping back, so
/// Down past the newest entry restores it.
export function createComposeHistory(max = 50) {
  const items = [];
  let at = -1; // -1: editing the draft
  let draft = "";
  return {
    add(line) {
      if (!line) return;
      if (items[0] !== line) items.unshift(line);
      if (items.length > max) items.length = max;
      at = -1;
      draft = "";
    },
    up(current) {
      if (!items.length) return current;
      if (at === -1) draft = current;
      at = Math.min(at + 1, items.length - 1);
      return items[at];
    },
    down(current) {
      if (at === -1) return current;
      at -= 1;
      return at === -1 ? draft : items[at];
    },
    get size() {
      return items.length;
    },
  };
}
