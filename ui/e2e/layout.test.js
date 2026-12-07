// The minimal first start (topbar.js, Settings ▸ Appearance ▸ Layout) through
// the real UI on harness.js's fake backend: a new install opens with the top
// bar and the sidebar out of the way and no tab row for its one tab; the
// window's top 10px brings the bar in and moving off lets it go, and the
// chevron at its right pins and unpins it (a double-click is the window's);
// the pins in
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

  test("the chevron at the bar's right unpins it (up) and pins it (down), with a toast", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      const pin = () =>
        ui.page.$eval("#tb-pin", (b) => {
          const r = b.getBoundingClientRect();
          const items = [...document.querySelectorAll("#titlebar > *")].filter((e) => {
            const q = e.getBoundingClientRect();
            return getComputedStyle(e).display !== "none" && q.width > 0;
          });
          const rights = items.map((e) => e.getBoundingClientRect().right);
          const shown = [...b.querySelectorAll("svg")].filter((s) => getComputedStyle(s).display !== "none");
          return {
            x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height,
            right: b.parentElement.getBoundingClientRect().right, rightmost: Math.max(...rights), bar: document.getElementById("titlebar").getBoundingClientRect().right, win: innerWidth,
            dir: b.dataset.dir, label: b.getAttribute("aria-label"), title: b.title,
            icon: shown.length === 1 ? shown[0].getAttribute("class") : null,
            drag: b.closest("[data-tauri-drag-region]") !== null && b.hasAttribute("data-tauri-drag-region"),
            region: getComputedStyle(b).webkitAppRegion ?? getComputedStyle(b).getPropertyValue("-webkit-app-region"),
            well: b.parentElement.classList.contains("tb-cap"),
          };
        });
      // Pinned: the bar's last item, inside its right inset, an up chevron.
      let p = await pin();
      expect(p.rightmost).toBe(p.right);
      expect(p.right).toBeLessThanOrEqual(p.bar);
      expect(p.right).toBeLessThan(p.win - 4);
      expect(p.w).toBeCloseTo(26, 1);
      expect(p.h).toBeCloseTo(26, 1);
      expect(p.well).toBe(true);
      expect(p.drag).toBe(false);
      expect(p.dir).toBe("up");
      expect(p.icon).toBe("tb-pin-up");
      expect(p.label).toBe("Unpin the top bar (⌥⌘B)");
      expect(p.title).toBe("Unpin the top bar (⌥⌘B)");
      // A click unpins it by ⌥⌘B's path: the setting, and its toast.
      await ui.page.mouse.move(p.x, p.y);
      await ui.page.mouse.click(p.x, p.y);
      await ui.page.waitForSelector("body[data-topbar='auto']");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarPinned"))).toBe(false);
      await ui.page.waitForFunction(() => /Top bar hidden/.test(document.getElementById("toasts")?.textContent ?? ""));
      // Under the pointer it stays out, flipped to pin; off it, it goes.
      await sleep(700);
      expect(await ui.attr("data-tb-show")).toBe("");
      expect((await pin()).dir).toBe("down");
      await ui.page.mouse.move(p.x, 400, { steps: 4 });
      await ui.page.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "0");

      // Revealed: a down chevron that pins it.
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      p = await pin();
      expect(p.dir).toBe("down");
      expect(p.icon).toBe("tb-pin-down");
      expect(p.label).toBe("Pin the top bar (⌥⌘B)");
      expect(p.rightmost).toBe(p.right);
      // (One popup per category per 3s, toast.js RATE_MS: past the last.)
      await sleep(3000);
      await ui.page.mouse.move(p.x, p.y, { steps: 4 });
      await ui.page.mouse.click(p.x, p.y);
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      await ui.page.waitForFunction(() => /Top bar pinned/.test(document.getElementById("toasts")?.textContent ?? ""));
      expect((await pin()).dir).toBe("up");
      // Settings and ⌥⌘B keep it in step.
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      await ui.page.waitForSelector("body[data-topbar='auto']");
      expect((await pin()).dir).toBe("down");
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      expect((await pin()).label).toBe("Unpin the top bar (⌥⌘B)");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a double-click on the bar is the window's: it neither pins nor unpins, nor is it swallowed", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.page.evaluate(() => {
        window.__dbl = [];
        document.addEventListener("mousedown", (e) => e.detail === 2 && window.__dbl.push(e.defaultPrevented));
        document.addEventListener("mouseup", (e) => e.detail === 2 && window.__dbl.push("up"));
      });
      const spacer = () =>
        ui.page.$eval("#titlebar .tb-sp", (e) => {
          const r = e.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
      // Revealed, unpinned.
      await ui.page.mouse.move(700, 400);
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForSelector("body[data-tb-show]");
      let sp = await spacer();
      await ui.page.mouse.dblclick(sp.x, sp.y);
      await sleep(200);
      expect(await ui.attr("data-topbar")).toBe("auto");
      // Pinned.
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      sp = await spacer();
      await ui.page.mouse.dblclick(sp.x, sp.y);
      await sleep(200);
      expect(await ui.attr("data-topbar")).toBe("pinned");
      // Both second clicks reached the document, default intact.
      expect(await ui.page.evaluate(() => window.__dbl)).toEqual([false, "up", false, "up"]);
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
