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
//   after each passthrough (DECSC) and, when the next OSC arrives with
//   nothing but tmux's reset in between, put back first (DECRC) — however
//   the PTY happened to split the bytes: a chunk ending on an ESC holds it
//   back until the next one says what it starts. tmux never relies on the
//   cursor after a passthrough — it resets and repositions — so the
//   restore moves nothing it draws.
//
//   Skipped lines. tmux batches a pane's output per read and scrolls the
//   outer screen at most a screenful per batch (screen-write.c
//   screen_write_collect_flush_scrolled caps it at the scroll region's
//   height), so a burst — `cat` of a big file — reaches xterm with holes;
//   tmux's own history keeps every line. tmux's scrolls are the only bare
//   line feeds it sends more than one of in a row (cursor moves are \r\n or
//   a single \n), so a capped scroll is a run exactly as long as the region
//   — the pane's rows, above the status line unless tmux set one since.
//   Where one ends, this filter injects a private OSC (DROP_OSC), whose
//   handler marks the row so terminals.js can say so and fetch the exact
//   text instead. A run that long is also a scroll of exactly a screenful,
//   or of blank lines: terminals.js lets tmux's copy settle those.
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
/// Written into the client's input: size the window to this client, the
/// one in use (user-keys[92]; terminals.js claimSize). Mirrors
/// hut_core::pty::CLAIM_KEY.
export const CLAIM_KEY = "\u{10FFFB}";
/// The private OSC this filter injects where tmux may have skipped lines.
/// Never sent by anything else; terminals.js consumes it.
export const DROP_OSC = 7769;
/// How many lines of history tmux keeps per pane, and so the most a capture
/// can ask for. Mirrors hut_core::pty::HISTORY_LIMIT.
export const HISTORY_LIMIT = 50_000;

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

