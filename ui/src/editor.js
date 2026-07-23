// CodeMirror 6 editor pane (the "Editor" view). Reads/writes files through the
// Rust fs_read_text / fs_write_text commands. One file open at a time; edits
// autosave to disk on an ~800ms idle debounce.
//
// CodeMirror is a single vendored bundle (ui/vendor/codemirror/codemirror.js)
// so the whole graph shares one @codemirror/state instance — see that file's
// README for how it's built.
import { invoke } from "./tauri.js";
import { saveUiState, getUiState } from "./uistate.js";
import { activePath, onAnchorChange } from "./anchors.js";
import { showMenu } from "./menu.js";
import { tildify, mentionInComposer } from "./dom.js";
import { renderUnifiedDiff } from "./diff.js";
import { updateLspHint, hideLspHint, lspDefinition } from "./lsp.js";
import {
  EditorState, EditorView, Compartment,
  keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars,
  defaultKeymap, history, historyKeymap, indentWithTab,
  syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching,
  foldGutter, foldKeymap, indentUnit,
  searchKeymap, highlightSelectionMatches,
  autocompletion, closeBrackets, completionKeymap, closeBracketsKeymap,
  tags as t, languageForFilename,
} from "../vendor/codemirror/codemirror.js";

const AUTOSAVE_MS = 800;

// Catppuccin Mocha, via the --ctp-* custom properties authored in
// index.html's :root. CodeMirror themes are CSS-in-JS, so var() references
// resolve like any other stylesheet.
const C = {
  bg: "var(--ctp-base)", surface: "var(--ctp-surface0)", border: "var(--ctp-surface1)",
  text: "var(--ctp-text)", subtext: "var(--ctp-subtext0)", gutter: "var(--ctp-surface2)",
  accent: "var(--ctp-mauve)", cursor: "var(--ctp-rosewater)", sel: "var(--accent-sel)",
};

const theme = EditorView.theme({
  "&": { color: C.text, backgroundColor: "transparent", height: "100%" },
  ".cm-content": { caretColor: C.cursor, padding: "8px 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: C.cursor },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: C.sel },
  ".cm-activeLine": { backgroundColor: "hsla(240, 21%, 50%, 0.08)" },
  // Opaque, matching the pane: with wrap off, code scrolls horizontally
  // beneath the gutter and must not show through the line numbers.
  ".cm-gutters": { backgroundColor: "var(--bg-alt)", color: C.gutter, border: "none" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: C.subtext },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px" },
  ".cm-foldPlaceholder": { backgroundColor: C.surface, border: "none", color: C.subtext },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket":
    { backgroundColor: "hsla(267, 84%, 81%, 0.2)", outline: `1px solid ${C.border}` },
  ".cm-selectionMatch": { backgroundColor: "hsla(115, 54%, 76%, 0.15)" },
  ".cm-tooltip": { backgroundColor: C.surface, border: `1px solid ${C.border}`, color: C.text },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: C.accent, color: C.bg },
  ".cm-panels": { backgroundColor: C.surface, color: C.text },
  ".cm-searchMatch": { backgroundColor: "hsla(41, 86%, 83%, 0.3)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "hsla(41, 86%, 83%, 0.5)" },
}, { dark: true });

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.moduleKeyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: "var(--ctp-mauve)" },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: "var(--ctp-text)" },
  { tag: [t.propertyName], color: "var(--ctp-blue)" },
  { tag: [t.variableName], color: "var(--ctp-text)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: "var(--ctp-blue)" },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: "var(--ctp-text)" },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: "var(--ctp-peach)" },
  { tag: [t.typeName, t.namespace, t.className, t.definition(t.typeName)], color: "var(--ctp-yellow)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.atom], color: "var(--ctp-peach)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--ctp-green)" },
  { tag: [t.escape], color: "var(--ctp-pink)" },
  { tag: [t.comment, t.blockComment, t.lineComment, t.docComment], color: "var(--ctp-overlay0)", fontStyle: "italic" },
  { tag: [t.meta, t.documentMeta], color: "var(--ctp-overlay2)" },
  { tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator], color: "var(--ctp-sky)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "var(--ctp-overlay2)" },
  { tag: [t.tagName], color: "var(--ctp-red)" },
  { tag: [t.attributeName], color: "var(--ctp-yellow)" },
  { tag: [t.attributeValue], color: "var(--ctp-green)" },
  { tag: [t.heading], color: "var(--ctp-red)", fontWeight: "bold" },
  { tag: [t.strong], fontWeight: "bold" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.strikethrough], textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--ctp-blue)", textDecoration: "underline" },
  { tag: [t.invalid], color: "var(--ctp-red)" },
]);

