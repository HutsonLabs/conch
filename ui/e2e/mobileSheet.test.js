// The iPhone redesign's sheets and pull-down menu (ui/src/mobileSheet.js over
// sheetDetents.js; design/iphone project D, add-server A, session C and E),
// on the fake backend at 390×844 with the mockup's safe areas (59pt status
// bar, 34pt home indicator). The module is opened straight from the page, as
// N2's ctx.sheet / ctx.menu will. Pinned: the detents' frames, the grabber
// and a drag moving between them, drag / dim / × / Escape to dismiss, asking
// before throwing changes away, focus in and back, 44pt targets, names,
// Reduce Motion's fades and Reduce Transparency's solid, bordered glass.
//
// HUT_MOCKUP_SHOTS=1 also writes the sheets and the menu at 1x to
// .scratch/mockup-shots/ (sheet-D, sheet-E, menu-C .app.png), to read beside
// the mockup's screens.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const SHOTS = process.env.HUT_MOCKUP_SHOTS === "1" ? join(import.meta.dir, "..", "..", ".scratch", "mockup-shots") : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// The mockup's safe areas, and the module on window.ms, plus an opener
/// button where session C's ⋯ sits (top 63, 16pt from the right).
async function boot() {
  const ui = await bootPhone(pw);
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.evaluate(async () => {
    window.ms = await import("/src/mobileSheet.js");
    const b = document.createElement("button");
    b.id = "opener";
    b.setAttribute("aria-label", "Session menu");
    b.textContent = "⋯";
    b.style.cssText = "position:fixed;z-index:50;top:63px;right:16px;width:44px;height:44px;border-radius:50%";
    document.body.append(b);
    window.log = [];
  });
  return ui;
}

/// Open a sheet from the opener (so focus has somewhere to go back to).
const open = (ui, opts) => ui.page.evaluate((opts) => {
  document.getElementById("opener").focus();
  const content = (body) => {
    for (let i = 0; i < 30; i++) {
      const r = document.createElement("div");
      r.textContent = `row ${i}`;
      r.style.cssText = "height:44px";
      body.append(r);
    }
  };
  window.h = window.ms.sheet({
    content, ...opts,
    dirty: opts.dirty ? () => window.dirty : false,
    onDone: () => window.log.push("done"),
    onCancel: () => window.log.push("cancel"),
    onClose: (r) => window.log.push(`close:${r}`),
  });
  window.dirty = !!opts.dirty;
}, opts);

/// The box of `sel` once its animations are over (the menu grows from its
/// anchor, which a bounding box would catch midway).
const box = async (ui, sel = ".m-sheet") => {
  await ui.page.waitForFunction((sel) => {
    const els = document.querySelectorAll(sel);
    return els.length && !els[els.length - 1].getAnimations().length;
  }, sel);
  return ui.page.locator(sel).last().boundingBox();
};
const log = (ui) => ui.page.evaluate(() => window.log);
const gone = (ui) => ui.page.waitForFunction(() => !document.querySelector(".m-sheet"));
/// Wait for the sheet's top to come to rest at `top`.
const restsAt = (ui, top) => ui.page.waitForFunction((top) => {
  const s = document.querySelector(".m-sheet:not(.out)");
  return s && Math.abs(s.getBoundingClientRect().top - top) < 0.5 && !s.getAnimations().length;
}, top);

/// A finger drag through CDP's touch events, `ms` between moves; `hold`
/// waits before lifting, so the release carries no velocity.
async function touchDrag(ui, from, to, { steps = 12, ms = 16, hold = 0 } = {}) {
  const cdp = await ui.page.context().newCDPSession(ui.page);
  const at = (p) => [{ x: p.x, y: p.y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(p) });
    if (ms) await sleep(ms);
  }
  if (hold) await sleep(hold);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

/// Every button inside `sel` with its accessible name and hit box.
const buttons = async (ui, sel) => (await box(ui, sel), ui.page.$$eval(`${sel} button, ${sel} [role^="menuitem"]`, (els) =>
  els.filter((e) => e.getAttribute("aria-hidden") !== "true").map((e) => {
    const r = e.getBoundingClientRect();
    return { name: (e.getAttribute("aria-label") || e.textContent).trim(), w: r.width, h: r.height };
  })));

