// The themes (ui/src/themes.js): one built-in, Default, and Gogh's catalog,
// every one of them derived from a 19-color source by fromSource. Pinned
// here: every theme is a *complete* token set (a missing token would silently
// leave the previous theme's value painted on :root); Default reproduces the
// Neutral Dark greys it replaced and clears the contrast floors; the catalog
// file has the shape scripts/sync-gogh.mjs writes; and every stored id —
// including the retired ones — resolves to something.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import {
  BUILTIN_THEMES,
  TOKENS,
  PALETTE_KEYS,
  SEMANTIC_KEYS,
  OWN_KEYS,
  ANSI_KEYS,
  DEFAULT_THEME_ID,
  DEFAULT_SOURCE,
  LEGACY_CATPPUCCIN,
  resolveTheme,
  migrateThemeId,
  fromGogh,
  fromSource,
  autoAccent,
  cardColors,
  isSource,
  contrast,
  slug,
  hexToRgb,
  rgbToHsl,
  makeTheme,
  mix,
  mixOklab,
  luminance,
} from "../src/themes.js";

import { goghRow, GOGH_ROWS } from "./support/goghRows.js";

const CATALOG = JSON.parse(readFileSync(new URL("../themes/gogh.json", import.meta.url), "utf8"));
const def = resolveTheme(DEFAULT_THEME_ID);

// "hsl(h, s%, l%)" → "#rrggbb", for the contrast checks.
function hslToHex(str) {
  const [h, s, l] = str.match(/[\d.]+/g).map(Number);
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return "#" + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, "0")).join("");
}
const hexOf = (theme, token) => {
  const v = theme.tokens[token];
  return v.startsWith("#") ? v : hslToHex(v);
};
const lightness = (theme, token) => Number(theme.tokens[token].match(/[\d.]+/g)[2]);

const HSL = /^hsla?\([\d.]+, [\d.]+%, [\d.]+%(, [\d.]+)?\)$/;
const HEX = /^#[0-9a-f]{6}$/;
const OWN = new Set([...OWN_KEYS, ...ANSI_KEYS].map((k) => `--${k}`));

/// A theme defines exactly the contract: palette and semantic tokens as
/// hsl()/hsla(), the ANSI colors, the accent and magenta as hex.
function expectComplete(theme) {
  expect(Object.keys(theme.tokens).sort()).toEqual([...TOKENS].sort());
  for (const token of TOKENS) {
    expect([token, theme.tokens[token]]).toEqual([token, expect.stringMatching(OWN.has(token) ? HEX : HSL)]);
  }
}

describe("registry", () => {
  test("one built-in theme, Default, and it is the default", () => {
    expect(BUILTIN_THEMES.map((t) => t.id)).toEqual(["default"]);
    expect(DEFAULT_THEME_ID).toBe("default");
    expect(def.name).toBe("Default");
    expect(def.appearance).toBe("dark");
  });

  test("TOKENS covers the palette, the semantic set, the accent pair and the ANSI 16, no overlap", () => {
    expect(TOKENS).toHaveLength(PALETTE_KEYS.length + SEMANTIC_KEYS.length + 2 + 16);
    expect(new Set(TOKENS).size).toBe(TOKENS.length);
    for (const t of ["--accent", "--magenta", "--ansi-0", "--ansi-15"]) expect(TOKENS).toContain(t);
  });

  test("Default defines every token and nothing beyond", () => {
    expectComplete(def);
  });

  // Unknown covers a theme that left the registry, a leftover "imported:*"
  // id from the retired scheme import, and a Gogh id stored without (or with
  // the wrong, or a corrupt) source — none may leave the app themeless.
  test("resolveTheme falls back to Default for anything it can't paint", () => {
    expect(resolveTheme("no-such-theme").id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("imported:x").id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("gogh:nord").id).toBe(DEFAULT_THEME_ID);
    const nord = fromGogh(goghRow("Nord")); // no longer shipped: its stored colors are enough
    expect(resolveTheme("gogh:nord", nord).id).toBe("gogh:nord");
    expect(resolveTheme("gogh:dracula", nord).id).toBe(DEFAULT_THEME_ID); // a source for another id
    expect(resolveTheme("gogh:nord", { ...nord, ansi: nord.ansi.slice(1) }).id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("gogh:nord", { ...nord, background: "red" }).id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("gogh:nord", "garbage").id).toBe(DEFAULT_THEME_ID);
    // A built-in id ignores whatever source sits beside it.
    expect(resolveTheme("default", nord).id).toBe("default");
  });
});

