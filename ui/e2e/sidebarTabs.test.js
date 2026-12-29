// The sidebar's tabs chosen in Settings ▸ Appearance ▸ Layout (sidebarTabs.js,
// tree.js paintTabs) on harness.js's fake backend: Files
// and Git share the switcher, the thumb sized and slid over the active one;
// down to one tab the switcher goes and the view moves up into its place; the last switch on is
// locked; a stored all-off boots on Files. The rules themselves are pinned
// by ui/test/sidebarTabs.test.js.
import { test, expect, describe } from "bun:test";
import { mkdirSync } from "node:fs";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/home/me/proj";
const SHOTS = process.env.SHOTS_DIR;

async function boot(stored = null) {
  const init = stored
    ? [
        (s) => {
          if (window !== window.top) return;
          const blob = JSON.parse(localStorage.getItem("termhut.ui.v1") || "{}");
          blob.settings = { topbarPinned: true, sidebarPinned: true, tabsHideSingle: false, ...(blob.settings || {}), ...s };
          localStorage.setItem("termhut.ui.v1", JSON.stringify(blob));
        },
        stored,
      ]
    : null;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", ({ path }) => (path === ROOT
      ? { entries: [{ name: "notes.md", isDir: false, size: 1, mtime: 0 }], capped: false, total: 1 }
      : { entries: [], capped: false, total: 0 }));
    b.on("git_branches", () => ({ local: [{ name: "main", current: true }], remote: [] }));
  }, init);
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForSelector(`#tree-root .tree-item[data-path="${ROOT}/notes.md"]`, { state: "attached", timeout: 15_000 });
  return ui;
}

const box = (ui, sel) =>
  ui.page.evaluate((s) => {
    const e = document.querySelector(s);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, shown: getComputedStyle(e).display !== "none" };
  }, sel);

/// The visible segments, and the thumb's box against the switcher's.
const geometry = (ui) =>
  ui.page.evaluate(() => {
    const tabs = document.getElementById("tree-tabs");
    const segs = [...tabs.querySelectorAll(":scope > button")].filter((b) => getComputedStyle(b).display !== "none");
    const t = getComputedStyle(tabs, "::before");
    const active = tabs.querySelector(":scope > button.active");
    return {
      segs: segs.map((b) => b.id),
      seg0: segs[0]?.getBoundingClientRect().width,
      thumbWidth: parseFloat(t.width),
      thumbLeft: parseFloat(t.left),
      activeLeft: active ? active.getBoundingClientRect().left - tabs.getBoundingClientRect().left : null,
    };
  });

const openLayout = (ui) =>
  ui.page.evaluate(async () => (await import("/src/settingsModal.js")).openSettings("appearance"));
const flip = (ui, key) => ui.page.locator(`#set-${key}`).click();
const closeSettings = async (ui) => {
  await ui.page.keyboard.press("Escape");
  await ui.page.waitForFunction(async () => !(await import("/src/settingsModal.js")).isSettingsOpen());
};
const shot = async (ui, name, sel = null) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const opts = { path: `${SHOTS}/${name}.png` };
  // The sidebar: its top, where the switcher is (or was).
  if (sel === "#sidebar") {
    const b = await ui.page.locator(sel).boundingBox();
    await ui.page.screenshot({ ...opts, clip: { x: b.x, y: b.y, width: b.width, height: 160 } });
  } else if (sel) await ui.page.locator(sel).screenshot(opts);
  else await ui.page.screenshot(opts);
};

