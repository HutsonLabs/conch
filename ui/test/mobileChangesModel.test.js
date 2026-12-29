// Pins ui/src/mobileChangesModel.js: a project's Changes on the iPhone
// (design/iphone/project.html C; design/plans/iphone-redesign.md §3
// "Project C", PJ3). The branch against its upstream (↑ ↓, each a word for
// VoiceOver), the one next step for the branch (Sync / Push N / none, Q12),
// Staged then Unstaged with counts and a bulk action each, a file as its
// status letter, name, folder and size of change, the sentence VoiceOver
// reads per row, the swipe that stages or unstages (initSwipeToStage's
// numbers, Q13) and the Discard confirmation's words.
import { test, expect } from "bun:test";
import {
  SWIPE, ROW_MIN, ACTION_W,
  upstreamModel, branchAction, changeGroups, changeCount, rowLabel, rowActions, swipeMove, swipeEnd, discardCopy, statusOf,
} from "../src/mobileChangesModel.js";

// iphoneWorld.js CHANGES, as the status service sends it.
const entry = (status, path, side) => ({
  path, status, index: side === "staged" ? status : "", work: side === "unstaged" ? status : "", conflicted: false, orig: null,
});
const SNAP = {
  branch: "ios-now", upstream: "origin/ios-now", ahead: 2, behind: 1, detached: false, dirty: true, op: null, error: null,
  entries: [
    entry("M", "ui/src/mobileNav.js", "staged"),
    entry("A", "design/iphone/projects.html", "staged"),
    entry("M", "ui/src/keyRow.js", "unstaged"),
    entry("M", "ui/mobile.css", "unstaged"),
    entry("D", "ui/src/mobileTabs.js", "unstaged"),
    entry("U", "design/iphone/project.html", "unstaged"),
  ],
  stats: {
    files: [
      { path: "ui/src/mobileNav.js", added: 24, deleted: 8 },
      { path: "design/iphone/projects.html", added: 312, deleted: 0 },
      { path: "ui/src/keyRow.js", added: 6, deleted: 3 },
      { path: "ui/mobile.css", added: 41, deleted: 17 },
      { path: "ui/src/mobileTabs.js", added: 0, deleted: 208 },
      { path: "design/iphone/project.html", added: 0, deleted: 0 },
    ],
  },
};

test("the numbers: rows at least 60, a revealed action 80 wide, the swipe's thresholds from initSwipeToStage", () => {
  expect(ROW_MIN).toBe(60);
  expect(ACTION_W).toBe(80);
  expect(SWIPE).toEqual({ start: 10, reveal: 60, full: 250, max: 280 });
});

test("the upstream line: the branch, against its upstream, ↑ and ↓ each with a word", () => {
  const u = upstreamModel(SNAP);
  expect(u).toEqual({
    branch: "ios-now",
    meta: "against",
    upstream: "origin/ios-now",
    counts: [{ text: "↑2", label: "2 ahead" }, { text: "↓1", label: "1 behind" }],
    label: "ios-now, 2 commits ahead of origin/ios-now, 1 behind",
  });
  expect(upstreamModel({ ...SNAP, behind: 0 }).label).toBe("ios-now, 2 commits ahead of origin/ios-now");
  expect(upstreamModel({ ...SNAP, ahead: 0, behind: 1 }).label).toBe("ios-now, 1 commit behind origin/ios-now");
  expect(upstreamModel({ ...SNAP, ahead: 1, behind: 3 }).label).toBe("ios-now, 1 commit ahead of origin/ios-now, 3 behind");
  const even = upstreamModel({ ...SNAP, ahead: 0, behind: 0 });
  expect([even.counts, even.label]).toEqual([[], "ios-now, up to date with origin/ios-now"]);
  const none = upstreamModel({ ...SNAP, upstream: null, ahead: null, behind: null });
  expect([none.meta, none.upstream, none.counts, none.label]).toEqual(["No upstream", null, [], "ios-now, no upstream"]);
  expect(upstreamModel({ ...SNAP, branch: null, detached: true })).toBeNull();
  expect(upstreamModel(null)).toBeNull();
});

