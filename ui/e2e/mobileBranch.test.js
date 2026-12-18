// The iPhone's branch sheet (design/iphone/project.html D; PJ4), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world (iphoneWorld.js BRANCHES: term.hut on ios-now ↑2 ↓1, claude working
// in .worktrees/ios-projects, main and keyrow-dock). The repo here answers
// the desktop branch menu's commands (titlebar.js buildBranchMenu) the way
// a real one would and sends the status service's next snapshot.
//
// Pinned: the capsule opens the sheet at its medium detent (large by the
// grabber), Worktrees then Branches then Remote branches, the rows' words
// and VoiceOver sentences, the filter, a switch running git_checkout as the
// desktop does and the header following, a dirty tree's refusal offering
// Stash & switch (and only showing it under jj), New branch checking its
// name before git_branch_create, and the accessibility checks.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import { iphoneWorld, PROJECTS, BRANCHES } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, setAppearance,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO = { host: "studio", user: "hutson" };
const TERMHUT = PROJECTS.find((p) => p.id === "termhut");
const WT = `${TERMHUT.path}/${BRANCHES.worktrees[1].path}`;
const DIRTY = "error: Your local changes to the following files would be overwritten by checkout:\n\tui/src/keyRow.js\nPlease commit your changes or stash them before you switch branches.\nAborting";
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

/// term.hut's repo as the branch commands change it.
function repo({ vcs = "git" } = {}) {
  const base = iphoneWorld().snapshot(TERMHUT);
  const r = {
    branch: "ios-now",
    local: ["ios-now", "ios-projects", "main", "keyrow-dock"],
    dirty: false, // the next switch is refused for local changes
    stashed: false,
  };
  r.snapshot = () => ({ ...base, vcs, branch: r.branch, ...(r.branch === "ios-now" ? {} : { ahead: 0, behind: 0, upstream: null }) });
  // git_branches' shape (worktrees.rs parse_branch_refs).
  r.branches = () => ({
    local: r.local.map((name) => ({
      name, current: name === r.branch,
      upstream: name === "ios-now" ? "origin/ios-now" : name === "main" ? "origin/main" : null,
      ahead: name === "ios-now" ? 2 : name === "main" ? 0 : null,
      behind: name === "ios-now" ? 1 : name === "main" ? 0 : null,
    })),
    remote: ["origin/ios-now", "origin/main", "origin/feat/ipad"],
  });
  return r;
}

/// Boot on term.hut's Sessions with the repo answering, claude working in
/// a worktree of it.
async function openBranches(opts = {}) {
  const r = repo(opts);
  let backend = null;
  const send = () => backend.emit("git://status", { root: TERMHUT.path, snapshot: r.snapshot() });
  const nav = { v: 2, tab: "projects", route: { view: "project", id: "termhut", seg: "sessions" }, last: null };
  const claudeState = iphoneWorld().handlers().claude_state;
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.getItem("hut.mobile.nav") || localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), nav],
    extra: (b) => {
      backend = b;
      // The working claude is in .worktrees/ios-projects (claude_state's worktree).
      b.on("claude_state", (args) => {
        const out = claudeState(args);
        for (const s of out.sessions) {
          if (s.cwd === TERMHUT.path && s.status === "busy") Object.assign(s, { worktree: WT, cwd: WT, branch: "ios-projects" });
        }
        return out;
      });
      b.on("git_status_watch", ({ root }) => (root === TERMHUT.path ? r.snapshot() : null));
      b.on("git_status_poke", ({ root }) => {
        if (root === TERMHUT.path) setTimeout(send, 20);
      });
      b.on("git_branches", () => r.branches());
      b.on("git_checkout", ({ branch }) => {
        if (r.dirty) throw DIRTY;
        if (branch === "ios-projects") throw `fatal: 'ios-projects' is already used by worktree at '${WT}'`;
        const short = branch.startsWith("origin/") ? branch.slice(7) : branch;
        if (!r.local.includes(short)) r.local.push(short);
        r.branch = short;
      });
      b.on("git_stash_push", () => {
        r.dirty = false;
        r.stashed = true;
      });
      b.on("git_branch_create", ({ name }) => {
        if (r.dirty) throw DIRTY;
        r.local.push(name);
        r.branch = name;
      });
    },
  });
  await phoneInsets(ui.page);
  await ui.page.waitForSelector(".m-pj-title");
  send();
  await ui.page.waitForFunction(() => document.querySelector(".m-pj-ab")?.textContent === "↑2 ↓1");
  return { ui, r, send };
}

