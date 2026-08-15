// Pins the docked chat widgets' open/closed store (ui/src/chatChrome.js).
// Same contract as focusFold's chatFolds one level up: pure, per conversation,
// closed-is-absent — so "off by default" is a property of the data, not of a
// branch someone can forget.
import { test, expect } from "bun:test";
import { CHROME_PARTS, chromeOpen, withChromeOpen } from "../src/chatChrome.js";

test("everything is closed until it is opened", () => {
  for (const part of CHROME_PARTS) {
    expect(chromeOpen({}, "conv1", part)).toBe(false);
    expect(chromeOpen(undefined, "conv1", part)).toBe(false);
  }
});

test("the three widget states are independent, per conversation", () => {
  let s = withChromeOpen({}, "conv1", "todo", true);
  expect(chromeOpen(s, "conv1", "todo")).toBe(true);
  expect(chromeOpen(s, "conv1", "todoOpen")).toBe(false);
  expect(chromeOpen(s, "conv1", "rail")).toBe(false);
  expect(chromeOpen(s, "conv2", "todo")).toBe(false);
  s = withChromeOpen(s, "conv1", "rail", true);
  s = withChromeOpen(s, "conv2", "rail", true);
  expect(chromeOpen(s, "conv1", "rail")).toBe(true);
  expect(chromeOpen(s, "conv2", "rail")).toBe(true);
  expect(chromeOpen(s, "conv2", "todo")).toBe(false);
});

test("closing forgets rather than storing false, and empties the conversation out", () => {
  let s = withChromeOpen({}, "c", "todo", true);
  s = withChromeOpen(s, "c", "rail", true);
  s = withChromeOpen(s, "c", "todo", false);
  expect(s.c).toEqual({ rail: true });
  s = withChromeOpen(s, "c", "rail", false);
  expect("c" in s).toBe(false);
});

test("the store is pure and refuses to file state under a missing key", () => {
  const before = { c: { rail: true } };
  const after = withChromeOpen(before, "c", "todo", true);
  expect(before).toEqual({ c: { rail: true } });
  expect(after).not.toBe(before);
  expect(withChromeOpen(before, null, "rail", true)).toBe(before);
  expect(withChromeOpen(before, "", "rail", true)).toBe(before);
  expect(withChromeOpen(before, "c", "", true)).toBe(before);
});

test("a corrupt store reads as closed rather than throwing", () => {
  expect(chromeOpen({ c: "nonsense" }, "c", "rail")).toBe(false);
  expect(chromeOpen({ c: null }, "c", "rail")).toBe(false);
});
