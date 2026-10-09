// Block output filter — the pure half. "Filter output" (⌥⌘F, or the block's
// menu) narrows one command block's output to the lines that match, like
// piping it through grep without running the command again. The rows stay in
// the terminal untouched: the matches are listed in a panel over the pane
// (blockFilterUi.js), each one a way back to its row. No DOM, no xterm —
// ui/test/blockFilter.test.js drives it with plain rows.
//
// Lines are logical lines: a row xterm soft-wrapped is joined to the one
// before it, so a long line matches once and jumps to where it starts.

import { buildFindQuery } from "./findQuery.js";

/// The most lines the panel lists. A filter over a runaway log still counts
/// every match; it only draws this many.
export const MAX_SHOWN = 500;

/// Buffer rows ({ text, wrapped }) → logical lines ({ text, row }), where
/// `row` is the buffer row the line starts on (`first` + its index).
export function logicalLines(rows, first = 0) {
  const out = [];
  rows.forEach((r, i) => {
    if (r.wrapped && out.length) out[out.length - 1].text += r.text;
    else out.push({ text: r.text, row: first + i });
  });
  while (out.length && !out[out.length - 1].text.trim()) out.pop();
  return out;
}

/// The lines of `text` with no rows to go back to (a block whose exact text
/// came from tmux's history, not the screen).
export const textLines = (text) => String(text ?? "").split("\n").map((t) => ({ text: t, row: null }));

/// Filter `lines` by `query`. Options are the find bar's toggles (findBar.js)
/// plus `invert`, grep -v. Returns
///   { matches: [{ i, row, text, hits: [[from, to], …] }], total, count, error }
/// `matches` stops at `max`; `count` is every line that matched. An empty
/// query matches nothing, so the panel opens on an empty list rather than
/// on the whole output again. A bad regex is `error`, never a throw.
export function filterLines(lines, query, { regex = false, caseSensitive = false, wholeWord = false,
  invert = false, max = MAX_SHOWN } = {}) {
  const total = lines.length;
  if (!query) return { matches: [], total, count: 0, error: null };
  let re;
  try {
    re = buildFindQuery(query, { regex, caseSensitive, wholeWord });
  } catch (e) {
    return { matches: [], total, count: 0, error: e.message || "Invalid pattern" };
  }
  if (!re) return { matches: [], total, count: 0, error: regex ? "Invalid pattern" : null };
  const matches = [];
  let count = 0;
  lines.forEach((l, i) => {
    const hits = invert ? [] : hitsIn(re, l.text);
    const hit = invert ? !hitsIn(re, l.text).length : hits.length > 0;
    if (!hit) return;
    count++;
    if (matches.length < max) matches.push({ i, row: l.row, text: l.text, hits });
  });
  return { matches, total, count, error: null };
}

/// Every [from, to) range `re` matches in `text`. A zero-width match (^, \b,
/// an empty alternative) is skipped, not looped on.
function hitsIn(re, text) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  const out = [];
  for (const m of text.matchAll(g)) {
    if (!m[0].length) continue;
    out.push([m.index, m.index + m[0].length]);
    if (out.length >= 64) break;
  }
  return out;
}

/// "4 of 15 lines", "no match in 15 lines", "1,204 of 9,310 lines (first 500 shown)".
export function countLabel({ count, total, matches }) {
  const n = (x) => x.toLocaleString("en-US");
  if (!count) return `no match in ${n(total)} line${total === 1 ? "" : "s"}`;
  const shown = matches.length < count ? ` (first ${n(matches.length)} shown)` : "";
  return `${n(count)} of ${n(total)} line${total === 1 ? "" : "s"}${shown}`;
}

/// `text` split at `hits` into [{ text, hit }] runs, for the panel to draw.
export function splitHits(text, hits) {
  const out = [];
  let at = 0;
  for (const [a, b] of hits) {
    if (a > at) out.push({ text: text.slice(at, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    at = b;
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
