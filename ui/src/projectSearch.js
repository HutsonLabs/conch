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

// --- Replace (#8) ----------------------------------------------------------
//
// content_search finds; this rewrites. The backend reports a match as
// (path, lineNumber, lineText, ranges), and a replace turns that back into new
// file text — which means the offsets it applies were computed against a file
// that may since have changed. An agent writing in the background, a formatter
// on save, the user editing in another tab: any of them lands between the
// search and the apply.
//
// So `lineText` is the guard. A line is rewritten only if it still reads
// exactly as it did when it matched; otherwise it's skipped and counted, and
// the caller says so. Applying at stale offsets is the one failure here that
// would be silent, so it's the one thing that can't happen.
//
// The replacement is literal, including in regex mode — `$1` is inserted as
// the characters `$1`. The matcher is Rust's regex crate and this is
// JavaScript, so substituting capture groups here would mean reimplementing
// its syntax well enough to never disagree with it, and a replace that is
// subtly wrong on backreferences is worse than one that doesn't offer them.

/// Keep the ranges that are usable, in document order, dropping any that
/// overlap one already kept. Same contract as highlightSegments above: a
/// malformed range is dropped rather than smeared across the wrong text.
function usableRanges(ranges, len) {
  const out = [];
  let at = 0;
  for (const r of ranges || []) {
    const [start, end] = r || [];
    if (!(start >= at && end > start && end <= len)) continue;
    out.push([start, end]);
    at = end;
  }
  return out;
}

/// Rewrite `text`, applying `replacement` over every range of every edit.
/// `edits` are { lineNumber (1-based), lineText, ranges }.
/// Returns { text, applied, skipped } — `skipped` counts lines that no longer
/// match what the search saw.
export function replaceInText(text, edits, replacement) {
  if (!edits?.length) return { text, applied: 0, skipped: 0 };
  const lines = text.split("\n");
  const value = String(replacement ?? "");
  let applied = 0;
  let skipped = 0;

  for (const e of edits) {
    const i = (e.lineNumber | 0) - 1;
    if (i < 0 || i >= lines.length) {
      skipped++;
      continue;
    }
    const raw = lines[i];
    // A CRLF file splits into lines ending in \r; the match was found against
    // the line without it, and it has to survive the rewrite.
    const cr = raw.endsWith("\r");
    const body = cr ? raw.slice(0, -1) : raw;
    if (body !== e.lineText) {
      skipped++; // the file moved under us — see the note above
      continue;
    }
    const ranges = usableRanges(e.ranges, body.length);
    if (!ranges.length) continue;
    // Right to left, so each splice leaves the offsets of the ones before it
    // untouched.
    let next = body;
    for (let k = ranges.length - 1; k >= 0; k--) {
      const [start, end] = ranges[k];
      next = next.slice(0, start) + value + next.slice(end);
      applied++;
    }
    lines[i] = cr ? `${next}\r` : next;
  }
  return { text: lines.join("\n"), applied, skipped };
}

/// Flat match list → [{ path, edits }], one entry per file and one edit per
/// line. The backend already reports a line once with all its ranges, but a
/// second entry for the same line would double-apply it, so lines are merged
/// defensively.
export function replacePlan(matches) {
  const files = [];
  const byPath = new Map();
  for (const m of matches || []) {
    let f = byPath.get(m.path);
    if (!f) {
      f = { path: m.path, edits: [], lines: new Map() };
      byPath.set(m.path, f);
      files.push(f);
    }
    const seen = f.lines.get(m.lineNumber);
    if (seen) {
      seen.ranges = usableRanges([...seen.ranges, ...(m.ranges || [])], seen.lineText.length);
      continue;
    }
    const e = { lineNumber: m.lineNumber, lineText: m.lineText, ranges: m.ranges || [] };
    f.lines.set(m.lineNumber, e);
    f.edits.push(e);
  }
  return files.map(({ path, edits }) => ({ path, edits }));
}

/// The line reported when a replace finishes. Skips are named explicitly:
/// a partial replace that reads as a whole one is how you lose an edit.
export function replaceSummary(fileCount, applied, skipped) {
  if (!applied && !skipped) return "nothing to replace";
  const m = `${applied} ${applied === 1 ? "match" : "matches"}`;
  const f = `${fileCount} ${fileCount === 1 ? "file" : "files"}`;
  const head = `replaced ${m} in ${f}`;
  return skipped ? `${head} — ${skipped} skipped (the file changed)` : head;
}
