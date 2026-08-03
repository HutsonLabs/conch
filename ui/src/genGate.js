// Attach-generation machinery for claude:// events. Pure (DOM-free); tested
// in ui/test/genGate.test.js. claude.js wires it to the real event listeners
// and supplies hooks that touch the DOM/status machinery.
//
// agent_attach (src-tauri/src/agents.rs) mints a fresh generation for every
// attach and tags every event the resulting reader emits — claude://message
// (including the hut_replay_begin / hut_replay_end sentinels, which travel as
// message lines), claude://stderr, and claude://exit. An anchor has a single
// reader backend-side (gen-ordered: agents.rs install_attachment), but events
// fan out to every client, and a displaced reader's buffered tail can keep
// arriving after it was replaced.
import { carryUnsent } from "./reattach.js";

// Classify one incoming gen against the attach `state` (the conversation) is
// following. `state`: { gen, attachPending }.
//
//   "accept" — the stream this conversation is on. Process normally.
//   "drop"   — a superseded stream: the replaced reader's backlog, or a stale
//              sentinel/exit. Discard; processing it would interleave old
//              lines into a fresh replay or end the wrong replay.
//   "adopt"  — a strictly newer attach this client did NOT start, seen from
//              its HEAD (`head`: the hut_replay_begin sentinel): another
//              client re-attached the anchor and its full replay is streaming
//              at us. The caller must resync onto it — rebuild the transcript
//              as a replay keyed to this gen and take the gen as current, so
//              that attach's sentinel and exit land here too.
//   "resync" — a strictly newer attach joined MID-stream (its head already
//              went by — lost to a WS gap, or to a rate-limited lag trigger).
//              Partial data must never be adopted: drop the event and let the
//              caller schedule this client's OWN full re-attach, which
//              replays from the top with coherent busy/permission state.
//   "buffer" — this client's own agent_attach is in flight (`attachPending`),
//              so its new gen is unknown: a newer gen could equally be our
//              replay or a concurrent foreign attach, and guessing is how a
//              foreign stream interleaves into the reset log — or flips
//              classification mid-stream when the invoke resolves. Defer:
//              hold the event; settleAttach re-routes it once the window
//              closes. Events at or below the OLD gen inside the window are
//              the displaced reader's backlog — drop.
//
// An event with no gen comes from a legacy emitter; both ends ship in one
// binary so this is only a cross-version transient. Accept (old behavior).
export function gateGen(state, gen, { head = false } = {}) {
  if (gen == null) return "accept";
  const cur = state.gen;
  if (state.attachPending) {
    return cur != null && gen <= cur ? "drop" : "buffer";
  }
  if (cur == null || gen > cur) return head ? "adopt" : "resync";
  return gen === cur ? "accept" : "drop";
}

// Classify + act on one event. `ev`: { kind: "message"|"stderr"|"exit", gen,
// agentId?, head?, ...payload }. `hooks`: { process(conv, ev),
// adopt(conv, gen, ev), resync(conv) }. adopt runs BEFORE processing the head
// event, so the head sentinel (and everything after it) processes under the
// adopted gen. The whole event goes to adopt because the gen alone is not
// enough to describe the stream being adopted — the agent id on it is the
// agent the anchor now reads from, and a view that adopts the stream while
// keeping its old agentId re-attaches the WRONG agent on its next resync.
// Returns the verdict.
export function routeEvent(conv, ev, hooks) {
  const verdict = gateGen(conv, ev.gen, { head: !!ev.head });
  switch (verdict) {
    case "drop":
      break;
    case "buffer":
      (conv.pendingBuf ??= []).push(ev);
      break;
    case "resync":
      hooks.resync(conv);
      break;
    case "adopt":
      hooks.adopt(conv, ev.gen, ev);
      hooks.process(conv, ev);
      break;
    default:
      hooks.process(conv, ev);
  }
  return verdict;
}

// Open the own-attach window: everything newer than the (old) current gen is
// deferred until the invoke resolves.
export function beginAttach(conv) {
  conv.attachPending = true;
  conv.pendingBuf = [];
}

// Close the window and give every deferred event its final classification, in
// arrival order, through the normal router. `gen` is the invoke's result, or
// null when the invoke failed (the buffer still gets its normal treatment: a
// complete foreign stream adopts; a partial one schedules resync).
//
// Call only after conv state is coherent for the new attach — gen aside,
// that's `started` and `expectExit` — so a buffered exit lands on the state
// it belongs to instead of the pre-attach leftovers.
//
// Returns true if the drain adopted a gen other than the one settled on (the
// caller's own attach was superseded, or its failure was healed by a
// buffered foreign stream).
export function settleAttach(conv, gen, hooks) {
  conv.attachPending = false;
  // Monotonic, never a plain assignment: two of THIS client's own attaches can
  // be in flight against each other (a manual re-attach racing a scheduler
  // pass — single-flight only orders passes against each other, not passes
  // against user action), and they can resolve out of order. The backend mints
  // gens from one global AtomicU64 (agents.rs AgentState.gen), so the higher
  // gen is always the reader that won the anchor's slot; settling back onto
  // the lower one parks the view on a reader that was already closed and will
  // never emit another line — not even an exit.
  if (gen != null && (conv.gen == null || gen > conv.gen)) conv.gen = gen;
  const buf = conv.pendingBuf ?? [];
  conv.pendingBuf = null;
  const before = conv.gen;
  for (const ev of buf) routeEvent(conv, ev, hooks);
  return conv.gen !== before;
}

// The data half of adopting a foreign attach (the caller pairs it with its
// transcript rebuild). Whether the new attach's stream closing means
// anything: if this client was following a live session, a close is that
// session dying — alarm as usual. If it wasn't (the agent already exited
// here, or never started), the foreign attach is a history-only replay and
// its close is the expected end of the recording.
//
// The agent id MUST come along. `started = true` makes this conversation a
// re-attach target again (reattach.isReattachTarget), and a target re-attaches
// conv.agentId: keeping the old id after adopting a stream from a different
// agent (the Resume case — a new agent spawned while the old one kept running)
// makes the next resync pass re-attach the STALE agent, which wins the anchor
// slot back, closes the live agent's reader for every client, repoints the
// anchor's writer at the wrong FIFO (the user's next message goes nowhere) and
// persists the stale id — then the other client adopts and flips it back, a
// ping-pong that clears both logs on every hop. A missing id is ignored rather
// than written: clobbering a good id with null unbinds the conversation.
export function adoptState(conv, gen, agentId) {
  conv.gen = gen;
  if (agentId != null) conv.agentId = agentId;
  conv.expectExit = !conv.started;
  conv.started = true;
}

// The data half of resetting a conversation for a replay rebuild (own attach
// or adoption): carry queued-but-undelivered rows as "not sent" (endReplay
// re-appends them after the rebuilt transcript), void live-render state, and
// enter replay bookkeeping. The caller clears the DOM around this.
export function resetReplayState(conv, note) {
  conv.pendingUnsent = carryUnsent(conv.pendingUnsent, conv.queue, note);
  conv.queue = [];
  conv.liveMsg = null;
  conv.liveBlocks = {};
  conv.contextPct = null;
  conv.replaying = true;
  conv.replayReq = null;
  conv.replayBusy = false;
}
