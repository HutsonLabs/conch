// The shell's slides in the iPad app on a Mac: the sidebar opening and
// closing, the top bar coming and going.
//
// The desktop animates the panels' own edge (index.html, `left` on #panes),
// which lays them out again on every frame: the terminal refits and the
// program in it redraws some twenty times a slide. WebKit's iPad engine drops
// frames over that, more so with the shell at the end of a link. Here the new
// layout lands at once and the finished picture slides, which the system
// animates by itself (a transform), and the panels take their new size once:
// before the slide if they grow, after it if they shrink, so no gap shows at
// the far edge meanwhile.
import { onMac } from "./platform.js";

/// What slides: the panels, the crumbs, the sidebar's buttons.
const PARTS = ["panes", "session-status", "sb-lead"];

/// How a part moves from rect `was` to `now`: its start offset, and how much
/// of its old size to keep until it has landed. Pure, for tests.
export function slideFrom(was, now) {
  return {
    x: was.left - now.left,
    y: was.top - now.top,
    keepW: Math.max(0, was.width - now.width),
    keepH: Math.max(0, was.height - now.height),
  };
}

let pending = false;
let land = null; // ends the slide under way

/// Slide the shell from how it looks now to how it is laid out once the
/// caller's change is made. Call it right before the change, which must be
/// made in the same turn.
export function slideShell({ ms = 340, easing = "cubic-bezier(0.32, 0.72, 0, 1)" } = {}) {
  if (!onMac || pending) return;
  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const parts = PARTS.map((id) => document.getElementById(id)).filter(Boolean);
  // Where they look to be, mid-slide included: a quick toggle turns around
  // from there.
  const was = parts.map((el) => el.getBoundingClientRect());
  pending = true;
  queueMicrotask(() => {
    pending = false;
    land?.();
    const moves = parts.map((el, i) => ({ el, ...slideFrom(was[i], el.getBoundingClientRect()) }));
    const panes = moves.find((m) => m.el.id === "panes");
    if (panes && (panes.keepW || panes.keepH)) {
      const { right, bottom } = getComputedStyle(panes.el);
      if (panes.keepW) panes.el.style.right = `${parseFloat(right) - panes.keepW}px`;
      if (panes.keepH) panes.el.style.bottom = `${parseFloat(bottom) - panes.keepH}px`;
    }
    const running = moves
      .filter((m) => Math.abs(m.x) > 0.5 || Math.abs(m.y) > 0.5)
      .map((m) => m.el.animate([{ translate: `${m.x}px ${m.y}px` }, { translate: "0px 0px" }], { duration: ms, easing }));
    if (!running.length) return;
    const done = () => {
      if (land !== done) return;
      land = null;
      for (const a of running) a.cancel();
      if (panes) panes.el.style.right = panes.el.style.bottom = "";
      // The panels place what depends on the window's edges by where they are.
      window.dispatchEvent(new Event("resize"));
    };
    land = done;
    running[0].finished.then(done, () => {});
  });
}
