// Pins the retained-anchor LRU (ui/src/anchorRetain.js): the ordering,
// eviction and pinning rules terminals.js relies on when it parks a
// workspace's tabs instead of killing them. A key in `evicted` means "hang up
// that anchor's shells" — getting these rules wrong either orphans shells
// (never evicted) or silently discards the scrollback this feature exists to
// preserve (evicted too eagerly, or the active anchor itself).
import { test, expect } from "bun:test";
import { planSwitch, planCapChange, planRemove } from "../src/anchorRetain.js";

// --- Retain order (LRU, least-recent first) ---

test("outgoing anchor lands at the most-recently-used end", () => {
  const r = planSwitch({ order: ["a", "b"], outgoing: "c", incoming: "d", cap: 3 });
  expect(r.order).toEqual(["a", "b", "c"]);
  expect(r.evicted).toEqual([]);
});

test("re-retaining an anchor moves it to the MRU end instead of duplicating it", () => {
  // "a" was parked long ago; the user visited it? no — it is being left again
  // via some stale path. Either way one key appears once, freshest position.
  const r = planSwitch({ order: ["a", "b"], outgoing: "a", incoming: "c", cap: 3 });
  expect(r.order).toEqual(["b", "a"]);
});

test("first switch has nothing to retain (outgoing null)", () => {
  const r = planSwitch({ order: [], outgoing: null, incoming: "a", cap: 3 });
  expect(r.order).toEqual([]);
  expect(r.evicted).toEqual([]);
});

// --- Eviction choice ---

test("over cap, the least-recently-used anchor is the one evicted", () => {
  const r = planSwitch({ order: ["old", "mid", "new"], outgoing: "newest", incoming: "x", cap: 3 });
  expect(r.evicted).toEqual(["old"]);
  expect(r.order).toEqual(["mid", "new", "newest"]);
});

test("cap 0 retains nothing — every switch evicts the outgoing anchor immediately", () => {
  const r = planSwitch({ order: [], outgoing: "a", incoming: "b", cap: 0 });
  expect(r.order).toEqual([]);
  expect(r.evicted).toEqual(["a"]);
});

// --- Active-anchor pinning ---

test("the incoming (active) anchor is pulled from the retained set, never evicted", () => {
  // Returning to "a", which was the LRU entry: it must be restored, not the
  // eviction victim, even though the set is at cap.
  const r = planSwitch({ order: ["a", "b", "c"], outgoing: "d", incoming: "a", cap: 3 });
  expect(r.order).toEqual(["b", "c", "d"]);
  expect(r.evicted).toEqual([]);
});

test("active anchor does not count against the cap", () => {
  // Cap 1: leaving "b" for "a" (retained). "a" comes off the list, "b" goes
  // on — exactly one retained entry, no eviction.
  const r = planSwitch({ order: ["a"], outgoing: "b", incoming: "a", cap: 1 });
  expect(r.order).toEqual(["b"]);
  expect(r.evicted).toEqual([]);
});

// --- Cap changes ---

test("shrinking the cap evicts from the LRU end, keeps the freshest", () => {
  const r = planCapChange({ order: ["a", "b", "c", "d"], cap: 2 });
  expect(r.evicted).toEqual(["a", "b"]);
  expect(r.order).toEqual(["c", "d"]);
});

test("growing the cap evicts nothing and resurrects nothing", () => {
  const r = planCapChange({ order: ["a", "b"], cap: 5 });
  expect(r.order).toEqual(["a", "b"]);
  expect(r.evicted).toEqual([]);
});

test("bad cap values are treated as 0 (evict all), never a crash", () => {
  for (const cap of [NaN, undefined, -3, "nope"]) {
    const r = planCapChange({ order: ["a"], cap });
    expect(r.order).toEqual([]);
    expect(r.evicted).toEqual(["a"]);
  }
});

test("fractional caps truncate", () => {
  const r = planCapChange({ order: ["a", "b"], cap: 1.9 });
  expect(r.order).toEqual(["b"]);
  expect(r.evicted).toEqual(["a"]);
});

// --- Removal ---

test("planRemove forgets a key without touching the others' order", () => {
  const r = planRemove({ order: ["a", "b", "c"], key: "b" });
  expect(r.order).toEqual(["a", "c"]);
});

test("planRemove of an unknown key is a no-op", () => {
  const r = planRemove({ order: ["a"], key: "zzz" });
  expect(r.order).toEqual(["a"]);
});

// --- Purity ---

test("inputs are never mutated", () => {
  const order = ["a", "b", "c"];
  planSwitch({ order, outgoing: "d", incoming: "b", cap: 1 });
  planCapChange({ order, cap: 0 });
  planRemove({ order, key: "a" });
  expect(order).toEqual(["a", "b", "c"]);
});
