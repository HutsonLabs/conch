// Customize keys as a sheet (design/iphone/session.html E, canonical;
// settings.html C, the same sheet from Settings › Keyboard; Q22; SET2),
// driven on harness.js's fake backend with `?mobile=1` at 390×844: one large
// sheet with × and ✓, Terminal / Editor, the live preview, ⊖ / ≡ / ⊕ rows
// with combos as filled chips (Q7), Move up / Move down from ≡ (a tap, or ↑ /
// ↓: what VoiceOver and a keyboard use instead of the drag), Record a combo,
// Reset to defaults (asks). ✓ saves both rows (mobile.keyRow.terminal /
// .editor) and the key row follows; × with changes asks first. 44pt targets,
// names, Reduce Motion, Reduce Transparency, contrast in dark and light. The
// iPad keeps its drawer (mobile.test.js).
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, setAppearance,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO_KEY = "hutson@studio:0";
const SHEET = ".m-sheet.m-keysheet";
const stored = (p, k = "terminal") =>
  p.evaluate((k) => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings?.[`mobile.keyRow.${k}`] ?? null, k);
const inRow = (p) => p.$$eval(`${SHEET} .m-ke-in .m-ke-row`, (els) => els.map((e) => e.dataset.id));
const writes = (ui) => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
const settled = (p, sel) =>
  p.waitForFunction((s) => document.querySelector(s) && document.querySelector(s).getAnimations({ subtree: true }).every((a) => a.playState !== "running"), sel);

/// Boot on term.hut's first shell, as a session.
async function openSession() {
  const last = { view: "session", id: "termhut/term:tab1", ref: `${STUDIO_KEY}/termhut/term:tab1` };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  await phoneInsets(ui.page);
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-title");
  return ui;
}

/// ⋯ › Customize keys.
async function fromMenu(ui) {
  const p = ui.page;
  await p.click(".m-ses-more");
  await p.waitForSelector('.m-menu[role="menu"]');
  await settled(p, ".m-menu");
  await p.locator(".m-menu .m-menu-row", { has: p.locator(".txt", { hasText: "Customize keys" }) }).first().click();
  await p.waitForSelector(SHEET);
  await settled(p, SHEET);
}

const grip = (p, id) => p.locator(`${SHEET} .m-ke-row[data-id="${id}"] .m-ke-grip`);

