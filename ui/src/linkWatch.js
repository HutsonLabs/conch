// A remote terminal's dropped connection, and the way back.
//
// Zed's shape, sized for a terminal: when the link under a shell dies (the
// backend's `pty://exit` says `lost`, not a plain exit) we don't print
// "[process exited]" and leave a frozen screen — we try to get the shell back
// on our own, a few times, quickly, and only then stop and ask. Zed asks in a
// window modal; a terminal pane asks in a card over its own screen, because
// the other tabs (a local shell, the editor) are still perfectly usable and
// have no business being blocked.
//
// Pure: the attempt and the timers are injected, the phases go out through
// onChange, and terminals.js does the drawing. Phases:
//   live     — nothing to show
//   waiting  — attempt `attempt` of `of` starts at `at`, counted from `from` (ms epochs)
//   trying   — attempt in flight (`attempt` of `of`; 0 of 0 for a manual one)
//   down     — gave up (`error`), or the user cancelled (`cancelled`)

/// Three automatic attempts (Zed's MAX_RECONNECT_ATTEMPTS), the first almost
/// at once — a wifi hop is usually back by then — and the rest spaced out so
/// a host that is rebooting gets a chance to come up.
export const RETRY_DELAYS = [500, 3000, 8000];

export function createLinkWatch({
  attempt,
  onChange = () => {},
  delays = RETRY_DELAYS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
}) {
  let state = { phase: "live" };
  let timer = null;
  // Bumped by every transition that makes an in-flight attempt's outcome
  // irrelevant (clear, a newer attempt). Cancel does NOT bump it: a shell
  // that comes back while you were reaching for Cancel is still back.
  let epoch = 0;

  const set = (next) => {
    state = next;
    onChange(state);
  };
  const stopTimer = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };

  // Schedule automatic attempt `n` (1-based), or give up past the last one.
  function schedule(n, error) {
    if (n > delays.length) {
      set({ phase: "down", error: error ?? null, cancelled: false });
      return;
    }
    const ms = delays[n - 1];
    const from = now();
    set({ phase: "waiting", attempt: n, of: delays.length, from, at: from + ms, error: error ?? null });
    timer = setTimer(() => {
      timer = null;
      run(n);
    }, ms);
  }

  // One attempt; `n` is its automatic slot, or 0 for a manual one.
  async function run(n) {
    const mine = ++epoch;
    set({ phase: "trying", attempt: n, of: n ? delays.length : 0 });
    try {
      await attempt();
    } catch (e) {
      if (mine !== epoch) return;
      if (state.phase === "down") return; // cancelled mid-attempt: stay stopped
      const error = String(e?.message ?? e);
      if (n) schedule(n + 1, error);
      else set({ phase: "down", error, cancelled: false });
      return;
    }
    if (mine !== epoch) return;
    set({ phase: "live" });
  }

  function retry() {
    if (state.phase === "waiting") {
      stopTimer();
      run(state.attempt);
    } else if (state.phase === "down") {
      run(0);
    }
  }

  return {
    state: () => state,
    get active() {
      return state.phase !== "live";
    },
    /// The link died: start the automatic attempts. Ignored while already
    /// recovering — every pane on a dead connection reports it once, and a
    /// straggling report must not restart the count.
    lost() {
      if (state.phase !== "live") return;
      schedule(1);
    },
    /// Try now: the card's Reconnect button, Return in the pane. During the
    /// automatic run this just brings the pending attempt forward (a failure
    /// carries on with the schedule); once down it is a single manual try
    /// that lands back on `down` if it fails.
    retry,
    /// The network is back, or something else just reached the host: retry,
    /// unless the user said to stop — that stays their call.
    nudge() {
      if (state.phase === "down" && state.cancelled) return;
      retry();
    },
    /// Stop trying and leave the card up with Reconnect / Close.
    cancel() {
      if (state.phase === "live" || state.phase === "down") return;
      stopTimer();
      set({ phase: "down", error: state.error ?? null, cancelled: true });
    },
    /// Someone else took the pane over (a restart, a workspace switch, the
    /// pane closing): drop everything, including an attempt's late result.
    clear() {
      stopTimer();
      epoch++;
      if (state.phase !== "live") set({ phase: "live" });
    },
  };
}

/// The card's words for a phase. `host` is the connection's label.
export function linkCopy(state, host, nowMs = Date.now()) {
  switch (state.phase) {
    case "waiting": {
      const secs = Math.max(0, Math.ceil((state.at - nowMs) / 1000));
      return {
        title: `Connection to ${host} lost`,
        status: secs > 0
          ? `Reconnecting in ${secs}s — attempt ${state.attempt} of ${state.of}`
          : `Reconnecting — attempt ${state.attempt} of ${state.of}`,
        detail: state.error,
        busy: true,
      };
    }
    case "trying":
      return {
        title: `Connection to ${host} lost`,
        status: state.of
          ? `Reconnecting — attempt ${state.attempt} of ${state.of}`
          : "Reconnecting…",
        detail: null,
        busy: true,
      };
    case "down":
      return {
        title: `Disconnected from ${host}`,
        status: state.cancelled
          ? "Stopped trying. The shell may still be running on the host."
          : "Couldn't reconnect. The shell may still be running on the host.",
        detail: state.error,
        busy: false,
      };
    default:
      return null;
  }
}
