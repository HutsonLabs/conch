// Reconnect re-attach for the browser bridge (pure, so it's unit-tested).
//
// A WS gap — socket reopen after laptop sleep, or a server "resync" frame —
// means two things for agent chat: every claude:// event broadcast during the
// gap is gone from the wire (agents have no seq/replay ring; the full-replay
// attach IS their catch-up mechanism), and if the gap outlived the server's
// disconnect grace, this client's anchor claims were dropped while the
// attachment kept streaming — leaving it fair game for the next GUI reload's
// reap_orphans (the reload-detach-all sev-4's recurrence shape). Re-issuing
// agent_attach fixes both: it replays the stream from the top and re-claims
// the anchor via the dispatch bridge.
//
// Which conversations: every one attached to an agent, visible or background —
// the gap severed them all equally. `started` is the "we hold a stream" flag
// (cleared on exit/stop/reset); agentId binds the conversation to an agent.
// Both must hold: a welcome screen, a stopped session, or a mid-resume
// conversation has nothing to re-attach to.
export function reattachTargets(convs) {
  return [...convs.values()].filter((c) => c.started && c.agentId);
}

/// One re-attach pass: re-attach every target, sequentially (one full-replay
/// broadcast at a time, not a thundering herd), reporting per-conversation
/// failures without aborting the rest.
export async function runReattachPass(convs, attach, onError) {
  for (const conv of reattachTargets(convs)) {
    try {
      await attach(conv);
    } catch (err) {
      onError?.(conv, err);
    }
  }
}

/// The resync guard. The server emits a resync frame on EVERY event-pump lag,
/// and each pass broadcasts N full transcripts to ALL clients through the
/// shared broadcast bus — so an unguarded listener lets one lagging client
/// drive a resync→replay→lag→resync feedback loop for everyone, and
/// overlapping passes can interleave attach replies so conv.gen settles on an
/// OLDER attach (whose exit event then never matches: the wedged-conv shape).
///
/// Three rules:
/// - single-flight: at most one pass runs at a time, so per-conversation
///   attaches are strictly ordered and the last pass's gen always wins;
/// - trailing coalesce: any number of resyncs during a pass become exactly
///   one follow-up pass (the running pass may already have re-attached some
///   conversations before the new gap opened);
/// - rate limit: lag-triggered passes run at most once per minLagIntervalMs
///   (a lag frame inside the window is dropped outright — the follow-up
///   coalesce only applies to accepted triggers). Socket reopens are exempt:
///   a reopen means frames were provably lost, not merely that we fell
///   behind, and reopens are already throttled by the reconnect backoff.
///
/// trigger() resolves with what happened: "ran" | "coalesced" | "rate-limited".
export function makeReattachScheduler(
  runPass,
  { minLagIntervalMs = 5000, now = Date.now } = {},
) {
  let running = false;
  let followUp = false;
  let lastLag = -Infinity;
  return {
    async trigger(reason = "reopen") {
      if (reason === "lag") {
        const t = now();
        if (t - lastLag < minLagIntervalMs) return "rate-limited";
        lastLag = t;
      }
      if (running) {
        followUp = true;
        return "coalesced";
      }
      running = true;
      try {
        do {
          followUp = false;
          await runPass();
        } while (followUp);
      } finally {
        running = false;
      }
      return "ran";
    },
  };
}

/// Mark queued-but-undelivered messages "not sent" (the same marking
/// abandonQueue applies) and hand their rows back. attachAgent rebuilds the
/// transcript from the agent's own stream, which cannot contain messages that
/// were never delivered — the caller re-appends these rows after the replay
/// so user-typed content stays visible instead of silently vanishing.
export function markUnsent(queue, reason) {
  const rows = [];
  for (const it of queue) {
    it.tag.textContent = reason;
    it.tag.classList.add("unsent");
    rows.push(it.row);
  }
  return rows;
}

/// Accumulate held rows across consecutive attaches. attachAgent resolves
/// when the attach invoke returns — BEFORE the replay's hut_replay_end
/// sentinel — so a coalesced follow-up pass can start attach #2 while replay
/// #1 is still streaming and its held rows were never re-appended. Attach #2
/// marks a queue that is by then empty; overwriting the held list with that
/// [] silently loses the user's messages. Carry instead: earlier holds first,
/// then whatever was queued since.
export function carryUnsent(pending, queue, reason) {
  return [...(pending ?? []), ...markUnsent(queue, reason)];
}
