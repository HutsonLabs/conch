// Pure logic behind the references panel (refsPanel.js owns the DOM):
// grouping the flat location list the server returns, pulling the preview line
// out of a file's text, and the summary line. Pinned by ui/test/refs.test.js.
//
// Locations arrive as { path, line, character, endLine, endCharacter },
// 0-based and in UTF-16 units (src-tauri/src/lsp.rs normalize()).

/// Group locations by file and sort: files alphabetically, hits by position
/// within a file. Servers return references in whatever order their index
/// walks, which is stable but arbitrary — a reader scanning the list wants
/// file order. Each hit keeps `index`, its position in the flat ↑/↓ order the
/// panel's selection walks.
export function groupReferences(hits) {
  const byPath = new Map();
  for (const h of hits ?? []) {
    if (!h?.path) continue;
    if (!byPath.has(h.path)) byPath.set(h.path, []);
    byPath.get(h.path).push(h);
  }
  const groups = [...byPath.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, list]) => ({
      path,
      hits: list.sort((x, y) => x.line - y.line || x.character - y.character),
    }));
  let index = 0;
  for (const g of groups) g.hits = g.hits.map((h) => ({ ...h, index: index++ }));
  return groups;
}

/// The text of 0-based line `n` in `text`, trimmed of trailing whitespace and
/// capped so one minified line can't blow out the panel. Returns "" when the
/// file is shorter than the location claims (it changed since the server
/// indexed it) — the row still renders, just without a preview.
export function previewLine(text, n, max = 400) {
  if (typeof text !== "string") return "";
  const lines = text.split("\n");
  const line = lines[n];
  if (line === undefined) return "";
  return line.replace(/\s+$/, "").slice(0, max);
}

/// Where the matched symbol sits inside the preview line, as [start, end)
/// offsets clamped to it — for the highlight. Multi-line locations (rare, but
/// a server may return the whole enclosing node) highlight to end of line.
export function hitRange(hit, lineText) {
  const start = Math.max(0, Math.min(hit.character | 0, lineText.length));
  const sameLine = hit.endLine == null || hit.endLine === hit.line;
  const rawEnd = sameLine ? (hit.endCharacter ?? start) : lineText.length;
  const end = Math.max(start, Math.min(rawEnd, lineText.length));
  return [start, end];
}

/// The count line under the list.
export function refsSummary(symbol, groups) {
  const n = groups.reduce((acc, g) => acc + g.hits.length, 0);
  if (!n) return `no references to “${symbol}”`;
  const files = groups.length;
  return `${n} reference${n === 1 ? "" : "s"} to “${symbol}” in ` +
    `${files} file${files === 1 ? "" : "s"}`;
}
