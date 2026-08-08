// Pins the drawer's shells group (ui/src/shellsView.js). Only the pure
// filter is exercised here — the rendering needs a DOM the other drawer
// views don't get tested against either — but the filter is what the bulk
// action's safety rests on: "kill all" is handed the FILTERED list, so a
// filter that matched too much would make it reach rows nobody could see.
import { test, expect } from "bun:test";
import { filterShells } from "../src/shellsView.js";

const rows = [
  { name: "hut_sh_aaa111", paneKey: "sh_aaa111", cwd: "/Users/h/repos/term.hut" },
  { name: "hut_sh_bbb222", paneKey: "sh_bbb222", cwd: "/Users/h/notes" },
  { name: "hut_sh_ccc333", paneKey: "sh_ccc333", cwd: null },
];

test("an empty query keeps every row", () => {
  expect(filterShells(rows, "").length).toBe(3);
  expect(filterShells(rows, "   ").length).toBe(3);
});

test("filtering matches the cwd, which is what the row actually shows", () => {
  expect(filterShells(rows, "term.hut").map((r) => r.paneKey)).toEqual(["sh_aaa111"]);
  expect(filterShells(rows, "notes").map((r) => r.paneKey)).toEqual(["sh_bbb222"]);
});

test("filtering matches the session name and pane key too", () => {
  expect(filterShells(rows, "bbb222").length).toBe(1);
  expect(filterShells(rows, "hut_sh_").length).toBe(3);
});

/// A row with no cwd must not throw, and must not match everything.
test("a row without a cwd is filterable", () => {
  expect(filterShells(rows, "ccc333").map((r) => r.paneKey)).toEqual(["sh_ccc333"]);
  expect(filterShells(rows, "zzz")).toEqual([]);
});
