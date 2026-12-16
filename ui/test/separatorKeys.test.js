// Panel dividers from the keyboard (ui/src/separatorKeys.js; panels.js
// makes each gutter a focusable role="separator").
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { BIG_STEP, STEP, separatorKey, separatorValue } from "../src/separatorKeys.js";

const close = (a, b) => expect(Math.abs(a - b)).toBeLessThan(1e-9);

test("arrows move the divider a step, ⇧ a big step, either axis", () => {
  close(separatorKey("ArrowRight", 0.5), 0.5 + STEP);
  close(separatorKey("ArrowDown", 0.5), 0.5 + STEP);
  close(separatorKey("ArrowLeft", 0.5), 0.5 - STEP);
  close(separatorKey("ArrowUp", 0.5), 0.5 - STEP);
  close(separatorKey("ArrowRight", 0.5, { shift: true }), 0.5 + BIG_STEP);
});

test("Home / End go to the floor either side, ↵ evens out", () => {
  expect(separatorKey("Home", 0.6, { lo: 0.1 })).toBe(0.1);
  expect(separatorKey("End", 0.6, { lo: 0.1 })).toBe(0.9);
  expect(separatorKey("Enter", 0.8)).toBe(0.5);
});

test("never past the floor; other keys aren't the divider's", () => {
  expect(separatorKey("ArrowLeft", 0.11, { lo: 0.1, shift: true })).toBe(0.1);
  expect(separatorKey("ArrowRight", 0.89, { lo: 0.1, shift: true })).toBe(0.9);
  expect(separatorKey("a", 0.5)).toBeNull();
  expect(separatorKey("Tab", 0.5)).toBeNull();
});

test("the ARIA value is the first side's share in whole percent", () => {
  expect(separatorValue(0.5)).toBe(50);
  expect(separatorValue(0.333)).toBe(33);
});

test("panels.js makes every gutter a focusable separator wired to the keys", () => {
  const src = readFileSync(join(import.meta.dir, "../src/panels.js"), "utf8");
  const make = src.slice(src.indexOf("function makeGutter()"), src.indexOf("function makeGutter()") + 900);
  expect(make).toMatch(/g\.tabIndex = 0/);
  expect(make).toMatch(/setAttribute\("role", "separator"\)/);
  expect(make).toMatch(/addEventListener\("keydown"/);
  expect(src).toMatch(/aria-valuenow/);
  expect(src).toMatch(/aria-orientation/);
});
