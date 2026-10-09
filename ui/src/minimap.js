// The editor minimap — the pure half: which document lines the strip shows,
// where the viewport box sits on it, which line a click lands on, and each
// line's ink. minimapUi.js draws it; ui/test/minimap.test.js pins this.
//
// The strip is a fixed `LINE_PX` per document line, like VS Code's and Zed's.
// A file that fits is drawn whole from the top. A longer one scrolls the strip
// with the editor, in proportion, so the top of the file and the bottom are
// both reachable and the box never leaves the strip.

export const WIDTH_PX = 72; // the strip's width, CSS px
export const LINE_PX = 2; // one document line
export const CHAR_PX = 0.6; // one column of text
export const PAD_PX = 6; // left inset for the ink (the change bars sit in it)

/// The strip's layout for a strip `height` px tall over a document of `lines`
/// lines whose scroller is at `scrollTop` of `scrollHeight` (`clientHeight`
/// on screen). Returns
///   first    the first document line drawn (1-based)
///   offset   px the strip is scrolled by (first line's top is at -offset % LINE_PX)
///   box      { top, height } of the viewport box, in strip px
export function layout({ lines, height, scrollTop, scrollHeight, clientHeight }) {
  const total = lines * LINE_PX;
  const range = Math.max(0, scrollHeight - clientHeight);
  const frac = range > 0 ? Math.min(1, Math.max(0, scrollTop / range)) : 0;
  const offset = total > height ? frac * (total - height) : 0;
  const scale = scrollHeight > 0 ? total / scrollHeight : 0;
  const boxH = Math.max(LINE_PX * 2, Math.min(height, clientHeight * scale));
  const boxTop = scrollTop * scale - offset;
  return {
    first: Math.floor(offset / LINE_PX) + 1,
    offset,
    box: { top: Math.max(0, Math.min(height - boxH, boxTop)), height: boxH },
  };
}

/// The document line under strip y `y` (px from its top), clamped to the doc.
export function lineAtY(y, { offset }, lines) {
  return Math.min(lines, Math.max(1, Math.floor((y + offset) / LINE_PX) + 1));
}

/// The scrollTop that centers document line `line` (1-based) in the editor,
/// given the line's top px in the document (`lineTop`) — clamped.
export function scrollFor({ lineTop, clientHeight, scrollHeight }) {
  return Math.max(0, Math.min(scrollHeight - clientHeight, lineTop - clientHeight / 2));
}

/// The ink of one line: [startCol, endCol) runs of non-space characters,
/// tabs expanded to `tabSize`, nothing past `maxCols` (the strip's width).
export function inkRuns(text, tabSize = 4, maxCols = Math.floor((WIDTH_PX - PAD_PX) / CHAR_PX)) {
  const out = [];
  let col = 0;
  let start = -1;
  for (let i = 0; i < text.length && col < maxCols; i++) {
    const c = text[i];
    const space = c === " " || c === "\t";
    if (space && start >= 0) {
      out.push([start, col]);
      start = -1;
    } else if (!space && start < 0) start = col;
    col = c === "\t" ? col + tabSize - (col % tabSize) : col + 1;
  }
  if (start >= 0) out.push([start, Math.min(col, maxCols)]);
  return out;
}
