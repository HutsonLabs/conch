// The editor's familiar-keys layer (ui/src/editorKeymap.js): the VS Code-shaped
// binding table, the glyphs the cheat sheet prints for it, the policy that
// decides when a global ⌘ chord yields to the editor, and the vim / emacs
// presets the settings modal swaps in.
//
// What is pinned here is the shape, not CodeMirror's commands: the table can
// grow, but it must never bind one chord twice, never ship a chord the sheet
// can't describe, and never leave a global collision implicit.
import { test, expect } from "bun:test";
import {
  EDITOR_BINDINGS, chordGlyphs, editorKeymap, yieldsToEditor, editorSheetRows,
  PRESETS, normalizePreset, presetExtensions, installVimEx, insertBlankLineAbove,
  toggleLineNumbers,
} from "../src/editorKeymap.js";
import { getSetting, setSettings } from "../src/settings.js";
import { EditorState, deleteLine } from "../vendor/codemirror/codemirror.js";

// ---- The binding table --------------------------------------------------

test("no chord is bound twice", () => {
  const keys = EDITOR_BINDINGS.map((b) => b.key);
  expect(new Set(keys).size).toBe(keys.length);
  const glyphs = EDITOR_BINDINGS.map((b) => b.keys);
  expect(new Set(glyphs).size).toBe(glyphs.length);
});

test("every binding carries a chord, its glyphs, a label and a command", () => {
  expect(EDITOR_BINDINGS.length).toBeGreaterThan(10);
  for (const b of EDITOR_BINDINGS) {
    expect(typeof b.key).toBe("string");
    expect(b.key.length).toBeGreaterThan(0);
    expect(b.keys).toBe(chordGlyphs(b.key));
    expect(typeof b.label).toBe("string");
    expect(b.label.trim().length).toBeGreaterThan(0);
    expect(typeof b.run).toBe("function");
  }
});

test("the VS Code set is all there, on the Mac chords people arrive with", () => {
  const by = Object.fromEntries(EDITOR_BINDINGS.map((b) => [b.keys, b.label]));
  for (const chord of [
    "⌘D", "⌘⇧L", "⌘⇧K", "⌥↑", "⌥↓", "⌥⇧↑", "⌥⇧↓", "⌘⏎", "⌘⇧⏎", "⌘]", "⌘[",
    "⌘⇧\\", "⌘⌥[", "⌘⌥]", "⌘/", "⌥⇧A", "⌃G", "⌘⌥↑", "⌘⌥↓", "⌘L",
  ]) {
    expect(by[chord], chord).toBeDefined();
  }
  expect(by["⌘/"]).toMatch(/comment/i);
  expect(by["⌘D"]).toMatch(/occurrence/i);
  expect(by["⌃G"]).toMatch(/line/i);
});

test("editorKeymap() is a CodeMirror extension carrying the whole table", () => {
  // A keymap.of() facet provider: something EditorState.create accepts.
  const state = EditorState.create({ doc: "", extensions: [editorKeymap()] });
  expect(state).toBeDefined();
});

// ---- Glyphs -------------------------------------------------------------

test("chordGlyphs spells CodeMirror key names the way the sheet does", () => {
  // Modifier order follows keys.js's rows: ⌘ first, then ⌃ ⌥ ⇧.
  expect(chordGlyphs("Mod-d")).toBe("⌘D");
  expect(chordGlyphs("Shift-Mod-k")).toBe("⌘⇧K");
  expect(chordGlyphs("Mod-Shift-l")).toBe("⌘⇧L");
  expect(chordGlyphs("Alt-ArrowUp")).toBe("⌥↑");
  expect(chordGlyphs("Shift-Alt-ArrowDown")).toBe("⌥⇧↓");
  expect(chordGlyphs("Mod-Enter")).toBe("⌘⏎");
  expect(chordGlyphs("Mod-Alt-[")).toBe("⌘⌥[");
  expect(chordGlyphs("Shift-Mod-\\")).toBe("⌘⇧\\");
  expect(chordGlyphs("Ctrl-g")).toBe("⌃G");
  expect(chordGlyphs("Alt-A")).toBe("⌥⇧A");
  expect(chordGlyphs("Mod-/")).toBe("⌘/");
});

