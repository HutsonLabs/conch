// Markdown typography: which files read as prose, and which syntax-tree nodes
// are punctuation rather than writing.
//
// Two small decisions, kept out of editor.js because they're the whole of what
// can be wrong here and none of it needs CodeMirror to check. The wiring —
// a font Compartment reconfigured per document, and a StateField that marks
// the punctuation — lives in editor.js against these two predicates.
//
// Why a proportional face at all: a markdown file is prose, and prose set in a
// terminal grid reads like a config file. Why only *prose*: the grid still
// matters inside fences, inline code and GFM tables, so those keep the mono
// face in CSS (.cm-md-codeblock, .cm-md-inlinecode, .cm-md-table) — the font
// switch is per document, and the exceptions are per element.

/// Extensions whose content is writing. Kept narrow on purpose: .txt is not
/// markdown and is very often a log or a fixture, where columns line up.
const PROSE_EXTS = new Set(["md", "markdown", "mdx"]);

const extOf = (path) => {
  const base = String(path ?? "").split(/[\\/]/).pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  // dot > 0, so ".md" is a dotfile named "md" rather than a markdown document.
  return dot > 0 ? base.slice(dot + 1) : "";
};

/// True when `path` should be set in the interface face instead of the mono one.
export const usesProseFont = (path) => PROSE_EXTS.has(extOf(path));

/// @lezer/markdown's names for the characters that *are* the markup: the #s,
/// the bullets, the emphasis asterisks, the backticks, the brackets and pipes.
/// Everything else in the tree is content and keeps its full contrast.
///
/// HorizontalRule is here as a whole node because the node is nothing but its
/// dashes. CodeInfo is deliberately absent — a fence's language tag tells you
/// which grammar highlighted the block, which is information worth reading.
///
/// ListMark and TaskMarker are deliberately *not* here. A bullet or a `[x]`
/// isn't punctuation wrapping a sentence — it is what says "this is a list",
/// and it is the thing your eye finds when skimming one. editor.js gives both
/// a colour and a fixed-width box of their own (.cm-md-listmark,
/// .cm-md-taskmark) instead, so dimming them here would only fight it.
const MARKS = new Set([
  "HeaderMark",
  "QuoteMark",
  "EmphasisMark",
  "StrikethroughMark",
  "CodeMark",
  "LinkMark",
  "HorizontalRule",
  "TableDelimiter",
]);

export const isSyntaxMark = (name) => MARKS.has(name);
