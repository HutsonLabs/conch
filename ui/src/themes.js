// The themes. A theme is a source — Gogh's 19 colors (color_01…16, the
// background, the foreground and the cursor) plus a variant, and optionally
// an accent (only the built-in Default sets one) — and fromSource turns any
// source into the app's complete token set: the --ctp-* palette slots
// (Catppuccin's names, kept as the app's generic palette slots), the semantic
// washes the CSS can't derive with color-mix alone, the glass, and the
// terminal's own --ansi-0…15. Applying a theme writes the tokens onto :root
// as inline custom properties; everything downstream — the chrome CSS,
// CodeMirror's CSS-in-JS theme (editor.js) and xterm (theme.js reads the
// computed values) — flows from those vars, so a theme switch is one
// setProperty pass plus a "theme-changed" event for the canvas surfaces.
//
// One theme is built in: Default (Neutral Dark's greys with real brights and
// a violet accent). The rest are a short pick of Gogh's (https://github.com/Gogh-Co/Gogh,
// MIT; scripts/sync-gogh.mjs lists them and pins the commit), ui/themes/gogh.json,
// and loaded only when the picker opens (loadCatalog). The setting stores the
// chosen theme's id and its source (settings.js themeSource), so startup
// never loads the catalog, and neither an upstream rename nor a theme dropped
// from the pick strands anyone.
//
// Pure at import (no DOM until applyTheme, no fetch until loadCatalog) so bun
// can test the derivation directly. The palette and semantic tokens come out
// as hsl()/hsla(); the ANSI colors, the accent and --magenta are the source's
// own hex, verbatim.

// The 26 palette slots, in Catppuccin's order. Every theme fills every slot
// (fromSource): "mauve" is the accent, "rosewater" the cursor, and so on down
// the aliases in index.html's :root.
export const PALETTE_KEYS = [
  "rosewater", "flamingo", "pink", "mauve", "red", "maroon", "peach", "yellow",
  "green", "teal", "sky", "sapphire", "blue", "lavender",
  "text", "subtext1", "subtext0",
  "overlay2", "overlay1", "overlay0",
  "surface2", "surface1", "surface0",
  "base", "mantle", "crust",
];

// Semantic tokens each theme must also define (see makeTheme for what each
// one feeds). Kept as real tokens rather than color-mix derivations because
// a light theme moves their *lightness*, not just their alpha.
export const SEMANTIC_KEYS = [
  "accent-sel", // shared selection tint (editor + terminal)
  "scroll-thumb", "scroll-thumb-hover", "scroll-thumb-active",
  "active-line", // editor's current-line wash
  "row-stripe", // zebra rows: rendered markdown tables
  "code-chip-bg", // inline-code chip behind --ctp-yellow text
  "swatch-border", // the color-literal swatch dot's edge
  "scrim", // modal backdrop
  "dot-success", "dot-failure", // focus-view turn dots
  // The glass material (docs/mockups/sidebar, glassTokens below): the
  // sidebar/capsule tint, the 1px top rim light and the hairline edge every
  // glass surface wears, the colour its drop shadow is cast in, and the three
  // glows of the wall the glass frosts on Linux and in the browser.
  "glass-tint", "glass-rim", "glass-edge", "glass-shade",
  "wall-a", "wall-b", "wall-c",
  // The state colours as text (stateTextTokens): waiting (peach), working
  // (blue), done (green), error (red). Only the iPhone layout reads them
  // (ui/mobile.css --m-waiting …); the desktop paints the palette slots.
  "state-waiting-text", "state-working-text", "state-done-text", "state-error-text",
];

// The accent and the editor's keyword color, split so picking a theme's accent
// never recolors code: --accent is the chrome's (focus rings, the checked
// card, primary buttons), --magenta is the theme's own ANSI magenta.
export const OWN_KEYS = ["accent", "magenta"];

/// The terminal's 16 colors, straight from the source (theme.js terminalTheme).
export const ANSI_KEYS = Array.from({ length: 16 }, (_, i) => `ansi-${i}`);

/// Every CSS custom property a theme owns.
export const TOKENS = [
  ...PALETTE_KEYS.map((k) => `--ctp-${k}`),
  ...SEMANTIC_KEYS.map((k) => `--${k}`),
  ...OWN_KEYS.map((k) => `--${k}`),
  ...ANSI_KEYS.map((k) => `--${k}`),
];

const hsl = ([h, s, l]) => `hsl(${h}, ${s}%, ${l}%)`;
const hsla = ([h, s, l], a) => `hsla(${h}, ${s}%, ${l}%, ${a})`;

