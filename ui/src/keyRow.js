// The key row docked on the phone keyboard's top edge (docs/mobile.md
// "Typing"): the keys a terminal needs that iOS's keyboard doesn't have —
// Esc, a sticky Ctrl, Tab, the arrows, and `|` and `~`, which hide two
// layers deep. Pure: which bytes each key sends, and the Ctrl state machine.
// mobileUi.js draws the row and writes the bytes through the focused xterm.

/// The row, left to right. `label` is what the key shows; arrows use glyphs.
export const KEYS = [
  { id: "esc", label: "esc" },
  { id: "ctrl", label: "ctrl", sticky: true },
  { id: "tab", label: "tab" },
  { id: "up", label: "↑", aria: "Up" },
  { id: "down", label: "↓", aria: "Down" },
  { id: "left", label: "←", aria: "Left" },
  { id: "right", label: "→", aria: "Right" },
  { id: "pipe", label: "|", aria: "Pipe" },
  { id: "tilde", label: "~", aria: "Tilde" },
];

const ARROWS = { up: "A", down: "B", right: "C", left: "D" };

/// The bytes a key sends. `appCursor`: the program asked for application
/// cursor keys (DECCKM — vim, less, a TUI), so arrows are SS3, not CSI.
/// `ctrl` modifies arrows (xterm's `CSI 1;5 X`) and Tab (nothing to modify:
/// plain Tab) the way a hardware keyboard would.
export function keyBytes(id, { appCursor = false, ctrl = false } = {}) {
  if (id in ARROWS) {
    const f = ARROWS[id];
    if (ctrl) return `\x1b[1;5${f}`;
    return appCursor ? `\x1bO${f}` : `\x1b[${f}`;
  }
  switch (id) {
    case "esc":
      return "\x1b";
    case "tab":
      return "\t";
    case "pipe":
      return ctrl ? "\x1c" : "|"; // C-| is C-\ on a terminal; nobody means it, but it's honest
    case "tilde":
      return ctrl ? "\x1e" : "~";
    default:
      return "";
  }
}

/// Ctrl applied to one typed character: the C0 control code a terminal sends
/// for Ctrl+that key, or null when there isn't one (the character then goes
/// through unmodified).
export function ctrlByte(ch) {
  if (typeof ch !== "string" || ch.length !== 1) return null;
  const c = ch.toLowerCase();
  if (c >= "a" && c <= "z") return String.fromCharCode(c.charCodeAt(0) - 96);
  switch (ch) {
    case "@":
    case " ":
    case "2":
      return "\x00";
    case "[":
    case "3":
      return "\x1b";
    case "\\":
    case "4":
      return "\x1c";
    case "]":
    case "5":
      return "\x1d";
    case "^":
    case "6":
      return "\x1e";
    case "_":
    case "-":
    case "7":
      return "\x1f";
    case "?":
    case "8":
      return "\x7f";
    default:
      return null;
  }
}

/// The Ctrl key's state machine: off → once (the next key) → locked (until
/// tapped again) → off. A key sent while "once" spends it.
export function createKeyRow() {
  let ctrl = "off";
  return {
    get ctrl() {
      return ctrl;
    },
    /// A tap on the row. Returns the bytes to send ("" for Ctrl itself).
    press(id, { appCursor = false } = {}) {
      if (id === "ctrl") {
        ctrl = ctrl === "off" ? "once" : ctrl === "once" ? "lock" : "off";
        return "";
      }
      const out = keyBytes(id, { appCursor, ctrl: ctrl !== "off" });
      if (ctrl === "once") ctrl = "off";
      return out;
    },
    /// Text typed on the system keyboard while Ctrl may be armed. Returns the
    /// bytes to send instead, or null to let the text through untouched.
    /// Only a single character is modified: a word from autocorrect or a
    /// paste is never a chord.
    consume(text) {
      if (ctrl === "off") return null;
      const b = ctrlByte(text);
      if (b === null) return null;
      if (ctrl === "once") ctrl = "off";
      return b;
    },
    reset() {
      ctrl = "off";
    },
  };
}
