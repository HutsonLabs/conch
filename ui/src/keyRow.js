// The phone's two key rows (docs/mockups/ios 08–10): the keys iOS's keyboard
// doesn't have, in one glass capsule docked on the keyboard's top edge. The
// terminal row (esc, sticky ctrl and alt, tab, the arrows, the TUI symbols
// that are three taps deep on iOS, ^C ^D ^Z ^R) and the editor row (indent
// and outdent, arrows, undo and redo, the brackets, quotes and operators iOS
// hides behind 123 and #+=). The active tab picks the row.
//
// Pure: the catalog of keys each row can hold, the shipped rows, what a row
// the user customised (settings "mobile.keyRow.terminal" / ".editor": ordered
// ids plus recorded combos) expands to on screen, which bytes a terminal key
// sends, which action an editor key runs, and the sticky modifiers' state
// machine. mobileTyping.js draws the row; mobileKeyEditor.js edits it.

const CHAR_NAMES = {
  "(": "Open paren", ")": "Close paren", "{": "Open brace", "}": "Close brace", "[": "Open bracket",
  "]": "Close bracket", '"': "Double quote", "'": "Single quote", ";": "Semicolon", "=": "Equals",
  "<": "Less than", ">": "Greater than", "`": "Backtick", "~": "Tilde", "|": "Pipe", "&": "Ampersand",
  "*": "Star", "#": "Hash", _: "Underscore", "+": "Plus", "!": "Bang", "?": "Question mark",
  "@": "At", "\\": "Backslash", "/": "Slash", ":": "Colon", $: "Dollar", "%": "Percent",
};

/// Each row's catalog, in the order "More keys" lists it. `keys` expands one
/// entry into several buttons (the arrows are one item in the list, four
/// keys in the row). `group` puts a hairline between unlike neighbours.
/// `combo` keys are drawn as filled chips (design/iphone/kit.css `.kr.combo`;
/// Q7: peach means waiting, so a chord isn't peach).
export const CATALOG = {
  terminal: [
    { id: "esc", label: "esc", desc: "Escape", group: "esc" },
    { id: "ctrl", label: "ctrl", desc: "Control · sticky", group: "mod", sticky: true },
    { id: "alt", label: "alt", desc: "Option / Meta · sticky", group: "mod", sticky: true },
    { id: "tab", label: "tab", desc: "Tab · completion", group: "mod" },
    { id: "arrows", label: "←↑↓→", desc: "Arrows", group: "arrows", keys: ["left", "up", "down", "right"] },
    { id: "slash", label: "/", desc: "Slash · search in TUIs", group: "sym", text: "/" },
    { id: "bang", label: "!", desc: "Bang · shell cmd in TUIs", group: "sym", text: "!" },
    { id: "pipe", label: "|", desc: "Pipe", group: "sym", text: "|" },
    { id: "tilde", label: "~", desc: "Tilde · home", group: "sym", text: "~" },
    { id: "dash", label: "-", desc: "Dash · flags", group: "sym", text: "-" },
    { id: "colon", label: ":", desc: "Colon · vim commands", group: "sym", text: ":" },
    { id: "ctrl-c", label: "^C", desc: "Interrupt", group: "combo", combo: true, bytes: "\x03" },
    { id: "ctrl-d", label: "^D", desc: "End of input", group: "combo", combo: true, bytes: "\x04" },
    { id: "ctrl-z", label: "^Z", desc: "Suspend", group: "combo", combo: true, bytes: "\x1a" },
    { id: "ctrl-r", label: "^R", desc: "History search", group: "combo", combo: true, bytes: "\x12" },
    { id: "shift-tab", label: "⇧⇥", desc: "Shift-Tab · Claude mode", group: "combo", combo: true, bytes: "\x1b[Z" },
    { id: "ctrl-l", label: "^L", desc: "Clear screen", group: "combo", combo: true, bytes: "\x0c" },
    { id: "ctrl-a", label: "^A", desc: "Start of line", group: "combo", combo: true, bytes: "\x01" },
    { id: "ctrl-e", label: "^E", desc: "End of line", group: "combo", combo: true, bytes: "\x05" },
    { id: "ctrl-u", label: "^U", desc: "Erase the line", group: "combo", combo: true, bytes: "\x15" },
    { id: "ctrl-w", label: "^W", desc: "Erase a word", group: "combo", combo: true, bytes: "\x17" },
    { id: "backslash", label: "\\", desc: "Backslash", group: "sym", text: "\\" },
    { id: "backtick", label: "`", desc: "Backtick", group: "sym", text: "`" },
    { id: "star", label: "*", desc: "Star · globs", group: "sym", text: "*" },
    { id: "amp", label: "&", desc: "Ampersand · background", group: "sym", text: "&" },
    { id: "dollar", label: "$", desc: "Dollar · variables", group: "sym", text: "$" },
    { id: "gt", label: ">", desc: "Redirect", group: "sym", text: ">" },
    { id: "home-end", label: "Home/End", desc: "Line start and end", group: "nav", keys: ["home", "end"] },
    { id: "pages", label: "PgUp/PgDn", desc: "Page up and down", group: "nav", keys: ["pgup", "pgdn"] },
    { id: "fkeys", label: "F1–F12", desc: "Function keys", group: "fn",
      keys: ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"] },
  ],
  editor: [
    { id: "indent", label: "⇥", desc: "Indent", group: "indent", action: { cmd: "indent" } },
    { id: "outdent", label: "⇤", desc: "Outdent", group: "indent", action: { cmd: "outdent" } },
    { id: "arrows", label: "←↑↓→", desc: "Arrows", group: "arrows", keys: ["left", "up", "down", "right"] },
    { id: "undo", label: "undo", desc: "Undo", group: "hist", icon: "undo", action: { cmd: "undo" } },
    { id: "redo", label: "redo", desc: "Redo", group: "hist", icon: "redo", action: { cmd: "redo" } },
    ...[..."(){}[]\"';=<>"].map((c) => ({ id: `ch:${c}`, label: c, desc: CHAR_NAMES[c], group: "sym", text: c })),
    { id: "esc", label: "esc", desc: "Escape · vim", group: "nav", action: { key: "Escape" } },
    { id: "home-end", label: "Home/End", desc: "Line start and end", group: "nav", keys: ["home", "end"] },
    { id: "pages", label: "PgUp/PgDn", desc: "Page up and down", group: "nav", keys: ["pgup", "pgdn"] },
    ...[..."`~|&*#_+!?@\\/:$%"].map((c) => ({ id: `ch:${c}`, label: c, desc: CHAR_NAMES[c], group: "sym", text: c })),
  ],
};

/// The shipped rows, as drawn in 08 and 09.
export const DEFAULT_ROWS = {
  terminal: ["esc", "ctrl", "alt", "tab", "arrows", "slash", "bang", "pipe", "tilde", "dash", "colon",
    "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-r"],
  editor: ["indent", "outdent", "arrows", "undo", "redo", ...[..."(){}[]\"';=<>"].map((c) => `ch:${c}`)],
};

/// The setting that holds each row.
export const ROW_SETTING = { terminal: "mobile.keyRow.terminal", editor: "mobile.keyRow.editor" };

/// The single keys an expanded item is made of: label, aria.
const SINGLE = {
  left: { label: "←", aria: "Left" },
  up: { label: "↑", aria: "Up" },
  down: { label: "↓", aria: "Down" },
  right: { label: "→", aria: "Right" },
  home: { label: "Home", aria: "Home" },
  end: { label: "End", aria: "End" },
  pgup: { label: "PgUp", aria: "Page up" },
  pgdn: { label: "PgDn", aria: "Page down" },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, { label: `F${i + 1}`, aria: `F${i + 1}` }])),
};

