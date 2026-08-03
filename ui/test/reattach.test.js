// Pins the browser bridge's reconnect re-attach (ui/src/reattach.js): after
// any WS gap (socket reopen after sleep, server resync frame) the backend may
// have expired this client's anchor claims — and claude:// events from the
// gap are gone from the wire for good. Every conversation attached to an
// agent must re-issue agent_attach: the full-replay attach rebuilds the
// transcript AND re-claims the anchor on the server, which is what keeps the
// next GUI reload's reap_orphans from severing the stream (the
// reload-detach-all sev-4 recurrence).
import { test, expect } from "bun:test";
import { reattachTargets } from "../src/reattach.js";

function conv(key, over = {}) {
  return { key, started: false, agentId: null, ...over };
}

test("every conversation attached to an agent is a re-attach target", () => {
  const convs = new Map([
    ["a1", conv("a1", { started: true, agentId: "ag_1" })],
    ["a2", conv("a2", { started: true, agentId: "ag_2" })],
  ]);
  expect(reattachTargets(convs).map((c) => c.key)).toEqual(["a1", "a2"]);
});

test("a conversation that never attached is not re-attached", () => {
  const convs = new Map([
    // Welcome screen / resume card: nothing to re-attach to.
    ["idle", conv("idle")],
    // Session ended (agent stopped, claude://exit): started is false; a
    // re-attach would resurrect a stream the UI already declared dead.
    ["exited", conv("exited", { started: false, agentId: "ag_dead" })],
    // Mid-resume: log shows history but no agent is bound yet.
    ["resuming", conv("resuming", { started: true, agentId: null })],
    ["live", conv("live", { started: true, agentId: "ag_live" })],
  ]);
  expect(reattachTargets(convs).map((c) => c.key)).toEqual(["live"]);
});

test("background conversations re-attach too, not just the visible one", () => {
  // The registry holds every workspace's conversation; a gap severs them all,
  // so target selection must not depend on which one is mounted.
  const bg = conv("bg", { started: true, agentId: "ag_bg" });
  const fg = conv("fg", { started: true, agentId: "ag_fg" });
  const convs = new Map([["bg", bg], ["fg", fg]]);
  expect(reattachTargets(convs)).toContain(bg);
  expect(reattachTargets(convs)).toContain(fg);
});

// --- Resync scheduling: single-flight, coalesce, rate-limit ----------------
// The server emits a resync frame on EVERY pump lag, and one re-attach pass
// broadcasts N full transcripts to ALL clients through the shared event bus —
// an unguarded listener turns one lagging client into a resync→replay→lag
// feedback loop, and overlapping passes can settle conv.gen on an older
// attach. The scheduler is the guard: one pass at a time, a resync during a
// pass coalesces into exactly one follow-up, lag-triggered passes are
// rate-limited (socket reopens are not).
import { makeReattachScheduler, runReattachPass, markUnsent } from "../src/reattach.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("concurrent resyncs collapse into one pass plus one coalesced follow-up", async () => {
  let starts = 0;
  let release;
  const sched = makeReattachScheduler(
    () => new Promise((r) => { starts++; release = r; }),
  );
  const first = sched.trigger("reopen");
  expect(starts).toBe(1);
  // A burst of resyncs mid-pass: no new pass starts, and they coalesce into
  // exactly ONE follow-up, not one each.
  sched.trigger("reopen");
  sched.trigger("reopen");
  sched.trigger("reopen");
  expect(starts).toBe(1);
  release();
  await tick();
  expect(starts).toBe(2); // the single follow-up
  release();
  await first;
  await tick();
  expect(starts).toBe(2); // and nothing after it
});

test("lag-frame passes are rate-limited; socket reopens are exempt", async () => {
  let t = 0;
  let passes = 0;
  const sched = makeReattachScheduler(async () => { passes++; }, {
    minLagIntervalMs: 5000,
    now: () => t,
  });
  await sched.trigger("lag");
  expect(passes).toBe(1);
  t = 1000;
  await sched.trigger("lag"); // inside the window: dropped, no follow-up debt
  expect(passes).toBe(1);
  t = 4999;
  await sched.trigger("lag");
  expect(passes).toBe(1);
  // A reopen is a REAL gap (frames provably lost) — never rate-limited.
  await sched.trigger("reopen");
  expect(passes).toBe(2);
  t = 6000;
  await sched.trigger("lag"); // window elapsed since the last lag pass
  expect(passes).toBe(3);
});

