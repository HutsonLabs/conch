// Pins ui/src/dpad.js: the phone's D-pad as a model (design/iphone/session.html F–M,
// kit.css .dpad). Sizes, hit testing, the bytes, key repeat on an injected clock,
// the idle fade, the snap spots, the flick to tuck and where the pad goes.
// Portrait is 390×844 with 59/34 insets; landscape 844×390 with 59pt ears and a
// 21pt home indicator (session.html .phone.land .home).
import { test, expect } from "bun:test";
import {
  DPAD_SIZES, HIT_SLOP, REPEAT, FADE, BAR_GAP, EDGE_MARGIN, HIGH_RISE, LANDSCAPE_COLUMN, TUCK_TAB, HANDLE,
  geometry, hitTest, padBytes, createRepeat, fadeOpacity, touchPad,
  snapSpots, nearestSpot, tuckOnFlick, placement, defaultSize,
} from "../src/dpad.js";
import { keyBytes } from "../src/keyRow.js";

const PORTRAIT = { width: 390, height: 844 };
const P_INSETS = { top: 59, right: 0, bottom: 34, left: 0 };
const LANDSCAPE = { width: 844, height: 390 };
const L_INSETS = { top: 0, right: 59, bottom: 21, left: 59 };
const MINI = { minimized: true, height: 75 };
const FULL = { minimized: false, height: 75 }; // session.html .s-bar: bottom 25 + 50 tall

// --- sizes and geometry (session F notes 1–3, M note 3) ---

test("three sizes, 132 / 144 / 156pt (session M)", () => {
  expect(DPAD_SIZES).toEqual({ small: 132, medium: 144, large: 156 });
});

test("medium: a 144 circle, 58 Enter, 43 deep wedges, 8pt slop to 51, about 80pt along the arc (session F)", () => {
  const g = geometry("medium");
  expect(g.size).toBe(144);
  expect(g.radius).toBe(72);
  expect(g.enter).toBe(58);
  expect(g.depth).toBe(43);
  expect(g.slop).toBe(8);
  expect(HIT_SLOP).toBe(8);
  expect(g.hitRadius).toBe(80);
  expect(g.target.depth).toBe(51);
  expect(Math.round(g.target.arc)).toBe(79);
  expect(geometry(144)).toEqual(g);
});

test("even Small keeps a 56pt Enter and 44pt arrows; every size's arrow targets are at least 44 (session M)", () => {
  expect(geometry("small").enter).toBeGreaterThanOrEqual(56);
  for (const name of Object.keys(DPAD_SIZES)) {
    const g = geometry(name);
    expect(g.size).toBe(DPAD_SIZES[name]);
    expect(g.depth).toBe((g.size - g.enter) / 2);
    expect(g.target.depth).toBeGreaterThanOrEqual(44);
    expect(g.target.arc).toBeGreaterThanOrEqual(44);
    expect(g.enter).toBeGreaterThanOrEqual(56);
  }
});

test("an unknown size falls back to medium", () => {
  expect(geometry("huge").size).toBe(144);
  expect(geometry(undefined).size).toBe(144);
});

test("Large is the default at the accessibility text sizes, Medium otherwise (session M)", () => {
  expect(defaultSize({ ax: true })).toBe("large");
  expect(defaultSize({ ax: false })).toBe("medium");
  expect(defaultSize()).toBe("medium");
});

// --- hit testing (session F note 3) ---

test("hitTest: pad-local points (origin top-left) go to the wedge they're in, the center is Enter", () => {
  const g = geometry("medium");
  const c = 72;
  expect(hitTest(c, c, g)).toBe("enter");
  expect(hitTest(c, c - 29, g)).toBe("enter"); // on the Enter rim
  expect(hitTest(c, c - 30, g)).toBe("up");
  expect(hitTest(c, 4, g)).toBe("up");
  expect(hitTest(c, 140, g)).toBe("down");
  expect(hitTest(4, c, g)).toBe("left");
  expect(hitTest(140, c, g)).toBe("right");
});

test("hitTest: the 8pt slop past the rim still hits; past rim + 8 is null", () => {
  const g = geometry("medium");
  expect(hitTest(72, -8, g)).toBe("up");
  expect(hitTest(152, 72, g)).toBe("right");
  expect(hitTest(72, -8.5, g)).toBe(null);
  expect(hitTest(152.5, 72, g)).toBe(null);
  expect(hitTest(0, 0, g)).toBe(null); // the box's corner is outside the circle + slop
});

