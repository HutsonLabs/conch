// Pins Focus view's fold summary/live-label builders (ui/src/focusFold.js)
// against the extension's collapsed-row text (protocol notes §1):
// "${n} tool call(s)" (+ " · N failed"), "${n} hidden step(s)" (min 1), and
// the pulsing "Running ${tool}…" / "Waiting for permission…" labels.
import { test, expect } from "bun:test";
import {
  foldSummaryText,
  foldLiveLabel,
  summarizeTurn,
  toolBucket,
  nextFoldIndex,
  savedFolds,
  withFoldExpanded,
  SUMMARY_MAX,
} from "../src/focusFold.js";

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

// --- Semantic summaries ----------------------------------------------------

const call = (name, hint = "") => ({ name, hint });

test("tools group into verbs, unknown ones into a generic bucket", () => {
  expect(toolBucket("MultiEdit")).toBe("edit");
  expect(toolBucket("Read")).toBe("read");
  expect(toolBucket("Grep")).toBe("search");
  expect(toolBucket("Bash")).toBe("shell");
  expect(toolBucket("BashOutput")).toBe("shell");
  expect(toolBucket("WebFetch")).toBe("web");
  expect(toolBucket("Task")).toBe("task");
  expect(toolBucket("TodoWrite")).toBe("todo");
  expect(toolBucket("mcp__jira__createIssue")).toBe("other");
  expect(toolBucket(undefined)).toBe("other");
});

test("a turn summarizes as what it did, edits first, failures last", () => {
  const calls = [
    call("Edit", "a.js"), call("Edit", "b.js"), call("Write", "c.js"),
    ...Array.from({ length: 12 }, (_, i) => call("Bash", `echo ${i}`)),
  ];
  expect(summarizeTurn({ calls, errors: 1 })).toBe("Edited 3 files · ran 12 commands · 1 failed");
});

test("repeat edits of one file count that file once", () => {
  const calls = [call("Edit", "a.js"), call("Edit", "a.js"), call("Read", "a.js")];
  expect(summarizeTurn({ calls })).toBe("Edited 1 file · read 1 file");
});

test("a lone search quotes its pattern; several are counted", () => {
  expect(summarizeTurn({ calls: [call("Read", "x"), call("Grep", "foo")] }))
    .toBe("Read 1 file · searched for 'foo'");
  expect(summarizeTurn({ calls: [call("Grep", "foo"), call("Glob", "**/*.js")] }))
    .toBe("2 searches");
  // A pattern the length of a paragraph is clipped, not printed.
  const long = summarizeTurn({ calls: [call("Grep", "x".repeat(80))] });
  expect(long.length).toBeLessThanOrEqual(SUMMARY_MAX);
  expect(long.endsWith("…'")).toBe(true);
});

test("an all-test-runner shell turn says so", () => {
  expect(summarizeTurn({ calls: [call("Bash", "bun test ui/test")], errors: 1 }))
    .toBe("Ran tests · 1 failed");
  expect(summarizeTurn({ calls: [call("Bash", "cargo test"), call("Bash", "npm run test")] }))
    .toBe("Ran tests");
  // "test" appearing inside an ordinary command is not a test run.
  expect(summarizeTurn({ calls: [call("Bash", "grep -rn test src/")] }))
    .toBe("Ran 1 command");
});

test("web, subagent, todo and unknown tools all get a phrase", () => {
  expect(summarizeTurn({ calls: [call("WebSearch", "hsl"), call("WebFetch", "https://x")] }))
    .toBe("2 web lookups");
  expect(summarizeTurn({ calls: [call("Task", "audit")] })).toBe("Ran 1 subagent");
  expect(summarizeTurn({ calls: [call("TodoWrite")] })).toBe("Updated the todo list");
  expect(summarizeTurn({ calls: [call("mcp__x__y"), call("Frobnicate")] })).toBe("2 other calls");
});

test("a long turn cannot produce a runaway row, and never loses the failures", () => {
  const calls = [
    ...Array.from({ length: 9 }, (_, i) => call("Edit", `f${i}.js`)),
    ...Array.from({ length: 30 }, (_, i) => call("Bash", `cmd ${i}`)),
    ...Array.from({ length: 20 }, (_, i) => call("Read", `r${i}.js`)),
    call("Grep", "needle"), call("WebFetch", "https://x"), call("Task", "audit"),
    call("TodoWrite"), call("Frobnicate"),
  ];
  const s = summarizeTurn({ calls, errors: 3 });
  expect(s.startsWith("Edited 9 files · ran 30 commands")).toBe(true);
  expect(s.endsWith("· 3 failed")).toBe(true);
  expect(s.length).toBeLessThanOrEqual(SUMMARY_MAX + " · 3 failed".length);
});