test("a later pass's attach settles conv.gen, never an earlier one", async () => {
  // The race the single-flight prevents: if passes overlapped, pass 1's slow
  // attach reply could land AFTER pass 2's and regress conv.gen to the older
  // attach (whose exit event then never matches — the wedged-conv shape).
  const conv = { key: "k", started: true, agentId: "ag_x", gen: 0 };
  const convs = new Map([["k", conv]]);
  let call = 0;
  const settlers = [];
  const attach = (c) =>
    new Promise((res) => {
      const mine = ++call;
      settlers.push(() => { c.gen = mine; res(); });
    });
  const sched = makeReattachScheduler(() => runReattachPass(convs, attach));
  const p1 = sched.trigger("reopen");
  await tick();
  sched.trigger("reopen"); // coalesces; will run as the follow-up pass
  settlers.shift()(); // pass 1's attach settles first (gen 1)…
  await tick();
  settlers.shift()(); // …then pass 2's (gen 2), strictly after
  await p1;
  expect(conv.gen).toBe(2);
});

test("pass errors are reported per conversation and do not stop the pass", async () => {
  const a = { key: "a", started: true, agentId: "ag_a" };
  const b = { key: "b", started: true, agentId: "ag_b" };
  const convs = new Map([["a", a], ["b", b]]);
  const attached = [];
  const failed = [];
  await runReattachPass(
    convs,
    async (c) => {
      if (c.key === "a") throw new Error("boom");
      attached.push(c.key);
    },
    (c) => failed.push(c.key),
  );
  expect(attached).toEqual(["b"]);
  expect(failed).toEqual(["a"]);
});

// --- Queued messages across a re-attach ------------------------------------
// attachAgent rebuilds the transcript from the agent's own stream; messages
// still queued were never delivered and are NOT in that stream. Silently
// clearing them loses user-typed content on any WS blip — they must survive
// as visible "not sent" rows instead.

function queueItem(text) {
  const classes = new Set();
  return {
    text,
    images: [],
    row: { text },
    tag: { textContent: "queued", classList: { add: (c) => classes.add(c), has: (c) => classes.has(c) } },
  };
}

test("queued rows survive a resync re-attach as visible not-sent markers", () => {
  const queue = [queueItem("fix the bug"), queueItem("and add a test")];
  const rows = markUnsent(queue, "not sent — stream re-attached");
  // The rows come back for re-appending after the replay rebuild (the log was
  // cleared), each marked unsent — content stays visible, nothing silently
  // vanishes.
  expect(rows.map((r) => r.text)).toEqual(["fix the bug", "and add a test"]);
  for (const it of queue) {
    expect(it.tag.textContent).toBe("not sent — stream re-attached");
    expect(it.tag.classList.has("unsent")).toBe(true);
  }
});

// --- Held rows across CONSECUTIVE attaches ----------------------------------
// attachAgent resolves when the invoke returns — BEFORE the replay's
// hut_replay_end sentinel — so a coalesced follow-up pass legally starts
// attach #2 mid-replay #1. The rows attach #1 held must survive attach #2's
// own (now empty-queue) marking: carry accumulates, never overwrites.
import { carryUnsent } from "../src/reattach.js";

test("rows held by one attach survive a consecutive attach with an empty queue", () => {
  const queue = [queueItem("do the thing")];
  // Attach #1: queue drains into held rows.
  let pending = carryUnsent(null, queue, "not sent — stream re-attached");
  expect(pending.map((r) => r.text)).toEqual(["do the thing"]);
  // Attach #2 (coalesced follow-up, mid-replay #1): queue is now empty; the
  // held rows must ride through, not be overwritten with [].
  pending = carryUnsent(pending, [], "not sent — stream re-attached");
  expect(pending.map((r) => r.text)).toEqual(["do the thing"]);
});

test("rows queued between attaches accumulate behind the earlier ones", () => {
  let pending = carryUnsent(null, [queueItem("first")], "not sent");
  // The user typed again mid-replay; attach #2 abandons that too.
  pending = carryUnsent(pending, [queueItem("second")], "not sent");
  expect(pending.map((r) => r.text)).toEqual(["first", "second"]);
});
