// The theme registry. Every theme is a complete token set — the --ctp-*
// palette (Catppuccin's slot names double as the app's generic palette slots)
// plus the semantic tokens the CSS can't derive with color-mix alone (washes
// whose lightness moves, not just their alpha). Applying a theme writes the
// tokens onto :root as inline custom properties; everything downstream — the
// chrome CSS, CodeMirror's CSS-in-JS theme (editor.js) and xterm (theme.js
// reads the computed values) — flows from those vars, so a theme switch is one
// setProperty pass plus a "theme-changed" event for the canvas surfaces.
//
// Pure at import (no DOM until applyTheme is called) so bun can test the
// registry and the import pipeline directly. All colors are authored as
// hsl()/hsla(), never hex — palettes live here as [h, s, l] triplets.

// The 26 palette slots, in Catppuccin's order. Non-Catppuccin themes (the two
// neutrals, imported schemes) still fill every slot: "mauve" is simply the
// accent slot, "rosewater" the cursor, and so on down the aliases in
// index.html's :root.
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
  "accent-sel", // shared selection tint (editor + terminal); imports carry their own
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
];

/// Every CSS custom property a theme owns.
export const TOKENS = [
  ...PALETTE_KEYS.map((k) => `--ctp-${k}`),
  ...SEMANTIC_KEYS.map((k) => `--${k}`),
];

const hsl = ([h, s, l]) => `hsl(${h}, ${s}%, ${l}%)`;
const hsla = ([h, s, l], a) => `hsla(${h}, ${s}%, ${l}%, ${a})`;

/// Build a complete theme from a palette of [h, s, l] triplets. `selection`
/// (optional triplet) is for imported schemes that carry their own selection
/// color; themes without one get the accent at low alpha.
export function makeTheme({ id, name, appearance, palette, selection = null }) {
  const light = appearance === "light";
  const tokens = {};
  for (const k of PALETTE_KEYS) tokens[`--ctp-${k}`] = hsl(palette[k]);

  const [oh, os] = palette.overlay0;
  const [bh, bs] = palette.base;
  const [ph] = palette.peach;
  const [ch, cs] = palette.crust;
  const [gh, gs, gl] = palette.green;
  const [rh, rs, rl] = palette.red;

  tokens["--accent-sel"] = selection ? hsla(selection, 0.4) : hsla(palette.mauve, 0.25);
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
  return { id, name, appearance, tokens };
}

/// The glass tokens for a palette. Mocha and Latte come out exactly as the
/// mockup (docs/mockups/sidebar/index.html) authors them; every other theme
/// gets the same recipe in its own hues. Dark themes smoke over their base,
/// light ones frost in white. A greyscale palette (the neutrals) gets
/// greyscale ink, so no tint creeps into a theme that has none.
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
      "--wall-b": hsla(tone("sky", 60), 0.34),
      "--wall-c": hsla(tone("peach", 70), 0.26),
    };
  }
  const [bh, bs, bl] = palette.base;
  return {
    "--glass-tint": hsla([bh, bs, bl - 1], 0.48),
    "--glass-rim": hsla([0, 0, 100], 0.13),
    "--glass-edge": hsla([0, 0, 100], 0.07),
    "--glass-shade": hsl([palette.crust[0], grey("crust") ? 0 : 40, 2]),
    "--wall-a": hsla(tone("mauve", 62), 0.42),
    "--wall-b": hsla(tone("sapphire", 52), 0.3),
    "--wall-c": hsla(tone("red", 60), 0.22),
  };
}

// --- Catppuccin, converted from the official hex palettes to hsl. ---

const MOCHA = {
  rosewater: [10, 56, 91], flamingo: [0, 59, 88], pink: [316, 72, 86],
  mauve: [267, 84, 81], red: [343, 81, 75], maroon: [350, 65, 77],
  peach: [23, 92, 75], yellow: [41, 86, 83], green: [115, 54, 76],
  teal: [170, 57, 73], sky: [189, 71, 73], sapphire: [199, 76, 69],
  blue: [217, 92, 76], lavender: [232, 97, 85],
  text: [226, 64, 88], subtext1: [227, 35, 80], subtext0: [228, 24, 72],
  overlay2: [228, 17, 64], overlay1: [230, 13, 55], overlay0: [231, 11, 47],
  surface2: [233, 12, 39], surface1: [234, 13, 31], surface0: [237, 16, 23],
  base: [240, 21, 15], mantle: [240, 21, 12], crust: [240, 23, 9],
};

const MACCHIATO = {
  rosewater: [10, 58, 90], flamingo: [0, 58, 86], pink: [316, 74, 85],
  mauve: [267, 83, 80], red: [351, 74, 73], maroon: [355, 71, 77],
  peach: [21, 86, 73], yellow: [40, 70, 78], green: [105, 48, 72],
  teal: [171, 47, 69], sky: [189, 59, 73], sapphire: [199, 66, 69],
  blue: [220, 83, 75], lavender: [234, 82, 85],
  text: [227, 68, 88], subtext1: [228, 39, 80], subtext0: [227, 27, 72],
  overlay2: [228, 20, 65], overlay1: [228, 15, 57], overlay0: [230, 12, 49],
  surface2: [230, 14, 41], surface1: [231, 16, 34], surface0: [230, 19, 26],
  base: [232, 23, 18], mantle: [233, 23, 15], crust: [236, 23, 12],
};

