// The Changes panel in a jj workspace (ui/src/changesPanel.js) against a fake
// backend: the stack replaces git's staging view, its edits go out as
// jj_change, a description being typed survives a repaint, a file dragged
// onto a change moves there, and a plain git repo is a read-only list with
// "Use jj".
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

const change = (id, description, files, more = {}) => ({
  change: id, commit: "c", description, parents: [], empty: !files.length, conflict: false, immutable: false, divergent: false,
  current: false, files: files.map((path) => ({ status: "M", path })), moreFiles: 0, conflicts: [], ...more,
});
const stack = () => [
  change(AT, "", [], { current: true, parents: [TWO] }),
  change(TWO, "Second change", ["src/two.js", "src/both.js"], { parents: [ONE] }),
  change(ONE, "First change", ["one.js"], { conflict: true, conflicts: ["one.js"], parents: ["trunk"] }),
];
const jjSnap = (op, entries = [{ path: "live.js", status: "M", work: "M" }]) => ({
  branch: "main", entries, vcs: "jj", access: "jj", jjOp: op,
});

async function boot({ refuseUndo = false } = {}) {
  const edits = [];
  let reads = 0;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", () => ({ entries: [{ name: "live.js", isDir: false, size: 1, mtime: 0 }], capped: false, total: 1 }));
    b.on("git_branches", () => ({ local: [{ name: "main", current: true }], remote: [] }));
    b.on("jj_changes", () => {
      reads++;
      return {
        workspace: "default", base: "main", truncated: false, stack: stack(),
        ops: [{ id: "o2", description: "describe commit abc", time: "2026-12-28T10:00:00Z", snapshot: false, workspace: "default" }],
        workspaces: [
          { name: "busy", root: `${ROOT}/.worktrees/busy`, target: "main", pending: 2, conflict: false, subject: "busy: w" },
          { name: "idle", root: `${ROOT}/.worktrees/idle`, target: "main", pending: 0, conflict: false, subject: "" },
        ],
      };
    });
    b.on("jj_change", ({ action }) => {
      edits.push(action);
      if (refuseUndo && action.op === "undo" && !action.edits) throw new Error("Undo would take back file edits: …");
      return "ok";
    });
    b.on("jj_land", ({ path }) => {
      edits.push({ op: "land", path });
      return { outcome: "landed", workspace: "busy", target: "main", changes: [] };
    });
    b.on("kit_jj_adopt", ({ path }) => {
      edits.push({ op: "adopt", path });
      return { status: "adopted", detail: "main" };
    });
  });
  await ui.page.waitForSelector(`#tree-root .tree-item[data-path="${ROOT}/live.js"]`);
  const status = (snapshot) => ui.backend.emit("git://status", { root: ROOT, snapshot });
  const git = async () => {
    await ui.page.waitForSelector("#git-count:not([hidden])");
    await ui.page.click("#git-toggle");
    await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
  };
  return { ui, page: ui.page, edits, status, git, reads: () => reads };
}

const row = (id) => `.jjc-change[data-change="${id}"]`;
const until = async (fn) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(fn()).toBeTruthy();
};

