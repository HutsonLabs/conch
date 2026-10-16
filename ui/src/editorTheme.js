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
  accent: "var(--accent)", cursor: "var(--ctp-rosewater)", sel: "var(--accent-sel)",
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
/// The rainbow, H1 red through H6 lavender. Exported: editor.js's highlight
/// style paints a heading's text from this list, and the margin's hash is
/// painted from it here — the hash is the heading's own mark, so the two must
/// come from one place or they will drift.
export const HEAD_COLOR = ["red", "peach", "yellow", "green", "sapphire", "lavender"]
  .map((c) => `var(--ctp-${c})`);
/// The weight the highlight style sets on a heading's text (t.heading1…6),
/// which is what you see — HEAD_WEIGHT above is the line's, and only reaches
/// what the highlighter doesn't paint. The hash matches the text.
export const HEAD_TEXT_WEIGHT = "700";
/// A prose buffer's face: the interface font at this size and leading. The
/// margin's hash and chevron are set at the same size, so a hash scaled by its
/// level comes out exactly the size of the heading beside it.
const PROSE_SIZE = "0.9rem";
const PROSE_LEADING = "1.65";
/// Tracking for the margin's hashes, per level. Tight throughout so a run of
/// them reads as one mark rather than as things to count, and tighter still
/// at the small end: ###### at body size is the widest thing the column ever
/// holds (measured 45px at -0.08em in Avenir Next, against a 2.75rem column
/// less its padding), and it is the level nobody writes.
const HASH_TRACK = ["-0.08em", "-0.08em", "-0.08em", "-0.08em", "-0.1em", "-0.16em"];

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
    // Tight, and tighter the larger it is: display sizes need less air
    // between wrapped lines than a paragraph does.
    const leading = scale > 1.2 ? "1.25" : "1.35";
    out[`.cm-md-h${n}`] = { fontSize: em(scale), fontWeight: HEAD_WEIGHT[i], lineHeight: leading };
    // The hash in the margin is the heading's mark, so it is set exactly like
    // the heading's text: its size, its weight, its colour — an H1's # is an
    // H1. The same leading, so a block-level span the height of the line puts
    // the hash on the text's own baseline rather than at the top of the slot.
    out[`.cm-md-hash-${n}`] = {
      fontSize: em(scale), fontWeight: HEAD_TEXT_WEIGHT, color: HEAD_COLOR[i], lineHeight: leading,
      letterSpacing: HASH_TRACK[i],
    };
    // The fold chevron takes the hash's place when the pointer is in the
    // margin, so it is set like the hash: the heading's size, leading and
    // colour. A swap of one mark for another of the same size, not a body-
    // sized caret beside a display-sized #.
    out[`.cm-md-chev-${n}`] = { fontSize: em(scale), lineHeight: leading, color: HEAD_COLOR[i] };
    // …and the #s that come back inline when the caret lands on the heading
    // are held at the body size — the inverse of the line's own scale. Without
    // this they would arrive at heading size and visibly reflow the line you
    // just moved into, which is the one moment reflow is least welcome.
    out[`.cm-md-h${n} .cm-md-headmark`] = { fontSize: em(1 / scale) };
    // The blame lens at the end of the line is not part of the heading either:
    // at heading size it wrapped under the title in bold grey, louder than the
    // title it annotates. Body size and body weight, like the revealed #s.
    out[`.cm-md-h${n} .cm-blame`] = { fontSize: em(1 / scale), fontWeight: "400" };
  });
  return out;
}

/// The margin slot the heading's hash and the fold chevron share, and the
/// padding that keeps both off the text.
const HEAD_COL = "2.75rem";
const HEAD_PAD = "0 0.25rem 0 0";

