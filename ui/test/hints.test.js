// The editor's contextual hints (ui/src/hints.js): one line, shown where and
// when it is useful, never a tour.
//
// What is pinned here is the policy, not the wording: each trigger is a pure
// predicate over a context object the DOM layer builds; nextHint picks one
// hint (or none) and honours the caps — at most one hint per five minutes,
// each shown at most twice, a dismissed one never again, and nothing while
// lsp.js's install bar already has the pane's attention. The persisted shape
// (`hints: { [id]: { shown, dismissed, at } }`) round-trips through uistate.
import { test, expect } from "bun:test";
import {
  HINTS, nextHint, hintById, MAX_SHOWN, MIN_GAP_MS, IDLE_MS, RUN_SELECTION_CHORD,
  RUNNABLE_EXTS, occurrencesOf, selectionShape, vimDetector, hintStore,
} from "../src/hints.js";

// A context in which nothing fires: a plain caret in a text file, hints on.
const quiet = (over = {}) => ({
  enabled: true,
  justOpened: false,
  filesOpened: 3,
  lspHintShowing: false,
  ext: "txt",
  selection: null,
  occurrences: 0,
  terminalOpen: false,
  vimSignals: 0,
  keymap: "default",
  editingMs: 0,
  usedChords: new Set(),
  ...over,
});

const NOW = 1_700_000_000_000;

// ---- The registry -------------------------------------------------------

test("every hint carries an id, text, and a predicate; ids are unique", () => {
  expect(HINTS.length).toBeGreaterThanOrEqual(5);
  const ids = HINTS.map((h) => h.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const h of HINTS) {
    expect(typeof h.id).toBe("string");
    expect(typeof h.text).toBe("string");
    expect(h.text.trim().length).toBeGreaterThan(0);
    expect(typeof h.when).toBe("function");
    if (h.keys) expect(Array.isArray(h.keys)).toBe(true);
  }
  for (const id of ["first-editor-open", "multi-select", "run-in-terminal", "vim-user", "keymap-idle"]) {
    expect(hintById(id), id).toBeDefined();
  }
});

test("the caps are what the product promised", () => {
  expect(MAX_SHOWN).toBe(2);
  expect(MIN_GAP_MS).toBe(5 * 60 * 1000);
  expect(IDLE_MS).toBe(10 * 60 * 1000);
});

// ---- Each predicate -----------------------------------------------------

test("first-editor-open: the first file of the session, and only that one", () => {
  const h = hintById("first-editor-open");
  expect(h.when(quiet({ justOpened: true, filesOpened: 1 }))).toBe(true);
  expect(h.when(quiet({ justOpened: true, filesOpened: 2 }))).toBe(false);
  expect(h.when(quiet({ justOpened: false, filesOpened: 1 }))).toBe(false);
  expect(h.text).toContain("⌘⇧P");
  expect(h.text).toContain("⌘⇧/");
});

test("multi-select: a selected word with three or more other occurrences", () => {
  const h = hintById("multi-select");
  const sel = { word: "foo", wholeLines: false, lines: 1, blank: false };
  // occurrences counts the selection itself: 4 in the doc = 3 others.
  expect(h.when(quiet({ selection: sel, occurrences: 4 }))).toBe(true);
  expect(h.when(quiet({ selection: sel, occurrences: 3 }))).toBe(false);
  // Not a word (a phrase, a line) — ⌘D would still work, but the teaching
  // moment is "I selected a name and want the others".
  expect(h.when(quiet({ selection: { ...sel, word: null }, occurrences: 9 }))).toBe(false);
  expect(h.when(quiet({ selection: null, occurrences: 9 }))).toBe(false);
  expect(h.text).toContain("⌘D");
  expect(h.text).toContain("⌘⇧L");
  expect(h.keys).toEqual(["⌘D", "⌘⇧L"]);
});