describe("Default", () => {
  // The greys of the Neutral Dark it replaced (hsl lightness, 0% saturation).
  const NEUTRAL_DARK = {
    text: 88, subtext1: 74, subtext0: 65, overlay2: 56, overlay1: 48, overlay0: 40,
    surface2: 31, surface1: 24, surface0: 18, base: 12, mantle: 9, crust: 7,
  };
  test("its ramp equals Neutral Dark's greys (±1 L)", () => {
    for (const [slot, l] of Object.entries(NEUTRAL_DARK)) {
      const token = `--ctp-${slot}`;
      expect([slot, Math.abs(lightness(def, token) - l) <= 1]).toEqual([slot, true]);
      expect(def.tokens[token]).toMatch(/^hsl\(\d+, 0%, /); // greyscale, no tint
    }
  });

  test("clears the contrast floors on its base", () => {
    const base = hexOf(def, "--ctp-base");
    expect(contrast(hexOf(def, "--ctp-text"), base)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexOf(def, "--ctp-subtext0"), base)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(hexOf(def, "--ctp-overlay1"), base)).toBeGreaterThanOrEqual(3);
    expect(contrast(hexOf(def, "--accent"), base)).toBeGreaterThanOrEqual(3);
    // …and on the mantle the panels' chrome sits on.
    expect(contrast(hexOf(def, "--accent"), hexOf(def, "--ctp-mantle"))).toBeGreaterThanOrEqual(3);
  });

  test("its own violet accent; keywords take its magenta, not the accent", () => {
    expect(def.tokens["--accent"]).toBe(DEFAULT_SOURCE.accent);
    // The palette's accent slot is the same color, through integer hsl().
    const m = hexToRgb(hslToHex(def.tokens["--ctp-mauve"])), a = hexToRgb(DEFAULT_SOURCE.accent);
    for (const c of ["r", "g", "b"]) expect(Math.abs(m[c] - a[c])).toBeLessThanOrEqual(3);
    expect(def.tokens["--magenta"]).toBe(def.tokens["--ansi-5"]);
    expect(def.tokens["--magenta"]).not.toBe(def.tokens["--accent"]);
  });

  test("real brights, not the normals repeated", () => {
    for (let i = 1; i < 7; i++) expect(def.tokens[`--ansi-${i + 8}`]).not.toBe(def.tokens[`--ansi-${i}`]);
  });

  test("greyscale glass ink; the wall glows in the accent, blue and red", () => {
    expect(def.tokens["--glass-shade"]).toBe("hsl(0, 0%, 2%)");
    const hue = (token) => Number(def.tokens[token].match(/[\d.]+/)[0]);
    expect(hue("--wall-a")).toBe(hue("--ctp-mauve"));
    expect(hue("--wall-b")).toBe(hue("--ctp-blue"));
    expect(hue("--wall-c")).toBe(hue("--ctp-red"));
  });
});

