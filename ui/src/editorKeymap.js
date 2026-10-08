// The editor's familiar keys: the VS Code-shaped chord table, and the vim /
// emacs presets that replace it wholesale for the people who arrive with
// different fingers.
//
// Why a table of our own when CodeMirror's defaultKeymap already binds most of
// these: the sheet (keys.js) has to *describe* them, the global layer has to
// know which of its own ⌘ chords must stand down while the editor has focus,
// and the few VS Code chords CodeMirror doesn't bind by default (⌘L, ⌘⇧⏎,
// ⌃G, ⌥⌘F) need a home. One table answers all three, and it is pure — no DOM,
// no Tauri — so bun can check it never binds a chord twice or ships one it
// can't spell.
//
// Chords are written in CodeMirror's key-name syntax ("Shift-Mod-k") and the
// glyphs the sheet prints are derived from that by chordGlyphs(), so the two
// can't drift. Mac only: Mod is ⌘ here, as everywhere in the app.
//
// Collisions with keys.js's global table, each resolved on purpose:
//
//   ⌘D   Global "split the terminal right", guarded there by !typing(), and
//        CodeMirror's content is contenteditable so a focused editor already
//        reads as typing. The guard now also consults yieldsToEditor() so the
//        yield is spelled out rather than an accident of the DOM.
//   ⌘/   Was the global cheat sheet, unguarded — it stole toggle-comment, the
//        one editor chord everyone reaches for. The sheet moved to ⌘⇧/ (⌘?)
//        and ⌘/ belongs to the editor.
//   ⌘⇧K  Global ⌘K clears the terminal on e.key "k"; shifted, e.key is "K",
//        which the global layer's shift bail lets fall through. No overlap.
//   ⌥-anything (⌥↑ ⌥↓ ⌥⇧↑ ⌥⇧↓ ⌥⇧A ⌘⌥[ ⌘⌥] ⌥⌘F)
//        keys.js returns early on every ⌥ chord that isn't a ⌘⌥ arrow or a
//        ⌘⌥ digit ("⌥ is Meta in the terminal"). None of these are. No overlap.
//   ⌘⌥↑ ⌘⌥↓ (add a caret above / below)
//        keys.js takes ⌘⌥ arrows for split focus only while the terminal has
//        focus, and only ←/→ cycle panes otherwise; ↑/↓ from the editor fall
//        through untouched.
//   ⌃G   keys.js takes just two ⌃ chords (⌃⇥, ⌃−); ⌃G reaches the editor.
//        VS Code on the Mac puts go-to-line here, and ⌘G stays "find next" as
//        every Mac app has it (CodeMirror's searchKeymap).
//   ⌘L ⌘] ⌘[ ⌘⇧L ⌘⇧\ ⌘⏎ ⌘⇧⏎
//        Not bound globally (shifted ones fall through the shift bail).
//
// The presets: `vim()` and `emacs()` come from the vendored bundle
// (@replit/codemirror-vim, @replit/codemirror-emacs). Per vim's README its
// extension must precede every other keymap, which is why editor.js puts the
// preset compartment at the head of its extension list.
import {
  keymap, EditorSelection,
  selectNextOccurrence, selectSelectionMatches, gotoLine,
  deleteLine, moveLineUp, moveLineDown, copyLineUp, copyLineDown, insertBlankLine,
  indentMore, indentLess, cursorMatchingBracket, foldCode, unfoldCode,
  toggleComment, toggleBlockComment, selectLine, addCursorAbove, addCursorBelow,
  vim, Vim, emacs,
} from "../vendor/codemirror/codemirror.js";
// The one import here that isn't CodeMirror: two chords answer a preference
// rather than the buffer in front of them. settings.js is plain state over a
// guarded localStorage — no DOM, no Tauri — so the table stays checkable under
// bun.
import { getSetting, setSettings } from "./settings.js";