test("one next step for the branch (Q12): Sync when behind (and ahead), Push N when only ahead, nothing in step", () => {
  expect(branchAction(SNAP)).toEqual({
    kind: "sync", title: "Sync", icon: "refresh", note: "Pull 1, then push 2",
    label: "Sync: pull 1, then push 2",
    // Diverged: the pull merges the upstream (pullGuard.js's merge), then pushes.
    steps: [{ cmd: "git_pull", merge: true }, { cmd: "git_push" }],
  });
  expect(branchAction({ ...SNAP, ahead: 0, behind: 3 })).toEqual({
    kind: "sync", title: "Sync", icon: "refresh", note: "Pull 3", label: "Sync: pull 3",
    steps: [{ cmd: "git_pull", merge: false }],
  });
  expect(branchAction({ ...SNAP, behind: 0 })).toEqual({
    kind: "push", title: "Push 2", icon: "arrow-up", note: "2 commits to origin/ios-now",
    label: "Push 2 commits to origin/ios-now", steps: [{ cmd: "git_push" }],
  });
  expect(branchAction({ ...SNAP, ahead: 1, behind: 0 }).label).toBe("Push 1 commit to origin/ios-now");
  // In step, no upstream, mid-rebase, a failing repo, a detached head: none.
  expect(branchAction({ ...SNAP, ahead: 0, behind: 0 })).toBeNull();
  expect(branchAction({ ...SNAP, upstream: null })).toBeNull();
  expect(branchAction({ ...SNAP, op: "rebase" })).toBeNull();
  expect(branchAction({ ...SNAP, error: "fatal: bad object" })).toBeNull();
  expect(branchAction({ ...SNAP, branch: null, detached: true })).toBeNull();
  expect(branchAction(null)).toBeNull();
});

test("a status letter is the shape, a word backs it up: M, A, D, ? (untracked), R, and ! for a conflict", () => {
  expect(statusOf("M")).toEqual({ letter: "M", tone: "m", word: "modified" });
  expect(statusOf("A")).toEqual({ letter: "A", tone: "a", word: "added" });
  expect(statusOf("D")).toEqual({ letter: "D", tone: "d", word: "deleted" });
  expect(statusOf("U")).toEqual({ letter: "?", tone: "u", word: "untracked" });
  expect(statusOf("?")).toEqual({ letter: "?", tone: "u", word: "untracked" });
  expect(statusOf("R")).toEqual({ letter: "R", tone: "m", word: "renamed" });
  expect(statusOf("M", { conflicted: true })).toEqual({ letter: "!", tone: "d", word: "conflicted" });
});

test("Staged, then Unstaged, as git groups them: a count and a bulk action each; a row is letter, name, folder, +/−", () => {
  const g = changeGroups(SNAP);
  expect(g.map((x) => [x.id, x.title, x.count, x.bulk])).toEqual([
    ["staged", "Staged", 2, { id: "unstage-all", label: "Unstage all" }],
    ["unstaged", "Unstaged", 4, { id: "stage-all", label: "Stage all" }],
  ]);
  expect(g[0].rows.map((r) => [r.name, r.dir, r.status.letter, r.plus, r.minus])).toEqual([
    ["mobileNav.js", "ui/src", "M", "+24", "−8"],
    ["projects.html", "design/iphone", "A", "+312", null],
  ]);
  expect(g[1].rows.map((r) => [r.name, r.dir, r.status.letter, r.plus, r.minus, r.note])).toEqual([
    ["keyRow.js", "ui/src", "M", "+6", "−3", null],
    ["mobile.css", "ui", "M", "+41", "−17", null],
    ["mobileTabs.js", "ui/src", "D", null, "−208", null],
    ["project.html", "design/iphone", "?", null, null, "untracked"],
  ]);
  expect(g[0].rows[0]).toMatchObject({ path: "ui/src/mobileNav.js", staged: true, key: "staged:ui/src/mobileNav.js" });
  expect(g[1].rows[3]).toMatchObject({ path: "design/iphone/project.html", staged: false, untracked: true });
  // The count on the Changes segment: every changed path once.
  expect(changeCount(SNAP)).toBe(6);
  expect(changeCount({ entries: [entry("M", "a", "staged"), { ...entry("M", "a", "unstaged") }] })).toBe(1);
});

test("a partly staged file is in both groups; a conflict only under Unstaged; an empty group goes away", () => {
  const snap = {
    ...SNAP,
    entries: [
      { path: "a.js", status: "M", index: "M", work: "M", conflicted: false },
      { path: "src/b.rs", status: "M", index: "M", work: "M", conflicted: true },
    ],
    stats: { files: [] },
  };
  const g = changeGroups(snap);
  expect(g.map((x) => [x.id, x.rows.map((r) => r.path)])).toEqual([
    ["staged", ["a.js"]],
    ["unstaged", ["a.js", "src/b.rs"]],
  ]);
  // A file at the root has no folder.
  expect(g[0].rows[0].dir).toBe("");
  expect(g[1].rows[1].status).toEqual({ letter: "!", tone: "d", word: "conflicted" });
  expect(changeGroups({ ...SNAP, entries: [entry("M", "x", "unstaged")] }).map((x) => x.id)).toEqual(["unstaged"]);
  expect(changeGroups({ ...SNAP, entries: [] })).toEqual([]);
  expect(changeGroups(null)).toEqual([]);
});