// Per-file reconfigurable extensions.
const langCompartment = new Compartment();
const wrapCompartment = new Compartment();

function wrapEnabled() {
  return getUiState().editorWrap !== false; // on by default
}

let view = null;          // the EditorView, created lazily on first open
let currentPath = null;   // path of the file currently in the buffer
let bufferRoot = "";      // workspace key the buffer was opened under (anchor path, "" = none)
let saveTimer = null;
let cursorTimer = null;   // debounce for persisting the cursor offset
let lastSavedDoc = "";     // doc text as last persisted (to skip no-op writes)

let pathEl, langEl, statusEl;
let hostEl, diffEl; // #editor-host (CodeMirror) vs #diff-host (git diffs)

function setStatus(text, cls) {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.className = cls || "";
}

async function save() {
  if (!view || !currentPath) return;
  const contents = view.state.doc.toString();
  if (contents === lastSavedDoc) return;
  setStatus("saving…", "saving");
  try {
    await invoke("fs_write_text", { path: currentPath, contents });
    lastSavedDoc = contents;
    setStatus("saved", "saved");
  } catch (e) {
    setStatus(`save failed: ${e}`, "err");
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  setStatus("editing…", "");
  saveTimer = setTimeout(() => { saveTimer = null; save(); }, AUTOSAVE_MS);
}

// --- Per-workspace open-file memory ---
// Each anchor (workspace) remembers its own open file + caret, under
// editorFiles: { [anchorPath]: { file, cursor } } ("" = no anchor active).
// Switching anchors swaps the buffer to that workspace's file.

function rememberedFor(key) {
  const map = getUiState().editorFiles;
  if (map) return map[key] ?? null;
  // Pre-workspace state persisted one global file — adopt it into this
  // workspace once; writing the map here consumes the legacy entry.
  const { editorFile, editorCursor } = getUiState();
  if (!editorFile) return null;
  const entry = { file: editorFile, cursor: editorCursor | 0 };
  saveUiState({ editorFiles: { [key]: entry } });
  return entry;
}

function remember(cursor) {
  if (!currentPath) return;
  const map = { ...(getUiState().editorFiles || {}) };
  map[bufferRoot] = { file: currentPath, cursor };
  saveUiState({ editorFiles: map });
}

// Persist the caret offset (debounced) so the file reopens where it was left.
function scheduleCursorPersist() {
  if (cursorTimer) clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => {
    cursorTimer = null;
    if (view && currentPath) remember(view.state.selection.main.head);
  }, 400);
}

