// Which markdown files read as prose, and which syntax tree nodes are the
// syntax itself rather than the writing (#3).
//
// Both decisions are pure and both are easy to get subtly wrong — a missing
// node name leaves one marker at full contrast while its neighbours recede,
// which looks like a rendering bug rather than a style. So they're pinned
// here, and editor.js only does the CodeMirror wiring.
import { test, expect } from "bun:test";
import { isSyntaxMark, usesProseFont } from "../src/mdStyle.js";

test("markdown documents read in the interface face", () => {
  expect(usesProseFont("README.md")).toBe(true);
  expect(usesProseFont("/docs/spec.markdown")).toBe(true);
  expect(usesProseFont("guide.mdx")).toBe(true);
  expect(usesProseFont("NOTES.MD")).toBe(true);
});

test("code and plain text keep the mono face", () => {
  // The grid matters in all of these; proportional would break alignment.
  expect(usesProseFont("main.rs")).toBe(false);
  expect(usesProseFont("editor.js")).toBe(false);
  expect(usesProseFont("notes.txt")).toBe(false);
  expect(usesProseFont("Makefile")).toBe(false);
  expect(usesProseFont("")).toBe(false);
  expect(usesProseFont(null)).toBe(false);
  // ".md" as a whole filename is a dotfile, not a markdown document.
  expect(usesProseFont(".md")).toBe(false);
});

test("every punctuation-bearing markdown node counts as syntax", () => {
  // The names are @lezer/markdown's own, GFM extensions included.
  for (const n of [
    "HeaderMark", "QuoteMark", "ListMark", "EmphasisMark", "StrikethroughMark",
    "CodeMark", "LinkMark", "TaskMarker", "HorizontalRule", "TableDelimiter",
  ]) {
    expect(isSyntaxMark(n)).toBe(true);
  }
});

test("the writing itself is never dimmed", () => {
  for (const n of [
    "Paragraph", "ATXHeading1", "Emphasis", "StrongEmphasis", "InlineCode",
    "CodeText", "URL", "LinkLabel", "Document", "Table", "TableCell",
  ]) {
    expect(isSyntaxMark(n)).toBe(false);
  }
  expect(isSyntaxMark("")).toBe(false);
  expect(isSyntaxMark(undefined)).toBe(false);
});

test("a fence's language tag stays legible", () => {
  // ```rust is information, not punctuation — dimming it would hide which
  // grammar a block is highlighted with.
  expect(isSyntaxMark("CodeInfo")).toBe(false);
});
