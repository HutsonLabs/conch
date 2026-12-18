// Customize keys (design/iphone/session.html E, settings.html C; Q22): the
// state behind the one key row editor, pure. Two drafts — the terminal row
// and the editor row — opened from what's stored (settings
// mobile.keyRow.terminal / .editor), edited in place (remove, add, move,
// record a combo, reset), and saved together on ✓. mobileKeyEditor.js draws
// it; keyRow.js holds the catalog and what a row expands to.
import {
  ROW_SETTING, DEFAULT_ROWS, normalizeRow, rowButtons, moreKeys, moveKey, storedRow, itemOf, comboId, comboLabel, COMBO_KEYS,
} from "./keyRow.js";

export const KINDS = ["terminal", "editor"];

/// "Control · sticky" → { title: "Control", note: "sticky" } (session E draws
/// the note small and quiet after the title).
export function splitDesc(desc = "") {
  const at = desc.indexOf(" · ");
  return at < 0 ? { title: desc, note: "" } : { title: desc.slice(0, at), note: desc.slice(at + 3) };
}

/// One catalog item as the list draws it.
function entry(item) {
  const { title, note } = splitDesc(item.desc);
  return {
    id: item.id, cap: item.label, title, note, combo: !!item.combo,
    look: item.combo ? "chip" : item.sticky ? "sticky" : "plain",
  };
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/// The editor's state. `stored`: { terminal, editor } as the settings hold
/// them (null or missing: the shipped row). `kind`: the row it opens on.
export function createKeyEditorModel(stored = {}, kind = "terminal") {
  const initial = Object.fromEntries(KINDS.map((k) => [k, normalizeRow(k, stored[k] ?? null)]));
  const rows = Object.fromEntries(KINDS.map((k) => [k, [...initial[k]]]));
  let at = KINDS.includes(kind) ? kind : "terminal";
  let last = null;

  const ids = (k = at) => rows[k];
  const set = (next, touched = null) => {
    rows[at] = next;
    last = touched;
  };
  const move = (from, to) => {
    const id = rows[at][from];
    set(moveKey(rows[at], from, to), id ?? null);
  };
  const step = (id, by) => {
    const i = rows[at].indexOf(id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= rows[at].length) return -1;
    move(i, j);
    return j;
  };

  return {
    get at() {
      return at;
    },
    /// The key last added or moved (the preview outlines it).
    get last() {
      return last;
    },
    select(k) {
      if (!KINDS.includes(k) || k === at) return;
      at = k;
      last = null;
    },
    ids,
    /// In the row, top to bottom.
    rows() {
      const list = rows[at];
      return list.map((id, i) => {
        const e = entry(itemOf(at, id));
        return {
          ...e, pos: i + 1, count: list.length, canUp: i > 0, canDown: i < list.length - 1,
          removeLabel: `Remove ${e.title}`, reorderLabel: `Reorder ${e.title}`,
        };
      });
    },
    /// More keys: what the row could hold and doesn't.
    more() {
      return moreKeys(at, rows[at]).map((item) => {
        const e = entry(item);
        return { ...e, addLabel: `Add ${e.title}` };
      });
    },
    positionText(id) {
      return `position ${rows[at].indexOf(id) + 1} of ${rows[at].length}`;
    },
    remove(id) {
      if (rows[at].includes(id)) set(rows[at].filter((x) => x !== id));
    },
    add(id) {
      if (rows[at].includes(id) || !itemOf(at, id)) return;
      set([...rows[at], id], id);
    },
    /// A recorded chord, added at the end. Its id, or null (nothing to
    /// record, or already in the row).
    addCombo(parts) {
      const d = comboDraft(this, parts);
      if (!d.ok) return null;
      set([...rows[at], d.id], d.id);
      return d.id;
    },
    move,
    moveUp: (id) => step(id, -1),
    moveDown: (id) => step(id, 1),
    reset() {
      set([...DEFAULT_ROWS[at]]);
    },
    isDefault: (k = at) => same(rows[k], DEFAULT_ROWS[k]),
    dirty: () => KINDS.some((k) => !same(rows[k], initial[k])),
    /// What ✓ writes: both rows, each null when it is the shipped one.
    changes: () => Object.fromEntries(KINDS.map((k) => [ROW_SETTING[k], storedRow(k, rows[k])])),
    /// The row as the keyboard draws it (keyRow.js rowButtons).
    preview: () => rowButtons(at, rows[at]),
  };
}

/// Record a combo, as it's being built: its id and cap, and whether Add
/// would take it (a chord, not already in the row).
export function comboDraft(model, parts = {}) {
  const id = comboId(parts);
  if (!id) return { id: null, label: "", ok: false };
  const item = itemOf(model.at, id);
  return { id, label: item ? item.label : comboLabel(parts), ok: !!item && !model.ids().includes(id) };
}

const NAMED = {
  Escape: "esc", Tab: "tab", Enter: "enter", " ": "space", Backspace: "backspace",
  ArrowLeft: "left", ArrowUp: "up", ArrowDown: "down", ArrowRight: "right",
  Home: "home", End: "end", PageUp: "pgup", PageDown: "pgdn",
};

/// A chord pressed on a hardware keyboard (a keydown's key, code and
/// modifiers) as a combo's parts, or null: a modifier on its own, or plain
/// typing (a character with no ctrl or alt).
export function comboFromKey({ key = "", code = "", ctrlKey = false, altKey = false, shiftKey = false } = {}) {
  let k = NAMED[key] ?? (/^F([1-9]|1[0-2])$/.test(key) ? key.toLowerCase() : null);
  if (!k && key.length === 1) {
    // Option on a Mac types a symbol (⌥x is ≈): the physical key is meant.
    const phys = /^Key([A-Z])$/.exec(code)?.[1] ?? /^Digit(\d)$/.exec(code)?.[1];
    k = (altKey && phys ? phys : key).toLowerCase();
    if (!ctrlKey && !altKey) return null;
  }
  if (!k || (!COMBO_KEYS.includes(k) && k.length !== 1)) return null;
  if (!ctrlKey && !altKey && !shiftKey) return null;
  return { ctrl: ctrlKey, alt: altKey, shift: shiftKey, key: k };
}
