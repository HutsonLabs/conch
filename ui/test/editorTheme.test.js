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

// --- Diagnostics via @codemirror/lint -------------------------------------
//
// Lint's base theme paints squiggles, gutter markers and panel rows in its
// own fixed colours (SVG data URLs for the underlines and markers). The app
// theme overrides every one with the palette, so the four severities read
// the same in the editor, the header counts and the terminal.

const SEVERITY_VAR = {
  error: "var(--ctp-red)", warning: "var(--ctp-yellow)",
  info: "var(--ctp-sapphire)", hint: "var(--ctp-subtext0)",
};

test("every lint severity is themed from the palette, in squiggle, marker and panel row", () => {
  for (const [sev, v] of Object.entries(SEVERITY_VAR)) {
    const range = themeSpec[`.cm-lintRange-${sev}`];
    expect(range.textDecoration).toContain(v);
    // Lint's own SVG underline would otherwise draw beneath ours.
    expect(range.backgroundImage).toBe("none");
    expect(themeSpec[`.cm-lint-marker-${sev}`].backgroundColor).toBe(v);
    expect(themeSpec[`.cm-diagnostic-${sev}`].borderLeft).toContain(v);
    expect(themeSpec[`.cm-lintPoint-${sev}::after`].borderBottomColor).toBe(v);
  }
});

test("the gutter marker is a palette dot, not lint's stock glyph", () => {
  // `content: none` cancels the SVG the base theme puts on the element.
  for (const sev of ["error", "warning", "info"]) {
    expect(themeSpec[`.cm-lint-marker-${sev}`].content).toBe("none");
  }
  expect(themeSpec[".cm-lint-marker"].borderRadius).toBe("50%");
  expect(themeSpec[".cm-gutter-lint"]).toBeTruthy();
});

test("the lint tooltip and Problems panel are themed", () => {
  expect(themeSpec[".cm-tooltip.cm-tooltip-lint"]).toBeTruthy();
  expect(themeSpec[".cm-panel.cm-panel-lint ul"]).toBeTruthy();
  // Lint's dark-mode base rules carry an extra class; the override has to
  // match that specificity or the stock grey wins in every dark theme.
  expect(themeSpec["&.cm-editor .cm-panel.cm-panel-lint ul [aria-selected]"]).toBeTruthy();
  expect(themeSpec["&.cm-editor .cm-panel.cm-panel-lint ul:focus [aria-selected]"]).toBeTruthy();
  expect(themeSpec["&.cm-editor .cm-lintRange-active"]).toBeTruthy();
});

test("the hand-drawn squiggle and gutter-dot rules are gone", () => {
  expect(Object.keys(themeSpec).some((s) => s.includes(".cm-lsp-"))).toBe(false);
});

test("ghost text is dim and italic, and never catches the pointer", () => {
  // The inline suggestion (ghostTextUi.js) must read as "not yet typed":
  // half strength and italic, in the same face as the code around it.
  const ghost = themeSpec[".cm-ghost-text"];
  expect(ghost).toBeTruthy();
  expect(ghost.opacity).toBe(".5");
  expect(ghost.fontStyle).toBe("italic");
  expect(ghost.pointerEvents).toBe("none");
  // Multi-line suggestions keep their line breaks.
  expect(ghost.whiteSpace).toBe("pre");
});
