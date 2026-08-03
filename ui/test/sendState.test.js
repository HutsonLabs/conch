// Pins the send-pipeline busy/queue rules (ui/src/sendState.js): a failed
// delivery must never leave the conversation wedged busy (the Send button
// stuck as Stop), a send while busy queues instead of double-dispatching, a
// send while the session is still starting must not race a second spawn, and
// an exit event landing mid-failure stays idempotent.
import { test, expect } from "bun:test";
import {
  runSend,
  deliverTurn,
  runSpawn,
  supersedeTurn,
  resultIsCurrent,
  resetTurns,
  resultArrived,
  removeQueued,
  QUEUED,
  SENT,
  SPAWN_FAILED,
  SEND_FAILED,
} from "../src/sendState.js";

/// A conversation-shaped state plus scriptable effects. `deliver` /
/// `ensureSession` default to resolving; override with rejecting or
/// misbehaving fakes per test. Every effect call is recorded.
function harness(overrides = {}) {
  const state = { busy: false, started: false, starting: false };
  const calls = [];
  const errors = [];
  const statuses = [];
  const fx = {
    enqueue: () => calls.push("enqueue"),
    // The spawn effect owns the starting flag (claude.js wraps agent spawns in
    // runSpawn); the fake honors that contract via the same wrapper.
    ensureSession: () => {
      calls.push("ensureSession");
      if (state.started) return Promise.resolve();
      return runSpawn(state, () => {
        state.started = true;
        return Promise.resolve();
      });
    },
    abandonQueue: (why) => calls.push(`abandonQueue:${why}`),
    present: () => calls.push("present"),
    setBusy: (b) => {
      calls.push(`setBusy:${b}`);
      state.busy = b;
    },
    deliver: () => {
      calls.push("deliver");
      return Promise.resolve();
    },
    renderError: (text) => errors.push(text),
    setStatus: (text, cls) => statuses.push(`${text}:${cls ?? ""}`),
    ...overrides,
  };
  return { state, fx, calls, errors, statuses };
}

test("happy path: spawns, presents, delivers, stays busy until the result", async () => {
  const { state, fx, calls, errors } = harness();
  expect(await runSend(state, fx)).toBe(SENT);
  expect(calls).toEqual(["ensureSession", "present", "setBusy:true", "deliver"]);
  expect(state.busy).toBe(true); // the result event clears it, not us
  expect(errors).toEqual([]);
});

test("invoke rejection clears busy and renders the error (the wedge bug)", async () => {
  const { state, fx, errors, statuses } = harness({
    deliver: () => Promise.reject(new Error("agent stopped reading its input (send timed out)")),
  });
  expect(await runSend(state, fx)).toBe(SEND_FAILED);
  expect(state.busy).toBe(false); // was wedged true before the fix
  expect(errors.length).toBe(1);
  expect(errors[0]).toContain("agent stopped reading its input");
  expect(statuses).toContain("error:err");
});

test("double-send guard preserved: busy conversation queues instead of sending", async () => {
  const { state, fx, calls } = harness();
  state.busy = true;
  state.started = true;
  expect(await runSend(state, fx)).toBe(QUEUED);
  expect(calls).toEqual(["enqueue"]);
});

test("send while the session is starting queues rather than racing a second spawn", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { state, fx, calls } = harness({
    ensureSession: () => {
      calls.push("ensureSession");
      return runSpawn(state, () => gate.then(() => (state.started = true)));
    },
  });
  const first = runSend(state, fx);
  // Second Enter lands while agent_spawn is still in flight (busy not yet set).
  const second = runSend(state, fx);
  release();
  const [r1, r2] = await Promise.all([first, second]);
  expect(r1).toBe(SENT);
  expect(r2).toBe(QUEUED);
  expect(calls.filter((c) => c === "ensureSession").length).toBe(1);
  expect(calls.filter((c) => c === "deliver").length).toBe(1);
});

test("spawn failure reports the error and leaves the conversation idle and retryable", async () => {
  const { state, fx, calls, errors, statuses } = harness({
    ensureSession: () => Promise.reject(new Error("spawn failed: no such directory")),
  });
  expect(await runSend(state, fx)).toBe(SPAWN_FAILED);
  expect(state.busy).toBe(false);
  expect(state.starting).toBe(false); // a retry must not be treated as a race
  expect(calls).not.toContain("present");
  expect(calls).not.toContain("deliver");
  expect(errors[0]).toContain("spawn failed");
  expect(statuses).toContain("error:err");
  // And the retry actually proceeds instead of queueing forever.
  fx.ensureSession = () => Promise.resolve();
  expect(await runSend(state, fx)).toBe(SENT);
});

