// Pins the dropped-connection state machine behind a remote terminal's
// reconnect card (ui/src/linkWatch.js): automatic attempts on a backoff, then
// a stop that waits for the user; Return / "Reconnect now" bring an attempt
// forward; Cancel stops; a restart or teardown (clear) wins over everything,
// including an attempt that resolves late.
import { test, expect } from "bun:test";
import { createLinkWatch, linkCopy } from "../src/linkWatch.js";

/// Fake timers + a controllable attempt. Each call to attempt() hands back a
/// promise the test settles by hand.
function rig({ delays = [10, 20, 30] } = {}) {
  let clock = 1000;
  const timers = new Map();
  let nextId = 1;
  const calls = [];
  const phases = [];
  const w = createLinkWatch({
    delays,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    attempt: () =>
      new Promise((resolve, reject) => calls.push({ resolve, reject })),
    onChange: (s) => phases.push(s.phase),
  });
  const fire = () => {
    // Run the one pending timer.
    const [[id, t]] = [...timers];
    timers.delete(id);
    clock = t.at;
    t.fn();
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { w, calls, phases, timers, fire, flush };
}

test("a lost link schedules the first attempt and says so", () => {
  const { w, timers } = rig();
  w.lost();
  expect(w.state()).toMatchObject({ phase: "waiting", attempt: 1, of: 3 });
  expect(timers.size).toBe(1);
  expect(w.active).toBe(true);
});

test("a successful attempt clears the card", async () => {
  const { w, calls, fire, flush } = rig();
  w.lost();
  fire();
  expect(w.state().phase).toBe("trying");
  calls[0].resolve();
  await flush();
  expect(w.state().phase).toBe("live");
  expect(w.active).toBe(false);
});

test("failures walk the schedule, then stop with the last error", async () => {
  const { w, calls, fire, flush, timers } = rig();
  w.lost();
  for (let i = 0; i < 3; i++) {
    fire();
    calls[i].reject(new Error(`no route ${i}`));
    await flush();
  }
  expect(w.state()).toEqual({ phase: "down", error: "no route 2", cancelled: false });
  expect(timers.size).toBe(0);
});

test("a straggling lost report doesn't restart the count", async () => {
  const { w, calls, fire, flush } = rig();
  w.lost();
  fire();
  calls[0].reject("x");
  await flush();
  w.lost(); // another pane / a late exit
  expect(w.state()).toMatchObject({ phase: "waiting", attempt: 2 });
});

test("retry while waiting brings the pending attempt forward and keeps the schedule", async () => {
  const { w, calls, flush, timers } = rig();
  w.lost();
  w.retry();
  expect(timers.size).toBe(0);
  expect(w.state()).toMatchObject({ phase: "trying", attempt: 1 });
  calls[0].reject("still down");
  await flush();
  expect(w.state()).toMatchObject({ phase: "waiting", attempt: 2 });
});

test("retry once down is a single manual try", async () => {
  const { w, calls, fire, flush } = rig({ delays: [10] });
  w.lost();
  fire();
  calls[0].reject("a");
  await flush();
  expect(w.state().phase).toBe("down");
  w.retry();
  expect(w.state()).toMatchObject({ phase: "trying", attempt: 0, of: 0 });
  calls[1].reject("b");
  await flush();
  expect(w.state()).toMatchObject({ phase: "down", error: "b" });
});

test("retry is ignored while an attempt is in flight", () => {
  const { w, calls, fire } = rig();
  w.lost();
  fire();
  w.retry();
  expect(calls.length).toBe(1);
});

test("cancel stops the schedule; a failure after it stays stopped", async () => {
  const { w, calls, fire, flush, timers } = rig();
  w.lost();
  fire();
  w.cancel();
  expect(w.state()).toMatchObject({ phase: "down", cancelled: true });
  calls[0].reject("late");
  await flush();
  expect(w.state()).toMatchObject({ phase: "down", cancelled: true });
  expect(timers.size).toBe(0);
});

test("a shell that comes back while cancelling is still back", async () => {
  const { w, calls, fire, flush } = rig();
  w.lost();
  fire();
  w.cancel();
  calls[0].resolve();
  await flush();
  expect(w.state().phase).toBe("live");
});

test("nudge retries, except after the user cancelled", async () => {
  const { w, calls } = rig();
  w.lost();
  w.cancel();
  w.nudge();
  expect(calls.length).toBe(0);
  w.retry(); // the user's own Reconnect still works
  expect(calls.length).toBe(1);
});

test("clear wins over a late success and a pending timer", async () => {
  const { w, calls, fire, flush, timers, phases } = rig();
  w.lost();
  fire();
  w.clear();
  expect(w.state().phase).toBe("live");
  phases.length = 0;
  calls[0].reject("late");
  await flush();
  expect(phases).toEqual([]); // no resurrection of the card
  w.lost();
  w.clear();
  expect(timers.size).toBe(0);
});

test("copy: countdown, attempt, and the stopped states", () => {
  const waiting = { phase: "waiting", attempt: 2, of: 3, at: 5000, error: "timed out" };
  expect(linkCopy(waiting, "box", 2100)).toMatchObject({
    title: "Connection to box lost",
    status: "Reconnecting in 3s — attempt 2 of 3",
    detail: "timed out",
    busy: true,
  });
  expect(linkCopy({ phase: "trying", attempt: 0, of: 0 }, "box").status).toBe("Reconnecting…");
  const down = linkCopy({ phase: "down", error: "refused", cancelled: false }, "box");
  expect(down).toMatchObject({ title: "Disconnected from box", busy: false, detail: "refused" });
  expect(linkCopy({ phase: "down", error: null, cancelled: true }, "box").status)
    .toMatch(/^Stopped trying/);
  expect(linkCopy({ phase: "live" }, "box")).toBeNull();
});
