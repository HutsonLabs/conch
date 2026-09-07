// Pure LSP ↔ CodeMirror mapping (no DOM, no transport) — position conversion,
// publishDiagnostics → @codemirror/lint diagnostics, hover contents →
// markdown, and completion items → CM completion options. Pinned by
// ui/test/lspMap.test.js.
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

/// {error, warning, info, hint} tallies for the status line. Works on the
/// spans above or on lint Diagnostics — anything with a `severity`.
export function diagnosticCounts(mapped) {
  const c = { error: 0, warning: 0, info: 0, hint: 0 };
  for (const d of mapped) c[d.severity]++;
  return c;
}

// --- Diagnostics → @codemirror/lint --------------------------------------
//
// The editor hands its diagnostics to @codemirror/lint (lspLint.js), which
// draws the squiggles, gutter markers, hover tooltip and Problems panel and
// maps every range through later edits itself. What it needs from here is a
// sorted list of its Diagnostic shape — {from, to, severity, message,
// source?} — that lies inside the document; a range past the end, or an
// empty one, is a decoration lint would either refuse or draw nothing for.

/// A line index over either a plain string or a CodeMirror Text: the editor
/// passes state.doc, tests pass strings, and neither should have to convert
/// (toString() on a big Text is the one cost worth avoiding on every publish).
function docIndex(doc) {
  if (typeof doc === "string") {
    const starts = lineStarts(doc);
    const lineTo = (i) => (i + 1 < starts.length ? starts[i + 1] - 1 : doc.length);
    return {
      length: doc.length,
      lines: starts.length,
      lineFrom: (i) => starts[i],
      lineTo,
      lineEndAt: (pos) => lineTo(offsetToPos(starts, pos).line),
      slice: (a, b) => doc.slice(a, b),
    };
  }
  return {
    length: doc.length,
    lines: doc.lines,
    lineFrom: (i) => doc.line(i + 1).from,
    lineTo: (i) => doc.line(i + 1).to,
    lineEndAt: (pos) => doc.lineAt(pos).to,
    slice: (a, b) => doc.sliceString(a, b),
  };
}

function clampPos(idx, pos) {
  const line = pos?.line | 0;
  if (line < 0) return 0;
  if (line >= idx.lines) return idx.length;
  return Math.min(idx.lineFrom(line) + Math.max(0, pos?.character | 0), idx.lineTo(line));
}

/// LSP {line, character} → document offset, clamped, over a string or a
/// CodeMirror Text. What the code-action request uses to turn its LSP range
/// back into the offsets the lint state is keyed by.
export function docOffset(doc, pos) {
  return clampPos(docIndex(doc), pos);
}

// An identifier under an empty range — what a server usually means by one.
const WORD_AT = /^[\w$]+/;

