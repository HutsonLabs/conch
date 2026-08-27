// Pure-logic tests for the ⌘⇧F project search (ui/src/projectSearch.js):
// query → content_search args, flat matches → per-file groups, cap messaging,
// and the highlight segmenting the panel renders match lines from.
import { test, expect } from "bun:test";
import {
  searchArgs,
  groupResults,
  capMessage,
  highlightSegments,
  MATCH_CAP,
  replaceInText, replacePlan, replaceSummary,
} from "../src/projectSearch.js";

// --- searchArgs ------------------------------------------------------------

test("searchArgs defaults every toggle off and passes root/query/conn through", () => {
  const conn = { host: "h1" };
  expect(searchArgs("/repo", "needle", {}, conn)).toEqual({
    root: "/repo",
    query: "needle",
    isRegex: false,
    caseSensitive: false,
    wholeWord: false,
    conn,
  });
});

test("searchArgs maps the three toggles onto the command's flag names", () => {
  const args = searchArgs("/repo", "q", { regex: true, caseSensitive: true, wholeWord: true });
  expect(args.isRegex).toBe(true);
  expect(args.caseSensitive).toBe(true);
  expect(args.wholeWord).toBe(true);
  expect(args.conn).toBeUndefined();
});

test("searchArgs coerces truthy/falsy toggle values to booleans", () => {
  const args = searchArgs("/repo", "q", { regex: 1, caseSensitive: undefined });
  expect(args.isRegex).toBe(true);
  expect(args.caseSensitive).toBe(false);
});

// --- groupResults ----------------------------------------------------------

const m = (path, lineNumber, lineText = "x") => ({ path, lineNumber, lineText, ranges: [] });

test("groupResults folds contiguous same-file matches into one group", () => {
  const groups = groupResults([m("a.js", 1), m("a.js", 9), m("b/c.js", 3)]);
  expect(groups.map((g) => g.path)).toEqual(["a.js", "b/c.js"]);
  expect(groups[0].matches.map((x) => x.lineNumber)).toEqual([1, 9]);
  expect(groups[1].matches.map((x) => x.lineNumber)).toEqual([3]);
});

test("groupResults tags each match with its flat index, in arrival order", () => {
  const groups = groupResults([m("a", 1), m("a", 2), m("b", 1), m("b", 2)]);
  expect(groups.flatMap((g) => g.matches.map((x) => x.index))).toEqual([0, 1, 2, 3]);
});

test("groupResults of nothing is nothing", () => {
  expect(groupResults([])).toEqual([]);
});

test("groupResults preserves walk order and does not merge a revisited path", () => {
  // The backend emits a file's matches contiguously; if a path ever recurred
  // the flat selection order must still match the rendered order.
  const groups = groupResults([m("a", 1), m("b", 1), m("a", 5)]);
  expect(groups.map((g) => g.path)).toEqual(["a", "b", "a"]);
  expect(groups[2].matches[0].index).toBe(2);
});

// --- capMessage ------------------------------------------------------------

test("capMessage counts, pluralized", () => {
  expect(capMessage(0, false)).toBe("no matches");
  expect(capMessage(1, false)).toBe("1 match");
  expect(capMessage(41, false)).toBe("41 matches");
});

test("capMessage says 'first N' when the backend truncated", () => {
  expect(capMessage(MATCH_CAP, true)).toBe(
    `showing the first ${MATCH_CAP} matches — narrow the query`,
  );
});

test("capMessage is silent before any query has run", () => {
  expect(capMessage(0, false, false)).toBe("");
});

// --- highlightSegments -----------------------------------------------------

test("highlightSegments alternates plain and hit runs", () => {
  expect(highlightSegments("foo bar foo", [[0, 3], [8, 11]])).toEqual([
    { text: "foo", hit: true },
    { text: " bar ", hit: false },
    { text: "foo", hit: true },
  ]);
});

test("highlightSegments keeps leading and trailing plain text", () => {
  expect(highlightSegments("a needle z", [[2, 8]])).toEqual([
    { text: "a ", hit: false },
    { text: "needle", hit: true },
    { text: " z", hit: false },
  ]);
});

test("highlightSegments with no ranges is one plain run", () => {
  expect(highlightSegments("plain", [])).toEqual([{ text: "plain", hit: false }]);
  expect(highlightSegments("plain", undefined)).toEqual([{ text: "plain", hit: false }]);
});

test("highlightSegments drops out-of-bounds, empty and overlapping ranges", () => {
  // [3,3] is empty, [2,4] overlaps the first hit, [4,99] runs past the end —
  // all dropped; the surviving text still reads back exactly.
  const segs = highlightSegments("abcde", [[0, 3], [3, 3], [2, 4], [4, 99]]);
  expect(segs).toEqual([
    { text: "abc", hit: true },
    { text: "de", hit: false },
  ]);
  expect(segs.map((s) => s.text).join("")).toBe("abcde");
});