/// The palette and semantic tokens for a palette of [h, s, l] triplets.
/// fromSource fills the palette and adds the ANSI, accent and magenta tokens.
export function makeTheme({ id, name, appearance, palette }) {
  const light = appearance === "light";
  const tokens = {};
  for (const k of PALETTE_KEYS) tokens[`--ctp-${k}`] = hsl(palette[k]);

  const [oh, os] = palette.overlay0;
  const [bh, bs] = palette.base;
  const [ph] = palette.peach;
  const [ch, cs] = palette.crust;
  const [gh, gs, gl] = palette.green;
  const [rh, rs, rl] = palette.red;

  tokens["--accent-sel"] = hsla(palette.mauve, 0.25);
  // Translucent so the thumb reads over any panel; the track stays transparent.
  tokens["--scroll-thumb"] = light ? hsla([oh, os, 45], 0.45) : hsla([oh, os, 47], 0.4);
  tokens["--scroll-thumb-hover"] = light ? hsla([oh, os, 38], 0.6) : hsla([oh, os, 55], 0.6);
  tokens["--scroll-thumb-active"] = light ? hsla([oh, os, 30], 0.75) : hsla([oh, os, 64], 0.75);
  tokens["--active-line"] = light ? hsla([bh, 25, 30], 0.07) : hsla([bh, bs, 50], 0.08);
  tokens["--row-stripe"] = light ? hsla([bh, 25, 30], 0.045) : hsla([bh, bs, 50], 0.05);
  // A warm chip in the peach hue: near-black in the dark themes, a pale wash
  // in the light ones — alpha alone can't span that, hence a real token.
  tokens["--code-chip-bg"] = light ? hsl([ph, 55, 92]) : hsl([ph, 45, 14]);
  tokens["--swatch-border"] = hsla(palette.overlay2, 0.55);
  tokens["--scrim"] = light ? hsla([ch, 15, 25], 0.4) : hsla([ch, cs, 6], 0.6);
  tokens["--dot-success"] = light ? hsl([gh, gs, Math.min(gl, 38)]) : hsl([gh, gs, Math.max(gl - 14, 40)]);
  tokens["--dot-failure"] = light ? hsl([rh, rs, Math.min(rl, 42)]) : hsl([rh, rs, 50]);
  Object.assign(tokens, glassTokens(palette, light));
  Object.assign(tokens, stateTextTokens(palette, light));
  return { id, name, appearance, tokens };
}

// Which palette slot draws each state (the agent states' colours).
const STATE_SLOTS = { waiting: "peach", working: "blue", done: "green", error: "red" };
// WCAG AA for body text, and the contrast a state darkened to meet it lands
// on: half a point over, so integer-hsl rounding can't take it back under and
// a white number on it (the iPhone's badge) clears the floor too. Default's
// peach as a light source (design/iphone/kit.css .light, hsl(20, 62%, 46%),
// 4.38:1) lands on hsl(20, 62%, 42%), 5.1:1: accessibility G's proposal (Q16).
const TEXT_FLOOR = 4.5, TEXT_TARGET = 5;

/// The state colours as text: a dark theme's slots as they are; a light
/// theme's darkened, same hue and saturation, until they read on white — a
/// slot that already reads is left as it is.
export function stateTextTokens(palette, light) {
  const out = {};
  for (const [state, slot] of Object.entries(STATE_SLOTS)) {
    const [h, s, l0] = palette[slot];
    let l = l0;
    if (light && contrast(hslHex(h, s, l), "#ffffff") < TEXT_FLOOR) {
      while (l > 0 && contrast(hslHex(h, s, l), "#ffffff") < TEXT_TARGET) l--;
    }
    out[`--state-${state}-text`] = hsl([h, s, l]);
  }
  return out;
}

