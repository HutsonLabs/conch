// Links to a terminal line (#25): `conch://pane/<id>?line=<n>`, and across
// devices (docs/mockups/ipad-parity) with where the shell lives and what the
// line says:
//
//   conch://pane/<id>?line=<n>&hash=<h>&prev=<h>&host=<user@host:port>
//     &path=<project>&install=<installId>
//
// `host`, `path` and `install` say which server, which project on it and
// which Conch made the shell (its pane is `hut_<install>_<id>`,
// shellKeys.js sessionName), so another device can open that project and
// watch the window. A shell on the Mac itself has none of them: only that
// Mac can follow its links. `hash` and `prev` are short hashes of the line's
// text and of the line above it. Line numbers are each device's own count of
// what it has drawn (a device that attaches later starts from the
// holder's replay), so on another device the line is found by its text, the number
// only breaking ties; on the device that made the link the number is exact.
//
// `<id>` is the pane's durable key (shellKeys.js mintPaneKey), the same one
// its shell sees as $TERMHUT_PANE_ID. `<n>` is the 1-based absolute line of
// that pane's buffer: counted from the first line the shell ever wrote, so
// it keeps naming the same line while scrollback trims the top away (the
// tracker below counts what was trimmed).
//
// Links are made with `conch://`; `termhut://`, the scheme before the
// rename, is read the same forever (an older build on another device, a
// link saved in a note). Both are registered with the OS.
//
// The OS hands the link to the backend (src-tauri/src/spaces_link.rs, the
// same queue as conch://clone), which raises the main window; the
// frontend (spacesLinkUi.js) finds the pane and terminals.js revealLine
// scrolls to the line and flashes it.
//
// Pure — no DOM, no xterm. bun pins it (ui/test/lineLinks.test.js).
import { isPaneKey } from "./shellKeys.js";

/// Lines past this are not lines anyone wrote (and not a safe integer much
/// further on).
const MAX_LINE = 2 ** 40;

/// The schemes a line link may come in: what this build makes, and the
/// name before the rename (spaces_link.rs SCHEMES).
export const LINK_SCHEME = "conch";
const SCHEMES = new Set(["conch:", "termhut:"]);

const okLine = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_LINE;

