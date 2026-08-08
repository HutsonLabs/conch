// Pure LSP ↔ CodeMirror mapping (no DOM, no transport) — position conversion,
// publishDiagnostics → decoration-ready spans, hover contents → markdown, and
// completion items → CM completion options. Pinned by ui/test/lspMap.test.js.
//
// LSP positions are 0-based {line, character} with characters in UTF-16 code
// units (the protocol default) — the same units as JS string offsets and
// CodeMirror document positions, so line-start + character adds up exactly.

/// Offsets of each line start in `text` (line 0 starts at 0).
export function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

/// {line, character} → document offset, clamped into the document (a stale
/// diagnostic must never produce an out-of-range decoration).
export function posToOffset(starts, len, line, character) {
  if (line >= starts.length) return len;
  if (line < 0) return 0;
  const lineEnd = line + 1 < starts.length ? starts[line + 1] - 1 : len;
  return Math.min(starts[line] + Math.max(0, character), lineEnd);
}

/// Document offset → {line, character} (0-based, UTF-16).
export function offsetToPos(starts, offset) {
  let line = starts.length - 1;
  while (line > 0 && starts[line] > offset) line--;
  return { line, character: Math.max(0, offset - starts[line]) };
}

// DiagnosticSeverity 1..4. Absent means "most severe" per the spec.
const SEVERITY = ["error", "error", "warning", "info", "hint"];

/// LSP Diagnostic[] against the current text → [{from, to, severity, message,
/// source, line}] sorted by position, ranges clamped and zero-length ones
/// widened to one character so the squiggle has something to sit under.
export function mapDiagnostics(diags, text) {
  const starts = lineStarts(text);
  const len = text.length;
  const out = [];
  for (const d of diags ?? []) {
    const r = d?.range;
    if (!r?.start) continue;
    let from = posToOffset(starts, len, r.start.line, r.start.character);
    let to = r.end ? posToOffset(starts, len, r.end.line, r.end.character) : from;
    if (to <= from) to = Math.min(from + 1, len);
    if (to <= from) {
      // Empty document (or a diagnostic at its very end): nothing to underline.
      if (len === 0) continue;
      from = len - 1;
      to = len;
    }
    out.push({
      from,
      to,
      severity: SEVERITY[d.severity] ?? "error",
      message: String(d.message ?? ""),
      source: d.source ? String(d.source) : "",
      line: offsetToPos(starts, from).line,
    });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

/// {error, warning, info, hint} tallies for the status line.
export function diagnosticCounts(mapped) {
  const c = { error: 0, warning: 0, info: 0, hint: 0 };
  for (const d of mapped) c[d.severity]++;
  return c;
}

// One hover-content part → markdown. MarkedString {language, value} becomes a
// fenced block; MarkupContent/plain strings pass through (plaintext renders
// fine through the markdown renderer — everything lands as text nodes).
function hoverPart(c) {
  if (typeof c === "string") return c;
  if (!c) return "";
  if (c.language) return "```" + c.language + "\n" + (c.value ?? "") + "\n```";
  return c.value ?? "";
}

/// Hover result → one markdown string, or null when there's nothing to show.
/// Handles MarkupContent, MarkedString, and MarkedString[] shapes.
export function hoverContents(result) {
  const contents = result?.contents;
  if (contents == null) return null;
  const md = (Array.isArray(contents) ? contents : [contents])
    .map(hoverPart)
    .filter((s) => s.trim())
    .join("\n\n");
  return md.trim() ? md : null;
}

// CompletionItemKind (1..25) → CodeMirror completion `type` (its icon set).
const KIND = [
  , "text", "method", "function", "function", "property", "variable", "class",
  "interface", "namespace", "property", "constant", "constant", "enum",
  "keyword", "text", "constant", "text", "text", "text", "constant",
  "constant", "class", "text", "keyword", "type",
];

// Snippet placeholders → plain text: `${1:foo}` keeps foo, `$0`/`$1` vanish.
// (snippetSupport is declared false, but some servers send them regardless.)
const stripSnippet = (s) =>
  s.replace(/\$\{\d+:([^}]*)\}/g, "$1").replace(/\$\{\d+\}|\$\d+/g, "");

/// CompletionItem[] | CompletionList | null → { options, incomplete } with
/// CM-shaped options: { label, type, detail, apply? }. `apply` only when the
/// inserted text differs from the label.
export function mapCompletions(result) {
  const items = Array.isArray(result) ? result : result?.items;
  if (!items?.length) return { options: [], incomplete: false };
  const options = items.map((item) => {
    const label = String(item.label ?? "");
    let insert = item.insertText ?? item.textEdit?.newText ?? label;
    if (item.insertTextFormat === 2) insert = stripSnippet(insert);
    const o = { label, type: KIND[item.kind] ?? "text" };
    if (item.detail) o.detail = String(item.detail);
    if (insert !== label) o.apply = insert;
    return o;
  });
  return { options, incomplete: !!(!Array.isArray(result) && result?.isIncomplete) };
}
