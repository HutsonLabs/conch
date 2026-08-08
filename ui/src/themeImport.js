// Terminal color-scheme import: iTerm2 .itermcolors (an XML plist) and
// Ghostty theme files (key = value palette lines) → a full registry theme.
//
// A terminal scheme carries 16 ANSI colors plus bg/fg/cursor/selection; the
// registry needs the whole token set. themeFromScheme maps the ANSI hues onto
// the palette slots and mixes the missing UI tones (surfaces, overlays,
// subtexts) from bg→fg, so the imported chrome always harmonizes with the
// imported terminal even though the source never described a UI.
//
// Pure module: no DOM at import. The plist parse prefers DOMParser when the
// environment has one (the app) and falls back to a minimal scan otherwise
// (bun tests).

import { makeTheme, hexToRgb, rgbToHsl, mix, luminance } from "./themes.js";

/// Which parser a file wants. The extension is authoritative when present;
/// otherwise a plist prolog means iTerm and anything key=value-ish is Ghostty.
export function detectFormat(text, filename = "") {
  if (/\.itermcolors$/i.test(filename)) return "iterm";
  if (/<plist\b/i.test(text) || (/<\?xml/i.test(text) && /<dict>/i.test(text))) return "iterm";
  return "ghostty";
}

/// Parse + map in one call: the settings modal's file picker lands here.
/// Returns a registry theme (id "imported:<slug>", full token set).
export function importTheme(name, text, filename = "") {
  const scheme = detectFormat(text, filename) === "iterm"
    ? parseItermColors(text)
    : parseGhosttyTheme(text);
  return themeFromScheme(name, scheme);
}

// --- iTerm2 .itermcolors ---

/// → { ansi: [{r,g,b} ×16], bg, fg, cursor?, selection? }. Throws on anything
/// that isn't a complete iTerm scheme (all 16 ANSI slots plus bg and fg).
export function parseItermColors(text) {
  const dict = plistColorDict(text);
  const ansi = [];
  for (let i = 0; i < 16; i++) {
    const c = dict[`Ansi ${i} Color`];
    if (!c) throw new Error(`itermcolors: missing "Ansi ${i} Color"`);
    ansi.push(c);
  }
  const bg = dict["Background Color"];
  const fg = dict["Foreground Color"];
  if (!bg || !fg) throw new Error("itermcolors: missing Background/Foreground Color");
  return {
    ansi, bg, fg,
    cursor: dict["Cursor Color"] ?? null,
    selection: dict["Selection Color"] ?? null,
  };
}

// Top-level <key>Name</key><dict>…components…</dict> pairs → {name: {r,g,b}}.
function plistColorDict(text) {
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("itermcolors: XML did not parse");
    const top = doc.querySelector("plist > dict");
    if (!top) throw new Error("itermcolors: no <plist><dict> root");
    const out = {};
    for (let node = top.firstElementChild; node; node = node.nextElementSibling) {
      if (node.tagName !== "key") continue;
      const value = node.nextElementSibling;
      if (value?.tagName === "dict") out[node.textContent.trim()] = colorFromDict(value);
    }
    return out;
  }
  return plistColorDictFallback(text);
}

function colorFromDict(dict) {
  const comp = {};
  for (let node = dict.firstElementChild; node; node = node.nextElementSibling) {
    if (node.tagName !== "key") continue;
    const value = node.nextElementSibling;
    if (value && (value.tagName === "real" || value.tagName === "integer"))
      comp[node.textContent.trim()] = parseFloat(value.textContent);
  }
  return componentsToRgb(comp);
}

// The same walk without a DOM: each color is a flat inner <dict> (no nesting
// in the format), so a lazy match per <key>…</key><dict>…</dict> pair is safe.
function plistColorDictFallback(text) {
  if (!/<plist\b/i.test(text)) throw new Error("itermcolors: no <plist> root");
  const out = {};
  const block = /<key>([^<]+)<\/key>\s*<dict>([\s\S]*?)<\/dict>/g;
  for (let m; (m = block.exec(text)); ) {
    const comp = {};
    const pair = /<key>([^<]+)<\/key>\s*<(?:real|integer)>([^<]+)<\/(?:real|integer)>/g;
    for (let p; (p = pair.exec(m[2])); ) comp[p[1].trim()] = parseFloat(p[2]);
    out[m[1].trim()] = componentsToRgb(comp);
  }
  return out;
}

