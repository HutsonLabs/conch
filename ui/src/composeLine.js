// The compose line over the phone keyboard (docs/mobile.md "Typing"): at a
// shell prompt, a real text field — autocorrect off, the system's cursor,
// selection and dictation — whose line is sent to the shell on Return. xterm's
// own hidden textarea is a poor place to edit a long command with a thumb.
//
// It also shows at an agent's own input box (design/iphone/session.html B,
// Q5), where a long reply is easier to write in a text field than in the
// TUI's raw input — never at a permission or choice prompt: those are
// answered in the TUI, with its own keys. The line sends what you type and
// nothing else; nothing here answers a prompt for you.
//
// Pure: when the line shows, what Return sends, and its own short history.
// mobileTyping.js owns the field.
import { readScreen } from "./agentSessions.js";

/// Whether the compose line belongs on screen for the focused shell. At a
/// prompt the shell told us about (OSC 133, `integrated`), with nothing
/// running and no full-screen program (vim, a TUI) — those get their keys
/// straight through, the key row and the keyboard only. Or at an agent's
/// input box (`agentInput`, agentInputOpen below), though the agent is a
/// running, full-screen program.
export function composeVisible({ integrated = false, running = false, fullScreen = false, agentInput = false } = {}) {
  if (agentInput) return true;
  return !!integrated && !running && !fullScreen;
}

// The agent's input line: Claude Code's "❯ " between two rules (2.x), the
// older boxed "│ > │", or a bare "> " — but not a highlighted choice
// ("❯ 1. Yes").
const INPUT_LINE = /^(?:❯|>)(?:\s|$)/;
const CHOICE = /^(?:❯\s*)?\d+\.\s/;
// How far from the bottom the input line may sit: the footer under it
// (mode, shells, streams) is a few lines, never a screenful.
const INPUT_TAIL = 8;
const clean = (line) => line.replace(/^[\s│]+|[\s│]+$/g, "");

/// Whether `screen` (the agent's visible text, top to bottom) ends at its
/// own input box: the input line among the last few lines, no choice under
/// it, and no permission prompt on screen (agentSessions.js readScreen).
/// Only for a pane running an agent (`agent`): a shell's `>` is its own.
export function agentInputOpen(screen, { agent = false } = {}) {
  if (!agent || !screen) return false;
  const text = String(screen);
  if (readScreen(text).ask) return false;
  const lines = text.split("\n").map(clean).filter(Boolean);
  const tail = lines.slice(-INPUT_TAIL);
  let at = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (CHOICE.test(tail[i])) return false; // a choice under (or instead of) the input
    if (INPUT_LINE.test(tail[i])) {
      at = i;
      break;
    }
  }
  return at >= 0;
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
