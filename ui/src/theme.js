// JS-side access to the design tokens authored in index.html's :root.
// CSS consumers (including CodeMirror's CSS-in-JS theme) use var(--...)
// directly; xterm needs concrete values, so this reads the computed custom
// properties. The hsl()/hsla() strings pass through unchanged — xterm's
// css.toColor falls back to a canvas parser for non-hex formats.

const root = getComputedStyle(document.documentElement);
const v = (name) => root.getPropertyValue(name).trim();

export const FONT_MONO = v("--font-mono");
export const TERM_FONT_SIZE = 13;

// Catppuccin Mocha ANSI mapping, per the official terminal ports (bright
// variants intentionally repeat the normal colors, except the greys).
export function terminalTheme() {
  return {
    background: v("--ctp-mantle"), // matches the pane card (--bg-alt)
    foreground: v("--ctp-text"),
    cursor: v("--ctp-rosewater"),
    cursorAccent: v("--ctp-mantle"),
    selectionBackground: v("--accent-sel"),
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
