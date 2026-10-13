// The editor's contextual hint line (#editor-tips) — the DOM half of
// hints.js. Watches what the buffer is doing through one CodeMirror
// extension, builds the context hints.js's predicates read, and paints the
// one hint they pick as a single dismissable line under the editor header.
//
// It is a sibling of lsp.js's install bar (#editor-hint), styled by the same
// rules, and deliberately never up at the same time: lsp.js owns its bar and
// replaces / hides it on every open, so sharing the element would mean the
// install hint wiping ours (or ours wiping a paste-able install command).
// Two bars would be a notification centre, so hints.js stays silent while
// the install bar shows, and a MutationObserver puts ours away if the install
// bar appears underneath it (its probe is async and lands after an open).
//
// Lifecycle of a line: shown (counted, persisted), then hidden twelve seconds
// after the next keystroke — long enough to read, gone before it nags — or
// dismissed for good with ×. Announced through the same status live-region
// pattern the editor's saved / editing readout uses, so a screen reader hears
// it once and it never steals focus.
//
// Cost: the predicates are trivial; the one thing that scans the buffer (the
// occurrence count behind the multi-select hint) runs debounced, only for a
// single-word selection, and not on a buffer past MAX_SCAN_CHARS.
import { EditorView, keymap, Prec } from "../vendor/codemirror/codemirror.js";
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting, onSettingsChange } from "./settings.js";
import { asStatus } from "./a11y.js";
import { EDITOR_BINDINGS } from "./editorKeymap.js";
import {
  nextHint, hintStore, occurrencesOf, selectionShape, vimDetector,
} from "./hints.js";
import { edEl } from "./editorDom.js";

const HIDE_AFTER_KEY_MS = 12_000;
const EVAL_DEBOUNCE_MS = 300;
// After an open, let lsp.js's async probe land before we speak, so the
// first-open line doesn't flash and vanish under the install bar.
const OPEN_SETTLE_MS = 800;
const MAX_SCAN_CHARS = 2_000_000;

const store = hintStore({ getUiState, saveUiState });
const usedChords = new Set(); // sheet glyphs of the table chords pressed this session
const vim = vimDetector();
let filesOpened = 0; // visible opens this session; 1 is the first
let firstEditAt = 0;
let currentExt = "";

let barEl = null;
let textEl = null;
let showing = null; // the hint on screen, or null
let hideTimer = null;
let evalTimer = null;

const editorVisible = () => document.body.dataset.editor === "on";
const lspHintShowing = () => !(edEl("editor-hint")?.hidden ?? true);
const onVim = () => getSetting("editorKeymap") === "vim";

/// The current editor group's tips bar (editorDom.js) — every panel showing
/// files has one — built on its first use.
function bar() {
  const el = edEl("editor-tips");
  if (!el) return null;
  if (el === barEl) return barEl;
  barEl = el;
  textEl = el.querySelector(".hint-text");
  if (textEl) return barEl;
  textEl = document.createElement("span");
  textEl.className = "hint-text";
  // Changes on its own, with nothing else on screen reporting it.
  asStatus(textEl);
  const close = document.createElement("button");
  close.className = "pane-btn hint-close";
  close.textContent = "✕";
  close.title = "Don't show this again";
  close.setAttribute("aria-label", "Dismiss this hint for good");
  close.addEventListener("click", () => {
    if (showing) store.dismissed(showing.id);
    hide();
  });
  barEl.append(textEl, close);
  const lsp = edEl("editor-hint");
  if (lsp && typeof MutationObserver !== "undefined") {
    new MutationObserver(() => { if (!lsp.hidden) hide(); })
      .observe(lsp, { attributes: true, attributeFilter: ["hidden"] });
  }
  return barEl;
}

function hide() {
  clearTimeout(hideTimer);
  hideTimer = null;
  showing = null;
  if (barEl) barEl.hidden = true;
}

function show(hint) {
  const el = bar();
  if (!el) return;
  textEl.textContent = hint.text;
  el.hidden = false;
  showing = hint;
  store.shown(hint.id, Date.now());
}

