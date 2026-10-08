// The excerpt model behind every multibuffer (#8 search, and #3's agent
// review after it): pure data in, data out, no CodeMirror and no DOM, so
// ui/test/excerpts.test.js can pin every offset. excerptView.js is the
// CodeMirror half and is built on these functions.
//
// Vocabulary — three coordinate spaces, never mixed:
//
//   raw      offsets into a file's text exactly as read (CRLF and all).
//            Everything that is written back is computed here.
//   doc      offsets into an excerpt's *display* text: the raw slice with
//            "\r\n" folded to "\n" (CodeMirror normalizes line breaks, so the
//            buffer can never hold a \r\n; the file's EOL comes back on write).
//   buffer   offsets into the multibuffer document: every excerpt's doc text
//            joined by one "\n". Those joining newlines belong to no excerpt —
//            they are the seams excerptView.js refuses to let an edit cross.
//
// An excerpt is always whole lines: { startLine, endLine } (0-based, inclusive)
// with fileFrom at the first line's start and fileTo at the last line's end,
// before its line break. `raw` is the file slice it was cut from and `text`
// the same slice in doc space; both are the *original* — what the buffer
// shows now is the view's business, and an excerpt is edited exactly when the
// two disagree.
//
// Writes are guarded the way projectSearch.js's replace is: an edit is
// applied only where the excerpt's original text is still in the file. A
// file that moved under the buffer elsewhere still saves (the excerpt is
// found again by its text); one that changed inside an edited excerpt, or
// where that text is no longer unique, is a conflict, and the caller says so
// rather than guessing.

/// Offsets where each line starts. A trailing "\n" yields a final empty line.
export function lineStarts(text) {
  const out = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) out.push(i + 1);
  return out;
}

/// The 0-based line containing raw offset `off` (binary search over starts).
export function lineAt(starts, off) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= off) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/// The file's line break: "\r\n" when its first line ends in one, else "\n".
export function eolOf(text) {
  const i = text.indexOf("\n");
  return i > 0 && text[i - 1] === "\r" ? "\r\n" : "\n";
}

export const toDoc = (raw) => raw.replace(/\r\n/g, "\n");
export const toFile = (doc, eol = "\n") => (eol === "\r\n" ? doc.replace(/\r?\n/g, "\r\n") : doc);

/// End of line `i`, before its "\n" and any "\r" in front of it.
function lineEnd(text, starts, i) {
  let end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
  if (end > starts[i] && text[end - 1] === "\r") end--;
  return end;
}

/// The last line worth showing: a file ending in "\n" has an empty line after
/// it in lineStarts' reckoning, and context should never pad onto it.
function lastLine(text, starts) {
  const n = starts.length - 1;
  return n > 0 && starts[n] === text.length ? n - 1 : n;
}

/// Search matches (content_search's { lineNumber, lineText, ranges }, ranges
/// in UTF-16 units within the line) → raw offset ranges in `text`. A match
/// whose line no longer starts with the text the search saw is counted as
/// stale and dropped: the file moved since the search, and an offset into
/// the wrong line is the one mistake that would be silent. (lineText may be
/// the first 500 bytes of a long line, hence startsWith rather than ===.)
export function matchRanges(text, matches) {
  const starts = lineStarts(text);
  const ranges = [];
  let stale = 0;
  for (const m of matches || []) {
    const i = (m.lineNumber | 0) - 1;
    if (i < 0 || i >= starts.length) {
      stale++;
      continue;
    }
    const at = starts[i];
    const body = text.slice(at, lineEnd(text, starts, i));
    if (!body.startsWith(m.lineText ?? "")) {
      stale++;
      continue;
    }
    for (const [s, e] of m.ranges || []) {
      if (s >= 0 && e > s && e <= body.length) ranges.push({ from: at + s, to: at + e });
    }
  }
  return { ranges, stale };
}

