// Pins the fs_list staleness gate (ui/src/fsTokens.js): only the newest
// token per path may apply, tokens are strictly increasing, and a generation
// bump (anchor switch) invalidates everything in flight.
import { test, expect } from "bun:test";
import { makeTokenGate } from "../src/fsTokens.js";

test("the newest issue for a path wins; older ones go stale", () => {
  const gate = makeTokenGate();
  const first = gate.issue("/r/src");
  const second = gate.issue("/r/src");
  expect(second.token).toBeGreaterThan(first.token);
  expect(first.current()).toBe(false);
  expect(second.current()).toBe(true);
});

test("different paths don't invalidate each other", () => {
  const gate = makeTokenGate();
  const a = gate.issue("/r/a");
  const b = gate.issue("/r/b");
  expect(a.current()).toBe(true);
  expect(b.current()).toBe(true);
});

test("a generation bump kills every in-flight handle", () => {
  const gate = makeTokenGate();
  const before = gate.issue("/r/src");
  gate.bump();
  expect(before.current()).toBe(false);
  const after = gate.issue("/r/src");
  expect(after.current()).toBe(true);
  expect(after.token).toBeGreaterThan(before.token); // still monotonic across bumps
});
