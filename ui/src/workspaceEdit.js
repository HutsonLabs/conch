// Pure normalization of an LSP WorkspaceEdit into something the editor can
// apply: per-file lists of text edits, then those edits resolved to document
// offsets against a given text. No DOM, no transport — ui/test/workspaceEdit.test.js
// pins it. editor.js does the applying (open buffers through CodeMirror,
// everything else through fs_read_text / fs_write_text).
//
// A WorkspaceEdit arrives in one of two shapes, and servers pick freely:
//   { changes: { "<uri>": TextEdit[] } }                       — the old one
//   { documentChanges: [ TextDocumentEdit | CreateFile | … ] }  — the new one
// documentChanges wins when both are present (the spec says a client that
// declares documentChanges support must prefer it), and its resource
// operations (create / rename / delete a file) are reported as unsupported
// rather than silently skipped: a rename we ignore leaves a half-applied
// refactor, and the user needs to be told which half.
import { lineStarts, posToOffset } from "./lspMap.js";

/// file:// URI → absolute path. Mirrors from_uri in src-tauri/src/lsp.rs:
/// percent-decoded, and non-file schemes (untitled:, jdt:, …) rejected —
/// there is no path for those, so an edit against one can't be applied.
export function uriToPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  const raw = uri.slice("file://".length);
  try {
    const p = decodeURIComponent(raw);
    return p.startsWith("/") ? p : null;
  } catch {
    return null; // malformed escape — better no edit than an edit on a guess
  }
}

/// One TextEdit → { start, end, newText }, or null when it's not usable.
/// A missing `end` means a pure insertion at `start`.
function normalizeEdit(e) {
  const start = e?.range?.start;
  if (!start || typeof start.line !== "number" || typeof start.character !== "number") {
    return null;
  }
  const end = e.range.end ?? start;
  return {
    start: { line: start.line | 0, character: start.character | 0 },
    end: {
      line: typeof end.line === "number" ? end.line | 0 : start.line | 0,
      character: typeof end.character === "number" ? end.character | 0 : start.character | 0,
    },
    newText: String(e.newText ?? ""),
  };
}

const beforeOrEqual = (a, b) => a.line < b.line || (a.line === b.line && a.character <= b.character);

/// Sort a file's edits into document order and drop any that overlap one
/// already kept. Overlapping edits in a single WorkspaceEdit are malformed per
/// the spec; applying them anyway produces silent corruption, so they're
/// dropped and counted. Ties (two edits at the same position — an insert and a
/// replace, say) keep the first the server listed, which is its intent.
function orderEdits(edits) {
  const sorted = edits
    .map((e, i) => ({ e, i }))
    .sort((a, b) =>
      a.e.start.line - b.e.start.line ||
      a.e.start.character - b.e.start.character ||
      a.i - b.i)
    .map((x) => x.e);
  const kept = [];
  let dropped = 0;
  for (const e of sorted) {
    const prev = kept[kept.length - 1];
    // Touching is fine (prev.end === e.start); strictly crossing it is not.
    if (prev && !beforeOrEqual(prev.end, e.start)) {
      dropped++;
      continue;
    }
    kept.push(e);
  }
  return { edits: kept, dropped };
}

/// A server-pushed `lsp://apply-edit` → { edit, conn }: the WorkspaceEdit,
/// and the machine to apply it on. A host's conch-server names its host as
/// `conn` (null would be this machine), so an edit that arrives after the
/// user switched workspaces lands on the files it was computed against; an
/// edit that names none (the app's own language servers) is the active
/// workspace's, `fallback`.
export function editOrigin(payload, fallback) {
  if (!payload || !("conn" in payload)) return { edit: payload, conn: fallback };
  const { conn, ...edit } = payload;
  return { edit, conn };
}

/// WorkspaceEdit → { files: [{ path, edits }], unsupported: [string], dropped }.
/// `unsupported` holds one human-readable line per thing that can't be applied
/// (a resource operation, a non-file URI) — the caller shows them rather than
/// reporting a clean success over a partial apply.
export function parseWorkspaceEdit(edit) {
  const byPath = new Map();
  const unsupported = [];
  let dropped = 0;

  const add = (uri, edits) => {
    const path = uriToPath(uri);
    if (!path) {
      unsupported.push(`edit to an unsupported location (${uri ?? "no uri"})`);
      return;
    }
    const list = (Array.isArray(edits) ? edits : []).map(normalizeEdit).filter(Boolean);
    if (!list.length) return;
    byPath.set(path, (byPath.get(path) ?? []).concat(list));
  };

  const changes = edit?.documentChanges;
  if (Array.isArray(changes)) {
    for (const c of changes) {
      if (!c) continue;
      if (c.kind) {
        // CreateFile / RenameFile / DeleteFile.
        unsupported.push(`${c.kind} file operation`);
        continue;
      }
      add(c.textDocument?.uri, c.edits);
    }
  } else if (edit?.changes && typeof edit.changes === "object") {
    for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
  }

  const files = [];
  for (const [path, list] of byPath) {
    const ordered = orderEdits(list);
    dropped += ordered.dropped;
    if (ordered.edits.length) files.push({ path, edits: ordered.edits });
  }
  return { files, unsupported, dropped };
}

/// A file's edits resolved against its current text → [{ from, to, insert }]
/// in ascending document order: directly usable as a CodeMirror change spec,
/// and as the input to applyEdits below. Positions are clamped into the
/// document, so an edit computed against a slightly staler text can't land
/// out of range (it may land in the wrong place — see the version check in
/// editor.js, which is what actually guards that).
export function editOffsets(text, edits) {
  const starts = lineStarts(text);
  const len = text.length;
  return edits.map((e) => {
    const from = posToOffset(starts, len, e.start.line, e.start.character);
    const to = Math.max(from, posToOffset(starts, len, e.end.line, e.end.character));
    return { from, to, insert: e.newText };
  });
}

/// Apply ascending, non-overlapping offset edits to a string. Walked back to
/// front so earlier offsets stay valid as later ones are spliced.
export function applyEdits(text, offsets) {
  let out = text;
  for (let i = offsets.length - 1; i >= 0; i--) {
    const { from, to, insert } = offsets[i];
    out = out.slice(0, from) + insert + out.slice(to);
  }
  return out;
}

/// A short "what happened" line for the status bar / toast after an apply.
export function editSummary(files, unsupported, dropped) {
  const n = files.length;
  const parts = [n === 1 ? `1 file changed` : `${n} files changed`];
  if (dropped) parts.push(`${dropped} overlapping edit${dropped === 1 ? "" : "s"} skipped`);
  if (unsupported.length) parts.push(`${unsupported.length} unsupported`);
  return parts.join(" · ");
}
