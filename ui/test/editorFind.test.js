// The editor's find, the pure half (ui/src/editorFind.js): the bar's query as
// a CodeMirror SearchQuery, the incremental "match from here" walk, and the
// n/total count. These are what make ⌘F over the editor behave like ⌘F over
// the terminal — same toggles, same incremental feel, same count — so they
// are pinned here rather than left to the panel's DOM.
import { test, expect } from "bun:test";
import { EditorState, EditorSelection } from "../vendor/codemirror/codemirror.js";
import {
  toSearchQuery, matchFrom, matchStats, formatCount, seedQuery,
} from "../src/editorFind.js";

const state = (doc, from = 0, to = from) =>
  EditorState.create({ doc, selection: EditorSelection.single(from, to) });

const all = (q, s) => {
  const out = [];
  for (const c = q.getCursor(s); !c.next().done;) out.push([c.value.from, c.value.to]);
  return out;
};

test("a plain query is literal: a typed backslash-n is two characters", () => {
  const s = state("a\\nb\na\nb");
  expect(all(toSearchQuery("a\\nb"), s)).toEqual([[0, 4]]);
  expect(all(toSearchQuery("a\\nb", { regex: true }), s)).toEqual([[5, 8]]);
});

test("the toggles reach the query", () => {
  const s = state("Foo foo food");
  expect(all(toSearchQuery("foo"), s).length).toBe(3);
  expect(all(toSearchQuery("foo", { caseSensitive: true }), s).length).toBe(2);
  expect(all(toSearchQuery("foo", { wholeWord: true }), s)).toEqual([[0, 3], [4, 7]]);
  expect(all(toSearchQuery("fo+d", { regex: true }), s)).toEqual([[8, 12]]);
  expect(toSearchQuery("fo(", { regex: true }).valid).toBe(false);
  expect(toSearchQuery("", {}).valid).toBe(false);
});

test("incremental search stays on the match under the caret, then wraps", () => {
  const s = state("cat cot cut", 4, 7); // "cot" selected, as after finding "co"
  expect(matchFrom(toSearchQuery("c"), s, 4)).toMatchObject({ from: 4, to: 5 });
  // Growing the query keeps the same start rather than walking on.
  expect(matchFrom(toSearchQuery("cot"), s, 4)).toMatchObject({ from: 4, to: 7 });
  // Nothing below the caret: wrap to the top.
  expect(matchFrom(toSearchQuery("cat"), s, 4)).toMatchObject({ from: 0, to: 3 });
  expect(matchFrom(toSearchQuery("dog"), s, 4)).toBeNull();
});

test("empty regex matches are never landed on", () => {
  const s = state("aaxxbb");
  expect(matchFrom(toSearchQuery("x*", { regex: true }), s, 0)).toMatchObject({ from: 2, to: 4 });
  expect(matchStats(toSearchQuery("x*", { regex: true }), s, { from: 2, to: 4 }))
    .toEqual({ index: 1, total: 1, capped: false });
});

test("the count knows which match the selection is on", () => {
  const s = state("a b a b a");
  const q = toSearchQuery("a");
  expect(matchStats(q, s, { from: 4, to: 5 })).toEqual({ index: 2, total: 3, capped: false });
  expect(matchStats(q, s, { from: 1, to: 1 })).toEqual({ index: 0, total: 3, capped: false });
  expect(matchStats(q, s, { from: 0, to: 1 }, 2)).toEqual({ index: 1, total: 2, capped: true });
});

test("the count reads like the terminal's", () => {
  expect(formatCount({ index: 2, total: 3, capped: false })).toBe("2/3");
  expect(formatCount({ index: 0, total: 3, capped: false })).toBe("?/3");
  expect(formatCount({ index: 1, total: 20000, capped: true })).toBe("1/20000+");
  expect(formatCount({ index: 0, total: 0, capped: false })).toBe("");
});

test("the bar opens on the selection when it is one line of text", () => {
  expect(seedQuery(state("hello world", 0, 5), "old")).toBe("hello");
  expect(seedQuery(state("hello world", 3), "old")).toBe("old");
  expect(seedQuery(state("two\nlines", 0, 9), "old")).toBe("old");
  expect(seedQuery(state("x".repeat(200), 0, 150), "old")).toBe("old");
});
