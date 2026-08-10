// Which lines sticky scroll pins above the buffer. Pure logic — no DOM, no
// CodeMirror — so ui/test/stickyScroll.test.js can pin it; stickyUi.js paints
// the result.
//
// The rule is indentation, not the syntax tree. That sounds like the weaker
// choice and isn't: the tree gives precise nodes only for the ~15 languages
// with a real Lezer grammar in the vendored bundle, while the other ~130
// arrive through StreamLanguage and parse to an essentially flat tree — sticky
// scroll would silently do nothing in a shell script or a TOML file. Indent
// depth is what every one of those has in common, and it's what the reader is
// already using to understand the nesting. It also handles the multi-line
// signature case (`function f(\n  a,\n) {`) the way you want for free: the
// header is the line the declaration starts on.
//
// Two things the naive walk gets wrong, both handled below: a line that only
// closes a block belongs to the block it closes, not the one containing it,
// and a continuation line (an argument in a multi-line call) is not a header.

/// Visual indent width of a line, tabs expanded to the next tab stop. Returns
/// null for a blank (or whitespace-only) line — those have no indent to
/// compare, they're just vertical space inside whatever block they sit in.
export function indentWidth(text, tabSize = 2) {
  let w = 0;
  for (const ch of text) {
    if (ch === " ") w++;
    else if (ch === "\t") w += tabSize - (w % tabSize);
    else return w;
  }
  return null; // ran off the end: nothing but whitespace
}

/// True when a line closes a block rather than opening one — it starts with
/// closing punctuation, or it's an `end`-ish keyword. Pinning `}` above the
/// code tells the reader nothing.
///
/// "Starts with" is the test, not "consists only of": `} else {` and `) {`
/// both close something before they open anything, and in both cases the line
/// a reader wants pinned is the one that opened the construct being closed —
/// which sits at the same indent, not a shallower one.
export function isCloser(text) {
  const t = text.trim();
  if (!t) return false; // blank: indentWidth already filters these out
  if (/^[)\]}>,;:]/.test(t)) return true;
  return /^(end|fi|done|esac)\b/.test(t);
}

/// The lines to pin above `topLine`, outermost first, as 0-based line numbers.
///
/// `lineText(n)` returns the text of 0-based line n (undefined out of range).
/// The walk goes up from the top visible line, keeping each line that is
/// non-blank, not a closer, and indented strictly less than everything kept so
/// far — that sequence is exactly the chain of enclosing block headers. It
/// stops at column 0 (nothing can enclose a top-level line) or after
/// `maxScan` lines, so a pathological file can't turn a scroll into a
/// full-document walk.
///
/// When the chain is deeper than `maxDepth`, the innermost headers are
/// dropped: the outer ones ("which class / which function am I in") are the
/// context that's actually scrolled off, and the inner ones are usually still
/// a line or two above the fold.
export function stickyLines(lineText, topLine, opts = {}) {
  const { maxDepth = 4, tabSize = 2, maxScan = 2000 } = opts;
  if (maxDepth <= 0 || topLine <= 0) return [];

  // Indent to measure against. A blank top line has none of its own, so the
  // next non-blank line below stands in for it — scrolling through the gap
  // between two functions shouldn't drop the header of the one you're in.
  let ref = null;
  for (let n = topLine; n < topLine + 50; n++) {
    const t = lineText(n);
    if (t === undefined) break;
    ref = indentWidth(t, tabSize);
    if (ref !== null) break;
  }
  if (ref === null) return [];

  const found = [];
  const stop = Math.max(0, topLine - maxScan);
  for (let n = topLine - 1; n >= stop; n--) {
    const text = lineText(n);
    if (text === undefined) break;
    const w = indentWidth(text, tabSize);
    if (w === null || w >= ref) continue; // blank, or not an enclosing level
    if (isCloser(text)) {
      // Not a header — but the line that *opened* what this closes is a
      // candidate, and an opener sits at its closer's own indent, not deeper
      // in. `w + 1` is what admits it on a later pass: it's the multi-line
      // signature case, where `) {` at column 0 is closing `function wide(`
      // at column 0.
      ref = w + 1;
      continue;
    }
    found.push(n);
    ref = w;
    if (w === 0) break; // top level reached; nothing encloses it
  }

  found.reverse(); // walked bottom-up, painted top-down
  return found.slice(0, maxDepth);
}
