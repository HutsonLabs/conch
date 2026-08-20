// The structured half of the /context card: the get_context_usage control
// response (CLI 2.1.232+, shape verified live against 2.1.237) mapped into
// the {head, cats} model renderContextCard draws. The text-parsing half
// (parseContextOutput) stays exercised through the transcript flow.
import { test, expect } from "bun:test";
import { fmtTokens, contextFromUsage } from "../src/contextCard.js";

// A trimmed copy of a real 2.1.237 response (probe in the 2.1.237 notes §4):
// categories carry raw token counts, the header numbers arrive pre-totalled,
// and gridRows is the TUI's own glyph grid, which the card ignores.
const RESP = {
  categories: [
    { name: "System prompt", tokens: 6496, color: "promptBorder" },
    { name: "MCP tools (deferred)", tokens: 97212, color: "inactive", isDeferred: true },
    { name: "Messages", tokens: 5470, color: "purple_FOR_SUBAGENTS_ONLY" },
    { name: "Free space", tokens: 170784, color: "promptBorder" },
  ],
  totalTokens: 29215,
  maxTokens: 200000,
  rawMaxTokens: 200000,
  autocompactSource: "auto",
  percentage: 15,
  gridRows: [[]],
};

test("fmtTokens prints the CLI legend's shorthand", () => {
  expect(fmtTokens(0)).toBe("0");
  expect(fmtTokens(999)).toBe("999");
  expect(fmtTokens(6496)).toBe("6.5k");
  expect(fmtTokens(170784)).toBe("170.8k");
  expect(fmtTokens(200000)).toBe("200k");
  expect(fmtTokens(1_000_000)).toBe("1000k");
  expect(fmtTokens(NaN)).toBe("0");
  expect(fmtTokens(-5)).toBe("0");
});

test("a real response maps to the card model, percentages from rawMaxTokens", () => {
  const out = contextFromUsage(RESP, "fable-5");
  expect(out.head).toEqual({ model: "fable-5", used: "29.2k", limit: "200k", pct: 15 });
  expect(out.cats.map((c) => c.name)).toEqual([
    "System prompt",
    "MCP tools (deferred)",
    "Messages",
    "Free space",
  ]);
  expect(out.cats[0]).toEqual({ name: "System prompt", tokens: "6.5k", pct: 3.2 });
  expect(out.over).toBeNull();
});

test("overLimit distinguishes the hard limit from the compaction window", () => {
  const over = (ol) => contextFromUsage({ ...RESP, overLimit: ol }, "").over;
  expect(over({ tokensOver: 1234, kind: "hard_limit" })).toEqual({
    tokens: "1.2k",
    kind: "hard_limit",
  });
  // Unknown kinds degrade to the softer message, never to a false "API will
  // refuse"; the snake_case spelling from the schema literals is accepted too.
  expect(over({ tokens_over: 500, kind: "compaction_window" })).toEqual({
    tokens: "500",
    kind: "compaction_window",
  });
  expect(over({ tokensOver: 10, kind: "someday_new" }).kind).toBe("compaction_window");
  expect(over({ kind: "hard_limit" })).toBeNull(); // no count, no claim
});

test("unusable payloads return null so the caller falls back to /context text", () => {
  expect(contextFromUsage(null)).toBeNull();
  expect(contextFromUsage({})).toBeNull();
  expect(contextFromUsage({ categories: [], rawMaxTokens: 200000 })).toBeNull();
  expect(contextFromUsage({ categories: [{ name: "x", tokens: 1 }] })).toBeNull(); // no window
  expect(
    contextFromUsage({ categories: [{ name: 3, tokens: "junk" }], rawMaxTokens: 1000 })
  ).toBeNull();
});

test("missing header numbers are derived rather than invented", () => {
  const out = contextFromUsage(
    { categories: [{ name: "Messages", tokens: 50000 }], rawMaxTokens: 100000 },
    ""
  );
  expect(out.head.used).toBe("0"); // no totalTokens claim → zero, not a guess
  expect(out.head.pct).toBe(0);
  expect(out.cats[0].pct).toBe(50);
});
