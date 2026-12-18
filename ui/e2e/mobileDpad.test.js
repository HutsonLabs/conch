// The iPhone's D-pad (design/iphone/session.html F–J; DP2), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world: a press on each wedge writes the key row's bytes (DECCKM too), a
// hold repeats at 400/83ms, a slide changes direction, the pad fades to 35%
// after 4s (never under VoiceOver, Increase Contrast or Reduce Transparency)
// and its first faded touch sends, the grabber drags it to the nearest of
// four spots (remembered), a flick tucks it into a tab on the edge that
// slides along it and brings it back, it hides while the keyboard is up,
// never opens the keyboard, folds the top, and leaves the terminal's scroll
// and the edge swipe alone. VoiceOver's names, Reduce Motion and Reduce
// Transparency as tests. The pure model is ui/test/dpad.test.js's.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { mockupInsets } from "./mockupShots.js";
import { SCREENS } from "./iphoneWorld.js";
import { assertTargets, assertNames, assertReducedTransparency } from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO_KEY = "hutson@studio:0";
const REF = (tab) => `${STUDIO_KEY}/termhut/term:${tab}`;
const writes = (ui) => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));
const stored = (ui, key) => ui.page.evaluate((k) => JSON.parse(localStorage.getItem(`hut.mobile.${k}`) ?? "null"), key);
const state = (ui) => ui.page.evaluate(async () => (await import("/src/mobileDpad.js")).dpadState());
// Claude asking (the world's waiting term.hut screen).
const ASK = SCREENS.hut_sh_termhutwait ?? SCREENS.hut_studio_termhut_wait ?? "Do you want to make this edit?";
const ptys = (ui) => [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];

/// Boot with term.hut's first shell as the last session, the pad on (and
/// any `store` kept on the device), and open the session; claude asks in it.
async function openPad({ store = {}, settings = {} } = {}) {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
  const seed = { "hut.mobile.nav": { v: 2, tab: "now", route: null, last } };
  for (const [k, v] of Object.entries(store)) seed[`hut.mobile.${k}`] = v;
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, JSON.stringify(v)); }, seed],
  });
  await mockupInsets(ui.page);
  await ui.page.evaluate(async (s) => (await import("/src/settings.js")).setSettings({ "mobile.dpad": true, ...s }), settings);
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-mini");
  ui.out(ptys(ui)[0], `\x1b]0;✳ Claude Code\x07${ASK.replace(/\n/g, "\r\n")}`);
  await sleep(250);
  return ui;
}

/// A point on the pad, from its center: `dx`, `dy` in pt.
async function padPoint(ui, dx = 0, dy = 0) {
  const b = await box(ui, ".m-dpad-face");
  return { x: b.x + b.width / 2 + dx, y: b.y + b.height / 2 + dy };
}
const KEY_AT = { up: [0, -50], down: [0, 50], left: [-50, 0], right: [50, 0], enter: [0, 0] };

/// A finger through CDP's touch events: down at `points[0]`, through each
/// point `ms / steps` apart, up at the last (unless `lift` is false).
async function finger(ui, points, { ms = 0, steps = 1, lift = true } = {}) {
  const cdp = await ui.page.context().newCDPSession(ui.page);
  const at = (p) => [{ x: p.x, y: p.y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(points[0]) });
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    for (let s = 1; s <= steps; s++) {
      if (ms) await sleep(ms / steps);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at({ x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps }) });
    }
  }
  if (lift) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return cdp;
}
async function tap(ui, p) {
  const cdp = await finger(ui, [p]);
  await cdp.detach();
  await sleep(60);
}

