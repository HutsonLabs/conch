// Pins the attach-generation machinery for claude:// events (ui/src/genGate.js).
//
// Every claude://message / claude://stderr / claude://exit event carries the
// attach generation that produced it (minted by agent_attach in
// src-tauri/src/agents.rs), and every replay opens with a hut_replay_begin
// sentinel line — the identifiable head of an attach's stream. The gate
// classifies each incoming gen against the attach the conversation is on:
//
//   "accept" — the stream this conversation is following. Process normally.
//   "drop"   — a superseded stream (a replaced reader's buffered tail, or a
//              stale sentinel/exit): discard deterministically.
//   "adopt"  — a NEWER attach this client didn't start, seen from its HEAD
//              (hut_replay_begin): resync — rebuild the transcript as a
//              replay keyed to that gen and follow it.
//   "resync" — a newer attach joined MID-stream (its head already went by):
//              partial data must never be adopted — drop the event and
//              schedule this client's own full re-attach instead.
//   "buffer" — this client's OWN agent_attach is in flight, so its new gen is
//              unknown: classification of any newer gen is DEFERRED. Nothing
//              newer is processed inside the window, so a concurrent foreign
//              attach can never interleave into the reset log or flip
//              classification mid-stream.
//
// The window machinery: beginAttach opens the window; routeEvent classifies
// and dispatches one event; settleAttach closes the window (with the invoke's
// gen, or null on failure) and re-routes everything buffered, in arrival
// order, now that conv state (gen, started, expectExit) is coherent. conv.gen
// only ever moves FORWARD — gens come from one global monotonic counter, so
// the higher gen is always the reader that holds the anchor's slot — and
// adoption carries the adopted stream's agent id, because adopting makes the
// conversation a re-attach target again and a target re-attaches conv.agentId.
import { test, expect } from "bun:test";
import {
  gateGen,
  routeEvent,
  beginAttach,
  settleAttach,
  adoptState,
  resetReplayState,
} from "../src/genGate.js";

// Recording hooks: every action the router takes lands in `acts`.
function harness() {
  const acts = [];
  const hooks = {
    process: (conv, ev) => acts.push(["process", ev.gen, ev.kind ?? "message", conv.gen]),
    // Mirrors claude.js's hook: the whole event, so the adopted stream's agent
    // id travels with its gen.
    adopt: (conv, gen, ev) => {
      acts.push(["adopt", gen]);
      adoptState(conv, gen, ev?.agentId);
    },
    resync: () => acts.push(["resync"]),
  };
  return { acts, hooks };
}

const msg = (gen, extra = {}) => ({ kind: "message", gen, head: false, ...extra });
const head = (gen, extra = {}) => msg(gen, { head: true, ...extra });
const exit = (gen) => ({ kind: "exit", gen });

// --- classification table ----------------------------------------------------

test("untagged event (legacy emitter) is accepted", () => {
  expect(gateGen({ gen: 7, attachPending: false }, undefined)).toBe("accept");
  expect(gateGen({ gen: 7, attachPending: false }, null)).toBe("accept");
});

test("event matching the current gen is accepted", () => {
  expect(gateGen({ gen: 7, attachPending: false }, 7)).toBe("accept");
});

test("stale gen is dropped (replaced reader's buffered lines)", () => {
  expect(gateGen({ gen: 7, attachPending: false }, 6)).toBe("drop");
  expect(gateGen({ gen: 7, attachPending: false }, 1)).toBe("drop");
});

test("stale gen is dropped even mid-own-attach (old tail draining during re-attach)", () => {
  expect(gateGen({ gen: 7, attachPending: true }, 7)).toBe("drop");
  expect(gateGen({ gen: 7, attachPending: true }, 3)).toBe("drop");
});

test("EVERY newer gen during own attach is buffered, never processed", () => {
  // The window's own new gen is unknown until the invoke resolves, so a
  // newer gen could equally be this client's replay or a concurrent foreign
  // attach. Accepting any of it is how a foreign stream interleaves into the
  // reset log and flips classification mid-stream — defer instead.
  expect(gateGen({ gen: 7, attachPending: true }, 8)).toBe("buffer");
  expect(gateGen({ gen: 7, attachPending: true }, 9)).toBe("buffer");
  expect(gateGen({ gen: null, attachPending: true }, 1)).toBe("buffer");
});

