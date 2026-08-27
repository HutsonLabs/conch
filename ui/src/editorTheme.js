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
  // LSP diagnostics (lspUi.js): squiggles under the flagged span, and the
  // hand-positioned dot overlay inside the gutters (the vendored bundle has no
  // gutter API). Semantic red/yellow/sky, softened for the underlines.
  ".cm-lsp-mark": { textDecorationSkipInk: "none", textUnderlineOffset: "0.25em" },
  ".cm-lsp-error": { textDecoration: "underline wavy hsla(343, 81%, 75%, 0.85)" },
  ".cm-lsp-warning": { textDecoration: "underline wavy hsla(41, 86%, 83%, 0.85)" },
  ".cm-lsp-info": { textDecoration: "underline wavy hsla(199, 76%, 69%, 0.7)" },
  ".cm-lsp-hint": { textDecoration: "underline dotted hsla(228, 24%, 72%, 0.6)" },
  ".cm-lsp-dots": { position: "absolute", inset: "0", pointerEvents: "none" },
  ".cm-lsp-dot": {
    position: "absolute", left: "0.1875rem", width: "0.3125rem", height: "0.3125rem",
    borderRadius: "50%", transform: "translateY(-50%)",
  },
  ".cm-lsp-dot.error": { backgroundColor: "hsl(343, 81%, 75%)" },
  ".cm-lsp-dot.warning": { backgroundColor: "hsl(41, 86%, 83%)" },
  ".cm-lsp-dot.info": { backgroundColor: "hsl(199, 76%, 69%)" },
  ".cm-lsp-dot.hint": { backgroundColor: "hsla(228, 24%, 72%, 0.7)" },
  // Git change markers (#61): the same hand-positioned overlay technique as
  // the LSP dots — an absolute layer inside .cm-gutters, bars placed by
  // coordsAtPos inside a requestMeasure. Green added, blue modified, and a
  // red triangle on the boundary where lines were deleted.
  ".cm-git-bars": { position: "absolute", inset: "0", pointerEvents: "none" },
  ".cm-git-bar": { position: "absolute", right: "0.125rem", width: "3px", borderRadius: "1.5px" },
  ".cm-git-bar.add": { backgroundColor: "var(--ctp-green)" },
  ".cm-git-bar.mod": { backgroundColor: "var(--ctp-blue)" },
  ".cm-git-del": {
    position: "absolute", right: "0", width: "0", height: "0",
    transform: "translateY(-50%)",
    borderTop: "0.25rem solid transparent", borderBottom: "0.25rem solid transparent",
    borderRight: "0.375rem solid var(--ctp-red)",
  },
};

/// The theme extension for an appearance. `dark` scopes CodeMirror's own
/// &light/&dark base rules — the one thing a var() can't carry.
export const buildTheme = (dark) => EditorView.theme(themeSpec, { dark });