test("hitTest: a touch on a hairline goes to the nearer wedge", () => {
  const g = geometry("medium");
  // Just either side of the up/right diagonal, 50pt out.
  const d = 50 / Math.SQRT2;
  expect(hitTest(72 + d + 0.5, 72 - d + 0.5, g)).toBe("right");
  expect(hitTest(72 + d - 0.5, 72 - d - 0.5, g)).toBe("up");
  // Exactly on it: still a wedge, never null.
  expect(["up", "right"]).toContain(hitTest(72 + d, 72 - d, g));
});

test("hitTest: no dead spots — every point within rim + 8 hits something, at every size", () => {
  for (const name of Object.keys(DPAD_SIZES)) {
    const g = geometry(name);
    const r = g.radius;
    for (let y = -8; y <= g.size + 8; y += 1) {
      for (let x = -8; x <= g.size + 8; x += 1) {
        const inside = Math.hypot(x - r, y - r) <= g.hitRadius;
        const hit = hitTest(x, y, g);
        if (inside) expect(hit).not.toBe(null);
        else expect(hit).toBe(null);
      }
    }
  }
});

// --- bytes (session G note 3) ---

test("padBytes: arrows go through keyRow's keyBytes, CSI normally and SS3 under DECCKM", () => {
  expect(padBytes("down")).toBe("\x1b[B");
  expect(padBytes("down", { appCursor: true })).toBe("\x1bOB");
  expect(padBytes("up")).toBe("\x1b[A");
  expect(padBytes("right")).toBe("\x1b[C");
  expect(padBytes("left")).toBe("\x1b[D");
  expect(padBytes("up", { appCursor: true })).toBe("\x1bOA");
  for (const k of ["up", "down", "left", "right", "enter"]) {
    expect(padBytes(k, { appCursor: true })).toBe(keyBytes(k, { appCursor: true }));
  }
});

test("padBytes: Enter is a carriage return; sticky ctrl and alt never apply", () => {
  expect(padBytes("enter")).toBe("\r");
  expect(padBytes("enter", { ctrl: true, alt: true })).toBe("\r");
  expect(padBytes("down", { ctrl: true, alt: true, shift: true })).toBe("\x1b[B");
  expect(padBytes(null)).toBe("");
  expect(padBytes("esc")).toBe("");
});

// --- key repeat (session G note 2) ---

function clock() {
  let t = 0;
  return { now: () => t, set: (v) => { t = v; } };
}

test("repeat timing: 400ms then every 83ms (12 a second)", () => {
  expect(REPEAT).toEqual({ delay: 400, interval: 83 });
});

test("a press sends at once; the first repeat after 400ms, then one every 83ms until up", () => {
  const c = clock();
  const r = createRepeat({ now: c.now });
  expect(r.down("down")).toEqual(["down"]);
  expect(r.nextAt()).toBe(400);
  c.set(399);
  expect(r.tick()).toEqual([]);
  c.set(400);
  expect(r.tick()).toEqual(["down"]);
  expect(r.nextAt()).toBe(483);
  c.set(482);
  expect(r.tick()).toEqual([]);
  c.set(483);
  expect(r.tick()).toEqual(["down"]);
  c.set(566 + 83 * 2); // a late tick catches up on every repeat that came due
  expect(r.tick()).toEqual(["down", "down", "down"]);
  expect(r.up()).toEqual([]);
  c.set(5000);
  expect(r.tick()).toEqual([]);
  expect(r.nextAt()).toBe(null);
});

test("sliding onto another wedge changes the direction without lifting (a fresh press of that wedge)", () => {
  const c = clock();
  const r = createRepeat({ now: c.now });
  r.down("down");
  c.set(450);
  expect(r.tick()).toEqual(["down"]);
  expect(r.move("down")).toEqual([]); // same wedge: nothing new
  expect(r.move("up")).toEqual(["up"]);
  expect(r.key()).toBe("up");
  expect(r.nextAt()).toBe(850);
  c.set(850);
  expect(r.tick()).toEqual(["up"]);
});

test("sliding off the pad stops the repeat, and sliding back on doesn't restart it", () => {
  const c = clock();
  const r = createRepeat({ now: c.now });
  r.down("left");
  expect(r.move(null)).toEqual([]);
  expect(r.key()).toBe(null);
  c.set(2000);
  expect(r.tick()).toEqual([]);
  expect(r.move("left")).toEqual([]);
  expect(r.tick()).toEqual([]);
});

test("Enter sends once and never repeats; sliding onto the center stops without sending", () => {
  const c = clock();
  const r = createRepeat({ now: c.now });
  expect(r.down("enter")).toEqual(["enter"]);
  expect(r.nextAt()).toBe(null);
  c.set(2000);
  expect(r.tick()).toEqual([]);
  r.up();
  c.set(0);
  r.down("down");
  expect(r.move("enter")).toEqual([]);
  c.set(2000);
  expect(r.tick()).toEqual([]);
});