describe.skipIf(!ready)("the Changes panel", () => {
  test("shows the stack, and reads it again only when an operation ran", async () => {
    const { ui, page, status, git, reads } = await boot();
    try {
      status(jjSnap("1"));
      await git();
      await page.waitForSelector(row(ONE));
      expect(await page.locator(".jjc-change").count()).toBe(3);
      expect(await page.locator(`${row(AT)} .jjc-file .gname`).allTextContents()).toEqual(["live.js"]);
      expect(await page.locator(`${row(ONE)} .jjc-badge.conflict`).textContent()).toBe("conflict");
      expect(await page.locator(`${row(TWO)} .jjc-file`).count()).toBe(0);
      await page.click(`${row(TWO)} .jjc-title`);
      expect(await page.locator(`${row(TWO)} .jjc-file .gname`).allTextContents()).toEqual(["two.js", "both.js"]);
      // git's commit box is gone; pull and push stay.
      for (const s of ["#git-commit-msg", "#git-commit-btn", "#git-stage-all", "#git-stash"]) expect(await page.locator(s).isVisible()).toBe(false);
      expect(await page.locator("#git-push-btn").isVisible()).toBe(true);
      const n = reads();
      status(jjSnap("1", [{ path: "a.js", status: "M", work: "M" }, { path: "b.js", status: "U", work: "U" }]));
      await page.waitForFunction((s) => document.querySelectorAll(s).length === 2, `${row(AT)} .jjc-file`);
      expect(reads()).toBe(n);
      status(jjSnap("2"));
      await until(() => reads() === n + 1);
    } finally {
      await ui.close();
    }
  }, T);

  test("a description being typed survives a repaint and saves on ⌘↵; Esc puts it back", async () => {
    const { ui, page, edits, status, git } = await boot();
    try {
      status(jjSnap("1"));
      await git();
      const field = `${row(AT)} textarea`;
      await page.fill(field, "half a tho");
      await page.focus(field);
      status(jjSnap("2", [{ path: "x.js", status: "M", work: "M" }]));
      await page.waitForFunction(() => document.getElementById("git-count").textContent === "1");
      await page.keyboard.type("ught");
      expect(await page.inputValue(field)).toBe("half a thought");
      await page.keyboard.press("Control+Enter");
      await until(() => edits.length === 1);
      expect(edits[0]).toEqual({ op: "describe", change: AT, message: "half a thought" });
      // The repaint it held back comes now.
      await page.waitForFunction((s) => document.querySelector(s)?.textContent === "x.js", `${row(AT)} .jjc-file .gname`);
      await page.fill(field, "never mind");
      await page.press(field, "Escape");
      expect(edits.length).toBe(1);
    } finally {
      await ui.close();
    }
  }, T);

  test("menu actions, a drag between changes, and Land go to the backend", async () => {
    const { ui, page, edits, status, git } = await boot();
    try {
      status(jjSnap("1"));
      await git();
      const pick = async (id, label) => {
        await page.click(`${row(id)} .jjc-more`);
        await page.locator(".tree-menu button", { hasText: label }).first().click();
      };
      await pick(ONE, "Move up");
      await until(() => edits.length === 1);
      expect(edits[0]).toEqual({ op: "reorder", change: ONE, dir: "up" });
      await page.waitForSelector(".jjc:not(.busy)");
      // Two descriptions: it asks which to keep.
      await pick(TWO, "Squash into parent");
      await page.locator(".modal button", { hasText: "Combine both" }).click();
      await until(() => edits.length === 2);
      expect(edits[1]).toEqual({ op: "squash", change: TWO, into: ONE, message: "First change\n\nSecond change" });
      await page.waitForSelector(".jjc:not(.busy)");
      await pick(TWO, "Split by files");
      await page.fill(".modal .prompt-input", "just two");
      await page.locator(".jjc-pick input").first().check();
      await page.locator(".modal .modal-btn.primary").click();
      await until(() => edits.length === 3);
      expect(edits[2]).toEqual({ op: "split", change: TWO, files: ["src/two.js"], message: "just two" });
      await page.waitForSelector(".jjc:not(.busy)");
      const from = await page.locator(`${row(AT)} .jjc-file`).boundingBox();
      const to = await page.locator(`${row(TWO)} .jjc-head`).boundingBox();
      await page.mouse.move(from.x + 40, from.y + 8);
      await page.mouse.down();
      await page.mouse.move(to.x + 40, to.y + 8, { steps: 6 });
      expect(await page.locator(`${row(TWO)}.drop`).count()).toBe(1);
      await page.mouse.up();
      await until(() => edits.length === 4);
      expect(edits[3]).toEqual({ op: "move", change: AT, into: TWO, files: ["live.js"] });
      expect(await page.locator(".jjc-ghost").count()).toBe(0);
      await page.waitForSelector(".jjc:not(.busy)");
      expect(await page.locator(".jjc-lane").count()).toBe(2);
      await page.locator(".jjc-lane .jjc-btn").click();
      await until(() => edits.length === 5);
      expect(edits[4]).toEqual({ op: "land", path: `${ROOT}/.worktrees/busy` });
    } finally {
      await ui.close();
    }
  }, T);

  test("an undo that would take file edits asks first", async () => {
    const { ui, page, edits, status, git } = await boot({ refuseUndo: true });
    try {
      status(jjSnap("1"));
      await git();
      await page.locator(".jjc-bar .jjc-btn", { hasText: "Undo" }).click();
      await page.locator(".modal button", { hasText: "Undo edits" }).click();
      await until(() => edits.length === 2);
      expect(edits).toEqual([{ op: "undo" }, { op: "undo", edits: true }]);
    } finally {
      await ui.close();
    }
  }, T);

  test("plain git is a read-only list with one action; a legacy worktree keeps the commit box", async () => {
    const { ui, page, edits, status, git } = await boot();
    try {
      const entries = [{ path: "s.js", status: "M", index: "M" }, { path: "w.js", status: "M", work: "M" }];
      status({ branch: "main", entries, vcs: "git", access: "read-only" });
      await git();
      await page.waitForSelector(".jjc-card");
      expect(await page.locator("#git-root .gitem[data-path]").count()).toBe(2);
      expect(await page.locator("#git-root .git-act").count()).toBe(0);
      expect(await page.locator("#git-commit").isVisible()).toBe(false);
      await page.locator(".jjc-card .jjc-btn", { hasText: "Use jj" }).click();
      await until(() => edits.length === 1);
      expect(edits[0]).toEqual({ op: "adopt", path: ROOT });
      status({ branch: "main", entries, vcs: "git", access: "needs-jj" });
      await page.waitForSelector(".jjc-cmd");
      expect(await page.textContent(".jjc-cmd")).toBe("brew install jj");
      status({ branch: "wt", entries, vcs: "git", access: "legacy" });
      await page.waitForSelector("#git-commit-msg", { state: "visible" });
      expect(await page.locator("#git-root .git-act").count()).toBe(3);
      expect(await page.locator(".jjc-card").count()).toBe(0);
    } finally {
      await ui.close();
    }
  }, T);
});
