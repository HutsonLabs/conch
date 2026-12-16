// The page's half of the hang watchdog (src-tauri/src/hang.rs).
//
// Once a second the page tells the backend it is alive, whether it has focus,
// and its last few breadcrumbs. A page stuck in a script stops beating; the
// watchdog notices, and the report it writes says what the page did last —
// which workspace it was switching to, which shell it was spawning, which
// link had died. Breadcrumbs are cheap on purpose: a string pushed onto a
// short ring, nothing sent until the next beat.
//
// The desktop webview only (see `beats`). Pure but for
// initHangWatch, which main.js hands the transport (tauri.js reads `window` as
// it loads).

/// How many breadcrumbs a beat carries.
const KEEP = 30;
const BEAT_MS = 1000;

const crumbs = [];

/// `12:03:48.120` — local wall time, to the millisecond.
export function stamp(d) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/// Note what the page is doing, for the next freeze report.
export function crumb(text) {
  crumbs.push(`${stamp(new Date())} ${text}`);
  if (crumbs.length > KEEP) crumbs.splice(0, crumbs.length - KEEP);
}

/// The ring as it stands (oldest first).
export function breadcrumbs() {
  return crumbs.slice();
}

/// Whether this page beats at all: the desktop app only. A browser client
/// has no watchdog behind it, and neither does the touch app (hang.rs's
/// watchdog is desktop-only), where a beat a second would only wake the
/// phone's CPU for nothing.
export const beats = ({ inApp, mobile }) => !!inApp && !mobile;

export function initHangWatch({ invoke, inApp, mobile = false, every = setInterval }) {
  if (!beats({ inApp, mobile })) return;
  every(() => {
    const focused = document.hasFocus() && document.visibilityState === "visible";
    invoke("ui_heartbeat", { focused, crumbs }).catch(() => {});
  }, BEAT_MS);
}