// --- recorded combos ------------------------------------------------------------

/// Keys a recorded combo may name besides a single character.
export const COMBO_KEYS = ["esc", "tab", "enter", "space", "backspace", "left", "up", "down", "right",
  "home", "end", "pgup", "pgdn", ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`)];

/// A combo's id: "combo:" + the modifiers that are on, in a fixed order, and
/// the key ("combo:ctrl+alt+x"). Null for nothing to record.
export function comboId({ ctrl = false, alt = false, shift = false, key = "" } = {}) {
  const k = normKey(key);
  if (!k) return null;
  if (!ctrl && !alt && !shift && k.length === 1) return null; // a plain character is just typing
  return "combo:" + [ctrl && "ctrl", alt && "alt", shift && "shift", k].filter(Boolean).join("+");
}

function normKey(key) {
  const s = String(key ?? "");
  if (s.length === 1) return s === "+" ? "plus" : s.toLowerCase();
  const l = s.toLowerCase();
  if (l === "plus") return "plus";
  return COMBO_KEYS.includes(l) ? l : null;
}

/// A combo id read back: { ctrl, alt, shift, key } or null when malformed.
export function parseCombo(id) {
  if (typeof id !== "string" || !id.startsWith("combo:")) return null;
  const parts = id.slice(6).split("+");
  const key = parts.pop();
  const mods = new Set(parts);
  if (!key || [...mods].some((m) => !["ctrl", "alt", "shift"].includes(m))) return null;
  const k = key === "plus" ? "plus" : normKey(key);
  if (!k) return null;
  const c = { ctrl: mods.has("ctrl"), alt: mods.has("alt"), shift: mods.has("shift"), key: k };
  return comboId(c) === id ? c : null;
}

const keyChar = (k) => (k === "plus" ? "+" : k === "space" ? " " : k);

/// How a combo reads on its key: ^ for ctrl, ⌥ for alt, ⇧ for shift.
export function comboLabel(c) {
  const k = c.key.length === 1 || c.key === "plus" ? keyChar(c.key).toUpperCase() : SINGLE[c.key]?.label ?? c.key;
  return `${c.alt ? "⌥" : ""}${c.ctrl ? "^" : ""}${c.shift ? "⇧" : ""}${k}`;
}

// --- rows ---------------------------------------------------------------------

/// One catalog entry by id (a recorded combo is made up on the fly), or null.
export function itemOf(kind, id) {
  const found = CATALOG[kind]?.find((k) => k.id === id);
  if (found) return found;
  const c = parseCombo(id);
  if (!c) return null;
  return { id, label: comboLabel(c), desc: "Recorded combo", group: "combo", combo: true, recorded: c };
}

/// A stored row, cleaned: known ids only, each once. Anything else (null, a
/// corrupt value) is the shipped row.
export function normalizeRow(kind, stored) {
  if (!Array.isArray(stored)) return [...(DEFAULT_ROWS[kind] ?? [])];
  const seen = new Set();
  const out = [];
  for (const id of stored) {
    if (typeof id !== "string" || seen.has(id) || !itemOf(kind, id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/// What the row draws, left to right: `{ key, label, aria, combo, look, icon,
/// item }` per button, with `{ bar: true }` between groups. `key` is what
/// press() takes: a single key ("left", "f5"), or the item's id. `look`:
/// "chip" for a chord (a filled chip, Q7), "sticky" for ctrl and alt (they
/// light up when armed), "plain" for the rest.
export function rowButtons(kind, ids) {
  const out = [];
  let group = null;
  for (const id of ids) {
    const item = itemOf(kind, id);
    if (!item) continue;
    if (group !== null && item.group !== group) out.push({ bar: true });
    group = item.group;
    if (item.keys) {
      for (const k of item.keys) out.push({ key: k, label: SINGLE[k].label, aria: SINGLE[k].aria, look: "plain", item: id });
    } else {
      const look = item.combo ? "chip" : item.sticky ? "sticky" : "plain";
      out.push({ key: id, label: item.label, aria: item.desc, combo: !!item.combo, look, icon: item.icon ?? null, sticky: !!item.sticky, item: id });
    }
  }
  return out;
}

/// "More keys": the catalog entries not in the row.
export function moreKeys(kind, ids) {
  const have = new Set(ids);
  return (CATALOG[kind] ?? []).filter((k) => !have.has(k.id));
}

/// Move the entry at `from` to `to` (both indices into `ids`).
export function moveKey(ids, from, to) {
  if (from === to || from < 0 || from >= ids.length) return [...ids];
  const out = [...ids];
  const [it] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, it);
  return out;
}

/// The stored form of a row: null when it is the shipped one (so a later
/// release's better defaults reach everyone who never customised).
export function storedRow(kind, ids) {
  const d = DEFAULT_ROWS[kind] ?? [];
  return ids.length === d.length && ids.every((id, i) => id === d[i]) ? null : [...ids];
}

// --- the terminal's bytes ---------------------------------------------------------

const CSI_FINAL = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
const TILDE = { pgup: 5, pgdn: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
const SS3_F = { f1: "P", f2: "Q", f3: "R", f4: "S" };

/// The bytes a named key sends, xterm-style. `appCursor`: the program asked
/// for application cursor keys (DECCKM — vim, less, a TUI), so unmodified
/// arrows (and Home/End) are SS3, not CSI. Modifiers use xterm's parameter
/// (1 + shift + 2·alt + 4·ctrl) the way a hardware keyboard would.
export function keyBytes(id, { appCursor = false, ctrl = false, alt = false, shift = false } = {}) {
  const m = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  if (id in CSI_FINAL) {
    const f = CSI_FINAL[id];
    if (m > 1) return `\x1b[1;${m}${f}`;
    return appCursor ? `\x1bO${f}` : `\x1b[${f}`;
  }
  if (id in SS3_F) return m > 1 ? `\x1b[1;${m}${SS3_F[id]}` : `\x1bO${SS3_F[id]}`;
  if (id in TILDE) return m > 1 ? `\x1b[${TILDE[id]};${m}~` : `\x1b[${TILDE[id]}~`;
  const meta = (b) => (alt ? `\x1b${b}` : b);
  switch (id) {
    case "esc":
      return "\x1b";
    case "tab":
      return shift ? "\x1b[Z" : "\t";
    case "enter":
      return meta("\r");
    case "backspace":
      return meta(ctrl ? "\x08" : "\x7f");
    case "space":
      return meta(ctrl ? "\x00" : " ");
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

/// A character with the modifiers on it: Ctrl's C0 code (when it has one),
/// then Alt as an ESC prefix.
function modChar(ch, { ctrl = false, alt = false } = {}) {
  const b = ctrl ? (ctrlByte(ch) ?? ch) : ch;
  return alt ? `\x1b${b}` : b;
}

/// A recorded combo's bytes.
export function comboBytes(c, { appCursor = false } = {}) {
  if (c.key.length === 1 || c.key === "plus") {
    const ch = keyChar(c.key);
    return modChar(c.shift ? ch.toUpperCase() : ch, c);
  }
  return keyBytes(c.key, { appCursor, ctrl: c.ctrl, alt: c.alt, shift: c.shift });
}

// --- the editor's actions -------------------------------------------------------

const EDITOR_KEY = {
  left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown",
  home: "Home", end: "End", pgup: "PageUp", pgdn: "PageDown",
};

/// What an editor key does: `{ text }` inserts, `{ cmd }` runs one of the
/// editor's commands (indent, outdent, undo, redo), `{ key, ctrl, alt,
/// shift }` is a keystroke through the editor's own keymap (vim and emacs
/// included). Null for a key the editor row doesn't know.
export function editorAction(key) {
  if (key in EDITOR_KEY) return { key: EDITOR_KEY[key] };
  const item = itemOf("editor", key);
  if (!item) return null;
  if (item.recorded) {
    const c = item.recorded;
    const named = { esc: "Escape", tab: "Tab", enter: "Enter", space: " ", backspace: "Backspace", ...EDITOR_KEY };
    const k = c.key.length === 1 || c.key === "plus" ? keyChar(c.key) : named[c.key] ?? c.key.toUpperCase();
    return { key: k, ctrl: c.ctrl, alt: c.alt, shift: c.shift };
  }
  if (item.text) return { text: item.text };
  return item.action ?? null;
}

// --- the sticky modifiers -----------------------------------------------------------

const MOD_NAME = { ctrl: "Control", alt: "Option" };
const MOD_STATE = { off: "", once: ", next key", lock: ", locked" };

/// What VoiceOver reads for a sticky modifier in `state` (off, once, lock):
/// "Control", "Control, next key", "Control, locked" (session D note 3). The
/// state is a shape on screen too (lit; the bar under it when locked).
export function stickyLabel(key, state = "off") {
  return `${MOD_NAME[key] ?? key}${MOD_STATE[state] ?? ""}`;
}

const STEP = { off: "once", once: "lock", lock: "off" };

/// The terminal row's sticky Ctrl and Alt: off → once (the next key) →
/// locked (until tapped again) → off. A key sent while "once" spends it.
export function createKeyRow() {
  const mods = { ctrl: "off", alt: "off" };
  const spend = () => {
    for (const m of ["ctrl", "alt"]) if (mods[m] === "once") mods[m] = "off";
  };
  const on = () => ({ ctrl: mods.ctrl !== "off", alt: mods.alt !== "off" });
  return {
    get ctrl() {
      return mods.ctrl;
    },
    get alt() {
      return mods.alt;
    },
    /// A tap on the row. Returns the bytes to send ("" for a modifier itself).
    press(key, { appCursor = false } = {}) {
      if (key === "ctrl" || key === "alt") {
        mods[key] = STEP[mods[key]];
        return "";
      }
      const m = on();
      let out = "";
      if (key in SINGLE || key === "esc" || key === "tab") {
        out = keyBytes(key, { appCursor, ...m });
        if (key === "tab" && m.ctrl) out = m.alt ? "\x1b\t" : "\t"; // nothing to modify on a tab
      } else {
        const item = itemOf("terminal", key);
        if (!item) return "";
        if (item.recorded) out = comboBytes(item.recorded, { appCursor });
        else if (item.bytes) out = m.alt ? `\x1b${item.bytes}` : item.bytes;
        else if (item.text) out = modChar(item.text, m);
      }
      spend();
      return out;
    },
    /// Text typed on the system keyboard while a modifier may be armed.
    /// Returns the bytes to send instead, or null to let the text through
    /// untouched. Only a single character is modified: a word from
    /// autocorrect or a paste is never a chord.
    consume(text) {
      const m = on();
      if (!m.ctrl && !m.alt) return null;
      if (typeof text !== "string" || text.length !== 1) return null;
      if (m.ctrl && !m.alt && ctrlByte(text) === null) return null;
      const b = modChar(text, m);
      spend();
      return b;
    },
    reset() {
      mods.ctrl = "off";
      mods.alt = "off";
    },
  };
}
