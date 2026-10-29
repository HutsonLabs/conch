// Pins "Search All Terminals" (ui/src/termSearch.js): every open shell's
// scrollback read through a fake xterm buffer, wrapped rows joined into their
// logical line, the find bar's toggles, the cap on what's listed, results
// grouped by tab, and what choosing a result navigates to.
import { test, expect } from "bun:test";
import {
  bufferRows, searchTerminals, navTarget, clipPreview, resultLabel, MAX_RESULTS,
} from "../src/termSearch.js";

// A fake xterm: just the slice of `term.buffer.active` the search reads.
// Rows are strings, or { text, wrapped } for a soft-wrapped continuation.
// Each row is padded to `cols` the way xterm's own cells are, so a trimmed
// and an untrimmed read differ the way they really do.
function fakeTerm(rows, cols = 20) {
  const lines = rows.map((r) => (typeof r === "string" ? { text: r, wrapped: false } : r));
  return {
    cols,
    buffer: {
      active: {
        length: lines.length,
        getLine: (i) => {
          const l = lines[i];
          if (!l) return undefined;
          const cells = l.text.padEnd(cols, " ");
          return { isWrapped: l.wrapped, translateToString: (trim) => (trim ? cells.trimEnd() : cells) };
        },
      },
    },
  };
}

const tab = (key, title, extra = {}) => ({ key, title, live: true, anchorId: null, ...extra });

// ---- bufferRows ----------------------------------------------------------

test("reads every row of the active buffer, wrapped flag included", () => {
  const rows = bufferRows(fakeTerm(["one", "two", { text: "more", wrapped: true }]));
  expect(rows.map((r) => [r.text.trimEnd(), r.wrapped])).toEqual([["one", false], ["two", false], ["more", true]]);
});

test("a row that wraps keeps its trailing cells, so the join is exact", () => {
  // "hello " fills the row up to a space; the continuation is "world".
  const rows = bufferRows(fakeTerm(["hello", { text: "world", wrapped: true }], 6));
  expect(rows[0].text).toBe("hello ");
  expect(rows[1].text).toBe("world");
});

test("a disposed or bufferless terminal reads as null, never a throw", () => {
  expect(bufferRows(null)).toBeNull();
  expect(bufferRows({})).toBeNull();
  const dead = { buffer: { get active() { throw new Error("disposed"); } } };
  expect(bufferRows(dead)).toBeNull();
});

// ---- searchTerminals -----------------------------------------------------

test("wrapped rows are joined, so a match across the wrap is found once on its first row", () => {
  const term = fakeTerm(["$ ls", "a long li", { text: "ne wrapped", wrapped: true }, "done"], 9);
  const r = searchTerminals([{ tab: tab("t1", "zsh"), termId: "p1", title: "zsh", term }], "line wrapped");
  expect(r.count).toBe(1);
  const [m] = r.groups[0].matches;
  expect(m.row).toBe(1);
  expect(m.text).toBe("a long line wrapped");
  expect(m.hits).toEqual([[7, 19]]);
});

test("literal by default, case-insensitive; caseSensitive narrows it", () => {
  const term = fakeTerm(["Error: one", "error: two", "fine"]);
  const src = [{ tab: tab("t1", "zsh"), termId: "p1", title: "zsh", term }];
  expect(searchTerminals(src, "error").count).toBe(2);
  expect(searchTerminals(src, "error", { caseSensitive: true }).count).toBe(1);
  expect(searchTerminals(src, "e.r").count).toBe(0); // literal: the dot is a dot
});

test("regex and whole word are the find bar's", () => {
  const term = fakeTerm(["build 12 ok", "build 7 failed", "rebuild 3"]);
  const src = [{ tab: tab("t1", "zsh"), termId: "p1", title: "zsh", term }];
  expect(searchTerminals(src, "build \\d+ ok", { regex: true }).count).toBe(1);
  expect(searchTerminals(src, "build", { wholeWord: true }).count).toBe(2);
});

test("a bad regex is an error, not a throw, and matches nothing", () => {
  const src = [{ tab: tab("t1", "zsh"), termId: "p1", title: "zsh", term: fakeTerm(["x"]) }];
  const r = searchTerminals(src, "([", { regex: true });
  expect(r.error).toBeTruthy();
  expect(r.groups).toEqual([]);
});

test("an empty query matches nothing", () => {
  const src = [{ tab: tab("t1", "zsh"), termId: "p1", title: "zsh", term: fakeTerm(["x"]) }];
  expect(searchTerminals(src, "")).toMatchObject({ groups: [], count: 0, capped: false, error: null });
});

