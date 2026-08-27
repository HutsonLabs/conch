// The editor's CodeMirror theme actually builds (ui/src/editorTheme.js).
//
// This exists because 26.8.55 shipped an editor that rendered nothing, for
// every file type, from one bad selector. `EditorView.theme` runs its spec
// through StyleModule at construction, StyleModule *throws* on a selector it
// can't parse, and baseExtensions() builds the theme for every file — so the
// throw meant no EditorState was ever created. Nothing caught it: the unit
// tests never built the theme, and `bun build` only proves it parses.
//
// The offending selector was `&light`, which is real, but only inside
// EditorView.baseTheme. In a plain theme() the `&` may only be followed by
// `.`, `:`, a space, or a comma.
import { test, expect } from "bun:test";
import { themeSpec, buildTheme } from "../src/editorTheme.js";

test("the theme builds for both appearances", () => {
  // The actual regression: this threw RangeError before the fix.
  expect(() => buildTheme(true)).not.toThrow();
  expect(() => buildTheme(false)).not.toThrow();
});

test("every selector in the spec is one StyleModule accepts", () => {
  // Belt and braces: buildTheme above would catch a bad one, but this names
  // it, so a failure says which selector rather than just "RangeError".
  for (const sel of Object.keys(themeSpec)) {
    for (const part of sel.split(",")) {
      const s = part.trim();
      if (!s.startsWith("&")) continue;
      const next = s[1] ?? "";
      expect({ selector: s, next }).toEqual({
        selector: s,
        next: [".", ":", " ", ""].includes(next) ? next : "&light/&dark are baseTheme-only",
      });
    }
  }
});

test("the appearance-dependent markdown marker colour rides a css variable", () => {
  // Not an &light rule — that's what broke. themes.js/index.html paint
  // --md-syntax per appearance instead.
  expect(themeSpec[".cm-md-syntax"].color).toBe("var(--md-syntax)");
  expect(Object.keys(themeSpec).some((s) => /^&(light|dark)\b/.test(s))).toBe(false);
});

test("the spec still carries the rules the editor depends on", () => {
  // A refactor that silently dropped half the theme would otherwise pass the
  // "it builds" test above.
  for (const sel of ["&", ".cm-content", ".cm-activeLine", ".cm-gutters"]) {
    expect(themeSpec[sel]).toBeTruthy();
  }
  expect(Object.keys(themeSpec).length).toBeGreaterThan(40);
});