/// One pane's filter. `rows()` is the terminal's height and `statusRows()`
/// how many of its rows are tmux's status line (at the bottom, as
/// render_conf sets it): a pane scrolls inside the rows above it, which is
/// the scroll region whenever tmux has not said otherwise since a reset.
/// `onRefresh()` is called after each screen switch, outside the byte loop.
export function createTmuxStream({ rows = () => 24, statusRows = () => 0, onRefresh = () => {} } = {}) {
  let st = G;
  let params = "";
  let head = []; // the first bytes of an OSC: enough to tell which one
  let held = null; // an ESC that ended the last chunk, fed again with the next
  let homed = false; // only tmux's reset since the last passthrough
  let lfRun = 0;
  let top = 1, bottom = 0; // scroll region, 1-based; bottom 0 = not set since reset
  let alt = false;

  function reset() {
    st = G;
    params = "";
    head = [];
    held = null;
    homed = false;
    lfRun = 0;
    top = 1;
    bottom = 0;
    alt = false;
  }

  /// The rows a capped scroll fills: the region tmux last set, else the
  /// pane's — every row but the status line.
  function regionHeight() {
    const end = bottom || Math.max(1, rows() - (statusRows() || 0));
    return end - top + 1;
  }

  /// Bytes in, bytes out — the same bytes, plus whatever the cues need
  /// spliced in. Strings (never sent by the PTY path) pass through.
  function feed(input) {
    if (typeof input === "string" || !input?.length) return input;
    let bytes = input;
    if (held) {
      bytes = new Uint8Array(held.length + input.length);
      bytes.set(held);
      bytes.set(input, held.length);
      held = null;
    }
    let out = null; // segments, only once something is spliced
    let from = 0;
    let refresh = false;
    let esc = -1; // the ESC that started the sequence being read
    const splice = (at, ins) => {
      out ??= [];
      out.push(bytes.subarray(from, at), ins);
      from = at;
    };
    const oscDone = (end) => {
      const kind = oscKind();
      if (kind === "mark") {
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
    let i = 0;
    for (; i < bytes.length; i++) {
      const b = bytes[i];
      if (st === G) {
        if (b === 0x0a) {
          lfRun++;
          homed = false;
          continue;
        }
        if (lfRun) {
          const height = regionHeight();
          if (!alt && top === 1 && height > 1 && lfRun >= height) splice(i, DROP);
          lfRun = 0;
        }
        if (b === ESC) {
          st = E;
          esc = i;
        } else homed = false; // something drawn, or the cursor moved
      } else if (st === E) {
        if (b === 0x5b) { st = CSI; params = ""; }
        else if (b === 0x5d) {
          st = OSC;
          head = [];
          // tmux homed the cursor after the last passthrough and has not
          // moved it since: put it back where that passthrough was, so this
          // OSC (the next mark, most likely) lands there too.
          if (homed) splice(esc, RESTORE);
        }
        else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) { st = STR; homed = false; }
        else if (b >= 0x20 && b <= 0x2f) st = E_INT; // ESC ( B: a charset, part of the reset
        else if (b === ESC) esc = i;
        else { st = G; homed = false; }
      } else if (st === E_INT) {
        st = G;
      } else if (st === CSI) {
        if (b >= 0x30 && b <= 0x3f) params += String.fromCharCode(b);
        else if (b >= 0x40 && b <= 0x7e) {
          if (b === 0x72 && !/[<=>?]/.test(params)) { // DECSTBM
            const [t, btm] = params.split(";").map((n) => parseInt(n, 10));
            top = t > 0 ? t : 1;
            bottom = btm > 0 ? btm : rows();
          }
          if (!resetCsi(params, b)) homed = false;
          st = G;
        } else if (b === ESC) { st = E; esc = i; }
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
    // A chunk that ends on an ESC can't tell yet whether an OSC starts there
    // (and a cursor restore belongs in front of it): keep the ESC back and
    // read it again in front of the next chunk. Every state an ESC leads to
    // from here is reached the same way from G.
    let end = bytes.length;
    if (st === E) {
      held = bytes.slice(esc);
      end = esc;
      st = G;
    }
    if (refresh) queueMicrotask(onRefresh);
    if (!out && end === input.length && bytes === input) return input;
    out ??= [];
    out.push(bytes.subarray(from, end));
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

/// How much of a tmux client's xterm scrollback is tmux's history, line for
/// line — what resizeLikeTmux needs before it pulls lines back. Lines that
/// scroll off once the client has drawn its screen land in both; what is
/// above that (a restored snapshot, an earlier client's screen) is not
/// tmux's, and after tmux skips lines its history has lines xterm never got.
///
///   drawn()        after each write: the first one after reset() starts
///                  the count at the top of the client's screen
///   skipped()      tmux skipped lines above the screen's top row, just now
///   overwritten()  a resize had tmux paint other rows over the screen's top
///   known / more   resizeLikeTmux's options
export function createTmuxSync(term) {
  let mark = null; // the screen's top row when the count started
  let more = false; // tmux certainly has history beyond `known`
  const top = () => {
    mark?.dispose?.();
    const b = term.buffer.active;
    return b.type === "normal" ? term.registerMarker(-b.cursorY) ?? null : null;
  };
  return {
    reset() {
      mark?.dispose?.();
      mark = null;
      more = false;
    },
    drawn() {
      if (!mark) mark = top(); // on a full-screen program's screen: next time
    },
    skipped() {
      mark = top();
      more = true;
    },
    overwritten() {
      mark = top();
    },
    get known() {
      if (!mark) return 0;
      const base = term.buffer.normal.baseY;
      // Trimmed off the top of the scrollback: all of what is left came after.
      return mark.isDisposed ? base : Math.max(0, base - mark.line);
    },
    get more() {
      return more;
    },
  };
}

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
/// Pulling is only right while xterm's last scrollback lines are the ones
/// tmux pulls. `known` is how many of them are certainly tmux's too (lines
/// both scrolled off since the client attached or tmux last skipped lines —
/// tmuxSync), and `more` whether tmux certainly has at least as many as
/// xterm would pull (it does after skipping lines: it kept them). Beyond
/// `known`:
///   more      pull anyway — tmux pulls as many — and the pulled rows above
///             the known ones are about to be painted over with tmux's text;
///   otherwise don't pull (a fresh window has nothing to pull; xterm's lines
///             above the attach are a snapshot, not tmux's) — and since tmux
///             may pull some, every row on the screen may be painted over.
/// Either way `onOverwrite(from, to)` names those buffer lines, [from, to),
/// after the resize: once tmux has repainted, a block there that no longer
/// reads its own command (repaintedAway) goes.
///
/// Reaches into xterm's buffer (`_core._bufferService.buffer`, vendored
/// 6.0.0): without it, it is an ordinary resize.
export function resizeLikeTmux(term, resize, cols, rows, { statusRows = 1, known = Infinity, more = true, onOverwrite } = {}) {
  const buf = term.buffer?.active?.type === "normal" ? term._core?._bufferService?.buffer : null;
  if (!buf || typeof buf.y !== "number" || typeof buf.ybase !== "number" || rows === term.rows) {
    return resize(cols, rows);
  }
  const y = buf.y;
  const base = buf.ybase;
  const pull = Math.min(rows - term.rows, base); // what xterm pulls with its cursor on the last row
  const grow = rows > term.rows;
  const pulls = grow && pull > 0 && (pull <= known || more);
  let overwritten = null;
  if (grow && pull > known) overwritten = pulls ? [base - pull, base - Math.max(0, known)] : [base, base + rows];
  buf.y = !grow ? Math.min(term.rows - 1, y + statusRows) : pulls ? term.rows - 1 : 0;
  try {
    return resize(cols, rows);
  } finally {
    buf.y = Math.max(0, Math.min(rows - 1, y + base - buf.ybase));
    if (overwritten && onOverwrite) onOverwrite(overwritten[0], overwritten[1]);
  }
}

const squash = (l) => l.replace(/\s+/g, "");

/// After tmux repainted rows [from, to) that a resize may have shifted
/// (resizeLikeTmux onOverwrite): has `span` (a cmdSpans span) lost its
/// rows? It has when its command row is in there and no longer reads the
/// command it ran. `rowsText(a, b)` is rows a..b's text. A span with no
/// command to check (still at its prompt, or C without A) is given the
/// benefit of the doubt.
export function repaintedAway(span, from, to, rowsText) {
  const line = (m) => (m && !m.isDisposed && m.line >= 0 ? m.line : null);
  const at = line(span.cmdMark);
  if (!span.command || at == null || at < from || at >= to) return false;
  const exec = line(span.execMark) ?? at + 1;
  return !squash(rowsText(at, Math.max(at, exec - 1))).includes(squash(span.command));
}

// --- The exact text of a block tmux skipped lines of ------------------------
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
