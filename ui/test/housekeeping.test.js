// Pins the housekeeping card marks (ui/src/housekeeping.js): the uncommitted
// chip's text and exact tooltip, the persists-after-the-run predicate that
// feeds the `uncommitted` filter chip, and the worktree glyph tooltip.
import { test, expect } from "bun:test";
import {
  DIRTY_TIP,
  dirtyChipText,
  isUncommitted,
  worktreeTip,
  tildify,
  rowKey,
  preChecked,
  groupLeftovers,
  rowWhat,
  metaString,
  drawerDirtyText,
  rowLink,
  headCounts,
  dirtyCount,
  broomTip,
  SAFE_FOOTER_TEXT,
  removeButtonLabel,
  autoCleanFooterText,
  emptyText,
  EMPTY_SCOPE,
  renderDrawer,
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

// --- broom drawer (E11.3) ----------------------------------------------------
// The mockup's five leftovers, verbatim.
const ROWS = [
  { kind: "wt", repo: "/Users/x/code/term.hut", host: null, name: "release-notes-0812",
    path: "/Users/x/code/term.hut/.claude/worktrees/release-notes-0812",
    branch: "claude/release-notes-0812", dirty: false, added: 0, deleted: 0,
    merged: true, ahead: 0, ageDays: 6, safe: true },
  { kind: "br", repo: "/Users/x/code/term.hut", host: null, name: null, path: null,
    branch: "claude/fix-ws-reconnect", dirty: false, added: 0, deleted: 0,
    merged: true, ahead: 0, ageDays: 12, safe: true },
  { kind: "wt", repo: "/Users/x/code/qflow", host: null, name: "schema-v9",
    path: "/Users/x/code/qflow/.claude/worktrees/schema-v9", branch: "migrate-v9",
    dirty: true, added: 183, deleted: 42, merged: false, ahead: 0, ageDays: 2, safe: false },
  { kind: "wt", repo: "/Users/x/code/qflow", host: null, name: "fixtures-2",
    path: "/Users/x/code/qflow/.claude/worktrees/fixtures-2", branch: "claude/fixtures-2",
    dirty: false, added: 0, deleted: 0, merged: false, ahead: 2, ageDays: 4, safe: false },
  { kind: "wt", repo: "/home/u/work/qflow-docs", host: "deck.local", name: "docs-sweep-0714",
    path: "/home/u/work/qflow-docs/.claude/worktrees/docs-sweep-0714",
    branch: "claude/docs-sweep", dirty: false, added: 0, deleted: 0,
    merged: true, ahead: 0, ageDays: 33, safe: true },
];

test("grouping is by host+repo, locals first, hosts after", () => {
  const groups = groupLeftovers(ROWS);
  expect(groups.map((g) => [g.host, g.repo])).toEqual([
    [null, "/Users/x/code/qflow"],
    [null, "/Users/x/code/term.hut"],
    ["deck.local", "/home/u/work/qflow-docs"],
  ]);
  expect(groups[0].rows).toHaveLength(2);
});

test("safe rows pre-check; dirty rows never do", () => {
  expect(ROWS.map(preChecked)).toEqual([true, true, false, false, true]);
  // Belt and braces: even a row wrongly marked safe stays unchecked if dirty.
  expect(preChecked({ safe: true, dirty: true })).toBe(false);
});

test("meta strings match the mockup's triage vocabulary", () => {
  expect(metaString(ROWS[0])).toBe("clean · merged · 6d");
  expect(metaString(ROWS[1])).toBe("merged · 12d");
  expect(metaString(ROWS[3])).toBe("clean · ahead 2");
  expect(metaString(ROWS[2])).toBeNull(); // dirty rows wear the chip instead
  expect(drawerDirtyText(ROWS[2])).toBe("+183 -42");
});

test("row targets and badges", () => {
  expect(rowWhat(ROWS[0])).toBe("release-notes-0812 · claude/release-notes-0812");
  expect(rowWhat(ROWS[1])).toBe("claude/fix-ws-reconnect");
  expect(ROWS.map((r) => r.kind)).toEqual(["wt", "br", "wt", "wt", "wt"]);
});

test("action links: dirty reviews, clean-unmerged makes a PR, safe has none", () => {
  expect(rowLink(ROWS[2])).toEqual({ act: "review", label: "review →" });
  expect(rowLink(ROWS[3])).toEqual({ act: "pr", label: "make PR →" });
  expect(rowLink(ROWS[0])).toBeNull();
  expect(rowLink(ROWS[1])).toBeNull();
});

test("head counts span rows, repos and hosts (local is one host)", () => {
  expect(headCounts(ROWS)).toBe("5 leftovers · 3 repos · 2 hosts");
  expect(headCounts([ROWS[0]])).toBe("1 leftover · 1 repo · 1 host");
  expect(headCounts([])).toBe("0 leftovers · 0 repos · 0 hosts");
});

test("broom tooltip counts leftovers and calls out dirty ones", () => {
  expect(broomTip(ROWS)).toBe("Housekeeping — 5 leftovers, 1 with uncommitted changes");
  expect(broomTip(ROWS.filter((r) => !r.dirty))).toBe("Housekeeping — 4 leftovers");
  expect(broomTip([])).toBe("Housekeeping — no leftovers");
  expect(dirtyCount(ROWS)).toBe(1);
});

test("row keys are stable and distinct", () => {
  const keys = ROWS.map(rowKey);
  expect(new Set(keys).size).toBe(ROWS.length);
  expect(rowKey(ROWS[0])).toBe(rowKey({ ...ROWS[0] }));
});

test("tildify shortens home-rooted paths on both platforms", () => {
  expect(tildify("/Users/x/code/term.hut")).toBe("~/code/term.hut");
  expect(tildify("/home/u/work/qflow-docs")).toBe("~/work/qflow-docs");
  expect(tildify("/opt/srv")).toBe("/opt/srv");
});

// --- remove-safe (E11.4) -----------------------------------------------------

test("footer legend text is exact", () => {
  expect(SAFE_FOOTER_TEXT).toBe(
    "safe = clean and fully merged — removed with git worktree remove + branch delete",
  );
});

test("the primary button counts the checked rows", () => {
  expect(removeButtonLabel(3)).toBe("remove 3 safe");
  expect(removeButtonLabel(0)).toBe("remove 0 safe");
});

// --- auto-clean policy footer (E11.5) ----------------------------------------

test("footer reflects the shipped default: off, 7 days", () => {
  expect(autoCleanFooterText({ enabled: false, days: 7 })).toBe(
    "auto-clean safe leftovers after 7 days: off · dirty ones ring the bell instead — change in settings",
  );
  // A host that passes nothing still renders the shipped default honestly.
  expect(autoCleanFooterText(undefined)).toBe(
    "auto-clean safe leftovers after 7 days: off · dirty ones ring the bell instead — change in settings",
  );
});

test("footer flips to on and carries a custom day count", () => {
  expect(autoCleanFooterText({ enabled: true, days: 7 })).toBe(
    "auto-clean safe leftovers after 7 days: on · dirty ones ring the bell instead — change in settings",
  );
  expect(autoCleanFooterText({ enabled: true, days: 14 })).toBe(
    "auto-clean safe leftovers after 14 days: on · dirty ones ring the bell instead — change in settings",
  );
});

// --- the empty sweep ---------------------------------------------------------
// The common answer is "nothing to clean", and it must not look like a bug.

test("an empty sweep says where it looked", () => {
  expect(emptyText({ repos: 3, hosts: 2 })).toBe(
    "swept 3 repos on 2 hosts · no leftover worktrees or agent branches",
  );
  expect(emptyText({ repos: 1, hosts: 1 })).toBe(
    "swept 1 repo on 1 host · no leftover worktrees or agent branches",
  );
});

test("a sweep with no targets at all says so instead of claiming a clean bill", () => {
  expect(emptyText({ repos: 0, hosts: 0 })).toBe(
    "nothing to sweep — no agent is running in a repo right now · " +
      "no leftover worktrees or agent branches",
  );
  expect(emptyText()).toContain("nothing to sweep");
});

test("a sweep where every repo threw does not read as a tidy one", () => {
  // The failure mode this replaced: three exceptions rendering as
  // "swept 3 repos on 2 hosts · no leftover worktrees or agent branches".
  expect(emptyText({ repos: 3, hosts: 2, errors: [{}, {}, {}] })).toBe(
    "could not sweep 3 repos on 2 hosts · this is not a clean bill of health",
  );
  // One repo of three failing is still a real sweep of the other two; the
  // error row names the one that didn't.
  expect(emptyText({ repos: 3, hosts: 2, errors: [{}] })).toContain("swept 3 repos");
});


test("the empty state defines what would have counted", () => {
  expect(EMPTY_SCOPE).toBe(
    "a leftover is a worktree under .claude/worktrees/ or a hut/ or claude/ branch no worktree holds",
  );
});

// --- the drawer's host sections ---------------------------------------------
// bun has no DOM; renderDrawer touches `document` only while it builds, so a
// stub that keeps children and text is installed for the one call.

/// Just enough of an element for renderDrawer: children, class, text,
/// listeners (ignored).
function stubElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    className: "",
    childNodes: [],
    dataset: {},
    _text: "",
    appendChild(n) {
      this.childNodes.push(n);
      return n;
    },
    addEventListener() {},
    set textContent(t) {
      this._text = String(t);
      this.childNodes = [];
    },
    get textContent() {
      return this._text + this.childNodes.map((c) => c.textContent).join("");
    },
  };
}

/// Every element under `root` (inclusive) whose class list has `cls`.
function findAll(root, cls) {
  const out = [];
  const walk = (n) => {
    if (String(n.className ?? "").split(/\s+/).includes(cls)) out.push(n);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(root);
  return out;
}

test("a leftover on another machine is sectioned under a remote host chip, not the transport", () => {
  const saved = globalThis.document;
  globalThis.document = {
    createElement: stubElement,
    createTextNode: (t) => ({ textContent: String(t) }),
  };
  try {
    const { el } = renderDrawer(ROWS);
    const chips = findAll(el, "host-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["remote"]);
    const sect = findAll(el, "hk-sect").find((s) => findAll(s, "host-chip").length);
    expect(sect.textContent).toBe("remote deck.local ~/work/qflow-docs");
  } finally {
    globalThis.document = saved;
  }
});