/// Cut `text` into excerpts around `ranges` ([{ from, to, ...anything }], raw
/// offsets, any order): each range's lines plus `context` lines either side,
/// merged where they overlap or touch (a separator reading "⋯ 0 lines" is
/// noise). `mergeGap` merges across that many hidden lines as well.
///
/// Each excerpt: { startLine, endLine, fileFrom, fileTo, raw, text,
/// hiddenBefore, ranges } — `ranges` are the input ranges that fall in it, in
/// doc space relative to the excerpt (extra fields carried through), so a
/// view can mark them. `hiddenBefore` counts the lines between this excerpt
/// and the previous one (or the top of the file).
export function buildExcerpts(text, ranges, { context = 2, mergeGap = 0 } = {}) {
  const starts = lineStarts(text);
  const last = lastLine(text, starts);
  const spans = [];
  for (const r of ranges || []) {
    const from = Math.max(0, Math.min(r.from | 0, text.length));
    const to = Math.max(from, Math.min(r.to ?? from, text.length));
    const a = lineAt(starts, from);
    // A range ending exactly at a line start ends on the line before it.
    let b = lineAt(starts, to);
    if (b > a && starts[b] === to) b--;
    spans.push({
      start: Math.max(0, a - context),
      end: Math.min(last, Math.max(a, b) + context),
      range: { ...r, from, to },
    });
  }
  spans.sort((x, y) => x.start - y.start || x.range.from - y.range.from);

  const groups = [];
  for (const s of spans) {
    const g = groups[groups.length - 1];
    if (g && s.start <= g.end + 1 + mergeGap) {
      g.end = Math.max(g.end, s.end);
      g.ranges.push(s.range);
    } else {
      groups.push({ start: s.start, end: Math.max(s.start, s.end), ranges: [s.range] });
    }
  }

  let prevEnd = -1;
  return groups.map((g) => {
    const fileFrom = starts[g.start];
    const fileTo = lineEnd(text, starts, g.end);
    const raw = text.slice(fileFrom, fileTo);
    const rel = (off) => toDoc(text.slice(fileFrom, Math.min(Math.max(off, fileFrom), fileTo))).length;
    const ex = {
      startLine: g.start,
      endLine: g.end,
      fileFrom,
      fileTo,
      raw,
      text: toDoc(raw),
      hiddenBefore: g.start - prevEnd - 1,
      ranges: g.ranges
        .sort((x, y) => x.from - y.from)
        .map((r) => ({ ...r, from: rel(r.from), to: rel(r.to) })),
    };
    prevEnd = g.end;
    return ex;
  });
}

/// Lines in `text` after the last excerpt — for a trailing "⋯ N lines".
export function hiddenAfter(text, excerpts) {
  const starts = lineStarts(text);
  const last = lastLine(text, starts);
  const end = excerpts.length ? excerpts[excerpts.length - 1].endLine : -1;
  return Math.max(0, last - end);
}

/// Lay files out as one buffer: every excerpt's text, in order, joined by
/// "\n". Returns { doc, spans } with a span per excerpt — { fi, ei, from, to }
/// in buffer offsets, where fi/ei index `files` and its `excerpts`. Files
/// with no excerpts take no space (a header needs a line to sit on).
export function layout(files) {
  const parts = [];
  const spans = [];
  let at = 0;
  files.forEach((f, fi) => {
    (f.excerpts || []).forEach((ex, ei) => {
      if (parts.length) at += 1; // the seam
      const text = ex.text ?? "";
      spans.push({ fi, ei, from: at, to: at + text.length });
      parts.push(text);
      at += text.length;
    });
  });
  return { doc: parts.join("\n"), spans };
}

