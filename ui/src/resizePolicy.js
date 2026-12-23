// Whose size a held pane takes when several clients show it — the pure
// decision behind terminals.js's sizing of a pane's xterm.
//
// A shell holder has one PTY, so one size, and every client attached to it
// (this window, a browser on serve-web, the iPad, `conch-server attach`) can
// resize it; the last resize wins. tmux settled the same question with
// `window-size latest`, and so does this: the client that last focused or
// typed into the pane drives its size. Every other client shows the pane
// at the holder's size (its xterm is that many cols x rows, letterboxed in
// its host) instead of resizing it back, which is what would otherwise turn
// two clients into a resize storm.
//
// - A client drives from the start, so a lone one behaves as if alone: its
//   fits go to the holder (through ptyResize.js's gate).
// - The backend reports the holder's size whenever it learns it
//   (`pty://size/<id>`: its own resizes, the term cap's `term.resized`, a
//   holder `Info` asked after output). A size that isn't this client's is
//   a takeover: it stops driving and shows that size.
// - Using the pane here (focus, a tap, a keystroke) takes it back, once:
//   the xterm goes back to this client's fit, and that resize is the one
//   sent. A client already driving sends nothing, however much it types.
//
// A report may come late: the size a client sent just before its newest
// one. So a size this client sent within `ECHO_MS` is its own, not another
// client's.

/// How long a size this client sent is taken for its own when reported.
export const ECHO_MS = 2000;

const same = (a, cols, rows) => !!a && a.cols === cols && a.rows === rows;

/// One pane's policy. Each method returns the size its xterm should now
/// be, or null for no change.
export function createResizePolicy({ now = Date.now, echoMs = ECHO_MS } = {}) {
  let fit = null; // this client's size for the pane
  let held = null; // the holder's, while another client drives
  let driving = true;
  let sent = []; // { cols, rows, at }: what this client sent lately

  const shown = () => (driving ? fit : held ?? fit);
  return {
    get driving() {
      return driving;
    },
    /// This client's host fits `cols` x `rows`.
    fitted(cols, rows) {
      fit = { cols, rows };
      return shown();
    },
    /// This client sent the holder `cols` x `rows`.
    sent(cols, rows) {
      const t = now();
      sent = sent.filter((s) => t - s.at < echoMs);
      sent.push({ cols, rows, at: t });
    },
    /// The pane was focused, tapped or typed into here.
    claim() {
      if (driving) return null;
      driving = true;
      held = null;
      return fit;
    },
    /// The holder is `cols` x `rows`.
    holder(cols, rows) {
      const t = now();
      const ours = sent.some((s) => same(s, cols, rows) && t - s.at < echoMs) || (driving && same(fit, cols, rows));
      if (ours) return null;
      driving = false;
      held = { cols, rows };
      return held;
    },
  };
}
