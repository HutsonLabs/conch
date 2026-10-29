// Rebinding the global keymap — the pure half. keys.js's KEYMAP stays the one
// table of shortcuts; this reads it as a list of *actions* (every row that
// runs something), each with an id and the default chords its own `keys`
// text names, and layers the config file's `keybind = <chord>=<action>` lines
// over it (`<chord>=unbind` takes a chord away). Nothing here is per row: a
// row added to KEYMAP is an action, with an id and defaults, the moment it
// exists — so every shortcut, including ones written after this file, is
// rebindable without an edit here.
//
// A chord has one spelling inside the app — "ctrl+alt+shift+cmd+<key>",
// modifiers in the Mac's order, the key lowercased and named for the
// physical key (e.code), so ⌥ turning P into π doesn't matter. ⌘ is the
// Super/Windows key off the Mac, which is where the keymap already reads it
// (keys.js onKey: metaKey). parseChord accepts the spellings people write:
// the sheet's glyphs (⌘⇧P), cmd/super/meta/command, ctrl/control, alt/opt/
// option, shift.
//
// No DOM, no Tauri: keys.js dispatches with it, keybindsUi.js edits with it,
// and ui/test/keybinds.test.js pins it.

const ORDER = ["ctrl", "alt", "shift", "cmd"];
const GLYPH = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
const GLYPH_MODS = { "⌃": "ctrl", "⌥": "alt", "⇧": "shift", "⌘": "cmd" };
const MOD_NAMES = {
  cmd: "cmd", command: "cmd", super: "cmd", meta: "cmd", win: "cmd", mod: "cmd",
  ctrl: "ctrl", control: "ctrl",
  alt: "alt", opt: "alt", option: "alt",
  shift: "shift",
};

