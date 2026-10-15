// Registry integrity: every theme is a *complete* token set (a missing token
// would silently leave the previous theme's value painted on :root), every
// color is authored hsl()/hsla(), and every stored id resolves to one of them.
import { describe, expect, test } from "bun:test";
import {
  BUILTIN_THEMES,
  TOKENS,
  PALETTE_KEYS,
  SEMANTIC_KEYS,
  DEFAULT_THEME_ID,
  resolveTheme,
  hexToRgb,
  rgbToHsl,
  mix,
  luminance,
} from "../src/themes.js";

describe("registry integrity", () => {
  test("the six shipped themes", () => {
    expect(BUILTIN_THEMES.map((t) => t.id)).toEqual([
      "catppuccin-mocha", "catppuccin-macchiato", "catppuccin-frappe",
      "catppuccin-latte", "neutral-dark", "neutral-light",
    ]);
  });

  test("TOKENS covers the palette and the semantic set, no overlap", () => {
    expect(TOKENS).toHaveLength(PALETTE_KEYS.length + SEMANTIC_KEYS.length);
    expect(new Set(TOKENS).size).toBe(TOKENS.length);
  });

  for (const theme of BUILTIN_THEMES) {
    describe(theme.id, () => {
      test("names an appearance", () => {
        expect(["light", "dark"]).toContain(theme.appearance);
        expect(theme.name.length).toBeGreaterThan(0);
      });
      test("defines every token, hsl-authored", () => {
        for (const token of TOKENS) {
          expect(theme.tokens[token]).toBeDefined();
          expect(theme.tokens[token]).toMatch(/^hsla?\([\d.]+, [\d.]+%, [\d.]+%(, [\d.]+)?\)$/);
        }
      });
      test("defines nothing beyond the contract", () => {
        expect(Object.keys(theme.tokens).sort()).toEqual([...TOKENS].sort());
      });
      test("text/base lightness ordering matches the appearance", () => {
        const lightness = (token) => Number(theme.tokens[token].match(/[\d.]+/g)[2]);
        if (theme.appearance === "dark") {
          expect(lightness("--ctp-text")).toBeGreaterThan(lightness("--ctp-base"));
        } else {
          expect(lightness("--ctp-text")).toBeLessThan(lightness("--ctp-base"));
        }
      });
    });
  }

  // Unknown covers both a theme that left the registry and a leftover
  // "imported:*" id from the retired scheme import — neither may leave the app
  // themeless.
  test("resolveTheme falls back to the default for unknown ids", () => {
    expect(resolveTheme("no-such-theme").id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("imported:x").id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("catppuccin-latte").id).toBe("catppuccin-latte");
  });

  test("the picker offers both appearances", () => {
    expect(BUILTIN_THEMES.find((t) => t.id === "catppuccin-latte").appearance).toBe("light");
    expect(BUILTIN_THEMES.find((t) => t.id === DEFAULT_THEME_ID).appearance).toBe("dark");
  });
});

// The glass tokens are derived per theme, but Mocha and Latte must come out as
// docs/mockups/sidebar/index.html authors them (the mockup is the spec).
describe("glass tokens", () => {
  const glass = (id) => Object.fromEntries(
    Object.entries(resolveTheme(id).tokens).filter(([k]) => /^--(glass|wall)-/.test(k)));
  test("Mocha smokes exactly as the mockup's dark window", () => {
    expect(glass("catppuccin-mocha")).toEqual({
      "--glass-tint": "hsla(240, 21%, 14%, 0.48)", "--glass-rim": "hsla(0, 0%, 100%, 0.13)",
      "--glass-edge": "hsla(0, 0%, 100%, 0.07)", "--glass-shade": "hsl(240, 40%, 2%)",
      "--wall-a": "hsla(267, 84%, 62%, 0.42)", "--wall-b": "hsla(199, 76%, 52%, 0.3)",
      "--wall-c": "hsla(343, 81%, 60%, 0.22)",
    });
  });
  test("Latte frosts exactly as the mockup's light window", () => {
    expect(glass("catppuccin-latte")).toEqual({
      "--glass-tint": "hsla(0, 0%, 100%, 0.52)", "--glass-rim": "hsla(0, 0%, 100%, 0.75)",
      "--glass-edge": "hsla(230, 20%, 40%, 0.14)", "--glass-shade": "hsl(230, 30%, 30%)",
      "--wall-a": "hsla(266, 85%, 70%, 0.4)", "--wall-b": "hsla(197, 97%, 60%, 0.34)",
      "--wall-c": "hsla(22, 99%, 70%, 0.26)",
    });
  });
  test("the neutrals get greyscale ink", () => {
    expect(glass("neutral-dark")["--glass-shade"]).toBe("hsl(0, 0%, 2%)");
    expect(glass("neutral-light")["--glass-edge"]).toBe("hsla(0, 0%, 40%, 0.14)");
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
  test("luminance calls light and dark right", () => {
    expect(luminance({ r: 30, g: 30, b: 46 })).toBeLessThan(0.5);
    expect(luminance({ r: 239, g: 241, b: 245 })).toBeGreaterThan(0.5);
  });
});
