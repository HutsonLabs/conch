// The quick terminal's pure half (quick.js is the page, src-tauri/src/quick.rs
// the window and the hotkey): the hotkey, as the settings row records it and
// as Rust registers it, and which shell the drop-down holds.
//
// The hotkey is stored in tauri-plugin-global-shortcut's accelerator syntax
// ("Control+Backquote"): modifiers by name, then the key by its
// KeyboardEvent.code. `code`, not `key`, because the hotkey is a physical key:
// ⌥ turns `key` into a different character on a Mac, and a layout switch
// would silently move a hotkey stored by character.

export const QUICK_HOTKEY_DEFAULT = "Control+Backquote";

// Apple's order for modifier glyphs, and the plugin's name for each.
const MODS = [
  ["ctrlKey", "Control", "⌃"],
  ["altKey", "Option", "⌥"],
  ["shiftKey", "Shift", "⇧"],
  ["metaKey", "Command", "⌘"],
];

// Keys the plugin's parser knows (global-hotkey's parse_key), with what a
// menu would print for each. Letters, digits and F-keys are added below.
const KEYS = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]",
  Backslash: "\\", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/",
  Space: "Space", Enter: "↩", Tab: "⇥", Backspace: "⌫", Delete: "⌦", Escape: "⎋",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  Home: "↖", End: "↘", PageUp: "⇞", PageDown: "⇟",
};
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") KEYS[`Key${c}`] = c;
for (let d = 0; d <= 9; d++) KEYS[`Digit${d}`] = String(d);
for (let f = 1; f <= 20; f++) KEYS[`F${f}`] = `F${f}`;

const isFKey = (code) => /^F\d+$/.test(code);

/// The accelerator a keydown spells, or null when it isn't one we'd register:
/// a bare modifier (the recorder is still waiting for the key), a key the
/// plugin can't name, or an unmodified key — a global hotkey on plain `a`
/// would take that letter from every app on the Mac. F-keys are the
/// exception, as in every hotkey picker.
export function accelFromEvent(e) {
  const code = e?.code;
  if (!code || !(code in KEYS)) return null;
  const mods = MODS.filter(([flag]) => e[flag]).map(([, name]) => name);
  if (!mods.length && !isFKey(code)) return null;
  // Shift alone changes a character, not an intent: ⇧A is just "A".
  if (mods.length === 1 && mods[0] === "Shift" && !isFKey(code)) return null;
  return [...mods, code].join("+");
}

/// How an accelerator reads in the UI: "⌃`", "⌥⌘K". Unknown spellings come
/// back as they are rather than as an empty string.
export function accelLabel(accel) {
  const parts = String(accel ?? "").split("+").filter(Boolean);
  if (!parts.length) return "";
  const key = parts.pop();
  const names = new Set(parts.map((p) => p.toLowerCase()));
  const glyphs = MODS.filter(([, name]) => names.has(name.toLowerCase())).map(([, , g]) => g);
  return glyphs.join("") + (KEYS[key] ?? key);
}

// --- Which shell the drop-down holds ----------------------------------------
//
// The active project's: the backend's anchors doc names it, and every window
// shares that doc, so the quick terminal follows whichever project was picked
// last, anywhere. With none open it is a shell in $HOME.

/// The active anchor in an anchors_load doc, or null (No project).
export function activeAnchorOf(doc) {
  const id = doc?.activeAnchorId;
  if (!id || !Array.isArray(doc?.anchors)) return null;
  return doc.anchors.find((a) => a?.id === id) ?? null;
}

/// What identifies the shell an anchor gets: its host and folder. A press
/// after a project switch compares this to decide whether to re-attach.
export function targetKey(anchor) {
  const c = anchor?.connection;
  const host = c ? `${c.user ?? ""}@${c.host}:${c.port ?? 0}` : "local";
  return `${host}|${anchor?.path ?? "~"}`;
}

/// The bar's label: the project folder's name, after its host when it is
/// remote. `hostLabel` is hostPaths.js connLabel, passed in to keep this pure.
export function whereLabel(anchor, hostLabel = (c) => c.host) {
  if (!anchor?.path) return "~";
  const name = String(anchor.path).replace(/\/+$/, "").split("/").pop() || anchor.path;
  return anchor.connection ? `${hostLabel(anchor.connection)} · ${name}` : name;
}