test("jj has no index: one Changes group, no bulk staging, no stage or unstage on a row", () => {
  const g = changeGroups({ ...SNAP, vcs: "jj" });
  expect(g.map((x) => [x.id, x.title, x.count, x.bulk])).toEqual([["unstaged", "Changes", 6, null]]);
  expect(g[0].rows.every((r) => !r.staged)).toBe(true);
  expect(rowActions(g[0].rows[0], { access: "jj" }).map((a) => a.id)).toEqual(["discard"]);
});

test("the sentence VoiceOver reads per row, in order: name, folder, status, size of change", () => {
  const [staged, unstaged] = changeGroups(SNAP);
  expect(rowLabel(staged.rows[0])).toBe("mobileNav.js, in ui/src, modified, 24 lines added, 8 removed");
  expect(rowLabel(staged.rows[1])).toBe("projects.html, in design/iphone, added, 312 lines added");
  expect(rowLabel(unstaged.rows[2])).toBe("mobileTabs.js, in ui/src, deleted, 208 lines removed");
  expect(rowLabel(unstaged.rows[3])).toBe("project.html, in design/iphone, untracked");
  const one = changeGroups({ ...SNAP, entries: [entry("M", "README.md", "unstaged")], stats: { files: [{ path: "README.md", added: 1, deleted: 1 }] } });
  expect(rowLabel(one[0].rows[0])).toBe("README.md, modified, 1 line added, 1 removed");
  const c = changeGroups({ ...SNAP, entries: [{ path: "x/y.js", status: "M", index: "", work: "M", conflicted: true }], stats: { files: [] } });
  expect(rowLabel(c[0].rows[0])).toBe("y.js, in x, conflicted, resolve it in the file");
});

test("a row's actions (the swipe's buttons, and VoiceOver's): Unstage when staged; Stage, then Discard when not; none on a conflict", () => {
  const [staged, unstaged] = changeGroups(SNAP);
  expect(rowActions(staged.rows[0])).toEqual([{ id: "unstage", title: "Unstage", label: "Unstage mobileNav.js", cmd: "git_unstage" }]);
  expect(rowActions(unstaged.rows[0])).toEqual([
    { id: "stage", title: "Stage", label: "Stage keyRow.js", cmd: "git_stage" },
    { id: "discard", title: "Discard", label: "Discard changes to keyRow.js", destructive: true },
  ]);
  expect(rowActions(unstaged.rows[3]).map((a) => a.label)).toEqual(["Stage project.html", "Delete project.html"]);
  const c = changeGroups({ ...SNAP, entries: [{ path: "y.js", status: "M", index: "", work: "M", conflicted: true }] });
  expect(rowActions(c[0].rows[0])).toEqual([]);
});

test("the swipe (Q13): it waits for 10pt, a vertical drag is a scroll, past 60 it rests open, past 250 it runs the row's first action", () => {
  expect(swipeMove({ dx: -6, dy: 2 })).toBe("wait");
  expect(swipeMove({ dx: -4, dy: 14 })).toBe("cancel");
  expect(swipeMove({ dx: -14, dy: 3 })).toBe("track");
  expect(swipeMove({ dx: 14, dy: 3 })).toBe("track");
  expect(swipeEnd(-30)).toBe("reset");
  expect(swipeEnd(-61)).toBe("reveal");
  expect(swipeEnd(-249)).toBe("reveal");
  expect(swipeEnd(-251)).toBe("run");
});

test("Discard asks first, saying what it does: tracked files go back, an untracked one is deleted on the server", () => {
  const [, unstaged] = changeGroups(SNAP);
  expect(discardCopy(unstaged.rows[0], { server: "studio" })).toEqual({
    title: "Discard changes to keyRow.js?",
    body: "keyRow.js goes back to its staged state. This can't be undone.",
    confirm: "Discard changes",
  });
  expect(discardCopy(unstaged.rows[3], { server: "studio" })).toEqual({
    title: "Delete project.html?",
    body: "It's untracked, so git has no copy: it's deleted on studio. This can't be undone.",
    confirm: "Delete",
  });
  expect(discardCopy(unstaged.rows[0], { vcs: "jj" }).body).toBe("keyRow.js goes back to its state in the parent change (@-). Undo can bring the edits back.");
});

test("a repo Conch only reads lists its changes in one group, with nothing to run", () => {
  const snap = {
    vcs: "git", access: "read-only", branch: "main", upstream: "origin/main", ahead: 2, behind: 1,
    entries: [entry("M", "a.txt", "staged"), entry("M", "b.txt", "unstaged")],
  };
  expect(changeGroups(snap).map((g) => [g.title, g.count, g.bulk])).toEqual([["Changes", 2, null]]);
  expect(rowActions(changeGroups(snap)[0].rows[0], { access: "read-only" })).toEqual([]);
  expect(branchAction(snap)).toBeNull();
  expect(branchAction({ ...snap, access: "legacy" })).not.toBeNull();
});
