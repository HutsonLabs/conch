// The minimal first start (topbar.js, Settings ▸ Appearance ▸ Layout) through
// the real UI on harness.js's fake backend: a new install opens with the top
// bar and the sidebar out of the way and no tab row for its one tab; the
// window's top 10px brings the bar in and moving off lets it go, and a
// double-click on its empty area pins it; the pins in
// Settings put the old chrome back live; and an install from before the
// settings keeps it.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping layout");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(opts) {
  let pid = 0;
  const ui = await openUi(
    pw,
    (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
        activeAnchorId: "l1", servers: [] }));
      b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
      b.on("pty_spawn", () => ++pid);
      b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    },
    null,
    opts,
  );
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForSelector("body[data-topbar]");
  await ui.page.waitForSelector(".panel:not([hidden])");
  ui.attr = (name) => ui.page.evaluate((n) => document.body.getAttribute(n), name);
  ui.headerShown = () =>
    ui.page.$eval(".panel:not([hidden]) .panel-header", (e) => getComputedStyle(e).display !== "none");
  ui.setting = (patch) => ui.page.evaluate(async (p) => (await import("/src/settings.js")).setSettings(p), patch);
  return ui;
}

describe.skipIf(!ready)("layout", () => {
  test("a new install starts minimal, and the top edge brings the bar in", async () => {
    const ui = await boot({ fresh: true });
    try {
      expect(await ui.attr("data-topbar")).toBe("auto");
      expect(await ui.attr("data-files")).toBe("off");
      expect(await ui.attr("data-tb-show")).toBe(null);
      // The panels take the bar's row.
      expect(await ui.page.$eval("#panes", (e) => e.getBoundingClientRect().top)).toBeLessThan(20);
      // One tab: no header row.
      expect(await ui.headerShown()).toBe(false);
      // Flush to the window's top, the lone panel keeps the sidebar's top rim.
      const shadow = () =>
        ui.page.$eval(".panel:not([hidden])", (e) => getComputedStyle(e).boxShadow);
      expect(await shadow()).toContain("inset");

      await ui.page.mouse.move(700, 400);
      await ui.page.mouse.move(700, 4);
      expect(await ui.attr("data-tb-show")).toBe("");
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      // Under the bar's own hairline, it needs no rim.
      expect(await shadow()).toBe("none");
      // Onto the bar holds it; well clear lets it go after a moment.
      await ui.page.mouse.move(700, 30);
      await sleep(600);
      expect(await ui.attr("data-tb-show")).toBe("");
      await ui.page.mouse.move(700, 500);
      await sleep(700);
      expect(await ui.attr("data-tb-show")).toBe(null);

      // A second tab brings the header back.
      await ui.page.keyboard.press("Meta+t");
      await ui.page.waitForFunction(() => !document.body.classList.contains("solo-tab"));
      expect(await ui.headerShown()).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the pins put the bar and the sidebar back, live; ⌘B keeps the sidebar's", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true, sidebarPinned: true });
      expect(await ui.attr("data-topbar")).toBe("pinned");
      expect(await ui.attr("data-files")).toBe("on");
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      expect(await ui.page.$eval("#panes", (e) => e.getBoundingClientRect().top)).toBeGreaterThan(40);
      // Both beside it, the lone panel's top-left corner (and the pane area
      // clipping the shells laid over it) rounds like the sidebar toggle's well.
      const corner = () => ui.page.evaluate(() => [".panel:not([hidden])", "#panes"]
        .map((s) => getComputedStyle(document.querySelector(s)).borderTopLeftRadius));
      const well = await ui.page.$eval("#sb-lead", (e) => getComputedStyle(e).borderTopLeftRadius);
      expect(well).toBe("10px");
      expect(await corner()).toEqual([well, well]);
      // Without the bar, square again.
      await ui.setting({ topbarPinned: false });
      await ui.page.mouse.move(700, 500);
      await ui.page.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
      expect(await corner()).toEqual(["0px", "0px"]);
      await ui.setting({ topbarPinned: true });
      expect(await corner()).toEqual([well, well]);
      await ui.page.click("#files-toggle");
      expect(await ui.attr("data-files")).toBe("off");
      // Without the sidebar, too.
      expect(await corner()).toEqual(["0px", "0px"]);
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("sidebarPinned"))).toBe(false);
      // What the bar carries switches off one by one.
      await ui.setting({ topbarCrumbs: false, topbarBell: false });
      expect(await ui.page.$eval("#session-status", (e) => getComputedStyle(e).display)).toBe("none");
      expect(await ui.page.$eval("#notify-btn", (e) => getComputedStyle(e).display)).toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the language server status is off by default; Settings ▸ Layout brings it back, live", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true });
      expect(await ui.attr("data-tb-lsp")).toBe("off");
      // Whatever lspStatusUi.js has to say, the bar doesn't carry it.
      await ui.page.evaluate(() => { document.getElementById("status-lsp").hidden = false; });
      const display = () => ui.page.$eval("#status-lsp", (e) => getComputedStyle(e).display);
      expect(await display()).toBe("none");
      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector("#set-topbarLsp");
      expect(await ui.page.$eval("#set-topbarLsp", (e) => e.checked)).toBe(false);
      await ui.page.click("#set-topbarLsp");
      await ui.page.waitForSelector("body[data-tb-lsp='on']");
      expect(await display()).toBe("flex");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarLsp"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌥⌘B pins and unpins the bar, ⌘⇧T opens a shell in a new panel, and the sheet filters", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      expect(await ui.attr("data-topbar")).toBe("pinned");
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      expect(await ui.attr("data-topbar")).toBe("auto");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarPinned"))).toBe(false);

      const panels = () => ui.page.evaluate(() => document.querySelectorAll(".panel:not([hidden])").length);
      expect(await panels()).toBe(1);
      await ui.page.keyboard.press("Meta+Shift+KeyT");
      await ui.page.waitForFunction(() => document.querySelectorAll(".panel:not([hidden])").length === 2);
      expect(await ui.page.$$eval(".panel:not([hidden]) .pane-tab[data-tab^='term:']", (t) => t.length)).toBe(2);

      await ui.page.keyboard.press("Meta+Shift+Slash");
      await ui.page.waitForSelector(".keys-modal .keys-filter:focus");
      const visible = () => ui.page.$$eval(".keys-row:not([hidden]) .keys-label", (r) => r.map((e) => e.textContent));
      const all = (await visible()).length;
      await ui.page.keyboard.type("top bar");
      expect((await visible()).some((l) => l.startsWith("Toggle the top bar"))).toBe(true);
      expect((await visible()).length).toBeLessThan(all);
      // A chord typed out finds its row, whatever order the modifiers come in.
      await ui.page.fill(".keys-filter", "shift+cmd+t");
      expect(await visible()).toEqual(["New shell in a new panel"]);
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.$(".keys-modal")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a double-click on the revealed bar's empty area pins it, with a toast; not on a crumb", async () => {
    const ui = await boot({ fresh: true });
    try {
      expect(await ui.attr("data-topbar")).toBe("auto");
      await ui.page.mouse.move(700, 400);
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      // On a crumb: the crumb's, the bar stays unpinned.
      await ui.page.dblclick("#status-path");
      await ui.page.keyboard.press("Escape");
      expect(await ui.attr("data-topbar")).toBe("auto");
      // On the spacer: pinned, through the setting, and said so.
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForSelector("body[data-tb-show]");
      const sp = await ui.page.$eval("#titlebar .tb-sp", (e) => {
        const r = e.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await ui.page.mouse.dblclick(sp.x, sp.y);
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarPinned"))).toBe(true);
      await ui.page.waitForFunction(() => /Top bar pinned/.test(document.getElementById("toasts")?.textContent ?? ""));
      expect(await ui.page.$eval("#panes", (e) => e.getBoundingClientRect().top)).toBeGreaterThan(40);
      // Pinned, a double-click doesn't unpin it: that's ⌥⌘B's, or Settings'.
      await ui.page.mouse.dblclick(sp.x, sp.y);
      expect(await ui.attr("data-topbar")).toBe("pinned");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an install from before the layout settings keeps its chrome", async () => {
    const ui = await boot({ fresh: true, query: "" });
    try {
      // A previous launch's blob, then a restart.
      await ui.page.evaluate(() => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { theme: "default" } })));
      await ui.page.reload();
      await ui.page.waitForSelector("body[data-topbar]");
      await ui.page.waitForSelector(".panel:not([hidden])");
      expect(await ui.attr("data-topbar")).toBe("pinned");
      expect(await ui.attr("data-files")).toBe("on");
      expect(await ui.attr("data-tabs-single")).toBe("show");
    } finally {
      await ui.close();
    }
  }, T);
});