/// ⌘⌥L: show the line numbers in prose. In a markdown buffer they are off by
/// default — prose has no line 47, and a column of numbers beside a sentence
/// is noise — and this chord is now the only thing that brings them up: the
/// margin no longer reveals them under the pointer. The answer is a persisted
/// preference (editorProseLineNumbers) rather than a class on this view, so it
/// holds across a tab switch and a restart; editor.js owns painting it onto
/// whichever view is in front. In a code buffer the numbers are always up, so
/// the chord changes nothing visible there rather than being a surprise.
export function toggleLineNumbers() {
  setSettings({ editorProseLineNumbers: !getSetting("editorProseLineNumbers") });
  return true;
}

/// Open a line above the caret's line, carrying the line's indent — the
/// counterpart to CodeMirror's insertBlankLine (which only opens below).
export function insertBlankLineAbove({ state, dispatch }) {
  if (state.readOnly) return false;
  const changes = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.from);
    const indent = /^\s*/.exec(line.text)[0];
    return {
      changes: { from: line.from, insert: indent + state.lineBreak },
      range: EditorSelection.cursor(line.from + indent.length),
    };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
}

// Glyph order copies keys.js's rows (⌘⇧A, ⌘⌥←, ⌃⇧⇥): ⌘ first, then ⌃ ⌥ ⇧.
const MODS = [["Mod", "⌘"], ["Ctrl", "⌃"], ["Alt", "⌥"], ["Shift", "⇧"]];
const NAMED = {
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  Enter: "⏎", Escape: "⎋", Backspace: "⌫", Delete: "⌦", Tab: "⇥", " ": "␣",
};

/// The sheet's spelling of a CodeMirror key name: "Shift-Mod-k" → "⌘⇧K".
/// A capital letter in the name ("Alt-A") is CodeMirror's way of saying ⇧ is
/// held, so it reads as ⇧ too.
export function chordGlyphs(key) {
  const parts = key.split("-");
  const name = parts.pop();
  const held = new Set(parts);
  if (/^[A-Z]$/.test(name)) held.add("Shift");
  const mods = MODS.filter(([m]) => held.has(m)).map(([, g]) => g).join("");
  return mods + (NAMED[name] ?? name.toUpperCase());
}

/// One binding: `key` is what CodeMirror matches, `keys` what the sheet
/// prints, `label` how the sheet describes it, `run` the command.
const bind = (key, label, run) => ({ key, keys: chordGlyphs(key), label, run });