test("newer gen at replay head, no own attach in flight, is adopted", () => {
  expect(gateGen({ gen: 7, attachPending: false }, 8, { head: true })).toBe("adopt");
  expect(gateGen({ gen: null, attachPending: false }, 3, { head: true })).toBe("adopt");
});

test("newer gen MID-stream is never adopted — resync via own re-attach", () => {
  // Joining a replay from the middle (head lost to a WS gap or a dropped
  // lag trigger) would build a permanent partial transcript.
  expect(gateGen({ gen: 7, attachPending: false }, 9)).toBe("resync");
  expect(gateGen({ gen: null, attachPending: false }, 3)).toBe("resync");
});

test("after adopting, the adopted gen is current: equal accepted, older dropped", () => {
  const conv = { gen: 8, attachPending: false };
  expect(gateGen(conv, 8)).toBe("accept"); // sentinel/exit for the adopted attach lands
  expect(gateGen(conv, 7)).toBe("drop"); // superseded replay's sentinel cannot end the new one
});

// --- interleaving: foreign attach during own pending window ------------------

test("foreign stream arriving inside own attach window is buffered, then adopted whole from its head on settle", () => {
  // A (this client, will resolve gen 8) and B (gen 9) re-attach after the
  // same blip — the resync-herd shape. B's whole stream lands inside A's
  // window. Nothing may process mid-window; on settle, B's gen-9 stream is
  // adopted FROM ITS HEAD (it displaced A's reader backend-side, so it is
  // the stream to follow), and A's own gen-8 lines are dropped as stale.
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  expect(routeEvent(conv, head(9), hooks)).toBe("buffer");
  expect(routeEvent(conv, msg(9), hooks)).toBe("buffer");
  expect(routeEvent(conv, msg(8), hooks)).toBe("buffer");
  expect(acts).toEqual([]); // mid-stream flip impossible: no processing in-window
  settleAttach(conv, 8, hooks);
  expect(acts).toEqual([
    ["adopt", 9],
    ["process", 9, "message", 9], // B's head sentinel processes under the adopted gen
    ["process", 9, "message", 9],
    // A's own gen-8 line: superseded by the adoption — dropped, not processed
  ]);
  expect(conv.gen).toBe(9);
  expect(conv.attachPending).toBe(false);
});

test("own replay buffered during the window replays in order on settle", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  routeEvent(conv, head(8), hooks);
  routeEvent(conv, msg(8), hooks);
  expect(acts).toEqual([]);
  settleAttach(conv, 8, hooks);
  expect(acts).toEqual([
    ["process", 8, "message", 8],
    ["process", 8, "message", 8],
  ]);
  expect(conv.gen).toBe(8);
});

test("foreign stream buffered WITHOUT its head resyncs on settle instead of adopting partial data", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  routeEvent(conv, msg(9), hooks); // head lost before the window opened
  settleAttach(conv, 8, hooks);
  expect(acts).toEqual([["resync"]]);
  expect(conv.gen).toBe(8); // never flipped onto partial data
});

// --- interleaving: exit ordering ---------------------------------------------

test("exit arriving before own invoke resolves is buffered and lands on coherent state", () => {
  // A history-only replay of a dead agent can finish before agent_attach
  // returns. Processing that exit against the OLD conv state fires a false
  // death alarm; buffering defers it until gen/started/expectExit are set.
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  routeEvent(conv, head(8), hooks);
  routeEvent(conv, exit(8), hooks);
  expect(acts).toEqual([]);
  conv.expectExit = true; // attachAgent sets state BEFORE settling
  settleAttach(conv, 8, hooks);
  expect(acts).toEqual([
    ["process", 8, "message", 8],
    ["process", 8, "exit", 8], // processed only after settle, under gen 8
  ]);
});