// ---- Collision policy ---------------------------------------------------

test("a global chord the editor also binds yields while the editor has focus", () => {
  expect(yieldsToEditor("⌘D", { editorFocused: true })).toBe(true);
  expect(yieldsToEditor("⌘/", { editorFocused: true })).toBe(true);
});

test("...and keeps its global meaning everywhere else", () => {
  expect(yieldsToEditor("⌘D", { editorFocused: false })).toBe(false);
  expect(yieldsToEditor("⌘/", { editorFocused: false })).toBe(false);
});

test("a chord the editor never claims is left to the global layer", () => {
  expect(yieldsToEditor("⌘K", { editorFocused: true })).toBe(false);
  expect(yieldsToEditor("⌘T", { editorFocused: true })).toBe(false);
});

// ---- Cheat sheet --------------------------------------------------------

test("the sheet's editor rows come straight from the table", () => {
  const rows = editorSheetRows();
  expect(rows.length).toBe(EDITOR_BINDINGS.length);
  for (const r of rows) {
    expect(Object.keys(r).sort()).toEqual(["keys", "label"]);
  }
  expect(rows.find((r) => r.keys === "⌘/")?.label).toMatch(/comment/i);
});

// ---- Presets ------------------------------------------------------------

test("the preset vocabulary is default / vim / emacs, and default is first", () => {
  expect(PRESETS).toEqual(["default", "vim", "emacs"]);
});

test("normalizePreset maps anything it doesn't know to default", () => {
  expect(normalizePreset("vim")).toBe("vim");
  expect(normalizePreset("emacs")).toBe("emacs");
  expect(normalizePreset("default")).toBe("default");
  expect(normalizePreset("sublime")).toBe("default");
  expect(normalizePreset(undefined)).toBe("default");
  expect(normalizePreset(null)).toBe("default");
  expect(normalizePreset(42)).toBe("default");
});

test("presetExtensions swaps in vim / emacs and nothing for default", () => {
  expect(presetExtensions("default")).toEqual([]);
  expect(presetExtensions("nope")).toEqual([]);
  const vimExt = presetExtensions("vim");
  const emacsExt = presetExtensions("emacs");
  expect(vimExt.length).toBeGreaterThan(0);
  expect(emacsExt.length).toBeGreaterThan(0);
  // Both must be something a state can be built from.
  expect(EditorState.create({ doc: "", extensions: vimExt })).toBeDefined();
  expect(EditorState.create({ doc: "", extensions: emacsExt })).toBeDefined();
});

test("installVimEx makes :w (and :write) save the buffer", () => {
  const defined = [];
  const fakeVim = { defineEx: (name, prefix, fn) => defined.push({ name, prefix, fn }) };
  let saves = 0;
  installVimEx(() => { saves++; }, fakeVim);
  const w = defined.find((d) => d.name === "write");
  expect(w).toBeDefined();
  expect(w.prefix).toBe("w");
  w.fn();
  expect(saves).toBe(1);
});

// ---- Commands -----------------------------------------------------------

/// A stand-in for an EditorView: CodeMirror's commands only need state and
/// dispatch, which is what lets them be exercised without a DOM.
function fakeView(doc, anchor) {
  let state = EditorState.create({ doc, selection: { anchor } });
  return {
    get state() { return state; },
    dispatch(tr) { state = (tr.state ? tr : state.update(tr)).state; },
  };
}

const run = (glyphs, v) => EDITOR_BINDINGS.find((b) => b.keys === glyphs).run(v);

test("⌘⇧K is CodeMirror's deleteLine (it needs a real view to run)", () => {
  const b = EDITOR_BINDINGS.find((x) => x.keys === "⌘⇧K");
  expect(b.run).toBe(deleteLine);
});

test("⌥↓ moves the line down, ⌥⇧↓ copies it", () => {
  const v = fakeView("a\nb", 0);
  run("⌥↓", v);
  expect(v.state.doc.toString()).toBe("b\na");
  const c = fakeView("a\nb", 0);
  run("⌥⇧↓", c);
  expect(c.state.doc.toString()).toBe("a\na\nb");
});