test("repeat off: a press still sends once, a hold never repeats", () => {
  const c = clock();
  const r = createRepeat({ now: c.now, enabled: false });
  expect(r.down("down")).toEqual(["down"]);
  expect(r.nextAt()).toBe(null);
  c.set(5000);
  expect(r.tick()).toEqual([]);
  expect(r.move("up")).toEqual(["up"]);
  c.set(9000);
  expect(r.tick()).toEqual([]);
});

test("no haptics (Q31): the repeat hands back key names only", () => {
  const c = clock();
  const r = createRepeat({ now: c.now });
  const out = [...r.down("down"), ...(c.set(400), r.tick()), ...r.move("up"), ...r.up()];
  for (const k of out) expect(typeof k).toBe("string");
  expect(out.every((k) => ["up", "down", "left", "right", "enter"].includes(k))).toBe(true);
  expect(Object.keys(r).some((k) => /haptic/i.test(k))).toBe(false);
});

test("an unknown key is never pressed", () => {
  const r = createRepeat({ now: () => 0 });
  expect(r.down(null)).toEqual([]);
  expect(r.down("esc")).toEqual([]);
});

// --- fade (session I) ---

test("fade: to 35% after 4 seconds idle", () => {
  expect(FADE).toEqual({ afterMs: 4000, opacity: 0.35 });
  expect(fadeOpacity({ idleMs: 0, fade: true })).toBe(1);
  expect(fadeOpacity({ idleMs: 3999, fade: true })).toBe(1);
  expect(fadeOpacity({ idleMs: 4000, fade: true })).toBe(0.35);
  expect(fadeOpacity({ idleMs: 60000, fade: true })).toBe(0.35);
});

test("never faded under VoiceOver, Increase Contrast or Reduce Transparency, or with fade off (session I note 3)", () => {
  const idle = { idleMs: 10000, fade: true };
  expect(fadeOpacity({ ...idle, voiceOver: true })).toBe(1);
  expect(fadeOpacity({ ...idle, increaseContrast: true })).toBe(1);
  expect(fadeOpacity({ ...idle, reduceTransparency: true })).toBe(1);
  expect(fadeOpacity({ ...idle, fade: false })).toBe(1);
});

test("a faded pad's first touch still sends its key, and wakes it (Q26)", () => {
  expect(touchPad("down", { faded: true })).toEqual({ send: "down", opacity: 1, idleMs: 0 });
  expect(touchPad("enter", { faded: true })).toEqual({ send: "enter", opacity: 1, idleMs: 0 });
  expect(touchPad("down", { faded: false })).toEqual({ send: "down", opacity: 1, idleMs: 0 });
  expect(touchPad(null, { faded: true })).toEqual({ send: null, opacity: 1, idleMs: 0 });
  // And the repeat doesn't know about fading: the press after an idle sends at once.
  const r = createRepeat({ now: () => 99999 });
  expect(r.down(touchPad("up", { faded: true }).send)).toEqual(["up"]);
});

// --- snap spots (session H, L) ---

test("the layout numbers: 14pt above the bar, 16pt from the edge, the high pair 284pt up, a 160pt column", () => {
  expect(BAR_GAP).toBe(14);
  expect(EDGE_MARGIN).toBe(16);
  expect(HIGH_RISE).toBe(284);
  expect(LANDSCAPE_COLUMN).toBe(160);
});

test("portrait, bar minimised: the four spots of session H (16pt in; bottoms 34 and 318)", () => {
  const s = snapSpots(PORTRAIT, P_INSETS, "medium", MINI);
  expect(s.map((p) => p.id)).toEqual(["low-left", "low-right", "high-left", "high-right"]);
  const by = Object.fromEntries(s.map((p) => [p.id, p]));
  // left/top of the pad in the viewport; bottom = 844 - top - 144.
  expect(by["low-left"]).toMatchObject({ x: 16, y: 844 - 34 - 144, size: 144 });
  expect(by["low-right"]).toMatchObject({ x: 390 - 16 - 144, y: 666 });
  expect(by["high-left"]).toMatchObject({ x: 16, y: 844 - 318 - 144 });
  expect(by["high-right"]).toMatchObject({ x: 230, y: 382 });
  expect(by["low-right"]).toMatchObject({ cx: 302, cy: 738 });
});

