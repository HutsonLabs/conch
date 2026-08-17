// Pins the housekeeping card marks (ui/src/housekeeping.js): the uncommitted
// chip's text and exact tooltip, the persists-after-the-run predicate that
// feeds the `uncommitted` filter chip, and the worktree glyph tooltip.
import { test, expect } from "bun:test";
import {
  DIRTY_TIP,
  dirtyChipText,
  isUncommitted,
  worktreeTip,
} from "../src/housekeeping.js";

const WT = { repo: "/Users/x/code/term.hut", name: "triage-0816", path: "/x/.claude/worktrees/triage-0816" };

// --- dirty chip -------------------------------------------------------------

test("chip text is +A -D uncommitted", () => {
  const fp = { worktree: WT, exists: true, dirty: true, added: 102, deleted: 38 };
  expect(dirtyChipText(fp)).toBe("+102 -38 uncommitted");
});

test("chip tooltip is exact", () => {
  expect(DIRTY_TIP).toBe(
    "finished with uncommitted changes — never auto-cleaned; review or commit",
  );
});

test("no chip when clean, cleaned up, or not a worktree", () => {
  expect(dirtyChipText({ worktree: WT, exists: true, dirty: false, added: 0, deleted: 0 })).toBeNull();
  expect(dirtyChipText({ worktree: WT, exists: false, dirty: false })).toBeNull();
  expect(dirtyChipText({ worktree: null, exists: false, dirty: false })).toBeNull();
  expect(dirtyChipText(null)).toBeNull();
});

test("zero-count fields still render as numbers", () => {
  expect(dirtyChipText({ worktree: WT, exists: true, dirty: true, added: 0, deleted: 0 }))
    .toBe("+0 -0 uncommitted");
});

// --- uncommitted filter predicate -------------------------------------------

test("isUncommitted needs a still-existing dirty worktree", () => {
  expect(isUncommitted({ worktree: WT, exists: true, dirty: true })).toBe(true);
  expect(isUncommitted({ worktree: WT, exists: true, dirty: false })).toBe(false);
  expect(isUncommitted({ worktree: WT, exists: false, dirty: true })).toBe(false);
  expect(isUncommitted({ worktree: null, exists: true, dirty: true })).toBe(false);
  expect(isUncommitted(undefined)).toBe(false);
});

// --- worktree glyph ----------------------------------------------------------

test("worktree glyph tooltip names the worktree", () => {
  expect(worktreeTip("release-notes-0816")).toBe(
    "worktree .claude/worktrees/release-notes-0816",
  );
});
