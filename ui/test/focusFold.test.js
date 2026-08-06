// Pins Focus view's fold summary/live-label builders (ui/src/focusFold.js)
// against the extension's collapsed-row text (protocol notes §1):
// "${n} tool call(s)" (+ " · N failed"), "${n} hidden step(s)" (min 1), and
// the pulsing "Running ${tool}…" / "Waiting for permission…" labels.
import { test, expect } from "bun:test";
import { foldSummaryText, foldLiveLabel } from "../src/focusFold.js";

test("tool-call turns summarize as tool calls, singular/plural", () => {
  expect(foldSummaryText({ toolCalls: 1 })).toBe("1 tool call");
  expect(foldSummaryText({ toolCalls: 7 })).toBe("7 tool calls");
});

test("failures append a failed count", () => {
  expect(foldSummaryText({ toolCalls: 3, errors: 1 })).toBe("3 tool calls · 1 failed");
  expect(foldSummaryText({ toolCalls: 1, errors: 1 })).toBe("1 tool call · 1 failed");
});

test("tool-less turns count hidden steps, never below 1", () => {
  expect(foldSummaryText({ hidden: 4 })).toBe("4 hidden steps");
  expect(foldSummaryText({ hidden: 1 })).toBe("1 hidden step");
  expect(foldSummaryText({ hidden: 0 })).toBe("1 hidden step");
  expect(foldSummaryText()).toBe("1 hidden step");
});

test("a pending permission outranks a running tool in the live label", () => {
  expect(foldLiveLabel({ waitingPerm: true, runningTool: "Bash" }))
    .toBe("Waiting for permission…");
  expect(foldLiveLabel({ runningTool: "Bash" })).toBe("Running Bash…");
  expect(foldLiveLabel({})).toBeNull();
  expect(foldLiveLabel()).toBeNull();
});