const FRAPPE = {
  rosewater: [10, 57, 88], flamingo: [0, 59, 84], pink: [316, 73, 84],
  mauve: [277, 59, 76], red: [359, 68, 71], maroon: [358, 66, 76],
  peach: [20, 79, 70], yellow: [40, 62, 73], green: [96, 44, 68],
  teal: [172, 39, 65], sky: [189, 48, 73], sapphire: [199, 55, 69],
  blue: [222, 74, 74], lavender: [239, 66, 84],
  text: [227, 70, 87], subtext1: [227, 44, 80], subtext0: [228, 29, 73],
  overlay2: [228, 22, 66], overlay1: [227, 17, 58], overlay0: [229, 13, 52],
  surface2: [228, 13, 44], surface1: [227, 15, 37], surface0: [230, 16, 30],
  base: [229, 19, 23], mantle: [231, 19, 20], crust: [229, 20, 17],
};

const LATTE = {
  rosewater: [11, 59, 67], flamingo: [0, 60, 67], pink: [316, 73, 69],
  mauve: [266, 85, 58], red: [347, 87, 44], maroon: [355, 76, 59],
  peach: [22, 99, 52], yellow: [35, 77, 49], green: [109, 58, 40],
  teal: [183, 74, 35], sky: [197, 97, 46], sapphire: [189, 70, 42],
  blue: [220, 91, 54], lavender: [231, 97, 72],
  text: [234, 16, 35], subtext1: [233, 13, 41], subtext0: [233, 10, 47],
  overlay2: [232, 10, 53], overlay1: [231, 10, 59], overlay0: [228, 11, 65],
  surface2: [227, 12, 71], surface1: [225, 14, 77], surface0: [223, 16, 83],
  base: [220, 23, 95], mantle: [220, 22, 92], crust: [220, 21, 89],
};

// --- The two neutrals: greyscale chrome, quiet ANSI hues. ---

const NEUTRAL_DARK = {
  rosewater: [15, 40, 85], flamingo: [0, 40, 80], pink: [315, 45, 75],
  mauve: [265, 45, 72], red: [0, 60, 68], maroon: [0, 50, 72],
  peach: [25, 70, 65], yellow: [45, 65, 68], green: [120, 35, 65],
  teal: [175, 40, 60], sky: [195, 55, 65], sapphire: [205, 55, 60],
  blue: [215, 65, 70], lavender: [235, 50, 78],
  text: [0, 0, 88], subtext1: [0, 0, 74], subtext0: [0, 0, 65],
  overlay2: [0, 0, 56], overlay1: [0, 0, 48], overlay0: [0, 0, 40],
  surface2: [0, 0, 31], surface1: [0, 0, 24], surface0: [0, 0, 18],
  base: [0, 0, 12], mantle: [0, 0, 9], crust: [0, 0, 7],
};

const NEUTRAL_LIGHT = {
  rosewater: [15, 50, 50], flamingo: [0, 50, 55], pink: [315, 55, 48],
  mauve: [265, 60, 48], red: [0, 65, 45], maroon: [0, 55, 50],
  peach: [25, 80, 42], yellow: [42, 75, 38], green: [120, 45, 35],
  teal: [175, 55, 32], sky: [195, 70, 38], sapphire: [205, 70, 36],
  blue: [215, 75, 45], lavender: [235, 60, 55],
  text: [0, 0, 15], subtext1: [0, 0, 25], subtext0: [0, 0, 35],
  overlay2: [0, 0, 44], overlay1: [0, 0, 52], overlay0: [0, 0, 60],
  surface2: [0, 0, 72], surface1: [0, 0, 80], surface0: [0, 0, 87],
  base: [0, 0, 97], mantle: [0, 0, 94], crust: [0, 0, 90],
};

export const BUILTIN_THEMES = [
  makeTheme({ id: "catppuccin-mocha", name: "Catppuccin Mocha", appearance: "dark", palette: MOCHA }),
  makeTheme({ id: "catppuccin-macchiato", name: "Catppuccin Macchiato", appearance: "dark", palette: MACCHIATO }),
  makeTheme({ id: "catppuccin-frappe", name: "Catppuccin Frappé", appearance: "dark", palette: FRAPPE }),
  makeTheme({ id: "catppuccin-latte", name: "Catppuccin Latte", appearance: "light", palette: LATTE }),
  makeTheme({ id: "neutral-dark", name: "Neutral Dark", appearance: "dark", palette: NEUTRAL_DARK }),
  makeTheme({ id: "neutral-light", name: "Neutral Light", appearance: "light", palette: NEUTRAL_LIGHT }),
];

export const DEFAULT_THEME_ID = "catppuccin-mocha";

/// The theme for `id`, falling back to the shipped default — a stored id that
/// is no longer in the registry must not leave the app themeless.
export function resolveTheme(id) {
  return BUILTIN_THEMES.find((t) => t.id === id) ?? BUILTIN_THEMES[0];
}

/// Paint a theme: every token as an inline custom property on :root, the
/// color-scheme flip (native scrollbars / form controls follow), and a
/// window-level "theme-changed" for the surfaces that hold concrete colors —
/// xterm re-derives its theme object (main.js) and CodeMirror reconfigures its
/// dark flag (editor.js). The var()-driven CSS needs no notification at all.
export function applyTheme(theme) {
  const root = document.documentElement;
  for (const token of TOKENS) root.style.setProperty(token, theme.tokens[token]);
  root.style.colorScheme = theme.appearance;
  root.dataset.appearance = theme.appearance;
  window.dispatchEvent(
    new CustomEvent("theme-changed", { detail: { id: theme.id, appearance: theme.appearance } }),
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
