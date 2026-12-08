// ⌘⇧P / F1 — the command palette. Every shortcut the app has, in one ⌘P-style
// list: type a few letters, ⏎ runs it. The chord sits at the right of each
// row, printed the way the cheat sheet prints it, so running a command by
// name is also how its key gets learned (ExposeHK, CHI 2013: hotkeys shown
// beside the command at the moment of use are the ones people adopt).
//
// The overlay follows quickopen.js's shape (same .modal-overlay class, so
// keys.js stands down while it's up; input + list; ↑↓ ⏎ ⎋). The pure half —
// merging the two key tables, ranking, the recent-first memory — is
// commands.js, and is unit-tested. This file is the DOM and the two dispatch
// paths:
//
//   global rows  keys.js's entries, run through keys.js's own runEntry — the
//                same call ⌘-chord dispatch makes, with the row's first e.key.
//                The guard was answered when the palette opened (the input
//                would otherwise read as "typing" and decline ⌘K), which is
//                why the list is collected before the input takes focus and a
//                declining row shows dimmed rather than vanishing.
//   editor rows  editorKeymap.js's CodeMirror commands, run against the live
//                view after the editor is brought forward and focused —
//                editing a hidden buffer would look like nothing happened.
//
// keys.js imports openCommandPalette for its ⌘⇧P row and this file imports
// KEYMAP back: a cycle, harmless because neither side touches the other's
// exports until a key is pressed.
import { div, el } from "./dom.js";
import { KEYMAP, runEntry, keysOf } from "./keys.js";
import { EDITOR_BINDINGS } from "./editorKeymap.js";
import { activeEditorView, focusEditor } from "./editor.js";
import { getUiState, saveUiState } from "./uistate.js";
import { collectCommands, filterCommands, recentFirst, pushRecent } from "./commands.js";

export const PLACEHOLDER = "Run a command…";
export const EMPTY_HINT = "Type to search · ⌘⇧/ shows every shortcut";

let overlay = null; // non-null exactly while the palette is up
let inputEl, listEl, emptyEl, hintEl;
let all = []; // every command, collected at open
let shown = []; // what the query left
let sel = 0;
let restoreFocus = null; // what had the keyboard before the palette took it

export function closeCommandPalette() {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  inputEl = listEl = emptyEl = hintEl = null;
  all = shown = [];
  restoreFocus = null;
}

const recent = () => getUiState().paletteRecent ?? [];

function row(c, i) {
  const r = div("cpal-row" + (i === sel ? " sel" : "") + (c.enabled ? "" : " off"));
  r.append(
    el("span", "cpal-section", c.section),
    el("span", "cpal-title", c.title),
    el("span", "cpal-keys", c.keys),
  );
  if (!c.enabled) r.title = "Not available from here";
  // mousedown, not click: the input's blur would otherwise close the palette
  // before the click landed.
  r.addEventListener("mousedown", (e) => {
    e.preventDefault();
    sel = i;
    choose();
  });
  return r;
}

function render() {
  listEl.replaceChildren(...shown.map(row));
  emptyEl.hidden = shown.length > 0;
  const q = inputEl.value.trim();
  hintEl.textContent = q ? "↩ run · ⎋ close" : EMPTY_HINT;
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  if (!shown.length) return;
  sel = (sel + delta + shown.length) % shown.length;
  render();
}

function refilter() {
  const q = inputEl.value;
  // The recent-first order only makes sense over the whole list: with a
  // query, the best match has to win, not the one you ran last week.
  shown = q.trim() ? filterCommands(all, q) : recentFirst(all, recent());
  sel = 0;
  render();
}

/// ⏎: run the selected row. A dimmed row stays put — its guard said no, and
/// the tooltip says why.
function choose() {
  const c = shown[sel];
  if (!c || !c.enabled) return;
  const prev = restoreFocus;
  saveUiState({ paletteRecent: pushRecent(recent(), c.id) });
  closeCommandPalette();
  if (c.kind === "editor") {
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
    focusEditor();
    c.run(activeEditorView());
    return;
  }
  // Give the keyboard back first: the command may care where the caret is
  // (a new panel beside the focused one, copy the selection).
  prev?.focus?.();
  runEntry(c, { key: c.key });
}

function onKey(e) {
  e.stopPropagation(); // the palette owns the keyboard while it is up
  const again = (e.key === "P" && e.metaKey) || e.key === "F1"; // its own chord toggles
  if (e.key === "Escape" || again) {
    e.preventDefault();
    closeCommandPalette();
  } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose();
  }
}

/// Open the palette (or re-focus it if it is already up).
export function openCommandPalette() {
  if (overlay) return inputEl.focus();
  // Collect before anything moves focus: the guards read the caret.
  restoreFocus = document.activeElement;
  all = collectCommands({
    globalSections: KEYMAP,
    keysFor: keysOf, // the config file's rebinds
    editorBindings: EDITOR_BINDINGS,
    editorFocused: !!activeEditorView(),
  });

  overlay = div("modal-overlay qopen-overlay");
  const panel = div("qopen cpal");
  inputEl = el("input", "qopen-input");
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = PLACEHOLDER;
  listEl = div("qopen-list cpal-list");
  emptyEl = div("qopen-empty", "no matching command");
  const foot = div("cmdp-foot");
  hintEl = el("span", "cmdp-hint");
  foot.appendChild(hintEl);
  panel.append(inputEl, listEl, emptyEl, foot);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", refilter);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeCommandPalette();
  });

  document.body.appendChild(overlay);
  refilter();
  inputEl.focus();
}