describe("the Gogh catalog (ui/themes/gogh.json)", () => {
  test("is Conch's picks as compact rows, A–Z", () => {
    for (const row of CATALOG) {
      expect(row).toHaveLength(22);
      const [name, v, author, ...colors] = row;
      expect(typeof name).toBe("string");
      expect(["d", "l"]).toContain(v);
      expect(typeof author).toBe("string");
      for (const c of colors) expect([name, c]).toEqual([name, expect.stringMatching(/^[0-9a-f]{6}$/)]);
    }
    const names = CATALOG.map((r) => r[0]);
    expect(names).toEqual([
      "Afterglow", "Aizen Dark", "Astrodark", "Atlas Ragnarok", "Berlin", "Black Metal", "Bloody", "Bogota",
      "Calamity", "Catppuccin Latte", "Catppuccin Mocha", "Cherry Midnight", "Clear Dark", "datum (dark)",
      "Default Dark", "Dot Gov", "Duskfox", "Eclipse", "Firewatch", "Grok Night", "Hybrid Lost", "Jellybeans",
      "JetBrains Islands Dark", "Kanagawa Dragon", "Kanso Ink", "Lucy", "Midnight Haze", "Monospace Dark",
      "Nachtschicht", "Neutron", "Nightfox", "Noche", "Ocean Dark", "One Dark", "One Light", "Oxblood", "Phd",
      "Rouge 2", "Shel", "Solarized Light", "Spacegray", "Subliminal", "Substrata", "Terafox", "Tinta",
      "Tokyo City Terminal Dark", "Tokyo Night Terminal Dark", "Tomorrow Night", "Ultra Dark", "Vague", "Venom",
      "Whimsy", "Wizzy Bright", "Wombat", "Yesterday", "Yorumi Abyss", "Zenbones Dark",
    ]);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  });

  test("ids are unique, and never collide with the built-in", () => {
    const ids = CATALOG.map((r) => fromGogh(r).id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id.startsWith("gogh:") && id.length > 5)).toBe(true);
  });

  test("every theme derives a complete token set, its ANSI verbatim", () => {
    for (const row of [...CATALOG, ...GOGH_ROWS]) {
      const src = fromGogh(row);
      expect(isSource(src)).toBe(true);
      const t = fromSource(src);
      expectComplete(t);
      expect(t.appearance).toBe(row[1] === "l" ? "light" : "dark");
      for (let i = 0; i < 16; i++) expect(t.tokens[`--ansi-${i}`]).toBe("#" + row[6 + i]);
      expect(t.tokens["--magenta"]).toBe("#" + row[6 + 5]);
    }
  });

  test("the accent is the theme's blue, or its bright blue when blue can't hold 3:1", () => {
    let brights = 0;
    for (const row of [...CATALOG, ...GOGH_ROWS]) {
      const src = fromGogh(row);
      const a = autoAccent(src);
      if (contrast(src.ansi[4], src.background) >= 3) expect(a).toBe(src.ansi[4]);
      else {
        expect(a).toBe(src.ansi[12]);
        brights++;
      }
    }
    expect(brights).toBeGreaterThan(0);
    expect(autoAccent(DEFAULT_SOURCE)).toBe(DEFAULT_SOURCE.accent);
  });

  test("the cards draw from the source alone", () => {
    const src = fromGogh(goghRow("Gruvbox Dark"));
    expect(cardColors(src)).toEqual({
      base: src.background, accent: autoAccent(src), green: src.ansi[2], text: src.foreground, blue: src.ansi[4],
    });
  });

  test("the four Catppuccin rows themes.js embeds for the migration are Gogh's", () => {
    // Latte and Mocha still ship; the other two are pinned here, verbatim.
    const rows = [
      CATALOG.find((r) => r[0] === "Catppuccin Latte"),
      CATALOG.find((r) => r[0] === "Catppuccin Mocha"),
      ["Catppuccin Macchiato", "d", "Catppuccin", "24273a", "cad3f5", "f4dbd6", "494d64", "ed8796", "a6da95", "eed49f", "8aadf4", "f5bde6", "8bd5ca", "a5adcb", "5b6078", "ec7486", "8ccf7f", "e1c682", "78a1f6", "f2a9dd", "63cbc0", "b8c0e0"],
      ["Catppuccin Frappe", "d", "Catppuccin", "303446", "c6d0f5", "f2d5cf", "51576d", "e78284", "a6d189", "e5c890", "8caaee", "f4b8e4", "81c8be", "a5adce", "626880", "e67172", "8ec772", "d9ba73", "7b9ef0", "f2a4db", "5abfb5", "b5bfe2"],
    ];
    expect(Object.values(LEGACY_CATPPUCCIN)).toHaveLength(rows.length);
    for (const row of rows) expect(LEGACY_CATPPUCCIN[slug(row[0])]).toEqual(row);
  });

  test("a name's slug drops accents and punctuation", () => {
    expect(slug("Catppuccin Frappé")).toBe("catppuccin-frappe");
    expect(slug("Tokyo Night (Storm)")).toBe("tokyo-night-storm");
    expect(fromGogh(goghRow("TokyoNight")).id).toBe("gogh:tokyonight");
  });
});

