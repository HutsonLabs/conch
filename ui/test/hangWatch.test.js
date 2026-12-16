import { test, expect } from "bun:test";
import { crumb, breadcrumbs, stamp, beats, initHangWatch } from "../src/hangWatch.js";

test("stamp is local wall time to the millisecond", () => {
  expect(stamp(new Date(2026, 9, 21, 9, 3, 48, 7))).toBe("09:03:48.007");
});

test("the ring keeps the last 30 breadcrumbs, oldest first", () => {
  for (let i = 0; i < 35; i++) crumb(`step ${i}`);
  const got = breadcrumbs();
  expect(got.length).toBe(30);
  expect(got[0].endsWith(" step 5")).toBe(true);
  expect(got[29].endsWith(" step 34")).toBe(true);
});

test("only the desktop app beats: not a browser, not the phone or iPad", () => {
  expect(beats({ inApp: true, mobile: false })).toBe(true);
  expect(beats({ inApp: false, mobile: false })).toBe(false);
  expect(beats({ inApp: true, mobile: true })).toBe(false);
});

test("initHangWatch starts no timer on mobile", () => {
  const started = [];
  initHangWatch({ invoke: async () => {}, inApp: true, mobile: true, every: (f, ms) => started.push(ms) });
  expect(started).toEqual([]);
  initHangWatch({ invoke: async () => {}, inApp: true, mobile: false, every: (f, ms) => started.push(ms) });
  expect(started).toEqual([1000]);
});