test("portrait, full bar: the pad stands 14pt above it (session L)", () => {
  const s = snapSpots(PORTRAIT, P_INSETS, "medium", FULL);
  const lowRight = s.find((p) => p.id === "low-right");
  expect(844 - (lowRight.y + 144)).toBe(75 + 14);
  // The high pair is a grip, not a bar position: it stays put.
  expect(s.find((p) => p.id === "high-right").y).toBe(382);
});

test("left hand mirrors right's low spot (Q27)", () => {
  for (const [vp, ins] of [[PORTRAIT, P_INSETS], [LANDSCAPE, L_INSETS]]) {
    for (const size of ["small", "medium", "large"]) {
      const s = Object.fromEntries(snapSpots(vp, ins, size, MINI).map((p) => [p.id, p]));
      const g = geometry(size);
      expect(s["low-left"].y).toBe(s["low-right"].y);
      expect(s["low-left"].x - ins.left).toBe(vp.width - ins.right - (s["low-right"].x + g.size));
      expect(s["high-left"].x - ins.left).toBe(vp.width - ins.right - (s["high-right"].x + g.size));
    }
  }
});

test("every spot sits inside the safe areas, portrait and landscape, at every size and bar state", () => {
  for (const [vp, ins] of [[PORTRAIT, P_INSETS], [LANDSCAPE, L_INSETS]]) {
    for (const size of ["small", "medium", "large"]) {
      for (const bar of [MINI, FULL]) {
        const g = geometry(size);
        for (const p of snapSpots(vp, ins, size, bar)) {
          expect(p.x).toBeGreaterThanOrEqual(ins.left);
          expect(p.y).toBeGreaterThanOrEqual(ins.top);
          expect(p.x + g.size).toBeLessThanOrEqual(vp.width - ins.right);
          expect(p.y + g.size).toBeLessThanOrEqual(vp.height - ins.bottom);
          if (!bar.minimized) expect(p.y + g.size).toBeLessThanOrEqual(vp.height - bar.height - BAR_GAP);
        }
      }
    }
  }
});

test("landscape: the ears are kept (59pt + 16), and the high pair is clamped below the top", () => {
  const by = Object.fromEntries(snapSpots(LANDSCAPE, L_INSETS, "medium", MINI).map((p) => [p.id, p]));
  expect(by["low-left"]).toMatchObject({ x: 59 + 16, y: 390 - 21 - 144 });
  expect(by["low-right"]).toMatchObject({ x: 844 - 59 - 16 - 144, y: 225 });
  expect(by["high-left"].y).toBe(16);
  expect(by["high-right"].y).toBe(16);
});

test("nearestSpot: the spot whose center is nearest the pad's center", () => {
  const s = snapSpots(PORTRAIT, P_INSETS, "medium", MINI);
  // Session H: dragged to left 36, bottom 64 (center 108, 844-64-72) → low left.
  expect(nearestSpot({ x: 108, y: 708 }, s).id).toBe("low-left");
  expect(nearestSpot({ x: 300, y: 740 }, s).id).toBe("low-right");
  expect(nearestSpot({ x: 80, y: 420 }, s).id).toBe("high-left");
  expect(nearestSpot({ x: 380, y: 100 }, s).id).toBe("high-right");
  expect(nearestSpot({ x: 0, y: 0 }, [])).toBe(null);
});

// --- tucking (session H note 4, J) ---

test("the tuck tab: 26pt drawn, 44 × 64 to hit (session J)", () => {
  expect(TUCK_TAB).toEqual({ drawn: 26, hitWidth: 44, height: 64 });
});

test("tuckOnFlick: a fast sideways flick toward the near edge tucks it to that edge", () => {
  expect(tuckOnFlick({ x: 900, y: 50 }, { x: 300, y: 700 }, PORTRAIT)).toBe("right");
  expect(tuckOnFlick({ x: -900, y: 0 }, { x: 90, y: 700 }, PORTRAIT)).toBe("left");
});

test("tuckOnFlick: a slow drag, a vertical flick, or a flick away from the near edge doesn't tuck", () => {
  expect(tuckOnFlick({ x: 300, y: 0 }, { x: 300, y: 700 }, PORTRAIT)).toBe(null);
  expect(tuckOnFlick({ x: 600, y: 1200 }, { x: 300, y: 700 }, PORTRAIT)).toBe(null);
  expect(tuckOnFlick({ x: -900, y: 0 }, { x: 300, y: 700 }, PORTRAIT)).toBe(null);
  expect(tuckOnFlick({ x: 0, y: 0 }, { x: 300, y: 700 }, PORTRAIT)).toBe(null);
  expect(tuckOnFlick({ x: 500, y: 0 }, { x: 300, y: 700 }, PORTRAIT)).toBe("right"); // the threshold
  expect(tuckOnFlick({ x: 499, y: 0 }, { x: 300, y: 700 }, PORTRAIT)).toBe(null);
});