describe("migrating retired theme ids", () => {
  test("both neutrals become Default", () => {
    expect(migrateThemeId("neutral-dark")).toEqual({ theme: "default", themeSource: null });
    expect(migrateThemeId("neutral-light")).toEqual({ theme: "default", themeSource: null });
  });

  test("each Catppuccin flavour becomes Gogh's, with its colors, and resolves without the catalog", () => {
    for (const [old, name, appearance] of [
      ["catppuccin-mocha", "Catppuccin Mocha", "dark"],
      ["catppuccin-macchiato", "Catppuccin Macchiato", "dark"],
      ["catppuccin-frappe", "Catppuccin Frappe", "dark"],
      ["catppuccin-latte", "Catppuccin Latte", "light"],
    ]) {
      const { theme, themeSource } = migrateThemeId(old);
      expect(theme).toBe(`gogh:${old}`);
      expect(themeSource).toEqual(fromGogh(LEGACY_CATPPUCCIN[old]));
      expect(themeSource.name).toBe(name);
      const t = resolveTheme(theme, themeSource);
      expect([old, t.id, t.appearance]).toEqual([old, theme, appearance]);
    }
    expect(resolveTheme(...Object.values(migrateThemeId("catppuccin-mocha"))).tokens["--ctp-base"])
      .toBe("hsl(240, 21%, 15%)"); // Mocha's own base
  });

  test("current ids stay as they are", () => {
    for (const id of ["default", "gogh:nord", undefined, "", "imported:x"]) expect(migrateThemeId(id)).toBe(null);
  });
});

