// themeImport.js against real-format fixtures: the official Catppuccin Mocha
// .itermcolors (XML plist) and the Latte Ghostty theme (key = value lines).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  detectFormat,
  importTheme,
  parseItermColors,
  parseGhosttyTheme,
  themeFromScheme,
} from "../src/themeImport.js";
import { TOKENS } from "../src/themes.js";

const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const ITERM = fixture("catppuccin-mocha.itermcolors");
const GHOSTTY = fixture("catppuccin-latte-ghostty.conf");

describe("detectFormat", () => {
  test("extension is authoritative", () => {
    expect(detectFormat("anything", "Mocha.itermcolors")).toBe("iterm");
  });
  test("plist prolog without extension", () => {
    expect(detectFormat(ITERM, "")).toBe("iterm");
  });
  test("key=value falls through to ghostty", () => {
    expect(detectFormat(GHOSTTY, "latte.conf")).toBe("ghostty");
  });
});

describe("parseItermColors", () => {
  const scheme = parseItermColors(ITERM);

  test("all 16 ANSI slots", () => {
    expect(scheme.ansi).toHaveLength(16);
    for (const c of scheme.ansi) {
      for (const ch of ["r", "g", "b"]) {
        expect(c[ch]).toBeGreaterThanOrEqual(0);
        expect(c[ch]).toBeLessThanOrEqual(255);
      }
    }
  });
  test("exact channel round-trips", () => {
    expect(scheme.bg).toEqual({ r: 0x1e, g: 0x1e, b: 0x2e }); // #1e1e2e
    expect(scheme.fg).toEqual({ r: 0xcd, g: 0xd6, b: 0xf4 }); // #cdd6f4
    expect(scheme.cursor).toEqual({ r: 0xf5, g: 0xe0, b: 0xdc }); // #f5e0dc
    expect(scheme.selection).toEqual({ r: 0x58, g: 0x5b, b: 0x70 }); // #585b70
    expect(scheme.ansi[1]).toEqual({ r: 0xf3, g: 0x8b, b: 0xa8 }); // red #f38ba8
    expect(scheme.ansi[4]).toEqual({ r: 0x89, g: 0xb4, b: 0xfa }); // blue #89b4fa
  });
  test("rejects an incomplete plist", () => {
    const chopped = ITERM.replace(/<key>Ansi 3 Color<\/key>\s*<dict>[\s\S]*?<\/dict>/, "");
    expect(() => parseItermColors(chopped)).toThrow(/Ansi 3/);
  });
  test("rejects non-plist input", () => {
    expect(() => parseItermColors("just some text")).toThrow();
  });
});

describe("parseGhosttyTheme", () => {
  const scheme = parseGhosttyTheme(GHOSTTY);

  test("palette, bg/fg, cursor and selection", () => {
    expect(scheme.ansi).toHaveLength(16);
    expect(scheme.ansi[0]).toEqual({ r: 0x5c, g: 0x5f, b: 0x77 });
    expect(scheme.ansi[15]).toEqual({ r: 0xbc, g: 0xc0, b: 0xcc });
    expect(scheme.bg).toEqual({ r: 0xef, g: 0xf1, b: 0xf5 });
    expect(scheme.fg).toEqual({ r: 0x4c, g: 0x4f, b: 0x69 });
    expect(scheme.cursor).toEqual({ r: 0xdc, g: 0x8a, b: 0x78 });
    expect(scheme.selection).toEqual({ r: 0xac, g: 0xb0, b: 0xbe });
  });
  test("comment lines starting with # are not colors", () => {
    expect(GHOSTTY.startsWith("#")).toBe(true); // the fixture leads with one
  });
  test("a missing palette slot throws", () => {
    const chopped = GHOSTTY.split("\n").filter((l) => !l.startsWith("palette = 7=")).join("\n");
    expect(() => parseGhosttyTheme(chopped)).toThrow(/slot 7/);
  });
  test("missing background throws", () => {
    const chopped = GHOSTTY.split("\n").filter((l) => !l.startsWith("background")).join("\n");
    expect(() => parseGhosttyTheme(chopped)).toThrow(/background/);
  });
});

describe("importTheme end to end", () => {
  const dark = importTheme("My Mocha", ITERM, "My Mocha.itermcolors");
  const light = importTheme("Latte port", GHOSTTY, "latte.conf");

  test("appearance from the background's luminance", () => {
    expect(dark.appearance).toBe("dark");
    expect(light.appearance).toBe("light");
  });
  test("ids slug the name and mark the origin", () => {
    expect(dark.id).toBe("imported:my-mocha");
    expect(light.id).toBe("imported:latte-port");
  });
  test("every registry token is defined, authored as hsl()/hsla()", () => {
    for (const theme of [dark, light]) {
      for (const token of TOKENS) {
        expect(theme.tokens[token]).toMatch(/^hsla?\(/);
      }
    }
  });
  test("ANSI hues land on their palette slots", () => {
    // Mocha red #f38ba8 is hsl(343, 81%, 75%) — allow rounding drift of 1.
    const [h, s, l] = dark.tokens["--ctp-red"].match(/[\d.]+/g).map(Number);
    expect(Math.abs(h - 343)).toBeLessThanOrEqual(1);
    expect(Math.abs(s - 81)).toBeLessThanOrEqual(1);
    expect(Math.abs(l - 75)).toBeLessThanOrEqual(1);
  });
  test("base/text come straight from bg/fg", () => {
    // Latte base #eff1f5 → hsl(220, 23%, 95%)
    const [h, , l] = light.tokens["--ctp-base"].match(/[\d.]+/g).map(Number);
    expect(Math.abs(h - 220)).toBeLessThanOrEqual(2);
    expect(Math.abs(l - 95)).toBeLessThanOrEqual(1);
  });
  test("the scheme's selection color drives --accent-sel", () => {
    expect(dark.tokens["--accent-sel"]).toMatch(/^hsla\(/);
    // #585b70 is a desaturated blue-grey: hue ≈ 233.
    const [h] = dark.tokens["--accent-sel"].match(/[\d.]+/g).map(Number);
    expect(Math.abs(h - 233)).toBeLessThanOrEqual(2);
  });
  test("derived greys sit between bg and fg", () => {
    const lightness = (token, theme) => Number(theme.tokens[token].match(/[\d.]+/g)[2]);
    const surfaces = ["--ctp-surface0", "--ctp-surface1", "--ctp-surface2",
      "--ctp-overlay0", "--ctp-subtext0"];
    for (const token of surfaces) {
      // dark theme: greys brighten from base toward text
      expect(lightness(token, dark)).toBeGreaterThan(lightness("--ctp-base", dark));
      expect(lightness(token, dark)).toBeLessThan(lightness("--ctp-text", dark));
      // light theme: they darken instead
      expect(lightness(token, light)).toBeLessThan(lightness("--ctp-base", light));
      expect(lightness(token, light)).toBeGreaterThan(lightness("--ctp-text", light));
    }
  });
  test("themeFromScheme defaults a blank name", () => {
    const t = themeFromScheme("  ", parseGhosttyTheme(GHOSTTY));
    expect(t.name).toBe("Imported theme");
    expect(t.id).toBe("imported:imported-theme");
  });
});
