// Pure attachment-type logic for the chat composer. attachments.js owns the
// DOM side (chips, FileReader plumbing); this module decides how a picked file
// rides the wire and is unit-tested in isolation (ui/test/attachKinds.test.js):
// - images  → base64 `image` content blocks (unsupported raster types are
//             re-encoded to PNG through a canvas in attachments.js),
// - PDFs    → base64 `document` content blocks (the Claude API's PDF shape),
// - text-ish files → inline `text` blocks with a filename header, so the model
//             knows what it's reading without a tool round-trip.
// Anything else is refused up front with a visible toast rather than sent as
// bytes the API would reject.

// The image media types the API accepts as-is (everything else re-encodes).
export const IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

// application/* types that are really text on the wire.
const APP_TEXT_MIMES = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/x-sh",
  "application/x-shellscript",
  "application/sql",
]);

// Extensions treated as text when the browser reports no (or a generic) MIME
// type — file inputs hand over most source files as "" or octet-stream.
const TEXT_EXTS = new Set([
  "txt", "text", "md", "markdown", "rst", "adoc",
  "json", "jsonl", "ndjson", "xml", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "env", "properties", "csv", "tsv", "log", "diff", "patch", "lock",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "svelte",
  "py", "rs", "go", "rb", "java", "kt", "scala", "swift", "m", "mm",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "php", "pl", "lua", "r",
  "sh", "zsh", "bash", "fish", "ps1", "bat",
  "css", "scss", "less", "html", "htm", "sql", "graphql", "proto",
  "gitignore", "gitattributes", "editorconfig", "dockerfile", "makefile",
]);

// Per-kind size caps, checked before anything is read into memory. Images and
// PDFs ride the API's own limits with headroom (base64 inflates ~4/3); text is
// inlined into the prompt as tokens, where half a megabyte is already immense.
export const MAX_ATTACH_BYTES = {
  image: 5 * 1024 * 1024,
  pdf: 20 * 1024 * 1024,
  text: 512 * 1024,
};

// The file-picker accept list, generated from the same tables so the dialog's
// filter and the classifier can't drift apart.
export const FILE_ACCEPT = [
  "image/*",
  "application/pdf",
  "text/*",
  ...[...TEXT_EXTS].map((e) => "." + e),
  ".pdf",
].join(",");

// "Makefile" / "Dockerfile" have no dot; their whole name is the extension.
const extOf = (name) => {
  const n = String(name ?? "").toLowerCase();
  const i = n.lastIndexOf(".");
  return i === -1 ? n : n.slice(i + 1);
};

/// Decide what kind of attachment a file becomes: "image", "pdf", "text",
/// or null for a type the composer refuses (binaries, archives, video…).
export function classifyAttachment(name, mime) {
  const m = String(mime ?? "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  const ext = extOf(name);
  if (m === "application/pdf" || ext === "pdf") return "pdf";
  if (m.startsWith("text/") || APP_TEXT_MIMES.has(m) || TEXT_EXTS.has(ext)) return "text";
  return null;
}

const fmtCap = (bytes) =>
  bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`;

/// The visible-toast message for an over-cap file, or null when it fits.
export function sizeError(kind, name, bytes) {
  const cap = MAX_ATTACH_BYTES[kind];
  if (!cap || !(bytes > cap)) return null;
  return `"${name}" is too large — ${kind} attachments cap at ${fmtCap(cap)}`;
}

// The filename header a text attachment carries, so the model knows which
// file the inlined content came from.
export const textAttachmentBody = (name, text) => `Attached file: ${name}\n\n${text}`;

/// Build the stream-json content blocks for a message with attachments
/// (null for plain text — agent_send takes the bare string then).
/// Attachments keep their pick order, ahead of the typed text.
export function buildBlocks(text, atts) {
  if (!atts.length) return null;
  return [
    ...atts.map((a) => {
      if (a.kind === "image") {
        return { type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } };
      }
      if (a.kind === "pdf") {
        return {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: a.data },
          title: a.name,
        };
      }
      return { type: "text", text: textAttachmentBody(a.name, a.text) };
    }),
    ...(text ? [{ type: "text", text }] : []),
  ];
}