describe.skipIf(!ready)("sidebar tabs in Settings", () => {
  test("Files | Git: two segments, icons named for screen readers, the thumb slid over the active one", async () => {
    // A stored sidebarSessions (a tab before it was removed) changes nothing.
    const ui = await boot({ sidebarSessions: true });
    try {
      for (const name of ["Files", "Git"]) {
        expect(await ui.page.getByRole("button", { name, exact: true }).count()).toBe(1);
      }
      const label = await box(ui, "#files-view .seg-label");
      expect(label.width).toBeLessThanOrEqual(1);
      expect(label.shown).toBe(true);
      expect((await box(ui, "#files-view")).height).toBe(26);
      await ui.page.click("#git-toggle");
      await ui.page.waitForTimeout(400); // the thumb's slide
      const g = await geometry(ui);
      expect(g.segs).toEqual(["files-view", "git-toggle"]);
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("git");
      expect(Math.abs(g.thumbWidth - g.seg0)).toBeLessThanOrEqual(1);
      expect(Math.abs(g.thumbLeft - g.activeLeft)).toBeLessThanOrEqual(1);
      expect(await box(ui, "#tree-toolbar")).toMatchObject({ shown: true });
      await shot(ui, "two-tabs", "#sidebar");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the selected segment is a solid raised thumb, not glass, apart from the well in dark and light", async () => {
    const ui = await boot();
    try {
      const look = () => ui.page.evaluate(() => {
        const tabs = document.getElementById("tree-tabs");
        const t = getComputedStyle(tabs, "::before");
        const color = (id) => getComputedStyle(document.getElementById(id)).color;
        return { thumb: t.backgroundColor, filter: t.backdropFilter, shadow: t.boxShadow,
          well: getComputedStyle(tabs).backgroundColor, active: color("files-view"), idle: color("git-toggle") };
      });
      for (const light of [false, true]) {
        if (light) {
          await ui.page.evaluate(async () => {
            const m = await import("/src/themes.js");
            m.applyTheme(m.fromSource(m.fromGogh(["Catppuccin Latte", "l", "", "eff1f5", "4c4f69", "dc8a78",
              "5c5f77", "d20f39", "40a02b", "df8e1d", "1e66f5", "ea76cb", "179299", "acb0be",
              "6c6f85", "d20f39", "40a02b", "df8e1d", "1e66f5", "ea76cb", "179299", "bcc0cc"])));
          });
        }
        const s = await look();
        expect(s.filter).toBe("none");
        // Solid: no alpha channel on the fill (the old thumb was --bg at 70%).
        expect(s.thumb).not.toMatch(/rgba|\/\s*0?\.\d|transparent/);
        expect(s.thumb).not.toBe(s.well);
        expect(s.shadow).not.toBe("none");
        // The selected segment's icon at full text, the others muted.
        expect(s.active).not.toBe(s.idle);
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("down to one tab: the switcher goes, the view moves up, and the last switch is locked", async () => {
    const ui = await boot();
    try {
      const before = await box(ui, "#sb-foot");
      const bar = await box(ui, "#tree-toolbar");
      const sbTop = await box(ui, "#sb-top");
      await ui.page.click("#git-toggle"); // the active view, about to go
      await openLayout(ui);
      await flip(ui, "sidebarGit");
      // Files is the last one on: locked, with the reason.
      expect(await ui.page.isDisabled("#set-sidebarFiles")).toBe(true);
      expect(await ui.page.getAttribute("#set-sidebarFiles", "title")).toContain("At least one");
      expect(await ui.page.isDisabled("#set-sidebarGit")).toBe(false);
      await shot(ui, "settings-rows", ".settings-modal");
      await closeSettings(ui);

      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect((await box(ui, "#tree-toolbar")).shown).toBe(false);
      const after = await box(ui, "#sb-foot");
      // Up by the switcher's height and its margins; the top row stays put.
      expect(before.top - after.top).toBeGreaterThanOrEqual(bar.height);
      expect(after.top).toBeGreaterThanOrEqual(sbTop.top + sbTop.height);
      expect(await box(ui, "#sb-top")).toEqual(sbTop);
      await shot(ui, "one-tab", "#sidebar");

      // A tab back on brings the switcher back and unlocks Files.
      await openLayout(ui);
      await flip(ui, "sidebarGit");
      expect(await ui.page.isDisabled("#set-sidebarFiles")).toBe(false);
      await closeSettings(ui);
      expect((await geometry(ui)).segs).toEqual(["files-view", "git-toggle"]);
      expect(await box(ui, "#sb-foot")).toEqual(before);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("one tab stored: Files alone boots with no switcher; a stored all-off boots on Files", async () => {
    let ui = await boot({ sidebarGit: false });
    try {
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect((await box(ui, "#tree-toolbar")).shown).toBe(false);
      // A hidden view can't be opened: the status bar's churn path is a no-op.
      await ui.page.evaluate(() => document.getElementById("git-toggle").click());
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
    ui = await boot({ sidebarFiles: false, sidebarGit: false });
    try {
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect((await box(ui, "#tree-toolbar")).shown).toBe(false);
      const stored = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings.sidebarFiles);
      expect(stored).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
