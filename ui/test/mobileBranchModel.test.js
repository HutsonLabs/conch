// Pins ui/src/mobileBranchModel.js: the branch sheet on the iPhone
// (design/iphone/project.html D; design/plans/iphone-redesign.md §3
// "Project D", PJ4). Worktrees first (the current one checked, with its
// path and ↑ ↓; one an agent works in says so), then the branches, then the
// remote ones; the filter; the sentence VoiceOver reads per row; a new
// branch's name checked before git sees it; and the desktop's dirty-tree
// rule (titlebar.js buildBranchMenu: stash & switch, never under jj).
import { test, expect } from "bun:test";
import {
  REMOTE_CAP, shortPath, worktreeRows, branchRows, sheetModel, validateBranchName, dirtyRefusal, switchedToast,
  createdToast, newBranchTitle,
} from "../src/mobileBranchModel.js";

const ROOT = "/Users/hutson/code/term.hut";
// git_branches' shape (worktrees.rs parse_branch_refs).
const BR = {
  local: [
    { name: "ios-now", current: true, upstream: "origin/ios-now", ahead: null, behind: null },
    { name: "ios-projects", current: false, upstream: null, ahead: null, behind: null },
    { name: "keyrow-dock", current: false, upstream: null, ahead: null, behind: null },
    { name: "main", current: false, upstream: "origin/main", ahead: 0, behind: 3 },
  ],
  remote: ["origin/ios-now", "origin/main", "origin/feat/ipad"],
};
// An agent card working in a worktree (agentSessions.js claudeWhere).
const WORKING = {
  agent: "claude", status: "working",
  where: { worktree: "ios-projects", branch: "ios-projects", path: `${ROOT}/.worktrees/ios-projects` },
};

test("a path reads from the project's root when it's under it, else from home", () => {
  expect(shortPath(ROOT, ROOT)).toBe("~/code/term.hut");
  expect(shortPath(`${ROOT}/.worktrees/ios-projects`, ROOT)).toBe(".worktrees/ios-projects");
  expect(shortPath("/home/dev/code/api", "/srv")).toBe("~/code/api");
  expect(shortPath("/srv/x", "/opt")).toBe("/srv/x");
});

test("worktrees: the current checkout first, checked, with its path and ↑ ↓; one an agent works in says so", () => {
  const rows = worktreeRows({ root: ROOT, branch: "ios-now", ahead: 2, behind: 1, cards: [{ ...WORKING, ref: "hutson@studio:0/termhut/holder:hut_sh_termhutwork" }] });
  expect(rows.map((r) => [r.name, r.current, r.meta])).toEqual([
    ["ios-now", true, ["~/code/term.hut", "↑2 ↓1"]],
    ["ios-projects", false, [".worktrees/ios-projects"]],
  ]);
  expect(rows[0].label).toBe("ios-now, current, 2 ahead, 1 behind");
  expect(rows[1].state).toMatchObject({ kind: "working", glyph: "working", tone: "working", word: "claude working" });
  expect(rows[1].label).toBe("ios-projects, claude working, in .worktrees/ios-projects");
  expect(rows[1].path).toBe(`${ROOT}/.worktrees/ios-projects`);
});

test("worktrees: a child project (a worktree the app follows) opens as itself; two agents in one worktree are one row", () => {
  const rows = worktreeRows({
    root: ROOT, branch: "ios-now",
    children: [{ id: "wt1", path: `${ROOT}/.worktrees/ios-projects`, branch: "ios-projects" }],
    cards: [WORKING, { ...WORKING, status: "waiting" }],
  });
  expect(rows.length).toBe(2);
  expect(rows[1]).toMatchObject({ name: "ios-projects", anchorId: "wt1" });
  // Waiting outranks working: it's what you'd most want to know.
  expect(rows[1].state.word).toBe("claude waiting on you");
  // In step with its upstream, the current one says nothing about it.
  expect(worktreeRows({ root: ROOT, branch: "ios-now" })[0].meta).toEqual(["~/code/term.hut"]);
  expect(worktreeRows({ root: ROOT, branch: "ios-now" })[0].label).toBe("ios-now, current");
  // An agent on the checkout itself is no worktree.
  expect(worktreeRows({ root: ROOT, branch: "ios-now", cards: [{ ...WORKING, where: null, branch: "main" }] }).length).toBe(1);
});

test("branches: the rest, each with its upstream (or local only) and ↑ ↓ when known; remotes a local tracks aren't repeated", () => {
  const { branches, remotes, more } = branchRows({ local: BR.local, remote: BR.remote, taken: new Set(["ios-now", "ios-projects"]) });
  expect(branches.map((r) => [r.name, r.meta])).toEqual([
    ["keyrow-dock", ["local only"]],
    ["main", ["origin/main", "↓3"]],
  ]);
  expect(branches.map((r) => r.label)).toEqual(["keyrow-dock, local only", "main, tracks origin/main, 3 behind"]);
  expect(remotes.map((r) => [r.name, r.meta, r.label])).toEqual([
    ["origin/feat/ipad", ["switching makes a local branch"], "origin/feat/ipad, remote. Switching makes a local branch"],
  ]);
  expect(more).toBe(0);
  const many = branchRows({ local: [], remote: Array.from({ length: REMOTE_CAP + 5 }, (_, i) => `origin/b${i}`) });
  expect([many.remotes.length, many.more]).toEqual([REMOTE_CAP, 5]);
});

