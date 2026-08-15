// Pins the docked todo strip's pure half (ui/src/todoStrip.js): the progress
// arithmetic behind "3/7", which item the collapsed line names, the threshold
// that keeps the strip off a trivial list, and the anchor bookkeeping the
// click-through rides on.
import { test, expect } from "bun:test";
import {
  TODO_MIN_ITEMS,
  todoItemText,
  todoKey,
  todoProgress,
  todoStripAvailable,
  newlyTracked,
} from "../src/todoStrip.js";

const todo = (content, status = "pending", activeForm = null) => ({
  content,
  status,
  ...(activeForm ? { activeForm } : {}),
});

test("an in-progress item reads as its activeForm, everything else as its content", () => {
  expect(todoItemText(todo("Wire the rail", "in_progress", "Wiring the rail")))
    .toBe("Wiring the rail");
  // No activeForm supplied: the imperative is better than nothing.
  expect(todoItemText(todo("Wire the rail", "in_progress"))).toBe("Wire the rail");
  expect(todoItemText(todo("Wire the rail", "completed", "Wiring the rail")))
    .toBe("Wire the rail");
  expect(todoItemText(undefined)).toBe("");
});

test("items are identified by content, which is what survives a status change", () => {
  expect(todoKey(todo("Wire the rail", "in_progress", "Wiring the rail")))
    .toBe(todoKey(todo("Wire the rail", "completed")));
  expect(todoKey({})).toBe("");
});

test("the strip is not offered for a list too short to be a plan", () => {
  expect(TODO_MIN_ITEMS).toBe(2);
  expect(todoStripAvailable([])).toBe(false);
  expect(todoStripAvailable([todo("a")])).toBe(false);
  expect(todoStripAvailable([todo("a"), todo("b")])).toBe(true);
  expect(todoStripAvailable(null)).toBe(false);
  expect(todoStripAvailable("nonsense")).toBe(false);
});

test("progress counts completions and names the in-progress item", () => {
  const list = [
    todo("a", "completed"),
    todo("b", "completed"),
    todo("c", "in_progress", "Cing"),
    todo("d"),
  ];
  const p = todoProgress(list);
  expect(p.label).toBe("2/4");
  expect(p.done).toBe(2);
  expect(p.total).toBe(4);
  expect(p.activeIndex).toBe(2);
  expect(p.active).toBe("Cing");
  expect(p.state).toBe("in_progress");
  expect(p.allDone).toBe(false);
});

test("with nothing in progress the headline is what's next", () => {
  const p = todoProgress([todo("a", "completed"), todo("b"), todo("c")]);
  expect(p.label).toBe("1/3");
  expect(p.activeIndex).toBe(1);
  expect(p.active).toBe("b");
  expect(p.state).toBe("pending");
});

test("a finished list has no headline item and says it is done", () => {
  const p = todoProgress([todo("a", "completed"), todo("b", "completed")]);
  expect(p.label).toBe("2/2");
  expect(p.activeIndex).toBe(-1);
  expect(p.active).toBeNull();
  expect(p.state).toBe("completed");
  expect(p.allDone).toBe(true);
});

test("an empty or missing list is 0/0 and never 'all done'", () => {
  expect(todoProgress([]).label).toBe("0/0");
  expect(todoProgress([]).allDone).toBe(false);
  expect(todoProgress(undefined).label).toBe("0/0");
  expect(todoProgress(undefined).active).toBeNull();
});

// --- Click-through anchors -------------------------------------------------

test("only started items need an anchor, and only once", () => {
  const list = [todo("a", "completed"), todo("b", "in_progress"), todo("c")];
  // Nothing anchored yet: the two that have left "pending".
  expect(newlyTracked(new Set(), list)).toEqual(["a", "b"]);
  // Already anchored: nothing to re-record, so a repeat delta is free.
  expect(newlyTracked(new Set(["a", "b"]), list)).toEqual([]);
  // "c" starting later gets its own anchor at that moment, not this one.
  expect(newlyTracked(new Set(["a", "b"]), [...list.slice(0, 2), todo("c", "in_progress")]))
    .toEqual(["c"]);
});

test("anchor bookkeeping tolerates junk and never double-reports a key", () => {
  expect(newlyTracked(undefined, undefined)).toEqual([]);
  expect(newlyTracked(["a"], [todo("a", "completed")])).toEqual([]); // arrays accepted
  expect(newlyTracked(new Set(), [{ content: "", status: "completed" }])).toEqual([]);
  expect(newlyTracked(new Set(), [todo("a", "completed"), todo("a", "in_progress")]))
    .toEqual(["a"]);
});
