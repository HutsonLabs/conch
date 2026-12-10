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
  test("Minimal notifications: a confirmation says nothing, an error still pops up and stays", async () => {
    const ui = await boot();
    try {
      // harness.js starts suites with it off; a new install has it on.
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ "notify.minimal": true }));
      await ui.toast("Pushed main", "ok");
      await ui.toast("Reconnecting…", "info");
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(0);
      expect(await ui.badge()).toBe("");
      await ui.toast("Push failed", "err");
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.map((e) => e.textContent))).toEqual(["Push failed"]);
      expect(await ui.badge()).toBe("1");
      await ui.page.click("#notify-btn");
      expect(await ui.items()).toEqual(["Push failed"]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a toast drops in under the titlebar, leaves, and stays in the bell", async () => {
    const ui = await boot();
    try {
      await ui.toast("Pushed main", "ok", 800);
      await sleep(300); // past the drop-in
      const geo = await ui.page.evaluate(() => {
        const t = document.querySelector("#toasts .toast").getBoundingClientRect();
        const bar = document.getElementById("titlebar").getBoundingClientRect();
        const bell = document.getElementById("notify-btn").getBoundingClientRect();
        return { top: t.top, barBottom: bar.bottom, right: t.right, bellLeft: bell.left, w: innerWidth };
      });
      expect(geo.top).toBeGreaterThanOrEqual(geo.barBottom - 1);
      expect(geo.top).toBeLessThan(geo.barBottom + 40);
      expect(geo.w - geo.right).toBeLessThan(40);
      // The bell is in the toggle group, at the window's left.
      expect(geo.bellLeft).toBeLessThan(geo.w / 3);
      await ui.page.waitForFunction(() => !document.querySelector("#toasts .toast"));
      expect(await ui.badge()).toBe("1");
      await ui.toast("Push failed", "err");
      expect(await ui.badge()).toBe("2");
      expect(await ui.page.$eval("#notify-badge", (e) => e.classList.contains("err"))).toBe(true);

      await ui.page.click("#notify-btn");
      expect(await ui.menuOpen()).toBe(true);
      // The menu opens under the bell, from its left edge.
      const anchor = await ui.page.evaluate(() => {
        const b = document.getElementById("notify-btn").getBoundingClientRect();
        const m = document.getElementById("notify-menu").getBoundingClientRect();
        return { dx: m.left - b.left, dy: m.top - b.bottom };
      });
      expect(Math.abs(anchor.dx)).toBeLessThanOrEqual(1);
      expect(anchor.dy).toBeGreaterThanOrEqual(0);
      expect(anchor.dy).toBeLessThan(12);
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

  test("a key replaces its popup with a count; a burst pops up once; two at most; one line each", async () => {
    const ui = await boot();
    try {
      const notify = (o) => ui.page.evaluate(async (o) => { (await import("/src/toast.js")).notify(o); }, o);
      const popups = () => ui.page.$$eval("#toasts .toast:not(.leaving)", (els) =>
        els.map((e) => e.querySelector(".toast-text").textContent + e.querySelector(".toast-count").textContent));
      await notify({ cat: "error", key: "push", text: "Push failed\nremote: rejected" });
      await notify({ cat: "error", key: "push", text: "Push failed\nremote: rejected" });
      // Same key: one popup, counted, first line only; the bell has the rest.
      expect(await popups()).toEqual(["Push failed×2"]);
      // Another error inside RATE_MS: the bell only.
      await notify({ cat: "error", text: "Pull failed" });
      expect(await popups()).toEqual(["Push failed×2"]);
      // Other categories pop up; the newest two stay.
      await notify({ cat: "done", text: "Saved" });
      await notify({ cat: "info", text: "Indexing" });
      expect(await popups()).toEqual(["Saved", "Indexing"]);
      await ui.page.click("#notify-btn");
      expect(await ui.items()).toEqual(["Indexing", "Saved", "Pull failed", "Push failed\nremote: rejected"]);
      await ui.page.keyboard.press("Escape");
    } finally {
      await ui.close();
    }
  }, T);

  test("a long message is one line, cut short; an error takes two at most", async () => {
    const ui = await boot();
    try {
      const long = "word ".repeat(80);
      const box = (cat) => ui.page.evaluate(async ([cat, long]) => {
        (await import("/src/toast.js")).notify({ cat, text: long });
        const t = [...document.querySelectorAll("#toasts .toast")].pop();
        const r = t.getBoundingClientRect();
        const lh = parseFloat(getComputedStyle(t.querySelector(".toast-text")).lineHeight);
        return { w: r.width, lines: Math.round(t.querySelector(".toast-text").getBoundingClientRect().height / lh),
          rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
          mono: getComputedStyle(t).fontFamily.includes("Mono") };
      }, [cat, long]);
      const info = await box("info");
      expect(info.lines).toBe(1);
      expect(info.w).toBeLessThanOrEqual(22 * info.rem + 1);
      expect(info.mono).toBe(false);
      expect((await box("error")).lines).toBe(2);
    } finally {
      await ui.close();
    }
  }, T);

  test("a category switched off in Settings goes to the bell only", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ "notify.done": false }));
      await ui.toast("Copied", "ok");
      await ui.page.evaluate(async () => (await import("/src/toast.js")).notify({ cat: "connection", text: "Server restarted" }));
      await sleep(50);
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(0);
      expect(await ui.badge()).toBe("2");
      await ui.toast("Push failed", "err");
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(1);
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
