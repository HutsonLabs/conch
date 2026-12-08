// Themes on Gogh (docs/mockups/themes/plan.md) in a real page: Default is
// what a fresh install paints, a stored Gogh theme paints from its stored
// colors with no catalog fetch at boot, a retired id is migrated, and
// Settings › Appearance ends with the Transparency slider over a scrolling
// grid of every theme — a rested hover previews the whole app (a scroll
// never does), a click keeps it, leaving the grid reverts, the grid's own
// search, light/dark and color dots filter it, and the settings search finds
// themes by name.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";

/// `settings` seeds the stored preferences, as a previous launch left them.
async function boot(settings = null) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  }, settings ? [(s) => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: s })), settings] : undefined);
  ui.catalogFetches = 0;
  ui.page.on("request", (r) => {
    if (r.url().endsWith("/themes/gogh.json")) ui.catalogFetches++;
  });
  ui.page.setDefaultTimeout(8000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  ui.token = (name) => ui.page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  ui.setting = (key) => ui.page.evaluate(async (k) => (await import("/src/settings.js")).getSetting(k), key);
  return ui;
}

async function openAppearance(ui) {
  await ui.page.click("#settings-btn");
  await ui.page.waitForSelector(".settings-themes-wrap");
  // The catalog lands while the modal is up; the cards fill in behind it.
  await ui.page.waitForFunction(() => document.querySelectorAll(".settings-theme").length === 1251);
}

