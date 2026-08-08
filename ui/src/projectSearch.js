// Pure logic behind the ⌘⇧F project-search panel (searchPanel.js owns the
// DOM). Everything here is data-in/data-out — query → invoke args, flat match
// list → per-file groups, cap → footer copy — so ui/test/projectSearch.test.js
// can pin the behavior without a webview.

/// The backend's hard cap on returned matches (CONTENT_CAP in main.rs). Only
/// used for messaging — the `capped` flag is what actually says "truncated".
export const MATCH_CAP = 2000;

/// The invoke("content_search", …) argument object for a query under the
/// active anchor. `opts` carries the three persisted toggles; `conn` is the
/// anchor's SSH connection or null/undefined for a local root.
export function searchArgs(root, query, opts = {}, conn = undefined) {
  return {
    root,
    query,
    isRegex: !!opts.regex,
    caseSensitive: !!opts.caseSensitive,
    wholeWord: !!opts.wholeWord,
    conn,
  };
}

/// Group the backend's flat match list by file, preserving arrival order (the
/// walk emits a file's matches contiguously, so this is one pass). Each match
/// keeps `index`, its position in the flat list — the panel's ↑/↓ selection
/// walks that flat order while the DOM renders the grouped one.
export function groupResults(matches) {
  const groups = [];
  let cur = null;
  matches.forEach((m, index) => {
    if (!cur || cur.path !== m.path) {
      cur = { path: m.path, matches: [] };
      groups.push(cur);
    }
    cur.matches.push({ ...m, index });
  });
  return groups;
}

/// The result-count line under the list. Silence for an empty query, a plain
/// count normally, and an explicit "first N" when the backend hit its cap.
export function capMessage(count, capped, queried = true) {
  if (!queried) return "";
  if (capped) return `showing the first ${count} matches — narrow the query`;
  if (count === 0) return "no matches";
  return count === 1 ? "1 match" : `${count} matches`;
}

/// Split a result line into alternating plain/hit segments for rendering.
/// `ranges` are [start, end) UTF-16 offsets from the backend, already sorted,
/// in-bounds and non-overlapping; anything malformed is dropped rather than
/// smearing a highlight across the wrong text.
export function highlightSegments(lineText, ranges) {
  const segs = [];
  let at = 0;
  for (const [start, end] of ranges || []) {
    if (!(start >= at && end > start && end <= lineText.length)) continue;
    if (start > at) segs.push({ text: lineText.slice(at, start), hit: false });
    segs.push({ text: lineText.slice(start, end), hit: true });
    at = end;
  }
  if (at < lineText.length) segs.push({ text: lineText.slice(at), hit: false });
  return segs;
}
