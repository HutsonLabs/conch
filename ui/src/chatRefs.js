// The pure half of the chat's file links (#7): which strings in a transcript
// are file references, how the extension's own link forms parse, and what a
// relative one resolves against. No DOM and no Tauri, so it unit-tests under
// bun (ui/test/chatLinks.test.js) — the same split pathDetect.js has from
// termLinks.js, and for the same reason.
//
// chatLinks.js is the DOM half: it decorates messages and handles the clicks.
import { detectPaths, normalizePath, homeOf } from "./pathDetect.js";

/// Whether a detected candidate is worth turning into a link in PROSE. The
/// terminal can afford to be generous — a candidate there is verified before
/// it underlines, under the pointer, one line at a time. Here every message is
/// scanned once and decorated eagerly, so the bar is "does this look like a
/// file someone would open": rooted (/…, ./…, ~/…), or ending in a real-looking
/// extension. `src/utils` loses out to `and/or`; that is the trade, and the
/// paths people actually name in review comments have extensions.
export function looksLikeFileRef(path) {
  const p = String(path ?? "");
  if (!p || p.length > 512) return false;
  if (/^(?:~|\.{1,2})?\//.test(p)) return true;
  const base = p.slice(p.lastIndexOf("/") + 1);
  return /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(base);
}

/// Parse a markdown link target into a file reference, or null when it isn't
/// one. Handles the extension's own forms — `path#L42` and `path#L42-L51` —
/// plus the `path:42:5` a model writes when it forgets, and refuses anything
/// with a scheme (http(s), mailto, file://) or a bare in-page anchor.
export function parseFileHref(href) {
  const raw = String(href ?? "").trim();
  if (!raw || raw.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  // `#L42` / `#L42-L51` / `#L42-51` — the second L is optional so the mention
  // form (`#L12-40`) parses too, wherever it turns up.
  const hash = /#L(\d+)(?:-L?(\d+))?$/.exec(raw);
  let path = hash ? raw.slice(0, hash.index) : raw;
  let line = hash ? parseInt(hash[1], 10) : null;
  let endLine = hash?.[2] ? parseInt(hash[2], 10) : null;
  let col = null;
  if (!hash) {
    const suffix = /:(\d+)(?::(\d+))?$/.exec(path);
    if (suffix) {
      path = path.slice(0, suffix.index);
      line = parseInt(suffix[1], 10);
      col = suffix[2] ? parseInt(suffix[2], 10) : null;
    }
  }
  path = path.replace(/\/+$/, ""); // a folder link ("src/utils/") is not a file
  if (!path || !looksLikeFileRef(path)) return null;
  return { path, line, col, endLine };
}

/// Absolute paths to try for a reference, most likely first. Relative ones
/// resolve against the workspace root — the same root the composer's @-mention
/// search resolves against (claude.js), which is the root the CLI itself is
/// rooted at, so a path the model printed relative resolves the way the model
/// meant it. Returns [] when there is nothing to anchor a relative path to.
export function pathCandidates(path, root) {
  const p = String(path ?? "");
  if (!p) return [];
  if (p.startsWith("/")) return [normalizePath(p)];
  if (p.startsWith("~/") || p === "~") {
    const home = homeOf(root);
    return home ? [normalizePath(home + p.slice(1))] : [];
  }
  return root ? [normalizePath(`${root}/${p}`)] : [];
}

/// The file a tool row points at, from the datasets stream.js already stamps.
/// `path` (edit tools) is authoritative; otherwise the row's hint is the tool's
/// most descriptive input, which for the file tools IS the file — and for
/// everything else (a Bash command, a grep pattern) must not be treated as one,
/// hence the tool allow-list rather than "does the hint look like a path".
export function toolRunRef({ tool = "", path = "", hint = "" } = {}) {
  if (path) return { path, line: null, col: null };
  if (!/^(Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit)$/.test(String(tool).trim())) {
    return null;
  }
  const h = String(hint ?? "").trim();
  return h && looksLikeFileRef(h) ? { path: h, line: null, col: null } : null;
}

/// Prose candidates worth linking, in text order: pathDetect's matcher, minus
/// the ones that only look like paths to a compiler.
export function proseRefs(text) {
  return detectPaths(text).filter((c) => looksLikeFileRef(c.path));
}

