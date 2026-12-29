// The iPhone's Settings tab (ui/src/mobileSettings.js over
// mobileSettingsModel.js; design/iphone/settings.html A, B), on the fake
// backend with the iPhone world at 390×844. Pinned: the root's groups in
// order — the servers with F3's state words and Add server, this iPhone's
// key, Display (Appearance, the terminal text stepper inline, Keyboard
// (Q29)), then the rest (Terminal, Editor, Git, Notifications, About) opening
// today's settings sections; a server, the device key, Appearance and
// Keyboard pushed; the stepper writing termFontSize; Appearance's grid
// filtered Dark / Light and a pick applying the theme; the iOS app's App icon
// tiles (none in a browser) and a pick reaching app_icon_set; UI scale gone
// from the phone (Q21); 44pt targets, names, Reduce Motion, Reduce Transparency and
// contrast, dark and light.
//
// The pure parts are pinned in ui/test/mobileSettingsModel.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, withIncreaseContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const view = (ui) => ui.page.evaluate(() => ({ tab: document.body.dataset.mtab, view: document.body.dataset.mview }));
const setting = (ui, key) => ui.page.evaluate(async (k) => (await import("/src/settings.js")).getSetting(k), key);
const GROUP = (id) => `.m-sset[data-group="${id}"]`;

async function openSettingsTab(opts = {}) {
  const ui = await bootPhone(pw, { world: "iphone", ...opts });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.click("#m-tab-settings");
  await ui.page.waitForSelector(".m-settings .m-srow[data-server]");
  return ui;
}

async function openAppearance(ui) {
  await ui.page.click('[data-row="appearance"]');
  await ui.page.waitForSelector(".m-appearance .m-theme");
  // The catalog arrives (themes.js loadCatalog): more than Default alone.
  await ui.page.waitForFunction(() => document.querySelectorAll(".m-theme").length === 3);
}