test("run-in-terminal: whole lines, a runnable file type, a terminal to run them in", () => {
  const h = hintById("run-in-terminal");
  const lines = { word: null, wholeLines: true, lines: 2, blank: false };
  expect(h.when(quiet({ selection: lines, ext: "sh", terminalOpen: true }))).toBe(true);
  expect(h.when(quiet({ selection: lines, ext: "py", terminalOpen: true }))).toBe(true);
  expect(h.when(quiet({ selection: lines, ext: "js", terminalOpen: true }))).toBe(true);
  // A single full line counts.
  expect(h.when(quiet({ selection: { ...lines, lines: 1 }, ext: "zsh", terminalOpen: true }))).toBe(true);
  // No terminal on screen: nowhere to run it.
  expect(h.when(quiet({ selection: lines, ext: "sh", terminalOpen: false }))).toBe(false);
  // Markdown isn't runnable.
  expect(h.when(quiet({ selection: lines, ext: "md", terminalOpen: true }))).toBe(false);
  // A partial line or a blank selection isn't a command.
  expect(h.when(quiet({ selection: { ...lines, wholeLines: false }, ext: "sh", terminalOpen: true }))).toBe(false);
  expect(h.when(quiet({ selection: { ...lines, blank: true }, ext: "sh", terminalOpen: true }))).toBe(false);
  // The chord is a constant — the binding lands in another change, and the
  // text must follow it from one place.
  expect(h.text).toContain(RUN_SELECTION_CHORD);
  expect(h.keys).toEqual([RUN_SELECTION_CHORD]);
  for (const ext of ["sh", "bash", "zsh", "py", "js", "mjs"]) expect(RUNNABLE_EXTS.has(ext), ext).toBe(true);
});

test("vim-user: two vim reflexes in a session, unless vim is already on", () => {
  const h = hintById("vim-user");
  expect(h.when(quiet({ vimSignals: 2 }))).toBe(true);
  expect(h.when(quiet({ vimSignals: 5 }))).toBe(true);
  expect(h.when(quiet({ vimSignals: 1 }))).toBe(false);
  expect(h.when(quiet({ vimSignals: 2, keymap: "vim" }))).toBe(false);
  expect(h.text).toMatch(/vim/i);
  expect(h.text).toMatch(/Settings/);
});

test("keymap-idle: ten minutes of editing on the default keys without touching a chord", () => {
  const h = hintById("keymap-idle");
  expect(h.when(quiet({ editingMs: IDLE_MS }))).toBe(true);
  expect(h.when(quiet({ editingMs: IDLE_MS - 1 }))).toBe(false);
  // Someone who has used the table doesn't need to be told it exists.
  expect(h.when(quiet({ editingMs: IDLE_MS * 2, usedChords: new Set(["⌘/"]) }))).toBe(false);
  // vim / emacs users chose their keys; the VS Code set isn't news to them.
  expect(h.when(quiet({ editingMs: IDLE_MS * 2, keymap: "vim" }))).toBe(false);
  expect(h.when(quiet({ editingMs: IDLE_MS * 2, keymap: "emacs" }))).toBe(false);
  expect(h.text).toContain("⌘/");
  expect(h.text).toContain("⌥↑");
  expect(h.text).toContain("⌘⇧K");
});

// ---- nextHint: picking one ----------------------------------------------

test("nothing matches → null; one matches → that one", () => {
  expect(nextHint(quiet(), {}, NOW)).toBeNull();
  const got = nextHint(quiet({ justOpened: true, filesOpened: 1 }), {}, NOW);
  expect(got?.id).toBe("first-editor-open");
});

test("priority: the hint about what the hand is doing beats the general one", () => {
  const lines = { word: "echo", wholeLines: true, lines: 1, blank: false };
  // A repeated full line in a shell script with a terminal open matches both
  // run-in-terminal and multi-select; running it is the more immediate teach.
  const both = quiet({ selection: lines, occurrences: 5, ext: "sh", terminalOpen: true });
  expect(nextHint(both, {}, NOW).id).toBe("run-in-terminal");
  // A vim reflex is the strongest signal of all — the person is fighting the
  // editor right now.
  expect(nextHint({ ...both, vimSignals: 2 }, {}, NOW).id).toBe("vim-user");
  // The first-open line beats the idle one when both happen to line up.
  const open = quiet({ justOpened: true, filesOpened: 1, editingMs: IDLE_MS });
  expect(nextHint(open, {}, NOW).id).toBe("first-editor-open");
  // Ordering in the registry is the priority — pin it so a reorder is a decision.
  expect(HINTS.map((h) => h.id).slice(0, 5)).toEqual([
    "vim-user", "run-in-terminal", "multi-select", "first-editor-open", "keymap-idle",
  ]);
});

