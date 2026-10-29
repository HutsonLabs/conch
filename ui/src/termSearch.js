// Search All Terminals (#27) — the pure half. ⌘F searches the shell in front;
// this searches the scrollback of every open shell in the window, parked
// workspaces included, and lists the matching lines grouped by tab. No DOM:
// ui/test/termSearch.test.js drives it with fake xterm buffers, and
// termSearchUi.js draws it.
//
// The matching is the block filter's (blockFilter.js): logical lines, with a
// soft-wrapped row joined to the one before it, run through filterLines under
// the find bar's three toggles — so a query means the same thing here as in
// ⌘F and in Filter output.

import { logicalLines, filterLines } from "./blockFilter.js";

/// The most lines listed across every terminal. The count goes on past it.
export const MAX_RESULTS = 500;

/// Rows of context kept above a match when its terminal scrolls to it — the
/// same three the block filter's jump leaves.
const CONTEXT_ROWS = 3;

/// A terminal's active buffer as { text, wrapped } rows, or null when there is
/// no buffer to read (a disposed xterm). A row the next one continues is read
/// untrimmed: its trailing cells are part of the logical line, and dropping
/// them would put every hit after the wrap off by that many columns.
export function bufferRows(term) {
  try {
    const buf = term?.buffer?.active;
    if (!buf) return null;
    const out = [];
    let next = buf.getLine(0);
    for (let i = 0; i < buf.length && next; i++) {
      const row = next;
      next = buf.getLine(i + 1);
      out.push({ text: row.translateToString(!next?.isWrapped), wrapped: !!row.isWrapped });
    }
    return out;
  } catch {
    return null;
  }
}

/// Search every source for `query`. A source is one shell:
///   { tab: { key, title, live, anchorId, project? }, termId, title, term }
/// Options are the find bar's toggles plus `max`. Returns
///   { groups: [{ key, title, live, anchorId, project, matches }], count, shown, capped, error }
/// where each match is { index, termId, pane, row, text, hits } — `index` the
/// flat ↑/↓ position, `row` the buffer row the logical line starts on, `hits`
/// [from, to) ranges in `text`. Groups follow the first appearance of each
/// tab in `sources`, so a tab's splits list together.
export function searchTerminals(sources, query, { regex = false, caseSensitive = false, wholeWord = false,
  max = MAX_RESULTS } = {}) {
  const empty = { groups: [], count: 0, shown: 0, capped: false, error: null };
  if (!query) return empty;
  const opts = { regex, caseSensitive, wholeWord };
  const byKey = new Map();
  let count = 0;
  let shown = 0;
  for (const src of sources) {
    const rows = bufferRows(src.term);
    if (!rows) continue; // disposed: nothing left to search
    const r = filterLines(logicalLines(rows), query, { ...opts, max: Math.max(0, max - shown) });
    if (r.error) return { ...empty, error: r.error };
    count += r.count;
    if (!r.matches.length) continue;
    let g = byKey.get(src.tab.key);
    if (!g) {
      const { key, title, live = true, anchorId = null, project = null } = src.tab;
      g = { key, title, live, anchorId, project, matches: [] };
      byKey.set(key, g);
    }
    for (const m of r.matches) {
      shown++;
      g.matches.push({ index: 0, termId: src.termId, pane: src.title, row: m.row, text: m.text, hits: m.hits });
    }
  }
  // Numbered once grouped: a tab's later split lists under its first, so
  // discovery order is not the order on screen.
  const groups = [...byKey.values()];
  let i = 0;
  for (const g of groups) for (const m of g.matches) m.index = i++;
  return { groups, count, shown, capped: count > shown, error: null };
}

/// Where choosing `match` goes: its shell, scrolled to leave a few rows of
/// context above the line, with the first hit selected. A hit past a soft
/// wrap is on a later row of the logical line — `cols` (the terminal's width
/// now) says which. Wide characters would shift it; the scroll still lands.
export function navTarget(match, { cols }) {
  const scrollTo = Math.max(0, match.row - CONTEXT_ROWS);
  const hit = match.hits?.[0];
  if (!hit || !(cols > 0)) return { termId: match.termId, scrollTo, select: null };
  const [from, to] = hit;
  return {
    termId: match.termId,
    scrollTo,
    select: { col: from % cols, row: match.row + Math.floor(from / cols), length: to - from },
  };
}

/// A line for the results list: whole when its first hit is near the start,
/// otherwise cut to begin `lead` characters before it (behind an ellipsis),
/// with the hits moved to match — a match at column 300 of a log line would
/// otherwise sit beyond the row's right edge.
export function clipPreview(text, hits, { lead = 24 } = {}) {
  const first = hits?.[0]?.[0] ?? 0;
  if (first <= lead * 2) return { text, hits };
  const cut = first - lead;
  return {
    text: `…${text.slice(cut)}`,
    hits: hits.map(([a, b]) => [a - cut + 1, b - cut + 1]),
  };
}

/// "3 matches in 2 tabs", "no matches", "1,204 matches in 2 tabs (first 500 shown)".
export function resultLabel({ count, shown, groups }) {
  const n = (x) => x.toLocaleString("en-US");
  if (!count) return "no matches";
  const tabs = groups.length;
  const more = shown < count ? ` (first ${n(shown)} shown)` : "";
  return `${n(count)} match${count === 1 ? "" : "es"} in ${tabs} tab${tabs === 1 ? "" : "s"}${more}`;
}