/// The glass tokens for a palette (the recipe docs/mockups/sidebar authored
/// for Catppuccin, in every theme's own hues). Dark themes smoke over their
/// base, light ones frost in white. A greyscale palette (Default) gets
/// greyscale ink, so no tint creeps into a theme that has none. The wall's
/// three glows are the accent, blue and red.
export function glassTokens(palette, light) {
  const tone = (slot, l) => [palette[slot][0], palette[slot][1], l];
  const grey = (slot) => palette[slot][1] === 0;
  if (light) {
    // The overlays' mean hue: the cool ink a light theme's greys are mixed in.
    const ink = Math.round((palette.overlay0[0] + palette.overlay1[0] + palette.overlay2[0]) / 3);
    return {
      "--glass-tint": hsla([0, 0, 100], 0.52),
      "--glass-rim": hsla([0, 0, 100], 0.75),
      "--glass-edge": hsla([ink, grey("overlay1") ? 0 : 20, 40], 0.14),
      "--glass-shade": hsl([ink, grey("overlay1") ? 0 : 30, 30]),
      "--wall-a": hsla(tone("mauve", 70), 0.4),
      "--wall-b": hsla(tone("blue", 60), 0.34),
      "--wall-c": hsla(tone("red", 70), 0.26),
    };
  }
  const [bh, bs, bl] = palette.base;
  return {
    "--glass-tint": hsla([bh, bs, Math.max(bl - 1, 0)], 0.48),
    "--glass-rim": hsla([0, 0, 100], 0.13),
    "--glass-edge": hsla([0, 0, 100], 0.07),
    "--glass-shade": hsl([palette.crust[0], grey("crust") ? 0 : 40, 2]),
    "--wall-a": hsla(tone("mauve", 62), 0.42),
    "--wall-b": hsla(tone("blue", 52), 0.3),
    "--wall-c": hsla(tone("red", 60), 0.22),
  };
}

// --- OKLab: the chrome ramp is mixed in it, so the steps are perceptually
// even from the background to the foreground in any theme's hue. ---