describe.skipIf(!ready)("the D-pad (session F–J)", () => {
  test("F: on, the pad sits low right inside the safe area, its grabber over it; the top folds and the bar steps aside", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const pad = await box(ui, ".m-dpad-face");
      // 144pt, 16 in from the right, on the home indicator's 34 (session F).
      expect([pad.width, pad.height, Math.round(390 - pad.x - pad.width), Math.round(844 - pad.y - pad.height)]).toEqual([144, 144, 16, 34]);
      const ok = await box(ui, ".m-dp-ok");
      expect([ok.width, ok.height]).toEqual([58, 58]);
      // The hit area runs 8 past the rim.
      const hit = await box(ui, ".m-dpad");
      expect([hit.width, hit.x]).toEqual([160, pad.x - 8]);
      // The grabber: 44 × 16 over the pad's center, 6 above it.
      const h = await box(ui, ".m-dpad-handle");
      expect([h.width, h.height, h.x + h.width / 2, h.y]).toEqual([44, 16, pad.x + 72, pad.y - 22]);
      // The top folded into the capsule, the bar gone; the terminal runs
      // over where the bar was.
      expect(await p.isVisible(".m-ses-mini")).toBe(true);
      expect(await p.isVisible(".m-ses-top")).toBe(false);
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      const stack = await box(ui, "#terminal-stack");
      // (The bar's way it ended at 844 - 25 - 50 - 17 = 752.)
      expect(stack.y + stack.height).toBeGreaterThan(790);
      expect(await p.evaluate(() => getComputedStyle(document.querySelector(".m-dpad")).touchAction)).toBe("none");
      expect(await p.evaluate(() => getComputedStyle(document.querySelector("#terminal-stack")).touchAction)).not.toBe("none");
      // Off: gone, and the top and the bar come back.
      await p.evaluate(async () => (await import("/src/mobileDpad.js")).setDpadOn(false));
      expect(await p.isVisible(".m-dpad")).toBe(false);
      expect(await p.isVisible(".m-ses-top")).toBe(true);
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      // The capsule's tap, with it on: the top and bar back, the pad 14 over the bar.
      await p.evaluate(async () => (await import("/src/mobileDpad.js")).setDpadOn(true));
      await p.click(".m-ses-mini");
      await sleep(500); // its spring
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      const bar = await box(ui, ".m-ses-pages");
      const pad2 = await box(ui, ".m-dpad-face");
      expect(Math.round(bar.y - (pad2.y + pad2.height))).toBe(14);
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("G: each wedge writes the key row's bytes on touch-down (ESC O under DECCKM), Enter a CR; the keyboard never opens", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      for (const [key, bytes] of [["up", "\x1b[A"], ["down", "\x1b[B"], ["right", "\x1b[C"], ["left", "\x1b[D"], ["enter", "\r"]]) {
        const before = writes(ui).length;
        const cdp = await finger(ui, [await padPoint(ui, ...KEY_AT[key])], { lift: false });
        await sleep(80);
        // Sent on the way down, and drawn pressed.
        expect(writes(ui).slice(before)).toBe(bytes);
        expect(await p.getAttribute(`.m-dpad [data-key="${key}"]`, "class")).toContain("on");
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await cdp.detach();
        await sleep(60);
        expect(await p.getAttribute(`.m-dpad [data-key="${key}"]`, "class")).not.toContain("on");
      }
      // In the slop ring past the rim: still the wedge.
      let before = writes(ui).length;
      await tap(ui, await padPoint(ui, 0, 72 + 6));
      expect(writes(ui).slice(before)).toBe("\x1b[B");
      // Application cursor keys (DECCKM): ↓ is ESC O B.
      ui.out(ptys(ui)[0], "\x1b[?1h");
      await sleep(150);
      before = writes(ui).length;
      await tap(ui, await padPoint(ui, ...KEY_AT.down));
      await tap(ui, await padPoint(ui, ...KEY_AT.up));
      await tap(ui, await padPoint(ui, ...KEY_AT.enter));
      expect(writes(ui).slice(before)).toBe("\x1bOB\x1bOA\r");
      // ↓ ↓ and the middle (session G note 4): nothing raised the keyboard.
      expect(await typing(ui)).toBe(false);
      expect(await p.evaluate(() => document.body.hasAttribute("data-mtyping"))).toBe(false);
      // A click with no touch (VoiceOver's double-tap, Full Keyboard Access) sends once.
      await sleep(900);
      before = writes(ui).length;
      await p.evaluate(() => document.querySelector('.m-dpad [data-key="left"]').click());
      expect(writes(ui).slice(before)).toBe("\x1bOD");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("G: a hold repeats after 400ms, every 83ms; sliding onto another wedge turns it, off the pad stops it; Enter never repeats", async () => {
    const ui = await openPad();
    try {
      const down = await padPoint(ui, ...KEY_AT.down);
      let before = writes(ui).length;
      let cdp = await finger(ui, [down], { lift: false });
      await sleep(300);
      expect(writes(ui).slice(before)).toBe("\x1b[B"); // nothing more before 400ms
      await sleep(600); // ~900ms held: the first, then ~(900-400)/83+1 = 7 repeats
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      const n = writes(ui).slice(before).split("\x1b[B").length - 1;
      expect(n).toBeGreaterThanOrEqual(6);
      expect(n).toBeLessThanOrEqual(10);
      expect(writes(ui).slice(before).replaceAll("\x1b[B", "")).toBe("");
      await sleep(300);
      const after = writes(ui).length;
      await sleep(250);
      expect(writes(ui).length).toBe(after); // lifted: stopped
      // Slide from ↓ to → without lifting: a fresh press of →.
      before = writes(ui).length;
      cdp = await finger(ui, [down, await padPoint(ui, ...KEY_AT.right)], { steps: 4, ms: 80, lift: false });
      await sleep(100);
      expect(writes(ui).slice(before)).toBe("\x1b[B\x1b[C");
      // Off the pad: stopped, nothing more while the finger stays there.
      const offPad = await padPoint(ui, -150, -150);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [offPad] });
      const mark = writes(ui).length;
      await sleep(700);
      expect(writes(ui).length).toBe(mark);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      // Enter held: once.
      before = writes(ui).length;
      cdp = await finger(ui, [await padPoint(ui)], { lift: false });
      await sleep(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      expect(writes(ui).slice(before)).toBe("\r");
      // Repeat off in settings: a hold sends once.
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ "mobile.dpad.repeat": false }));
      before = writes(ui).length;
      cdp = await finger(ui, [down], { lift: false });
      await sleep(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      expect(writes(ui).slice(before)).toBe("\x1b[B");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("I: untouched for 4s it fades to 35%, and the first faded touch still sends; never faded under VoiceOver, Increase Contrast or Reduce Transparency", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const opacity = (sel) => p.evaluate((s) => getComputedStyle(document.querySelector(s)).opacity, sel);
      await sleep(3000);
      expect(await p.getAttribute(".m-dpad", "class")).not.toContain("idle");
      await sleep(1600);
      expect(await p.getAttribute(".m-dpad", "class")).toContain("idle");
      expect(await p.getAttribute(".m-dpad-handle", "class")).toContain("idle");
      await sleep(400);
      expect(await opacity(".m-dpad")).toBe("0.35");
      expect(await opacity(".m-dpad-handle")).toBe("0.35");
      // Q26: the first touch on a faded pad sends, and wakes it.
      const before = writes(ui).length;
      await tap(ui, await padPoint(ui, ...KEY_AT.down));
      expect(writes(ui).slice(before)).toBe("\x1b[B");
      expect(await p.getAttribute(".m-dpad", "class")).not.toContain("idle");
      // Under VoiceOver, Increase Contrast, Reduce Transparency: never.
      for (const [attr, value] of [["vo", "on"], ["contrast", "more"], ["glass", "solid"]]) {
        await p.evaluate(([a, v]) => (document.documentElement.dataset[a] = v), [attr, value]);
        await sleep(4500);
        expect(await p.getAttribute(".m-dpad", "class")).not.toContain("idle");
        await p.evaluate((a) => delete document.documentElement.dataset[a], attr);
        await sleep(100);
        // Off again, it fades at once (it's been idle all along).
        expect(await p.getAttribute(".m-dpad", "class")).toContain("idle");
        await tap(ui, await padPoint(ui, ...KEY_AT.enter));
      }
      // Fade off in settings: never.
      await p.evaluate(async () => (await import("/src/settings.js")).setSettings({ "mobile.dpad.fade": false }));
      await sleep(4500);
      expect(await p.getAttribute(".m-dpad", "class")).not.toContain("idle");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("H: dragged by its grabber it lifts, its keys stop listening, the four spots show; let go, it snaps to the nearest and remembers it", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const h = await box(ui, ".m-dpad-handle");
      const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
      const to = { x: 108, y: 615 }; // session H's finger
      const before = writes(ui).length;
      const cdp = await finger(ui, [from, to], { steps: 16, ms: 400, lift: false });
      await sleep(120);
      expect(await p.getAttribute(".m-dpad", "class")).toContain("lift");
      expect(await p.locator(".m-dpad-slot.on").count()).toBe(4);
      const slots = await p.$$eval(".m-dpad-slot.on", (s) => s.map((e) => {
        const r = e.getBoundingClientRect();
        return [Math.round(r.x), Math.round(844 - r.bottom)];
      }));
      // Low left and right on the 34pt inset, the high pair 318 up (session H).
      expect(slots).toEqual([[16, 34], [230, 34], [16, 318], [230, 318]]);
      // Lifted: a second finger on a wedge sends nothing.
      expect(await p.evaluate(() => getComputedStyle(document.querySelector(".m-dpad")).pointerEvents)).toBe("none");
      await sleep(200); // still: no flick
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      await sleep(500);
      expect(writes(ui).slice(before)).toBe("");
      expect(await p.getAttribute(".m-dpad", "class")).not.toContain("lift");
      expect(await p.locator(".m-dpad-slot.on").count()).toBe(0);
      const pad = await box(ui, ".m-dpad-face");
      expect([Math.round(pad.x), Math.round(844 - pad.y - pad.height)]).toEqual([16, 34]);
      expect(await stored(ui, "dpadSpot")).toEqual({ portrait: "low-left", landscape: null });
      expect((await state(ui)).spot).toBe("low-left");
      // The grabber went with it.
      const h2 = await box(ui, ".m-dpad-handle");
      expect(h2.x + h2.width / 2).toBe(pad.x + 72);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("H: a spot kept on the device is where it opens; the grabber's actions move it to each spot (VoiceOver)", async () => {
    const ui = await openPad({ store: { dpadSpot: { portrait: "high-right", landscape: null } } });
    try {
      const p = ui.page;
      let pad = await box(ui, ".m-dpad-face");
      expect([Math.round(390 - pad.x - pad.width), Math.round(844 - pad.y - pad.height)]).toEqual([16, 318]);
      // The grabber: a button "Move D-pad", a grabber, with its actions.
      const g = p.getByRole("button", { name: "Move D-pad" });
      expect(await g.getAttribute("aria-roledescription")).toBe("grabber");
      await p.evaluate(() => document.querySelector(".m-dpad-handle").click());
      const items = await p.$$eval(".m-menu [role=menuitem]", (els) => els.map((e) => e.textContent.trim()));
      expect(items).toEqual(["Bottom left", "Bottom right", "Top left", "Top right", "Tuck away"]);
      await p.click(".m-menu [role=menuitem]:has-text('Bottom left')");
      await sleep(500);
      pad = await box(ui, ".m-dpad-face");
      expect([Math.round(pad.x), Math.round(844 - pad.y - pad.height)]).toEqual([16, 34]);
      expect((await stored(ui, "dpadSpot")).portrait).toBe("low-left");
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("J: a flick at the edge tucks it into a 26pt tab (44 × 64 to hit) that slides along the edge, and a tap brings it back", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const h = await box(ui, ".m-dpad-handle");
      const from = { x: h.x + h.width / 2, y: h.y + h.height / 2 };
      const cdp = await finger(ui, [from, { x: from.x + 70, y: from.y + 4 }], { steps: 5, ms: 50 });
      await cdp.detach();
      await sleep(400);
      expect(await p.isVisible(".m-dpad")).toBe(false);
      expect(await p.isVisible(".m-dpad-handle")).toBe(false);
      expect((await state(ui)).mode).toBe("tucked");
      const tucked = await stored(ui, "dpadTucked");
      expect(tucked.side).toBe("right");
      // Session J: the tab 26 drawn on the right edge, 44 × 64 to hit.
      const t = await box(ui, ".m-dpad-tab");
      const puck = await box(ui, ".m-dpad-puck");
      expect([t.width, t.height, Math.round(t.x + t.width)]).toEqual([44, 64, 390]);
      expect([puck.width, puck.height, Math.round(puck.x + puck.width)]).toEqual([26, 64, 390]);
      expect(Math.round(t.y)).toBe(tucked.y);
      expect(await p.getAttribute(".m-dpad-tab", "aria-label")).toBe("Show D-pad");
      // Still folded: the bar stays aside, the terminal keeps every column.
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      // Drag the tab up the edge: it stays tucked, there.
      const c = { x: t.x + 22, y: t.y + 32 };
      const d = await finger(ui, [c, { x: c.x - 4, y: c.y - 200 }], { steps: 8, ms: 120 });
      await d.detach();
      await sleep(200);
      const t2 = await box(ui, ".m-dpad-tab");
      expect(Math.round(t.y - t2.y)).toBe(200);
      expect(await stored(ui, "dpadTucked")).toEqual({ side: "right", y: Math.round(t2.y) });
      expect((await state(ui)).mode).toBe("tucked");
      // Tap it: the pad springs back to where it was.
      await tap(ui, { x: t2.x + 22, y: t2.y + 32 });
      await sleep(450);
      expect(await stored(ui, "dpadTucked")).toBe(null);
      const pad = await box(ui, ".m-dpad-face");
      expect([Math.round(390 - pad.x - pad.width), Math.round(844 - pad.y - pad.height)]).toEqual([16, 34]);
      // A flick toward the far edge doesn't tuck: it snaps.
      const h3 = await box(ui, ".m-dpad-handle");
      const f3 = { x: h3.x + h3.width / 2, y: h3.y + h3.height / 2 };
      const e = await finger(ui, [f3, { x: f3.x - 70, y: f3.y }], { steps: 5, ms: 50 });
      await e.detach();
      await sleep(400);
      expect((await state(ui)).mode).toBe("float");
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("tucked on the left: the tab owns its touches, not the edge swipe; tucked stays tucked in the next session", async () => {
    const ui = await openPad({ store: { dpadTucked: { side: "left", y: 500 } } });
    try {
      const p = ui.page;
      const t = await box(ui, ".m-dpad-tab");
      const puck = await box(ui, ".m-dpad-puck");
      expect([Math.round(t.x), Math.round(t.y), Math.round(puck.x), puck.width]).toEqual([0, 500, 0, 26]);
      // A drag along the edge on the tab is the tab's: still on the session.
      const c = { x: 10, y: 530 };
      const d = await finger(ui, [c, { x: 12, y: 430 }], { steps: 6, ms: 120 });
      await d.detach();
      await sleep(250);
      expect(await p.evaluate(() => document.body.dataset.mview)).toBe("session");
      expect(await stored(ui, "dpadTucked")).toEqual({ side: "left", y: 400 });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("hidden while the keyboard is up, back when it goes; the terminal's drags and the edge swipe still work beside it", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const kb = (up) => p.evaluate((up) => window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up, short: false } })), up);
      await kb(true);
      expect(await p.isVisible(".m-dpad")).toBe(false);
      expect(await p.isVisible(".m-dpad-handle")).toBe(false);
      expect((await state(ui)).mode).toBe("hidden");
      await kb(false);
      expect(await p.isVisible(".m-dpad")).toBe(true);
      // Typing in the terminal (the keyboard button): hidden too.
      await p.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());
      await p.waitForFunction(() => document.body.hasAttribute("data-mtyping"));
      expect(await p.isVisible(".m-dpad")).toBe(false);
      await p.evaluate(() => document.activeElement?.blur());
      await p.waitForFunction(() => !document.body.hasAttribute("data-mtyping"));
      expect(await p.isVisible(".m-dpad")).toBe(true);
      // A drag on the terminal beside the pad scrolls its history, and sends no key.
      ui.out(ptys(ui)[0], Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\r\n"));
      await sleep(250);
      const viewportY = () => p.evaluate(async () => (await import("/src/terminals.js")).activeTerm().buffer.active.viewportY);
      const bottom = await viewportY();
      const before = writes(ui).length;
      const s = await box(ui, "#terminal-stack");
      const d = await finger(ui, [{ x: 100, y: s.y + 80 }, { x: 100, y: s.y + s.height - 220 }], { steps: 12, ms: 240 });
      await d.detach();
      await sleep(200);
      expect(await viewportY()).toBeLessThan(bottom);
      expect(writes(ui).slice(before)).toBe("");
      // The edge swipe: Back.
      const e = await finger(ui, [{ x: 12, y: 400 }, { x: 300, y: 400 }], { steps: 10, ms: 200 });
      await e.detach();
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      // Off the session screen: no pad, and the top's fold is let go.
      expect(await p.locator(".m-dpad").count()).toBe(0);
      expect(await p.evaluate(async () => (await import("/src/mobileSession.js")).topCollapsed())).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("VoiceOver: one group Arrow keys, five buttons in reading order with the hint, the grabber, Show D-pad; 44pt targets; Reduce Transparency solid; Reduce Motion cross-fades", async () => {
    const ui = await openPad();
    try {
      const p = ui.page;
      const group = p.getByRole("group", { name: "Arrow keys" });
      expect(await group.count()).toBe(1);
      const names = await group.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")));
      expect(names).toEqual(["Up arrow", "Left arrow", "Enter", "Right arrow", "Down arrow"]);
      await p.waitForFunction(() => document.querySelector(".m-dp-ok")?.getAttribute("aria-description") === "Sends to claude");
      const hints = await group.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-description")));
      expect(new Set(hints)).toEqual(new Set(["Sends to claude"]));
      await assertNames(p.locator(".m-ses-layer"));
      await assertTargets(p, ".m-ses-layer");
      // Nothing on it answers, stops or removes an agent: keys only.
      const all = await p.$$eval(".m-ses-layer [aria-label]", (els) => els.map((e) => e.getAttribute("aria-label")));
      expect(all.filter((l) => /approve|stop|delete|kill|remove/i.test(l))).toEqual([]);
      // Reduce Motion: a move to a spot is a cross-fade, not a slide.
      await p.emulateMedia({ reducedMotion: "reduce" });
      const props = await p.evaluate(() => getComputedStyle(document.querySelector(".m-dpad")).transitionProperty);
      expect(props).toBe("opacity");
      await p.evaluate(() => document.querySelector(".m-dpad-handle").click());
      await p.click(".m-menu [role=menuitem]:has-text('Top left')");
      const anims = await p.evaluate(() => document.querySelector(".m-dpad").getAnimations().map((a) => Object.keys(a.effect.getKeyframes()[0]).filter((k) => !["offset", "easing", "composite", "computedOffset"].includes(k))));
      expect(anims.flat()).toEqual(["opacity"]);
      await p.emulateMedia({ reducedMotion: null });
      await sleep(300);
      // Reduce Transparency: solid with a 1pt edge.
      await assertReducedTransparency(p, [".m-dpad-face", ".m-dpad-handle"]);
      // Tucked: the tab is "Show D-pad", 44 × 64.
      await p.evaluate(() => document.querySelector(".m-dpad-handle").click());
      await p.click(".m-menu [role=menuitem]:has-text('Tuck away')");
      await sleep(300);
      expect(await p.getByRole("button", { name: "Show D-pad" }).count()).toBe(1);
      await assertTargets(p, ".m-ses-layer");
      await assertReducedTransparency(p, [".m-dpad-puck"]);
      await p.evaluate(() => document.querySelector(".m-dpad-tab").click());
      expect((await state(ui)).mode).toBe("float");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
