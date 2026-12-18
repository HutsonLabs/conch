// The phone's D-pad as a model: no DOM. Four arrow wedges round a center Enter on
// one circle that floats over the terminal with the keyboard down (design/iphone/
// session.html F–M, kit.css .dpad). This module gives the sizes, hit testing, the
// bytes each key sends, key repeat on an injected clock, the idle fade, the snap
// spots, the flick that tucks it to an edge and where it goes in each state.
// mobileDpad.js draws it. The pad only sends keys: it never approves, stops or
// deletes an agent. No haptics (Q31).
import { keyBytes } from "./keyRow.js";

/// The pad's diameter per size setting (`mobile.dpad.size`, session M).
export const DPAD_SIZES = { small: 132, medium: 144, large: 156 };
/// The center Enter's diameter per size: 58 at medium (session F), at least 56 at
/// small (session M). Large's 60 is ours: the mockup doesn't draw it.
const ENTER = { small: 56, medium: 58, large: 60 };
/// A wedge's hit area runs this far past the rim (session F note 3: 43 + 8 = 51).
export const HIT_SLOP = 8;
/// Hold to repeat: the first repeat after 400ms, then every 83ms (12 a second).
export const REPEAT = { delay: 400, interval: 83 };
/// Untouched for 4 seconds, the pad and its grabber ease to 35% (session I).
export const FADE = { afterMs: 4000, opacity: 0.35 };
/// With the full bar showing, the pad stands this far above it (session L note 2).
export const BAR_GAP = 14;
/// The pad's distance from the safe area's side (session F, H: right/left 16).
export const EDGE_MARGIN = 16;
/// The high pair sits this far above the low pair's minimised-bar spot
/// (session H: bottoms 34 and 318).
export const HIGH_RISE = 284;
/// Landscape with the keyboard down: the pad's own column (session K).
export const LANDSCAPE_COLUMN = 160;
/// The pad's bottom above the landscape home indicator (session K: bottom 30 over 21).
const COLUMN_BOTTOM_GAP = 9;
/// The tucked pad: a 26pt half capsule, 44pt in from the edge and 64 tall to hit (session J).
export const TUCK_TAB = { drawn: 26, hitWidth: 44, height: 64 };
/// The grabber over the pad: 44 × 16 drawn, 44 to hit, 6pt above the pad (session F:
/// top 644 over a pad at 666).
export const HANDLE = { width: 44, height: 16, hit: 44, gap: 6 };
/// A flick faster than this (pt/s), mostly sideways, toward the near edge tucks the pad.
const FLICK_SPEED = 500;
/// Session J's tab top 640 over session F's pad at 666.
const TAB_ABOVE_PAD = 26;

const KEYS = ["up", "down", "left", "right", "enter"];
const isKey = (k) => KEYS.includes(k);

function sizeName(size) {
  if (typeof size === "number") return Object.keys(DPAD_SIZES).find((k) => DPAD_SIZES[k] === size) ?? "medium";
  return size in DPAD_SIZES ? size : "medium";
}

/// The pad's measurements at a size ("small" | "medium" | "large", or its pt).
/// `target` is an arrow's hit area: its depth with the slop, and its length along
/// the arc at the wedge's mid radius.
export function geometry(size) {
  const name = sizeName(size);
  const d = DPAD_SIZES[name];
  const enter = ENTER[name];
  const radius = d / 2;
  const depth = (d - enter) / 2;
  const mid = (enter / 2 + radius) / 2;
  return {
    size: d,
    radius,
    enter,
    depth,
    slop: HIT_SLOP,
    hitRadius: radius + HIT_SLOP,
    target: { depth: depth + HIT_SLOP, arc: (Math.PI / 2) * mid },
  };
}

/// Large at the accessibility text sizes (session M note 3), Medium otherwise.
export function defaultSize({ ax = false } = {}) {
  return ax ? "large" : "medium";
}

