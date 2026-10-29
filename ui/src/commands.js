// The command palette's list (⌘⇧P / F1, commandPalette.js): every shortcut
// the app has, as a row you can search for and run — with its chord printed
// beside it, so the palette is also how the shortcuts get learned.
//
// Why: the sheet (⌘⇧/) documents the keys but can't run them, and a chord you
// have never pressed is one you have to look up. Malacria et al. (CHI 2013,
// ExposeHK) found that showing the hotkey next to the command *at the moment
// of use* is what moves people onto the hotkeys; VS Code's ⌘⇧P is the same
// idea at scale. So the palette runs the command and shows the chord every
// time, and the sheet stays the reference.
//
// Pure — no DOM, no Tauri. The list is built from the same two tables the
// sheet reads (keys.js's KEYMAP, editorKeymap.js's EDITOR_BINDINGS), so the
// palette can't offer a command the keys don't have, or miss one they do.
// bun pins the merge, the ranking and the recent-first memory
// (ui/test/commands.test.js).
import { filterMatch } from "./treeFilter.js";

/// How many recently-run commands the palette remembers (uistate's
/// "paletteRecent" key). Eight is a screenful of "the things I do here".
export const MAX_RECENT = 8;

const resolve = (v) => (typeof v === "function" ? v() : v);

/// Flatten the two tables into one list of
/// `{ id, title, section, keys, kind, key, run, enabled }`.
///
///   globalSections   keys.js's KEYMAP: sections of `{ keys, label, on, guard,
///                    run, hide }`. `keys` and `label` may be functions. A
///                    row with no `run` documents a gesture some other module
///                    owns — nothing to run, so it isn't a command. A hidden
///                    row (a switched-off experiment) isn't one either. The
///                    guard, evaluated now, is the row's `enabled`: the
///                    palette shows it either way, dimmed when it declines.
///   editorBindings   editorKeymap.js's EDITOR_BINDINGS, `{ key, keys, label,
///                    run }` — CodeMirror commands that take a view.
///   editorFocused    whether there is an editor to run those in. Without one
///                    the Editor rows are left out rather than dimmed: twenty
///                    unavailable rows would bury the ones that work.
///
/// Ids are what the recent-first memory stores, so they're built from the
/// parts of a row that don't change shape: the section and the e.key values
/// it fires on (a function-valued row may change its chord or its wording from
/// one call to the next, but never an `on` key), or the CodeMirror key name
/// for the editor's rows. No KEYMAP row is function-valued or hidden today;
/// both stay for the next experiment whose switch should reshape a row.
///   keysFor          optional: a KEYMAP row → the chords it answers to now
///                    (keys.js keysOf, with the config file's keybind lines
///                    applied); undefined falls back to the row's own keys.
export function collectCommands({ globalSections = [], editorBindings = [], editorFocused = false, keysFor } = {}) {
  const out = [];
  for (const section of globalSections) {
    for (const it of section.items ?? []) {
      if (!it.run || it.hide?.()) continue;
      const on = it.on ?? [];
      out.push({
        id: `${section.title}:${on.length ? on.join(",") : resolve(it.label)}`,
        title: resolve(it.label),
        section: section.title,
        keys: keysFor?.(it) ?? resolve(it.keys),
        kind: "global",
        // Multi-chord rows (⌘↑ ⌘↓) dispatch on e.key; the palette fires the
        // first one, which is the row's headline action.
        key: on[0],
        run: it.run,
        enabled: it.guard ? !!it.guard() : true,
      });
    }
  }
  if (editorFocused) {
    for (const b of editorBindings) {
      out.push({
        id: `editor:${b.key}`,
        title: b.label,
        section: "Editor",
        keys: b.keys,
        kind: "editor",
        key: b.key,
        run: b.run,
        enabled: true,
      });
    }
  }
  return out;
}

// ---- ranking ------------------------------------------------------------

/// Is `i` the first character of a word in `s`?
const wordStart = (s, i) => i === 0 || !/[a-z0-9]/i.test(s[i - 1]);

/// How many of the query's characters land on the start of a word, walking
/// the title left to right and preferring a word start for each character
/// when one is ahead. Greedy — a far word start can strand a later
/// character — so a walk that fails to place every character just counts as
/// no initials at all (filterMatch has already said the subsequence exists).
function initialsHit(q, title) {
  const t = title.toLowerCase();
  let p = 0;
  let hits = 0;
  for (const c of q) {
    if (c === " ") continue;
    let at = -1;
    for (let i = p; i < t.length; i++) {
      if (t[i] === c && wordStart(t, i)) { at = i; hits++; break; }
    }
    if (at < 0) at = t.indexOf(c, p);
    if (at < 0) return 0;
    p = at + 1;
  }
  return hits;
}

/// The score of one query against one title, or null for a miss. Bands, top
/// down: the whole title, a prefix of it, every character on a word start
/// ("tc" → Toggle comment), a substring (earlier is better), a bare in-order
/// subsequence (more word starts is better). Within a band the original order
/// holds — the sort is stable and ties are ties.
function scoreTitle(q, title) {
  const m = filterMatch(q, title);
  if (!m) return null;
  const letters = q.replace(/ /g, "").length;
  if (m.start === 0) return m.end >= title.length ? 400 : 300;
  const initials = initialsHit(q, title);
  if (initials === letters) return 200;
  if (m.start != null) return m.score; // 100 − index, from filterMatch
  return 10 + initials * 10;
}

/// The rows `query` matches, best first. An empty query is every row in the
/// order collectCommands gave them. The section name is a fallback haystack
/// ("terminal clear") at half weight, so a title still wins over a section.
export function filterCommands(list, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return [...list];
  const scored = [];
  for (const c of list) {
    let s = scoreTitle(q, c.title);
    if (s == null) {
      const bySection = scoreTitle(q, `${c.section} ${c.title}`);
      if (bySection != null) s = Math.floor(bySection / 2);
    }
    if (s != null) scored.push({ c, s });
  }
  scored.sort((a, b) => b.s - a.s); // stable: equal scores keep their order
  return scored.map(({ c }) => c);
}

// ---- recent-first memory ------------------------------------------------

/// `list` with the remembered ids first (in memory order, most recent at the
/// top) and everything else after, in the order it came. Ids that no longer
/// name a command (a binding renamed, an experiment switched off) are
/// skipped rather than kept as holes.
export function recentFirst(list, recentIds) {
  const ids = recentIds ?? [];
  if (!ids.length) return [...list];
  const byId = new Map(list.map((c) => [c.id, c]));
  const head = [];
  const seen = new Set();
  for (const id of ids) {
    const c = byId.get(id);
    if (c && !seen.has(id)) { head.push(c); seen.add(id); }
  }
  return head.concat(list.filter((c) => !seen.has(c.id)));
}

/// A new memory with `id` at the front, de-duplicated, capped at MAX_RECENT.
export function pushRecent(recentIds, id) {
  return [id, ...(recentIds ?? []).filter((x) => x !== id)].slice(0, MAX_RECENT);
}