test("setting off → null, whatever matches", () => {
  const ctx = quiet({ enabled: false, justOpened: true, filesOpened: 1, vimSignals: 3 });
  expect(nextHint(ctx, {}, NOW)).toBeNull();
});

test("no-language-server: lsp.js's install bar is up → null, never a second bar", () => {
  const ctx = quiet({ lspHintShowing: true, justOpened: true, filesOpened: 1 });
  expect(nextHint(ctx, {}, NOW)).toBeNull();
  const sel = { word: "foo", wholeLines: false, lines: 1, blank: false };
  expect(nextHint(quiet({ lspHintShowing: true, selection: sel, occurrences: 8 }), {}, NOW)).toBeNull();
});

test("rate limit: at most one hint per five minutes, measured from the last one shown", () => {
  const sel = { word: "foo", wholeLines: false, lines: 1, blank: false };
  const ctx = quiet({ selection: sel, occurrences: 8 });
  const recent = { "first-editor-open": { shown: 1, dismissed: false, at: NOW - 60_000 } };
  expect(nextHint(ctx, recent, NOW)).toBeNull();
  expect(nextHint(ctx, recent, NOW + MIN_GAP_MS - 60_000 - 1)).toBeNull();
  expect(nextHint(ctx, recent, NOW + MIN_GAP_MS - 60_000)?.id).toBe("multi-select");
  // The gap is measured from the newest `at` across every entry.
  const mixed = {
    "first-editor-open": { shown: 1, at: NOW - 3 * MIN_GAP_MS },
    "keymap-idle": { shown: 1, at: NOW - 1000 },
  };
  expect(nextHint(ctx, mixed, NOW)).toBeNull();
  // An entry without a timestamp (dismissed before ever shown, or an older
  // blob) doesn't block.
  expect(nextHint(ctx, { "vim-user": { dismissed: true } }, NOW)?.id).toBe("multi-select");
});

test("shown-count cap: a hint shown twice is retired, and the next one steps up", () => {
  const sel = { word: "foo", wholeLines: false, lines: 1, blank: false };
  const ctx = quiet({ selection: sel, occurrences: 8, editingMs: IDLE_MS });
  const long = NOW - 2 * MIN_GAP_MS;
  expect(nextHint(ctx, { "multi-select": { shown: 1, at: long } }, NOW)?.id).toBe("multi-select");
  expect(nextHint(ctx, { "multi-select": { shown: MAX_SHOWN, at: long } }, NOW)?.id).toBe("keymap-idle");
});

test("dismissed: never again, even with a shown count of zero", () => {
  const ctx = quiet({ justOpened: true, filesOpened: 1 });
  expect(nextHint(ctx, { "first-editor-open": { shown: 0, dismissed: true } }, NOW)).toBeNull();
  expect(nextHint(ctx, { "first-editor-open": { dismissed: true } }, NOW)).toBeNull();
});

test("a hint whose chords the user already uses is not needed", () => {
  const sel = { word: "foo", wholeLines: false, lines: 1, blank: false };
  const ctx = quiet({ selection: sel, occurrences: 8, usedChords: new Set(["⌘D"]) });
  expect(nextHint(ctx, {}, NOW)).toBeNull();
});

// ---- The persisted shape --------------------------------------------------

function fakeUiState() {
  let cache = {};
  return {
    getUiState: () => cache,
    saveUiState: (patch) => { cache = { ...cache, ...patch }; },
    raw: () => cache,
  };
}

