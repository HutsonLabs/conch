// A tmux client's output, on its way into a pane's xterm — the pure half.
//
// term.hut's tmux server (shells.rs / hut_core::pty::render_conf) draws on
// the outer terminal's MAIN screen and scrolls it with line feeds, so every
// line a pane scrolls off lands in xterm's own scrollback: command blocks,
// ⌘↑ prompt jumps and ⌘F then work exactly as in a plain shell. What that
// arrangement cannot say on its own is recovered here, from the bytes:
//
//   Full-screen programs. vim or less inside the pane switch TMUX's
//   alternate screen, not ours, so without help their screens would scroll
//   into the shell's scrollback and the block chips would draw over them.
//   The config prefixes the outer title with ALT_MARK while the pane is on
//   its alternate screen; at that title this filter puts xterm on its own
//   alternate screen (DECSET 1049) — in-band, right where tmux said so —
//   and back off when the mark goes. tmux had already painted the first
//   frame by then, so each switch asks it to repaint (onRefresh → the
//   client's REFRESH_KEY, bound to refresh-client).
//
//   Where a shell-integration mark belongs. tmux writes a passthrough (the
//   wrapped OSC 133 / OSC 7 of the shell snippet) the moment it reads it,
//   at wherever the outer cursor is, and then resets the outer terminal —
//   homing the cursor. A second passthrough straight after the first (zsh's
//   precmd sends D, 7 and A in a row) therefore lands on the screen's top
//   row, and xterm would pin the prompt mark there. So the cursor is saved
//   after each passthrough (DECSC) and, when the next one arrives with
//   nothing but tmux's reset in between, put back first (DECRC). tmux never
//   relies on the cursor after a passthrough — it resets and repositions —
//   so the restore moves nothing it draws.
//
//   Skipped lines. tmux batches a pane's output per read and scrolls the
//   outer screen at most a screenful per batch (screen-write.c caps it at
//   the scroll region's height), so a burst — `cat` of a big file — reaches
//   xterm with holes; tmux's own history keeps every line. A capped scroll
//   is a run of bare line feeds exactly as long as the region; where one
//   ends, this filter injects a private OSC (DROP_OSC), whose handler marks
//   the row so terminals.js can say so and fetch the exact text instead.
//
// No DOM, no xterm: ui/test/tmuxStream.test.js feeds it byte streams
// captured from a real tmux 3.7c client.

/// Prefixed to the outer title while the pane is on tmux's alternate
/// screen. Mirrors hut_core::pty::ALT_MARK.
export const ALT_MARK = "⁣";
/// Written into the client's input: tmux repaints the client
/// (user-keys[90] → refresh-client). Mirrors hut_core::pty::REFRESH_KEY.
export const REFRESH_KEY = "\u{10FFFD}";
/// Written into the client's input: tmux's copy mode over its exact history
/// (user-keys[91] → copy-mode). Mirrors hut_core::pty::COPY_MODE_KEY.
export const COPY_MODE_KEY = "\u{10FFFC}";
/// The private OSC this filter injects where tmux may have skipped lines.
/// Never sent by anything else; terminals.js consumes it.
export const DROP_OSC = 7769;

const ESC = 0x1b;
const enc = new TextEncoder();
const ALT_ON = enc.encode("\x1b[?1049h");
const ALT_OFF = enc.encode("\x1b[?1049l");
const DROP = enc.encode(`\x1b]${DROP_OSC};\x07`);
const SAVE = enc.encode("\x1b7");
const RESTORE = enc.encode("\x1b8");
const MARK = enc.encode(ALT_MARK); // e2 81 a3

const G = 0, E = 1, E_INT = 2, CSI = 3, OSC = 4, OSC_E = 5, STR = 6, STR_E = 7;

/// The title without the mark, and whether it was there.
export function splitTitle(title) {
  const t = String(title ?? "");
  return t.startsWith(ALT_MARK) ? { alt: true, title: t.slice(ALT_MARK.length) } : { alt: false, title: t };
}

/// Is this CSI (params + final) part of the reset tmux sends after a
/// passthrough — attributes, modes, the cursor homed, the region reset —
/// rather than a move to somewhere it means to draw?
function resetCsi(params, final) {
  if (final === 0x6d || final === 0x72) return true; // SGR (and >4;2m), DECSTBM
  if (final === 0x68 || final === 0x6c) return params.startsWith("?"); // private modes
  if (final === 0x48) return params === "" || params === "1;1" || params === "1"; // home
  return false;
}

