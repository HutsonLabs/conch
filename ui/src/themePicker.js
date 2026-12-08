// The theme picker's logic (Settings › Appearance), kept out of the DOM so it
// is unit-tested (ui/test/themePicker.test.js):
//
//   * themeFamily — a color family for every theme, computed from its colors
//     rather than hand-labelled over 1,250 Gogh themes: the background's hue
//     in OKLCH when the background is tinted, else the foreground's (Gruvbox's
//     grey base under cream text reads brown), else neutral;
//   * filterThemes — the quick search (name, as you type) and the Light/Dark
//     and family chips, ANDed;
//   * previewGate — when a hover may preview a theme. A preview only after
//     the pointer has rested on one card (DWELL ms) and never while the grid
//     scrolls or just after (SCROLL_QUIET ms), so scrolling a long list with
//     the pointer over it no longer re-themes the app card by card.
import { oklch } from "./themes.js";

/// The families, in chip order. `swatch` is the chip's dot.
export const FAMILIES = [
  { id: "neutral", label: "Neutral", swatch: "#8a8a8a" },
  { id: "blue", label: "Blue", swatch: "#4f86d9" },
  { id: "purple", label: "Purple", swatch: "#9a6fd6" },
  { id: "red", label: "Red & pink", swatch: "#d95f7a" },
  { id: "orange", label: "Orange & yellow", swatch: "#e0a040" },
  { id: "brown", label: "Brown & beige", swatch: "#9c7a54" },
  { id: "green", label: "Green", swatch: "#4fa86a" },
];

// A background at or above this OKLCH chroma is tinted (One Dark's #1e2127
// is 0.012, Monokai Pro's #2d2a2e 0.008); a foreground needs more to speak
// for a neutral background (Gruvbox's cream is 0.057, Dracula's white 0.008).
export const BG_TINT = 0.012;
export const FG_TINT = 0.035;
// A warm hue this desaturated is brown or beige, not orange or yellow.
const BROWN_MAX_CHROMA = 0.06;

/// An OKLCH hue (degrees) and chroma → a family id.
export function hueFamily(h, c) {
  if (h >= 345 || h < 30) return "red";
  if (h < 110) return c < BROWN_MAX_CHROMA ? "brown" : "orange";
  if (h < 170) return "green";
  if (h < 275) return "blue"; // cyan and teal go with blue
  return "purple";
}

/// A theme source → its family id.
export function themeFamily(src) {
  const [, bc, bh] = oklch(src.background);
  if (bc >= BG_TINT) return hueFamily(bh, bc);
  const [, fc, fh] = oklch(src.foreground);
  if (fc >= FG_TINT) return hueFamily(fh, fc);
  return "neutral";
}

const families = new WeakMap(); // source -> family, computed once per source
export const familyOf = (src) => {
  let f = families.get(src);
  if (!f) families.set(src, (f = themeFamily(src)));
  return f;
};

/// Whether `src` passes the search and chips: `query` is a case-insensitive
/// substring of the name (or of its words with the separators dropped, so
/// "gruvboxdark" and "gruvbox dark" both find "Gruvbox Dark"), `variant` is
/// "all" | "light" | "dark", `family` a family id or "all".
export function themeMatches(src, { query = "", variant = "all", family = "all" } = {}) {
  if (variant !== "all" && src.variant !== variant) return false;
  if (family !== "all" && familyOf(src) !== family) return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const name = src.name.toLowerCase();
  if (name.includes(q)) return true;
  const squash = (s) => s.replace(/[^a-z0-9]+/g, "");
  return squash(q).length > 0 && squash(name).includes(squash(q));
}

export const filterThemes = (sources, filter) => sources.filter((s) => themeMatches(s, filter));

/// "1,251 themes", "12 of 1,251 themes", "1 of 1,251 themes".
export function countLabel(shown, total) {
  const n = (x) => x.toLocaleString("en-US");
  const noun = total === 1 ? "theme" : "themes";
  return shown === total ? `${n(total)} ${noun}` : `${n(shown)} of ${n(total)} ${noun}`;
}

export const DWELL = 300;
export const SCROLL_QUIET = 250;

/// When a hover may preview. Feed it the grid's events; it calls
/// `preview(id)` once the pointer has rested on a card for `dwell` ms with
/// no scroll in the last `quiet` ms, and `restore()` when the pointer leaves.
///
///   hover(id)  — the pointer moved onto (or within) a card; null = a gap
///   scroll()   — wheel, scroll or touch-move: cancels a pending preview, and
///                hovers that follow within `quiet` ms don't count (the
///                cards slide under a still pointer; that is not a choice)
///   leave()    — the pointer left the grid: cancel, and put the kept back
///   cancel()   — drop anything pending (a click kept a theme; the modal shut)
export function previewGate({ preview, restore, dwell = DWELL, quiet = SCROLL_QUIET,
  now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null, target = null, scrolledAt = -Infinity;
  const stop = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };
  const arm = (wait) => {
    stop();
    timer = setTimer(() => {
      timer = null;
      // Scrolled while waiting (a wheel that didn't move the pointer)? Wait on.
      const since = now() - scrolledAt;
      if (since < quiet) return arm(Math.max(dwell, quiet - since));
      if (target != null) preview(target);
    }, wait);
  };
  return {
    hover(id) {
      if (id === target && timer != null) return; // same card, already waiting
      target = id ?? null;
      if (target == null) return stop();
      arm(Math.max(dwell, quiet - (now() - scrolledAt)));
    },
    scroll() {
      scrolledAt = now();
      stop();
      target = null; // what is under the pointer now is an accident
    },
    leave() {
      stop();
      target = null;
      restore();
    },
    cancel() {
      stop();
      target = null;
    },
    get pending() {
      return timer != null;
    },
  };
}