const HASH_RE = /^[0-9a-f]{8}$/;
const INSTALL_RE = /^[a-z0-9]{4,24}$/;
// user@host:port as connLabel spells it: a host name, an IPv4 or a bracketed
// IPv6, an optional user and port. Nothing a shell or a URL would trip on.
const HOST_RE = /^(?:[A-Za-z0-9._-]{1,64}@)?(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;
const okPath = (p) => typeof p === "string" && p.startsWith("/") && p.length <= 4096 && !/[\0\n\r]/.test(p);

/// A line's text, hashed for a link: FNV-1a over its UTF-16 units, trailing
/// whitespace dropped (a terminal pads lines with blanks), as 8 hex digits.
export function lineHash(text) {
  const t = String(text ?? "").replace(/\s+$/, "");
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/// The link to `line` of pane `paneId`, or null when either is not one.
/// `where` adds what another device needs: `{ hash, prev, host, path,
/// install }`, each left out when missing or malformed.
export function buildLineLink(paneId, line, where = {}) {
  if (!isPaneKey(paneId) || !okLine(line)) return null;
  const q = new URLSearchParams({ line: String(line) });
  const { hash, prev, host, path, install } = where;
  if (HASH_RE.test(hash ?? "")) q.set("hash", hash);
  if (HASH_RE.test(prev ?? "")) q.set("prev", prev);
  // The three that place the shell travel together, or not at all.
  if (HOST_RE.test(host ?? "") && okPath(path) && INSTALL_RE.test(install ?? "")) {
    q.set("host", host);
    q.set("path", path);
    q.set("install", install);
  }
  return `${LINK_SCHEME}://pane/${paneId}?${q}`;
}

/// `{ pane, line }` from a link, or null for anything that isn't a well-made
/// line link.
export function parseLineLink(raw) {
  if (typeof raw !== "string") return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!SCHEMES.has(url.protocol) || url.host !== "pane") return null;
  const pane = url.pathname.replace(/^\/|\/$/g, "");
  if (!isPaneKey(pane)) return null;
  const spelled = url.searchParams.get("line") ?? "";
  if (!/^\d{1,13}$/.test(spelled)) return null;
  const line = Number(spelled);
  if (!okLine(line)) return null;
  const out = { pane, line };
  const get = (k) => url.searchParams.get(k);
  if (HASH_RE.test(get("hash") ?? "")) out.hash = get("hash");
  if (HASH_RE.test(get("prev") ?? "")) out.prev = get("prev");
  if (HOST_RE.test(get("host") ?? "") && okPath(get("path")) && INSTALL_RE.test(get("install") ?? "")) {
    out.host = get("host");
    out.path = get("path");
    out.install = get("install");
  }
  return out;
}

/// `{ user, host, port }` from a link's `host` (user@host:port), port null
/// when it isn't spelled out.
export function parseLinkHost(spelled) {
  if (!HOST_RE.test(spelled ?? "")) return null;
  const m = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(spelled);
  if (!m) return null;
  return { user: m[1] ?? null, host: m[2].replace(/^\[|\]$/g, ""), port: m[3] ? Number(m[3]) : null };
}

/// Whether saved connection `conn` is the server a link's host names: the
/// same host, and the same user and port where the link says them (22 and
/// none are the same port).
export function sameServer(conn, spelled) {
  const want = parseLinkHost(spelled);
  if (!conn?.host || !want) return false;
  const port = (p) => (p == null || p === 0 ? 22 : Number(p));
  return conn.host === want.host
    && (want.user == null || (conn.user ?? null) === want.user)
    && (want.port == null || port(conn.port) === want.port);
}

/// A connection as a link's host: user@host, and :port when it isn't 22.
export function linkHostOf(conn) {
  if (!conn?.host) return null;
  const host = conn.host.includes(":") ? `[${conn.host}]` : conn.host;
  const port = conn.port && conn.port !== 22 ? `:${conn.port}` : "";
  return `${conn.user ? `${conn.user}@` : ""}${host}${port}`;
}

/// Which of `lines` (a buffer's logical lines, oldest first; index i is
/// line i + 1) a link means: one whose text hashes to `hash` — preferring
/// one whose line above hashes to `prev` — nearest to `line` when `near`
/// (the device that made the link, whose numbers are its own) and the most
/// recent otherwise. Null when no line matches; with no hash, `line` itself.
export function findLinkedLine(lines, { line, hash, prev }, { near = true } = {}) {
  if (!hash) return okLine(line) && line <= lines.length ? line : null;
  let hits = [];
  for (let i = 0; i < lines.length; i++) if (lineHash(lines[i]) === hash) hits.push(i + 1);
  if (prev) {
    const both = hits.filter((n) => n > 1 && lineHash(lines[n - 2]) === prev);
    if (both.length) hits = both;
  }
  if (!hits.length) return null;
  if (!near) return hits.at(-1);
  return hits.reduce((best, n) => (Math.abs(n - line) < Math.abs(best - line) ? n : best));
}

/// The absolute line of buffer row `row` (0-based) once `trimmed` lines have
/// gone off the top.
export function lineAt(row, trimmed) {
  return trimmed + row + 1;
}

/// Where absolute `line` is in a buffer of `length` rows, `rows` of them on
/// screen, with `trimmed` lines gone: its buffer `row`, the viewport `top`
/// that puts it mid-screen, and `clipped` — "trimmed" when the line has
/// scrolled out of the scrollback (shown: the top), "past" when the buffer
/// hasn't got that far (shown: the bottom), else null.
export function resolveLine(line, { trimmed, length, rows }) {
  const last = Math.max(0, length - 1);
  let row = line - 1 - trimmed;
  let clipped = null;
  if (row < 0) {
    row = 0;
    clipped = "trimmed";
  } else if (row > last) {
    row = last;
    clipped = "past";
  }
  const maxTop = Math.max(0, length - rows);
  const top = Math.min(maxTop, Math.max(0, row - Math.floor(rows / 2)));
  return { row, top, clipped };
}

/// Counts the lines scrollback has trimmed off a buffer. xterm says nothing
/// when it trims, but a marker's line moves up with its row: anchored at a
/// known absolute line, the gap between that and where the marker is now is
/// the count. The caller (terminals.js) owns the marker:
///
///   observe(markerLine, rows)  after output: the anchor's current row, -1
///                              once it was trimmed itself, null with none.
///                              True when a fresh anchor is wanted — none,
///                              gone, or within `rows` of the top.
///   anchor(row)                a new marker went on buffer row `row`.
///   reset()                    the buffer was reset (a fresh shell).
export function trimTracker() {
  let abs = null; // the anchor's absolute line, 0-based
  const t = {
    trimmed: 0,
    observe(markerLine, rows = 0) {
      if (abs == null || markerLine == null) return true;
      if (markerLine < 0) {
        // Gone in one burst: at least everything up to it went.
        t.trimmed = Math.max(t.trimmed, abs + 1);
        abs = null;
        return true;
      }
      t.trimmed = Math.max(t.trimmed, abs - markerLine);
      return markerLine < rows;
    },
    anchor(row) {
      abs = t.trimmed + row;
    },
    reset() {
      t.trimmed = 0;
      abs = null;
    },
  };
  return t;
}