test("hintStore round-trips { shown, dismissed, at } through uistate under `hints`", () => {
  const ui = fakeUiState();
  const store = hintStore(ui);
  expect(store.seen()).toEqual({});
  store.shown("multi-select", NOW);
  store.shown("multi-select", NOW + 1);
  store.dismissed("vim-user");
  expect(ui.raw().hints).toEqual({
    "multi-select": { shown: 2, dismissed: false, at: NOW + 1 },
    "vim-user": { shown: 0, dismissed: true, at: null },
  });
  // A fresh store over the same blob (a restart) reads the same thing back.
  const again = hintStore(ui);
  expect(again.seen()).toEqual(ui.raw().hints);
  expect(nextHint(quiet({ vimSignals: 2 }), again.seen(), NOW + MIN_GAP_MS + 2)).toBeNull();
  // Other ui state keys are left alone, and a blob without the key reads as empty.
  ui.saveUiState({ other: 1 });
  expect(hintStore(ui).seen()).toEqual(ui.raw().hints);
  expect(ui.raw().other).toBe(1);
});

test("hintStore tolerates a corrupt `hints` value", () => {
  const ui = fakeUiState();
  ui.saveUiState({ hints: "nope" });
  expect(hintStore(ui).seen()).toEqual({});
  ui.saveUiState({ hints: null });
  expect(hintStore(ui).seen()).toEqual({});
});

// ---- The detectors the DOM layer feeds -----------------------------------

test("occurrencesOf counts whole-word matches in a sample doc", () => {
  const doc = [
    "function count(items) {",
    "  let count = 0;",
    "  for (const item of items) count += item.count;",
    "  return count; // countdown is not count",
    "}",
  ].join("\n");
  expect(occurrencesOf(doc, "count")).toBe(6);
  expect(occurrencesOf(doc, "items")).toBe(2);
  expect(occurrencesOf(doc, "countdown")).toBe(1);
  expect(occurrencesOf(doc, "zzz")).toBe(0);
  expect(occurrencesOf(doc, "")).toBe(0);
  // Regex metacharacters in the word are literal.
  expect(occurrencesOf("a.b a.b axb", "a.b")).toBe(2);
});

test("selectionShape: a word, whole lines, a partial line, a blank, nothing", () => {
  const doc = "echo one\necho two\n  \nlast";
  expect(selectionShape(doc, 0, 0)).toBeNull();
  expect(selectionShape(doc, 5, 8)).toEqual({ word: "one", wholeLines: false, lines: 1, blank: false });
  // ⌘L-style: line start to the next line's start.
  expect(selectionShape(doc, 0, 9)).toEqual({ word: null, wholeLines: true, lines: 1, blank: false });
  // Line start to line end, no trailing newline.
  expect(selectionShape(doc, 0, 8)).toEqual({ word: null, wholeLines: true, lines: 1, blank: false });
  expect(selectionShape(doc, 0, 17)).toEqual({ word: null, wholeLines: true, lines: 2, blank: false });
  // The last line, no newline after it.
  expect(selectionShape(doc, 21, 25)).toEqual({ word: "last", wholeLines: true, lines: 1, blank: false });
  // Mid-line start: not whole lines.
  expect(selectionShape(doc, 1, 17)).toEqual({ word: null, wholeLines: false, lines: 2, blank: false });
  // Whitespace only.
  expect(selectionShape(doc, 18, 21)).toEqual({ word: null, wholeLines: true, lines: 1, blank: true });
  // A word is one token: a phrase with a space is not.
  expect(selectionShape(doc, 0, 8).word).toBeNull();
});