test("exit event racing a failed delivery: clearing busy is idempotent, ends idle", async () => {
  const { state, fx, errors } = harness({
    deliver: () => {
      // claude://exit lands first and clears busy, then the write rejects.
      state.busy = false;
      return Promise.reject(new Error("agent input closed"));
    },
  });
  state.started = true;
  expect(await runSend(state, fx)).toBe(SEND_FAILED);
  expect(state.busy).toBe(false);
  expect(errors[0]).toContain("agent input closed");
});

test("deliverTurn (queue-flush path) clears busy and renders the error on rejection", async () => {
  const { state, fx, errors } = harness({
    deliver: () => Promise.reject(new Error("not attached")),
  });
  state.started = true;
  expect(await deliverTurn(state, fx)).toBe(SEND_FAILED);
  expect(state.busy).toBe(false);
  expect(errors).toEqual(["Error: not attached"]);
});

// --- Queue policy on failure: abandon, never strand or reorder -------------

test("delivery failure abandons the queue so later rows can't outlive or outrun the error", async () => {
  const { state, fx, calls } = harness({
    deliver: () => Promise.reject(new Error("agent stopped reading its input")),
  });
  state.started = true;
  expect(await runSend(state, fx)).toBe(SEND_FAILED);
  // Queued rows are marked "not sent" — they must not sit as "queued" forever,
  // and the user's next Enter must not jump ahead of silently-parked rows.
  expect(calls).toContain("abandonQueue:send failed");
  expect(state.busy).toBe(false);
});

test("spawn failure abandons messages queued while the session was starting", async () => {
  const { state, fx, calls } = harness({
    ensureSession: () =>
      runSpawn(state, () => Promise.reject(new Error("spawn failed"))),
  });
  expect(await runSend(state, fx)).toBe(SPAWN_FAILED);
  expect(calls).toContain("abandonQueue:session failed to start");
  expect(state.starting).toBe(false);
  expect(state.busy).toBe(false);
});

// --- runSpawn: the spawn path itself owns the starting flag ----------------
// resumeSession / the resume card / startBackgroundConv call startSession
// directly, without going through runSend — the guard has to live in the
// spawn, not in the send.

test("a resume-path spawn sets starting so a concurrent send queues instead of double-spawning", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { state, fx, calls } = harness();
  // Resume card clicked: spawn starts outside runSend.
  const resume = runSpawn(state, () => gate.then(() => (state.started = true)));
  expect(state.starting).toBe(true);
  // Enter lands mid-resume.
  expect(await runSend(state, fx)).toBe(QUEUED);
  expect(calls).toEqual(["enqueue"]); // no second ensureSession/spawn
  release();
  await resume;
  expect(state.starting).toBe(false);
});

test("re-entrant spawn throws instead of minting a second agent", async () => {
  const state = { busy: false, started: false, starting: false };
  let release;
  const gate = new Promise((r) => (release = r));
  const first = runSpawn(state, () => gate);
  await expect(runSpawn(state, () => Promise.resolve())).rejects.toThrow(/already starting/);
  release();
  await first;
  expect(state.starting).toBe(false);
});

test("exit racing the spawn: send reports spawn failure, abandons queue, stays retryable", async () => {
  const { state, fx, calls, errors } = harness({
    ensureSession: () =>
      runSpawn(state, () => {
        // claude://exit for the old agent lands mid-spawn and the spawn fails.
        state.started = false;
        state.busy = false;
        return Promise.reject(new Error("agent exited during spawn"));
      }),
  });
  expect(await runSend(state, fx)).toBe(SPAWN_FAILED);
  expect(state.busy).toBe(false);
  expect(state.starting).toBe(false);
  expect(errors[0]).toContain("exited during spawn");
  expect(calls).toContain("abandonQueue:session failed to start");
  // The next Enter proceeds instead of queueing forever.
  fx.ensureSession = () => {
    state.started = true;
    return Promise.resolve();
  };
  expect(await runSend(state, fx)).toBe(SENT);
});