function baseExtensions() {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentUnit.of("  "),
    syntaxHighlighting(highlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    langCompartment.of([]),
    wrapCompartment.of(wrapEnabled() ? EditorView.lineWrapping : []),
    keymap.of([
      { key: "Mod-s", run: () => { save(); return true; } },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    theme,
    // Cmd+click a symbol → jump to its definition (text-search based; see
    // find_definition in nav.rs). Returning true stops CodeMirror's own
    // mousedown handling so the click doesn't also move the selection.
    EditorView.domEventHandlers({
      mousedown(ev, v) {
        if (!ev.metaKey || ev.button !== 0) return false;
        const pos = v.posAtCoords({ x: ev.clientX, y: ev.clientY });
        if (pos == null) return false;
        ev.preventDefault();
        // The click that follows this mousedown would hit menu.js's
        // window-level closeMenu and instantly dismiss the hit picker if the
        // search returns fast — swallow that one click.
        window.addEventListener("click", (e) => e.stopImmediatePropagation(),
          { capture: true, once: true });
        jumpToDefinition(v, pos, ev);
        return true;
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) scheduleSave();
      if (u.docChanged || u.selectionSet) scheduleCursorPersist();
    }),
  ];
}

function ensureView() {
  if (view) return view;
  view = new EditorView({
    parent: document.getElementById("editor-host"),
    state: EditorState.create({ doc: "", extensions: baseExtensions() }),
  });
  return view;
}

// Path relative to the active anchor, or null when the file lives outside it.
function relPath(p) {
  const root = activePath();
  return root && p.startsWith(root + "/") ? p.slice(root.length + 1) : null;
}

// Caret offset for freshly loaded text: the first occurrence of `locate` when
// given (and found), otherwise `at` clamped to the text.
function resolveCaret(text, at, locate) {
  if (locate) {
    const i = text.indexOf(locate);
    if (i >= 0) return i;
  }
  return Math.min(Math.max(0, at), text.length);
}

// --- Go to definition (cmd+click) ---
// Two tiers. Semantic first: lspDefinition() runs the user's language server
// (lsp.js resolves how to launch it) and returns real cross-file locations.
// When no server can run — or it finds nothing — the Rust find_definition
// command text-searches the anchor (or the file's directory when the file
// lives outside it) for definition-shaped lines. One hit jumps straight
// there; several open a picker menu at the click point.

async function jumpToDefinition(v, pos, ev) {
  if (!currentPath) return;
  const word = v.state.wordAt(pos);
  if (!word) return;
  const symbol = v.state.sliceDoc(word.from, word.to);
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol)) return;

  const anchor = activePath();
  const root = anchor && currentPath.startsWith(anchor + "/")
    ? anchor
    : currentPath.slice(0, currentPath.lastIndexOf("/"));
  const dot = currentPath.lastIndexOf(".");
  const ext = dot >= 0 ? currentPath.slice(dot + 1).toLowerCase() : "";

  setStatus(`finding ${symbol}…`, "");

  const lineObj = v.state.doc.lineAt(pos);
  const lspHits = await lspDefinition({
    root, path: currentPath, ext,
    line: lineObj.number - 1, character: pos - lineObj.from,
    text: v.state.doc.toString(),
  });
  if (lspHits) {
    if (lspHits.length === 1) return openAt(lspHits[0]);
    showMenu(ev.clientX, ev.clientY, lspHits.map((h) => ({
      label: `${relPath(h.path) ?? tildify(h.path)}:${h.line + 1}`,
      run: () => openAt(h),
    })));
    setStatus("saved", "saved");
    return;
  }

  let hits;
  try {
    hits = await invoke("find_definition", { root, symbol, ext });
  } catch (e) {
    setStatus(String(e), "err");
    return;
  }
  // Drop the line that was clicked — jumping to yourself isn't a definition.
  const hereLine = v.state.doc.lineAt(pos).number;
  hits = hits.filter((h) => !(h.path === currentPath && h.line === hereLine));
  if (!hits.length) {
    setStatus(`no definition found for “${symbol}”`, "err");
    return;
  }
  if (hits.length === 1) return openHit(hits[0]);
  showMenu(ev.clientX, ev.clientY, hits.map((h) => ({
    label: `${relPath(h.path) ?? tildify(h.path)}:${h.line} — ${h.preview}`,
    run: () => openHit(h),
  })));
  setStatus("saved", "saved");
}

// Open an LSP hit: { path, line, character }, 0-based UTF-16 — CodeMirror
// document positions are UTF-16 code units too, so `line.from + character`
// lands exactly.
async function openAt(h) {
  if (h.path !== currentPath) {
    await openInEditor(h.path, 0);
    if (h.path !== currentPath) return; // open failed (deleted, binary, …)
  }
  const doc = view.state.doc;
  const l = doc.line(Math.min(h.line + 1, doc.lines));
  view.dispatch({
    selection: { anchor: Math.min(l.from + h.character, l.to) },
    scrollIntoView: true,
  });
  view.focus();
  setStatus("saved", "saved");
}