/// A keystroke while a hint is up starts its clock. Only the first one: the
/// twelve seconds run from when the user went back to work, not from the
/// last key they pressed.
function noteKeystroke() {
  if (!showing || hideTimer) return;
  hideTimer = setTimeout(hide, HIDE_AFTER_KEY_MS);
}

/// The facts hints.js reads, from the app as it is right now. `over` is the
/// caller's momentary knowledge (an open, a selection's shape).
function context(over) {
  return {
    enabled: getSetting("editorHints") !== false,
    justOpened: false,
    filesOpened,
    lspHintShowing: lspHintShowing(),
    ext: currentExt,
    selection: null,
    occurrences: 0,
    terminalOpen: document.body.dataset.terminal === "on",
    vimSignals: vim.count(),
    keymap: getSetting("editorKeymap") ?? "default",
    editingMs: firstEditAt ? Date.now() - firstEditAt : 0,
    usedChords,
    ...over,
  };
}

function consider(over) {
  if (showing || !editorVisible()) return;
  const hint = nextHint(context(over), store.seen(), Date.now());
  if (hint) show(hint);
}

/// The debounced look at the buffer: the selection's shape (and, for a lone
/// word, how often it occurs), then whatever else the session has built up.
function evaluate(view) {
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc;
  let selection = null;
  let occurrences = 0;
  if (from !== to && to - from < 200) {
    // Shape from the selected span plus its line boundaries — no need to
    // stringify the whole buffer for that.
    const text = doc.sliceString(from, to);
    const endLine = doc.lineAt(to);
    selection = {
      ...selectionShape(text, 0, text.length),
      // Over the slice alone every selection reads as whole lines; the line
      // boundaries are the buffer's (⌘L ends at the next line's start).
      wholeLines: from === doc.lineAt(from).from && (to === endLine.to || to === endLine.from),
    };
    if (selection.word && doc.length <= MAX_SCAN_CHARS) {
      occurrences = occurrencesOf(doc.toString(), selection.word);
    }
  }
  consider({ selection, occurrences });
}

function scheduleEvaluate(view) {
  clearTimeout(evalTimer);
  evalTimer = setTimeout(() => evaluate(view), EVAL_DEBOUNCE_MS);
}

/// Called by editor.js when a file's buffer goes into the view. Counts only
/// opens the user can see: the launch restore loads the remembered file into
/// a pane that may be hidden, and a hint nobody saw would still be counted.
export function noteFileOpen(path) {
  currentExt = String(path ?? "").slice(String(path ?? "").lastIndexOf(".") + 1).toLowerCase();
  hide(); // whatever was said about the last buffer is stale
  if (!editorVisible()) return;
  const n = ++filesOpened;
  setTimeout(() => consider({ justOpened: true, filesOpened: n }), OPEN_SETTLE_MS);
}

/// The one extension editor.js adds. Three listeners:
///   * a keymap at the highest precedence that records which table chords
///     get used (returning false so the real binding still runs);
///   * keydown, for the vim reflex detector and the auto-hide clock;
///   * the update listener, for edits (the idle clock, `:w` on a line) and
///     selection changes.
export function hintsExtension() {
  return [
    Prec.highest(keymap.of(EDITOR_BINDINGS.map((b) => ({
      key: b.key,
      run: () => { usedChords.add(b.keys); return false; },
    })))),
    EditorView.domEventHandlers({
      keydown(e) {
        noteKeystroke();
        // A chord isn't a vim key; a plain key might be. Under the vim
        // preset there is nothing to detect — they already have it.
        if (!onVim()) vim.key(e.metaKey || e.ctrlKey || e.altKey ? "Mod" : e.key);
        return false;
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        firstEditAt ||= Date.now();
        noteKeystroke();
        if (!onVim()) vim.line(u.state.doc.lineAt(u.state.selection.main.head).text);
      }
      if (u.docChanged || u.selectionSet) scheduleEvaluate(u.view);
    }),
  ];
}

// Switching hints off puts away whatever is up; nothing new appears while
// the setting is off (hints.js returns null).
onSettingsChange((patch) => {
  if (patch.editorHints === false) hide();
});
