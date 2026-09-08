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

// --- The heading scale -----------------------------------------------------
// A heading is bigger than the paragraph under it; that is most of what makes
// a document skimmable, and until now the prose buffer had none of it. The
// size goes on the *line* (markdownDecos puts cm-md-h1…6 there) rather than on
// the heading's text, so the whole line is the heading — the syntax highlight
// keeps the colours and the weight and stops setting a size, or the two would
// multiply.
//
// em throughout, so the scale tracks the prose font size rather than the root.
const HEAD_SCALE = [1.6, 1.4, 1.25, 1.15, 1.05, 1];
// H5 and H6 are the same size as the body — at this end of the scale another
// 0.05em is noise, and the weight and the highlight style's colour say
// "heading" perfectly well.
const HEAD_WEIGHT = ["650", "650", "650", "650", "700", "700"];

/// Trim float noise: 1 / 1.15 is 0.8695652173913044, and nobody needs that in
/// a stylesheet.
const em = (n) => `${Math.round(n * 1e4) / 1e4}em`;

/// The six heading rules, the six margin-hash rules that track them, and the
/// six that hold the revealed #s at the body size. Generated rather than
/// written out so a scale change can't leave the three sets disagreeing.
///
/// Unscoped, unlike the face and margin rules below: markdownDecos emits
/// cm-md-h1…6 for any buffer the markdown grammar owns, while cm-prose is set
/// only for the extensions in mdStyle.js's PROSE_EXTS. Scoping the sizes to
/// cm-prose would leave a .mdown or a .mkd — markdown by grammar, not on that
/// list — with its headings at body size. The size belongs to the decoration,
/// so it goes wherever the decoration lands.
function headingRules() {
  const out = {};
  HEAD_SCALE.forEach((scale, i) => {
    const n = i + 1;
    out[`.cm-md-h${n}`] = {
      fontSize: em(scale),
      fontWeight: HEAD_WEIGHT[i],
      // Tight, and tighter the larger it is: display sizes need less air
      // between wrapped lines than a paragraph does.
      lineHeight: scale > 1.2 ? "1.25" : "1.35",
    };
    // The hashes are the heading's mark, so they take its size at three
    // quarters: legible as a level, and ###### still fits the column.
    out[`.cm-md-hash-${n}`] = { fontSize: em(scale * 0.75) };
    // …and the #s that come back inline when the caret lands on the heading
    // are held at the body size — the inverse of the line's own scale. Without
    // this they would arrive at heading size and visibly reflow the line you
    // just moved into, which is the one moment reflow is least welcome.
    out[`.cm-md-h${n} .cm-md-headmark`] = { fontSize: em(1 / scale) };
  });
  return out;
}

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
  // --- The markdown margin -------------------------------------------------
  // The margin of a prose buffer is furniture, not content: it is set in the
  // interface face like the rest of the chrome, and it shows one thing at a
  // time.
  "&.cm-prose .cm-gutters": { fontFamily: "var(--font-ui)", fontSize: "0.6875rem" },
  // Line numbers are off while you read — prose has no line 47 — and come up
  // only when ⌘⌥L asks for them (toggleLineNumbers, which writes the
  // editorProseLineNumbers preference; editor.js puts the class on the view).
  // They no longer answer the pointer: reaching for the fold chevron is not a
  // request to number the paragraphs, and a column that appeared whenever the
  // mouse passed the margin was the noise this whole treatment removes.
  // Opacity rather than display, so the column keeps its width and no text
  // moves when it comes up.
  "&.cm-prose .cm-lineNumbers .cm-gutterElement": { opacity: "0", transition: "opacity 120ms ease" },
  "&.cm-prose.cm-md-linenums .cm-lineNumbers .cm-gutterElement": { opacity: "1" },
  // The heading level and the fold chevron share one column: the head gutter
  // (editor.js) is pulled back over the fold gutter, and which one you see is
  // simply whether the pointer is in the margin. The head gutter takes no
  // clicks, so the chevron underneath still toggles the fold.
  // The column is 2.25rem wide because the hashes are sized per level now: an
  // H1's single # is large, and ###### — six of them at the small end of the
  // scale — is the widest thing the margin ever has to hold.
  "&.cm-prose .cm-foldGutter, &.cm-prose .cm-md-headGutter": { width: "2.25rem" },
  "&.cm-prose .cm-md-headGutter": {
    marginLeft: "-2.25rem", pointerEvents: "none", transition: "opacity 120ms ease",
  },
  "&.cm-prose .cm-md-headGutter .cm-gutterElement": { padding: "0 0.375rem 0 0", textAlign: "right" },
  "&.cm-prose .cm-foldGutter .cm-gutterElement": { opacity: "0", transition: "opacity 120ms ease" },
  "&.cm-prose .cm-gutters:hover .cm-foldGutter .cm-gutterElement": { opacity: "1" },
  "&.cm-prose .cm-gutters:hover .cm-md-headGutter": { opacity: "0" },
  ".cm-md-hash": { color: "var(--md-syntax)", letterSpacing: "-0.06em" },
  ...headingRules(),
  // --- The hanging list ------------------------------------------------------
  // Each of these is a run of real text held to a known width (editor.js sets
  // the width per box), so the text after a marker starts at the same x as the
  // wrapped lines below it whatever the face is doing.
  // text-indent inherits, and each box is a block container of its own — so
  // without this the line's negative hang applies a second time inside the
  // marker and drags the bullet out under the (opaque, sticky) gutter.
  ".cm-md-indent, .cm-md-listmark, .cm-md-taskmark": { display: "inline-block", textIndent: "0" },
  // And the marker is not punctuation to be dimmed: it is the thing that says
  // "this is a list", so it carries a colour of its own.
  // The inner span is the highlight style's (ListMark is a processing
  // instruction to lezer, which is exactly the reading being overruled here),
  // so the colour has to reach it too.
  ".cm-md-listmark, .cm-md-listmark span, .cm-md-taskmark, .cm-md-taskmark span":
    { color: "var(--ctp-peach)", fontWeight: "600" },
  ".cm-md-taskmark.cm-md-taskdone, .cm-md-taskmark.cm-md-taskdone span":
    { color: "var(--ctp-green)" },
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
  // Severity reads as a wash behind the row rather than a bar beside it: lint's
  // own theme puts a 5px rule down the left of every diagnostic, which in a
  // tooltip this small is a stripe competing with the message. The border is
  // cleared (not recoloured — the base rule would otherwise show through) and
  // the colour moves to a tint the row sits in, matching the gutter dot above.
  ".cm-diagnostic": { padding: "0.25rem 0.625rem", borderLeft: "none", borderRadius: "0.25rem" },
  ".cm-diagnostic-error": { backgroundColor: "color-mix(in srgb, var(--ctp-red) 12%, transparent)" },
  ".cm-diagnostic-warning": { backgroundColor: "color-mix(in srgb, var(--ctp-yellow) 12%, transparent)" },
  ".cm-diagnostic-info": { backgroundColor: "color-mix(in srgb, var(--ctp-sapphire) 12%, transparent)" },
  ".cm-diagnostic-hint": { backgroundColor: "color-mix(in srgb, var(--ctp-subtext0) 12%, transparent)" },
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
  // Blame at the caret's line (editor.js): who last touched this line, set
  // well past its end so the code keeps its own column and the eye only finds
  // the commit when it goes looking. Dimmer than a comment, unselectable — it
  // isn't in the file — and underlined on hover where there's a commit to
  // open. Never wraps: on a long line it runs off the right edge rather than
  // pushing the code around.
  ".cm-blame": { marginLeft: "2.5em", color: C.subtext, opacity: ".55",
    whiteSpace: "pre", userSelect: "none" },
  ".cm-blame-link": { cursor: "pointer" },
  ".cm-blame-link:hover": { opacity: "1", textDecoration: "underline" },
};

/// The theme extension for an appearance. `dark` scopes CodeMirror's own
/// &light/&dark base rules — the one thing a var() can't carry.
export const buildTheme = (dark) => EditorView.theme(themeSpec, { dark });
