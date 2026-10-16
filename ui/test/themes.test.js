// The themes (ui/src/themes.js): one built-in, Default, and Gogh's catalog,
// every one of them derived from a 19-color source by fromSource. Pinned
// here: every theme is a *complete* token set (a missing token would silently
// leave the previous theme's value painted on :root); Default reproduces the
// Neutral Dark greys it replaced and clears the contrast floors; the catalog
// file has the shape scripts/sync-gogh.mjs writes; and every stored id —
// including the retired ones — resolves to something.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
  mix,
  mixOklab,
  luminance,
} from "../src/themes.js";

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
    const nord = fromGogh(CATALOG.find((r) => r[0] === "Nord"));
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
  test("is every Gogh theme as a compact row, A–Z", () => {
    expect(CATALOG.length).toBe(1250);
    for (const row of CATALOG) {
      expect(row).toHaveLength(22);
      const [name, v, author, ...colors] = row;
      expect(typeof name).toBe("string");
      expect(["d", "l"]).toContain(v);
      expect(typeof author).toBe("string");
      for (const c of colors) expect([name, c]).toEqual([name, expect.stringMatching(/^[0-9a-f]{6}$/)]);
    }
    const names = CATALOG.map((r) => r[0]);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  });

  test("ids are unique, and never collide with the built-in", () => {
    const ids = CATALOG.map((r) => fromGogh(r).id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id.startsWith("gogh:") && id.length > 5)).toBe(true);
  });

  test("every theme derives a complete token set, its ANSI verbatim", () => {
    for (const row of CATALOG) {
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
    for (const row of CATALOG) {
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
    const src = fromGogh(CATALOG.find((r) => r[0] === "Gruvbox Dark"));
    expect(cardColors(src)).toEqual({
      base: src.background, accent: autoAccent(src), green: src.ansi[2], text: src.foreground, blue: src.ansi[4],
    });
  });

  test("the four Catppuccin rows themes.js embeds for the migration match the catalog's", () => {
    for (const row of Object.values(LEGACY_CATPPUCCIN)) {
      expect(CATALOG.find((r) => r[0] === row[0])).toEqual(row);
    }
  });

  test("a name's slug drops accents and punctuation", () => {
    expect(slug("Catppuccin Frappé")).toBe("catppuccin-frappe");
    expect(slug("Tokyo Night (Storm)")).toBe("tokyo-night-storm");
    expect(fromGogh(CATALOG.find((r) => r[0] === "TokyoNight")).id).toBe("gogh:tokyonight");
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
      expect(themeSource).toEqual(fromGogh(CATALOG.find((r) => r[0] === name)));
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
