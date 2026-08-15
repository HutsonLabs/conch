// Pins the chapter rail's pure half (ui/src/turnRail.js): the label rules
// (which reuse focusFold's summarizeTurn rather than inventing a second
// summary), the capped marker model, the appear-past-N-turns threshold, and
// the "which turn am I reading" arithmetic the highlight follows.
import { test, expect } from "bun:test";
import {
  RAIL_MIN_TURNS,
  RAIL_CAP,
  RAIL_LABEL_MAX,
  railLabel,
  railMarkers,
  railAvailable,
  activeTurnIndex,
} from "../src/turnRail.js";

const call = (name, hint = "") => ({ name, hint });

test("the rail stays off until a conversation is long enough to need one", () => {
  expect(RAIL_MIN_TURNS).toBe(8);
  expect(railAvailable(0)).toBe(false);
  expect(railAvailable(7)).toBe(false);
  expect(railAvailable(8)).toBe(true);
  expect(railAvailable(400)).toBe(true);
});

test("a marker is labelled by what the turn did", () => {
  expect(railLabel({ calls: [call("Edit", "a.js"), call("Edit", "b.js")] }))
    .toBe("Edited 2 files");
  expect(railLabel({ calls: [call("Bash", "bun test ui/test")], errors: 2 }))
    .toBe("Ran tests · 2 failed");
});

test("a turn that ran no tools falls back to the prompt, then to its number", () => {
  expect(railLabel({ calls: [], prompt: "  add a\nchapter   rail  " }))
    .toBe("add a chapter rail");
  expect(railLabel({ calls: [], prompt: "", index: 4 })).toBe("Turn 5");
  expect(railLabel()).toBe("Turn 1");
});

test("labels are clipped to the rail's width budget, never wrapped", () => {
  const long = railLabel({ calls: [], prompt: "x".repeat(200) });
  expect(long.length).toBeLessThanOrEqual(RAIL_LABEL_MAX);
  expect(long.endsWith("…")).toBe(true);
  const many = railLabel({
    calls: [
      ...Array.from({ length: 9 }, (_, i) => call("Edit", `f${i}.js`)),
      ...Array.from({ length: 30 }, (_, i) => call("Bash", `cmd ${i}`)),
      ...Array.from({ length: 20 }, (_, i) => call("Read", `r${i}.js`)),
    ],
    errors: 3,
  });
  expect(many.length).toBeLessThanOrEqual(RAIL_LABEL_MAX);
});

test("the model carries state per marker and the prompt as the tooltip", () => {
  const marks = railMarkers([
    { calls: [call("Edit", "a.js")], errors: 0, prompt: "fix the bug" },
    { calls: [call("Bash", "ls")], errors: 1, prompt: "list it" },
    { calls: [call("Read", "a.js")], errors: 0, prompt: "read it", live: true },
  ]);
  expect(marks.map((m) => m.index)).toEqual([0, 1, 2]);
  expect(marks[0].label).toBe("Edited 1 file");
  expect(marks[0].title).toBe("fix the bug");
  expect(marks.map((m) => m.failed)).toEqual([false, true, false]);
  expect(marks.map((m) => m.live)).toEqual([false, false, true]);
});

test("a turn with no prompt still gets a tooltip rather than an empty one", () => {
  const [m] = railMarkers([{ calls: [call("Edit", "a.js")], prompt: "" }]);
  expect(m.title).toBe("Edited 1 file");
});

test("the rail caps its markers but never renumbers the survivors", () => {
  expect(RAIL_CAP).toBe(200);
  const turns = Array.from({ length: 10 }, (_, i) => ({ calls: [], prompt: `p${i}` }));
  const marks = railMarkers(turns, 3);
  expect(marks.length).toBe(3);
  // The last three turns, still carrying their true indices.
  expect(marks.map((m) => m.index)).toEqual([7, 8, 9]);
  expect(marks.map((m) => m.label)).toEqual(["p7", "p8", "p9"]);
  expect(railMarkers([])).toEqual([]);
  expect(railMarkers()).toEqual([]);
});

// --- Which turn am I reading -----------------------------------------------

test("the active marker is the last turn past the quarter-viewport probe", () => {
  const tops = [0, 100, 200, 300];
  // Viewport 100 tall, probe at scrollTop + 25.
  expect(activeTurnIndex(tops, 0, 100, 1000)).toBe(0);
  expect(activeTurnIndex(tops, 80, 100, 1000)).toBe(1); // probe 105
  expect(activeTurnIndex(tops, 76, 100, 1000)).toBe(1); // probe 101
  expect(activeTurnIndex(tops, 74, 100, 1000)).toBe(0); // probe 99 — not yet
  expect(activeTurnIndex(tops, 280, 100, 1000)).toBe(3);
});

test("sitting at the bottom always means the last turn", () => {
  const tops = [0, 100, 200, 900];
  // The final turn is one line tall and would never cross the probe.
  expect(activeTurnIndex(tops, 900, 100, 1000)).toBe(3);
  expect(activeTurnIndex(tops, 898, 100, 1000)).toBe(3);
});

test("scrolled above the first turn still highlights it, and an empty rail has none", () => {
  expect(activeTurnIndex([50, 200], 0, 100, 1000)).toBe(0);
  expect(activeTurnIndex([], 0, 100, 1000)).toBe(-1);
  expect(activeTurnIndex()).toBe(-1);
});