export const themeSpec = {
  "&": { color: C.text, backgroundColor: "transparent", height: "100%" },
  ".cm-content": { caretColor: C.cursor, padding: "0.5rem 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: C.cursor },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: C.sel },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  // The gutter wears the panel itself: transparent on the desktop's glass
  // panel while lines wrap, so the tint runs unbroken behind the numbers.
  // With wrap off, code scrolls horizontally beneath the gutter and must not
  // show through the line numbers, so there it takes a coat of the panel's
  // own material (--editor-gutter-cover; index.html sets both per surface —
  // the phone's --bg-alt pane, the glass panel, the solid one).
  ".cm-gutters": { backgroundColor: "var(--editor-gutter-bg, var(--bg-alt))", color: C.gutter, border: "none" },
  "&:not(:has(.cm-lineWrapping)) .cm-gutters": {
    backgroundColor: "var(--editor-gutter-cover, var(--bg-alt))",
    backdropFilter: "var(--editor-gutter-filter, none)",
    WebkitBackdropFilter: "var(--editor-gutter-filter, none)",
  },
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
  // The right margin mirrors the left: the text is inset from the pane's
  // edge by the same column the hash and chevron occupy on the other side,
  // plus the per-line padding CodeMirror already puts before the first
  // character. Without this the prose ran to within two pixels of the edge.
  "&.cm-prose .cm-content": {
    fontFamily: "var(--font-ui)", fontSize: PROSE_SIZE, lineHeight: PROSE_LEADING,
    paddingRight: HEAD_COL,
  },
  "&.cm-prose .cm-line": { paddingRight: "6px" },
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
  // Off means gone: the column collapses to nothing rather than sitting there
  // invisible, which left a prose buffer with the widest margin in the app
  // and nothing in it. Asking for the numbers reflows the text by the
  // column's width — once, on a deliberate keystroke.
  "&.cm-prose .cm-lineNumbers": { width: "0" },
  "&.cm-prose.cm-md-linenums .cm-lineNumbers": { width: "auto" },
  // The heading level and the fold chevron share one slot: the head gutter
  // (editor.js) is pulled back over the fold gutter by exactly its width,
  // and which one you see is simply whether the pointer is in the margin.
  // Both are right-aligned against the text with the same padding, so the
  // chevron comes up where the hash was — a swap, not a neighbour. The head
  // gutter takes no clicks, so the chevron underneath still toggles the fold.
  // The column is set in the prose face at the prose size, because the hash
  // is the heading's own mark at the heading's own scale; its width is what
  // ###### — six of them at the small end of the scale — needs.
  "&.cm-prose .cm-foldGutter, &.cm-prose .cm-md-headGutter": {
    width: HEAD_COL, fontSize: PROSE_SIZE,
  },
  "&.cm-prose .cm-md-headGutter": {
    marginLeft: `-${HEAD_COL}`, pointerEvents: "none", transition: "opacity 120ms ease",
  },
  "&.cm-prose .cm-md-headGutter .cm-gutterElement": { padding: HEAD_PAD, textAlign: "right" },
  "&.cm-prose .cm-foldGutter .cm-gutterElement": {
    opacity: "0", transition: "opacity 120ms ease", padding: HEAD_PAD, textAlign: "right",
    cursor: "pointer",
    // The chevron sits in a line box at the top of its element — body-sized
    // here, the heading's size on a heading (cm-md-chev-1…6 above) — which is
    // where the hash it replaces sits: on the first line of the block, not
    // floated to the middle of a heading that wrapped, or that has the blame
    // lens folded under it.
    lineHeight: PROSE_LEADING,
  },
  "&.cm-prose .cm-gutters:hover .cm-foldGutter .cm-gutterElement": { opacity: "1" },
  "&.cm-prose .cm-gutters:hover .cm-md-headGutter": { opacity: "0" },
  // Block, so the hash's own line box (sized per level above) is the slot's,
  // and the baseline lands on the heading's.
  ".cm-md-hash": { display: "block" },
  // The chevron likewise, and the icon inside it on the text's centre line —
  // the middle of the x-height, where the eye puts the middle of a glyph —
  // rather than on the baseline where an inline box would land.
  ".cm-chev": { display: "block" },
  ".cm-chev svg": { verticalAlign: "middle" },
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
  // pushing the code around. The host takes no width (editor.js BlameWidget)
  // so the caret at the line's end is drawn on the text, not past the gap;
  // the gap is the label's own margin, overflowing the host.
  ".cm-blame": { display: "inline-block", width: "0", color: C.subtext, opacity: ".55",
    whiteSpace: "pre", userSelect: "none" },
  ".cm-blame-text": { marginLeft: "2.5em" },
  ".cm-blame-link": { cursor: "pointer" },
  ".cm-blame-link:hover": { opacity: "1", textDecoration: "underline" },
};

/// The theme extension for an appearance. `dark` scopes CodeMirror's own
/// &light/&dark base rules — the one thing a var() can't carry.
export const buildTheme = (dark) => EditorView.theme(themeSpec, { dark });
