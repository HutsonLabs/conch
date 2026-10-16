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
import { themeSpec, HEAD_COLOR, HEAD_TEXT_WEIGHT, buildTheme } from "../src/editorTheme.js";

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

// --- The markdown margin ---------------------------------------------------

test("a prose buffer's line numbers are off until ⌘⌥L asks for them", () => {
  // Off by default — and off means the column is gone, not sitting there
  // invisible at full width: that was most of a prose buffer's margin, with
  // nothing in it. Up only with the class editor.js paints from the
  // editorProseLineNumbers preference. The pointer is deliberately not a way
  // in any more: reaching for the fold chevron is not a request to number the
  // paragraphs.
  expect(themeSpec["&.cm-prose .cm-lineNumbers"].width).toBe("0");
  expect(themeSpec["&.cm-prose.cm-md-linenums .cm-lineNumbers"].width).toBe("auto");
  expect(Object.keys(themeSpec).some((sel) => /:hover.*cm-lineNumbers/.test(sel))).toBe(false);
});

test("the heading level and the fold chevron share one slot", () => {
  // Same width, and the head gutter pulled back over the fold gutter by
  // exactly that width — any drift and the two sit side by side. The column
  // is set at the prose size, since the hash is the heading's own mark at the
  // heading's own scale: what it is wide enough for is ###### at body size.
  const col = themeSpec["&.cm-prose .cm-foldGutter, &.cm-prose .cm-md-headGutter"];
  expect(col.width).toBe("2.75rem");
  expect(col.fontSize).toBe(themeSpec["&.cm-prose .cm-content"].fontSize);
  expect(themeSpec["&.cm-prose .cm-md-headGutter"].marginLeft).toBe(`-${col.width}`);
  // …and it must not eat the click meant for the chevron underneath it.
  expect(themeSpec["&.cm-prose .cm-md-headGutter"].pointerEvents).toBe("none");
  // The chevron comes up where the hash was: right-aligned against the text
  // with the same padding, in a line box the height of a body line so it
  // sits on the first line of a heading that wrapped — a swap, not a
  // neighbour that used to appear a column to the left.
  const hash = themeSpec["&.cm-prose .cm-md-headGutter .cm-gutterElement"];
  const fold = themeSpec["&.cm-prose .cm-foldGutter .cm-gutterElement"];
  expect(fold.padding).toBe(hash.padding);
  expect(fold.textAlign).toBe("right");
  expect(hash.textAlign).toBe("right");
  expect(fold.lineHeight).toBe(themeSpec["&.cm-prose .cm-content"].lineHeight);
  expect(fold.opacity).toBe("0");
  expect(themeSpec["&.cm-prose .cm-gutters:hover .cm-foldGutter .cm-gutterElement"].opacity).toBe("1");
  expect(themeSpec["&.cm-prose .cm-gutters:hover .cm-md-headGutter"].opacity).toBe("0");
});

test("the margin is set in the interface face", () => {
  expect(themeSpec["&.cm-prose .cm-gutters"].fontFamily).toBe("var(--font-ui)");
});

test("a list marker box cancels the line's hanging indent", () => {
  // text-indent inherits and each box is a block container, so without this
  // the negative hang applies a second time inside the marker and drags the
  // bullet out under the opaque, sticky gutter — invisible, not misaligned.
  const boxes = themeSpec[".cm-md-indent, .cm-md-listmark, .cm-md-taskmark"];
  expect(boxes.display).toBe("inline-block");
  expect(boxes.textIndent).toBe("0");
});

test("the list marker's colour reaches the highlight style's own span", () => {
  // ListMark is a processing instruction to lezer — dimmed like punctuation —
  // and that inner span is precisely the reading being overruled.
  const sel = ".cm-md-listmark, .cm-md-listmark span, .cm-md-taskmark, .cm-md-taskmark span";
  expect(themeSpec[sel].color).toBe("var(--ctp-peach)");
  expect(themeSpec[".cm-md-taskmark.cm-md-taskdone, .cm-md-taskmark.cm-md-taskdone span"].color)
    .toBe("var(--ctp-green)");
});

// --- The heading scale ----------------------------------------------------

/// The em number out of a rule's fontSize, so the assertions can do arithmetic
/// on the scale rather than restate it.
const size = (sel) => parseFloat(themeSpec[sel].fontSize);

test("the heading scale is unscoped, so it reaches every markdown buffer", () => {
  // markdownDecos emits cm-md-h1…6 for anything the markdown grammar owns,
  // while cm-prose is only set for mdStyle.js's PROSE_EXTS. Scoped to
  // cm-prose, a .mdown would draw its headings at body size.
  for (let n = 1; n <= 6; n++) {
    expect(themeSpec[`&.cm-prose .cm-md-h${n}`]).toBeUndefined();
    expect(themeSpec[`&.cm-prose .cm-md-hash-${n}`]).toBeUndefined();
  }
  // The face and the margin stay scoped: those are the prose *treatment*.
  expect(themeSpec["&.cm-prose .cm-content"].fontFamily).toBe("var(--font-ui)");
});

test("headings are a scale, largest at h1 and tapering to the body size", () => {
  // A heading that is only a colour is not a heading you can skim past.
  let prev = Infinity;
  for (let n = 1; n <= 6; n++) {
    const rule = themeSpec[`.cm-md-h${n}`];
    expect(rule).toBeTruthy();
    // em, so the scale tracks the prose font size instead of the root.
    expect(rule.fontSize.endsWith("em")).toBe(true);
    expect(parseFloat(rule.fontSize)).toBeLessThanOrEqual(prev);
    expect(+rule.fontWeight).toBeGreaterThan(600);
    prev = parseFloat(rule.fontSize);
  }
  expect(size(".cm-md-h1")).toBeGreaterThan(1.4);
  expect(size(".cm-md-h6")).toBe(1);
});

