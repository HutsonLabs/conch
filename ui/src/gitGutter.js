// Pure half of the editor's git gutter (#61, redone on the real gutter API):
// `git diff -U0` text for one file → per-line marks on the NEW side, the
// buffer edit that puts one change back, and the debounced refresh queue that
// drops answers for a file the pane has already left. No DOM, no invoke —
// gitGutterUi.js paints marks and talks to the backend; this file decides
// what they are.
//
// Mark shape: { line, kind, from, to, oldLines?, atEnd? }
//   line      the buffer line (1-based) the gutter element sits on
//   kind      "added" | "modified" | "deleted"
//   from, to  the run of new-side lines the change occupies (inclusive); for
//             a deletion it is the empty range before `from` (to = from - 1),
//             which is exactly what revertChange needs to put the lines back
//   oldLines  the removed text (modified / deleted), for the popover
//   atEnd     a deletion after the last line: the buffer has no "line after"
//             to carry the triangle, so it hangs off the bottom of the last
//             line instead of the top of the next
//
// -U0 is what the backend asks git for (tight hunks, no context), but the
// walk handles context lines too: a diff from another source must not paint
// wrong.
import { parseUnifiedDiff } from "./gitHunks.js";

/// `@@ -a[,b] +c[,d] @@[ anything]` → { oldStart, oldCount, newStart, newCount }.
/// A missing count is 1 (git's shorthand for a single-line range).
export function parseHunkHeader(header) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
  if (!m) return null;
  return {
    oldStart: +m[1], oldCount: m[2] == null ? 1 : +m[2],
    newStart: +m[3], newCount: m[4] == null ? 1 : +m[4],
  };
}

/// Marks for the NEW side of a unified diff. `lines` (optional) is the
/// buffer's line count, used only to clamp a deletion after the last line
/// onto that line (atEnd) — the diff alone can't tell where the file ends.
export function marksFromDiff(text, { lines } = {}) {
  const out = [];
  // CRLF checkouts (or a remote git that emits them) — the walk is by line,
  // and the old text must not carry a stray \r into the popover.
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  for (const file of parseUnifiedDiff(src)) {
    for (const hunk of file.hunks) {
      const h = parseHunkHeader(hunk.header);
      if (!h) continue;
      // A hunk with nothing on the new side (`+c,0`) names the line BEFORE
      // the gap; every other hunk names its first new-side line.
      let newLine = h.newCount === 0 ? h.newStart + 1 : h.newStart;
      let dels = []; // pending "-" lines (their text)
      let addFrom = 0, addCount = 0; // pending "+" run
      const flush = () => {
        if (addCount) {
          const run = { from: addFrom, to: addFrom + addCount - 1 };
          for (let n = run.from; n <= run.to; n++) {
            out.push(dels.length
              ? { line: n, kind: "modified", ...run, oldLines: dels }
              : { line: n, kind: "added", ...run });
          }
        } else if (dels.length) {
          // The gap sits before `newLine` (the line after the deletion). Past
          // the end of the buffer there is no such line: hang it off the last.
          const mark = { line: newLine, kind: "deleted", from: newLine, to: newLine - 1, oldLines: dels };
          if (lines != null && newLine > lines) {
            mark.line = Math.max(1, lines);
            mark.atEnd = true;
          }
          out.push(mark);
        }
        dels = [];
        addCount = 0;
      };
      for (const l of hunk.lines) {
        if (l.startsWith("\\")) continue; // "\ No newline at end of file"
        if (l.startsWith("+")) {
          if (!addCount) addFrom = newLine;
          addCount++;
          newLine++;
        } else if (l.startsWith("-")) {
          if (addCount) flush(); // a "+" run then "-" again: two changes
          dels.push(l.slice(1));
        } else {
          flush(); // context
          newLine++;
        }
      }
      flush();
    }
  }
  return out;
}

/// The change that puts one mark's lines back the way the index has them:
/// added → delete the run, modified → replace it with oldLines, deleted →
/// reinsert oldLines before `from` (or after the last line when atEnd). `doc`
/// is a CodeMirror Text (lines / line(n) / length). Null when the buffer has
/// moved on and the run no longer exists.
export function revertChange(mark, doc) {
  const old = mark.oldLines ?? [];
  if (mark.kind === "deleted") {
    if (mark.from > doc.lines) {
      // Nothing follows the gap: append after the last line.
      return { from: doc.length, to: doc.length, insert: "\n" + old.join("\n") };
    }
    const at = doc.line(mark.from).from;
    return { from: at, to: at, insert: old.join("\n") + "\n" };
  }
  if (mark.from < 1 || mark.to > doc.lines || mark.to < mark.from) return null;
  const first = doc.line(mark.from);
  const last = doc.line(mark.to);
  if (old.length) {
    return { from: first.from, to: last.to, insert: old.join("\n") };
  }
  // Removing whole lines: take the newline after the run, or — when the run
  // reaches the last line — the one before it.
  if (mark.to < doc.lines) return { from: first.from, to: doc.line(mark.to + 1).from, insert: "" };
  const from = mark.from > 1 ? doc.line(mark.from - 1).to : 0;
  return { from, to: last.to, insert: "" };
}

/// Refreshes for the file in front, coalesced and race-free:
///   current()      → the descriptor to fetch for ({ path, … }) or null when
///                    nothing should be marked (no file, untracked, clean)
///   fetch(desc)    → Promise<string> the diff text
///   apply(text)    → paint (null = clear)
/// schedule() debounces a burst (status events, the post-save echo) into one
/// fetch; refresh() fetches now. A response is dropped when the pane moved to
/// another path meanwhile, when a newer refresh started, or after clear(). A
/// failed fetch leaves the last-good marks in place — a transient index.lock
/// is not "the file is clean".
export function createRefreshQueue({ current, fetch, apply, debounceMs = 300 }) {
  let token = 0;
  let timer = null;

  async function refresh() {
    const tok = ++token;
    const desc = current();
    if (!desc) return apply(null);
    let text;
    try {
      text = await fetch(desc);
    } catch {
      return;
    }
    if (tok !== token || current()?.path !== desc.path) return;
    apply(text);
  }

  function schedule(ms = debounceMs) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; refresh(); }, ms);
  }

  function clear() {
    token++;
    if (timer) clearTimeout(timer);
    timer = null;
    apply(null);
  }

  return { refresh, schedule, clear };
}
