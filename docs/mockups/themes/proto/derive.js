// Prototype of the Gogh-based themes.js (docs/mockups/themes/plan.md): one
// function turns a 19-color source — Gogh's color_01…16, background,
// foreground, cursor — into the app's full token set. The palette slots are
// derived here; every semantic and glass token is then made by the shipped
// makeTheme (ui/src/themes.js), so the washes and the glass are exactly the
// app's own recipes. Added on top: --ansi-0…15 (xterm takes these verbatim)
// and --accent / --magenta, split so the accent never recolors keywords.
import { makeTheme, rgbToHsl, hexToRgb } from "../../../../ui/src/themes.js";

const hex = (s) => { const { r, g, b } = hexToRgb(s); return [r, g, b]; };
const toHex = (c) => "#" + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("");
const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gam = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
function toLab(c) {
  const [r, g, b] = c.map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromLab([L, A, B]) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3, m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3,
    s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gam);
}
export const mix = (a, b, t) => { const x = toLab(hex(a)), y = toLab(hex(b)); return toHex(fromLab(x.map((v, i) => v + (y[i] - v) * t))); };
const shade = (a, dL) => { const x = toLab(hex(a)); x[0] = Math.max(0, Math.min(1, x[0] + dL)); return toHex(fromLab(x)); };
const chroma = (a) => { const [, A, B] = toLab(hex(a)); return Math.hypot(A, B); };
const relL = (c) => { const [r, g, b] = hex(c).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [relL(a), relL(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const hslHex = (h, s, l) => {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  return toHex([0, 8, 4].map((n) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
};

/// The one built-in: today's Neutral Dark as a 19-color source, with real
/// brights (today's repeat the normals) and its own accent.
export const DEFAULT = {
  id: "default", name: "Default", variant: "dark", author: "term.hut",
  background: hslHex(0, 0, 12), foreground: hslHex(0, 0, 88), cursor: hslHex(15, 40, 85),
  ansi: [[0, 0, 24], [0, 60, 68], [120, 35, 65], [45, 65, 68], [215, 65, 70], [315, 45, 75], [175, 40, 60], [0, 0, 74],
    [0, 0, 40], [0, 70, 75], [120, 45, 72], [45, 75, 76], [215, 75, 78], [315, 55, 82], [175, 50, 70], [0, 0, 92]]
    .map((x) => hslHex(...x)),
  accent: hslHex(265, 45, 72),
};

/// A compact catalog row ([name, "d"|"l", author, bg, fg, cursor, c1…c16],
/// hex without "#") or a full Gogh record → a source.
export function fromGogh(t) {
  if (Array.isArray(t)) {
    const [name, v, author, bg, fg, cur, ...c] = t;
    return { id: "gogh:" + slug(name), name, variant: v === "l" ? "light" : "dark", author, background: "#" + bg,
      foreground: "#" + fg, cursor: "#" + cur, ansi: c.map((x) => "#" + x) };
  }
  return { id: "gogh:" + slug(t.name), name: t.name, variant: t.variant, author: t.author_name ?? t.author ?? "",
    background: t.background, foreground: t.foreground, cursor: t.cursor,
    ansi: Array.from({ length: 16 }, (_, i) => t[`color_${String(i + 1).padStart(2, "0")}`]) };
}
const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

const RAMP = { surface0: 0.08, surface1: 0.16, surface2: 0.25, overlay0: 0.37, overlay1: 0.47, overlay2: 0.58, subtext0: 0.7, subtext1: 0.82 };
export const ACCENTS = { red: 1, yellow: 3, green: 2, cyan: 6, blue: 4, magenta: 5 };

/// The theme's own accent: Default's, else blue (bright blue when blue
/// can't hold 3:1 on the background).
export const autoAccent = (src) => src.accent ?? (contrast(src.ansi[4], src.background) >= 3 ? src.ansi[4] : src.ansi[12]);

export function derive(src, accentPick = "theme") {
  const light = src.variant === "light", bg = src.background, fg = src.foreground, a = src.ansi;
  const P = { base: bg, text: fg };
  // Mantle and crust step below the base (they bottom out at black, so a
  // black-background theme keeps an exact base and flat mantle/crust).
  P.mantle = shade(bg, -0.025); P.crust = shade(bg, light ? -0.055 : -0.045);
  for (const [k, t] of Object.entries(RAMP)) P[k] = mix(P.base, fg, t);
  // A grey bright (Solarized's are its base tones) can't stand in for a hue.
  const br = (i, n) => (chroma(a[i]) > 0.04 ? a[i] : a[n]);
  const accent = accentPick === "theme" ? autoAccent(src) : a[ACCENTS[accentPick]];
  Object.assign(P, {
    red: a[1], green: a[2], yellow: a[3], blue: a[4], pink: a[5], teal: a[6],
    maroon: br(9, 1), lavender: br(12, 4), sky: br(14, 6), flamingo: mix(a[1], fg, 0.35),
    rosewater: src.cursor, peach: mix(a[1], a[3], 0.45), sapphire: mix(a[4], a[6], 0.5), mauve: accent,
  });
  const palette = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, rgbToHsl(hexToRgb(v))]));
  const theme = makeTheme({ id: src.id, name: src.name, appearance: light ? "light" : "dark", palette });
  a.forEach((c, i) => (theme.tokens[`--ansi-${i}`] = c));
  theme.tokens["--accent"] = accent;
  // Labels that were lavender-tinted (settings rail, menu items, buttons,
  // the theme cards' names) read as the neutral step they were meant to be.
  theme.tokens["--text-alt"] = P.subtext1;
  theme.tokens["--magenta"] = a[5];
  theme.contrast = contrast(fg, bg);
  return theme;
}