test("the margin's hash is set exactly like the heading it marks", () => {
  // The hash is the heading's own mark, moved to the margin: an H1's # is an
  // H1 — its size, its weight, its colour — not a grey glyph in the chrome's
  // face at three quarters of the size. The same leading, and a block box, so
  // its baseline is the heading's rather than the top of the slot.
  expect(themeSpec[".cm-md-hash"].display).toBe("block");
  for (let n = 1; n <= 6; n++) {
    const hash = themeSpec[`.cm-md-hash-${n}`];
    const head = themeSpec[`.cm-md-h${n}`];
    expect(hash.fontSize).toBe(head.fontSize);
    expect(hash.lineHeight).toBe(head.lineHeight);
    expect(hash.fontWeight).toBe(HEAD_TEXT_WEIGHT);
    expect(hash.color).toBe(HEAD_COLOR[n - 1]);
    // Tracked tight, and never looser further down the scale: ###### has to
    // fit the column.
    expect(parseFloat(hash.letterSpacing)).toBeLessThan(0);
    if (n > 1) expect(parseFloat(hash.letterSpacing))
      .toBeLessThanOrEqual(parseFloat(themeSpec[`.cm-md-hash-${n - 1}`].letterSpacing));
  }
  // Six levels, six colours, no two the same: the colour is the level.
  expect(new Set(HEAD_COLOR).size).toBe(6);
});

test("the fold chevron is set at the size of the hash it replaces", () => {
  // The chevron comes up in the hash's slot when the pointer is in the
  // margin: a swap, so it has to be the hash's size, leading and colour, or
  // an H1's # gives way to a body-sized caret. The icon is an em box that
  // takes the size of whichever span it sits in, centred on the text.
  expect(themeSpec[".cm-chev"].display).toBe("block");
  expect(themeSpec[".cm-chev svg"].verticalAlign).toBe("middle");
  for (let n = 1; n <= 6; n++) {
    const chev = themeSpec[`.cm-md-chev-${n}`];
    const hash = themeSpec[`.cm-md-hash-${n}`];
    expect(chev.fontSize).toBe(hash.fontSize);
    expect(chev.lineHeight).toBe(hash.lineHeight);
    expect(chev.color).toBe(hash.color);
  }
  // A fold that is not a heading (a fence, a quote) has no level class and
  // inherits the column's body size; the column is still a click target.
  expect(themeSpec["&.cm-prose .cm-foldGutter .cm-gutterElement"].cursor).toBe("pointer");
});

test("the blame lens on a heading is held to the body", () => {
  // The lens inherits the line's size and weight, and at 1.6em bold grey it
  // wrapped under the title louder than the title. Body size and weight.
  for (let n = 1; n <= 6; n++) {
    const rule = themeSpec[`.cm-md-h${n} .cm-blame`];
    expect(parseFloat(rule.fontSize)).toBeCloseTo(1 / size(`.cm-md-h${n}`), 3);
    expect(rule.fontWeight).toBe("400");
  }
});

test("the revealed #s stay at body size, so a heading doesn't jump", () => {
  // caretOnLine puts the raw #s back inline while you edit. On a 1.6em line
  // they would arrive 1.6em tall and reflow the line under the caret — so the
  // mark carries the exact inverse of its heading's scale.
  for (let n = 1; n <= 6; n++) {
    expect(size(`.cm-md-h${n} .cm-md-headmark`))
      .toBeCloseTo(1 / size(`.cm-md-h${n}`), 3);
  }
  // And only the #s: dimming/shrinking through .cm-md-syntax would take a
  // heading's emphasis asterisks down with it.
  expect(Object.keys(themeSpec).some((s) => /cm-md-h\d .cm-md-syntax/.test(s))).toBe(false);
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
    // The row carries its severity as a background tint; lint's stock left
    // border is cleared on .cm-diagnostic so none of them draw a stripe.
    expect(themeSpec[`.cm-diagnostic-${sev}`].backgroundColor).toContain(v);
    expect(themeSpec[`.cm-diagnostic-${sev}`].borderLeft).toBeUndefined();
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

test("blame at the caret's line sits clear of the code and out of the way", () => {
  // The lens (editor.js BlameWidget) replaced a span in the pane header, so
  // the rule that keeps it from reading as part of the file is the whole of
  // the design: dim, well past the line's end, and not selectable — it isn't
  // in the buffer. Only a committed line is clickable.
  const blame = themeSpec[".cm-blame"];
  expect(blame).toBeTruthy();
  expect(parseFloat(themeSpec[".cm-blame-text"].marginLeft)).toBeGreaterThan(1);
  // Zero-width host: the caret at the line's end is drawn on the text.
  expect(blame.width).toBe("0");
  expect(blame.marginLeft).toBeUndefined();
  expect(Number(blame.opacity)).toBeLessThan(1);
  expect(blame.userSelect).toBe("none");
  // A long line runs the lens off the edge rather than wrapping it under code.
  expect(blame.whiteSpace).toBe("pre");
  expect(themeSpec[".cm-blame-link"].cursor).toBe("pointer");
  expect(themeSpec[".cm-blame-link:hover"].textDecoration).toBe("underline");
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
