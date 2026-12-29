// The Source control panel in a jj repo (ui/src/changesPanel.js) against a
// fake backend: committing by file, branches, the next step with the remote,
// commits' own actions, undo, a message being typed surviving a repaint, a
// file dragged onto a commit moving there, and the cards of a repo Conch
// can't change yet.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/home/me/proj";
const AT = "kkkkkkkkkkkk";
const TWO = "llllllllllll";
const ONE = "mmmmmmmmmmmm";
const LOW = "nnnnnnnnnnnn";

const change = (id, description, files, more = {}) => ({
  change: id, commit: `c0${id}`, description, parents: [], empty: !files.length, conflict: false, immutable: false, divergent: false,
  current: false, files: files.map((path) => ({ status: "M", path })), moreFiles: 0, conflicts: [], bookmarks: [], pushed: false, ...more,
});
const stack = () => [
  change(AT, "", [], { current: true, parents: [TWO] }),
  change(TWO, "Second change", ["src/two.js", "src/both.js"], { parents: [ONE], bookmarks: ["feat"] }),
  change(ONE, "First change", ["one.js"], { parents: [LOW] }),
  change(LOW, "Lower change", ["low.js"], { parents: ["trunk"], bookmarks: ["low"], pushed: true }),
];
const branch = (name, changes, more = {}) => ({
  name, integration: name === "main", changes, published: true, ahead: 0, incoming: 0, replaced: 0, ...more,
});
const answer = (more = {}) => ({
  workspace: "default", base: "main", truncated: false, stack: stack(), ops: [],
  branches: [branch("feat", [TWO, ONE], { ahead: 2 }), branch("low", [LOW])],
  under: { name: "main", incoming: 0 }, remote: "github.com", undo: ["Committed “Second change”", "Pulled"],
  workspaces: [{ name: "busy", root: `${ROOT}/.worktrees/busy`, target: "main", pending: 2, conflict: false, subject: "w", files: ["live.js"] }],
  ...more,
});
const LIVE = [{ path: "live.js", status: "M", work: "M" }, { path: "src/more.js", status: "M", work: "M" }];
const jjSnap = (op, entries = LIVE) => ({ branch: "feat", entries, vcs: "jj", access: "jj", jjOp: op, jjReady: true });

async function boot({ refuseUndo = false, more = {} } = {}) {
  const calls = [];
  const state = { answer: answer(more), reads: 0 };
  const ui = await openUi(pw, (b) => {
    const log = (cmd, ret = null) => b.on(cmd, ({ conn: _c, path: _p, ...args }) => {
      calls.push([cmd, args]);
      return typeof ret === "function" ? ret(args) : ret;
    });
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", () => ({ entries: [{ name: "live.js", isDir: false, size: 1, mtime: 0 }], capped: false, total: 1 }));
    b.on("git_branches", () => ({ local: [{ name: "feat" }, { name: "low" }, { name: "main", current: true }], remote: ["origin/main", "origin/theirs"] }));
    b.on("jj_changes", () => {
      state.reads++;
      return state.answer;
    });
    log("jj_change", ({ action }) => {
      if (refuseUndo && action.op === "undo" && !action.edits) throw new Error("Undo would take back file edits: …");
      return "ok";
    });
    for (const c of ["git_checkout", "git_branch_create", "git_branch_rename", "git_branch_delete", "git_fetch"]) log(c);
    log("git_pull", "Pulled 1 commit from feat");
    log("git_push", {});
    log("kit_jj_adopt", { status: "adopted", detail: "main" });
  });
  await ui.page.waitForSelector(`#tree-root .tree-item[data-path="${ROOT}/live.js"]`);
  const status = (snapshot) => ui.backend.emit("git://status", { root: ROOT, snapshot });
  const git = async () => {
    await ui.page.waitForSelector("#git-count:not([hidden])");
    await ui.page.click("#git-toggle");
    await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
  };
  const open = async () => {
    status(jjSnap("1"));
    await git();
    await ui.page.waitForSelector(row(ONE));
  };
  const said = async (n) => {
    await until(() => calls.length === n);
    await ui.page.waitForSelector(".jjc:not(.busy)");
    return calls[n - 1];
  };
  return { ui, page: ui.page, calls, state, status, git, open, said };
}

