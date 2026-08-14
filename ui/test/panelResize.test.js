import { test, expect } from "bun:test";
import { resizedHeight, clampPanelHeight, panelCeiling, MIN_PANEL_PX } from "../src/panelResize.js";

const AVAIL = 1000; // ceiling is 900

test("dragging the grip up grows the panel", () => {
  // The panel is anchored at its bottom edge, so up (smaller clientY) = taller.
  expect(resizedHeight({ startHeight: 300, startY: 500, clientY: 400, available: AVAIL })).toBe(400);
});

test("dragging down shrinks it", () => {
  expect(resizedHeight({ startHeight: 300, startY: 500, clientY: 560, available: AVAIL })).toBe(240);
});

test("no movement is no change", () => {
  expect(resizedHeight({ startHeight: 322, startY: 500, clientY: 500, available: AVAIL })).toBe(322);
});

test("it can't be dragged below the floor", () => {
  // A panel with no room for both a thread and an input is worse than useless;
  // closing is what the ✕ is for.
  expect(resizedHeight({ startHeight: 200, startY: 500, clientY: 900, available: AVAIL })).toBe(
    MIN_PANEL_PX,
  );
});

test("it can't swallow the whole transcript", () => {
  expect(resizedHeight({ startHeight: 800, startY: 500, clientY: 0, available: AVAIL })).toBe(900);
});

// --- clampPanelHeight on its own -------------------------------------------

test("a persisted height is clamped into a window that has since shrunk", () => {
  expect(clampPanelHeight(800, { available: 400 })).toBe(360);
});

test("an unmeasurable container applies only the floor", () => {
  // Better an over-tall panel than one that snaps shut on a layout read that
  // came back 0 (a hidden container measures that way).
  expect(clampPanelHeight(500, { available: 0 })).toBe(500);
  expect(clampPanelHeight(500, { available: NaN })).toBe(500);
  expect(clampPanelHeight(500, {})).toBe(500);
});

test("garbage in gives the floor, not NaN", () => {
  expect(clampPanelHeight(undefined, { available: AVAIL })).toBe(MIN_PANEL_PX);
  expect(clampPanelHeight(NaN, { available: AVAIL })).toBe(MIN_PANEL_PX);
});

test("the floor wins over a ceiling that would fall below it", () => {
  // A very short window: the floor still applies, so the panel stays usable
  // rather than being clamped to nothing.
  expect(clampPanelHeight(300, { available: 100 })).toBe(MIN_PANEL_PX);
});

test("heights come back as whole pixels", () => {
  expect(Number.isInteger(clampPanelHeight(333.7, { available: AVAIL }))).toBe(true);
});

// --- panelCeiling: what the grip reports as its maximum ---------------------

test("the ceiling is the same one the clamp enforces", () => {
  expect(panelCeiling(AVAIL)).toBe(900);
  expect(clampPanelHeight(5000, { available: AVAIL })).toBe(panelCeiling(AVAIL));
});

test("the floor wins over a ceiling below it, here too", () => {
  expect(panelCeiling(100)).toBe(MIN_PANEL_PX);
});

test("an unmeasurable container has no ceiling to report", () => {
  // Infinity, not a number: a grip reporting a range to assistive tech must
  // omit aria-valuemax rather than invent one the clamp doesn't enforce.
  expect(panelCeiling(0)).toBe(Infinity);
  expect(panelCeiling(NaN)).toBe(Infinity);
  expect(panelCeiling(undefined)).toBe(Infinity);
});
