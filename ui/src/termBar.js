// The terminal-style progress bar over a pane while its shell is being reset
// (terminals.js paintVeil): a reconnect attempt, its countdown, a restart.
//
// Pure text so it renders in the terminal's own font and needs no layout:
//   determinate    [██████████░░░░░░░░░░]  — how far the countdown has run
//   indeterminate  [░░░░░▒▓█▓▒░░░░░░░░░░]  — a block sweeping back and forth
//
// `frame` is a plain counter the caller ticks; the sweep is a pure function of
// it, so the drawing never depends on timing.

/// Track and fill cells.
export const TRACK = "░";
export const FILL = "█";
/// The sweeping block, soft at both edges.
export const SWEEP = "▒▓█▓▒";

/// `cells` wide, without the brackets. `fraction` in [0, 1] draws a filled
/// bar; null (the default) draws the sweep at `frame`.
export function barText(cells, { fraction = null, frame = 0 } = {}) {
  const n = Math.max(1, Math.floor(cells));
  if (fraction != null) {
    const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
    const full = Math.round(f * n);
    return FILL.repeat(full) + TRACK.repeat(n - full);
  }
  const block = SWEEP.slice(0, n);
  const span = n - block.length;
  if (!span) return block;
  const period = span * 2;
  const p = ((Math.floor(frame) % period) + period) % period;
  const pos = p <= span ? p : period - p;
  return TRACK.repeat(pos) + block + TRACK.repeat(span - pos);
}

/// How far a countdown from `from` to `at` (ms epochs) has run at `now`.
export function countdownFraction(from, at, now) {
  if (!(at > from)) return 1;
  return Math.min(1, Math.max(0, (now - from) / (at - from)));
}