// Named keys, glyphs and words, onto the one name each.
const KEY_NAMES = {
  up: "up", arrowup: "up", "↑": "up",
  down: "down", arrowdown: "down", "↓": "down",
  left: "left", arrowleft: "left", "←": "left",
  right: "right", arrowright: "right", "→": "right",
  enter: "enter", return: "enter", "↩": "enter", "⏎": "enter",
  tab: "tab", "⇥": "tab",
  escape: "escape", esc: "escape", "⎋": "escape",
  backspace: "backspace", "⌫": "backspace",
  delete: "delete", del: "delete", "⌦": "delete",
  space: "space", "␣": "space",
  home: "home", end: "end", pageup: "pageup", pagedown: "pagedown",
  // ⌘+ is pressed as ⌘= (the sheet's "⌘+"); − is the sheet's minus sign.
  plus: "=", "+": "=", equal: "=",
  minus: "-", "−": "-",
  comma: ",", period: ".", slash: "/", backslash: "\\", backquote: "`", grave: "`",
  semicolon: ";", quote: "'", bracketleft: "[", bracketright: "]",
};
// A shifted character names its key with ⇧ (US layout): ⌘? is ⇧⌘/.
const SHIFTED = {
  "?": "/", "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8",
  "(": "9", ")": "0", _: "-", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",",
  ">": ".", "~": "`",
};
const PLAIN = /^[a-z0-9\-=[\]\\;',./`]$/;
const FKEY = /^f([1-9]|1\d|2[0-4])$/;

/// One key token → `{ key, shift }`, or null.
function keyOf(tok) {
  const lower = tok.toLowerCase();
  if (KEY_NAMES[lower]) return { key: KEY_NAMES[lower], shift: false };
  if (SHIFTED[tok]) return { key: SHIFTED[tok], shift: true };
  if (PLAIN.test(lower) || FKEY.test(lower)) return { key: lower, shift: false };
  return null;
}

const compose = (mods, key) => {
  // Without ⌘, ⌃ or ⌥ a key is typing — only an F-key stands alone.
  if (!mods.has("cmd") && !mods.has("ctrl") && !mods.has("alt") && !FKEY.test(key)) return null;
  return [...ORDER.filter((m) => mods.has(m)), key].join("+");
};

/// A chord however it is written ("⌘⇧P", "cmd+shift+p", "super+shift+p")
/// → its one spelling ("shift+cmd+p"), or null.
export function parseChord(input) {
  let s = String(input ?? "").trim();
  if (!s) return null;
  // A trailing + is the key itself after another + or a glyph ("cmd++",
  // "⌘+"); after a word it's a separator with nothing after it.
  let plusKey = false;
  if (s.endsWith("+") && (s.length === 1 || s[s.length - 2] === "+" || GLYPH_MODS[s[s.length - 2]])) {
    plusKey = true;
    s = s.slice(0, -1);
  }
  const parts = s.replace(/[⌃⌥⇧⌘]/g, (g) => `${GLYPH_MODS[g]}+`).split("+").filter(Boolean);
  const keyTok = plusKey ? "+" : parts.pop();
  if (!keyTok) return null;
  const mods = new Set();
  for (const p of parts) {
    const m = MOD_NAMES[p.toLowerCase()];
    if (!m) return null;
    mods.add(m);
  }
  const k = keyOf(keyTok);
  if (!k) return null;
  if (k.shift) mods.add("shift");
  return compose(mods, k.key);
}

// e.code → key name, for the codes that aren't KeyX / DigitN / Fn.
const CODES = {
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
  Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`", ArrowUp: "up", ArrowDown: "down",
  ArrowLeft: "left", ArrowRight: "right", Enter: "enter", NumpadEnter: "enter", Tab: "tab",
  Escape: "escape", Backspace: "backspace", Delete: "delete", Space: "space", Home: "home", End: "end",
  PageUp: "pageup", PageDown: "pagedown",
};

/// The chord a keydown presses, or null for typing and bare modifiers.
export function eventChord(e) {
  let key = null;
  const code = e?.code;
  if (code) {
    const m = /^Key([A-Z])$|^Digit(\d)$|^(F\d{1,2})$/.exec(code);
    key = m ? (m[1] ?? m[2] ?? m[3]).toLowerCase() : (CODES[code] ?? null);
  } else if (e?.key) {
    key = keyOf(e.key)?.key ?? null; // a synthetic event with no code
  }
  if (!key) return null;
  const mods = new Set();
  if (e.ctrlKey) mods.add("ctrl");
  if (e.altKey) mods.add("alt");
  if (e.shiftKey) mods.add("shift");
  if (e.metaKey) mods.add("cmd");
  return compose(mods, key);
}

const KEY_GLYPH = {
  up: "↑", down: "↓", left: "←", right: "→", enter: "↩", tab: "⇥", escape: "⎋",
  backspace: "⌫", delete: "⌦", space: "Space", home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn",
};

/// How a chord reads in the sheet and the palette: "⌃⌥⇧⌘K".
export function chordLabel(chord) {
  const parts = String(chord ?? "").split("+");
  // "cmd+=" has no empty part, but a chord on "+" never exists: it's "=".
  const key = parts.pop();
  const mods = parts.map((m) => GLYPH[m] ?? "").join("");
  return mods + (KEY_GLYPH[key] ?? (FKEY.test(key) ? key.toUpperCase() : key.toUpperCase()));
}

/// A row's `keys` text → the chords it names, and the tokens that aren't
/// chords (a gesture, "▶ menu") kept for display. A digit range ("⌘1…9")
/// names each chord in it.
export function rowChords(keys) {
  const out = { chords: [], rest: [] };
  for (const tok of String(keys ?? "").split(/\s+/).filter(Boolean)) {
    const range = /^(.*?)(\d)…(\d)$/.exec(tok);
    if (range) {
      const each = [];
      for (let d = +range[2]; d <= +range[3]; d++) each.push(parseChord(range[1] + d));
      if (each.length && each.every(Boolean)) {
        out.chords.push(...each);
        continue;
      }
    }
    const c = parseChord(tok);
    if (c) out.chords.push(c);
    else out.rest.push(tok);
  }
  return out;
}

const resolveV = (v) => (typeof v === "function" ? v() : v);

/// A label's name for an id: up to its explanation (" — …", " (…)", ": …"),
/// lowercased, words joined by dashes.
const slug = (s) =>
  String(s ?? "")
    .split(/ — | \(|: /)[0]
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/// Every KEYMAP row that runs something, as
/// `{ id, label, section, keys, defaults, rest, row }`. The id is the row's
/// own `action` if it names one, else its menu id, else its label's slug; a
/// clash takes the section's name, then a number.
export function actionsOf(sections) {
  const out = [];
  const seen = new Set();
  for (const section of sections ?? []) {
    for (const row of section.items ?? []) {
      if (!row.run) continue;
      const label = resolveV(row.label);
      let id = row.action ?? row.menu ?? (slug(label) || "action");
      if (seen.has(id)) id = `${id}-${slug(section.title)}`;
      for (let n = 2; seen.has(id); n++) id = `${id.replace(/-\d+$/, "")}-${n}`;
      seen.add(id);
      const { chords, rest } = rowChords(resolveV(row.keys));
      out.push({ id, label, section: section.title, defaults: chords, rest, row });
    }
  }
  return out;
}

/// `<chord>=<action>` → `{ chord, action }`, or `{ error }`. Split on the
/// last `=`, so "cmd+==zoom-in" binds ⌘=.
export function parseKeybind(line) {
  const s = String(line ?? "").trim();
  const at = s.lastIndexOf("=");
  if (at <= 0) return { error: "expected <chord>=<action>" };
  const chordText = s.slice(0, at).trim();
  const action = s.slice(at + 1).trim();
  if (!action) return { error: "no action after the =" };
  const chord = parseChord(chordText);
  if (!chord) return { error: `can't read the chord "${chordText}"` };
  return { chord, action };
}

/// The keymap as the lines leave it:
///   byChord    chord → action id, for every bound chord
///   chordsOf   action id → its chords, defaults first
///   custom     chord → action id where that chord isn't one of the action's
///              defaults: what keys.js runs ahead of its own table
///   released   chords the app no longer takes (unbound, or a default left
///              with no action): keys.js lets them fall through
///   errors     one line each for the lines that couldn't apply
/// Lines apply in order, so a later one wins. A chord two rows both list
/// belongs to the first, as onKey's table has always had it.
export function resolveBindings(actions, lines) {
  const byId = new Map(actions.map((a) => [a.id, a]));
  const chordsOf = new Map(actions.map((a) => [a.id, [...a.defaults]]));
  const byChord = new Map();
  for (const a of actions) for (const c of a.defaults) if (!byChord.has(c)) byChord.set(c, a.id);
  const released = new Set();
  const errors = [];
  for (const line of lines ?? []) {
    const kb = parseKeybind(line);
    const bad = kb.error ?? (kb.action !== "unbind" && !byId.has(kb.action) ? `unknown action "${kb.action}"` : null);
    if (bad) {
      errors.push(`keybind = ${String(line).trim()}: ${bad}`);
      continue;
    }
    const prev = byChord.get(kb.chord);
    if (prev) chordsOf.set(prev, chordsOf.get(prev).filter((c) => c !== kb.chord));
    byChord.delete(kb.chord);
    if (kb.action === "unbind") {
      released.add(kb.chord);
      continue;
    }
    released.delete(kb.chord);
    byChord.set(kb.chord, kb.action);
    if (!chordsOf.get(kb.action).includes(kb.chord)) chordsOf.get(kb.action).push(kb.chord);
  }
  const custom = new Map();
  for (const [c, id] of byChord) if (!byId.get(id).defaults.includes(c)) custom.set(c, id);
  for (const a of actions) for (const c of a.defaults) if (!byChord.has(c)) released.add(c);
  return { byChord, chordsOf, custom, released, errors };
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/// Whether the lines changed an action's chords.
export const isChanged = (action, res) => !sameList(res.chordsOf.get(action.id) ?? action.defaults, action.defaults);

/// What the sheet and the palette print for an action: the row's own text
/// while its chords are the defaults (it says "⌘1…9" better than nine
/// chords), else the gestures it documents and its chords now.
export function effectiveKeys(action, res) {
  if (!isChanged(action, res)) return resolveV(action.row.keys) ?? "";
  return [...action.rest, ...res.chordsOf.get(action.id).map(chordLabel)].join(" ");
}

/// The other action that has `chord`, or null.
export function findConflict(res, chord, id) {
  const other = res.byChord.get(chord);
  return other && other !== id ? other : null;
}

const linesWhere = (lines, drop) =>
  (lines ?? []).filter((l) => {
    const kb = parseKeybind(l);
    return kb.error || !drop(kb);
  });

/// The keybind lines with `action` on `chord` alone: its other lines go, the
/// defaults it still holds are unbound, any line putting `chord` elsewhere
/// goes, and `chord=<id>` is added (taking it from whoever had it).
export function rebind(lines, action, chord, res) {
  const out = linesWhere(lines, (kb) => kb.action === action.id || kb.chord === chord);
  for (const c of action.defaults) {
    if (c === chord || res.byChord.get(c) !== action.id) continue;
    if (!out.some((l) => { const kb = parseKeybind(l); return kb.chord === c && kb.action === "unbind"; })) {
      out.push(`${c}=unbind`);
    }
  }
  out.push(`${chord}=${action.id}`);
  return out;
}

/// The keybind lines without anything about `action`: its own lines, and any
/// that unbind or move one of its defaults.
export function resetAction(lines, action) {
  return linesWhere(lines, (kb) => kb.action === action.id || action.defaults.includes(kb.chord));
}

/// The Key Bindings pane's search: an action's label, id or section holds
/// the query, or the query is a chord the action has now ("⌘K", "cmd+k").
export function matchAction(action, res, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  const chord = parseChord(q);
  if (chord && (res.chordsOf.get(action.id) ?? []).includes(chord)) return true;
  return `${action.label} ${action.id} ${action.section} ${effectiveKeys(action, res)}`.toLowerCase().includes(q);
}
