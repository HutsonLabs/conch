// Pins the session-tree popover logic (ui/src/sessionTree.js): the k-form
// token format, the card glyph's tooltip contract (null without subagents),
// the head summary, the box-drawing row order, and the exact footer copy.
import { test, expect } from "bun:test";
import {
  fmtTok,
  sessionTip,
  headSummary,
  treeRows,
  SESSION_TREE_FOOTER,
} from "../src/sessionTree.js";

const TREE = {
  label: "release notes",
  total: 5,
  live: 3,
  subagentsLive: 2,
  mainLive: true,
  mainTurns: 6,
  mainTokens: 12800,
  subagents: [
    { name: "changelog diff review", live: false, tokens: 2100, isolated: false },
    { name: "style pass", live: true, tokens: 1400, isolated: false },
    { name: "link check", live: true, tokens: 900, isolated: false },
    { name: "version bump audit", live: false, tokens: 600, isolated: true },
  ],
};

// --- fmtTok ----------------------------------------------------------------

test("fmtTok always renders the one-decimal k-form", () => {
  expect(fmtTok(12800)).toBe("12.8k");
  expect(fmtTok(900)).toBe("0.9k");
  expect(fmtTok(600)).toBe("0.6k");
  expect(fmtTok(143200)).toBe("143.2k");
  expect(fmtTok(0)).toBe("0.0k");
  expect(fmtTok(undefined)).toBe("0.0k");
});

// --- sessionTip ------------------------------------------------------------

test("glyph tooltip carries counts and the click hint", () => {
  expect(sessionTip(TREE)).toBe("5 sessions this run · 2 subagents live — click for the tree");
});

test("tooltip singularizes one live subagent", () => {
  const t = { ...TREE, total: 2, subagentsLive: 1, subagents: [TREE.subagents[1]] };
  expect(sessionTip(t)).toBe("2 sessions this run · 1 subagent live — click for the tree");
});

test("tooltip drops the live clause when nothing is live", () => {
  const t = { ...TREE, subagentsLive: 0 };
  expect(sessionTip(t)).toBe("5 sessions this run — click for the tree");
});

test("no subagents means no glyph at all", () => {
  expect(sessionTip({ ...TREE, subagents: [] })).toBeNull();
  expect(sessionTip(null)).toBeNull();
});

// --- headSummary -----------------------------------------------------------

test("popover head is label — sessions over n this run · m live", () => {
  expect(headSummary(TREE)).toEqual({
    title: "release notes — sessions",
    sub: "5 this run · 3 live",
  });
});

// --- treeRows --------------------------------------------------------------

test("rows are main-first with box-drawing prefixes closing on └", () => {
  const rows = treeRows(TREE);
  expect(rows.map((r) => r.prefix)).toEqual(["", "├", "├", "├", "└"]);
  expect(rows[0]).toEqual({ prefix: "", live: true, name: "main", tok: "turn 6 · 12.8k tok" });
  expect(rows[1].name).toBe("changelog diff review");
  expect(rows[1].live).toBe(false);
  expect(rows[1].tok).toBe("2.1k");
  expect(rows[4]).toEqual({ prefix: "└", live: false, name: "version bump audit", tok: "0.6k" });
});

test("a run without subagents is a single main row", () => {
  const rows = treeRows({ ...TREE, subagents: [] });
  expect(rows).toHaveLength(1);
  expect(rows[0].name).toBe("main");
});

test("a dead run renders every row done", () => {
  const dead = {
    ...TREE,
    mainLive: false,
    subagents: TREE.subagents.map((s) => ({ ...s, live: false })),
  };
  expect(treeRows(dead).every((r) => !r.live)).toBe(true);
});

// --- footer ----------------------------------------------------------------

test("footer copy is exact", () => {
  expect(SESSION_TREE_FOOTER).toBe(
    "Subagents share the agent's worktree unless isolated — isolated ones " +
      "land in housekeeping when they leave anything behind.",
  );
});