describe.skipIf(!ready)("Customize keys (session E, settings C)", () => {
  test("from ⋯: one large sheet — × and ✓, Terminal picked, the preview, In the row and More keys; combos are filled chips, not peach", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await fromMenu(ui);
      expect(await p.getAttribute(SHEET, "data-detent")).toBe("large");
      expect(await p.getAttribute(SHEET, "aria-label")).toBe("Key rows");
      expect(await p.textContent(`${SHEET} .m-sheet-title`)).toBe("Key row");
      expect(await p.getAttribute(`${SHEET} .m-sheet-head button:first-child`, "aria-label")).toBe("Cancel");
      expect(await p.getAttribute(`${SHEET} .m-sheet-btn.done`, "aria-label")).toBe("Save");
      expect(await p.getAttribute('.m-ke-segb[data-kind="terminal"]', "aria-pressed")).toBe("true");
      expect(await p.getAttribute('.m-ke-segb[data-kind="editor"]', "aria-pressed")).toBe("false");
      expect(await p.locator(".m-ke-sec").allTextContents()).toEqual(["In the row", "More keys"]);
      expect((await inRow(p)).slice(0, 5)).toEqual(["esc", "ctrl", "alt", "tab", "arrows"]);
      // A row: ⊖, the cap, the title and its note, ≡.
      const ctrl = p.locator('.m-ke-in .m-ke-row[data-id="ctrl"]');
      expect(await ctrl.locator(".m-ke-kc").textContent()).toBe("ctrl");
      expect(await ctrl.locator(".m-ke-kd").textContent()).toBe("Control · sticky");
      expect(await ctrl.locator(".m-ke-op").getAttribute("aria-label")).toBe("Remove Control");
      expect(await ctrl.locator(".m-ke-grip").getAttribute("aria-label")).toBe("Reorder Control");
      // Combos are filled chips, fuller than a plain key's cap; nothing is peach (Q7).
      const look = (sel) => p.$eval(sel, (e) => ({ bg: getComputedStyle(e).backgroundColor, fg: getComputedStyle(e).color }));
      const chip = await look('.m-ke-in .m-ke-row[data-id="ctrl-c"] .m-ke-kc');
      const plain = await look('.m-ke-in .m-ke-row[data-id="esc"] .m-ke-kc');
      expect(chip.bg).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(chip.bg).not.toBe(plain.bg); // fuller than a plain key's cap
      const peach = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--ctp-peach").trim());
      const toRgb = await p.evaluate((c) => {
        const d = document.createElement("i");
        d.style.color = c;
        document.body.append(d);
        const v = getComputedStyle(d).color;
        d.remove();
        return v;
      }, peach);
      expect(chip.fg).not.toBe(toRgb);
      expect(await p.$$eval(".m-ke-prev .m-ke-k.chip", (els) => els.map((e) => e.textContent))).toEqual(["^C", "^D", "^Z", "^R"]);
      // More keys: Record a combo… first, then what isn't in the row.
      expect(await p.locator(".m-ke-more > .m-ke-row").first().textContent()).toBe("Record a combo…");
      expect(await p.getAttribute('.m-ke-more .m-ke-row[data-id="ctrl-l"]', "aria-label")).toBe("Add Clear screen");
      expect(await p.locator('.m-ke-more .m-ke-row[data-id="ctrl-l"] .m-ke-kc.chip').count()).toBe(1);
      // Nothing changed: × just closes.
      await p.click(`${SHEET} [aria-label="Cancel"]`);
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(await p.locator(".m-menu").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("edit — remove, add, Move up / Move down (≡ tapped, and ↑ / ↓), drag, record a combo — then ✓ saves and the key row follows", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await fromMenu(ui);
      // ⊖ alt: it goes to More keys.
      await p.click('.m-ke-in .m-ke-row[data-id="alt"] .m-ke-op');
      expect(await inRow(p)).not.toContain("alt");
      expect(await p.locator('.m-ke-more .m-ke-row[data-id="alt"]').count()).toBe(1);
      // ⊕ ^L: at the end, and outlined in the preview.
      await p.click('.m-ke-more .m-ke-row[data-id="ctrl-l"]');
      expect((await inRow(p)).at(-1)).toBe("ctrl-l");
      expect(await p.$eval(".m-ke-prev .m-ke-k.new", (e) => e.textContent)).toBe("^L");
      // ≡ tapped (VoiceOver's double-tap): Move up / Move down.
      await grip(p, "tab").click();
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.getAttribute(".m-menu", "aria-label")).toBe("Tab, position 3 of 15");
      expect(await p.locator(".m-menu .m-menu-row").allTextContents()).toEqual(["Move up", "Move down"]);
      await p.getByRole("menuitem", { name: "Move up" }).click();
      expect((await inRow(p)).slice(0, 3)).toEqual(["esc", "tab", "ctrl"]);
      // The first key can't go up.
      await grip(p, "esc").click();
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.getByRole("menuitem", { name: "Move up" }).isDisabled()).toBe(true);
      await p.keyboard.press("Escape");
      await p.waitForFunction(() => !document.querySelector(".m-menu"));
      expect(await p.locator(SHEET).count()).toBe(1); // Escape closed the menu, not the sheet
      // ↑ / ↓ on a focused ≡, and the focus stays on the key that moved.
      await grip(p, "ctrl").focus();
      await p.keyboard.press("ArrowDown");
      expect((await inRow(p)).slice(0, 4)).toEqual(["esc", "tab", "arrows", "ctrl"]);
      expect(await p.evaluate(() => document.activeElement?.closest(".m-ke-row")?.dataset.id)).toBe("ctrl");
      await p.waitForFunction(() => document.querySelector(".m-ke-live").textContent === "Control, position 4 of 15");
      // Drag dash ahead of bang by its ≡.
      await p.$eval('.m-ke-in .m-ke-row[data-id="dash"]', (e) => e.scrollIntoView({ block: "center" }));
      const ids = await inRow(p);
      const from = await grip(p, "dash").boundingBox();
      const to = await p.locator('.m-ke-in .m-ke-row[data-id="bang"]').boundingBox();
      const fx = from.x + from.width / 2;
      const fy = from.y + from.height / 2;
      await p.mouse.move(fx, fy);
      await p.mouse.down();
      for (let i = 1; i <= 8; i++) await p.mouse.move(fx, fy + ((to.y + 4 - fy) * i) / 8);
      await p.mouse.up();
      const dragged = await inRow(p);
      expect(dragged.indexOf("dash")).toBe(ids.indexOf("bang"));
      expect(await p.locator(".m-menu").count()).toBe(0); // a drag isn't a tap
      // Record a combo: ctrl is on; type x.
      await p.click('.m-ke-more .m-ke-row[data-id="record"]');
      await p.waitForSelector(".m-ke-recbox");
      expect(await p.getAttribute('.m-ke-mod[data-mod="ctrl"]', "aria-pressed")).toBe("true");
      await p.fill(".m-ke-inp", "x");
      expect(await p.textContent(".m-ke-recbox .m-ke-kc")).toBe("^X");
      await p.click('[data-act="add-combo"]');
      const after = await inRow(p);
      expect(after.at(-1)).toBe("combo:ctrl+x");
      expect(await p.locator('.m-ke-in .m-ke-row[data-id="combo:ctrl+x"] .m-ke-kc.chip').textContent()).toBe("^X");
      // ✓ saves.
      await p.click(`${SHEET} [aria-label="Save"]`);
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(await stored(p)).toEqual(after);
      expect(await stored(p, "editor")).toBeNull();
      // The key row follows.
      await p.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());
      await p.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      const keys = await p.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(keys).not.toContain("alt");
      expect(keys.slice(0, 2)).toEqual(["esc", "tab"]);
      expect(keys).toContain("ctrl-l");
      await p.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      const before = writes(ui).length;
      await p.click('.m-key[data-key="combo:ctrl+x"]');
      await sleep(100);
      expect(writes(ui).slice(before)).toBe("\x18");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the key row's slider, last in the row, opens the same sheet on that row", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await p.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());
      await p.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      await p.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await p.click('.m-key[data-key="customize"]');
      await p.waitForSelector(SHEET);
      expect(await p.getAttribute('.m-ke-segb[data-kind="terminal"]', "aria-pressed")).toBe("true");
      expect(await p.locator(".m-keyed").count()).toBe(0); // not the iPad's drawer
      await p.click(`${SHEET} [aria-label="Cancel"]`);
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("× with changes asks first: Keep editing stays, Discard leaves the rows as they were; Reset to defaults asks too", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await p.evaluate(async () => (await import("/src/settings.js")).setSettings({ "mobile.keyRow.terminal": ["esc", "ctrl", "tab"] }));
      await fromMenu(ui);
      expect(await inRow(p)).toEqual(["esc", "ctrl", "tab"]);
      await p.click('.m-ke-in .m-ke-row[data-id="esc"] .m-ke-op');
      await p.click(`${SHEET} [aria-label="Cancel"]`);
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.locator(".m-menu .m-menu-row").allTextContents()).toEqual(["Discard changes", "Keep editing"]);
      await p.getByRole("menuitem", { name: "Keep editing" }).click();
      await sleep(200);
      expect(await inRow(p)).toEqual(["ctrl", "tab"]);
      // Undone by hand, it's clean again: × just closes.
      await p.click('.m-ke-more .m-ke-row[data-id="esc"]');
      await grip(p, "esc").focus();
      await p.keyboard.press("ArrowUp");
      await p.keyboard.press("ArrowUp");
      expect(await inRow(p)).toEqual(["esc", "ctrl", "tab"]);
      // Reset to defaults: red, last, and it asks.
      expect(await p.locator(".m-ke-reset").textContent()).toBe("Reset to defaults");
      await p.click(".m-ke-reset");
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.getAttribute(".m-menu", "aria-label")).toBe("Reset the terminal row?");
      await p.getByRole("menuitem", { name: "Reset to defaults" }).click();
      expect((await inRow(p)).length).toBe(15);
      expect(await p.locator(".m-ke-reset").isDisabled()).toBe(true);
      // × now asks; Discard keeps what was stored.
      await p.click(`${SHEET} [aria-label="Cancel"]`);
      await p.getByRole("menuitem", { name: "Discard changes" }).click();
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(await stored(p)).toEqual(["esc", "ctrl", "tab"]);
      // Escape with nothing changed closes at once.
      await fromMenu(ui);
      await p.keyboard.press("Escape");
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("from Settings › Keyboard: the same sheet; Editor picks the editor row, and ✓ saves it", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "settings", route: { view: "settingsKeyboard" }, last: null }] });
    try {
      const p = ui.page;
      await phoneInsets(p);
      await p.waitForFunction(() => document.body.dataset.mview === "settingsKeyboard");
      // The Keyboard page's way in (today's "Key rows"; DP4's "Customize keys").
      const opener = p.locator("button, [role=button], .m-cell, .m-srow").filter({ hasText: /^(Customize keys|Key rows)/ }).first();
      await opener.click();
      await p.waitForSelector(SHEET);
      await settled(p, SHEET);
      expect(await p.textContent(`${SHEET} .m-sheet-title`)).toBe("Key row");
      await p.click('.m-ke-segb[data-kind="editor"]');
      expect(await p.getAttribute('.m-ke-segb[data-kind="editor"]', "aria-pressed")).toBe("true");
      expect((await inRow(p)).slice(0, 3)).toEqual(["indent", "outdent", "arrows"]);
      await p.click('.m-ke-in .m-ke-row[data-id="outdent"] .m-ke-op');
      // Back on Terminal, its own row, untouched.
      await p.click('.m-ke-segb[data-kind="terminal"]');
      expect((await inRow(p))[0]).toBe("esc");
      await p.click(`${SHEET} [aria-label="Save"]`);
      await p.waitForSelector(SHEET, { state: "detached" });
      expect(await stored(p, "editor")).not.toContain("outdent");
      expect(await stored(p)).toBeNull();
      // A second open while one is up doesn't stack another.
      await p.evaluate(async () => {
        const m = await import("/src/mobileKeyEditor.js");
        m.openKeyEditor("terminal");
        m.openKeyEditor("editor");
      });
      await p.waitForSelector(SHEET);
      expect(await p.locator(SHEET).count()).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await fromMenu(ui);
      await p.click('.m-ke-more .m-ke-row[data-id="record"]');
      await p.waitForSelector(".m-ke-recbox");
      await assertTargets(p, SHEET);
      await assertNames(p.locator(SHEET));
      const snap = await p.locator(SHEET).ariaSnapshot();
      expect(snap).toContain('button "Remove Escape"');
      expect(snap).toContain('button "Reorder Escape"');
      expect(snap).toContain('button "Add Clear screen"');
      expect(snap).toMatch(/button "Terminal" \[pressed\]/);
      // (each appearance once the sheet's colour has eased over)
      for (const ap of ["dark", "light"]) {
        await setAppearance(p, ap);
        await sleep(400);
        await assertContrast(p, [
          `${SHEET} .m-sheet-title`, ".m-ke-segb", ".m-ke-cap", ".m-ke-sec", ".m-ke-in .m-ke-kd", ".m-ke-kd small",
          ".m-ke-in .m-ke-kc", ".m-ke-in .m-ke-kc.chip", ".m-ke-rec .m-ke-kd", ".m-ke-reset .m-ke-kd", ".m-ke-mod",
        ], 4.5, { appearances: [null] });
        await assertContrast(p, [".m-ke-in .m-ke-op", ".m-ke-grip", ".m-ke-more .m-ke-op"], 3, { appearances: [null] });
      }
      await setAppearance(p, "dark");
      // Reduce Transparency: the sheet's glass (the preview's row) goes solid.
      await assertReducedTransparency(p, [".m-ke-keys"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      // Reduce Motion: no slide in, and a move doesn't animate its neighbours.
      await p.click(`${SHEET} [aria-label="Cancel"]`);
      await p.waitForSelector(SHEET, { state: "detached" });
      await p.emulateMedia({ reducedMotion: "reduce" });
      await fromMenu(ui);
      expect(await p.locator(SHEET).evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-in");
      await grip(p, "ctrl").focus();
      await p.keyboard.press("ArrowDown");
      await assertReducedMotion(p, [SHEET, ".m-ke-in"]);
      await p.emulateMedia({ reducedMotion: null });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
