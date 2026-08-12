import { test, expect } from "bun:test";
import {
  sideQuestionRequest, sideQuestionHistory, sideQuestionAnswer, sideQuestionFailure,
  sideQuestionBlocked, SIDE_QUESTION_TIMEOUT_MS,
} from "../src/sideQuestionProto.js";

const answered = (q, a, fb) => ({ kind: "answer", question: q, response: a, ...(fb && { fallbackNotice: fb }) });

// --- request ---------------------------------------------------------------

test("a first question goes out without a history key", () => {
  expect(sideQuestionRequest("what is this file for?")).toEqual({
    subtype: "side_question",
    question: "what is this file for?",
  });
});

test("the question is trimmed and whitespace-only asks nothing", () => {
  expect(sideQuestionRequest("  hi  ").question).toBe("hi");
  expect(sideQuestionRequest("   ")).toBeNull();
  expect(sideQuestionRequest(null)).toBeNull();
});

test("a follow-up replays the thread — the CLI remembers nothing between asks", () => {
  const req = sideQuestionRequest("and the other one?", [answered("what is this?", "a parser")]);
  expect(req.history).toEqual([{ question: "what is this?", response: "a parser" }]);
});

// --- history ---------------------------------------------------------------

test("only answered exchanges carry over", () => {
  const thread = [
    answered("q1", "a1"),
    { kind: "error", question: "q2", message: "boom" },
    { kind: "cancelled", question: "q3" },
    { kind: "no-answer", question: "q4" },
    { kind: "synthetic", question: "q5", notice: "the model tried to call a tool" },
    answered("q6", "a6"),
  ];
  expect(sideQuestionHistory(thread).map((h) => h.question)).toEqual(["q1", "q6"]);
});

test("a fallback notice rides along under its wire name", () => {
  expect(sideQuestionHistory([answered("q", "a", "answered by a fallback model")])).toEqual([
    { question: "q", response: "a", fallback_notice: "answered by a fallback model" },
  ]);
});

test("a malformed thread is history-free rather than throwing", () => {
  expect(sideQuestionHistory(null)).toEqual([]);
  expect(sideQuestionHistory([null, {}, { kind: "answer" }])).toEqual([]);
});

// --- response --------------------------------------------------------------

test("a plain answer renders as one", () => {
  expect(sideQuestionAnswer("q", { response: "because it parses OSC 133", synthetic: false }))
    .toEqual({ kind: "answer", question: "q", response: "because it parses OSC 133" });
});

test("a refusal fallback attaches its notice to the answer", () => {
  const it = sideQuestionAnswer("q", {
    response: "here you go",
    refusal_fallback: { original_model: "a", fallback_model: "b", content: "answered by b" },
  });
  expect(it).toEqual({
    kind: "answer", question: "q", response: "here you go", fallbackNotice: "answered by b",
  });
});

test("a synthetic response is a notice, not an answer", () => {
  // What the CLI sends when the model reached for a tool it isn't allowed.
  const it = sideQuestionAnswer("q", {
    response: "(The model tried to call a tool instead of answering directly.)",
    synthetic: true,
  });
  expect(it.kind).toBe("synthetic");
  expect(it.notice).toContain("tried to call a tool");
  // A synthetic notice must never become history — it isn't an answer.
  expect(sideQuestionHistory([it])).toEqual([]);
});

test("null and empty responses are the no-answer case", () => {
  expect(sideQuestionAnswer("q", { response: null }).kind).toBe("no-answer");
  expect(sideQuestionAnswer("q", { response: "" }).kind).toBe("no-answer");
  expect(sideQuestionAnswer("q", {}).kind).toBe("no-answer");
});

// --- failures --------------------------------------------------------------

test("a failed request keeps a visible row with its reason", () => {
  expect(sideQuestionFailure("q", new Error("Session is shutting down"))).toEqual({
    kind: "error", question: "q", message: "Session is shutting down",
  });
  expect(sideQuestionFailure("q", "control request timed out").message)
    .toBe("control request timed out");
});

test("a withdrawn question is cancelled, not an error", () => {
  expect(sideQuestionFailure("q", new Error("superseded"), true))
    .toEqual({ kind: "cancelled", question: "q" });
});

// --- gate ------------------------------------------------------------------

test("a side question needs a live session", () => {
  expect(sideQuestionBlocked({ started: true })).toBeNull();
  expect(sideQuestionBlocked({ started: false })).toContain("live session");
  expect(sideQuestionBlocked(null)).toContain("conversation");
});

test("the timeout matches the CLI's own ceiling, not the panel's default", () => {
  expect(SIDE_QUESTION_TIMEOUT_MS).toBe(300_000);
});