/// Which key a touch at pad-local (x, y) (origin the pad's top-left) presses.
/// Within Enter's circle it's Enter; out to rim + 8 it's the wedge whose axis the
/// touch is nearest, so a hairline goes to the nearer wedge and nothing is dead
/// (exactly on a diagonal goes to up or down). Past rim + 8: null.
export function hitTest(x, y, geom) {
  const dx = x - geom.radius;
  const dy = y - geom.radius;
  const r = Math.hypot(dx, dy);
  if (r > geom.hitRadius) return null;
  if (r <= geom.enter / 2) return "enter";
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? "right" : "left";
  return dy > 0 ? "down" : "up";
}

/// The bytes a pad key sends, through keyRow.js `keyBytes` like the key row:
/// ↓ is ESC [ B, or ESC O B under DECCKM; Enter is CR. Sticky ctrl and alt never
/// apply (session G note 3): only `appCursor` is read.
export function padBytes(key, { appCursor = false } = {}) {
  if (!isKey(key)) return "";
  return keyBytes(key, { appCursor });
}

/// Hold to repeat, on an injected clock. Every call returns the keys to send now
/// (key names; nothing else, no haptics).
/// - `down(key)`: sends at once; an arrow then repeats after `delay`, then every
///   `interval`, until `up()`. Enter sends once and never repeats.
/// - `move(key)`: the finger slid. Onto another arrow: a fresh press of it (sent at
///   once, the delay starts again). Off the pad (null) or onto Enter: the repeat
///   stops and nothing more goes out until the next `down`.
/// - `tick()`: the repeats due by `now()` (a late tick catches up).
/// - `nextAt()`: when the next repeat is due, or null; `key()`: the held arrow.
export function createRepeat({ delay = REPEAT.delay, interval = REPEAT.interval, enabled = true, now = Date.now } = {}) {
  let held = null; // the key being held
  let live = false; // still on the pad since the last down
  let next = null;

  const press = (key) => {
    held = key;
    next = enabled && key !== "enter" ? now() + delay : null;
    return [key];
  };

  return {
    down(key) {
      if (!isKey(key)) {
        held = null;
        live = false;
        next = null;
        return [];
      }
      live = true;
      return press(key);
    },
    move(key) {
      if (!live || key === held) return [];
      if (!isKey(key) || key === "enter") {
        held = null;
        live = false;
        next = null;
        return [];
      }
      return press(key);
    },
    up() {
      held = null;
      live = false;
      next = null;
      return [];
    },
    tick() {
      const out = [];
      if (next == null) return out;
      const t = now();
      while (next <= t) {
        out.push(held);
        next += interval;
      }
      return out;
    },
    nextAt: () => next,
    key: () => held,
  };
}

/// The pad's opacity: 1, or 0.35 once it's been untouched for 4 seconds. Never
/// faded under VoiceOver, Increase Contrast or Reduce Transparency, or with
/// `mobile.dpad.fade` off (session I note 3).
export function fadeOpacity({ idleMs = 0, fade = true, voiceOver = false, increaseContrast = false, reduceTransparency = false } = {}) {
  if (!fade || voiceOver || increaseContrast || reduceTransparency) return 1;
  return idleMs >= FADE.afterMs ? FADE.opacity : 1;
}

/// A touch on the pad, faded or not: it wakes the pad and sends its key. A faded
/// pad isn't a disabled one (Q26, session I note 1).
export function touchPad(key, { faded = false } = {}) {
  void faded;
  return { send: isKey(key) ? key : null, opacity: 1, idleMs: 0 };
}

/// The four places the pad lands, in viewport points: low left, low right (the
/// thumb zone) and a higher pair, inside the safe areas. `bar` is
/// `{ minimized, height }`, height being the full bar's top above the screen's
/// bottom edge. With the full bar the low pair stands 14pt above it; minimised,
/// it sits on the home indicator's inset (session L note 2). The left spots mirror
/// the right ones (Q27). Each spot: `{ id, x, y, size, cx, cy }` (x, y top-left).
export function snapSpots(viewport, insets, size, bar = { minimized: true, height: 0 }) {
  const d = geometry(size).size;
  const top = insets.top ?? 0;
  const bottom = insets.bottom ?? 0;
  const left = (insets.left ?? 0) + EDGE_MARGIN;
  const right = viewport.width - (insets.right ?? 0) - EDGE_MARGIN - d;
  const lowBottom = bar && !bar.minimized ? Math.max(bottom, (bar.height ?? 0) + BAR_GAP) : bottom;
  const lowY = viewport.height - lowBottom - d;
  const highY = Math.min(lowY, Math.max(top + EDGE_MARGIN, viewport.height - (bottom + HIGH_RISE) - d));
  const spot = (id, x, y) => ({ id, x, y, size: d, cx: x + d / 2, cy: y + d / 2 });
  return [spot("low-left", left, lowY), spot("low-right", right, lowY), spot("high-left", left, highY), spot("high-right", right, highY)];
}

