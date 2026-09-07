// The editor's CodeMirror theme: the CSS-in-JS spec, and the one extension
// built from it.
//
// Split out of editor.js so it can be built in a test without a DOM. That is
// not tidiness — `EditorView.theme` runs its spec through StyleModule at
// construction time, and StyleModule *throws* on a selector it can't parse.
// baseExtensions() calls it for every file, so one bad selector means no
// EditorState is ever created and the editor renders nothing at all, for every
// file type. 26.8.55 shipped exactly that (`&light`, which is only special
// inside EditorView.baseTheme), and ui/test/editorTheme.test.js exists so it
// can't ship again.
//
// Rule of thumb for this file: `&` may only be followed by `.`, `:`, a space,
// or a comma. `&light` / `&dark` belong to baseTheme; here, the appearance is
// carried by a CSS custom property instead (--md-syntax, painted per
// appearance in index.html) or by the `dark` flag passed to buildTheme.
import { EditorView } from "../vendor/codemirror/codemirror.js";

// The active theme, via the --ctp-* custom properties themes.js paints onto
// :root. CodeMirror themes are CSS-in-JS, so var() references resolve like any
// other stylesheet — a theme switch repaints the editor without touching it.
// Only the {dark} flag is baked into the extension, which is why the theme
// lives in a Compartment (reconfigured on "theme-changed").
const C = {
  bg: "var(--ctp-base)", surface: "var(--ctp-surface0)", border: "var(--ctp-surface1)",
  text: "var(--ctp-text)", subtext: "var(--ctp-subtext0)", gutter: "var(--ctp-surface2)",
  accent: "var(--ctp-mauve)", cursor: "var(--ctp-rosewater)", sel: "var(--accent-sel)",
};

