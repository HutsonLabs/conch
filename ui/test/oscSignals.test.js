import { test, expect } from "bun:test";
import { parseProgress, tabProgress } from "../src/oscSignals.js";

// ---- OSC 9;4 progress (ConEmu) -------------------------------------------------

test("4;0 clears", () => {
  expect(parseProgress("4;0")).toEqual({ state: "clear" });
  expect(parseProgress("4;0;50")).toEqual({ state: "clear" });
});

test("4;1;pct is a determinate percent", () => {
  expect(parseProgress("4;1;0")).toEqual({ state: "value", pct: 0 });
  expect(parseProgress("4;1;42")).toEqual({ state: "value", pct: 42 });
  expect(parseProgress("4;1;100")).toEqual({ state: "value", pct: 100 });
});

test("a percent past 100 is clamped, a missing one reads as 0", () => {
  expect(parseProgress("4;1;250")).toEqual({ state: "value", pct: 100 });
  expect(parseProgress("4;1")).toEqual({ state: "value", pct: 0 });
  expect(parseProgress("4;1;")).toEqual({ state: "value", pct: 0 });
});

test("4;2 is an error, with or without a percent", () => {
  expect(parseProgress("4;2")).toEqual({ state: "error", pct: null });
  expect(parseProgress("4;2;70")).toEqual({ state: "error", pct: 70 });
});

test("4;3 is indeterminate", () => {
  expect(parseProgress("4;3")).toEqual({ state: "indeterminate" });
  expect(parseProgress("4;3;10")).toEqual({ state: "indeterminate" });
});

test("4;4 (paused) is treated as clear", () => {
  expect(parseProgress("4;4")).toEqual({ state: "clear" });
  expect(parseProgress("4;4;30")).toEqual({ state: "clear" });
});

test("a payload that is not a progress report is not one", () => {
  // iTerm2's OSC 9 message, and ConEmu's other OSC 9 sub-commands.
  expect(parseProgress("build finished")).toBeNull();
  expect(parseProgress("40 tests passed")).toBeNull();
  expect(parseProgress("9;C:\\Users")).toBeNull();
  expect(parseProgress("")).toBeNull();
  expect(parseProgress(undefined)).toBeNull();
});

test("a malformed progress report is ignored, not guessed at", () => {
  for (const bad of ["4;5", "4;9;10", "4;x", "4;1;abc", "4;1;-5", "4;1;4.5", "4;01x", "4;1;50;9", "4;2;x"]) {
    expect([bad, parseProgress(bad)]).toEqual([bad, { state: "invalid" }]);
  }
  // Leading space: not ConEmu's syntax at all, so it is someone's text.
  expect(parseProgress(" 4;1;5")).toBeNull();
});

test("a bare 4 or a 4; prefix counts as progress, so it never reads as a message", () => {
  expect(parseProgress("4")).toEqual({ state: "invalid" });
  expect(parseProgress("4;")).toEqual({ state: "invalid" });
});

// ---- the tab follows its shells --------------------------------------------------

test("a tab shows no progress until a shell reports one", () => {
  expect(tabProgress([])).toBeNull();
  expect(tabProgress([null, undefined])).toBeNull();
});

test("a tab shows its shell's progress", () => {
  expect(tabProgress([{ state: "value", pct: 30 }])).toEqual({ state: "value", pct: 30 });
  expect(tabProgress([{ state: "indeterminate" }])).toEqual({ state: "indeterminate" });
  expect(tabProgress([{ state: "error", pct: null }])).toEqual({ state: "error", pct: null });
});

test("across splits an error outranks a spinner, which outranks a percent", () => {
  const v = { state: "value", pct: 60 };
  const busy = { state: "indeterminate" };
  const err = { state: "error", pct: 10 };
  expect(tabProgress([v, busy])).toEqual(busy);
  expect(tabProgress([v, busy, err])).toEqual(err);
  // Two percents: the one furthest behind is what the tab is waiting on.
  expect(tabProgress([v, { state: "value", pct: 20 }])).toEqual({ state: "value", pct: 20 });
});
