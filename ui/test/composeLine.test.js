// Pins ui/src/composeLine.js: when the phone's compose line shows, what
// Return sends, and its history (docs/mobile.md "Typing").
import { test, expect } from "bun:test";
import { composeVisible, composeSubmit, createComposeHistory } from "../src/composeLine.js";

test("the compose line shows only at a prompt the shell announced, idle, not full screen", () => {
  expect(composeVisible({ integrated: true })).toBe(true);
  expect(composeVisible({ integrated: false })).toBe(false);
  expect(composeVisible({ integrated: true, running: true })).toBe(false);
  expect(composeVisible({ integrated: true, fullScreen: true })).toBe(false);
  expect(composeVisible()).toBe(false);
});

test("Return sends the line on one row, trailing space trimmed, then Enter", () => {
  expect(composeSubmit("git status  ")).toEqual({ line: "git status", enter: true });
  expect(composeSubmit("a\nb")).toEqual({ line: "a b", enter: true });
  expect(composeSubmit("")).toEqual({ line: "", enter: true });
  expect(composeSubmit(null)).toEqual({ line: "", enter: true });
});

test("history steps back newest first and returns to the draft", () => {
  const h = createComposeHistory(3);
  h.add("ls");
  h.add("git status");
  h.add("git status"); // no duplicate in a row
  expect(h.size).toBe(2);
  expect(h.up("draft")).toBe("git status");
  expect(h.up("git status")).toBe("ls");
  expect(h.up("ls")).toBe("ls"); // oldest: stays
  expect(h.down("ls")).toBe("git status");
  expect(h.down("git status")).toBe("draft");
  expect(h.down("draft")).toBe("draft");
  h.add("a");
  h.add("b");
  h.add("c");
  expect(h.size).toBe(3);
});
