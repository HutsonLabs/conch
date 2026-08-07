// Registry integrity: every theme is a *complete* token set (a missing token
// would silently leave the previous theme's value painted on :root), every
// color is authored hsl()/hsla(), and the follow-system defaults resolve.
import { describe, expect, test } from "bun:test";
import {
  BUILTIN_THEMES,
  TOKENS,
  PALETTE_KEYS,
  SEMANTIC_KEYS,
  DEFAULT_THEME_ID,
  allThemes,
  resolveTheme,
  makeTheme,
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

  test("resolveTheme falls back to the default for unknown ids", () => {
    expect(resolveTheme("no-such-theme").id).toBe(DEFAULT_THEME_ID);
    expect(resolveTheme("catppuccin-latte").id).toBe("catppuccin-latte");
  });

  test("allThemes appends imported themes after the built-ins", () => {
    const fake = makeTheme({
      id: "imported:x", name: "X", appearance: "dark",
      palette: Object.fromEntries(PALETTE_KEYS.map((k) => [k, [0, 0, 50]])),
    });
    const list = allThemes([fake]);
    expect(list).toHaveLength(BUILTIN_THEMES.length + 1);
    expect(list.at(-1).id).toBe("imported:x");
    expect(resolveTheme("imported:x", [fake]).name).toBe("X");
  });

  test("the shipped follow-system pair exists on both sides", () => {
    expect(BUILTIN_THEMES.find((t) => t.id === "catppuccin-latte").appearance).toBe("light");
    expect(BUILTIN_THEMES.find((t) => t.id === DEFAULT_THEME_ID).appearance).toBe("dark");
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