/// The index of the span holding buffer offset `pos`. Every offset belongs to
/// exactly one span: span k ends where its seam starts, and span k+1 starts
/// right after that seam. -1 for an empty list.
export function spanAt(spans, pos) {
  let lo = 0;
  let hi = spans.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (spans[mid].from <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/// A doc-space offset within an excerpt's text → { line, col }, both 0-based
/// and in file terms (line counts from the file's top).
export function excerptLineCol(excerpt, docText, rel) {
  const before = docText.slice(0, Math.max(0, Math.min(rel, docText.length)));
  const nl = before.lastIndexOf("\n");
  let lines = 0;
  for (let i = before.indexOf("\n"); i !== -1; i = before.indexOf("\n", i + 1)) lines++;
  return { line: excerpt.startLine + lines, col: before.length - (nl + 1) };
}

/// The buffer offset of file position (line, col) — 0-based — given the
/// spans and the excerpts' current texts (`textOf(span)`), or null when no
/// excerpt shows that line.
export function fileToBuffer(spans, excerptsOf, textOf, fi, line, col = 0) {
  for (const s of spans) {
    if (s.fi !== fi) continue;
    const ex = excerptsOf(s);
    const text = textOf(s);
    const rows = text.split("\n");
    const k = line - ex.startLine;
    if (k < 0 || k >= rows.length) continue;
    let off = s.from;
    for (let i = 0; i < k; i++) off += rows[i].length + 1;
    return off + Math.min(Math.max(0, col), rows[k].length);
  }
  return null;
}

/// The smallest single edit turning `a` into `b`: common prefix and suffix
/// trimmed. null when they're equal.
export function minimalEdit(a, b) {
  if (a === b) return null;
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  return { from: p, to: a.length - s, insert: b.slice(p, b.length - s) };
}

/// One file's edits against the text its excerpts were cut from, raw offsets,
/// ascending — the shape workspaceEdit.js's applyEdits and a CodeMirror
/// change spec both take. `current[i]` is excerpt i's text as the buffer shows
/// it now (doc space); `eol` is the file's line break.
export function fileEdits(excerpts, current, eol = "\n") {
  const out = [];
  excerpts.forEach((ex, i) => {
    const cur = current[i];
    if (cur == null || cur === ex.text) return;
    const e = minimalEdit(ex.raw, toFile(cur, eol));
    if (e) out.push({ from: ex.fileFrom + e.from, to: ex.fileFrom + e.to, insert: e.insert });
  });
  return out;
}

/// Where excerpt `ex` sits in `target` now: at its old offset if its text is
/// still there, else wherever that text occurs exactly once at or after
/// `after`. -1 when it can't be placed with certainty.
function relocate(target, ex, after) {
  if (ex.fileFrom >= after && target.slice(ex.fileFrom, ex.fileTo) === ex.raw) return ex.fileFrom;
  if (!ex.raw) return -1; // an empty excerpt matches everywhere
  const i = target.indexOf(ex.raw, after);
  if (i === -1 || target.indexOf(ex.raw, i + 1) !== -1) return -1;
  return i;
}

/// Plan the write of one file. `base` is the text the excerpts were cut from,
/// `current` what the file holds now (its open buffer, else disk), `texts[i]`
/// excerpt i's text in the multibuffer. With `force` (the conflict bar's keep
/// mine), the edits go onto `base` and the result overwrites whatever is
/// there — the same contract as the editor's "Keep mine (overwrite)".
///
/// → { ok: true, text, applied, excerpts } where `excerpts[i]` is the
///   excerpt's new { fileFrom, fileTo, startLine, endLine, raw, text } in the
///   written text (null if an untouched excerpt could no longer be placed);
/// → { ok: false, conflict: [i, …] } naming the edited excerpts whose text is
///   gone from (or ambiguous in) the file.
export function planFileWrite({ base, current, excerpts, texts, eol, force = false }) {
  const target = force || current == null ? base : current;
  const lineBreak = eol ?? eolOf(base);
  const same = target === base;
  const placed = [];
  const conflict = [];
  let after = 0;
  excerpts.forEach((ex, i) => {
    const at = same ? ex.fileFrom : relocate(target, ex, after);
    const edited = texts[i] != null && texts[i] !== ex.text;
    if (at === -1) {
      if (edited) conflict.push(i);
      placed.push(null);
      return;
    }
    placed.push(at);
    after = at + ex.raw.length;
  });
  if (conflict.length) return { ok: false, conflict };

  let out = "";
  let cursor = 0;
  let applied = 0;
  const pos = [];
  excerpts.forEach((ex, i) => {
    const at = placed[i];
    if (at == null) {
      pos.push(null);
      return;
    }
    const edited = texts[i] != null && texts[i] !== ex.text;
    const raw = edited ? toFile(texts[i], lineBreak) : ex.raw;
    out += target.slice(cursor, at);
    const from = out.length;
    out += raw;
    cursor = at + ex.raw.length;
    if (edited) applied++;
    pos.push({ from, raw });
  });
  out += target.slice(cursor);

  const starts = lineStarts(out);
  const next = pos.map((p) => {
    if (!p) return null;
    const startLine = lineAt(starts, p.from);
    const endLine = lineAt(starts, p.from + p.raw.length);
    return {
      fileFrom: p.from,
      fileTo: p.from + p.raw.length,
      startLine,
      endLine,
      raw: p.raw,
      text: toDoc(p.raw),
    };
  });
  return { ok: true, text: out, applied, excerpts: next };
}

/// The footer line under a search multibuffer: "6 matches · 3 files · 1 file
/// edited". Stale matches (dropped because the file moved since the search)
/// are named — a count that silently shrank reads as a bug.
export function multibufferSummary({ matches = 0, files = 0, edited = 0, stale = 0 }) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const parts = [n(matches, "match", "matches"), n(files, "file", "files")];
  if (edited) parts.push(`${n(edited, "file", "files")} edited`);
  if (stale) parts.push(`${n(stale, "match", "matches")} skipped (the file changed)`);
  return parts.join(" · ");
}