// --- Replace (#8) ----------------------------------------------------------
//
// The search backend reports matches as (lineNumber, lineText, ranges). Replace
// turns those back into a rewritten file, and the whole risk lives in one
// place: the file may have changed between the search and the apply. So every
// line is checked against the text the search actually matched, and a line
// that no longer looks like that is skipped rather than rewritten at stale
// offsets — which is how a replace silently corrupts a file.

const edit = (lineNumber, lineText, ranges) => ({ lineNumber, lineText, ranges });

test("ranges on a line are replaced, right to left", () => {
  const text = "let foo = foo + 1;\n";
  const out = replaceInText(text, [edit(1, "let foo = foo + 1;", [[4, 7], [10, 13]])], "bar");
  expect(out.text).toBe("let bar = bar + 1;\n");
  expect(out.applied).toBe(2);
  expect(out.skipped).toBe(0);
});

test("replacements of a different length don't disturb later lines", () => {
  const text = "aaa\nbbb\nccc\n";
  const out = replaceInText(text, [
    edit(1, "aaa", [[0, 3]]),
    edit(3, "ccc", [[0, 3]]),
  ], "z");
  expect(out.text).toBe("z\nbbb\nz\n");
  expect(out.applied).toBe(2);
});

test("a line that changed since the search is skipped, not rewritten", () => {
  // The offsets would still be "in bounds" here — that's exactly why the
  // bounds check alone is not enough.
  const text = "something else entirely\n";
  const out = replaceInText(text, [edit(1, "let foo = 1;", [[4, 7]])], "bar");
  expect(out.text).toBe(text);
  expect(out.applied).toBe(0);
  expect(out.skipped).toBe(1);
});

test("a line number past the end of the file is skipped", () => {
  const text = "one\n";
  const out = replaceInText(text, [edit(9, "one", [[0, 3]])], "x");
  expect(out.text).toBe(text);
  expect(out.skipped).toBe(1);
});

test("CRLF files keep their line endings", () => {
  const text = "let foo = 1;\r\nnext\r\n";
  const out = replaceInText(text, [edit(1, "let foo = 1;", [[4, 7]])], "bar");
  expect(out.text).toBe("let bar = 1;\r\nnext\r\n");
  expect(out.applied).toBe(1);
});

test("a file with no trailing newline keeps not having one", () => {
  const out = replaceInText("foo", [edit(1, "foo", [[0, 3]])], "bar");
  expect(out.text).toBe("bar");
});

test("an empty replacement deletes the match", () => {
  const out = replaceInText("keep foo end", [edit(1, "keep foo end", [[5, 8]])], "");
  expect(out.text).toBe("keep  end");
  expect(out.applied).toBe(1);
});

test("malformed or overlapping ranges are dropped rather than smeared", () => {
  const line = "abcdef";
  // Out of bounds, inverted, and overlapping a range already taken.
  const out = replaceInText("abcdef\n", [edit(1, line, [[0, 2], [1, 3], [4, 99], [3, 2]])], "X");
  expect(out.text).toBe("Xcdef\n");
  expect(out.applied).toBe(1);
});

test("nothing to do is not an error", () => {
  const out = replaceInText("abc\n", [], "x");
  expect(out.text).toBe("abc\n");
  expect(out.applied).toBe(0);
  expect(out.skipped).toBe(0);
});

// --- Grouping matches into a per-file plan ---------------------------------

test("a plan carries one entry per file, with its lines in order", () => {
  const plan = replacePlan([
    { path: "a.js", lineNumber: 2, lineText: "x", ranges: [[0, 1]] },
    { path: "a.js", lineNumber: 5, lineText: "y", ranges: [[0, 1]] },
    { path: "b.js", lineNumber: 1, lineText: "z", ranges: [[0, 1]] },
  ]);
  expect(plan).toHaveLength(2);
  expect(plan[0].path).toBe("a.js");
  expect(plan[0].edits.map((e) => e.lineNumber)).toEqual([2, 5]);
  expect(plan[1].path).toBe("b.js");
});

test("two matches on one line become one edit carrying both ranges", () => {
  // The backend reports a line once with every range on it; the plan must not
  // invent a second edit for the same line, which would double-apply it.
  const plan = replacePlan([
    { path: "a.js", lineNumber: 3, lineText: "foo foo", ranges: [[0, 3], [4, 7]] },
  ]);
  expect(plan[0].edits).toHaveLength(1);
  expect(plan[0].edits[0].ranges).toEqual([[0, 3], [4, 7]]);
});

test("the replace summary counts files and matches, and admits what it skipped", () => {
  expect(replaceSummary(2, 7, 0)).toBe("replaced 7 matches in 2 files");
  expect(replaceSummary(1, 1, 0)).toBe("replaced 1 match in 1 file");
  expect(replaceSummary(1, 3, 2)).toBe("replaced 3 matches in 1 file — 2 skipped (the file changed)");
  expect(replaceSummary(0, 0, 0)).toBe("nothing to replace");
});