test("stale exit is dropped; exit for the current gen is accepted", () => {
  const conv = { gen: 8, attachPending: false, started: true };
  const { acts, hooks } = harness();
  expect(routeEvent(conv, exit(7), hooks)).toBe("drop");
  expect(routeEvent(conv, exit(8), hooks)).toBe("accept");
  expect(acts).toEqual([["process", 8, "exit", 8]]);
});

test("newer exit mid-stream resyncs rather than blindly ending the current view", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  expect(routeEvent(conv, exit(9), hooks)).toBe("resync");
  expect(acts).toEqual([["resync"]]);
});

// --- attach invoke failure ----------------------------------------------------

test("failed attach still gives buffered events their normal treatment (complete foreign stream adopts)", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  routeEvent(conv, head(9), hooks);
  routeEvent(conv, msg(9), hooks);
  const adopted = settleAttach(conv, null, hooks);
  expect(adopted).toBe(true);
  expect(conv.gen).toBe(9);
  expect(acts[0]).toEqual(["adopt", 9]);
});

test("failed attach with nothing usable buffered reports no adoption (caller exits replay + heals)", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { hooks } = harness();
  beginAttach(conv);
  const adopted = settleAttach(conv, null, hooks);
  expect(adopted).toBe(false);
  expect(conv.gen).toBe(7);
  expect(conv.attachPending).toBe(false);
});

test("a deferred resync cannot start a new attach inside settleAttach's drain", async () => {
  // Re-entrancy. trigger(), runReattachPass and attachAgent all run
  // synchronously up to their first await, so a resync verdict reached DURING
  // the drain would synchronously open a fresh attach inside the old one's
  // unwind — and the caller's endReplay would then land on a conversation
  // already in a new replay, flipping conv.replaying false: replayed
  // control_requests render as live permission cards for answered prompts,
  // replayed results re-fire notifications, and the held "not sent" rows land
  // above the replay instead of below. claude.js's scheduleResync hops a
  // microtask for exactly this; the ordering it relies on is pinned here.
  const order = [];
  const conv = { gen: 7, attachPending: false, started: true, agentId: "ag_1" };
  const hooks = {
    process: () => {},
    adopt: () => {},
    resync: () =>
      queueMicrotask(() => {
        order.push("healing pass");
        beginAttach(conv); // the new attach a pass would open
      }),
  };
  beginAttach(conv);
  routeEvent(conv, msg(9), hooks); // mid-stream foreign line: buffered
  // attachAgent's failure path, in shape: settle, then unwind replay mode.
  const adopted = settleAttach(conv, null, hooks);
  order.push("settle returned");
  expect(adopted).toBe(false);
  expect(conv.attachPending).toBe(false); // no attach was opened mid-drain
  order.push("endReplay");
  await new Promise((r) => setTimeout(r, 0));
  expect(order).toEqual(["settle returned", "endReplay", "healing pass"]);
});

// --- adoption state + queued-rows carry --------------------------------------

test("adoptState: live view keeps the death alarm; dead/never-started view expects the close", () => {
  const live = { gen: 7, started: true };
  adoptState(live, 9);
  expect(live).toMatchObject({ gen: 9, started: true, expectExit: false });

  const hist = { gen: 7, started: false };
  adoptState(hist, 9);
  expect(hist).toMatchObject({ gen: 9, started: true, expectExit: true });
});

test("adoptState takes the adopted stream's agent id, so the view rebinds to the agent the anchor now reads", () => {
  // The ping-pong this prevents: client B hits Resume on the anchor (spawns
  // ag_new, leaves ag_old running); A adopts B's stream but keeps ag_old, and
  // `started = true` makes A a re-attach target again — so A's next resync
  // re-attaches ag_old, which wins the anchor slot, closes ag_new's reader for
  // EVERY client, repoints the anchor's writer at the wrong FIFO (the user's
  // next message is silently lost) and persists the stale id. Then B adopts
  // and flips it back, clearing both clients' logs on every hop.
  const conv = { gen: 7, started: true, agentId: "ag_old" };
  adoptState(conv, 9, "ag_new");
  expect(conv).toMatchObject({ gen: 9, started: true, agentId: "ag_new" });
});