/// The table. Order is the sheet's order: selection first, then lines, then
/// structure, then the things that open a panel.
export const EDITOR_BINDINGS = [
  bind("Mod-d", "Select the next occurrence (another caret)", selectNextOccurrence),
  bind("Mod-Shift-l", "Select every occurrence", selectSelectionMatches),
  bind("Mod-l", "Select the line", selectLine),
  bind("Mod-Alt-ArrowUp", "Add a caret above", addCursorAbove),
  bind("Mod-Alt-ArrowDown", "Add a caret below", addCursorBelow),
  bind("Shift-Mod-k", "Delete the line", deleteLine),
  bind("Alt-ArrowUp", "Move the line up", moveLineUp),
  bind("Alt-ArrowDown", "Move the line down", moveLineDown),
  bind("Shift-Alt-ArrowUp", "Copy the line up", copyLineUp),
  bind("Shift-Alt-ArrowDown", "Copy the line down", copyLineDown),
  bind("Mod-Enter", "Open a line below", insertBlankLine),
  bind("Shift-Mod-Enter", "Open a line above", insertBlankLineAbove),
  bind("Mod-]", "Indent", indentMore),
  bind("Mod-[", "Outdent", indentLess),
  bind("Mod-/", "Toggle the line comment", toggleComment),
  bind("Alt-A", "Toggle a block comment", toggleBlockComment),
  bind("Shift-Mod-\\", "Jump to the matching bracket", cursorMatchingBracket),
  bind("Mod-Alt-[", "Fold the block", foldCode),
  bind("Mod-Alt-]", "Unfold the block", unfoldCode),
  bind("Ctrl-g", "Go to line", gotoLine),
  bind("Mod-Alt-l", "Show the line numbers (markdown)", toggleLineNumbers),
  // The rendered document (editor.js showMarkdownPreview). Markdown lost the
  // header's render toggle — the button is for the files you *look* at, and
  // markdown is one you read while you write it — but the capability is worth
  // a chord. Announced as a window event for the same reason ⌘⌥F and ⌘⇧O are:
  // the flip is the editor's tab machinery, and this table has no editor.
  bind("Mod-Alt-m", "Show the rendered markdown", () => {
    window.dispatchEvent(new CustomEvent("editor-show-markdown"));
    return true;
  }),
  // The find bar with its replace row open (editorFindUi.js). Announced the
  // way ⌘⇧O is below, for the same reason: the bar is DOM, this table isn't.
  bind("Mod-Alt-f", "Find and replace", (view) => {
    window.dispatchEvent(new CustomEvent("editor-find-replace", { detail: { view } }));
    return true;
  }),
  // Go to symbol (symbolPicker.js). Not a CodeMirror command — the picker is
  // an overlay with a language-server round trip behind it — so the chord is
  // announced as a window event carrying the view, the way the editor's own
  // "new tab" button announces quick open, and this table stays pure. keys.js
  // lets shifted keys it doesn't bind fall through, so ⌘⇧O reaches CodeMirror.
  bind("Shift-Mod-o", "Go to symbol in the file", (view) => {
    window.dispatchEvent(new CustomEvent("editor-go-to-symbol", { detail: { view } }));
    return true;
  }),
  // The run / test gutter (#9): run what the caret is in — the test, its
  // describe, a main, a script or recipe; the whole file when it is in a
  // test file but in no test — or rerun just what failed last time. ⌃R is
  // free here: keys.js leaves it to the shell's reverse-search in the
  // terminal, and nothing in CodeMirror's default keymap binds it. The vim
  // and emacs presets do (redo, isearch backward), and their keymap comes
  // first — there the ▶ and the palette run it. Announced like ⌘⇧O:
  // runGutterUi.js owns the terminal side.
  bind("Ctrl-r", "Run the test, main or script at the caret (▶)", (view) => {
    window.dispatchEvent(new CustomEvent("run-gutter", { detail: { view, action: "run" } }));
    return true;
  }),
  bind("Shift-Ctrl-r", "Rerun the tests that failed in this file", (view) => {
    window.dispatchEvent(new CustomEvent("run-gutter", { detail: { view, action: "failed" } }));
    return true;
  }),
];

/// The CodeMirror extension. Sits above defaultKeymap in editor.js so the
/// table's reading of a chord wins where the two overlap.
export function editorKeymap() {
  return keymap.of(EDITOR_BINDINGS.map(({ key, run }) => ({ key, run })));
}

/// The collision policy: does a global chord (in sheet glyphs, "⌘D") belong
/// to the editor right now? True only while the editor has focus AND the
/// table binds that chord — a chord the editor never claims keeps its global
/// meaning even with the caret in a buffer.
export function yieldsToEditor(keys, { editorFocused }) {
  return !!editorFocused && EDITOR_BINDINGS.some((b) => b.keys === keys);
}

/// The sheet's Editor rows, in keys.js's row shape.
export function editorSheetRows() {
  return EDITOR_BINDINGS.map(({ keys, label }) => ({ keys, label }));
}

// --- Presets -------------------------------------------------------------

export const PRESETS = ["default", "vim", "emacs"];

/// A stored value that isn't one of the three reads as default — a blob
/// hand-edited or written by a build that knew another preset must not leave
/// the editor keyless.
export const normalizePreset = (v) => (PRESETS.includes(v) ? v : "default");

/// The extensions a preset adds on top of the table. Default adds nothing:
/// the table plus CodeMirror's own keymaps already are the default.
export function presetExtensions(v) {
  switch (normalizePreset(v)) {
    case "vim": return [vim()];
    case "emacs": return [emacs()];
    default: return [];
  }
}

/// Teach vim's command line to save. `:w` is the reflex; `:wq` is the same
/// reflex with a quit the pane has no notion of, so it saves too rather than
/// erroring at someone who has typed it ten thousand times. Vim is a
/// singleton, so this runs once per app, not per buffer; `api` is injectable
/// for the tests.
export function installVimEx(save, api = Vim) {
  api.defineEx("write", "w", () => save());
  api.defineEx("wq", "wq", () => save());
}
