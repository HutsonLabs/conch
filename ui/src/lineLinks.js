// Links to a terminal line (#25): `termhut://pane/<id>?line=<n>`.
//
// `<id>` is the pane's durable key (shellKeys.js mintPaneKey), the same one
// its shell sees as $TERMHUT_PANE_ID. `<n>` is the 1-based absolute line of
// that pane's buffer: counted from the first line the shell ever wrote, so
// it keeps naming the same line while scrollback trims the top away (the
// tracker below counts what was trimmed).
//
// The OS hands the link to the backend (src-tauri/src/spaces_link.rs, the
// same queue as termhut://clone), which raises the main window; the
// frontend (spacesLinkUi.js) finds the pane and terminals.js revealLine
// scrolls to the line and flashes it.
//
// Pure — no DOM, no xterm. bun pins it (ui/test/lineLinks.test.js).
import { isPaneKey } from "./shellKeys.js";

/// Lines past this are not lines anyone wrote (and not a safe integer much
/// further on).
const MAX_LINE = 2 ** 40;

const okLine = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_LINE;

/// The link to `line` of pane `paneId`, or null when either is not one.
export function buildLineLink(paneId, line) {
  if (!isPaneKey(paneId) || !okLine(line)) return null;
  return `termhut://pane/${paneId}?line=${line}`;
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
  if (url.protocol !== "termhut:" || url.host !== "pane") return null;
  const pane = url.pathname.replace(/^\/|\/$/g, "");
  if (!isPaneKey(pane)) return null;
  const spelled = url.searchParams.get("line") ?? "";
  if (!/^\d{1,13}$/.test(spelled)) return null;
  const line = Number(spelled);
  return okLine(line) ? { pane, line } : null;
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