test("the sheet: the filter narrows every group, case-blind; empty says why", () => {
  const base = { root: ROOT, branch: "ios-now", ahead: 2, behind: 1, branches: BR, cards: [WORKING] };
  const all = sheetModel(base);
  expect(all.worktrees.map((r) => r.name)).toEqual(["ios-now", "ios-projects"]);
  expect(all.branches.map((r) => r.name)).toEqual(["keyrow-dock", "main"]);
  expect(all.remotes.map((r) => r.name)).toEqual(["origin/feat/ipad"]);
  expect(all.empty).toBe(null);
  const ios = sheetModel({ ...base, query: "IOS" });
  expect([ios.worktrees.length, ios.branches.length, ios.remotes.length]).toEqual([2, 0, 0]);
  expect(sheetModel({ ...base, query: "zzz" }).empty).toBe("No branches match “zzz”");
  // The current branch's own ↑ ↓ win over the status snapshot's when git_branches knows them.
  const own = sheetModel({ ...base, branches: { local: [{ name: "ios-now", current: true, upstream: "origin/ios-now", ahead: 4, behind: 0 }], remote: [] } });
  expect(own.worktrees[0].meta).toEqual(["~/code/term.hut", "↑4"]);
  // Not a repo (git_branches failed) and no branch: nothing to list.
  expect(sheetModel({ root: ROOT, branch: null, branches: { local: [], remote: [] } }).empty).toBe("No branches");
});

test("a new branch's name: checked before git sees it", () => {
  const have = ["main", "ios-now"];
  expect(validateBranchName("feat/ipad", have)).toBe(null);
  expect(validateBranchName("", have)).toBe("Name the branch");
  expect(validateBranchName("   ", have)).toBe("Name the branch");
  expect(validateBranchName("main", have)).toBe("There's already a branch called main");
  expect(validateBranchName("my branch", have)).toBe("A branch name can't have spaces");
  expect(validateBranchName("a..b", have)).toBe("A branch name can't have “..”");
  for (const bad of ["a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b"]) {
    expect(validateBranchName(bad, have)).toBe("A branch name can't have ~ ^ : ? * [ or \\");
  }
  for (const bad of ["-x", "/x", "x/", "x.", "x.lock", "a//b", "a/.b", ".a", "@", "a@{b"]) {
    expect(validateBranchName(bad, have)).toBe(`“${bad}” isn't a name git accepts`);
  }
});

test("a switch git refuses for local changes offers stash & switch, as the desktop does; jj has no stash", () => {
  const msg = "error: Your local changes to the following files would be overwritten by checkout:\n\tui/src/keyRow.js\nPlease commit your changes or stash them before you switch branches.";
  expect(dirtyRefusal(msg, "git")).toBe(true);
  expect(dirtyRefusal(msg, "jj")).toBe(false);
  expect(dirtyRefusal("fatal: 'ios-projects' is already used by worktree at '/x'", "git")).toBe(false);
  expect(switchedToast("main", "git")).toBe("Switched to main");
  expect(switchedToast("main", "jj")).toBe("New change on main");
  expect(createdToast("feat", "git")).toBe("Created and switched to feat");
  expect(createdToast("feat", "jj")).toBe("Created bookmark feat");
  expect(newBranchTitle("git")).toBe("New branch");
  expect(newBranchTitle("jj")).toBe("New bookmark");
});

test("worktrees the app doesn't follow: an agent's opens its session; one with none to open is greyed and says why — never a switch git refuses", () => {
  const REF = "hutson@studio:0/termhut/holder:hut_sh_termhutwork";
  // The agent working there: the row opens its session (its card's ref).
  const withAgent = worktreeRows({ root: ROOT, branch: "ios-now", cards: [{ ...WORKING, ref: REF }] });
  expect(withAgent[1]).toMatchObject({ name: "ios-projects", anchorId: null, open: REF, disabled: null });
  expect(withAgent[1].label).toBe("ios-projects, claude working, in .worktrees/ios-projects");
  // The one that says the state is the one opened: waiting outranks working.
  const two = worktreeRows({ root: ROOT, branch: "ios-now", cards: [{ ...WORKING, ref: "a" }, { ...WORKING, status: "waiting", ref: "b" }] });
  expect(two[1].open).toBe("b");
  // A card the phone can't open (no ref): another with one still opens.
  expect(worktreeRows({ root: ROOT, branch: "ios-now", cards: [{ ...WORKING, status: "waiting" }, { ...WORKING, ref: "a" }] })[1].open).toBe("a");
  // Nothing to open there: greyed, with the reason in the row and in its sentence.
  const none = worktreeRows({ root: ROOT, branch: "ios-now", cards: [WORKING] });
  expect(none[1]).toMatchObject({ open: null, disabled: "Checked out in its own worktree" });
  expect(none[1].meta).toEqual([".worktrees/ios-projects", "Checked out in its own worktree"]);
  expect(none[1].label).toBe("ios-projects, claude working, in .worktrees/ios-projects, unavailable: checked out in its own worktree");
  // A worktree the app follows opens as a project, whatever works there.
  const followed = worktreeRows({
    root: ROOT, branch: "ios-now", cards: [WORKING],
    children: [{ id: "wt1", path: `${ROOT}/.worktrees/ios-projects`, branch: "ios-projects" }],
  });
  expect(followed[1]).toMatchObject({ anchorId: "wt1", open: null, disabled: null });
  // The current checkout is neither.
  expect(none[0]).toMatchObject({ open: null, disabled: null });
});