export const themeSpec = {
  "&": { color: C.text, backgroundColor: "transparent", height: "100%" },
  ".cm-content": { caretColor: C.cursor, padding: "0.5rem 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: C.cursor },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: C.sel },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  // Opaque, matching the pane: with wrap off, code scrolls horizontally
  // beneath the gutter and must not show through the line numbers.
  ".cm-gutters": { backgroundColor: "var(--bg-alt)", color: C.gutter, border: "none" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: C.subtext },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 0.5rem 0 0.75rem" },
  ".cm-foldPlaceholder": { backgroundColor: C.surface, border: "none", color: C.subtext },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket":
    { backgroundColor: "color-mix(in srgb, var(--accent) 20%, transparent)", outline: `1px solid ${C.border}` },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--ctp-green) 15%, transparent)" },
  ".cm-tooltip": { backgroundColor: C.surface, border: `1px solid ${C.border}`, color: C.text },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: C.accent, color: C.bg },
  ".cm-panels": { backgroundColor: C.surface, color: C.text },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--ctp-yellow) 30%, transparent)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--ctp-yellow) 50%, transparent)" },
  ".cm-md-table-wrap": { padding: "0.125rem 0" },
  ".cm-md-table": { borderCollapse: "collapse" },
  ".cm-md-table th, .cm-md-table td":
    { border: `1px solid ${C.border}`, padding: "0.1875rem 0.625rem", cursor: "text" },
  ".cm-md-table th": { backgroundColor: C.surface, fontWeight: "600", textAlign: "left" },
  ".cm-md-table tbody tr:nth-child(even)": { backgroundColor: "var(--row-stripe)" },
  ".cm-md-table code":
    { color: "var(--ctp-yellow)", backgroundColor: "var(--code-chip-bg)", padding: "0 0.1875rem", borderRadius: "0.1875rem" },
  ".cm-line.cm-md-codeblock": { backgroundColor: C.surface },
  ".cm-line.cm-md-codeblock-first": { borderRadius: "0.375rem 0.375rem 0 0" },
  ".cm-line.cm-md-codeblock-last": { borderRadius: "0 0 0.375rem 0.375rem" },
  ".cm-line.cm-md-codeblock-first.cm-md-codeblock-last": { borderRadius: "0.375rem" },
  // Inside the panel, suppress the inline-code chip that t.monospace puts on
  // CodeText in language-less fences — the block background already covers it.
  ".cm-line.cm-md-codeblock span": { backgroundColor: "transparent" },
  ".cm-md-inlinecode": { backgroundColor: "var(--code-chip-bg)", borderRadius: "0.1875rem" },
  // Markdown punctuation: still there, still selectable, just no longer
  // competing with the sentence it wraps. White at half strength in the dark
  // themes; a light theme gets its own ink at the same weight, because white
  // on Latte is not "dimmed", it's gone.
  ".cm-md-syntax": { color: "var(--md-syntax)" },
  // A markdown buffer is prose, so it is set in the interface face — but only
  // the prose: fences, inline code and the table widget keep the grid, where
  // alignment is the point (mdStyle.js).
  "&.cm-prose .cm-content": {
    fontFamily: "var(--font-ui)", fontSize: "0.9rem", lineHeight: "1.65",
  },
  "&.cm-prose .cm-line.cm-md-codeblock, &.cm-prose .cm-md-inlinecode, &.cm-prose .cm-md-table": {
    fontFamily: "var(--font-mono)", fontSize: "0.8125rem",
  },
  ".cm-color-swatch": {
    display: "inline-block", width: "0.75em", height: "0.75em", borderRadius: "50%",
    border: "1px solid var(--swatch-border)", boxSizing: "border-box",
    verticalAlign: "-0.05em", marginRight: "0.25rem", cursor: "pointer",
  },
  // LSP diagnostics, drawn by @codemirror/lint (lspUi.js → lspLint.js): the
  // squiggle under the flagged span, a marker per line in its own gutter, the
  // hover tooltip and the ⌘⇧M "Problems" panel. Lint's base theme paints all
  // of these in its own fixed colours — SVG data URLs for the underlines and
  // the gutter glyphs — so each is overridden here with the palette: red /
  // yellow / sapphire / subtext0 for error / warning / info / hint, the hues
  // the hand-drawn squiggles used before lint. A theme rule beats a base rule
  // at equal specificity (base themes mount first); lint's `&dark` rules add a
  // class, and the overrides that meet one carry `&.cm-editor` to match it.
  ".cm-lintRange": {
    backgroundImage: "none", paddingBottom: "0",
    textDecorationSkipInk: "none", textUnderlineOffset: "0.25em",
  },
  ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--ctp-red)" },
  ".cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline wavy var(--ctp-yellow)" },
  ".cm-lintRange-info": { backgroundImage: "none", textDecoration: "underline wavy var(--ctp-sapphire)" },
  ".cm-lintRange-hint": { backgroundImage: "none", textDecoration: "underline dotted var(--ctp-subtext0)" },
  // The diagnostic selected in the panel, or landed on by F8.
  "&.cm-editor .cm-lintRange-active": { backgroundColor: "color-mix(in srgb, var(--ctp-yellow) 25%, transparent)" },
  // A diagnostic on a line break (nothing to underline): lint's small
  // triangle at the position.
  ".cm-lintPoint-error::after": { borderBottomColor: "var(--ctp-red)" },
  ".cm-lintPoint-warning::after": { borderBottomColor: "var(--ctp-yellow)" },
  ".cm-lintPoint-info::after": { borderBottomColor: "var(--ctp-sapphire)" },
  ".cm-lintPoint-hint::after": { borderBottomColor: "var(--ctp-subtext0)" },
  // Gutter: one dot per flagged line (worst severity wins, lint's rule) in a
  // narrow column left of the line numbers. `content: none` cancels the SVG
  // glyph the base theme sets on the element, leaving a plain box to paint.
  ".cm-gutter-lint": { width: "0.875rem" },
  ".cm-gutter-lint .cm-gutterElement": {
    padding: "0", display: "flex", alignItems: "center", justifyContent: "center",
  },
  ".cm-lint-marker": { content: "none", width: "0.3125rem", height: "0.3125rem", borderRadius: "50%" },
  ".cm-lint-marker-error": { content: "none", backgroundColor: "var(--ctp-red)" },
  ".cm-lint-marker-warning": { content: "none", backgroundColor: "var(--ctp-yellow)" },
  ".cm-lint-marker-info": { content: "none", backgroundColor: "var(--ctp-sapphire)" },
  ".cm-lint-marker-hint": { content: "none", backgroundColor: "var(--ctp-subtext0)", opacity: "0.7" },
  // The tooltip (hover over a squiggle or a gutter dot) and the panel share
  // one row markup: message, optional actions, source line.
  ".cm-tooltip.cm-tooltip-lint": {
    padding: "0.125rem 0", maxWidth: "26.25rem", fontSize: "0.75rem",
    fontFamily: "var(--font-ui)", borderRadius: "0.5rem",
    boxShadow: "0 0.375rem 1.25rem hsla(0, 0%, 0%, 0.4)",
  },
  ".cm-diagnostic": { padding: "0.25rem 0.625rem 0.25rem 0.5rem" },
  ".cm-diagnostic-error": { borderLeft: "3px solid var(--ctp-red)" },
  ".cm-diagnostic-warning": { borderLeft: "3px solid var(--ctp-yellow)" },
  ".cm-diagnostic-info": { borderLeft: "3px solid var(--ctp-sapphire)" },
  ".cm-diagnostic-hint": { borderLeft: "3px solid var(--ctp-subtext0)" },
  ".cm-diagnosticSource": { color: C.subtext, fontSize: "0.6875rem", opacity: "1" },
  ".cm-diagnosticAction": {
    backgroundColor: C.accent, color: C.bg, borderRadius: "0.1875rem", padding: "0.0625rem 0.375rem",
  },
  ".cm-panel.cm-panel-lint": { borderTop: `1px solid ${C.border}` },
  ".cm-panel.cm-panel-lint ul": { maxHeight: "10rem", fontFamily: "var(--font-ui)", fontSize: "0.75rem" },
  ".cm-panel.cm-panel-lint [name=close]": { color: C.subtext, cursor: "pointer", padding: "0 0.375rem" },
  "&.cm-editor .cm-panel.cm-panel-lint ul [aria-selected]": {
    backgroundColor: "color-mix(in srgb, var(--accent) 20%, transparent)",
  },
  "&.cm-editor .cm-panel.cm-panel-lint ul:focus [aria-selected]": { backgroundColor: C.accent, color: C.bg },
  // Git change marks (#61) live in their own gutter now — gitGutterUi.js
  // carries their theme alongside the extension.
  // AI inline completion (ghostTextUi.js): the suggestion sits after the
  // caret in the code's own face at half strength and italic — "not yet
  // typed". pre keeps a multi-line suggestion's breaks; no pointer events,
  // so a click lands on the text under it. The pending "…" is upright so it
  // reads as a marker, not as a suggestion of three dots.
  ".cm-ghost-text": { opacity: ".5", fontStyle: "italic", whiteSpace: "pre", pointerEvents: "none" },
  ".cm-ghost-text.cm-ghost-pending": { fontStyle: "normal" },
};

/// The theme extension for an appearance. `dark` scopes CodeMirror's own
/// &light/&dark base rules — the one thing a var() can't carry.
export const buildTheme = (dark) => EditorView.theme(themeSpec, { dark });