const rgbOf = (s) => { const { r, g, b } = hexToRgb(s); return [r, g, b]; };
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
/// Two hex colors mixed in OKLab: t=0 → a, t=1 → b. Hex out.
export const mixOklab = (a, b, t) => {
  const x = toLab(rgbOf(a)), y = toLab(rgbOf(b));
  return toHex(fromLab(x.map((v, i) => v + (y[i] - v) * t)));
};
const shade = (a, dL) => { const x = toLab(rgbOf(a)); x[0] = Math.max(0, Math.min(1, x[0] + dL)); return toHex(fromLab(x)); };
const chroma = (a) => { const [, A, B] = toLab(rgbOf(a)); return Math.hypot(A, B); };
/// A hex color as OKLCH: [lightness 0–1, chroma, hue in degrees 0–360).
export const oklch = (a) => {
  const [L, A, B] = toLab(rgbOf(a));
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
};
const relL = (c) => { const [r, g, b] = rgbOf(c).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
/// WCAG contrast ratio of two hex colors (1–21).
export const contrast = (a, b) => { const [x, y] = [relL(a), relL(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const hslHex = (h, s, l) => {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  return toHex([0, 8, 4].map((n) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
};

/// The one built-in: Neutral Dark (the greyscale theme it replaces) as a
/// 19-color source, with real brights (Neutral Dark's repeated the normals)
/// and its own violet accent.
export const DEFAULT_SOURCE = {
  id: "default", name: "Default", variant: "dark", author: "Conch",
  background: hslHex(0, 0, 12), foreground: hslHex(0, 0, 88), cursor: hslHex(15, 40, 85),
  ansi: [[0, 0, 24], [0, 60, 68], [120, 35, 65], [45, 65, 68], [215, 65, 70], [315, 45, 75], [175, 40, 60], [0, 0, 74],
    [0, 0, 40], [0, 70, 75], [120, 45, 72], [45, 75, 76], [215, 75, 78], [315, 55, 82], [175, 50, 70], [0, 0, 92]]
    .map((x) => hslHex(...x)),
  accent: hslHex(265, 45, 72),
};

/// A theme name as an id's tail: "Catppuccin Frappé" → "catppuccin-frappe".
export const slug = (n) =>
  String(n).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/// A compact catalog row ([name, "d"|"l", author, bg, fg, cursor, c1…c16],
/// hex without "#", scripts/sync-gogh.mjs) → a source.
export function fromGogh([name, v, author, bg, fg, cur, ...c]) {
  return {
    id: "gogh:" + slug(name), name, variant: v === "l" ? "light" : "dark", author,
    background: "#" + bg, foreground: "#" + fg, cursor: "#" + cur, ansi: c.map((x) => "#" + x),
  };
}

const HEX = /^#[0-9a-f]{6}$/i;
/// Whether a stored source can be derived: a corrupt settings blob must fall
/// back to Default, never throw at boot.
export function isSource(src) {
  return !!src && typeof src === "object" && typeof src.id === "string" && typeof src.name === "string" &&
    [src.background, src.foreground, src.cursor].every((c) => HEX.test(c)) &&
    Array.isArray(src.ansi) && src.ansi.length === 16 && src.ansi.every((c) => HEX.test(c)) &&
    (src.accent == null || HEX.test(src.accent));
}

// Where the ramp's stops sit between the background (0) and the foreground
// (1), in OKLab lightness. They are Neutral Dark's greys measured that way,
// so Default reproduces them (themes.test.js holds it to ±1% lightness) and
// every other theme gets the same perceptual spacing in its own hue.
const RAMP = {
  surface0: 0.093, surface1: 0.181, surface2: 0.282,
  overlay0: 0.406, overlay1: 0.51, overlay2: 0.615,
  subtext0: 0.728, subtext1: 0.838,
};

/// The theme's accent: Default's own, else its blue (bright blue when blue
/// can't hold 3:1 on the background).
export const autoAccent = (src) =>
  src.accent ?? (contrast(src.ansi[4], src.background) >= 3 ? src.ansi[4] : src.ansi[12]);

/// The colors a picker card draws for a source without deriving the whole
/// theme: the base, the accent, green, text and blue.
export const cardColors = (src) => ({
  base: src.background, accent: autoAccent(src), green: src.ansi[2], text: src.foreground, blue: src.ansi[4],
});

/// A source → the complete theme.
export function fromSource(src) {
  const light = src.variant === "light", bg = src.background, fg = src.foreground, a = src.ansi;
  const P = { base: bg, text: fg };
  // Mantle and crust step below the base (they bottom out at black, so a
  // black-background theme keeps an exact base and flat mantle/crust).
  P.mantle = shade(bg, -0.025);
  P.crust = shade(bg, light ? -0.055 : -0.045);
  for (const [k, t] of Object.entries(RAMP)) P[k] = mixOklab(bg, fg, t);
  // A grey bright (Solarized's are its base tones) can't stand in for a hue.
  const br = (i, n) => (chroma(a[i]) > 0.04 ? a[i] : a[n]);
  const accent = autoAccent(src);
  Object.assign(P, {
    red: a[1], green: a[2], yellow: a[3], blue: a[4], pink: a[5], teal: a[6],
    maroon: br(9, 1), lavender: br(12, 4), sky: br(14, 6), flamingo: mixOklab(a[1], fg, 0.35),
    rosewater: src.cursor, peach: mixOklab(a[1], a[3], 0.45), sapphire: mixOklab(a[4], a[6], 0.5), mauve: accent,
  });
  const palette = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, rgbToHsl(hexToRgb(v))]));
  const theme = makeTheme({ id: src.id, name: src.name, appearance: light ? "light" : "dark", palette });
  a.forEach((c, i) => (theme.tokens[`--ansi-${i}`] = c.toLowerCase()));
  theme.tokens["--accent"] = accent.toLowerCase();
  theme.tokens["--magenta"] = a[5].toLowerCase();
  theme.author = src.author ?? "";
  theme.source = src;
  return theme;
}

export const BUILTIN_THEMES = [fromSource(DEFAULT_SOURCE)];

export const DEFAULT_THEME_ID = "default";

/// The theme for a stored `id` and its stored `source` (settings.js theme and
/// themeSource). A built-in id is the built-in; any other id needs its own
/// source beside it. Anything else — an id no longer shipped, a source that
/// doesn't match its id or won't parse — falls back to Default rather than
/// leaving the app themeless.
export function resolveTheme(id, source = null) {
  const builtin = BUILTIN_THEMES.find((t) => t.id === id);
  if (builtin) return builtin;
  if (isSource(source) && source.id === id) {
    try {
      return fromSource(source);
    } catch {
      // fall through to Default
    }
  }
  return BUILTIN_THEMES[0];
}

// The four hand-made Catppuccin palettes left with 26.10's themes; anyone on
// one moves to Gogh's port of the same flavour. Their rows are embedded (and
// pinned by themes.test.js) so the migration needs no catalog at boot; of the
// four, Latte and Mocha are still in ui/themes/gogh.json.
export const LEGACY_CATPPUCCIN = {
  "catppuccin-frappe": ["Catppuccin Frappe", "d", "Catppuccin", "303446", "c6d0f5", "f2d5cf", "51576d", "e78284", "a6d189", "e5c890", "8caaee", "f4b8e4", "81c8be", "a5adce", "626880", "e67172", "8ec772", "d9ba73", "7b9ef0", "f2a4db", "5abfb5", "b5bfe2"],
  "catppuccin-latte": ["Catppuccin Latte", "l", "Catppuccin", "eff1f5", "4c4f69", "dc8a78", "5c5f77", "d20f39", "40a02b", "df8e1d", "1e66f5", "ea76cb", "179299", "acb0be", "6c6f85", "de293e", "49af3d", "eea02d", "456eff", "fe85d8", "2d9fa8", "bcc0cc"],
  "catppuccin-macchiato": ["Catppuccin Macchiato", "d", "Catppuccin", "24273a", "cad3f5", "f4dbd6", "494d64", "ed8796", "a6da95", "eed49f", "8aadf4", "f5bde6", "8bd5ca", "a5adcb", "5b6078", "ec7486", "8ccf7f", "e1c682", "78a1f6", "f2a9dd", "63cbc0", "b8c0e0"],
  "catppuccin-mocha": ["Catppuccin Mocha", "d", "Catppuccin", "1e1e2e", "cdd6f4", "f5e0dc", "45475a", "f38ba8", "a6e3a1", "f9e2af", "89b4fa", "f5c2e7", "94e2d5", "a6adc8", "585b70", "f37799", "89d88b", "ebd391", "74a8fc", "f2aede", "6bd7ca", "bac2de"],
};

/// Where a theme id from before 26.10's Gogh themes went: `{ theme,
/// themeSource }` for settings.js to store, or null when `id` is current.
/// Both neutrals become Default (there is no light twin); each Catppuccin
/// flavour becomes Gogh's.
export function migrateThemeId(id) {
  if (id === "neutral-dark" || id === "neutral-light") return { theme: DEFAULT_THEME_ID, themeSource: null };
  const row = LEGACY_CATPPUCCIN[id];
  if (row) {
    const themeSource = fromGogh(row);
    return { theme: themeSource.id, themeSource };
  }
  return null;
}

// Resolved against this module, not the page (icons.js does the same), so it
// survives whatever base URL the Tauri asset protocol or `th web` hands us.
const CATALOG_URL = new URL("../themes/gogh.json", import.meta.url);
let catalog = null; // the fetch, once asked
let loaded = null; // its answer, once it lands

/// Every shipped Gogh theme as a source, A–Z — fetched the first time something asks
/// (the settings modal opening), then kept. A failed fetch is forgotten so
/// the next ask retries.
export function loadCatalog() {
  catalog ??= fetch(CATALOG_URL)
    .then((r) => {
      if (!r.ok) throw new Error(`themes: ${CATALOG_URL}: HTTP ${r.status}`);
      return r.json();
    })
    .then((rows) => (loaded = rows.map(fromGogh)))
    .catch((e) => {
      catalog = null;
      throw e;
    });
  return catalog;
}

/// The catalog if it has already arrived, else null — for the settings
/// search, which is synchronous.
export const catalogNow = () => loaded;

/// Paint a theme: every token as an inline custom property on :root, the
/// color-scheme flip (native scrollbars / form controls follow), the page's
/// theme-color (an installed `th web` window's title area), and a
/// window-level "theme-changed" for the surfaces that hold concrete colors —
/// xterm re-derives its theme object (main.js) and CodeMirror reconfigures its
/// dark flag (editor.js). The var()-driven CSS needs no notification at all.
export function applyTheme(theme) {
  const root = document.documentElement;
  for (const token of TOKENS) root.style.setProperty(token, theme.tokens[token]);
  root.style.colorScheme = theme.appearance;
  root.dataset.appearance = theme.appearance;
  document.querySelector?.('meta[name="theme-color"]')?.setAttribute("content", theme.tokens["--ctp-mantle"]);
  window.dispatchEvent(
    new CustomEvent("theme-changed", {
      detail: { id: theme.id, appearance: theme.appearance, source: theme.source, accent: theme.tokens["--accent"] },
    }),
  );
}

// --- Color math (pure; used by makeTheme and unit-tested directly). ---

/// "#rgb", "#rrggbb", "#rrggbbaa" (leading # optional) → {r, g, b} 0–255.
export function hexToRgb(str) {
  const s = String(str).trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(s)) {
    const [r, g, b] = s;
    return { r: parseInt(r + r, 16), g: parseInt(g + g, 16), b: parseInt(b + b, 16) };
  }
  if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) {
    return {
      r: parseInt(s.slice(0, 2), 16),
      g: parseInt(s.slice(2, 4), 16),
      b: parseInt(s.slice(4, 6), 16),
    };
  }
  throw new Error(`not a hex color: ${JSON.stringify(str)}`);
}

/// {r, g, b} 0–255 → [h, s, l] (ints; the registry's triplet form).
export function rgbToHsl({ r, g, b }) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0, s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return [Math.round(h) % 360, Math.round(s * 100), Math.round(l * 100)];
}

/// Linear blend of two {r, g, b} colors: t=0 → a, t=1 → b.
export function mix(a, b, t) {
  const lerp = (x, y) => Math.round(x + (y - x) * t);
  return { r: lerp(a.r, b.r), g: lerp(a.g, b.g), b: lerp(a.b, b.b) };
}

/// Relative-ish luminance (plain WCAG coefficients over gamma-encoded
/// channels — enough for a light/dark call, which is all it's used for).
export function luminance({ r, g, b }) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}
