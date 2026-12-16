// Contextual hints: one line, shown where and when it is useful, instead of
// a tour nobody finishes or a cheat sheet nobody opens. The editor's (HINTS,
// below) were first; the app's own surfaces have a few too (PLACE_HINTS: the
// project menu, the Sessions view), held to the same policy and the same
// persisted counts.
//
// Why this shape. Onboarding tutorials interrupt and are forgotten;
// contextual help works when it appears at the moment the feature would have
// helped, and gets out of the way (NN/g, "Onboarding Tutorials vs. Contextual
// Help"). People learn editor tools from a peer looking over their shoulder
// perhaps once every few months (Murphy-Hill & Murphy, CSCW 2011), so the
// product has to be that peer — quietly. Nielsen's tenth heuristic asks for
// exactly this: help that is easy to search, focused on the task, and short.
//
// So: a registry of hints, each a pure predicate over a context object the
// DOM layer (hintsUi.js) builds from what the editor is doing right now, and
// one function, nextHint, that picks the single best one or nothing. The
// restraint is the policy, and it lives here where bun can check it:
//
//   * one hint per five minutes, measured from the last one shown;
//   * each hint shown at most MAX_SHOWN times, ever (it persists);
//   * a hint closed with × is never shown again;
//   * nothing while lsp.js's install bar is up — the pane has one line for
//     asides, and two bars is a notification centre;
//   * nothing that teaches a chord the user has already pressed;
//   * nothing at all with the editorHints setting off.
//
// Registry order is priority: the hint about what the hand is doing this
// second (fighting the editor with vim reflexes, a selection that could run)
// outranks the general ones (the first-open line, the idle reminder).
//
// No DOM, no Tauri, no CodeMirror — the detectors below work on strings and
// key names so the tests can drive them directly.

/// The chord that runs the editor's selection in the terminal. Bound in
/// another change; the hint's text reads it from here so there is one place
/// to change when the binding moves.
export const RUN_SELECTION_CHORD = "⌃⏎"; // editorTerminalUi.js binds it; ⌘⇧⏎ is "open a line above"

export const MAX_SHOWN = 2;
export const MIN_GAP_MS = 5 * 60 * 1000;
/// How long someone has to have been editing on the default keys, without a
/// single chord from the table, before the idle reminder fires.
export const IDLE_MS = 10 * 60 * 1000;

/// File types whose lines are plausibly a command or a snippet to run.
export const RUNNABLE_EXTS = new Set(["sh", "bash", "zsh", "py", "js", "mjs", "cjs"]);

/// The registry. `keys` lists the chords a hint teaches: nextHint skips a hint
/// whose chords the user has already used, and hintsUi can print them.
export const HINTS = [
  {
    id: "vim-user",
    text: "Vim keys? Settings → Editor → Keybindings",
    // Two reflexes in one session: an Esc-dd that typed "dd", a :w on a line
    // of its own. One could be a typo; two is a habit the editor isn't
    // answering. Not for someone already on the vim preset.
    when: (c) => (c.vimSignals ?? 0) >= 2 && c.keymap !== "vim",
  },
  {
    id: "run-in-terminal",
    text: `${RUN_SELECTION_CHORD} runs the selection in the terminal`,
    keys: [RUN_SELECTION_CHORD],
    // Whole lines of a shell / python / js file, with a terminal on screen
    // to run them in. A partial line or a blank one isn't a command.
    when: (c) => !!c.selection?.wholeLines && !c.selection.blank
      && (c.selection.lines ?? 0) >= 1 && RUNNABLE_EXTS.has(c.ext) && !!c.terminalOpen,
  },
  {
    id: "multi-select",
    text: "⌘D selects the next occurrence, ⌘⇧L all of them",
    keys: ["⌘D", "⌘⇧L"],
    // A selected word that occurs three or more times elsewhere: the moment
    // someone starts hunting for the others by hand. `occurrences` counts the
    // selection itself.
    when: (c) => !!c.selection?.word && (c.occurrences ?? 0) - 1 >= 3,
  },
  {
    id: "first-editor-open",
    text: "⌘⇧P runs any command · ⌘⇧/ lists every shortcut",
    keys: ["⌘⇧P", "⌘⇧/"],
    // The first file of the session, and only that one — the two doors into
    // everything else.
    when: (c) => !!c.justOpened && c.filesOpened === 1,
  },
  {
    id: "keymap-idle",
    text: "Same keys as VS Code: ⌘/ comment, ⌥↑ move line, ⌘⇧K delete line",
    keys: ["⌘/", "⌥↑", "⌘⇧K"],
    // Ten minutes of editing without a chord from editorKeymap.js's table:
    // they may not know it's there. vim / emacs users chose their keys.
    when: (c) => (c.editingMs ?? 0) >= IDLE_MS && !(c.usedChords?.size)
      && (c.keymap ?? "default") === "default",
  },
];

export const hintById = (id) => HINTS.find((h) => h.id === id) ?? PLACE_HINTS.find((h) => h.id === id);

/// The newest time any hint was shown, from the persisted entries.
function lastShownAt(seen) {
  let at = 0;
  for (const s of Object.values(seen ?? {})) {
    if (s && typeof s.at === "number" && s.at > at) at = s.at;
  }
  return at;
}

/// The one hint for this moment, or null. `seen` is the persisted shape
/// (hintStore().seen()); `now` is injectable for the tests.
///
/// "no-language-server" is not a registry entry: when this file's language
/// has a known server that isn't installed, lsp.js already says so in its own
/// bar with the install command attached, and the right move here is to stay
/// silent (`lspHintShowing`) rather than compete with it.
export function nextHint(ctx, seen = {}, now = Date.now()) {
  if (ctx?.lspHintShowing) return null;
  return pick(HINTS, ctx, seen, now);
}