// --- placement (session F, H, J, K, L) ---

const base = {
  orientation: "portrait", hand: "right", keyboardUp: false, barMinimized: true, spot: null, tucked: null,
  viewport: PORTRAIT, insets: P_INSETS, size: "medium", barHeight: 75,
};

test("portrait, right hand, bar minimised: floats at session F's spot (right 16, bottom 34), grabber over it", () => {
  const p = placement(base);
  expect(p.mode).toBe("float");
  expect(p.spot).toBe("low-right");
  expect(p.pad).toEqual({ x: 230, y: 666, size: 144 });
  // Session F: .dpad-handle left 302 (its center), top 644.
  expect(HANDLE).toEqual({ width: 44, height: 16, hit: 44, gap: 6 });
  expect(p.handle).toEqual({ cx: 302, y: 644, width: 44, height: 16 });
});

test("portrait, left hand: the mirrored low spot (session I: left 16, bottom 34, grabber at 88)", () => {
  const p = placement({ ...base, hand: "left" });
  expect(p.spot).toBe("low-left");
  expect(p.pad).toEqual({ x: 16, y: 666, size: 144 });
  expect(p.handle.cx).toBe(88);
  expect(p.handle.y).toBe(644);
});

test("portrait, full bar: 14pt above it (session L: grabber top 609 - 22)", () => {
  const p = placement({ ...base, barMinimized: false });
  expect(p.pad.y + 144).toBe(844 - 75 - 14);
  expect(p.handle.y).toBe(p.pad.y - 22);
});

test("a remembered spot is used; an unknown one falls back to the hand's", () => {
  expect(placement({ ...base, spot: "high-left" }).pad).toEqual({ x: 16, y: 382, size: 144 });
  expect(placement({ ...base, spot: "nowhere" }).spot).toBe("low-right");
});

test("the keyboard hides the pad (session L note 4), in both orientations and even when tucked", () => {
  expect(placement({ ...base, keyboardUp: true })).toEqual({ mode: "hidden" });
  expect(placement({ ...base, keyboardUp: true, tucked: "right" })).toEqual({ mode: "hidden" });
  expect(placement({ ...base, orientation: "landscape", viewport: LANDSCAPE, insets: L_INSETS, keyboardUp: true }))
    .toEqual({ mode: "hidden" });
});

test("tucked: a tab on that edge, 26 drawn and 44 × 64 to hit (session J: right edge, top 640)", () => {
  const p = placement({ ...base, tucked: "right" });
  expect(p.mode).toBe("tucked");
  expect(p.side).toBe("right");
  expect(p.tab).toEqual({ x: 390 - 26, y: 640, width: 26, height: 64, hit: { x: 390 - 44, y: 640, width: 44, height: 64 } });
  const l = placement({ ...base, tucked: "left" });
  expect(l.tab).toEqual({ x: 0, y: 640, width: 26, height: 64, hit: { x: 0, y: 640, width: 44, height: 64 } });
});

test("landscape, keyboard down: a 160pt column on the hand's side, inside the ear (session K: right 67, bottom 30)", () => {
  const land = { ...base, orientation: "landscape", viewport: LANDSCAPE, insets: L_INSETS };
  const p = placement(land);
  expect(p.mode).toBe("column");
  expect(p.side).toBe("right");
  expect(p.column).toEqual({ x: 844 - 59 - 160, width: 160 });
  expect(p.pad).toEqual({ x: 844 - 67 - 144, y: 390 - 30 - 144, size: 144 });
  const l = placement({ ...land, hand: "left" });
  expect(l.side).toBe("left");
  expect(l.column).toEqual({ x: 59, width: 160 });
  expect(l.pad).toEqual({ x: 67, y: 216, size: 144 });
  // Large still fits the column.
  const big = placement({ ...land, size: "large" });
  expect(big.pad.x).toBeGreaterThanOrEqual(big.column.x);
  expect(big.pad.x + big.pad.size).toBeLessThanOrEqual(big.column.x + 160);
});

test("landscape, tucked: no column (the terminal gets every column), a tab inside the ear", () => {
  const p = placement({ ...base, orientation: "landscape", viewport: LANDSCAPE, insets: L_INSETS, tucked: "right" });
  expect(p.mode).toBe("tucked");
  expect(p.tab.x + p.tab.width).toBe(844 - 59);
});
