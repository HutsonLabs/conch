// The titlebar's location crumbs (ui/src/whereLabel.js): project › branch in a
// main checkout, a jj workspace, and a repo with no branch to name.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;

async function crumbs(root, branch) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: root, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("jj_land_info", () => ({ workspace: "tidy-up", target: "main", integration: "main", bookmarks: ["main"], missing: false }));
    b.on("git_branches", () => ({ local: [{ name: "main", current: false }, { name: "old", current: false }], remote: [] }));
  });
  try {
    ui.page.setDefaultTimeout(5000);
    await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
    ui.backend.emit("git://status", { root, snapshot: { vcs: "jj", access: "jj", detached: true, branch } });
    await ui.page.waitForFunction(() => document.getElementById("status-branch").textContent);
    if (root.includes(".worktrees")) await ui.page.waitForSelector("#status-land:not([hidden])");
    if (process.env.SHOT) await ui.page.locator("#session-status").screenshot({ path: `${process.env.SHOT}/${branch}.png` });
    const text = (id) => ui.page.textContent(`#${id}`);
    const shown = [await text("status-path-text"), await text("status-branch"), await text("status-land-text")];
    await ui.page.click("#status-git");
    const checked = await ui.page.$$eval("#branch-menu .bm-name.current .bm-label", (els) => els.map((e) => e.textContent));
    return { shown, checked };
  } finally {
    await ui.close();
  }
}

describe.skipIf(!ready)("titlebar location", () => {
  test("a main checkout is on main, and the menu checks it", async () => {
    expect(await crumbs("/Users/me/proj", "main")).toEqual({ shown: ["proj", "main", ""], checked: ["main"] });
  }, T);
  test("a workspace reads repo › workspace → target", async () => {
    expect((await crumbs("/Users/me/proj/.worktrees/tidy-up", "tidy-up")).shown).toEqual(["proj", "tidy-up", "→ main"]);
  }, T);
  test("a repo with no branch says so", async () => {
    expect((await crumbs("/Users/me/proj", null)).shown).toEqual(["proj", "no branch", ""]);
  }, T);
});