test("vimDetector: Esc then dd / yy, and :w / :q on a line of their own", () => {
  const v = vimDetector();
  expect(v.count()).toBe(0);
  for (const k of ["Escape", "d", "d"]) v.key(k);
  expect(v.count()).toBe(1);
  for (const k of ["Escape", "y", "y"]) v.key(k);
  expect(v.count()).toBe(2);
  // dd without an Escape first is just typing.
  for (const k of ["d", "d"]) v.key(k);
  expect(v.count()).toBe(2);
  // Esc, d, then something else: not a delete.
  for (const k of ["Escape", "d", "x", "d"]) v.key(k);
  expect(v.count()).toBe(2);
  // Modifier and navigation keys between don't count, and Escape re-arms.
  for (const k of ["Escape", "Shift", "d", "d"]) v.key(k);
  expect(v.count()).toBe(2);
  for (const k of ["Escape", "Escape", "d", "d"]) v.key(k);
  expect(v.count()).toBe(3);
});

test("vimDetector: the ex commands, once per line, as they are typed", () => {
  const v = vimDetector();
  // Typed one character at a time; ":w" then ":wq" is one intent, not two.
  v.line(":");
  expect(v.count()).toBe(0);
  v.line(":w");
  expect(v.count()).toBe(1);
  v.line(":wq");
  expect(v.count()).toBe(1);
  // A new line with :q is a second signal.
  v.line("");
  v.line(":q");
  expect(v.count()).toBe(2);
  v.line(":q!");
  expect(v.count()).toBe(2);
  // Ordinary text with a colon is not an ex command.
  v.line("");
  for (const t of ["x:w", ": w", ":wibble", "note: q", "  :w"]) v.line(t);
  expect(v.count()).toBe(2);
  // The same :w retyped on a later line counts again.
  v.line("");
  v.line(":w");
  expect(v.count()).toBe(3);
});

// ---- The app's surfaces (PLACE_HINTS) ------------------------------------

import { PLACE_HINTS, nextPlaceHint } from "../src/hints.js";

test("place hints: the project menu's and the Sessions view's, each at its own place", () => {
  expect(PLACE_HINTS.map((h) => [h.id, h.place])).toEqual([
    ["project-chip", "project-menu"],
    ["sessions-view", "agents"],
  ]);
  expect(hintById("project-chip").text).toMatch(/Right-click a project/);
  // One word for the thing: project, never anchor.
  for (const h of PLACE_HINTS) expect(h.text).not.toMatch(/anchor/i);
});

test("place hints: the project menu's needs a project to right-click", () => {
  expect(nextPlaceHint("project-menu", { enabled: true, projects: 0 }, {}, NOW)).toBeNull();
  expect(nextPlaceHint("project-menu", { enabled: true, projects: 2 }, {}, NOW)?.id).toBe("project-chip");
  // Never another place's hint.
  expect(nextPlaceHint("agents", { enabled: true, projects: 2 }, {}, NOW)).toBeNull();
});

test("place hints: Sessions only with an agent running and the view out of sight", () => {
  expect(nextPlaceHint("agents", { enabled: true, agents: 1, sessionsVisible: false }, {}, NOW)?.id).toBe("sessions-view");
  expect(nextPlaceHint("agents", { enabled: true, agents: 1, sessionsVisible: true }, {}, NOW)).toBeNull();
  expect(nextPlaceHint("agents", { enabled: true, agents: 0, sessionsVisible: false }, {}, NOW)).toBeNull();
});

test("place hints: the same policy — switch, budget, count, ✕ — shared with the editor's", () => {
  const ctx = { enabled: true, projects: 1 };
  expect(nextPlaceHint("project-menu", { ...ctx, enabled: false }, {}, NOW)).toBeNull();
  // An editor hint a minute ago spends the five-minute budget for every place.
  expect(nextPlaceHint("project-menu", ctx, { "first-editor-open": { shown: 1, at: NOW - 60_000 } }, NOW)).toBeNull();
  expect(nextPlaceHint("project-menu", ctx, { "project-chip": { shown: MAX_SHOWN, at: NOW - MIN_GAP_MS } }, NOW)).toBeNull();
  expect(nextPlaceHint("project-menu", ctx, { "project-chip": { shown: 0, dismissed: true } }, NOW)).toBeNull();
  expect(nextPlaceHint("project-menu", ctx, { "project-chip": { shown: 1, at: NOW - MIN_GAP_MS } }, NOW)?.id).toBe("project-chip");
});