function openHit(h) {
  if (h.path === currentPath) {
    view.dispatch({
      selection: { anchor: Math.min(h.offset, view.state.doc.length) },
      scrollIntoView: true,
    });
    view.focus();
    setStatus("saved", "saved");
  } else {
    openInEditor(h.path, h.offset);
  }
}

// Open `path` in the editor pane, replacing whatever was open. Flushes a
// pending autosave of the previous file first so no edits are lost on switch.
// `cursor` (optional) restores a caret offset — used when reopening on launch.
// `locate` (optional) places the caret at the first occurrence of that text
// instead — used by follow-mode to land on the region Claude just changed.
export async function openInEditor(path, cursor, locate) {
  if (!path) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; await save(); }

  ensureView();
  showDiffMode(false);
  pathEl.textContent = path.slice(path.lastIndexOf("/") + 1);
  pathEl.title = relPath(path) ?? tildify(path);
  setStatus("opening…", "");

  let text;
  try {
    text = await invoke("fs_read_text", { path });
  } catch (e) {
    currentPath = null;
    langEl.textContent = "";
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
    setStatus(String(e), "err");
    return;
  }

  currentPath = path;
  bufferRoot = activePath() ?? "";
  lastSavedDoc = text;
  remember(cursor | 0);
  updateLspHint(path); // fire-and-forget; probes are cached
  const lang = languageForFilename(path);
  langEl.textContent = lang ? "" : "text";

  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    effects: langCompartment.reconfigure(lang ? [lang] : []),
    selection: { anchor: resolveCaret(text, cursor | 0, locate) },
    scrollIntoView: true,
  });
  // Label the language from the resolved extension name when highlighted.
  if (lang) {
    const dot = path.lastIndexOf(".");
    langEl.textContent = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
  }
  setStatus("saved", "saved");
}

// --- Git diff mode ---
// The pane doubles as a read-only diff viewer for the sidebar's git view:
// #diff-host swaps in for the CodeMirror host, and the next openInEditor
// swaps back. currentPath goes null so autosave/reload logic stays inert.

function showDiffMode(on) {
  if (hostEl) hostEl.style.display = on ? "none" : "";
  if (diffEl) diffEl.hidden = !on;
}

/// Show a rendered `git diff` in the editor pane. Flushes any pending
/// autosave of the open file first so switching away loses nothing.
export async function openDiffInEditor(title, text) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; await save(); }
  currentPath = null;
  pathEl.textContent = title;
  pathEl.title = title;
  langEl.textContent = "diff";
  setStatus(text.trim() ? "read-only" : "no changes", "");
  hideLspHint();
  showDiffMode(true);
  renderUnifiedDiff(diffEl, text);
}

// --- Claude edit tracking ---
// claude.js calls claudeEdited() when an Edit/Write tool result lands on disk.
// The open buffer always refreshes (it would otherwise be stale, and the next
// autosave would silently overwrite Claude's change); with follow-mode on and
// the edit coming from the conversation the user is watching, the editor also
// jumps to the edited file, caret on the changed region.

export function followEnabled() {
  return getUiState().editorFollow !== false; // on by default
}

// Reload the current buffer from disk, keeping the caret near where it was
// (or on `locate` when given). Refuses to clobber unsaved local edits.
async function reloadFromDisk(locate) {
  if (!view || !currentPath) return;
  if (view.state.doc.toString() !== lastSavedDoc) {
    // Rare (autosave is 800ms) but real: the user typed since the last save
    // and Claude changed the same file. Keep the user's buffer, but flag it —
    // their next autosave will overwrite Claude's version of the file.
    setStatus("changed on disk — your unsaved edits will win", "err");
    return;
  }
  let text;
  try {
    text = await invoke("fs_read_text", { path: currentPath });
  } catch {
    return; // file gone/unreadable; keep the buffer as-is
  }
  if (text === lastSavedDoc) return; // nothing actually changed
  lastSavedDoc = text;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: resolveCaret(text, view.state.selection.main.head, locate) },
    scrollIntoView: true,
  });
  setStatus("reloaded — changed on disk", "saved");
}