/// One pane's filter. `rows()` is the terminal's height (the scroll region
/// when tmux has not set one); `onRefresh()` is called after each screen
/// switch, outside the byte loop.
export function createTmuxStream({ rows = () => 24, onRefresh = () => {} } = {}) {
  let st = G;
  let params = "";
  let head = []; // the first bytes of an OSC: enough to tell which one
  let oscAt = -1; // where this OSC's ESC is in the current chunk, or -1
  let oscHomed = false; // the cursor was only reset since the last passthrough
  let homed = false;
  let lfRun = 0;
  let top = 1, bottom = 0; // scroll region, 1-based; bottom 0 = the last row
  let alt = false;

  function reset() {
    st = G;
    params = "";
    head = [];
    oscAt = -1;
    oscHomed = homed = false;
    lfRun = 0;
    top = 1;
    bottom = 0;
    alt = false;
  }

  /// Bytes in, bytes out — the same bytes, plus whatever the cues need
  /// spliced in. Strings (never sent by the PTY path) pass through.
  function feed(bytes) {
    if (typeof bytes === "string" || !bytes?.length) return bytes;
    let out = null; // segments, only once something is spliced
    let from = 0;
    let refresh = false;
    const splice = (at, ins) => {
      out ??= [];
      out.push(bytes.subarray(from, at), ins);
      from = at;
    };
    const oscDone = (end) => {
      const kind = oscKind();
      if (kind === "mark") {
        if (oscHomed && oscAt >= from) splice(oscAt, RESTORE);
        splice(end, SAVE);
        homed = true;
      } else if (kind === "title") {
        const flip = titleFlip();
        if (flip) {
          splice(end, flip);
          refresh = true;
        }
      }
    };
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (st === G) {
        if (b === 0x0a) {
          lfRun++;
          homed = false;
          continue;
        }
        if (lfRun) {
          const height = (bottom || rows()) - top + 1;
          if (!alt && top === 1 && height > 1 && lfRun >= height) splice(i, DROP);
          lfRun = 0;
        }
        if (b === ESC) {
          st = E;
          oscAt = i;
        } else homed = false; // something drawn, or the cursor moved
      } else if (st === E) {
        if (b === 0x5b) { st = CSI; params = ""; }
        else if (b === 0x5d) { st = OSC; head = []; oscHomed = homed; }
        else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) { st = STR; homed = false; }
        else if (b >= 0x20 && b <= 0x2f) st = E_INT; // ESC ( B: a charset, part of the reset
        else if (b === ESC) oscAt = i;
        else { st = G; homed = false; }
      } else if (st === E_INT) {
        st = G;
      } else if (st === CSI) {
        if (b >= 0x30 && b <= 0x3f) params += String.fromCharCode(b);
        else if (b >= 0x40 && b <= 0x7e) {
          if (b === 0x72 && !/[<=>?]/.test(params)) { // DECSTBM
            const [t, btm] = params.split(";").map((n) => parseInt(n, 10));
            top = t > 0 ? t : 1;
            bottom = btm > 0 ? btm : 0;
          }
          if (!resetCsi(params, b)) homed = false;
          st = G;
        } else if (b === ESC) { st = E; oscAt = i; }
        else if (b < 0x20 || b > 0x2f) st = G; // malformed; 0x20-0x2f are intermediates
      } else if (st === OSC) {
        if (b === 0x07) {
          st = G;
          oscDone(i + 1);
        } else if (b === ESC) st = OSC_E;
        else if (head.length < 8) head.push(b);
      } else if (st === OSC_E) {
        if (b === 0x5c) {
          st = G;
          oscDone(i + 1);
        } else if (b === ESC) st = OSC_E;
        else st = G;
      } else if (st === STR) {
        if (b === ESC) st = STR_E;
      } else if (st === STR_E) {
        st = b === 0x5c ? G : b === ESC ? STR_E : STR;
      }
    }
    // An OSC whose ESC was in this chunk can't be spliced before next time.
    if (st === OSC || st === OSC_E) oscAt = -1;
    else oscAt = -1;
    if (refresh) queueMicrotask(onRefresh);
    if (!out) return bytes;
    out.push(bytes.subarray(from));
    let n = 0;
    for (const s of out) n += s.length;
    const merged = new Uint8Array(n);
    let at = 0;
    for (const s of out) {
      merged.set(s, at);
      at += s.length;
    }
    return merged;
  }

  /// "title" (OSC 0 / 2), "mark" (a passthrough-borne OSC 133 or OSC 7), or
  /// null for anything else.
  function oscKind() {
    const h = String.fromCharCode(...head.slice(0, 4));
    if (h.startsWith("0;") || h.startsWith("2;")) return "title";
    if (h.startsWith("133;") || h.startsWith("7;")) return "mark";
    return null;
  }

  /// A title that changes the pane's screen: the switch to splice in after
  /// it, else null.
  function titleFlip() {
    const marked = head.length >= 5 && head[2] === MARK[0] && head[3] === MARK[1] && head[4] === MARK[2];
    if (marked === alt) return null;
    alt = marked;
    lfRun = 0;
    return alt ? ALT_ON : ALT_OFF;
  }

  return { feed, reset, get alt() { return alt; } };
}