/// LSP Diagnostic[] → lint Diagnostic[], sorted by position. Empty ranges
/// are widened to the word at that position (else one character, else the
/// document's last one) so there is something to underline; `source` and
/// `code` fold into lint's one `source` line the way VS Code shows them,
/// `eslint(no-unused-vars)`; and each carries `raw`, the diagnostic exactly
/// as published, because a code-action request wants its context verbatim.
export function toLintDiagnostics(diags, doc) {
  const idx = docIndex(doc);
  const out = [];
  for (const d of diags ?? []) {
    const r = d?.range;
    if (!r?.start) continue;
    let from = clampPos(idx, r.start);
    let to = r.end ? clampPos(idx, r.end) : from;
    if (to <= from) {
      const word = WORD_AT.exec(idx.slice(from, Math.min(idx.lineEndAt(from), from + 200)));
      if (word) to = from + word[0].length;
      else if (from < idx.length) to = from + 1; // may be the line break: lint marks a point there
      else if (idx.length > 0) { from = idx.length - 1; to = idx.length; }
      else continue; // empty document: nothing to underline
    }
    const source = d.source ? String(d.source) : "";
    const code = d.code != null && d.code !== "" ? String(d.code) : "";
    const label = source && code ? `${source}(${code})` : source || code;
    const diag = {
      from,
      to,
      severity: SEVERITY[d.severity] ?? "error",
      message: String(d.message ?? ""),
      raw: d,
    };
    if (label) diag.source = label;
    out.push(diag);
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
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

/// SignatureHelp → what the signature popover paints: the active overload's
/// label, the [start, end) slice of that label covering the parameter the
/// caret is in (null when it can't be located), any documentation, and the
/// overload position for the "2/3" counter. Null when there's nothing to show.
///
/// The active parameter can come from the signature (3.17) or the result;
/// the signature's own value wins, since a server that sets both means the
/// per-signature one. Parameter labels are either [start, end] offsets into
/// the signature label (labelOffsetSupport, which we request) or a substring —
/// the substring case is matched against the label, and simply yields no
/// highlight if it isn't found rather than guessing at a wrong span.
export function signatureInfo(result) {
  const sigs = result?.signatures;
  if (!Array.isArray(sigs) || !sigs.length) return null;
  const index = Math.min(Math.max(0, result.activeSignature | 0), sigs.length - 1);
  const sig = sigs[index];
  if (!sig) return null;
  const label = String(sig.label ?? "");
  if (!label) return null;

  const params = Array.isArray(sig.parameters) ? sig.parameters : [];
  const activeParam = sig.activeParameter ?? result.activeParameter ?? -1;
  const param = activeParam >= 0 ? params[activeParam] : null;
  let activeRange = null;
  if (param) {
    const pl = param.label;
    if (Array.isArray(pl) && pl.length === 2) {
      const [from, to] = pl.map((n) => n | 0);
      if (from >= 0 && to > from && to <= label.length) activeRange = [from, to];
    } else if (typeof pl === "string" && pl) {
      const at = label.indexOf(pl);
      if (at >= 0) activeRange = [at, at + pl.length];
    }
  }
  // The parameter's own docs are the more specific thing to show while the
  // caret is inside it; the signature's are the fallback.
  const doc = markupText(param?.documentation) || markupText(sig.documentation);
  return { label, activeRange, doc, index, count: sigs.length };
}

/// MarkupContent | string | undefined → plain text (empty when absent).
function markupText(d) {
  if (typeof d === "string") return d.trim();
  return String(d?.value ?? "").trim();
}

/// (CodeAction | Command)[] → menu-ready rows, most useful first.
///
/// Two shapes arrive under one name: a CodeAction (title + optional `edit`
/// and/or `command`) and the legacy bare Command (title + a `command` *string*
/// + arguments). The legacy one is folded into the CodeAction shape here so
/// the runner only ever sees `{ edit?, command? }` and never re-sniffs.
///
/// Order is preferred fixes, then quick fixes, then everything else, stable
/// within each band — a server's own order carries real signal, so this only
/// floats the things a user pressing ⌘. almost always wants.
export function mapCodeActions(result) {
  const items = Array.isArray(result) ? result : [];
  const rows = [];
  items.forEach((it, i) => {
    const title = typeof it?.title === "string" ? it.title.trim() : "";
    if (!title) return;
    // A `command` that is a string means this is a bare Command, not a
    // CodeAction that happens to carry one.
    const legacy = typeof it.command === "string";
    const action = legacy ? { title, command: it } : it;
    const kind = legacy ? "" : String(it.kind ?? "");
    const preferred = !legacy && !!it.isPreferred;
    rows.push({
      title,
      kind,
      preferred,
      // A disabled action stays listed (dimmed, with the server's reason) —
      // "why can't I extract this?" is worth answering.
      disabled: it.disabled?.reason ? String(it.disabled.reason) : "",
      rank: preferred ? 0 : kind.startsWith("quickfix") ? 1 : 2,
      order: i,
      action,
    });
  });
  return rows.sort((a, b) => a.rank - b.rank || a.order - b.order);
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

// --- Rename ---------------------------------------------------------------
//
// textDocument/prepareRename answers "can this position be renamed, and what
// exactly is being renamed" — and the spec lets a server answer in four
// different shapes, three of which mean yes:
//
//   Range                      yes; here is the span
//   { range, placeholder }     yes; and here is the text to prefill
//   { defaultBehavior: true }  yes; work the span out yourself
//   null                       no
//
// A server that doesn't implement prepareRename at all simply errors, and the
// caller treats that as "go ahead" — rename is the older request of the two.

const isPos = (p) => p && typeof p.line === "number" && typeof p.character === "number";
const isRange = (r) => !!r && isPos(r.start) && isPos(r.end);

/// Normalize any prepareRename reply to { allowed, range, placeholder }.
/// Anything unrecognised is a refusal: renaming on a guess edits every file
/// the symbol appears in, so ambiguity has to fail closed.
export function renameTarget(result) {
  if (!result || typeof result !== "object") return { allowed: false, range: null, placeholder: null };
  if (isRange(result)) {
    return { allowed: true, range: { start: result.start, end: result.end }, placeholder: null };
  }
  if (isRange(result.range)) {
    return {
      allowed: true,
      range: { start: result.range.start, end: result.range.end },
      placeholder: typeof result.placeholder === "string" ? result.placeholder : null,
    };
  }
  if (result.defaultBehavior === true) return { allowed: true, range: null, placeholder: null };
  return { allowed: false, range: null, placeholder: null };
}

/// The name as it goes on the wire: trimmed, because a trailing space typed
/// into a prompt is a typo rather than part of an identifier.
export const renameName = (raw) => String(raw ?? "").trim();

/// Why `next` can't be used, or null when it can. `current` may be null when
/// the server didn't tell us what the old name was.
export function validateRename(next, current) {
  const name = renameName(next);
  if (!name) return "a new name is required";
  if (/\s/.test(name)) return "a name can't contain spaces";
  if (current != null && name === current) return "that is already the name";
  return null;
}
