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
//
// DP4 (session K, L, M): on its side with the keyboard down the pad takes a
// 160pt column on the hand's side with the chrome, and the pty is claimed at
// fewer columns; the bar's switch and ⋯'s item agree; Settings › Keyboard's
// controls change the pad, and a picked Medium stays Medium at an AX size.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { mockupInsets } from "./mockupShots.js";
import { SCREENS } from "./iphoneWorld.js";
import { assertTargets, assertNames, assertReducedTransparency, assertContrast, withIncreaseContrast } from "./a11yChecks.js";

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
async function openPad({ store = {}, settings = {}, landscape = false } = {}) {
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
  await ui.page.waitForSelector(".m-ses-mini", { state: "attached" });
  if (landscape) {
    // (The safe areas turn with the phone, before the resize lays it out.)
    await mockupInsets(ui.page, { landscape: true });
    await ui.page.setViewportSize({ width: 844, height: 390 });
  }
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
  // Each event stamped with the finger's own clock (`ms` over the moves), so
  // a flick's speed (mobileDpad.js, from the events' timeStamps) doesn't
  // depend on how long a loaded machine takes to deliver each one.
  let t = Date.now() / 1000;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(points[0]), timestamp: t });
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    for (let s = 1; s <= steps; s++) {
      if (ms) await sleep(ms / steps);
      t += ms / steps / 1000;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at({ x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps }), timestamp: t });
    }
  }
  if (lift) await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: t });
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
      // On again: the top and bar stay up, the pad 14 over the bar (session
      // L), until the first press on the pad folds them away.
      await p.evaluate(async () => (await import("/src/mobileDpad.js")).setDpadOn(true));
      await sleep(500); // its spring
      expect(await p.isVisible(".m-ses-top")).toBe(true);
      expect(await p.isVisible(".m-ses-mini")).toBe(false);
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      const bar = await box(ui, ".m-ses-pages");
      const pad2 = await box(ui, ".m-dpad-face");
      expect(Math.round(bar.y - (pad2.y + pad2.height))).toBe(14);
      await tap(ui, await padPoint(ui, ...KEY_AT.down));
      await sleep(500);
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      expect(await p.isVisible(".m-ses-mini")).toBe(true);
      const pad3 = await box(ui, ".m-dpad-face");
      expect(Math.round(844 - pad3.y - pad3.height)).toBe(34);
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
      // (↓ may repeat once the slide outlasts 400ms, as it can on a loaded
      // machine; then → once, fresh.)
      expect(writes(ui).slice(before)).toMatch(/^(\x1b\[B)+\x1b\[C$/);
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

const cols = (ui) => ui.page.evaluate(async () => (await import("/src/terminals.js")).activeTerm().cols);
const lastResize = (ui) => ui.backend.callsOf("pty_resize").filter((r) => r.termId === ptys(ui)[0]).at(-1);
const setSettings = (ui, patch) => ui.page.evaluate(async (s) => (await import("/src/settings.js")).setSettings(s), patch);
const setting = (ui, key) => ui.page.evaluate(async (k) => (await import("/src/settings.js")).getSetting(k), key);

/// Boot on Settings › Keyboard (pushed on Settings), the mockup's insets.
async function openKeyboardPage({ settings = {}, ax = null } = {}) {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
  const seed = { "hut.mobile.nav": { v: 2, tab: "settings", route: { view: "settingsKeyboard" }, last } };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, JSON.stringify(v)); }, seed],
  });
  await mockupInsets(ui.page);
  if (Object.keys(settings).length) await setSettings(ui, settings);
  if (ax) await ui.page.evaluate((ax) => (document.documentElement.dataset.ax = ax), ax);
  await ui.page.waitForSelector(".m-kb .m-srow");
  return ui;
}

