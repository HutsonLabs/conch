// Pins ui/src/mobileIcons.js against the iPhone mockups (design/iphone/):
// every `.i-*` icon a mockup page uses has a glyph in KIT_ICONS, drawn as
// kit.css draws it (design/plans/iphone-redesign.md §3, "Glyphs up front",
// F3), so no screen slice has to add one.
import { test, expect } from "bun:test";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { ICONS, KIT_ICONS, kitIcon } from "../src/mobileIcons.js";

const DESIGN = join(import.meta.dir, "..", "..", "design", "iphone");

/// Every `i-name` in a class attribute of a mockup page.
function mockupIcons() {
  const names = new Set();
  for (const f of readdirSync(DESIGN).filter((f) => f.endsWith(".html"))) {
    const html = readFileSync(join(DESIGN, f), "utf8");
    for (const [, cls] of html.matchAll(/class="([^"]*)"/g)) {
      for (const [, n] of cls.matchAll(/(?:^|\s)i-([a-z0-9-]+)/g)) names.add(n);
    }
  }
  return [...names].sort();
}

/// Every `.i-name` kit.css defines.
function kitDefined() {
  const css = readFileSync(join(DESIGN, "kit.css"), "utf8");
  return [...new Set([...css.matchAll(/^\.i-([a-z0-9-]+)\s*\{/gm)].map((m) => m[1]))].sort();
}

test("the scan finds the mockups' icons (the D-pad, the filter, the tab bar's)", () => {
  const names = mockupIcons();
  for (const n of ["dpad", "filter", "now", "projects", "settings", "chevron-right", "ellipsis"]) {
    expect(names).toContain(n);
  }
});

test("every icon a mockup uses has a glyph", () => {
  const missing = mockupIcons().filter((n) => !KIT_ICONS[n]);
  expect(missing).toEqual([]);
});

test("every icon kit.css defines has a glyph, and nothing else is in the set", () => {
  expect(Object.keys(KIT_ICONS).sort()).toEqual(kitDefined());
});

test("each glyph is static, hidden from VoiceOver, and drawn in currentColor", () => {
  for (const [name, svg] of Object.entries(KIT_ICONS)) {
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain("currentColor");
    // Black only inside a mask (the cut-out), never as the ink.
    expect(svg.replace(/<mask[\s\S]*?<\/mask>/g, "")).not.toContain("black");
    expect(svg).toContain(`class="mi ki ki-${name}"`);
  }
});

test("a masked glyph's mask id is its own, so two different icons on a page don't share one", () => {
  const ids = Object.values(KIT_ICONS).flatMap((s) => [...s.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  expect(new Set(ids).size).toBe(ids.length);
});

test("kitIcon looks a glyph up by its mockup name, and an unknown name is empty, never data", () => {
  expect(kitIcon("dpad")).toBe(KIT_ICONS.dpad);
  expect(kitIcon("i-dpad")).toBe(KIT_ICONS.dpad);
  expect(kitIcon("<img onerror>")).toBe("");
});

test("today's glyphs are untouched (their callers keep working)", () => {
  for (const k of ["back", "chev", "plus", "x", "more", "search", "server", "term", "kbd", "kbdDown", "ret", "check", "claude", "fileOpen"]) {
    expect(typeof ICONS[k]).toBe("string");
  }
});
