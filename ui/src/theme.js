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
export function terminalTheme() {
  return {
    background: v("--ctp-mantle"), // matches the pane card (--bg-alt)
    foreground: v("--ctp-text"),
    cursor: v("--ctp-rosewater"),
    cursorAccent: v("--ctp-mantle"),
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