test("adoptState ignores a missing agent id instead of clobbering a good one", () => {
  // An untagged/partial payload must not unbind the conversation: agentId null
  // is exactly what disqualifies it as a re-attach target.
  const conv = { gen: 7, started: true, agentId: "ag_1" };
  adoptState(conv, 8, null);
  expect(conv.agentId).toBe("ag_1");
  adoptState(conv, 9, undefined);
  expect(conv.agentId).toBe("ag_1");
  expect(conv.gen).toBe(9);
});

test("routeEvent hands the whole event to adopt, so the agent id reaches adoptState", () => {
  const conv = { gen: 7, attachPending: false, started: true, agentId: "ag_old" };
  const { acts, hooks } = harness();
  expect(routeEvent(conv, head(9, { agentId: "ag_new" }), hooks)).toBe("adopt");
  expect(acts).toEqual([["adopt", 9], ["process", 9, "message", 9]]);
  expect(conv.agentId).toBe("ag_new");
});

// --- monotonic gen ------------------------------------------------------------

test("settleAttach never moves conv.gen backward onto a closed reader", () => {
  // Two of this client's own attaches race (a manual re-attach against a
  // scheduler pass — single-flight only orders passes against each other) and
  // resolve out of order. Gens come from one global monotonic counter
  // (agents.rs AgentState.gen), so the higher one is always the reader that
  // holds the anchor slot; settling back onto the lower one parks the view on
  // a reader that was closed and will never emit again — not even an exit.
  const conv = { gen: 9, attachPending: false, started: true };
  const { hooks } = harness();
  beginAttach(conv);
  expect(settleAttach(conv, 8, hooks)).toBe(false);
  expect(conv.gen).toBe(9);
  // …and the live stream still classifies as current, rather than as "newer".
  expect(gateGen(conv, 9)).toBe("accept");
  expect(gateGen(conv, 8)).toBe("drop");
});

test("settleAttach still advances conv.gen for a strictly newer own attach", () => {
  const conv = { gen: 7, attachPending: false, started: true };
  const { hooks } = harness();
  beginAttach(conv);
  expect(settleAttach(conv, 8, hooks)).toBe(false); // the drain adopted nothing
  expect(conv.gen).toBe(8);
});

test("a stale own attach still drains its buffer, and a buffered newer stream wins", () => {
  // The out-of-order case with events in the window: dropping the settle must
  // not drop the buffer, and the newest stream is still the one to follow.
  const conv = { gen: 9, attachPending: false, started: true };
  const { acts, hooks } = harness();
  beginAttach(conv);
  routeEvent(conv, head(10), hooks);
  const adopted = settleAttach(conv, 8, hooks);
  expect(adopted).toBe(true);
  expect(conv.gen).toBe(10);
  expect(acts[0]).toEqual(["adopt", 10]);
});

test("resetReplayState carries queued rows as 'not sent' and enters replay bookkeeping", () => {
  const mkRow = (name) => ({
    row: name,
    tag: { textContent: "", classList: { added: [], add(c) { this.added.push(c); } } },
  });
  const q1 = mkRow("q1");
  const conv = {
    gen: 7,
    pendingUnsent: ["held-from-prev-attach"],
    queue: [q1],
    replaying: false,
    replayReq: { stale: true },
    replayBusy: true,
    liveMsg: {},
    liveBlocks: { a: 1 },
    contextPct: 42,
  };
  resetReplayState(conv, "not sent — stream re-attached");
  expect(conv.pendingUnsent).toEqual(["held-from-prev-attach", "q1"]);
  expect(conv.queue).toEqual([]);
  expect(q1.tag.textContent).toBe("not sent — stream re-attached");
  expect(q1.tag.classList.added).toContain("unsent");
  expect(conv.replaying).toBe(true);
  expect(conv.replayReq).toBe(null);
  expect(conv.replayBusy).toBe(false);
  expect(conv.liveMsg).toBe(null);
  expect(conv.liveBlocks).toEqual({});
  expect(conv.contextPct).toBe(null);
});
