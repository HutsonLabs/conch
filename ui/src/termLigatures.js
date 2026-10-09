// Font ligatures in the terminal. xterm draws every cell on its own, so a
// font's `=>` or `!=` ligature never forms on its own: the renderer has to be
// told which cells to shape as one run. That is what a character joiner is
// (term.registerCharacterJoiner) — given a row's text, the [start, end)
// ranges to draw as single strings, which the browser then shapes with the
// font's own ligatures. The WebGL renderer and the DOM fallback both honour it.
//
// @xterm/addon-ligatures would read the font file's ligature table to find the
// sequences; it needs the font's bytes, which a webview can't get for an
// installed family. The sequences below are the ones programming fonts share
// (Maple Mono, the default, has them all), and a run of operator characters
// is joined only when the whole run is one of them — `=====` under a heading
// stays five equals signs, not a ligature and a leftover pair. A font without
// a given ligature draws the joined run exactly as it would draw the cells.

export const LIGATURES = [
  "->", "=>", "<-", "<=", ">=", "==", "!=", "===", "!==", "=/=",
  "<=>", "<->", "-->", "<--", "==>", "<==", "->>", "<<-", ">->", "<-<", "=>>", "<<=", ">>=",
  "&&", "||", "::", ":::", ":=", "=:", "::=", "..", "...", "..=", "..<", "?.", "??", "?:",
  "++", "+++", "//", "///", "/*", "*/", "/**", "|>", "<|", "<|>", "||>", "<||",
  ">>", "<<", ">>>", "<<<", "</", "/>", "</>", "<!--", "<>", "~>", "<~", "~~", "~=", "=~",
  "!!", "%%", "^=", "|=", "&=", "+=", "-=", "*=", "/=", "**",
];

const SET = new Set(LIGATURES);
// Every character any sequence above uses: the runs the joiner considers.
const RUN = /[-=<>!&|:.?+/*~%^]+/g;

/// The [start, end) ranges of `text` to draw joined.
export function ligatureRanges(text) {
  const out = [];
  if (!text) return out;
  for (const m of text.matchAll(RUN)) {
    if (m[0].length > 1 && SET.has(m[0])) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/// Turn ligatures on or off for one xterm. Idempotent; the joiner id lives on
/// `holder` (the pane) so a later call can take it back off.
export function setLigatures(term, holder, on) {
  if (on && holder.ligJoiner == null) {
    try {
      holder.ligJoiner = term.registerCharacterJoiner(ligatureRanges);
    } catch {
      holder.ligJoiner = null; // a renderer without joiners draws cells, as before
    }
  } else if (!on && holder.ligJoiner != null) {
    try {
      term.deregisterCharacterJoiner(holder.ligJoiner);
    } catch {
      // the terminal is mid-teardown; nothing left to draw
    }
    holder.ligJoiner = null;
  } else return;
  try {
    term.refresh(0, term.rows - 1);
  } catch {
    // not opened yet: the first render draws with the joiner already in
  }
}