const shot = async (ui, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await sleep(500);
  await ui.page.screenshot({ path: join(SHOTS, `${name}.app.png`) });
};

describe.skipIf(!ready)("iPhone sheets and menu", () => {
  let ui;
  beforeAll(async () => {
    ui = await boot();
  }, T);
  afterAll(async () => {
    expect(ui.errors).toEqual([]);
    await ui?.close();
  });
  const reset = () => ui.page.evaluate(() => {
    window.log = [];
    for (const n of document.querySelectorAll(".m-sheet, .m-sheet-dim, .m-menu, .m-menu-catch")) n.remove();
    document.documentElement.removeAttribute("data-glass");
  });

  test("medium: 460pt over the home indicator, 8pt in from the edges, a dialog named by its title, focus inside", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium", detents: ["medium", "large"], toolbar: "close" });
    await restsAt(ui, 342);
    expect(await box(ui)).toEqual({ x: 8, y: 342, width: 374, height: 494 });
    const s = ui.page.locator(".m-sheet");
    expect(await s.getAttribute("role")).toBe("dialog");
    expect(await s.getAttribute("aria-modal")).toBe("true");
    expect(await ui.page.getByRole("dialog", { name: "Branch" }).count()).toBe(1);
    expect(await ui.page.evaluate(() => document.querySelector(".m-sheet").contains(document.activeElement))).toBe(true);
    // The keyboard doesn't open by itself: focus is on the sheet, not a field.
    expect(await ui.page.evaluate(() => document.activeElement.tagName)).toBe("DIV");
    // The dim covers the page; the corners are the mockup's.
    expect(await box(ui, ".m-sheet-dim")).toEqual({ x: 0, y: 0, width: 390, height: 844 });
    expect(await s.evaluate((e) => getComputedStyle(e).borderRadius)).toBe("38px 38px 47px 47px");
    const g = await ui.page.locator(".m-sheet-grab").evaluate((e) => {
      const b = getComputedStyle(e, "::before");
      return [b.width, b.height, b.top];
    });
    expect(g).toEqual(["36px", "5px", "6px"]);
    await shot(ui, "sheet-D");
  }, T);

  test("the grabber moves it to large, under the status bar, solid; a slow drag brings it back", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium", detents: ["medium", "large"] });
    await restsAt(ui, 342);
    expect(await ui.page.getAttribute(".m-sheet-grab", "aria-label")).toBe("Expand sheet");
    await ui.page.click(".m-sheet-grab");
    await restsAt(ui, 59);
    expect(await box(ui)).toEqual({ x: 0, y: 59, width: 390, height: 785 });
    expect(await ui.page.getAttribute(".m-sheet", "data-detent")).toBe("large");
    expect(await ui.page.getAttribute(".m-sheet-grab", "aria-label")).toBe("Shrink sheet");
    expect(await ui.page.locator(".m-sheet").evaluate((e) => getComputedStyle(e).backdropFilter)).toBe("none");
    // Drag the header down 300pt and hold: it settles at medium.
    await touchDrag(ui, { x: 195, y: 85 }, { x: 195, y: 385 }, { hold: 150 });
    await restsAt(ui, 342);
    expect(await ui.page.getAttribute(".m-sheet", "data-detent")).toBe("medium");
    // Pull past large: it rubber-bands, then rests at large.
    await touchDrag(ui, { x: 195, y: 395 }, { x: 195, y: 0 }, { steps: 20, hold: 150 });
    await restsAt(ui, 59);
    expect(await log(ui)).toEqual([]);
  }, T);

  test("drag down to dismiss; focus goes back to what opened it", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium", detents: ["medium", "large"] });
    await restsAt(ui, 342);
    await touchDrag(ui, { x: 195, y: 348 }, { x: 195, y: 800 }, { ms: 8 });
    await gone(ui);
    expect(await log(ui)).toEqual(["cancel", "close:cancel"]);
    expect(await ui.page.evaluate(() => document.activeElement.id)).toBe("opener");
  }, T);

  test("a drag in the body moves the sheet only from its top; scrolled, it scrolls", async () => {
    await reset();
    await open(ui, { title: "Add server", detent: "large", toolbar: "close" });
    await restsAt(ui, 59);
    await ui.page.evaluate(() => (document.querySelector(".m-sheet-body").scrollTop = 200));
    await touchDrag(ui, { x: 195, y: 300 }, { x: 195, y: 700 }, { ms: 8 });
    await sleep(300);
    expect(await ui.page.locator(".m-sheet").count()).toBe(1);
    await ui.page.evaluate(() => (document.querySelector(".m-sheet-body").scrollTop = 0));
    await touchDrag(ui, { x: 195, y: 300 }, { x: 195, y: 800 }, { ms: 8 });
    await gone(ui);
    expect(await log(ui)).toEqual(["cancel", "close:cancel"]);
  }, T);

  test("the dim, the × and Escape dismiss a clean sheet", async () => {
    for (const how of ["dim", "x", "Escape"]) {
      await reset();
      await open(ui, { title: "Branch", detent: "medium" });
      await restsAt(ui, 342);
      if (how === "dim") await ui.page.mouse.click(195, 200);
      else if (how === "x") await ui.page.getByRole("button", { name: "Close" }).click();
      else await ui.page.keyboard.press("Escape");
      await gone(ui);
      expect({ how, log: await log(ui) }).toEqual({ how, log: ["cancel", "close:cancel"] });
    }
  }, T);

  test("ask if dirty: × , Escape, the dim and a swipe ask first; Keep editing stays, Discard closes", async () => {
    await reset();
    await open(ui, { title: "Key row", detent: "large", toolbar: "done-cancel", dirty: true });
    await restsAt(ui, 59);
    const ask = async () => {
      await ui.page.waitForSelector('.m-menu[aria-label="Unsaved changes"]');
      expect(await ui.page.locator(".m-sheet").count()).toBe(1);
      expect(await ui.page.locator(".m-menu .m-menu-row").allTextContents()).toEqual(["Discard changes", "Keep editing"]);
      expect(await ui.page.getAttribute(".m-menu .m-menu-row >> nth=0", "class")).toContain("destructive");
    };
    await ui.page.getByRole("button", { name: "Cancel" }).click();
    await ask();
    await ui.page.getByRole("menuitem", { name: "Keep editing" }).click();
    expect(await ui.page.locator(".m-menu").count()).toBe(0);
    await ui.page.keyboard.press("Escape");
    await ask();
    await ui.page.keyboard.press("Escape"); // closes the question, not the sheet
    expect(await ui.page.locator(".m-menu").count()).toBe(0);
    expect(await ui.page.locator(".m-sheet").count()).toBe(1);
    await touchDrag(ui, { x: 195, y: 85 }, { x: 195, y: 800 }, { ms: 8 });
    await ask();
    await restsAt(ui, 59);
    await ui.page.getByRole("menuitem", { name: "Discard changes" }).click();
    await gone(ui);
    expect(await log(ui)).toEqual(["cancel", "close:cancel"]);
  }, T);

  test("done-cancel: ✓ saves and closes; once clean, × just closes", async () => {
    await reset();
    await open(ui, { title: "Key row", detent: "large", toolbar: "done-cancel", dirty: true });
    await restsAt(ui, 59);
    await shot(ui, "sheet-E");
    await ui.page.getByRole("button", { name: "Done" }).click();
    await gone(ui);
    expect(await log(ui)).toEqual(["done", "close:done"]);
    await reset();
    await open(ui, { title: "Key row", detent: "large", toolbar: "done-cancel", dirty: true });
    await ui.page.evaluate(() => (window.dirty = false));
    await ui.page.getByRole("button", { name: "Cancel" }).click();
    await gone(ui);
    expect(await log(ui)).toEqual(["cancel", "close:cancel"]);
  }, T);

  test("close() closes without asking; Tab stays inside the sheet", async () => {
    await reset();
    await open(ui, { title: "Key row", detent: "large", toolbar: "done-cancel", dirty: true });
    await restsAt(ui, 59);
    for (let i = 0; i < 4; i++) {
      await ui.page.keyboard.press("Tab");
      expect(await ui.page.evaluate(() => !!document.activeElement.closest(".m-sheet"))).toBe(true);
    }
    await ui.page.evaluate(() => window.h.close());
    await gone(ui);
    expect(await log(ui)).toEqual(["close:close"]);
  }, T);

  test("44pt targets and a name on every control, in the sheet and the menu", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium", detents: ["medium", "large"], toolbar: "close",
      action: { icon: "plus", label: "New branch" } });
    await restsAt(ui, 342);
    const sheetButtons = await buttons(ui, ".m-sheet");
    expect(sheetButtons.map((b) => b.name)).toEqual(["Expand sheet", "Close", "New branch"]);
    for (const b of sheetButtons) {
      expect(b.w).toBeGreaterThanOrEqual(44);
      expect(b.h).toBeGreaterThanOrEqual(44);
    }
    const snap = await ui.page.locator(".m-sheet").ariaSnapshot();
    expect(snap).not.toMatch(/- button\s*(\[[^\]]*\])?\s*$/m);
    await ui.page.evaluate(() => window.h.close());
    await gone(ui);
    await ui.page.evaluate(() => {
      window.m = window.ms.menu(document.getElementById("opener"), [
        { palette: [{ label: "Smaller text", text: "A", size: 13, onSelect: () => "12 pt" }, { value: "Font size", detail: "13 pt" },
          { label: "Larger text", text: "A", size: 19 }] },
        "-",
        { label: "Rename", icon: "pencil" },
      ]);
    });
    const menuButtons = await buttons(ui, ".m-menu");
    expect(menuButtons.map((b) => b.name)).toEqual(["Smaller text", "Larger text", "Rename"]);
    for (const b of menuButtons) {
      expect(b.w).toBeGreaterThanOrEqual(44);
      expect(b.h).toBeGreaterThanOrEqual(44);
    }
    // The palette keeps the menu open and shows the new value.
    await ui.page.getByRole("menuitem", { name: "Smaller text" }).click();
    expect(await ui.page.textContent(".m-menu-palette .val b")).toBe("12 pt");
    await ui.page.keyboard.press("Escape");
    expect(await ui.page.locator(".m-menu").count()).toBe(0);
  }, T);

  test("the ⋯ menu: 254pt, 11pt under its button, 14pt from the edge; arrows, select, Escape, a tap outside", async () => {
    await reset();
    await ui.page.evaluate(() => {
      window.m = window.ms.menu(document.getElementById("opener"), [
        { palette: [{ label: "Smaller text", text: "A", size: 13 }, { value: "Font size", detail: "13 pt" },
          { label: "Larger text", text: "A", size: 19 }] },
        "-",
        { label: "Rename", icon: "pencil", onSelect: () => window.log.push("rename") },
        { label: "Copy screen", icon: "copy", onSelect: () => window.log.push("copy") },
        { label: "Select text", disabled: true, onSelect: () => window.log.push("select") },
        "-",
        { label: "Customize keys", sub: "Terminal key row", icon: "sliders", onSelect: () => window.log.push("keys") },
        { label: "D-pad", sub: "When the keyboard is closed", checked: true, onSelect: () => window.log.push("dpad") },
        { separator: true },
        { label: "Close session", sub: "Ends the shell claude runs in", role: "destructive", onSelect: () => window.log.push("close") },
      ], { label: "Session" });
    });
    const m = await box(ui, ".m-menu");
    expect(m.x).toBe(390 - 14 - 254);
    expect(m.y).toBe(118);
    expect(m.width).toBe(254);
    expect(await ui.page.getByRole("menu", { name: "Session" }).count()).toBe(1);
    expect(await ui.page.getAttribute("#opener", "aria-expanded")).toBe("true");
    expect(await ui.page.locator('.m-menu [role="menuitemcheckbox"]').getAttribute("aria-checked")).toBe("true");
    expect(await ui.page.locator('.m-menu [role="separator"]').count()).toBe(3);
    expect(await ui.page.locator(".m-menu").evaluate((e) => getComputedStyle(e).borderRadius)).toBe("26px");
    // Nothing dims behind it.
    expect(await ui.page.locator(".m-menu-catch").evaluate((e) => getComputedStyle(e).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    await shot(ui, "menu-C");
    // Focus starts on the first item; arrows skip the disabled one.
    expect(await ui.page.evaluate(() => document.activeElement.getAttribute("aria-label"))).toBe("Smaller text");
    const focused = () => ui.page.evaluate(() => document.activeElement.getAttribute("aria-label") || document.activeElement.querySelector(".txt")?.firstChild.textContent);
    for (const want of ["Larger text", "Rename", "Copy screen", "Customize keys"]) {
      await ui.page.keyboard.press("ArrowDown");
      expect(await focused()).toBe(want);
    }
    await ui.page.keyboard.press("Enter");
    expect(await ui.page.locator(".m-menu").count()).toBe(0);
    expect(await log(ui)).toEqual(["keys"]);
    expect(await ui.page.evaluate(() => document.activeElement.id)).toBe("opener");
    expect(await ui.page.getAttribute("#opener", "aria-expanded")).toBeNull();
    // A tap outside closes it and selects nothing.
    await ui.page.evaluate(() => (window.m = window.ms.menu(document.getElementById("opener"), [{ label: "Rename", onSelect: () => window.log.push("rename") }])));
    await ui.page.mouse.click(60, 500);
    expect(await ui.page.locator(".m-menu").count()).toBe(0);
    expect(await log(ui)).toEqual(["keys"]);
    expect(await ui.page.evaluate(() => window.m.closed)).toBeNull();
  }, T);

  test("a menu opens up from a control near the bottom, inside the safe area", async () => {
    await reset();
    await ui.page.evaluate(() => {
      const b = document.getElementById("opener");
      b.style.top = "760px";
      window.ms.menu(b, [{ label: "One" }, { label: "Two" }, { label: "Three" }]);
    });
    const m = await box(ui, ".m-menu");
    expect(m.y + m.height).toBe(760 - 11);
    expect(await ui.page.getAttribute(".m-menu", "data-direction")).toBe("up");
    await ui.page.keyboard.press("Escape");
    await ui.page.evaluate(() => (document.getElementById("opener").style.top = "63px"));
  }, T);

  test("Reduce Motion: the sheet and the menu fade instead of sliding and growing", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium" });
    expect(await ui.page.locator(".m-sheet").evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-in");
    await ui.page.evaluate(() => window.h.close());
    await gone(ui);
    await ui.page.emulateMedia({ reducedMotion: "reduce" });
    try {
      await open(ui, { title: "Branch", detent: "medium" });
      expect(await ui.page.locator(".m-sheet").evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-in");
      await ui.page.evaluate(() => window.h.close());
      expect(await ui.page.locator(".m-sheet").evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-out");
      await gone(ui);
      await ui.page.evaluate(() => window.ms.menu(document.getElementById("opener"), [{ label: "Rename" }]));
      expect(await ui.page.locator(".m-menu").evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-in");
      await ui.page.keyboard.press("Escape");
    } finally {
      await ui.page.emulateMedia({ reducedMotion: "no-preference" });
    }
  }, T);

  test("Reduce Transparency: no backdrop-filter and a 1px border on the glass sheet, its × and the menu", async () => {
    await reset();
    await open(ui, { title: "Branch", detent: "medium" });
    await ui.page.evaluate(() => window.ms.menu(document.getElementById("opener"), [{ label: "Rename" }]));
    const glass = () => ui.page.$$eval(".m-sheet.medium, .m-menu", (els) =>
      els.map((e) => ({ filter: getComputedStyle(e).backdropFilter, border: getComputedStyle(e).borderTopWidth })));
    expect((await glass()).map((g) => g.filter)).not.toContain("none");
    await ui.page.evaluate(() => document.documentElement.setAttribute("data-glass", "solid"));
    expect(await glass()).toEqual([{ filter: "none", border: "1px" }, { filter: "none", border: "1px" }]);
    await ui.page.keyboard.press("Escape");
    await ui.page.evaluate(() => window.h.close());
    await gone(ui);
  }, T);
});
