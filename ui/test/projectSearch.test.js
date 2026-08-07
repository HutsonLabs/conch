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