// --- Turn accounting: superseded turns' results must not touch live state ---
// Results arrive in order but carry no correlation id. When a busy turn is
// orphaned (failed interrupt) or a bookkeeping send (/rename) will produce a
// result of its own, the next result(s) belong to those, not to the turn the
// user is watching.

test("a superseded turn's result is swallowed exactly once", () => {
  const state = {};
  expect(resultIsCurrent(state)).toBe(true); // default: results are live
  supersedeTurn(state);
  expect(resultIsCurrent(state)).toBe(false); // the orphan's result
  expect(resultIsCurrent(state)).toBe(true); // the next real one
});

test("failed-interrupt recovery: the old turn's late result cannot clear the new turn's busy", async () => {
  const { state, fx } = harness();
  state.started = true;
  await deliverTurn(state, fx); // turn 1 in flight
  expect(state.busy).toBe(true);
  // Interrupt write fails: recovery supersedes turn 1 and frees the composer.
  supersedeTurn(state);
  state.busy = false;
  await deliverTurn(state, fx); // turn 2 in flight
  expect(state.busy).toBe(true);
  // Turn 1's late result arrives first: stale, must not clear busy/flush.
  expect(resultIsCurrent(state)).toBe(false);
  // Turn 2's result is the live one.
  expect(resultIsCurrent(state)).toBe(true);
});

test("a /rename result cannot clear busy for an unrelated in-flight turn", async () => {
  const { state, fx } = harness();
  state.started = true;
  supersedeTurn(state); // rename dispatched while idle
  await deliverTurn(state, fx); // user's real turn starts before rename's result lands
  expect(resultIsCurrent(state)).toBe(false); // rename's result: swallowed
  expect(resultIsCurrent(state)).toBe(true); // the real turn's result
});

test("a stale result while idle still drains the queue (failed-interrupt path can't strand rows)", () => {
  // turn 1 busy, B queued; interrupt fails → supersede + busy=false; the
  // orphan's result arrives: swallowed, but it is also the only pump the
  // queue has left — the session is alive and idle, so B must dispatch now.
  const state = { busy: false };
  const flushed = [];
  supersedeTurn(state);
  expect(resultArrived(state, { flushQueue: () => flushed.push("flush") })).toBe(false);
  expect(flushed).toEqual(["flush"]);
  // The next (live) result behaves normally and the handler does its own flush.
  expect(resultArrived(state, { flushQueue: () => flushed.push("flush") })).toBe(true);
  expect(flushed).toEqual(["flush"]);
});

test("a stale result while a new turn is busy does not flush the queue under it", () => {
  const state = { busy: true };
  const flushed = [];
  supersedeTurn(state);
  expect(resultArrived(state, { flushQueue: () => flushed.push("flush") })).toBe(false);
  expect(flushed).toEqual([]); // turn 2's own result will do the draining
});

test("cancel-mid-flight cannot evict the next queued message (identity removal)", async () => {
  const A = { text: "A" };
  const B = { text: "B" };
  const queue = [A, B];
  const { state, fx } = harness({
    deliver: () => {
      // The user clicks A's × while A's delivery is in flight: the cancel
      // button splices by identity, exactly like enqueueMessage's handler.
      const i = queue.indexOf(A);
      if (i >= 0) queue.splice(i, 1);
      return Promise.resolve();
    },
  });
  state.started = true;
  expect(await deliverTurn(state, fx)).toBe(SENT);
  // Post-delivery cleanup must remove A by identity — a positional shift()
  // here would silently evict B, stranding it as "queued" forever.
  expect(removeQueued(queue, A)).toBe(false); // already gone (canceled)
  expect(queue).toEqual([B]);
});

test("removeQueued removes exactly the delivered item when it is still queued", () => {
  const A = { text: "A" };
  const B = { text: "B" };
  const queue = [A, B];
  expect(removeQueued(queue, A)).toBe(true);
  expect(queue).toEqual([B]);
  expect(removeQueued(queue, A)).toBe(false); // idempotent
  expect(queue).toEqual([B]);
});

test("resetTurns clears pending staleness so a lost stale result can't eat a live one", () => {
  const state = {};
  supersedeTurn(state);
  supersedeTurn(state);
  resetTurns(state); // exit / attach / reset: outstanding results are void
  expect(resultIsCurrent(state)).toBe(true);
});
