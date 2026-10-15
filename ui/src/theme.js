// JS-side access to the design tokens authored in index.html's :root.
// CSS consumers (including CodeMirror's CSS-in-JS theme) use var(--...)
// directly; xterm needs concrete values, so this reads the computed custom
// properties.
//
// Opaque hsl() reaches xterm fine, but *translucent* tokens do not: xterm's
// css.toColor only understands alpha in `#rrggbbaa` and comma-form `rgba()`,
// and its canvas fallback throws outright on anything else with alpha < 1.
// ThemeService swallows that throw and substitutes its own default, so a bad
// value fails silently and looks like the theme was simply ignored. `rgba()`
// below normalizes every token into the one form that always survives.

const root = getComputedStyle(document.documentElement);
const v = (name) => root.getPropertyValue(name).trim();

// Resolve any CSS color the browser understands into `rgba(r, g, b, a)` —
// specifically the comma-separated, integer-channel spelling xterm's regex
// matches, never the modern `rgb(r g b / a)` space form.
const _probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
_probe.globalCompositeOperation = "copy"; // write source alpha through, don't blend
const _sentinel = _probe.createLinearGradient(0, 0, 1, 1);
function rgba(color) {
  // Assigning an unparseable color is a no-op, so start from a non-string
  // value: if fillStyle is still the gradient, the token didn't resolve.
  _probe.fillStyle = _sentinel;
  _probe.fillStyle = color;
  if (typeof _probe.fillStyle !== "string") {
    console.warn(`theme: unparseable color ${JSON.stringify(color)}`);
    return "#ff00ff";
  }
  _probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = _probe.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

// The terminal has a transparent background (terminalTheme below), and
// xterm's WebGL renderer was never right on one: its glyph pass blends with
// blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA) for alpha as well as colour, so
// over a clear drawing buffer a glyph pixel of coverage a is stored with
// alpha a² while its colour is premultiplied by a. The page composites the
// canvas as premultiplied, so every antialiased edge washes toward the panel
// behind it — text reads thin, and dim text (drawn at 50%) all but vanishes.
// The alpha channel wants (ONE, ONE_MINUS_SRC_ALPHA), standard "over"; that
// is also what an opaque buffer gets, so this changes nothing where the
// background is solid. Only that exact pair is rerouted, on the prototype,
// before any terminal exists (theme.js loads ahead of terminals.js/quick.js).
const GL2 = globalThis.WebGL2RenderingContext;
if (GL2 && !GL2.prototype.hutOverAlpha) {
  const blendFunc = GL2.prototype.blendFunc;
  GL2.prototype.blendFunc = function (src, dst) {
    if (src === this.SRC_ALPHA && dst === this.ONE_MINUS_SRC_ALPHA) {
      return this.blendFuncSeparate(src, dst, this.ONE, this.ONE_MINUS_SRC_ALPHA);
    }
    return blendFunc.call(this, src, dst);
  };
  GL2.prototype.hutOverAlpha = true;
}

/// A token as `#rrggbb`, alpha dropped — the form a tmux config takes.
/// Exported for the persistent-shell layer, which paints tmux's status line
/// in the same tokens the chrome around it uses (shellPersist.js).
export function hexOf(name) {
  const [r, g, b] = rgba(v(name)).match(/\d+/g).map(Number);
  return "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");
}

// A token at a given alpha, in the rgba() form xterm accepts. The editor gets
// the same washes via color-mix; xterm's parser predates color-mix, so the mix
// happens here on the resolved channels instead.
function withAlpha(color, alpha) {
  const [r, g, b] = rgba(color).match(/\d+/g);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/// Match highlighting for the terminal's find bar (@xterm/addon-search). Same
/// yellow wash the editor's search uses, so a hit reads the same in both panes.
/// The two overview-ruler keys are required by the addon's option type.
export function searchDecorations() {
  return {
    matchBackground: withAlpha(v("--ctp-yellow"), 0.3),
    activeMatchBackground: withAlpha(v("--ctp-yellow"), 0.55),
    matchOverviewRuler: v("--ctp-yellow"),
    activeMatchColorOverviewRuler: v("--ctp-peach"),
  };
}

// ANSI mapping over the active theme's palette slots, per the official
// Catppuccin terminal ports (bright variants intentionally repeat the normal
// colors, except the greys). Reads the *computed* values, so it must be
// re-called — and the result handed back to xterm — after a theme switch;
// main.js does that on "theme-changed".
/// `surface` is the token of the surface the terminal sits on: --ctp-mantle
/// for the phone's #terminal-pane and the quick terminal (quick.html), --ctp-base
/// for the desktop's panels (the default picks between those two by html.mobile;
/// quick.js passes mantle).
export function terminalTheme(surface = document.documentElement.classList.contains("mobile") ? "--ctp-mantle" : "--ctp-base") {
  const under = v(surface);
  return {
    // Transparent: the panel behind the shell is the background (its glass
    // tint, or the solid card under Reduce transparency), so the terminal
    // never paints a box of its own inside it. Needs allowTransparency on the
    // Terminal (terminals.js, quick.js) — without it xterm forces the alpha
    // back to opaque black. Cells with an explicit background still paint it.
    // The channels are the surface's own colour at alpha 0, not black: they
    // are what the cursor accent and the glyph atlas blend against, and
    // upstream's WebGL renderer drew dim and italic runs (flags in the bg
    // word) as a rect at this RGB with alpha forced to 1 — our patched
    // addon-webgl.js keeps the alpha 0 now (search it for `term.hut patch:`),
    // and the DOM fallback never painted one.
    background: withAlpha(under, 0),
    foreground: v("--ctp-text"),
    cursor: v("--ctp-rosewater"),
    cursorAccent: under, // the glyph under a block cursor, in the surface colour
    selectionBackground: rgba(v("--accent-sel")),
    // xterm >=6 draws its own scrollbar (a VS Code scrollable element) that
    // fades in while scrolling and back out after. It injects a stylesheet
    // driving the slider from these three keys; left unset they default to
    // the *foreground* at 20/40/50% — i.e. near-white over the mantle pane.
    scrollbarSliderBackground: rgba(v("--scroll-thumb")),
    scrollbarSliderHoverBackground: rgba(v("--scroll-thumb-hover")),
    scrollbarSliderActiveBackground: rgba(v("--scroll-thumb-active")),
    black: v("--ctp-surface1"),
    red: v("--ctp-red"),
    green: v("--ctp-green"),
    yellow: v("--ctp-yellow"),
    blue: v("--ctp-blue"),
    magenta: v("--ctp-pink"),
    cyan: v("--ctp-teal"),
    white: v("--ctp-subtext1"),
    brightBlack: v("--ctp-surface2"),
    brightRed: v("--ctp-red"),
    brightGreen: v("--ctp-green"),
    brightYellow: v("--ctp-yellow"),
    brightBlue: v("--ctp-blue"),
    brightMagenta: v("--ctp-pink"),
    brightCyan: v("--ctp-teal"),
    brightWhite: v("--ctp-subtext0"),
  };
}