/// Tap the capsule; the sheet's lists in.
async function tapCapsule(ui, { worktree = true } = {}) {
  await ui.page.click(".m-pj-branch");
  await ui.page.waitForSelector(".m-br-sheet .m-br-row");
  if (worktree) {
    // The agent cards read in on their own clock; reopen until claude's worktree shows.
    for (let i = 0; i < 20 && !(await ui.page.$('.m-br-row[data-name="ios-projects"][data-kind="worktree"]')); i++) {
      await ui.page.click('.m-br-sheet [aria-label="Close"]');
      await ui.page.waitForSelector(".m-sheet", { state: "detached" });
      await sleep(400);
      await ui.page.click(".m-pj-branch");
      await ui.page.waitForSelector(".m-br-sheet .m-br-row");
    }
  }
  await sleep(450); // the slide-up
}

const rows = (ui) => ui.page.$$eval(".m-br-list", (lists) => lists.map((l) => [l.dataset.group, [...l.querySelectorAll(".m-br-row")].map((b) => [
  b.querySelector(".m-br-title").textContent, b.querySelector(".m-br-meta").textContent, !!b.querySelector(".m-br-check"),
])]));

describe.skipIf(!ready)("the branch sheet (project D)", () => {
  test("the capsule opens it at the medium detent, the project in view above: Worktrees, Branches, Remote branches; the keyboard stays down", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui);
      expect(await p.getAttribute(".m-br-sheet", "aria-label")).toBe("Branches and worktrees");
      expect(await p.getAttribute(".m-br-sheet", "data-detent")).toBe("medium");
      expect(await p.textContent(".m-br-sheet .m-sheet-title")).toBe("Branch");
      // The project stays in view above it: its title and capsule.
      const sheetTop = (await p.locator(".m-br-sheet").boundingBox()).y;
      const cap = await p.locator(".m-pj-branch").boundingBox();
      expect(cap.y + cap.height).toBeLessThan(sheetTop);
      expect(Math.round(sheetTop)).toBeGreaterThan(300);
      // × leading, New branch (+) trailing.
      expect(await p.getAttribute(".m-br-sheet .m-sheet-head .m-sheet-btn.action", "aria-label")).toBe("New branch");
      expect(await p.getAttribute(".m-br-filter", "placeholder")).toBe("Filter branches");
      expect(await texts(ui, ".m-br-group")).toEqual(["Worktrees", "Branches", "Remote branches"]);
      expect(await rows(ui)).toEqual([
        ["worktrees", [["ios-now", "~/code/term.hut·↑2 ↓1", true], ["ios-projects", "claude working·.worktrees/ios-projects", false]]],
        ["branches", [["main", "origin/main", false], ["keyrow-dock", "local only", false]]],
        ["remotes", [["origin/feat/ipad", "switching makes a local branch", false]]],
      ]);
      // One sentence per row, in the order VoiceOver reads it; the current one says so.
      expect(await p.$$eval(".m-br-row", (els) => els.map((e) => e.getAttribute("aria-label")))).toEqual([
        "ios-now, current, 2 ahead, 1 behind",
        "ios-projects, claude working, in .worktrees/ios-projects",
        "main, tracks origin/main",
        "keyrow-dock, local only",
        "origin/feat/ipad, remote. Switching makes a local branch",
      ]);
      expect(await p.getAttribute('.m-br-row[data-name="ios-now"]', "aria-current")).toBe("true");
      // The working ring says it in a word, not colour alone.
      expect(await p.$eval('.m-br-row[data-name="ios-projects"] .m-state', (e) => [e.className, e.textContent])).toEqual(["m-state working", "claude working"]);
      // The keyboard doesn't open by itself.
      expect(await p.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
      // The grabber takes it to large; × closes it.
      await p.click(".m-br-sheet .m-sheet-grab");
      await p.waitForFunction(() => document.querySelector(".m-br-sheet")?.dataset.detent === "large");
      await p.click('.m-br-sheet [aria-label="Close"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_checkout")).toEqual([]);
      expect(ui.backend.callsOf("git_branches")[0]).toEqual({ path: TERMHUT.path, conn: STUDIO });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tap switches the branch with the desktop's git_checkout, closes the sheet, and the header follows; the current one just closes", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui, { worktree: false });
      await p.click('.m-br-row[data-name="ios-now"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_checkout")).toEqual([]);
      await tapCapsule(ui, { worktree: false });
      await p.click('.m-br-row[data-name="main"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_checkout")).toEqual([{ path: TERMHUT.path, branch: "main", conn: STUDIO }]);
      expect(await p.textContent(".toast.ok .toast-text")).toBe("Switched to main");
      await p.waitForFunction(() => document.querySelector(".m-pj-bname")?.textContent === "main");
      expect(await p.getAttribute(".m-pj-branch", "aria-label")).toBe("Branch main. Branches and worktrees");
      // Reopened: main is the checked one now.
      await tapCapsule(ui, { worktree: false });
      expect(await p.getAttribute('.m-br-row[data-name="main"]', "aria-current")).toBe("true");
      // A remote branch: the same invoke, with its remote name (git makes the tracking branch).
      await p.click('.m-br-row[data-name="origin/feat/ipad"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_checkout").at(-1)).toEqual({ path: TERMHUT.path, branch: "origin/feat/ipad", conn: STUDIO });
      await p.waitForFunction(() => document.querySelector(".m-pj-bname")?.textContent === "feat/ipad");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the filter narrows every group as you type; Return switches to the top match; nothing matching says so", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui, { worktree: false });
      await p.fill(".m-br-filter", "NOW");
      expect(await texts(ui, ".m-br-title")).toEqual(["ios-now"]);
      await p.fill(".m-br-filter", "zzz");
      expect(await texts(ui, ".m-br-note")).toEqual(["No branches match “zzz”"]);
      await p.fill(".m-br-filter", "key");
      expect(await texts(ui, ".m-br-title")).toEqual(["keyrow-dock"]);
      await p.press(".m-br-filter", "Enter");
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_checkout")).toEqual([{ path: TERMHUT.path, branch: "keyrow-dock", conn: STUDIO }]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a dirty tree: git refuses, and the sheet offers Stash & switch as the desktop does — Cancel leaves it, Stash & switch stashes then switches", async () => {
    const { ui, r } = await openBranches();
    try {
      const p = ui.page;
      r.dirty = true;
      await tapCapsule(ui, { worktree: false });
      await p.click('.m-br-row[data-name="main"]');
      await p.waitForSelector(".m-br-confirm");
      expect(await p.textContent(".m-sheet:has(.m-br-confirm) .m-sheet-title")).toBe("Can't switch to main");
      expect(await p.textContent(".m-br-why")).toBe(DIRTY);
      expect(await texts(ui, ".m-br-confirm button")).toEqual(["Stash & switch", "Cancel"]);
      await p.click(".m-br-no");
      await p.waitForSelector(".m-br-confirm", { state: "detached" });
      await sleep(200);
      expect(ui.backend.callsOf("git_stash_push")).toEqual([]);
      expect(ui.backend.callsOf("git_checkout").length).toBe(1);
      // The branch sheet is still up; this time, stash.
      await p.click('.m-br-row[data-name="main"]');
      await p.waitForSelector(".m-br-confirm");
      await p.click(".m-br-yes");
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_stash_push")).toEqual([{ path: TERMHUT.path, message: "auto-stash before switching to main", includeUntracked: true, conn: STUDIO }]);
      expect(ui.backend.callsOf("git_checkout").length).toBe(3);
      await p.waitForFunction(() => document.querySelector(".m-pj-bname")?.textContent === "main");
      expect(await texts(ui, ".toast.ok .toast-text")).toContain("Stashed changes and switched to main");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a worktree the app doesn't follow, with claude at work in it: the row opens claude's session there — no switch git would refuse", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui);
      const wt = '.m-br-row[data-name="ios-projects"][data-kind="worktree"]';
      expect(await p.getAttribute(wt, "aria-disabled")).toBe(null);
      await p.click(wt);
      await p.waitForSelector(".m-br-sheet", { state: "detached" });
      await p.waitForFunction(() => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.view === "session", null, { timeout: 8000 });
      const route = JSON.parse(await p.evaluate(() => localStorage.getItem("hut.mobile.nav"))).route;
      expect(route.ref.startsWith("hutson@studio:0/termhut/term:")).toBe(true);
      // claude's own pane, the one working in .worktrees/ios-projects.
      await p.waitForFunction(() => document.querySelector(".m-ses-name")?.textContent === "claude · term.hut", null, { timeout: 8000 });
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent.startsWith("Working"), null, { timeout: 8000 });
      expect(ui.backend.callsOf("git_checkout")).toEqual([]);
      // (pi is down in this world: that toast is not this sheet's.)
      expect(await p.evaluate(() => [...document.querySelectorAll(".toast.err")].map((t) => t.textContent).filter((t) => /worktree|checkout|switch/i.test(t)))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("under jj, which has no stash, the refusal is only shown; + is New bookmark", async () => {
    const { ui, r } = await openBranches({ vcs: "jj" });
    try {
      const p = ui.page;
      r.dirty = true;
      await tapCapsule(ui, { worktree: false });
      expect(await p.getAttribute(".m-br-sheet .m-sheet-btn.action", "aria-label")).toBe("New bookmark");
      await p.click('.m-br-row[data-name="main"]');
      await p.waitForSelector(".toast.err");
      expect(await p.$(".m-br-confirm")).toBe(null);
      expect(ui.backend.callsOf("git_stash_push")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("New branch: + pushes a name sheet; the name is checked before git sees it; Create runs git_branch_create and switches", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui, { worktree: false });
      await p.click(".m-br-sheet .m-sheet-btn.action");
      await p.waitForSelector(".m-br-new");
      const nb = ".m-sheet:has(.m-br-new)";
      expect(await p.textContent(`${nb} .m-sheet-title`)).toBe("New branchfrom ios-now");
      expect(await p.getAttribute(`${nb} .m-sheet-btn.done`, "aria-label")).toBe("Create");
      expect(await p.textContent(".m-br-hint")).toBe("Starts from ios-now and switches to it. Your changes come along.");
      // Not focused: the keyboard waits for a tap on the field.
      expect(await p.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
      // Create with nothing: it says what's missing, git isn't asked.
      await p.click(`${nb} .m-sheet-btn.done`);
      expect(await p.textContent(".m-br-err")).toBe("Name the branch");
      await p.fill(".m-br-name", "my branch");
      expect(await p.textContent(".m-br-err")).toBe("A branch name can't have spaces");
      expect(await p.getAttribute(".m-br-name", "aria-invalid")).toBe("true");
      await p.fill(".m-br-name", "main");
      expect(await p.textContent(".m-br-err")).toBe("There's already a branch called main");
      await p.click(`${nb} .m-sheet-btn.done`);
      await sleep(150);
      expect(ui.backend.callsOf("git_branch_create")).toEqual([]);
      expect(await p.$(".m-br-new")).not.toBe(null);
      await p.fill(".m-br-name", "feat/branch-sheet");
      expect(await p.textContent(".m-br-err")).toBe("");
      await p.press(".m-br-name", "Enter");
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(ui.backend.callsOf("git_branch_create")).toEqual([{ path: TERMHUT.path, name: "feat/branch-sheet", checkout: true, conn: STUDIO }]);
      await p.waitForFunction(() => document.querySelector(".m-pj-bname")?.textContent === "feat/branch-sheet");
      expect(await texts(ui, ".toast.ok .toast-text")).toContain("Created and switched to feat/branch-sheet");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const { ui } = await openBranches();
    try {
      const p = ui.page;
      await tapCapsule(ui);
      await assertTargets(p, ".m-br-sheet");
      await assertNames(p.locator(".m-br-sheet"));
      // Nothing here approves, stops or deletes an agent.
      const names = await p.$$eval(".m-br-sheet button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.filter((n) => /approve|allow|deny|stop|kill|delete/i.test(n))).toEqual([]);
      await assertReducedTransparency(p, [".m-br-sheet"]);
      // Measured solid (the checker can't see through the glass's blur), once
      // the sheet's background-color transition has run, in each.
      for (const ap of ["dark", "light"]) {
        await setAppearance(p, ap);
        await sleep(400);
        await assertContrast(p, [
          '.m-br-row:not(.cur) .m-br-title', ".m-br-mt", ".m-br-group", ".m-br-meta .m-state", ".m-br-filter", ".m-sheet-title",
        ], 4.5, { appearances: [null] });
      }
      // The tint (the current branch): a11yChecks.js's light source sets no
      // accent (as mobileProject.test.js notes), so it's measured in Default only.
      await setAppearance(p, "dark");
      await sleep(400);
      await assertContrast(p, [".m-br-row.cur .m-br-title"], 4.5, { appearances: [null] });
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      // Reduce Motion: closed and opened again, it fades in, nothing slides.
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.click('.m-br-sheet [aria-label="Close"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      await p.click(".m-pj-branch");
      await p.waitForSelector(".m-br-sheet .m-br-row");
      expect(await p.$eval(".m-br-sheet", (e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-in");
      await sleep(400);
      await assertReducedMotion(p, [".m-br-sheet", ".m-br-row"]);
      // The New branch sheet and the stash ask: targets and names too.
      await p.click(".m-br-sheet .m-sheet-btn.action");
      await p.waitForSelector(".m-br-new");
      await assertTargets(p, ".m-sheet:has(.m-br-new)");
      await assertNames(p.locator(".m-sheet:has(.m-br-new)"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