describe.skipIf(!ready)("themes", () => {
  test("a fresh install paints Default, and boot never loads the catalog", async () => {
    const ui = await boot();
    try {
      expect(await ui.setting("theme")).toBe("default");
      expect(await ui.token("--accent")).toBe("#b297d8");
      expect(await ui.token("--ansi-1")).toBe("#de7c7c");
      expect(await ui.token("--ctp-base")).toBe("hsl(0, 0%, 12%)");
      expect(await ui.page.evaluate(() => document.documentElement.dataset.appearance)).toBe("dark");
      // The web: solid by default (no desktop vibrancy to frost).
      expect(await ui.page.evaluate(() => document.documentElement.dataset.glass)).toBe("solid");
      expect(ui.catalogFetches).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a retired Catppuccin id becomes Gogh's, painted from its stored colors", async () => {
    const ui = await boot({ theme: "catppuccin-latte", reduceTransparency: "off" });
    try {
      expect(await ui.setting("theme")).toBe("gogh:catppuccin-latte");
      expect((await ui.setting("themeSource")).name).toBe("Catppuccin Latte");
      expect(await ui.setting("reduceTransparency")).toBe(undefined);
      expect(await ui.setting("transparency")).toBe(100);
      expect(await ui.page.evaluate(() => document.documentElement.dataset.appearance)).toBe("light");
      expect(await ui.page.evaluate(() => document.documentElement.dataset.glass)).toBe("frost");
      expect(await ui.token("--ansi-4")).toBe("#1e66f5");
      expect(ui.catalogFetches).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("hover previews, leaving reverts, a click keeps; the colors are stored with the id", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      expect(ui.catalogFetches).toBe(1);
      const p = ui.page;
      // The theme card is the pane's last, the grid at its very bottom under
      // every other row; Transparency first in it, solid on the web; no text sample.
      const card = await p.$eval("#set-pane-appearance", (pane) => {
        const cards = pane.querySelectorAll(".settings-card");
        const last = cards[cards.length - 1];
        return {
          keys: [...last.children].map((r) => r.dataset.key),
          gridLast: pane.lastElementChild === last && last.lastElementChild.matches(".settings-themes-wrap"),
        };
      });
      expect(card).toEqual({ keys: ["transparency", "theme"], gridLast: true });
      expect(await p.textContent(".settings-glass-value")).toBe("Solid");
      expect(await p.$(".settings-preview")).toBe(null);
      // The grid scrolls in place rather than pushing the page.
      expect(await p.$eval(".settings-themes", (g) => g.scrollHeight > g.clientHeight * 3)).toBe(true);
      const nord = '.settings-theme[data-theme="gogh:nord"]';
      expect(await p.getAttribute(nord, "title")).toMatch(/^Nord — /);
      await p.$eval(nord, (c) => c.scrollIntoView({ block: "center" }));
      await p.hover(nord);
      await p.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--ansi-4").trim() === "#81a1c1");
      expect(await ui.setting("theme")).toBe("default"); // previewed, not kept
      // Off the grid: back to the kept theme.
      await p.mouse.move(5, 5);
      await p.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#b297d8");
      // A click keeps it.
      await p.hover(nord);
      await p.click(nord);
      expect(await ui.setting("theme")).toBe("gogh:nord");
      expect((await ui.setting("themeSource")).ansi[4]).toBe("#81a1c1");
      expect(await p.getAttribute(nord, "aria-checked")).toBe("true");
      await p.mouse.move(5, 5);
      await new Promise((r) => setTimeout(r, 100));
      expect(await ui.token("--ansi-4")).toBe("#81a1c1");
      // Stored in the blob a reload reads.
      const blob = await p.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings);
      expect(blob.theme).toBe("gogh:nord");
      expect(blob.themeSource.id).toBe("gogh:nord");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("closing the modal mid-preview puts the kept theme back", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      const gruv = '.settings-theme[data-theme="gogh:gruvbox-dark"]';
      await ui.page.$eval(gruv, (c) => c.scrollIntoView({ block: "center" }));
      await ui.page.hover(gruv);
      await ui.page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() !== "#b297d8");
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".settings-modal"));
      expect(await ui.token("--accent")).toBe("#b297d8");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("scrolling the grid under a still pointer previews nothing; resting does", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      const p = ui.page;
      const box = await p.$eval(".settings-themes", (g) => {
        g.scrollIntoView({ block: "center" });
        const r = g.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      // Record every accent the page shows while the wheel turns.
      await p.evaluate(() => {
        window.__accents = new Set();
        window.__sample = setInterval(() => window.__accents.add(
          getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()), 20);
      });
      await p.mouse.move(box.x, box.y);
      for (let i = 0; i < 20; i++) {
        await p.mouse.wheel(0, 120);
        await new Promise((r) => setTimeout(r, 60));
      }
      const during = await p.evaluate(() => [...window.__accents]);
      expect(during).toEqual(["#b297d8"]); // Default's, the whole way down
      expect(await p.$eval(".settings-themes", (g) => g.scrollTop)).toBeGreaterThan(500);
      // The pointer rests: the card under it previews, and nothing was kept.
      await p.mouse.move(box.x + 2, box.y + 2);
      await p.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() !== "#b297d8");
      expect(await ui.setting("theme")).toBe("default");
      await p.evaluate(() => clearInterval(window.__sample));
      await p.mouse.move(5, 5);
      await p.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#b297d8");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the grid's search, light/dark and family chips filter it; Esc clears the search", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      const p = ui.page;
      const shown = () => p.$$eval(".settings-theme", (cs) => cs.filter((c) => !c.hidden).map((c) => c.dataset.theme));
      expect(await p.textContent(".settings-themes-count")).toBe("1,251 themes");
      await p.fill(".settings-theme-search", "nord");
      const nords = await shown();
      expect(nords).toContain("gogh:nord");
      expect(nords.every((id) => id.includes("nord"))).toBe(true);
      expect(await p.textContent(".settings-themes-count")).toBe(`${nords.length} of 1,251 themes`);
      await p.click('.settings-themes-variant .settings-seg-btn[data-value="light"]');
      expect((await shown()).every((id) => id !== "gogh:nord")).toBe(true);
      await p.click('.settings-themes-variant .settings-seg-btn[data-value="dark"]');
      await p.click('.settings-themes-chip[data-family="blue"]');
      expect(await shown()).toContain("gogh:nord");
      // Multi-select: red joins blue, Nord stays; blue off leaves red alone.
      await p.click('.settings-themes-chip[data-family="red"]');
      expect(await shown()).toContain("gogh:nord");
      await p.click('.settings-themes-chip[data-family="blue"]');
      expect(await shown()).toEqual([]);
      expect(await p.getAttribute('.settings-themes-chip[data-family="red"]', "aria-label")).toBe("Red & pink");
      expect(await p.textContent('.settings-themes-chip[data-family="red"]')).toBe("");
      expect(await p.isVisible(".settings-themes-empty")).toBe(true);
      await p.click(".settings-themes-clear");
      expect(await p.textContent(".settings-themes-count")).toBe("1,251 themes");
      // ↓ from the box lands on the kept card; arrows walk; Enter keeps.
      await p.fill(".settings-theme-search", "gruvbox dark");
      await p.press(".settings-theme-search", "ArrowDown");
      const first = await p.evaluate(() => document.activeElement.dataset.theme);
      expect(first.startsWith("gogh:gruvbox")).toBe(true);
      await p.keyboard.press("ArrowRight");
      const second = await p.evaluate(() => document.activeElement.dataset.theme);
      expect(second).not.toBe(first);
      await p.keyboard.press("Enter");
      expect(await ui.setting("theme")).toBe(second);
      // Esc in the box clears it and Settings stays open; Esc again closes it.
      await p.fill(".settings-theme-search", "zzzz");
      await p.press(".settings-theme-search", "Escape");
      expect(await p.inputValue(".settings-theme-search")).toBe("");
      expect(await p.$(".settings-modal")).not.toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the settings search finds themes by name", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      await ui.page.fill(".settings-search", "gruv");
      await ui.page.waitForSelector(".settings-results .settings-theme");
      const ids = await ui.page.$$eval(".settings-results .settings-theme", (cs) => cs.map((c) => c.dataset.theme));
      expect(ids.length).toBeGreaterThan(10);
      expect(ids.every((id) => id.startsWith("gogh:gruvbox"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the slider paints the glass as it moves and stores it on release", async () => {
    const ui = await boot();
    try {
      await openAppearance(ui);
      const range = ".settings-glass input";
      await ui.page.$eval(range, (i) => {
        i.value = "60";
        i.dispatchEvent(new Event("input", { bubbles: true }));
        i.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(await ui.setting("transparency")).toBe(60);
      expect(await ui.page.evaluate(() => document.documentElement.dataset.glass)).toBe("frost");
      expect(await ui.token("--glass-mix")).toBe("60%");
      expect(await ui.token("--panel-mix")).toBe("88%");
      expect(await ui.page.textContent(".settings-glass-value")).toBe("60%");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