describe.skipIf(!ready)("the D-pad on its side, its switches, and Settings › Keyboard (session K, L, M)", () => {
  test("K: landscape, keyboard down — a 160pt column on the hand's side with the chrome; the pty is claimed at fewer columns; gone with the keyboard up", async () => {
    const ui = await openPad({ landscape: true });
    try {
      const p = ui.page;
      await sleep(600);
      expect((await state(ui)).mode).toBe("column");
      expect(await p.evaluate(() => [document.body.dataset.mdpad, document.body.dataset.mdpadSide])).toEqual(["column", "right"]);
      // The pad centered in the column inside the right ear (59), clear of
      // the home indicator (21 + 9).
      const pad = await box(ui, ".m-dpad-face");
      expect([pad.width, Math.round(844 - 59 - 8 - pad.x - pad.width), Math.round(390 - pad.y - pad.height)]).toEqual([144, 0, 30]);
      expect(await p.isVisible(".m-dpad-handle")).toBe(false);
      // The chrome moved into the column: the title, then keyboard · D-pad · ⋯.
      const [title, tools] = await Promise.all([".m-dpad-col-title", ".m-dpad-tools"].map((s) => box(ui, s)));
      expect([Math.round(title.x), Math.round(title.y), title.width, title.height]).toEqual([633, 16, 144, 48]);
      expect([Math.round(tools.x), Math.round(tools.y), tools.width]).toEqual([633, 74, 144]);
      await p.waitForFunction(() => document.querySelector(".m-dpad-col-title")?.getAttribute("aria-label") === "claude in term.hut, waiting on you");
      expect(await p.textContent(".m-dpad-col-title .m-dpad-col-name")).toBe("claude · term.hut");
      const names = await p.$$eval(".m-dpad-tools > button", (bs) => bs.map((b) => [b.getAttribute("aria-label"), b.getAttribute("role"), b.getAttribute("aria-checked")]));
      expect(names).toEqual([["Show keyboard", null, null], ["D-pad", "switch", "true"], ["Session menu", null, null]]);
      for (const sel of [".m-ses-top", ".m-ses-mini", ".m-ses-bar"]) expect(await p.isVisible(sel)).toBe(false);
      // The terminal gets the rest: 7 in from the left ear, 7 short of the column.
      const stack = await box(ui, "#terminal-stack");
      expect([Math.round(stack.x), Math.round(stack.x + stack.width)]).toEqual([66, 618]);
      const colsOn = await cols(ui);
      // Off: the terminal takes the whole width, and the pty its new size.
      await p.evaluate(async () => (await import("/src/mobileDpad.js")).setDpadOn(false));
      await sleep(600);
      const colsOff = await cols(ui);
      expect(colsOff).toBeGreaterThan(colsOn);
      expect(lastResize(ui).cols).toBe(colsOff);
      // On again: the column, and the pty claimed at the fewer columns.
      await p.evaluate(async () => (await import("/src/mobileDpad.js")).setDpadOn(true));
      await sleep(600);
      expect(await cols(ui)).toBe(colsOn);
      expect(lastResize(ui).cols).toBe(colsOn);
      // The left hand: the column on the left, the terminal beside it.
      await setSettings(ui, { "mobile.dpad.hand": "left" });
      await sleep(600);
      const padL = await box(ui, ".m-dpad-face");
      expect(Math.round(padL.x)).toBe(59 + 8);
      expect(Math.round((await box(ui, ".m-dpad-col-title")).x)).toBe(59 + 8);
      const stackL = await box(ui, "#terminal-stack");
      expect([Math.round(stackL.x), Math.round(stackL.x + stackL.width)]).toEqual([59 + 167, 844 - 66]);
      // The keyboard up: no pad, no column.
      await p.evaluate(() => window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up: true, short: true } })));
      expect((await state(ui)).mode).toBe("hidden");
      expect(await p.isVisible(".m-dpad")).toBe(false);
      expect(await p.isVisible(".m-dpad-col")).toBe(false);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up: false, short: false } })));
      expect((await state(ui)).mode).toBe("column");
      // ⋯ in the column: the session's menu, its D-pad item checked.
      await p.click(".m-dpad-more");
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.getAttribute('.m-menu [role="menuitemcheckbox"]', "aria-checked")).toBe("true");
      await p.keyboard.press("Escape");
      await p.waitForSelector('.m-menu[role="menu"]', { state: "detached" }).catch(() => {});
      // Its targets, names, and Reduce Transparency.
      await assertNames(p.locator(".m-ses-layer"));
      await assertTargets(p, ".m-ses-layer");
      await assertReducedTransparency(p, [".m-dpad-col-title", ".m-dpad-tools", ".m-dpad-tools > .m-gc", ".m-dpad-face"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      // The title goes back, as the edge swipe does.
      await p.click(".m-dpad-col-title");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect(await p.evaluate(() => document.body.dataset.mdpad ?? null)).toBe(null);
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("L: the bar's switch beside the keyboard and ⋯'s item agree; with the bar back, the pad stands 14 over it until it's pressed", async () => {
    const ui = await openPad({ settings: { "mobile.dpad": false } });
    try {
      const p = ui.page;
      const sw = ".m-ses-keys > .m-dpad-switch";
      // One glass group on the bar: the D-pad, then the keyboard, 50pt each.
      const order = await p.$$eval(".m-ses-keys > button", (bs) => bs.map((b) => b.getAttribute("aria-label")));
      expect(order).toEqual(["D-pad", "Show keyboard"]);
      const [s1, k1] = await Promise.all([sw, ".m-ses-kbd"].map((s) => box(ui, s)));
      expect([s1.width, s1.height, k1.width, Math.round(k1.x - s1.x), Math.round(390 - k1.x - k1.width)]).toEqual([50, 50, 50, 50, 21]);
      expect(await p.getAttribute(sw, "role")).toBe("switch");
      expect(await p.getAttribute(sw, "aria-checked")).toBe("false");
      expect(await p.isVisible(".m-dpad")).toBe(false);
      // On from the bar: the pad shows, and the top and the bar stay up
      // (session L) — the switch stays under your finger — the pad 14 over the bar.
      await p.click(sw);
      await sleep(500);
      expect(await setting(ui, "mobile.dpad")).toBe(true);
      expect(await p.isVisible(".m-dpad")).toBe(true);
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      expect(await p.isVisible(".m-ses-top")).toBe(true);
      expect(await p.isVisible(".m-ses-mini")).toBe(false);
      expect(await p.getAttribute(sw, "aria-checked")).toBe("true");
      const bar = await box(ui, ".m-ses-pages");
      const pad = await box(ui, ".m-dpad-face");
      expect(Math.round(bar.y - (pad.y + pad.height))).toBe(14);
      expect(Math.round(390 - pad.x - pad.width)).toBe(16);
      // ⋯ says so too: D-pad checked.
      await p.click(".m-ses-more");
      await p.waitForSelector('.m-menu[role="menu"]');
      expect(await p.getAttribute('.m-menu [role="menuitemcheckbox"]', "aria-checked")).toBe("true");
      // Off from ⋯: the bar's switch follows, the pad goes.
      await p.click('.m-menu [role="menuitemcheckbox"]');
      await sleep(400);
      expect(await setting(ui, "mobile.dpad")).toBe(false);
      expect(await p.getAttribute(sw, "aria-checked")).toBe("false");
      expect(await p.isVisible(".m-dpad")).toBe(false);
      // On from ⋯: the top and bar stay up until the first press, then fold.
      await p.click(".m-ses-more");
      await p.waitForSelector('.m-menu[role="menu"]');
      await p.click('.m-menu [role="menuitemcheckbox"]');
      await sleep(500);
      expect(await p.getAttribute(sw, "aria-checked")).toBe("true");
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      expect(await p.isVisible(".m-ses-top")).toBe(true);
      const before = writes(ui).length;
      await tap(ui, await padPoint(ui, ...KEY_AT.down));
      await sleep(500);
      expect(writes(ui).slice(before)).toBe("\x1b[B");
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      const pad2 = await box(ui, ".m-dpad-face");
      expect(Math.round(844 - pad2.y - pad2.height)).toBe(34); // down in the thumb zone
      // The keyboard hides the pad (session L note 4).
      await p.evaluate(() => window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up: true, short: false } })));
      expect(await p.isVisible(".m-dpad")).toBe(false);
      await p.evaluate(() => window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up: false, short: false } })));
      // Names, targets, Reduce Transparency on the bar's group.
      await p.click(".m-ses-mini");
      await sleep(400);
      await assertNames(p.locator(".m-ses-bar"));
      await assertTargets(p, ".m-ses-bar");
      await assertReducedTransparency(p, [".m-ses-keys", ".m-ses-keys > .m-gc"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("M: Settings › Keyboard — Customize keys, then the switch, hand, size, fade and repeat, each changing the pad", async () => {
    const ui = await openKeyboardPage();
    try {
      const p = ui.page;
      expect(await p.textContent(".m-ltitle")).toBe("Keyboard");
      expect(await p.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      expect(await p.isVisible(".m-tabbar")).toBe(false);
      expect(await p.$$eval(".m-kb .m-sset-head", (hs) => hs.map((h) => h.textContent))).toEqual(["Key row", "D-pad"]);
      expect(await p.$$eval(".m-kb .m-srow-title", (hs) => hs.map((h) => h.textContent))).toEqual([
        "Customize keys", "Show D-pad when the keyboard is closed", "Hand", "Size", "Fade when idle", "Repeat when held",
      ]);
      expect(await p.textContent('[data-row="keys"] .m-sval')).toMatch(/^\d+ keys$/);
      expect(await p.textContent('[data-row="size"] .m-srow-meta')).toBe("144 pt");
      expect(await p.textContent('[data-row="fade"] .m-srow-meta')).toBe("To 35% after 4 seconds");
      expect(await p.textContent('[data-row="repeat"] .m-srow-meta')).toBe("After 0.4 s, 12 a second");
      expect(await p.textContent(".m-kb .m-sset-foot")).toBe("The pad hides while the keyboard is open, since the key row has the arrows.");
      const sizes = await p.$$eval('[data-row="size"] [role="radio"]', (bs) => bs.map((b) => [b.textContent, b.getAttribute("aria-label"), b.getAttribute("aria-checked")]));
      expect(sizes).toEqual([["S", "Small, 132 points", "false"], ["M", "Medium, 144 points", "true"], ["L", "Large, 156 points", "false"]]);
      // The preview: 112pt on the right at Medium.
      const prev = await box(ui, ".m-kprev-pad");
      const prevBox = await box(ui, ".m-kprev");
      expect([prev.width, Math.round(prevBox.x + prevBox.width - prev.x - prev.width)]).toEqual([112, 14]);
      // Customize keys: the key row's sheet (mobileKeyEditor.js), on the terminal row.
      await p.click('[data-row="keys"]');
      await p.waitForSelector(".m-sheet.m-keysheet");
      expect(await p.getAttribute('.m-ke-segb[data-kind="terminal"]', "aria-pressed")).toBe("true");
      await p.click('.m-keysheet [aria-label="Cancel"]');
      await p.waitForSelector(".m-sheet.m-keysheet", { state: "detached" });
      // The switch, the hand, the size, the fade, the repeat.
      const sw = '[data-row="dpad"]';
      expect([await p.getAttribute(sw, "role"), await p.getAttribute(sw, "aria-checked")]).toEqual(["switch", "false"]);
      await p.click(sw);
      expect(await p.getAttribute(sw, "aria-checked")).toBe("true");
      expect(await setting(ui, "mobile.dpad")).toBe(true);
      await p.evaluate(() => localStorage.setItem("hut.mobile.dpadSpot", JSON.stringify({ portrait: "high-right", landscape: null })));
      await p.click('[data-row="hand"] [data-value="left"]');
      expect(await setting(ui, "mobile.dpad.hand")).toBe("left");
      expect(await stored(ui, "dpadSpot")).toEqual({ portrait: null, landscape: null });
      await p.click('[data-row="size"] [data-value="small"]');
      expect([await setting(ui, "mobile.dpad.size"), await setting(ui, "mobile.dpad.sizeChosen")]).toEqual(["small", true]);
      expect(await p.textContent('[data-row="size"] .m-srow-meta')).toBe("132 pt");
      expect(await p.getAttribute('[data-row="size"] [data-value="small"]', "aria-checked")).toBe("true");
      const prev2 = await box(ui, ".m-kprev-pad");
      expect([Math.round(prev2.width), Math.round(prev2.x - prevBox.x)]).toEqual([103, 14]);
      await p.click('[data-row="fade"]');
      await p.click('[data-row="repeat"]');
      expect([await setting(ui, "mobile.dpad.fade"), await setting(ui, "mobile.dpad.repeat")]).toEqual([false, false]);
      expect(await p.getAttribute('[data-row="fade"]', "aria-checked")).toBe("false");
      // A live change from elsewhere shows here.
      await setSettings(ui, { "mobile.dpad.fade": true });
      expect(await p.getAttribute('[data-row="fade"]', "aria-checked")).toBe("true");
      // The session: the pad on the left, small, not repeating.
      await p.click(".m-nav .m-back");
      await p.click("#m-tab-now");
      await p.click(".m-tacc");
      await p.waitForSelector(".m-dpad", { state: "attached" });
      await sleep(500);
      const pad = await box(ui, ".m-dpad-face");
      expect([pad.width, Math.round(pad.x)]).toEqual([132, 16]);
      expect((await state(ui)).size).toBe("small");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("M at an AX size: Large until a size is picked; a picked Medium stays Medium on the page and on the pad", async () => {
    const ui = await openKeyboardPage({ ax: "AX3", settings: { "mobile.dpad": true } });
    try {
      const p = ui.page;
      await p.waitForFunction(() => document.querySelector('[data-row="size"] .m-srow-meta')?.textContent === "156 pt");
      expect(await p.getAttribute('[data-row="size"] [data-value="large"]', "aria-checked")).toBe("true");
      expect(await setting(ui, "mobile.dpad.sizeChosen")).toBe(false);
      await p.click('[data-row="size"] [data-value="medium"]');
      expect(await p.textContent('[data-row="size"] .m-srow-meta')).toBe("144 pt");
      expect([await setting(ui, "mobile.dpad.size"), await setting(ui, "mobile.dpad.sizeChosen")]).toEqual(["medium", true]);
      // On the session at the same AX size: Medium, 144.
      await p.click(".m-nav .m-back");
      await p.click("#m-tab-now");
      await p.click(".m-tacc");
      await p.waitForSelector(".m-dpad", { state: "attached" });
      await sleep(500);
      expect(await p.evaluate(() => document.documentElement.dataset.ax)).toBe("AX3");
      expect((await state(ui)).size).toBe("medium");
      expect((await box(ui, ".m-dpad-face")).width).toBe(144);
      // Not picked: Large there.
      await setSettings(ui, { "mobile.dpad.sizeChosen": false });
      await sleep(300);
      expect((await state(ui)).size).toBe("large");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("M's accessibility: one element per row with its name, 44pt targets, contrast in dark and light, Reduce Motion, Increase Contrast", async () => {
    const ui = await openKeyboardPage({ settings: { "mobile.dpad": true } });
    try {
      const p = ui.page;
      await assertNames(p.locator(".m-kb"));
      await assertTargets(p, ".m-kb");
      const snap = await p.locator(".m-kb").ariaSnapshot();
      expect(snap).toContain('switch "Show D-pad when the keyboard is closed" [checked]');
      expect(snap).toContain('radiogroup "Hand"');
      expect(snap).toContain('radio "Medium, 144 points" [checked]');
      expect(snap).toContain('button "Customize keys,');
      expect(await p.getAttribute('[data-row="fade"]', "aria-description")).toBe("To 35% after 4 seconds");
      // Arrows move a radio group's choice.
      await p.focus('[data-row="hand"] [data-value="right"]');
      await p.keyboard.press("ArrowLeft");
      expect(await setting(ui, "mobile.dpad.hand")).toBe("left");
      expect(await p.evaluate(() => document.activeElement?.dataset.value)).toBe("left");
      await assertContrast(p, [".m-kb .m-srow-title", ".m-kb .m-srow-meta", ".m-kb .m-sval", ".m-kb .m-sset-head", ".m-kb .m-sset-foot", ".m-kseg button"]);
      // Reduce Motion: the switch's knob doesn't slide.
      await p.emulateMedia({ reducedMotion: "reduce" });
      expect(await p.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".m-kswitch")).transitionDuration))).toBeLessThan(0.001);
      await p.emulateMedia({ reducedMotion: null });
      // Increase Contrast: the switch's track gets an edge.
      await withIncreaseContrast(p, async () => {
        expect(await p.evaluate(() => getComputedStyle(document.querySelector('[data-row="fade"] .m-kswitch')).boxShadow)).toMatch(/inset/);
      });
      expect(await p.locator(".m-kb").textContent()).not.toMatch(/approve|stop|delete|kill/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