// `follow` is whether this edit came from the conversation the user is
// watching; background agents refresh the buffer but never steal the pane.
export async function claudeEdited(path, locate, follow) {
  if (path === currentPath) {
    await reloadFromDisk(follow ? locate : null);
  } else if (follow && followEnabled()) {
    await openInEditor(path, 0, locate);
  }
}

// Focus the editor (called by the view toggle when Editor becomes active).
export function focusEditor() {
  if (view) view.focus();
}

// Empty the pane: no file belongs to the current workspace. Buffer, header,
// and status all reset so nothing from the previous workspace lingers.
function clearEditor() {
  currentPath = null;
  lastSavedDoc = "";
  hideLspHint();
  if (!view) return; // nothing was ever opened
  showDiffMode(false);
  pathEl.textContent = "";
  pathEl.title = "";
  langEl.textContent = "";
  setStatus("", "");
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
}

// Follow the active workspace: each anchor remembers its own open file, so a
// switch flushes any pending save, then swaps in that workspace's file (or an
// empty pane). The initial emit from initAnchors doubles as launch restore —
// the pane may be hidden; the buffer loads regardless so it's ready when shown.
let activeRoot; // undefined until the first emit, so launch always restores

async function followWorkspace(anchor) {
  const key = anchor?.path ?? "";
  if (key === activeRoot) return; // re-render (add/remove), not a switch
  activeRoot = key;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; await save(); }
  if (key !== activeRoot) return; // switched again while the save flushed
  const remembered = rememberedFor(key);
  if (remembered?.file) await openInEditor(remembered.file, remembered.cursor);
  else clearEditor();
}

export function initEditor() {
  pathEl = document.getElementById("editor-path");
  langEl = document.getElementById("editor-lang");
  statusEl = document.getElementById("editor-status");
  hostEl = document.getElementById("editor-host");
  diffEl = document.getElementById("diff-host");
  // Swap buffers with the active workspace; the first emit restores on launch.
  onAnchorChange(followWorkspace);
  // Flush a pending save if the window is closing.
  window.addEventListener("beforeunload", () => { if (saveTimer) save(); });

  // Right-clicking the file name copies its path.
  pathEl.addEventListener("contextmenu", (ev) => {
    if (!currentPath) return;
    ev.preventDefault();
    ev.stopPropagation();
    showMenu(ev.clientX, ev.clientY, [
      { label: "Copy relative path", run: () => copyText(relPath(currentPath) ?? currentPath) },
      { label: "Copy full path", run: () => copyText(currentPath) },
    ]);
  });

  // Word wrap toggle — persisted, on by default.
  const wrapBtn = document.getElementById("editor-wrap");
  wrapBtn.classList.toggle("on", wrapEnabled());
  wrapBtn.addEventListener("click", () => {
    const on = !wrapEnabled();
    saveUiState({ editorWrap: on });
    wrapBtn.classList.toggle("on", on);
    if (view) view.dispatch({ effects: wrapCompartment.reconfigure(on ? EditorView.lineWrapping : []) });
  });

  // Follow-mode toggle — persisted, on by default. When on, the editor opens
  // whatever file Claude just edited in the active conversation.
  const followBtn = document.getElementById("editor-follow");
  followBtn.classList.toggle("on", followEnabled());
  followBtn.addEventListener("click", () => {
    const on = !followEnabled();
    saveUiState({ editorFollow: on });
    followBtn.classList.toggle("on", on);
  });

  // Mention the open file in the chat composer (same @-mention the tree inserts).
  document.getElementById("editor-chat").addEventListener("click", () => {
    if (!currentPath) return;
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
    mentionInComposer(relPath(currentPath) ?? currentPath);
  });
}

function copyText(text) {
  navigator.clipboard?.writeText(text).catch(() => {});
}
