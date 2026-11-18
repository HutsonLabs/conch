// Pins the reconnect veil's text progress bar (ui/src/termBar.js).
import { test, expect } from "bun:test";
import { barText, countdownFraction, SWEEP, TRACK, FILL } from "../src/termBar.js";

test("a determinate bar fills in proportion, always at full width", () => {
  expect(barText(10, { fraction: 0 })).toBe(TRACK.repeat(10));
  expect(barText(10, { fraction: 0.5 })).toBe(FILL.repeat(5) + TRACK.repeat(5));
  expect(barText(10, { fraction: 1 })).toBe(FILL.repeat(10));
  expect(barText(10, { fraction: 7 })).toBe(FILL.repeat(10));
  expect(barText(10, { fraction: -1 })).toBe(TRACK.repeat(10));
  expect(barText(10, { fraction: NaN })).toBe(TRACK.repeat(10));
});

test("the sweep bounces end to end without leaving the track", () => {
  const n = 12;
  const span = n - SWEEP.length;
  const at = (frame) => barText(n, { frame }).indexOf(SWEEP);
  expect(at(0)).toBe(0);
  expect(at(span)).toBe(span); // reached the right end
  expect(at(span + 1)).toBe(span - 1); // and turns back
  expect(at(span * 2)).toBe(0); // one full period
  for (let f = -3; f < 40; f++) expect(barText(n, { frame: f }).length).toBe(n);
});

test("a bar narrower than the sweep shows what fits", () => {
  expect(barText(3, { frame: 5 })).toBe(SWEEP.slice(0, 3));
  expect(barText(0, { frame: 0 }).length).toBe(1);
});

test("countdown fraction runs from 0 at the start to 1 when it fires", () => {
  expect(countdownFraction(1000, 2000, 1000)).toBe(0);
  expect(countdownFraction(1000, 2000, 1500)).toBe(0.5);
  expect(countdownFraction(1000, 2000, 9000)).toBe(1);
  expect(countdownFraction(1000, 1000, 1000)).toBe(1);
});
