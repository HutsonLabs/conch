// Pure coordination for the chat send pipeline (extracted from claude.js so
// the busy/queue rules are unit-testable — pure logic, injected effects,
// mirroring replayCursor.js). ui/test/sendState.test.js pins the rules:
//
// - a send while busy (or while a spawn is in flight) is queued, never
//   dispatched twice and never double-spawning the agent — and the starting
//   flag is owned by the spawn itself (runSpawn), so resume/background spawns
//   that bypass runSend are guarded too;
// - a session-spawn failure surfaces the error and leaves the conversation
//   idle and retryable;
// - a delivery failure (invoke rejection / backend error return) ALWAYS
//   clears busy and renders the error — the Send button must never wedge as
//   Stop on a turn the agent never accepted;
// - any failure abandons the queue ("not sent" marking) instead of stranding
//   rows as "queued" forever or letting a later Enter overtake them;
// - an exit event racing the failed delivery is harmless: clearing busy is
//   idempotent;
// - results arrive in order but carry no correlation id, so a superseded
//   turn's late result (failed interrupt, /rename bookkeeping send) is
//   swallowed by a stale counter instead of clearing the live turn's busy.
//
// `state` is the conversation object (owns .busy / .started / .starting /
// .staleResults). Effects contract:
//   enqueue()            park the message as a queued row
//   ensureSession()      spawn+attach if needed (resolves immediately if
//                        started); the spawn inside MUST run under runSpawn
//   present()            clear welcome, append the user bubble
//   setBusy(b)           flip busy state everywhere (MUST update state.busy)
//   deliver()            write the turn to the agent (invoke agent_send)
//   renderError(text)    append an err-line to the transcript
//   setStatus(text, cls) set the status bar
//   abandonQueue(why)    mark every queued row "not sent — <why>" and drop it

export const QUEUED = "queued";
export const SENT = "sent";
export const SPAWN_FAILED = "spawn-failed";
export const SEND_FAILED = "send-failed";

/// Run an agent spawn under the `starting` flag: set synchronously (so a
/// send arriving at any await point sees it and queues), cleared no matter
/// how the spawn ends, and re-entry refused — two spawns racing would each
/// mint an agent and whichever attached last would own the conversation.
export async function runSpawn(state, spawn) {
  if (state.starting) throw new Error("session already starting");
  state.starting = true;
  try {
    return await spawn();
  } finally {
    state.starting = false;
  }
}

/// One user send, end to end. Returns one of the outcome constants above.
export async function runSend(state, fx) {
  // Busy (turn in flight) or starting (spawn in flight — from a previous
  // send, a resume, or a background start): park the message. Dispatch order
  // is the queue's job.
  if (state.busy || state.starting) {
    fx.enqueue();
    return QUEUED;
  }
  try {
    await fx.ensureSession();
  } catch (err) {
    // Spawn/attach failed: nothing was sent, busy was never set. Report,
    // release anything queued during the attempt (it can never dispatch — the
    // result event that drains the queue is never coming), and stay idle so
    // the next Enter retries cleanly.
    fx.renderError(String(err));
    fx.setStatus("error", "err");
    fx.abandonQueue("session failed to start");
    return SPAWN_FAILED;
  }
  fx.present();
  return deliverTurn(state, fx);
}

/// Deliver one turn to a live session: set busy, write, and on ANY failure
/// clear busy again with a visible error. Shared by the direct send path and
/// the queue flush so no failure path can leave the conversation wedged.
export async function deliverTurn(state, fx) {
  fx.setBusy(true);
  try {
    await fx.deliver();
    return SENT;
  } catch (err) {
    // The agent never accepted this turn, so no result event will ever clear
    // busy — clear it here or the Send button wedges as Stop forever.
    // Idempotent against a claude://exit that already cleared it mid-flight.
    // Queued rows are marked "not sent" for the same reason: the flush they
    // wait for rides on that same never-coming result.
    fx.setBusy(false);
    fx.renderError(String(err));
    fx.setStatus("error", "err");
    fx.abandonQueue("send failed");
    return SEND_FAILED;
  }
}

// --- Turn accounting --------------------------------------------------------
// The CLI emits one uncorrelated `result` per accepted turn, in order. The
// result handler clears busy and flushes the queue — side effects that must
// only fire for the turn the user is actually waiting on. Two senders create
// results the user is NOT waiting on: a turn orphaned by a failed interrupt
// (recovery frees the composer while the old turn may still finish), and a
// /rename bookkeeping send. Each calls supersedeTurn; the handler asks
// resultIsCurrent and swallows exactly that many results. Ordering makes this
// sound: a stale turn's result always lands before any later-delivered turn's.
// If the stale result never comes at all, the agent either exited (resetTurns
// runs) or is wedged (the next delivery fails fast and clears busy itself).

/// The in-flight (or about-to-be-emitted) result no longer belongs to a turn
/// anyone is watching — swallow it when it arrives.
export function supersedeTurn(state) {
  state.staleResults = (state.staleResults ?? 0) + 1;
}

/// True if an arriving result belongs to the live turn (clear busy, flush the
/// queue); false if it settles a superseded one (render it, touch nothing).
export function resultIsCurrent(state) {
  if ((state.staleResults ?? 0) > 0) {
    state.staleResults--;
    return false;
  }
  return true;
}

/// Outstanding results are void: the agent exited, the stream was replaced
/// (attach replays from the top), or the conversation was reset.
export function resetTurns(state) {
  state.staleResults = 0;
}

/// A result landed: true if it belongs to the live turn (the caller runs the
/// full turn-end path, including its own queue flush). A superseded turn's
/// result is swallowed — but when the composer is idle it was also the only
/// pump the queue had left (the failed-interrupt recovery freed busy with
/// rows still parked), so drain here: the session is alive and just spoke,
/// which is exactly the condition the queue waits for. Abandoning is wrong on
/// this path — that policy is for failures where no result can ever come.
/// `fx.flushQueue()` must apply its usual guards (busy/started/empty).
export function resultArrived(state, fx) {
  if (resultIsCurrent(state)) return true;
  if (!state.busy) fx.flushQueue();
  return false;
}

/// Remove a delivered item from the queue by identity, not position: the
/// per-row cancel button splices the queue while a delivery is in flight, so
/// a positional shift() after the await could evict the WRONG row — the next
/// message would render "queued" forever, never delivered or abandoned.
/// Returns whether the item was still queued.
export function removeQueued(queue, item) {
  const i = queue.indexOf(item);
  if (i < 0) return false;
  queue.splice(i, 1);
  return true;
}