// iTerm components are 0–1 floats ("Red Component" …); alpha and color space
// are ignored — the registry wants opaque sRGB-ish channels.
function componentsToRgb(comp) {
  const chan = (name) => {
    const v = comp[`${name} Component`];
    if (typeof v !== "number" || Number.isNaN(v))
      throw new Error(`itermcolors: color missing "${name} Component"`);
    return Math.round(Math.min(1, Math.max(0, v)) * 255);
  };
  return { r: chan("Red"), g: chan("Green"), b: chan("Blue") };
}

// --- Ghostty theme files ---

/// Ghostty's format: `palette = N=#rrggbb` ×16 plus `background`,
/// `foreground`, `cursor-color`, `selection-background` lines. The leading #
/// on values is optional, comments are whole lines starting with #.
export function parseGhosttyTheme(text) {
  const ansi = new Array(16).fill(null);
  const flat = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();
    if (key === "palette") {
      const m = value.match(/^(\d+)\s*=\s*(#?[0-9a-f]{3,8})$/i);
      if (!m) throw new Error(`ghostty: bad palette line ${JSON.stringify(raw.trim())}`);
      const idx = Number(m[1]);
      if (idx < 16) ansi[idx] = hexToRgb(m[2]);
    } else {
      flat[key] = value;
    }
  }
  const missing = ansi.findIndex((c) => !c);
  if (missing >= 0) throw new Error(`ghostty: palette slot ${missing} missing`);
  const color = (key) => (flat[key] ? hexToRgb(flat[key]) : null);
  const bg = color("background");
  const fg = color("foreground");
  if (!bg || !fg) throw new Error("ghostty: missing background/foreground");
  return {
    ansi, bg, fg,
    cursor: color("cursor-color"),
    selection: color("selection-background"),
  };
}

// --- Scheme → registry theme ---

/// Map a parsed scheme onto the full palette. ANSI hues take the color slots
/// (ANSI 5/13's magenta becomes the accent); the greys — surfaces, overlays,
/// subtexts, mantle/crust — are mixed from bg→fg, which deliberately wins over
/// the scheme's own ANSI 0/8: those slots double as the app's borders and
/// panels, where "black" from a terminal scheme would be wrong on both
/// appearances.
export function themeFromScheme(name, scheme) {
  const { ansi, bg, fg } = scheme;
  const dark = luminance(bg) < 0.5;
  const t = rgbToHsl;
  const m = (a, b, w) => rgbToHsl(mix(a, b, w));
  const black = { r: 0, g: 0, b: 0 };
  const palette = {
    base: t(bg),
    mantle: dark ? m(bg, black, 0.2) : m(bg, fg, 0.05),
    crust: dark ? m(bg, black, 0.4) : m(bg, fg, 0.09),
    surface0: m(bg, fg, 0.1), surface1: m(bg, fg, 0.17), surface2: m(bg, fg, 0.24),
    overlay0: m(bg, fg, 0.36), overlay1: m(bg, fg, 0.44), overlay2: m(bg, fg, 0.52),
    subtext0: m(bg, fg, 0.68), subtext1: m(bg, fg, 0.8),
    text: t(fg),
    red: t(ansi[1]), maroon: t(ansi[9]),
    green: t(ansi[2]), yellow: t(ansi[3]),
    peach: m(ansi[3], ansi[1], 0.45),
    blue: t(ansi[4]), sapphire: t(ansi[12]), sky: t(ansi[14]),
    teal: t(ansi[6]),
    mauve: t(ansi[5]), pink: t(ansi[13]),
    lavender: m(ansi[4], fg, 0.35),
    flamingo: m(ansi[1], fg, 0.45),
    rosewater: scheme.cursor ? t(scheme.cursor) : m(ansi[1], fg, 0.6),
  };
  const clean = String(name || "").trim() || "Imported theme";
  return makeTheme({
    id: `imported:${slug(clean)}`,
    name: clean,
    appearance: dark ? "dark" : "light",
    palette,
    selection: scheme.selection ? t(scheme.selection) : null,
  });
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "theme";
}