/// The spot whose center is nearest `point` (the pad's center when let go).
export function nearestSpot(point, spots) {
  let best = null;
  let bestD = Infinity;
  for (const s of spots) {
    const dist = Math.hypot(point.x - s.cx, point.y - s.cy);
    if (dist < bestD) {
      best = s;
      bestD = dist;
    }
  }
  return best;
}

/// A flick when the pad is let go: "left" or "right" to tuck it to that edge, or
/// null to snap. It tucks when the flick is at least 500 pt/s, more sideways than
/// up or down, and toward the edge of the half the pad is in.
export function tuckOnFlick(velocity, point, viewport) {
  const vx = velocity.x ?? 0;
  const vy = velocity.y ?? 0;
  if (Math.abs(vx) < FLICK_SPEED || Math.abs(vx) <= Math.abs(vy)) return null;
  const side = vx > 0 ? "right" : "left";
  const near = point.x >= viewport.width / 2 ? "right" : "left";
  return side === near ? side : null;
}

/// Where the pad goes. `{ mode: "hidden" }` while the keyboard is up (session L
/// note 4). Tucked (`tucked` "left" | "right"): `{ mode: "tucked", side, tab }`,
/// the tab on that safe-area edge. Landscape: `{ mode: "column", side, column,
/// pad }`, a 160pt column on the hand's side inside the ear, the pad centered in
/// it (session K). Portrait: `{ mode: "float", spot, pad, handle }` at the
/// remembered spot or the hand's low one.
/// Also takes `viewport`, `insets`, `size` and `barHeight` (the full bar's top
/// above the screen's bottom).
export function placement({
  orientation = "portrait", hand = "right", keyboardUp = false, barMinimized = true, spot = null, tucked = null,
  viewport, insets = {}, size = "medium", barHeight = 0,
} = {}) {
  if (keyboardUp) return { mode: "hidden" };
  const g = geometry(size);
  const side = hand === "left" ? "left" : "right";
  const inL = insets.left ?? 0;
  const inR = insets.right ?? 0;

  let pad;
  let out;
  if (orientation === "landscape") {
    const cx = side === "right" ? viewport.width - inR - LANDSCAPE_COLUMN : inL;
    const column = { x: cx, width: LANDSCAPE_COLUMN };
    pad = { x: cx + (LANDSCAPE_COLUMN - g.size) / 2, y: viewport.height - (insets.bottom ?? 0) - COLUMN_BOTTOM_GAP - g.size, size: g.size };
    out = { mode: "column", side, column, pad };
  } else {
    const spots = snapSpots(viewport, insets, size, { minimized: barMinimized, height: barHeight });
    const at = spots.find((s) => s.id === spot) ?? spots.find((s) => s.id === `low-${side}`);
    pad = { x: at.x, y: at.y, size: g.size };
    out = {
      mode: "float",
      spot: at.id,
      pad,
      handle: { cx: at.cx, y: at.y - HANDLE.gap - HANDLE.height, width: HANDLE.width, height: HANDLE.height },
    };
  }

  if (tucked === "left" || tucked === "right") {
    const y = pad.y - TAB_ABOVE_PAD;
    const edge = tucked === "right" ? viewport.width - inR : inL;
    const x = tucked === "right" ? edge - TUCK_TAB.drawn : edge;
    const hx = tucked === "right" ? edge - TUCK_TAB.hitWidth : edge;
    return {
      mode: "tucked",
      side: tucked,
      tab: { x, y, width: TUCK_TAB.drawn, height: TUCK_TAB.height, hit: { x: hx, y, width: TUCK_TAB.hitWidth, height: TUCK_TAB.height } },
    };
  }
  return out;
}
