// When the shell is told about a resize — the pure decision behind
// terminals.js's term.onResize wiring.
//
// The xterm and the PTY want opposite things from a drag. The xterm has to
// reflow on every animation frame, because the text is under the user's hand
// and must track the pane. The PTY must not: every pty_resize is a TIOCSWINSZ,
// TIOCSWINSZ raises SIGWINCH, and a shell answers SIGWINCH by redrawing its
// prompt. One fit per frame therefore meant sixty prompt redraws a second.
//
// That is not merely wasteful, it is visibly wrong. zsh redraws in place with
// cursor-up + erase-down, which overwrites cleanly only while the grid holds
// still; mid-drag the erase lands against a grid that has already moved, so
// each redraw leaves its predecessor behind. The result is a column of stacked
// prompts and a flickering pane — and a scrollback snapshot containing nothing
// but a thousand copies of the same two lines.
//
// The shell only ever needed the size the drag ended on. So the ioctl waits
// for the geometry to stop moving. Landing back on a size the PTY already has
// costs nothing — the kernel suppresses SIGWINCH when the winsize is unchanged
// — so a drag that returns to where it started is free.

/// How long the geometry must hold still before the shell hears about it.
///
/// Short enough that a released drag feels immediate (a prompt that re-wraps
/// an eighth of a second after you let go reads as instant), long enough to
/// swallow a whole drag arriving at one fit per frame.
export const RESIZE_SETTLE_MS = 120;

/// A per-pane gate over `send(cols, rows)`.
///
/// `push` records the newest size and restarts the clock; only the last size
/// in a burst is ever sent. `cancel` drops a pending send for a pane that has
/// gone away. `schedule`/`clear` are injectable so tests can drive time
/// without waiting for it.
export function makeResizeGate(send, {
  delay = RESIZE_SETTLE_MS,
  schedule = setTimeout,
  clear = clearTimeout,
} = {}) {
  let timer = null;
  let pending = null;
  return {
    push(cols, rows) {
      pending = { cols, rows };
      clear(timer);
      timer = schedule(() => {
        timer = null;
        const size = pending;
        pending = null;
        if (size) send(size.cols, size.rows);
      }, delay);
    },
    cancel() {
      clear(timer);
      timer = null;
      pending = null;
    },
    /// Testing seam: is a send still owed?
    get pending() {
      return pending;
    },
  };
}