describe.skipIf(!ready)("the iPhone's Settings tab", () => {
  test("settings A: Servers, This iPhone, Display, then the rest; servers say their state in a word", async () => {
    const ui = await openSettingsTab();
    try {
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      expect(await ui.page.$$eval(".m-sset", (els) => els.map((e) => e.dataset.group))).toEqual(["servers", "device", "display", "more"]);
      expect(await texts(ui, ".m-sset-head")).toEqual(["Servers", "This iPhone", "Display"]);
      // F3's words: Connected / Disconnected; never SSH.
      expect(await texts(ui, `${GROUP("servers")} .m-srow[data-server] .m-srow-title`)).toEqual(["studio", "box", "pi"]);
      expect(await texts(ui, `${GROUP("servers")} .m-srow-meta .m-state`)).toEqual(["Connected", "Connected", "Disconnected"]);
      expect(await ui.page.$$eval(`${GROUP("servers")} .m-srow-meta .m-glyph`, (els) => els.map((e) => e.className)))
        .toEqual(["m-glyph ok", "m-glyph ok", "m-glyph error"]);
      expect(await texts(ui, `${GROUP("servers")} .m-saddr`)).toEqual(["hutson@studio", expect.stringMatching(/^dev@box/), expect.stringMatching(/^hutson@pi/)]);
      expect(await ui.page.getAttribute('.m-srow[data-server]:has-text("pi")', "aria-label")).toMatch(/^pi, Disconnected, hutson@pi/);
      expect(await ui.page.textContent('[data-row="addServer"] .m-srow-title')).toBe("Add server");
      // This iPhone's key, with its type, and the sentence under it.
      expect(await ui.page.textContent('[data-row="deviceKey"] .m-srow-title')).toBe("iPhone's key");
      await ui.page.waitForFunction(() => document.querySelector('[data-row="deviceKey"] .m-srow-meta')?.textContent.startsWith("ED25519"));
      expect(await ui.page.textContent(`${GROUP("device")} .m-sset-foot`)).toBe("Made on this iPhone; it never leaves it. Copy or share the public half to add a server.");
      // Display: Appearance with its value, the stepper inline, Keyboard (Q29).
      expect(await texts(ui, `${GROUP("display")} .m-srow-title`)).toEqual(["Appearance", "Terminal text", "Keyboard"]);
      expect(await ui.page.textContent('[data-row="appearance"] .m-sval')).toBe("Default");
      expect(await ui.page.textContent('[data-row="keyboard"] .m-sval')).toMatch(/^\d+ keys$/);
      expect(await ui.page.textContent(".m-step-val")).toBe("13 pt");
      // The rest, one push away.
      expect(await texts(ui, `${GROUP("more")} .m-srow-title`)).toEqual(["Terminal", "Editor", "Git", "Claude mods", "Notifications", "About"]);
      // Today's three rows are gone.
      expect(await ui.page.locator(".m-screen .m-cell").count()).toBe(0);
      // Nothing here answers, stops or removes an agent.
      const labels = await ui.page.$$eval(".m-screen button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      for (const l of labels) expect(l).not.toMatch(/approve|stop agent|kill|delete agent/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tap pushes a server, the device key, Appearance (no tab bar) and Keyboard (settingsKeyboard)", async () => {
    const ui = await openSettingsTab();
    try {
      await ui.page.click('.m-srow[data-server]:has-text("box")');
      expect(await view(ui)).toEqual({ tab: "settings", view: "settingsServer" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("box");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      await ui.page.click(".m-nav .m-back");
      await ui.page.click('[data-row="deviceKey"]');
      expect(await view(ui)).toEqual({ tab: "settings", view: "deviceKey" });
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      await ui.page.click(".m-nav .m-back");
      await openAppearance(ui);
      expect(await view(ui)).toEqual({ tab: "settings", view: "settingsAppearance" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("Appearance");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      // Pushed into Settings: the list gets the screen (settings B, note 1).
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(true);
      await ui.page.click('[data-row="keyboard"]');
      expect(await view(ui)).toEqual({ tab: "settings", view: "settingsKeyboard" });
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Add server opens the Add server sheet", async () => {
    const ui = await openSettingsTab();
    try {
      await ui.page.click('[data-row="addServer"]');
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the terminal text stepper changes termFontSize by a point, and stops at 8 and 32", async () => {
    const ui = await openSettingsTab();
    try {
      expect(await setting(ui, "termFontSize")).toBe(13);
      expect(await ui.page.getAttribute(".m-stepper", "aria-label")).toBe("Terminal text size, 13 points");
      await ui.page.click('.m-step[data-step="up"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-step-val").textContent === "14 pt");
      expect(await setting(ui, "termFontSize")).toBe(14);
      expect(await ui.page.getAttribute(".m-stepper", "aria-label")).toBe("Terminal text size, 14 points");
      // Focus stays on the half you pressed across the repaint (VoiceOver).
      expect(await ui.page.evaluate(() => document.activeElement?.dataset.step)).toBe("up");
      await ui.page.click('.m-step[data-step="down"]');
      await ui.page.click('.m-step[data-step="down"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-step-val").textContent === "12 pt");
      expect(await setting(ui, "termFontSize")).toBe(12);
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ termFontSize: 32 }));
      await ui.page.waitForFunction(() => document.querySelector(".m-step-val").textContent === "32 pt");
      expect(await ui.page.isDisabled('.m-step[data-step="up"]')).toBe(true);
      expect(await ui.page.isDisabled('.m-step[data-step="down"]')).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("settings B: the grid filtered Dark / Light; a pick applies the theme; the slider sets the size", async () => {
    const ui = await openSettingsTab();
    try {
      await openAppearance(ui);
      // On the current theme's appearance: Dark, Default selected (ring + check + bold).
      expect(await ui.page.getAttribute('.m-sseg [data-appearance="dark"]', "aria-pressed")).toBe("true");
      expect(await texts(ui, ".m-theme-name")).toEqual(["Default", "Catppuccin Mocha", "Afterglow"]);
      expect(await ui.page.getAttribute('.m-theme[data-theme="default"]', "aria-label")).toBe("Default, selected");
      expect(await ui.page.getAttribute('.m-theme[data-theme="default"]', "aria-pressed")).toBe("true");
      expect(await ui.page.textContent('[data-row="allThemes"] .m-sval')).toMatch(/^[\d,]+ dark$/);
      // Light only filters the grid; nothing is picked yet.
      await ui.page.click('.m-sseg [data-appearance="light"]');
      await ui.page.waitForFunction(() => document.querySelector('.m-sseg [data-appearance="light"]').getAttribute("aria-pressed") === "true");
      expect(await texts(ui, ".m-theme-name")).toEqual(["Catppuccin Latte", "Solarized Light", "One Light"]);
      expect(await ui.page.textContent('[data-row="allThemes"] .m-sval')).toMatch(/^[\d,]+ light$/);
      expect(await setting(ui, "theme")).toBe("default");
      // Picking one makes conch light.
      await ui.page.click('.m-theme[data-theme="gogh:solarized-light"]');
      await ui.page.waitForFunction(() => document.documentElement.dataset.appearance === "light");
      expect(await setting(ui, "theme")).toBe("gogh:solarized-light");
      expect((await setting(ui, "themeSource")).name).toBe("Solarized Light");
      expect(await ui.page.getAttribute('.m-theme[data-theme="gogh:solarized-light"]', "aria-pressed")).toBe("true");
      // The slider: an adjustable in points, writing termFontSize.
      expect(await ui.page.getAttribute(".m-srange", "aria-valuetext")).toBe("13 points");
      expect(await ui.page.getAttribute(".m-srange", "min")).toBe("8");
      expect(await ui.page.getAttribute(".m-srange", "max")).toBe("32");
      await ui.page.focus(".m-srange");
      await ui.page.keyboard.press("ArrowRight");
      await ui.page.keyboard.press("ArrowRight");
      await ui.page.waitForFunction(async () => (await import("/src/settings.js")).getSetting("termFontSize") === 15);
      expect(await ui.page.getAttribute(".m-srange", "aria-valuetext")).toBe("15 points");
      expect(await ui.page.textContent('[data-row="size"] .m-sval')).toBe("15 pt");
      // Fonts: the mono and UI faces, no UI scale (Q21).
      expect(await texts(ui, `${GROUP("fonts")} .m-srow-title`)).toEqual(["Terminal and code", "Interface"]);
      expect(await ui.page.locator(".m-appearance :text('UI scale')").count()).toBe(0);
      // A browser can't choose the app's icon: no App icon section.
      expect(await ui.page.locator(`${GROUP("appIcon")}`).count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("settings B in the iOS app: seventeen App icon tiles, Midnight chosen; a tap chooses another and tells iOS", async () => {
    // The iOS shell's mark (lib.rs sets it before any page script runs).
    const ui = await openSettingsTab({ init: [() => { window.__HUT_MOBILE__ = "ios"; }] });
    try {
      await openAppearance(ui);
      expect(await ui.page.$$eval(".m-sset", (els) => els.map((e) => e.dataset.group))).toEqual(["theme", "appIcon", "termText", "fonts"]);
      expect(await ui.page.textContent(`${GROUP("appIcon")} .m-sset-head`)).toBe("App icon");
      expect(await texts(ui, ".m-appicon-name")).toEqual([
        "Midnight", "Ink", "Lagoon", "Sunset", "Shallows", "Lilac", "Rose", "Coral", "Kelp",
        "Driftwood", "Ember", "Pine", "Sky", "Lemon", "Clay", "Bubble Gum", "Polar",
      ]);
      // Every tile's picture loads.
      await ui.page.waitForFunction(() => [...document.querySelectorAll(".m-appicon img")].every((i) => i.complete && i.naturalWidth > 0));
      expect(await ui.page.getAttribute('.m-appicon[data-app-icon="midnight"]', "aria-pressed")).toBe("true");
      expect(await ui.page.locator('.m-appicon[aria-pressed="true"]').count()).toBe(1);
      // The page told iOS at boot: the app's own icon.
      expect(ui.backend.callsOf("app_icon_set")[0]).toEqual({ id: "" });
      await ui.page.click('.m-appicon[data-app-icon="coral"]');
      await ui.page.waitForFunction(() => document.querySelector('.m-appicon[data-app-icon="coral"]')?.getAttribute("aria-pressed") === "true");
      expect(await setting(ui, "appIcon")).toBe("coral");
      expect(await ui.page.getAttribute('.m-appicon[data-app-icon="midnight"]', "aria-pressed")).toBe("false");
      expect(ui.backend.callsOf("app_icon_set").at(-1)).toEqual({ id: "coral" });
      // Back to Midnight is stored as "", the app's own icon.
      await ui.page.click('.m-appicon[data-app-icon="midnight"]');
      await ui.page.waitForFunction(async () => (await import("/src/settings.js")).getSetting("appIcon") === "");
      expect(ui.backend.callsOf("app_icon_set").at(-1)).toEqual({ id: "" });
      await assertTargets(ui.page, ".m-appicon");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the rest open today's settings sections; UI scale isn't among them on the phone (Q21); About opens About", async () => {
    const ui = await openSettingsTab();
    try {
      for (const [row, title] of [["terminal", "Terminal"], ["editor", "Editor"], ["git", "Git"], ["claudeMods", "Claude mods"], ["notifications", "Notifications"]]) {
        await ui.page.click(`[data-row="${row}"]`);
        await ui.page.waitForSelector(".settings-modal");
        await ui.page.waitForFunction((t) => document.querySelector(".settings-head .modal-title")?.textContent === t, title);
        await ui.page.keyboard.press("Escape");
        await ui.page.waitForFunction(() => !document.querySelector(".settings-modal"));
      }
      // All themes opens today's Appearance pane: the sizes, without UI scale.
      await openAppearance(ui);
      await ui.page.click('[data-row="allThemes"]');
      await ui.page.waitForFunction(() => document.querySelector(".settings-head .modal-title")?.textContent === "Appearance");
      const labels = await texts(ui, ".settings-pane .settings-label");
      expect(labels).toContain("Terminal text");
      expect(labels).not.toContain("UI scale");
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".settings-modal"));
      await ui.page.click(".m-nav .m-back");
      await ui.page.click('[data-row="about"]');
      await ui.page.waitForSelector(".about-modal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast dark and light", async () => {
    const ui = await openSettingsTab();
    try {
      await assertTargets(ui.page, ".m-screen");
      await assertNames(ui.page.locator(".m-screen"));
      // A row is one element: the stepper a named group with named halves.
      const snap = await ui.page.locator(GROUP("display")).ariaSnapshot();
      expect(snap).toContain('group "Terminal text size, 13 points"');
      expect(snap).toContain('button "Smaller"');
      expect(snap).toContain('button "Larger"');
      expect(snap).toContain('button "Appearance, Default"');
      // Connecting's ring stands still under Reduce Motion.
      ui.backend.emit("remote://state", { conn: { host: "studio", user: "hutson" }, state: "connecting" });
      await ui.page.waitForSelector(`${GROUP("servers")} .m-glyph.working`);
      await assertReducedMotion(ui.page, [`${GROUP("servers")} .m-glyph.working`]);
      await ui.page.emulateMedia({ reducedMotion: null });
      ui.backend.emit("remote://state", { conn: { host: "studio", user: "hutson" }, state: "connected" });
      const sel = [".m-sset-head", ".m-sset-foot", ".m-srow-title", ".m-srow-meta .m-state", ".m-saddr", ".m-sval", ".m-step-val", '[data-row="deviceKey"] .m-srow-meta'];
      await assertContrast(ui.page, sel);
      await withIncreaseContrast(ui.page, () => assertContrast(ui.page, sel));
      // Appearance: the back button is glass, solid under Reduce Transparency.
      await openAppearance(ui);
      await assertTargets(ui.page, ".m-screen");
      await assertTargets(ui.page, ".m-nav");
      await assertNames(ui.page.locator(".m-screen"));
      await assertNames(ui.page.locator(".m-nav"));
      const asel = [".m-sset-head", ".m-sset-foot", ".m-theme-name", ".m-srow-title", ".m-sval", ".m-sseg button"];
      await assertContrast(ui.page, asel);
      await assertReducedTransparency(ui.page, [".m-nav .m-back"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Larger Text: the rows' text grows with --m-type and wraps rather than truncating at the AX sizes", async () => {
    const ui = await openSettingsTab();
    try {
      const size = () => ui.page.$eval('[data-row="appearance"] .m-srow-title', (e) => parseFloat(getComputedStyle(e).fontSize));
      expect(await size()).toBe(17);
      await ui.page.evaluate(() => {
        document.documentElement.style.setProperty("--m-type", "2");
        document.documentElement.dataset.ax = "AX3";
      });
      expect(await size()).toBe(34);
      expect(await ui.page.$eval('[data-row="appearance"] .m-srow-title', (e) => getComputedStyle(e).whiteSpace)).toBe("normal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
