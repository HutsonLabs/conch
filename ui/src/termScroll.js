// Scrolling a terminal on iOS, the phone and the iPad alike. xterm 6 scrolls
// its viewport on wheel events only, and WKWebView sends it none: not for a
// finger, and not for a trackpad's two-finger scroll or a mouse wheel either,
// which iOS hands the web view's own scroll view (our page never scrolls, so
// they went nowhere). So:
//
// - a vertical finger drag on a terminal becomes scrollLines, row by row,
//   and a flick keeps going and slows the way a scroll view does;
// - a trackpad or mouse scroll arrives from the shell (src/ios_window.rs, an
//   indirect-scroll pan recogniser on the web view) through
//   window.__hutTrackpad, and drives the same rows and fling.
//
// A full-screen program (vim, less, Claude Code's fullscreen mode) has no
// scrollback to move: there each row is a wheel notch on the terminal, which
// xterm turns into what the program asked for — a mouse wheel report, or
// ↑/↓. A tap still reaches xterm and focuses it.
//
// The terminal moved is the one under the finger or the pointer (two panels
// on a wide iPad), not just the focused one.
import { termAt } from "./terminals.js";
import { DRAG_SLOP, dragLines, releaseVelocity, flingStep, FLING_MIN } from "./mobileNav.js";

const hostAt = (el) => el?.closest?.("#terminal-stack .xterm") ?? null;

export function initTermScroll() {
  let g = null; // the drag (finger or trackpad) in progress
  let fling = 0; // the running fling's frame, or 0
  let lastWheel = -Infinity; // a real wheel event's time: WebKit sent one itself
  const stopFling = () => {
    if (fling) cancelAnimationFrame(fling);
    fling = 0;
  };
  // Spend `travel` pt (up positive) on the drag's terminal; the part short
  // of a row is carried in s.acc.
  const scrollBy = (s, travel) => {
    const term = s.term;
    if (!term?.element?.isConnected) return false;
    const screen = s.host.querySelector(".xterm-screen");
    const { lines, rest } = dragLines(s.acc + travel, (screen?.clientHeight ?? 0) / term.rows);
    s.acc = rest;
    if (!lines) return true;
    if (term.buffer.active.type === "alternate") {
      const r = screen?.getBoundingClientRect();
      const at = { clientX: r ? r.left + r.width / 2 : 0, clientY: r ? r.top + r.height / 2 : 0 };
      for (let i = 0; i < Math.abs(lines); i++) {
        screen?.dispatchEvent(new WheelEvent("wheel", {
          ...at, deltaY: Math.sign(lines), deltaMode: WheelEvent.DOM_DELTA_LINE, bubbles: true, cancelable: true,
        }));
      }
      return true;
    }
    const before = term.buffer.active.viewportY;
    term.scrollLines(lines);
    return term.buffer.active.viewportY !== before; // false: at an end, a fling stops
  };
  const start = (el) => {
    stopFling();
    const host = hostAt(el);
    const term = host && termAt(host);
    return term ? { host, term, acc: 0, on: false, samples: [] } : null;
  };
  // A fling only through scrollback: in a full-screen program it would be a
  // burst of keys the program never asked for. `v` pt/ms, up positive.
  const flingFrom = (s, v) => {
    if (s.term.buffer.active.type !== "normal" || Math.abs(v) < FLING_MIN) return;
    let then = performance.now();
    const frame = (now) => {
      const step = flingStep(v, Math.min(now - then, 50));
      then = now;
      v = step.v;
      fling = v && scrollBy(s, step.travel) ? requestAnimationFrame(frame) : 0;
    };
    fling = requestAnimationFrame(frame);
  };

  // --- a finger -------------------------------------------------------------
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    g = e.touches.length === 1 ? start(e.target) : null;
    if (g) Object.assign(g, { x: t.clientX, y: t.clientY, last: t.clientY });
    else stopFling();
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!g || g.x === undefined) return;
    const t = e.touches[0];
    if (!g.on) {
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      if (Math.abs(dy) < DRAG_SLOP || Math.abs(dy) < Math.abs(dx)) return;
      g.on = true;
    }
    e.preventDefault();
    scrollBy(g, g.last - t.clientY);
    g.last = t.clientY;
    g.samples.push({ t: e.timeStamp, y: t.clientY });
    if (g.samples.length > 8) g.samples.shift();
  }, { passive: false });
  const end = (e) => {
    const s = g;
    g = null;
    if (!s?.on || e.type !== "touchend") return;
    flingFrom(s, releaseVelocity(s.samples, e.timeStamp));
  };
  document.addEventListener("touchend", end);
  document.addEventListener("touchcancel", end);

  // --- a trackpad or mouse wheel, from the shell ------------------------------
  // Should this WebKit ever send wheel events for them itself, xterm already
  // scrolls on those, and the shell's copy of the gesture is dropped.
  document.addEventListener("wheel", (e) => {
    if (e.isTrusted) lastWheel = e.timeStamp;
  }, { capture: true, passive: true });
  // phase: "began" | "changed" | "ended" | "cancelled"; x, y where the
  // pointer is (CSS px); dy the content's travel since the last call (pt,
  // down positive, as UIKit's translation); vy its speed at the end (pt/s).
  window.__hutTrackpad = (phase, x, y, dy, vy) => {
    if (performance.now() - lastWheel < 250) {
      g = null;
      return;
    }
    if (phase === "began") {
      g = start(document.elementFromPoint(x, y));
      if (g) scrollBy(g, -dy);
      return;
    }
    if (!g) return;
    if (phase === "changed") {
      scrollBy(g, -dy);
      g.samples.length++;
      return;
    }
    const s = g;
    g = null;
    // A mouse wheel's notch is a gesture of a move or two: no fling after it.
    if (phase === "ended" && s.samples.length > 2) flingFrom(s, -vy / 1000);
  };
}