// --- Resizing the way tmux does ---------------------------------------------

/// Resize `term` (an xterm on its main screen, showing a tmux client) to
/// cols × rows the way tmux resizes the pane behind it, so the rows tmux
/// repaints land on the rows that carry their markers.
///
/// Taller: tmux pulls lines back out of its history onto the top of the
/// pane wherever its cursor is; xterm pulls scrollback only with the cursor
/// on its last row, else adds blank rows at the bottom — which would leave
/// every block on screen pinned that many rows above its text after tmux's
/// repaint, and the pulled lines in the scrollback twice. Shorter: both drop
/// the rows below the cursor first and push the rest into history, but
/// xterm counts tmux's status line as one of those rows (`statusRows`).
/// So the cursor is put where xterm then does what tmux does, and back (tmux
/// repositions it with its repaint anyway).
///
/// Reaches into xterm's buffer (`_core._bufferService.buffer`, vendored
/// 6.0.0): without it, it is an ordinary resize.
export function resizeLikeTmux(term, resize, cols, rows, statusRows = 1) {
  const buf = term.buffer?.active?.type === "normal" ? term._core?._bufferService?.buffer : null;
  if (!buf || typeof buf.y !== "number" || typeof buf.ybase !== "number" || rows === term.rows) {
    return resize(cols, rows);
  }
  const y = buf.y;
  const base = buf.ybase;
  buf.y = rows > term.rows ? term.rows - 1 : Math.min(term.rows - 1, y + statusRows);
  try {
    return resize(cols, rows);
  } finally {
    buf.y = Math.max(0, Math.min(rows - 1, y + base - buf.ybase));
  }
}

// --- The exact text of a block tmux skipped lines of ------------------------

const squash = (l) => l.replace(/\s+/g, "");
const trimTail = (lines) => {
  const out = lines.map((l) => l.trimEnd());
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
};

/// How many of T's lines, from `i` down (dir 1) or up (dir -1), spell
/// exactly `want` — or -1. Compared with whitespace removed: tmux joins a
/// wrapped line (-J) that reached xterm as separate rows (tmux positions the
/// cursor for a continuation rather than letting it wrap), and pads its rows
/// its own way.
function linesSpelling(T, i, want, dir) {
  if (!want) return -1;
  let got = "";
  for (let k = 0; i + k * dir >= 0 && i + k * dir < T.length; k++) {
    const l = squash(T[i + k * dir]);
    got = dir > 0 ? got + l : l + got;
    if (got.length > want.length) return -1;
    if (got.length === want.length) return got === want ? k + 1 : -1;
    if (dir > 0 ? !want.startsWith(got) : !want.endsWith(got)) return -1;
  }
  return -1;
}

/// A block's exact output, read out of tmux's history (`capture-pane -p -J`
/// of the pane: history and screen, wrapped lines joined), or null when it
/// can't be placed with certainty.
///
///   history   the capture's text
///   head      the block's logical lines as xterm has them, from its command
///             line down to the first skipped row (exclusive)
///   cmdLines  how many of `head` are the command line (the prompt row and
///             its wrapped continuation) rather than output
///   tail      the block's logical lines from the last skipped row to its end
///   near      how far up from the history's end the tail may sit (the
///             capture is taken as the block finishes, so it is on screen)
///
/// The tail is found nearest the end, the head nearest above it: tmux's
/// copy has every line xterm has, plus the ones it skipped in between.
export function exactOutput({ history, head, cmdLines, tail, near = 200 }) {
  const T = trimTail(String(history ?? "").split("\n"));
  const H = squash(head.join(""));
  const C = squash(head.slice(0, cmdLines).join(""));
  const Z = squash(tail.join(""));
  if (!H || !C || !Z || cmdLines < 1 || head.length < cmdLines) return null;
  // The tail ends on a line of T with text in it, near the end.
  for (let j = T.length - 1; j >= 0 && j >= T.length - 1 - near; j--) {
    if (!squash(T[j])) continue;
    const zn = linesSpelling(T, j, Z, -1);
    if (zn < 0) continue;
    const tailStart = j - zn + 1;
    for (let i = tailStart - 1; i >= 0; i--) {
      if (!squash(T[i])) continue;
      const hn = linesSpelling(T, i, H, 1);
      if (hn < 0 || i + hn > tailStart) continue;
      const cn = linesSpelling(T, i, C, 1);
      if (cn < 0) continue;
      return trimTail(T.slice(i + cn, j + 1)).join("\n");
    }
    return null;
  }
  return null;
}

/// What a block's copied / sent output says when tmux skipped some of its
/// rows and the exact text could not be fetched.
export const DROPPED_NOTE =
  "… tmux skipped some of these lines on screen — the exact output is in tmux's history (right-click ▸ tmux history)";