test("results group by tab, in tab order, splits of one tab together", () => {
  const src = [
    { tab: tab("t1", "server"), termId: "a", title: "npm run dev", term: fakeTerm(["GET /api 500"]) },
    { tab: tab("t2", "tests"), termId: "b", title: "bun test", term: fakeTerm(["500 tests", "nothing"]) },
    { tab: tab("t1", "server"), termId: "c", title: "logs", term: fakeTerm(["status 500"]) },
    { tab: tab("t3", "idle"), termId: "d", title: "zsh", term: fakeTerm(["nothing here"]) },
  ];
  const r = searchTerminals(src, "500");
  expect(r.groups.map((g) => [g.key, g.title, g.matches.map((m) => m.termId)])).toEqual([
    ["t1", "server", ["a", "c"]],
    ["t2", "tests", ["b"]],
  ]);
  expect(r.count).toBe(3);
  // Flat ↑/↓ order, carried on each match.
  expect(r.groups.flatMap((g) => g.matches.map((m) => m.index))).toEqual([0, 1, 2]);
  expect(r.groups[0].matches[1].pane).toBe("logs");
});

test("disposed shells are skipped; parked ones with a buffer are searched", () => {
  const src = [
    { tab: tab("t1", "gone"), termId: "a", title: "x", term: null },
    { tab: tab("t2", "parked", { live: false, anchorId: "proj-b", project: "b" }), termId: "b", title: "x",
      term: fakeTerm(["needle"]) },
  ];
  const r = searchTerminals(src, "needle");
  expect(r.groups).toHaveLength(1);
  expect(r.groups[0]).toMatchObject({ key: "t2", live: false, anchorId: "proj-b", project: "b" });
});

test("the cap stops listing but keeps counting, across every terminal", () => {
  const many = Array.from({ length: 30 }, (_, i) => `hit ${i}`);
  const src = [
    { tab: tab("t1", "a"), termId: "a", title: "a", term: fakeTerm(many) },
    { tab: tab("t2", "b"), termId: "b", title: "b", term: fakeTerm(many) },
  ];
  const r = searchTerminals(src, "hit", { max: 40 });
  expect(r.count).toBe(60);
  expect(r.shown).toBe(40);
  expect(r.capped).toBe(true);
  expect(r.groups[1].matches).toHaveLength(10);
  expect(MAX_RESULTS).toBeGreaterThan(0);
});

// ---- navTarget -----------------------------------------------------------

test("a result navigates to its shell, a few rows of context above, the hit selected", () => {
  const nav = navTarget({ termId: "p1", row: 40, hits: [[3, 8]] }, { cols: 80 });
  expect(nav).toEqual({ termId: "p1", scrollTo: 37, select: { col: 3, row: 40, length: 5 } });
});

test("a hit past the wrap lands on the row it was drawn on", () => {
  const nav = navTarget({ termId: "p1", row: 10, hits: [[25, 30]] }, { cols: 20 });
  expect(nav.select).toEqual({ col: 5, row: 11, length: 5 });
});

test("near the top the scroll clamps at row 0", () => {
  expect(navTarget({ termId: "p1", row: 1, hits: [[0, 1]] }, { cols: 80 }).scrollTo).toBe(0);
});

test("no hits (or no width) navigates without a selection", () => {
  expect(navTarget({ termId: "p1", row: 5, hits: [] }, { cols: 80 }).select).toBeNull();
  expect(navTarget({ termId: "p1", row: 5, hits: [[0, 2]] }, { cols: 0 }).select).toBeNull();
});

// ---- clipPreview / resultLabel ------------------------------------------

test("a short line previews whole", () => {
  expect(clipPreview("abc needle", [[4, 10]])).toEqual({ text: "abc needle", hits: [[4, 10]] });
});

test("a long line previews from just before its first hit, hits shifted", () => {
  const text = "x".repeat(200) + "needle" + "y".repeat(10);
  const p = clipPreview(text, [[200, 206]], { lead: 10 });
  expect(p.text.startsWith("…")).toBe(true);
  expect(p.text.slice(p.hits[0][0], p.hits[0][1])).toBe("needle");
});

test("the label counts matches and tabs, and says when the list stops short", () => {
  expect(resultLabel({ count: 0, shown: 0, groups: [] })).toBe("no matches");
  expect(resultLabel({ count: 1, shown: 1, groups: [{}] })).toBe("1 match in 1 tab");
  expect(resultLabel({ count: 1204, shown: 500, groups: [{}, {}] })).toBe("1,204 matches in 2 tabs (first 500 shown)");
});
