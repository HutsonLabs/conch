import { test, expect } from "bun:test";
import { explainResultError, resultErrorText } from "../src/resultErrors.js";

test("auto-mode abort literal gets a plain-language rewrite", () => {
  const r = explainResultError(
    "Agent aborted: auto mode classifier request refused by the safety safeguard in headless mode",
  );
  expect(r.text).toContain("Auto mode stopped itself");
  expect(r.hint).toContain("default permissions");
});

test("spend limit with operator message keeps the operator's words as the hint", () => {
  const r = explainResultError(
    'API Error: 429 {"type":"error","error":{"type":"billing_error","message":"spend limit reached (monthly; resets 2026-09-01 00:00 UTC) — Contact #infra to raise your cap"}}',
  );
  expect(r.text).toBe("Spend limit reached (monthly) · resets 2026-09-01 00:00 UTC");
  expect(r.hint).toBe("Contact #infra to raise your cap");
});

test("spend limit without operator message falls back to the generic hint", () => {
  const r = explainResultError("spend limit reached (weekly; resets 2026-08-11 09:00 UTC)");
  expect(r.text).toContain("weekly");
  expect(r.hint).toContain("gateway operator");
});

test("unrelated errors pass through as null", () => {
  expect(explainResultError("API Error: 500 overloaded")).toBeNull();
  expect(explainResultError(null)).toBeNull();
});

// --- resultErrorText: which field the CLI put the sentence in ---------------

test("a result frame's own text wins", () => {
  expect(resultErrorText({ result: "API Error: 500 overloaded", errors: ["ignored"] })).toBe(
    "API Error: 500 overloaded",
  );
});

test("the 2.1.228 fatal frames carry their sentence in errors[], not result", () => {
  // No `result` key at all — the shape vXh() writes for a stdout write failure
  // or an internal runHeadless error (notes §1).
  expect(
    resultErrorText({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Could not write a message to the output stream (ENOSPC); the session has ended."],
    }),
  ).toContain("ENOSPC");
});

test("multiple errors join onto their own lines", () => {
  expect(resultErrorText({ errors: ["first", "second"] })).toBe("first\nsecond");
});

test("nothing usable falls through to null so the caller can show the subtype", () => {
  expect(resultErrorText({ subtype: "error_during_execution" })).toBeNull();
  expect(resultErrorText({ result: "   ", errors: [] })).toBeNull();
  expect(resultErrorText(null)).toBeNull();
});
