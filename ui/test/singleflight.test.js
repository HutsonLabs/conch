// Pins the single-flight + sequence-token helper (ui/src/singleflight.js)
// behind tree.js's git refresh: overlapping calls collapse into one run, a
// request arriving mid-flight forces a re-run (so nobody awaits stale data),
// and a superseded pass sees stale() go true — the guard that stops a slow
// early response from overwriting a newer one (issue #70).
import { test, expect } from "bun:test";
import { makeSingleFlight } from "../src/singleflight.js";

/// A run function whose completion the test controls: each call records its
/// stale() probe and parks on a promise until release()d.
function controlled() {
  const calls = [];
  const run = (stale) =>
    new Promise((resolve) => {
      calls.push({ stale, release: resolve });
    });
  return { calls, run };
}

test("a lone call runs once and resolves", async () => {
  const { calls, run } = controlled();
  const flight = makeSingleFlight(run);
  const p = flight();
  expect(calls.length).toBe(1);
  calls[0].release();
  await p;
  expect(calls.length).toBe(1);
});

test("overlapping calls share the in-flight promise", async () => {
  const { calls, run } = controlled();
  const flight = makeSingleFlight(run);
  const a = flight();
  const b = flight();
  expect(b).toBe(a);
  expect(calls.length).toBe(1);
});

test("a request arriving mid-flight re-runs before the promise resolves", async () => {
  const { calls, run } = controlled();
  const flight = makeSingleFlight(run);
  const p = flight();
  flight(); // lands while the first pass is still out
  calls[0].release();
  await Promise.resolve(); // let the loop schedule the second pass
  expect(calls.length).toBe(2);
  calls[1].release();
  await p; // both callers resolve together, against the fresh pass
});

test("stale() turns true only for a superseded pass", async () => {
  const { calls, run } = controlled();
  const flight = makeSingleFlight(run);
  const p = flight();
  expect(calls[0].stale()).toBe(false); // nothing newer yet — this pass wins
  flight();
  expect(calls[0].stale()).toBe(true); // now it must not paint
  calls[0].release();
  await Promise.resolve();
  expect(calls[1].stale()).toBe(false); // the re-run is the winner
  calls[1].release();
  await p;
});

test("a fresh call after settling starts a new flight", async () => {
  const { calls, run } = controlled();
  const flight = makeSingleFlight(run);
  const a = flight();
  calls[0].release();
  await a;
  const b = flight();
  expect(b).not.toBe(a);
  expect(calls.length).toBe(2);
  calls[1].release();
  await b;
});
