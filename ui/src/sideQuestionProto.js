// Pure logic for side questions (docs/claude-2.1.228-protocol-notes.md §8).
// No DOM, no tauri: sideQuestion.js renders what these return, and
// ui/test/sideQuestionProto.test.js pins the contract.
//
// Wire shape: client→CLI control_request
//   { subtype: "side_question", question: "…",
//     history?: [{ question, response, fallback_notice? }] }
// → { response: string | null, synthetic?: boolean,
//     refusal_fallback?: { original_model, fallback_model, content } }
//
// What the CLI does with it: a one-off, TOOL-LESS model call against the live
// conversation's context. It doesn't consume a turn, doesn't enter the
// transcript, and — the whole point — doesn't interrupt a turn in flight. Its
// own system reminder tells the model there are no tools, no follow-up turn,
// and nothing to do but answer from what it already knows.
//
// The thread is OURS. The CLI keeps no memory between side questions, so a
// follow-up only has context because we replay the earlier exchanges in
// `history` — which is also why only answered exchanges belong there.

/// The CLI's own ceiling for one side question (the VS Code extension uses the
/// same 300s). Far past the panel's 20s default for control requests: this one
/// is a model call, not a bookkeeping round-trip.
export const SIDE_QUESTION_TIMEOUT_MS = 300_000;

/// The control_request payload for `question`, carrying `thread` as history.
/// Returns null when there's no question to ask — callers shouldn't spend a
/// round-trip on whitespace.
export function sideQuestionRequest(question, thread = []) {
  const q = String(question ?? "").trim();
  if (!q) return null;
  const history = sideQuestionHistory(thread);
  return { subtype: "side_question", question: q, ...(history.length ? { history } : {}) };
}

/// The answered exchanges of a thread, in wire form. Errors, cancellations and
/// no-answers are dropped: they carry no response, and a history entry without
/// one would just spend context describing a hole.
export function sideQuestionHistory(thread) {
  if (!Array.isArray(thread)) return [];
  return thread
    .filter((it) => it?.kind === "answer" && typeof it.response === "string" && it.response)
    .map((it) => ({
      question: it.question,
      response: it.response,
      ...(it.fallbackNotice ? { fallback_notice: it.fallbackNotice } : {}),
    }));
}

/// Reduce a control_response payload into a thread item. Four shapes, in the
/// order the CLI can produce them:
///   - no response at all      → "no-answer"
///   - a CLI-minted notice     → "synthetic" (e.g. the model reached for a tool)
///   - an answer               → "answer", with the refusal-fallback notice
///                               attached when a different model took the turn
export function sideQuestionAnswer(question, res) {
  const q = String(question ?? "");
  const text = typeof res?.response === "string" ? res.response : null;
  if (text == null || text === "") return { kind: "no-answer", question: q };
  if (res?.synthetic === true) return { kind: "synthetic", question: q, notice: text };
  const fb = res?.refusal_fallback;
  return {
    kind: "answer",
    question: q,
    response: text,
    ...(typeof fb?.content === "string" && fb.content ? { fallbackNotice: fb.content } : {}),
  };
}

/// The item for a side question that never got an answer: the user withdrew it
/// (or a newer question superseded it), or the request failed. A failure still
/// earns a visible row — a question that silently vanished reads as a bug.
export function sideQuestionFailure(question, err, cancelled = false) {
  const q = String(question ?? "");
  if (cancelled) return { kind: "cancelled", question: q };
  const message = err instanceof Error ? err.message : String(err ?? "unknown error");
  return { kind: "error", question: q, message };
}

/// Whether a conversation can take a side question right now, and why not.
/// The CLI refuses in states it can name itself ("Session is shutting down",
/// read-only sessions, remote connections that don't support them); this is
/// only the check we can make without a round-trip — there has to be a live
/// session to ask.
export function sideQuestionBlocked(conv) {
  if (!conv) return "Open a conversation first.";
  if (!conv.started) return "Start the conversation first — a side question needs a live session.";
  return null;
}