describe("color math", () => {
  test("hexToRgb forms", () => {
    expect(hexToRgb("#1e1e2e")).toEqual({ r: 30, g: 30, b: 46 });
    expect(hexToRgb("cdd6f4")).toEqual({ r: 205, g: 214, b: 244 });
    expect(hexToRgb("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(hexToRgb("#1e1e2eff")).toEqual({ r: 30, g: 30, b: 46 });
    expect(() => hexToRgb("#12")).toThrow();
  });
  test("rgbToHsl matches the known Mocha conversions", () => {
    expect(rgbToHsl({ r: 30, g: 30, b: 46 })).toEqual([240, 21, 15]); // base
    expect(rgbToHsl({ r: 243, g: 139, b: 168 })).toEqual([343, 81, 75]); // red
    expect(rgbToHsl({ r: 0, g: 0, b: 0 })).toEqual([0, 0, 0]);
  });
  test("mix endpoints and midpoint", () => {
    const a = { r: 0, g: 0, b: 0 }, b = { r: 100, g: 200, b: 50 };
    expect(mix(a, b, 0)).toEqual(a);
    expect(mix(a, b, 1)).toEqual(b);
    expect(mix(a, b, 0.5)).toEqual({ r: 50, g: 100, b: 25 });
  });
  test("mixOklab endpoints, and greys stay grey", () => {
    expect(mixOklab("#1e1e2e", "#cdd6f4", 0)).toBe("#1e1e2e");
    expect(mixOklab("#1e1e2e", "#cdd6f4", 1)).toBe("#cdd6f4");
    const [r, g, b] = mixOklab("#1f1f1f", "#e0e0e0", 0.5).match(/[0-9a-f]{2}/g);
    expect(r).toBe(g);
    expect(g).toBe(b);
  });
  test("contrast is WCAG's", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#777777")).toBeCloseTo(1, 5);
    expect(contrast("#ffffff", "#767676")).toBeGreaterThan(4.5);
  });
  test("luminance calls light and dark right", () => {
    expect(luminance({ r: 30, g: 30, b: 46 })).toBeLessThan(0.5);
    expect(luminance({ r: 239, g: 241, b: 245 })).toBeGreaterThan(0.5);
  });
});

// The state colours as text (design/plans/iphone-redesign.md, Q16 and Q30):
// the iPhone's --m-waiting/-working/-done/-error read these. A light theme's
// state hue darkens (same hue and saturation) until it reads on white; a dark
// theme's is the palette slot as it is. There is no built-in light theme, so
// the light source is the one design/iphone/kit.css's .light describes:
// Default's palette run as a light source, its --ctp-* parsed from the kit.
describe("state text tokens", () => {
  const STATES = { waiting: "peach", working: "blue", done: "green", error: "red" };
  const KIT = readFileSync(new URL("../../design/iphone/kit.css", import.meta.url), "utf8");
  const kitLight = KIT.slice(KIT.indexOf("\n.light {"), KIT.indexOf("}", KIT.indexOf("\n.light {")));
  const palette = Object.fromEntries(
    [...kitLight.matchAll(/--ctp-([a-z0-9]+):\s*hsl\(([\d.]+), ([\d.]+)%, ([\d.]+)%\)/g)]
      .map(([, k, h, s, l]) => [k, [Number(h), Number(s), Number(l)]]),
  );
  const defLight = makeTheme({ id: "default-light", name: "Default (light)", appearance: "light", palette });
  const WHITE = "#ffffff";
  const hsl3 = (v) => v.match(/[\d.]+/g).slice(0, 3).map(Number);
  const lightRows = CATALOG.filter((r) => r[1] === "l");
  const SAMPLE = ["Catppuccin Latte", "Builtin Solarized Light", "Atom One Light", "Ayu Light", "Adwaita Light", "Dayfox"];

  test("the kit's light source is Default's palette, every slot", () => {
    expect(Object.keys(palette).sort()).toEqual([...PALETTE_KEYS].sort());
    expect(palette.peach).toEqual([20, 62, 46]); // 4.38:1 on white: the pair accessibility G flags
  });

  test("every theme defines them, as hsl()", () => {
    for (const t of [def, defLight]) {
      for (const s of Object.keys(STATES)) expect(t.tokens[`--state-${s}-text`]).toMatch(HSL);
    }
    for (const s of Object.keys(STATES)) expect(TOKENS).toContain(`--state-${s}-text`);
  });

  test("Default as a light source: waiting is hsl(20, 62%, 42%), 5.1:1 on white (Q16)", () => {
    const [h, s, l] = hsl3(defLight.tokens["--state-waiting-text"]);
    expect([h, s]).toEqual([20, 62]);
    expect(Math.abs(l - 42)).toBeLessThanOrEqual(1);
    expect(contrast(hexOf(defLight, "--state-waiting-text"), WHITE)).toBeCloseTo(5.1, 1);
  });

  test("in a light theme each state keeps its hue and saturation and reads on white", () => {
    for (const t of [defLight, ...lightRows.map((r) => fromSource(fromGogh(r)))]) {
      for (const [s, slot] of Object.entries(STATES)) {
        const token = `--state-${s}-text`;
        const [h, sat, l] = hsl3(t.tokens[token]);
        const [ph, ps, pl] = hsl3(t.tokens[`--ctp-${slot}`]);
        expect([t.name, token, h, sat]).toEqual([t.name, token, ph, ps]);
        expect(l).toBeLessThanOrEqual(pl); // only ever darker
        expect([t.name, token, contrast(hexOf(t, token), WHITE) >= 4.5]).toEqual([t.name, token, true]);
      }
    }
  });

  test("a light state that already reads on white is left as it is", () => {
    for (const t of [defLight, ...lightRows.map((r) => fromSource(fromGogh(r)))]) {
      for (const [s, slot] of Object.entries(STATES)) {
        if (contrast(hexOf(t, `--ctp-${slot}`), WHITE) >= 4.5) {
          expect([t.name, s, t.tokens[`--state-${s}-text`]]).toEqual([t.name, s, t.tokens[`--ctp-${slot}`]]);
        }
      }
    }
  });

  test("a sample of Gogh light themes, by name", () => {
    for (const name of SAMPLE) {
      const row = CATALOG.find((r) => r[0] === name) ?? goghRow(name);
      expect([name, row?.[1]]).toEqual([name, "l"]);
      const t = fromSource(fromGogh(row));
      for (const s of Object.keys(STATES)) {
        expect([name, s, contrast(hexOf(t, `--state-${s}-text`), WHITE) >= 4.5]).toEqual([name, s, true]);
      }
    }
  });

  test("a dark theme keeps the palette's hue as it is", () => {
    for (const t of [def, ...CATALOG.filter((r) => r[1] === "d").map((r) => fromSource(fromGogh(r)))]) {
      for (const [s, slot] of Object.entries(STATES)) {
        expect([t.name, s, t.tokens[`--state-${s}-text`]]).toEqual([t.name, s, t.tokens[`--ctp-${slot}`]]);
      }
    }
  });

  // The desktop paints none of them: only the phone's sheets may read them.
  test("nothing outside ui/mobile.css and ui/mobile/ reads --state-*-text", () => {
    const UI = new URL("../", import.meta.url).pathname;
    const files = [
      ...readdirSync(UI + "src", { recursive: true }).filter((f) => /\.(js|css|html)$/.test(f)).map((f) => "src/" + f),
      ...readdirSync(UI).filter((f) => f.endsWith(".css") && f !== "mobile.css"),
      "index.html",
    ];
    const READ = /var\(\s*--state-[a-z]+-text\b/;
    const readers = files.filter((f) => READ.test(readFileSync(UI + f, "utf8")));
    expect(readers).toEqual([]);
    expect(READ.test(readFileSync(UI + "mobile.css", "utf8"))).toBe(true);
  });
});

// The iPhone's colour roles (ui/mobile.css, the html.mobile blocks): kit.css's
// --k-* as --m-*, resolved here against a theme's tokens the way the browser
// would, so the waiting word's contrast on a cell is measured, dark and light.
describe("the iPhone's colour roles (ui/mobile.css)", () => {
  const CSS = readFileSync(new URL("../mobile.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ");
  const HTML = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  /// The declarations of every top-level block whose selector is exactly `sel`.
  const block = (sel) => {
    const out = {};
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (const [, pre, body] of CSS.matchAll(re)) {
      if (pre.trim().replace(/\s+/g, " ") !== sel) continue;
      for (const [, k, v] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[k] = v.trim();
    }
    return out;
  };
  // index.html's chrome aliases (--text: var(--ctp-text) …).
  const aliases = Object.fromEntries([...HTML.matchAll(/(--[\w-]+):\s*(var\(--ctp-[\w-]+\));/g)].map(([, k, v]) => [k, v]));
  const DARK = block("html.mobile");
  const LIGHT = { ...DARK, ...block('html.mobile[data-appearance="light"]') };
  const CONTRAST = block('html.mobile[data-contrast="more"]');
  const kitLight = (() => {
    const KIT = readFileSync(new URL("../../design/iphone/kit.css", import.meta.url), "utf8");
    const at = KIT.indexOf("\n.light {");
    const body = KIT.slice(at, KIT.indexOf("}", at));
    const palette = Object.fromEntries([...body.matchAll(/--ctp-([a-z0-9]+):\s*hsl\(([\d.]+), ([\d.]+)%, ([\d.]+)%\)/g)]
      .map(([, k, h, s, l]) => [k, [Number(h), Number(s), Number(l)]]));
    return makeTheme({ id: "default-light", name: "Default (light)", appearance: "light", palette });
  })();

  /// A colour expression → hex, for what the roles use: var(), hex, hsl()
  /// and color-mix(in oklab, a [p%], b [q%]) of opaque colours.
  function resolve(expr, theme, roles) {
    expr = expr.trim();
    let m;
    if ((m = expr.match(/^var\((--[\w-]+)\)$/))) {
      const name = m[1];
      const v = roles[name] ?? theme.tokens[name] ?? aliases[name];
      if (v == null) throw new Error(`unresolved ${name}`);
      return resolve(v, theme, roles);
    }
    if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(expr)) {
      const { r, g, b } = hexToRgb(expr);
      return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
    }
    if (/^hsl\(/.test(expr)) return hslToHex(expr);
    if ((m = expr.match(/^color-mix\(in oklab,\s*(.+)\)$/))) {
      const [a, b] = splitTop(m[1]);
      const pa = a.match(/\s([\d.]+)%$/), pb = b.match(/\s([\d.]+)%$/);
      const ca = pa ? a.slice(0, pa.index) : a, cb = pb ? b.slice(0, pb.index) : b;
      const t = pb ? Number(pb[1]) / 100 : pa ? 1 - Number(pa[1]) / 100 : 0.5;
      return mixOklab(resolve(ca, theme, roles), resolve(cb, theme, roles), t);
    }
    throw new Error(`can't resolve ${expr}`);
  }
  function splitTop(s) {
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      else if (s[i] === "," && depth === 0) return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
    }
    throw new Error(`no comma in ${s}`);
  }

  test("kit.css's roles are all there, as --m-*", () => {
    for (const r of ["screen", "cell", "cell-press", "sep", "label", "label-2", "label-3", "tint", "on-tint",
      "fill", "fill-2", "waiting", "working", "done", "error", "glass-thin"]) {
      expect([r, DARK[`--m-${r}`]]).toEqual([r, expect.any(String)]);
    }
    for (const s of ["waiting", "working", "done", "error"]) expect(DARK[`--m-${s}`]).toBe(`var(--state-${s}-text)`);
    // The existing glass recipe stays.
    for (const g of ["bg", "filter", "shadow", "shine"]) expect(block("html.mobile, html.ipad")[`--m-glass-${g}`]).toBeTruthy();
  });

  test("the roles carry no palette literal: colours come from the theme", () => {
    for (const [k, v] of Object.entries({ ...DARK, ...CONTRAST })) {
      expect([k, /hsla?\(|rgba?\(/.test(v)]).toEqual([k, false]);
    }
  });

  test("Increase Contrast steps the labels up, hardens the hairline, densifies the glass and moves the tint", () => {
    expect(CONTRAST["--m-label-2"]).toBe("var(--ctp-subtext1)");
    expect(CONTRAST["--m-label-3"]).toBe("var(--ctp-subtext0)");
    expect(CONTRAST["--m-sep"]).toBe("var(--ctp-overlay1)");
    expect(CONTRAST["--m-glass-bg"]).toMatch(/80%|60%/);
    expect(CONTRAST["--m-glass-shadow"]).toContain("inset 0 0 0 1px");
    expect(CONTRAST["--m-tint"]).toContain("var(--accent)");
  });

  test("the badge's number on peach is white in light", () => {
    expect(resolve(LIGHT["--m-on-waiting"], kitLight, LIGHT)).toBe("#ffffff");
    expect(contrast(resolve("var(--m-waiting)", kitLight, LIGHT), "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  test("waiting text on a cell reads at 4.5:1 or better, dark and light", () => {
    const pairs = [[def, DARK], [kitLight, LIGHT], [def, { ...DARK, ...CONTRAST }], [kitLight, { ...LIGHT, ...CONTRAST }],
      ...CATALOG.filter((r) => r[1] === "l").map((r) => [fromSource(fromGogh(r)), LIGHT])];
    for (const [theme, roles] of pairs) {
      for (const s of ["waiting", "error"]) {
        const c = contrast(resolve(`var(--m-${s})`, theme, roles), resolve("var(--m-cell)", theme, roles));
        expect([theme.name, s, c >= 4.5]).toEqual([theme.name, s, true]);
      }
    }
  });
});
