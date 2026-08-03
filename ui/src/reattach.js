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
//
// Single-conv predicate because claude.js needs the same question answered for
// ONE conversation ("may I schedule a healing pass for this?"): a conv that is
// not a target would trigger passes that, by definition, never touch it — its
// gen never changes, so the next event triggers again, forever, and each of
// those triggers is a GLOBAL pass that clears and rebuilds every other
// conversation's log. Two copies of the condition would drift; there is one.
export function isReattachTarget(conv) {
  return !!(conv && conv.started && conv.agentId);
}

export function reattachTargets(convs) {
  return [...convs.values()].filter(isReattachTarget);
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
/// - rate limit: lag-triggered passes run at most once per minLagIntervalMs.
///   A lag trigger inside the window is DEFERRED, not dropped: it arms one
///   trailing pass for when the window expires, and any number of further
///   triggers coalesce into that same pass. Dropping outright loses the
///   wakeup whenever the throttled event is the stream's LAST one — a conv
///   stuck on a stale gen whose agent then exits gets exactly one resync,
///   inside the window, and nothing ever arrives to re-trigger: the view sits
///   "attached" and busy for a session that is gone, with queued sends never
///   abandoned. Nothing else re-arms (no timer, no polling); this is it.
///   Socket reopens are exempt: a reopen means frames were provably lost, not
///   merely that we fell behind, and reopens are already throttled by the
///   reconnect backoff.
///
/// trigger() resolves with what happened: "ran" | "coalesced" | "deferred".
/// `setTimer` is injected like `now` so the deferral is unit-testable.
export function makeReattachScheduler(
  runPass,
  { minLagIntervalMs = 5000, now = Date.now, setTimer = setTimeout } = {},
) {
  let running = false;
  let followUp = false;
  let lastLag = -Infinity;
  let trailing = false; // one deferred lag pass is already armed

  async function run() {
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
  }

  return {
    async trigger(reason = "reopen") {
      if (reason === "lag") {
        const t = now();
        const wait = minLagIntervalMs - (t - lastLag);
        if (wait > 0) {
          // Already armed: coalesce into it. The anti-herd property is the
          // arming, not the dropping — a hot stream of resync verdicts still
          // buys exactly one pass per window.
          if (!trailing) {
            trailing = true;
            setTimer(() => {
              trailing = false;
              lastLag = now();
              // No caller to await this one. runReattachPass already reports
              // per-conversation failures; swallow the rest rather than
              // raising an unhandled rejection out of a timer.
              run().catch(() => {});
            }, wait);
          }
          return "deferred";
        }
        lastLag = t;
      }
      return run();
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