test("summaries are deterministic — same input, same line, no clock or randomness", () => {
  const calls = [call("Edit", "a.js"), call("Bash", "ls"), call("Grep", "foo")];
  expect(summarizeTurn({ calls })).toBe(summarizeTurn({ calls }));
});

test("foldSummaryText prefers the semantic line and degrades to counts", () => {
  expect(foldSummaryText({ toolCalls: 2, errors: 1, calls: [call("Read", "a.js"), call("Read", "b.js")] }))
    .toBe("Read 2 files · 1 failed");
  // No per-call detail (an old row with no datasets): the original wording.
  expect(foldSummaryText({ toolCalls: 2, errors: 1 })).toBe("2 tool calls · 1 failed");
  expect(foldSummaryText({ toolCalls: 2, errors: 1, calls: [] })).toBe("2 tool calls · 1 failed");
  // No tools at all: today's hidden-step behaviour, untouched.
  expect(foldSummaryText({ hidden: 3, calls: [] })).toBe("3 hidden steps");
  expect(summarizeTurn({ calls: [] })).toBeNull();
});

// --- Fold controls ---------------------------------------------------------

test("fold navigation clamps at both ends and starts from either one", () => {
  expect(nextFoldIndex(3, -1, 1)).toBe(0); // focus elsewhere, ↓ → first
  expect(nextFoldIndex(3, -1, -1)).toBe(2); // focus elsewhere, ↑ → last
  expect(nextFoldIndex(3, 1, 1)).toBe(2);
  expect(nextFoldIndex(3, 2, 1)).toBe(2); // no wrap past the end
  expect(nextFoldIndex(3, 0, -1)).toBe(0);
  expect(nextFoldIndex(0, -1, 1)).toBe(-1); // nothing to move to
});

test("expanded folds persist per conversation, collapsed ones are simply absent", () => {
  let s = withFoldExpanded({}, "conv1", "uuid-a", true);
  expect(savedFolds(s, "conv1")).toEqual({ "uuid-a": true });
  s = withFoldExpanded(s, "conv1", "uuid-b", true);
  s = withFoldExpanded(s, "conv2", "uuid-c", true);
  expect(Object.keys(savedFolds(s, "conv1"))).toEqual(["uuid-a", "uuid-b"]);
  expect(savedFolds(s, "conv2")).toEqual({ "uuid-c": true });
  s = withFoldExpanded(s, "conv1", "uuid-a", false);
  expect(savedFolds(s, "conv1")).toEqual({ "uuid-b": true });
  // The last collapse drops the conversation's entry entirely.
  s = withFoldExpanded(s, "conv1", "uuid-b", false);
  expect(savedFolds(s, "conv1")).toEqual({});
  expect("conv1" in s).toBe(false);
});

test("a turn with no stable key is not persisted rather than persisted wrong", () => {
  const store = { conv1: { "uuid-a": true } };
  expect(withFoldExpanded(store, "conv1", null, true)).toBe(store);
  expect(withFoldExpanded(store, "conv1", "", true)).toBe(store);
  expect(withFoldExpanded(store, null, "uuid-a", true)).toBe(store);
});

test("persistence is pure and capped", () => {
  const before = { conv1: { "uuid-a": true } };
  const after = withFoldExpanded(before, "conv1", "uuid-b", true);
  expect(before).toEqual({ conv1: { "uuid-a": true } }); // input untouched
  expect(after).not.toBe(before);
  let s = {};
  for (let i = 0; i < 6; i++) s = withFoldExpanded(s, "c", `u${i}`, true, 3);
  expect(Object.keys(savedFolds(s, "c"))).toEqual(["u3", "u4", "u5"]); // oldest dropped
});

test("savedFolds tolerates a missing or corrupt store", () => {
  expect(savedFolds(undefined, "c")).toEqual({});
  expect(savedFolds({}, "c")).toEqual({});
  expect(savedFolds({ c: "nonsense" }, "c")).toEqual({});
});