test("⌘⏎ opens a line below; ⌘⇧⏎ opens one above, keeping the indent", () => {
  const below = fakeView("  foo\nbar", 3);
  run("⌘⏎", below);
  expect(below.state.doc.toString()).toBe("  foo\n  \nbar");
  const above = fakeView("  foo\nbar", 3);
  expect(insertBlankLineAbove(above)).toBe(true);
  expect(above.state.doc.toString()).toBe("  \n  foo\nbar");
  // The caret lands on the new line, after its indent, ready to type.
  expect(above.state.selection.main.head).toBe(2);
});

test("⌘⇧⏎ above the first line works too — nothing to anchor the insert on", () => {
  const v = fakeView("foo", 1);
  run("⌘⇧⏎", v);
  expect(v.state.doc.toString()).toBe("\nfoo");
  expect(v.state.selection.main.head).toBe(0);
});

// ---- Symbol navigation --------------------------------------------------

test("⌘⇧O is in the table — go to symbol, so the sheet lists it and the global layer yields", () => {
  const b = EDITOR_BINDINGS.find((x) => x.keys === "⌘⇧O");
  expect(b).toBeDefined();
  expect(b.label).toMatch(/symbol/i);
  expect(yieldsToEditor("⌘⇧O", { editorFocused: true })).toBe(true);
  // The chord is announced as a window event rather than run in place: the
  // picker is a DOM module and this table has to stay pure. The event carries
  // the view so the listener needn't reach back for it.
  const seen = [];
  const win = globalThis.window;
  globalThis.window = { dispatchEvent: (e) => { seen.push(e); return true; } };
  try {
    expect(b.run("the-view")).toBe(true);
  } finally {
    if (win === undefined) delete globalThis.window; else globalThis.window = win;
  }
  expect(seen.length).toBe(1);
  expect(seen[0].type).toBe("editor-go-to-symbol");
  expect(seen[0].detail).toEqual({ view: "the-view" });
});

// ---- Prose line numbers -------------------------------------------------

test("⌘⌥L writes the preference rather than a class on one view", () => {
  // The pin used to be a class on view.dom, which the next tab switch undid.
  // It is a persisted preference now (editor.js paints it), so the chord takes
  // no view at all.
  const before = getSetting("editorProseLineNumbers");
  try {
    setSettings({ editorProseLineNumbers: false });
    expect(toggleLineNumbers()).toBe(true);
    expect(getSetting("editorProseLineNumbers")).toBe(true);
    const b = EDITOR_BINDINGS.find((x) => x.keys === "⌘⌥L");
    expect(b.run).toBe(toggleLineNumbers);
    expect(b.label).toMatch(/line numbers/i);
    // …and it is a toggle, not a switch-on.
    expect(b.run()).toBe(true);
    expect(getSetting("editorProseLineNumbers")).toBe(false);
  } finally {
    setSettings({ editorProseLineNumbers: before });
  }
});

// ---- The rendered markdown ----------------------------------------------

test("⌘⌥M asks for the rendered markdown, which has no button any more", () => {
  const b = EDITOR_BINDINGS.find((x) => x.keys === "⌘⌥M");
  expect(b).toBeDefined();
  expect(b.label).toMatch(/rendered markdown/i);
  // Announced, not run: the flip is editor.js's tab machinery and this table
  // holds no editor. Same shape as ⌘⌥F and ⌘⇧O.
  const seen = [];
  const win = globalThis.window;
  globalThis.window = { dispatchEvent: (e) => { seen.push(e); return true; } };
  try {
    expect(b.run("the-view")).toBe(true);
  } finally {
    if (win === undefined) delete globalThis.window; else globalThis.window = win;
  }
  expect(seen.length).toBe(1);
  expect(seen[0].type).toBe("editor-show-markdown");
  // The global layer leaves every ⌥ chord that isn't a ⌘⌥ arrow or digit to
  // the editor (keys.js), so nothing has to yield for this one — but the sheet
  // still prints it.
  expect(editorSheetRows().some((r) => r.keys === "⌘⌥M")).toBe(true);
});