/// The policy over one registry: enabled, the gap since any hint, each
/// hint's own count and ×, the chords already used, then its predicate.
function pick(registry, ctx, seen, now) {
  if (!ctx || ctx.enabled === false) return null;
  if (now - lastShownAt(seen) < MIN_GAP_MS) return null;
  for (const hint of registry) {
    const s = seen?.[hint.id];
    if (s?.dismissed) continue;
    if ((s?.shown ?? 0) >= MAX_SHOWN) continue;
    if (hint.keys?.some((k) => ctx.usedChords?.has(k))) continue;
    if (hint.when(ctx)) return hint;
  }
  return null;
}

// --- The app's surfaces ----------------------------------------------------
// The anchored-project model is the thing a newcomer has not seen before
// (PRODUCT.md, Users), and two of its doors are easy to miss: the project's
// own menu (a right-click on its chip, which holds what its agent knows and
// its shells), and the sidebar's Sessions view, where every agent shows.
// Each is said once where it applies — the project menu as it opens, the
// Sessions line when an agent first runs with the view out of sight — and
// shares the editor's budget: one hint per five minutes across all of them.

export const PLACE_HINTS = [
  {
    id: "project-chip",
    place: "project-menu",
    text: "Right-click a project for its menu: what its agent knows, its shells, Claude trust. ⌥↑ ⌥↓ reorder.",
    // The menu open with a project in it to right-click.
    when: (c) => (c.projects ?? 0) >= 1,
  },
  {
    id: "sessions-view",
    place: "agents",
    text: "Every agent shows in the sidebar's Sessions view: working, waiting on you, finished.",
    // An agent running in a shell of this window, and the view not on screen.
    when: (c) => (c.agents ?? 0) >= 1 && !c.sessionsVisible,
  },
];

/// The one hint for `place` at this moment, or null — the same policy as
/// nextHint, over PLACE_HINTS.
export function nextPlaceHint(place, ctx, seen = {}, now = Date.now()) {
  return pick(PLACE_HINTS.filter((h) => h.place === place), ctx, seen, now);
}

// --- Persistence -----------------------------------------------------------

/// The `hints` key of ui state: { [id]: { shown, dismissed, at } }. Built over
/// an injectable uistate pair so the tests can round-trip through a fake.
export function hintStore({ getUiState, saveUiState }) {
  const seen = () => {
    const h = getUiState().hints;
    return h && typeof h === "object" ? h : {};
  };
  const entry = (id) => ({ shown: 0, dismissed: false, at: null, ...(seen()[id] ?? {}) });
  const put = (id, e) => saveUiState({ hints: { ...seen(), [id]: e } });
  return {
    seen,
    shown: (id, now = Date.now()) => {
      const e = entry(id);
      put(id, { ...e, shown: (e.shown | 0) + 1, at: now });
    },
    dismissed: (id) => put(id, { ...entry(id), dismissed: true }),
  };
}

// --- Detectors the DOM layer feeds -----------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// Whole-word occurrences of `word` in `doc`, the selection's own included.
export function occurrencesOf(doc, word) {
  if (!word) return 0;
  const re = new RegExp(`(?<![\\w$])${escapeRe(word)}(?![\\w$])`, "g");
  let n = 0;
  while (re.exec(doc)) n++;
  return n;
}

/// What a selection is: a single word, whole lines, how many, whether it is
/// only whitespace. Null for an empty selection. `wholeLines` is true when it
/// starts at a line start and ends at a line end — or, ⌘L-style, at the next
/// line's start.
export function selectionShape(doc, from, to) {
  if (from === to) return null;
  if (from > to) [from, to] = [to, from];
  const text = doc.slice(from, to);
  const startsLine = from === 0 || doc[from - 1] === "\n";
  const endsLine = to === doc.length || doc[to] === "\n" || doc[to - 1] === "\n";
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = body.split("\n").length;
  return {
    word: /^[\w$]+$/.test(text) ? text : null,
    wholeLines: startsLine && endsLine,
    lines,
    blank: text.trim() === "",
  };
}

/// Two vim reflexes an editor without vim keys can see: Esc followed by dd or
/// yy (which types "dd" into the buffer), and :w / :q / :wq / :x / :q! typed
/// on a line of their own. Counts each once — ":w" growing into ":wq" as it
/// is typed is one intent — and only resets a line's claim when the line
/// stops being an ex command.
export function vimDetector() {
  let count = 0;
  let armed = false; // an Escape was the last meaningful key
  let buf = "";
  let claimed = null; // the ex command already counted on the current line
  return {
    count: () => count,
    key(k) {
      if (k === "Escape") { armed = true; buf = ""; return; }
      if (!armed) return;
      if (k === "d" || k === "y") {
        buf += k;
        if (buf === "dd" || buf === "yy") { count++; armed = false; buf = ""; }
        else if (buf.length >= 2) { armed = false; buf = ""; }
        return;
      }
      // Any other key breaks the sequence; a bare modifier press does too —
      // vim's dd is two plain keys.
      armed = false;
      buf = "";
    },
    line(text) {
      if (!/^:(w|q|wq|x|q!)$/.test(text)) { claimed = null; return; }
      if (claimed && text.startsWith(claimed)) return;
      claimed = text;
      count++;
    },
  };
}
