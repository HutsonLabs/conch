// The titlebar's notifications (notifyUi.js) through the real UI on
// harness.js's fake backend: a toast drops in under the titlebar and leaves
// on its timer, its message stays in the bell's menu with a badge until it's
// dismissed, ⌘⇧B / ⌘⇧X open the menu and clear it, and Do not disturb keeps
// the popup away. The log itself is pinned by ui/test/notifyLog.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping notify");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  });
  ui.page.setDefaultTimeout(5000);
  // Static markup; the icon arrives with initNotifications.
  await ui.page.waitForSelector("#notify-btn .nb-on svg");
  ui.toast = (msg, kind, ms) =>
    ui.page.evaluate(async ([m, k, t]) => (await import("/src/toast.js")).toast(m, k, t), [msg, kind, ms]);
  ui.badge = () => ui.page.$eval("#notify-badge", (e) => (e.hidden ? "" : e.textContent));
  ui.items = () => ui.page.$$eval("#notify-menu .notif-item .notif-text", (els) => els.map((e) => e.textContent));
  ui.menuOpen = () => ui.page.$eval("#notify-menu", (e) => e.classList.contains("open"));
  return ui;
}

describe.skipIf(!ready)("notifications", () => {
  test("a toast drops in under the titlebar, leaves, and stays in the bell", async () => {
    const ui = await boot();
    try {
      await ui.toast("Pushed main", "ok", 800);
      await sleep(300); // past the drop-in
      const geo = await ui.page.evaluate(() => {
        const t = document.querySelector("#toasts .toast").getBoundingClientRect();
        const bar = document.getElementById("titlebar").getBoundingClientRect();
        const bell = document.getElementById("notify-btn").getBoundingClientRect();
        return { top: t.top, barBottom: bar.bottom, right: t.right, bellRight: bell.right, w: innerWidth };
      });
      expect(geo.top).toBeGreaterThanOrEqual(geo.barBottom - 1);
      expect(geo.top).toBeLessThan(geo.barBottom + 40);
      expect(geo.w - geo.right).toBeLessThan(40);
      expect(geo.w - geo.bellRight).toBeLessThan(80);
      await ui.page.waitForFunction(() => !document.querySelector("#toasts .toast"));
      expect(await ui.badge()).toBe("1");
      await ui.toast("Push failed", "err");
      expect(await ui.badge()).toBe("2");
      expect(await ui.page.$eval("#notify-badge", (e) => e.classList.contains("err"))).toBe(true);

      await ui.page.click("#notify-btn");
      expect(await ui.menuOpen()).toBe(true);
      // Opening reads them, and takes the popups out of the menu's way.
      expect(await ui.badge()).toBe("");
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(0);
      expect(await ui.items()).toEqual(["Push failed", "Pushed main"]);
      // Read now, but tinted as new for this opening.
      expect(await ui.page.$$eval("#notify-menu .notif-item.unread", (els) => els.length)).toBe(2);
      // ⌫ on the focused row dismisses it.
      await ui.page.keyboard.press("Backspace");
      expect(await ui.items()).toEqual(["Pushed main"]);
      await ui.page.keyboard.press("Escape");
      expect(await ui.menuOpen()).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌘⇧B toggles the menu and ⌘⇧X dismisses everything", async () => {
    const ui = await boot();
    try {
      await ui.toast("one");
      await ui.toast("two");
      await ui.toast("two"); // folds into the one above
      await ui.page.keyboard.press("Meta+Shift+KeyB");
      expect(await ui.menuOpen()).toBe(true);
      expect(await ui.items()).toEqual(["two", "one"]);
      expect(await ui.page.$eval("#notify-menu .notif-meta", (e) => e.textContent)).toContain("×2");
      await ui.page.keyboard.press("Meta+Shift+KeyX");
      expect(await ui.items()).toEqual([]);
      expect(await ui.page.$eval("#notify-menu .notif-empty", (e) => e.textContent)).toBe("No notifications");
      await ui.page.keyboard.press("Meta+Shift+KeyB");
      expect(await ui.menuOpen()).toBe(false);
      // A click outside closes it too.
      await ui.page.click("#notify-btn");
      await ui.page.mouse.click(300, 400);
      expect(await ui.menuOpen()).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("Do not disturb keeps the popup away but not the entry", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#notify-btn");
      await ui.page.click("#notify-menu .notif-dnd");
      expect(await ui.page.$eval("#notify-menu .notif-dnd", (e) => e.getAttribute("aria-pressed"))).toBe("true");
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.$eval("#notify-btn .nb-off", (e) => !e.hidden)).toBe(true);
      await ui.toast("Quietly");
      await sleep(50);
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(0);
      expect(await ui.badge()).toBe("1");
    } finally {
      await ui.close();
    }
  }, T);
});