const row = (id) => `.jjc-change[data-change="${id}"]`;
const button = (page, scope, name) => page.locator(scope).getByRole("button", { name, exact: true });
const pick = (page, label) => page.locator(".tree-menu button", { hasText: label }).first().click();
const until = async (fn) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(fn()).toBeTruthy();
};

describe.skipIf(!ready)("the Source control panel", () => {
  test("shows the branches down to main, and reads them again only when an operation ran", async () => {
    const { ui, page, state, status, open } = await boot();
    try {
      await open();
      expect(await page.locator(".jjc-branch").innerText()).toContain("feat");
      expect(await page.locator(".jjc-branch small").textContent()).toBe("github.com");
      expect(await page.locator(".jjc-seg-head > .jjc-text").allTextContents()).toEqual(["feat", "low", "main"]);
      expect(await page.locator(".jjc-title .jjc-text").allTextContents()).toEqual(["Second change", "First change", "Lower change"]);
      expect(await page.locator(".jjc-title .jjc-hint").allTextContents()).toEqual(["↑", "↑"]);
      expect(await page.locator(".jjc-also").allTextContents()).toEqual(["Also changed on busy"]);
      expect(await page.locator(".jjc-undo-text").textContent()).toBe("Committed “Second change”");
      // Git's commit box and the filter bar's + and ⋯ are gone.
      for (const s of ["#git-commit", "#tree-new-btn", "#tree-more-btn"]) expect(await page.locator(s).isVisible()).toBe(false);
      await page.click(`${row(TWO)} .jjc-title`);
      expect(await page.locator(`${row(TWO)} .jjc-file .gname`).allTextContents()).toEqual(["two.js", "both.js"]);
      const n = state.reads;
      status(jjSnap("1", [{ path: "a.js", status: "M", work: "M" }]));
      await page.waitForFunction(() => document.querySelectorAll(".jjc-tick").length === 1);
      expect(state.reads).toBe(n);
      status(jjSnap("2"));
      await until(() => state.reads === n + 1);
      const over = await page.evaluate(() => { const r = document.getElementById("git-root"); return r.scrollWidth - r.clientWidth; });
      expect(over).toBeLessThanOrEqual(0);
      if (process.env.SHOT) await page.locator("#sidebar").screenshot({ path: process.env.SHOT });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("commits the ticked files, keeps a message through repaints and a failure, and amends", async () => {
    const { ui, page, status, open, said } = await boot();
    try {
      await open();
      const msg = ".jjc-msg";
      const commit = button(page, ".jjc-now", "Commit");
      expect(await commit.isDisabled()).toBe(true);
      await page.fill(msg, "half a tho");
      await page.focus(msg);
      status(jjSnap("2", [...LIVE, { path: "x.js", status: "M", work: "M" }]));
      await page.waitForFunction(() => document.querySelectorAll(".jjc-tick").length === 3);
      await page.keyboard.type("ught");
      expect(await page.inputValue(msg)).toBe("half a thought");
      await page.press(msg, "Control+Enter");
      expect(await said(1)).toEqual(["jj_change", { action: { op: "commit", message: "half a thought", files: [] } }]);
      expect(await page.inputValue(msg)).toBe("");
      await page.uncheck('.jjc-tick input[aria-label="Include x.js"]');
      await page.uncheck('.jjc-tick input[aria-label="Include live.js"]');
      expect(await page.locator(".jjc-count").textContent()).toBe("1 of 3 files");
      await page.fill(msg, "one file");
      await commit.click();
      expect((await said(2))[1].action).toEqual({ op: "commit", message: "one file", files: ["src/more.js"] });
      await page.click(`${row(LOW)} .jjc-title`);
      await button(page, row(LOW), "Add edits").click();
      expect((await said(3))[1].action).toEqual({ op: "amend", into: LOW, files: [] });
      await button(page, ".jjc-now", "More ways to commit").click();
      await pick(page, "Amend the last commit");
      expect((await said(4))[1].action).toEqual({ op: "amend", into: null, files: [] });
      ui.backend.on("jj_change", () => { throw new Error("no"); });
      await page.fill(msg, "kept");
      await commit.click();
      await page.waitForSelector(".toast.err");
      expect(await page.inputValue(msg)).toBe("kept");
    } finally {
      await ui.close();
    }
  }, T);

  test("branches: switch, create on top, one of the remote's, and why a name won't do", async () => {
    const { ui, page, open, said } = await boot();
    try {
      await open();
      const items = page.locator(".jjc-item .jjc-text");
      const menu = async () => {
        await page.click(".jjc-branch");
        await page.waitForFunction(() => document.querySelectorAll(".jjc-item").length === 4);
      };
      await menu();
      expect(await items.allTextContents()).toEqual(["low", "main", "busy", "origin/theirs"]);
      await items.nth(1).click();
      expect(await said(1)).toEqual(["git_checkout", { branch: "main" }]);
      await menu();
      expect(await page.getAttribute(".jjc-pop input", "placeholder")).toBe("New branch on top of feat");
      await page.fill(".jjc-pop input", "main");
      await page.keyboard.press("Enter");
      expect(await page.locator(".jjc-why").textContent()).toContain("main branch");
      await page.fill(".jjc-pop input", "my next thing");
      await page.keyboard.press("Enter");
      expect(await said(2)).toEqual(["git_branch_create", { name: "my-next-thing", checkout: true }]);
      await menu();
      await page.keyboard.press("Escape");
      expect(await page.locator(".jjc-pop").isVisible()).toBe(false);
      await button(page, ".jjc-seg.low", "Actions for low").click();
      expect(await page.locator(".tree-menu button").allTextContents()).toEqual(["Merge into main", "Rename…", "Copy branch name", "Delete branch…"]);
      await pick(page, "Merge into main");
      expect((await said(3))[1].action).toEqual({ op: "merge", branch: "low" });
      // Only the bottom one merges.
      await button(page, ".jjc-list", "Actions for feat").click();
      expect(await page.locator(".tree-menu button").first().isDisabled()).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("one button for the remote: pull first, then push; a push with no branch asks for a name; one that lost the race says so", async () => {
    const { ui, page, state, status, open, said, calls } = await boot();
    try {
      await open();
      const sync = page.locator('[data-focus="sync"]');
      expect(await sync.textContent()).toBe("Push 2");
      state.answer = answer({ branches: [branch("feat", [TWO, ONE], { ahead: 2, incoming: 1 }), branch("low", [LOW])] });
      status(jjSnap("2"));
      await page.waitForFunction(() => document.querySelector('[data-focus="sync"]').textContent === "Pull 1");
      state.answer = answer();
      await sync.click();
      expect((await said(1))[0]).toBe("git_pull");
      await page.waitForFunction(() => document.querySelector('[data-focus="sync"]').textContent === "Push 2");
      ui.backend.on("git_push", ({ bookmark }) => {
        calls.push(["git_push", bookmark ?? null]);
        if (!bookmark) throw new Error("No bookmark on @- to push: name one to create it there");
        return {};
      });
      await sync.click();
      await page.fill(".modal .prompt-input", "fix it");
      await page.locator(".modal .modal-btn.primary").click();
      expect(await said(3)).toEqual(["git_push", "fix-it"]);
      ui.backend.on("git_push", () => { throw new Error("The following references unexpectedly moved on the remote"); });
      await sync.click();
      await page.waitForSelector(".toast.err");
      expect(await page.locator(".toast.err").textContent()).toContain("Nothing was overwritten");
      expect(calls.at(-1)[0]).toBe("git_fetch");
    } finally {
      await ui.close();
    }
  }, T);

  test("a commit's own actions, and a file dragged onto one", async () => {
    const { ui, page, open, said } = await boot();
    try {
      await open();
      const menu = async (id, label) => {
        if ((await page.locator(`${row(id)} .jjc-open`).count()) === 0) await page.click(`${row(id)} .jjc-title`);
        await page.locator(`${row(id)} [data-focus="m:${id}"]`).click();
        await pick(page, label);
      };
      await menu(ONE, "Move up");
      expect((await said(1))[1].action).toEqual({ op: "reorder", change: ONE, dir: "up" });
      // Two messages: it asks which to keep.
      await menu(TWO, "Squash into the one below");
      await page.locator(".modal button", { hasText: "Combine both" }).click();
      expect((await said(2))[1].action).toEqual({ op: "squash", change: TWO, into: ONE, message: "First change\n\nSecond change" });
      await menu(TWO, "Split…");
      await page.fill(".modal .prompt-input", "just two");
      await page.locator(".jjc-pick input").first().check();
      await page.locator(".modal .modal-btn.primary").click();
      expect((await said(3))[1].action).toEqual({ op: "split", change: TWO, files: ["src/two.js"], message: "just two" });
      await button(page, row(ONE), "Reword").click();
      await page.keyboard.type("!");
      await page.keyboard.press("Control+Enter");
      expect((await said(4))[1].action).toEqual({ op: "describe", change: ONE, message: "First change!" });
      const from = await page.locator(".jjc-tick .jjc-file").first().boundingBox();
      const to = await page.locator(`${row(LOW)} .jjc-title`).boundingBox();
      await page.mouse.move(from.x + 40, from.y + 8);
      await page.mouse.down();
      await page.mouse.move(to.x + 40, to.y + 8, { steps: 6 });
      expect(await page.locator(`${row(LOW)}.drop`).count()).toBe(1);
      await page.mouse.up();
      expect((await said(5))[1].action).toEqual({ op: "move", change: AT, into: LOW, files: ["live.js"] });
      expect(await page.locator(".jjc-ghost").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a conflict stops the push and opens its file; the filter narrows the commits", async () => {
    const bad = stack();
    Object.assign(bad[2], { conflict: true, conflicts: ["one.js"] });
    const { ui, page, open } = await boot({ more: { stack: bad } });
    try {
      await open();
      expect(await page.locator('[data-focus="sync"]').isDisabled()).toBe(true);
      expect(await page.locator(`${row(ONE)} .jjc-hint`).textContent()).toBe("conflict");
      await page.click(`${row(ONE)} .jjc-title`);
      expect(await page.locator(`${row(ONE)} .jjc-warn`).textContent()).toContain("one.js");
      expect(await button(page, row(ONE), "Open file").isVisible()).toBe(true);
      expect(await button(page, row(ONE), "Fix conflict").isVisible()).toBe(true);
      expect(await page.getAttribute("#tree-filter-input", "placeholder")).toBe("Filter commits");
      await page.fill("#tree-filter-input", "low.js");
      await page.waitForFunction(() => document.querySelectorAll(".jjc-change").length === 1);
      expect(await page.locator(".jjc-seg-head > .jjc-text").allTextContents()).toEqual(["low"]);
      await page.fill("#tree-filter-input", "");
      await page.waitForSelector(row(TWO));
    } finally {
      await ui.close();
    }
  }, T);

  test("going back says what it undoes, and asks again when something else happened", async () => {
    const { ui, page, calls, open, said } = await boot({ more: { undo: ["Committed “C”", "Reworded a commit", "Pulled"], undoOps: ["o3", "o2", "o1"] } });
    try {
      await open();
      const op = (label, description = "") => ({ label, description, snapshot: false });
      let undone = [op("Committed “C”"), op("Reworded a commit")];
      let newest = "o3";
      let why;
      ui.backend.on("jj_go_back_plan", ({ op: to }) => ({ op: to, newest, why, disk: ["a.js"], undone }));
      ui.backend.on("jj_change", ({ action }) => {
        calls.push(["jj_change", { action }]);
        if (action.newest !== "o3") return "Went back";
        newest = "o4";
        undone = [{ description: "abandon commit c", snapshot: false }, ...undone];
        throw "Something else happened since: look at the list again";
      });
      const back = async () => {
        await page.click(".jjc-undo-text");
        await pick(page, "Go back to: Pulled");
      };
      await page.click(".jjc-undo-text");
      expect(await page.locator(".tree-menu button").allTextContents()).toEqual(["Now: Committed “C”", "Go back to: Reworded a commit", "Go back to: Pulled"]);
      await pick(page, "Go back to: Pulled");
      await page.waitForSelector(".gb-steps");
      expect(await page.locator(".gb-steps li").allTextContents()).toEqual(["Committed “C”", "Reworded a commit"]);
      expect(await page.locator(".confirm-modal").textContent()).toContain("This changes files on disk: a.js.");
      await page.locator(".confirm-modal .primary").click();
      await page.waitForFunction(() => document.querySelectorAll(".gb-steps li").length === 3);
      expect(await page.locator(".gb-steps li").first().textContent()).toBe("Dropped a commit");
      await page.locator(".confirm-modal .primary").click();
      await said(2);
      expect(calls.map((c) => c[1].action)).toEqual([{ op: "goBack", to: "o1", newest: "o3" }, { op: "goBack", to: "o1", newest: "o4" }]);
      why = "Commits were pushed since. Going back stops at a push";
      await page.waitForSelector(".gb-steps", { state: "detached" });
      await back();
      await page.getByText("Going back stops at a push").first().waitFor();
      expect(calls.length).toBe(2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an undo that would take file edits asks first", async () => {
    const { ui, page, open, said } = await boot({ refuseUndo: true });
    try {
      await open();
      await button(page, ".jjc-undo", "Undo").click();
      await page.locator(".modal button", { hasText: "Undo both" }).click();
      expect((await said(2))[1].action).toEqual({ op: "undo", edits: true });
    } finally {
      await ui.close();
    }
  }, T);

  test("plain git offers jj, no jj offers kit's settings, a legacy worktree keeps the commit box, no repo has no tabs", async () => {
    const { ui, page, calls, status, git } = await boot();
    try {
      const entries = [{ path: "s.js", status: "M", index: "M" }, { path: "w.js", status: "M", work: "M" }];
      const plain = { branch: "main", entries, vcs: "git", access: "read-only", jjReady: true };
      status(plain);
      await git();
      await page.waitForSelector(".jjc-card");
      expect(await page.locator("#git-root .gitem[data-path]").count()).toBe(2);
      expect(await page.locator("#git-commit").isVisible()).toBe(false);
      await page.locator(".jjc-card .jjc-btn", { hasText: "Use jj" }).click();
      await until(() => calls.length === 1);
      expect(calls[0][0]).toBe("kit_jj_adopt");
      status({ ...plain, jjReady: false });
      await page.waitForFunction(() => /needs jj/.test(document.querySelector(".jjc-card")?.textContent ?? ""));
      expect(await page.locator(".jjc-card .jjc-btn").textContent()).toBe("Open Settings");
      status({ branch: "wt", entries, vcs: "git", access: "legacy" });
      await page.waitForSelector("#git-commit-msg", { state: "visible" });
      expect(await page.locator(".jjc-card").count()).toBe(0);
      status({ error: "fatal: not a git repository (or any of the parent directories): .git" });
      await page.waitForFunction(() => document.getElementById("sidebar").dataset.tabs === "1");
      expect(await page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect(await page.locator("#git-toggle").isVisible()).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);
});
