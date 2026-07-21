// Usage rings in the chat header: how full the current conversation's context
// window is, plus the plan's 5-hour and weekly limits.
//
// The two plan rings come from the Rust `usage_fetch` command (see usage.rs)
// and are polled on a timer. That endpoint is undocumented, so treat every
// failure as "no data" and dim those rings rather than surfacing an error —
// the session ring is computed locally and keeps working regardless.
import { invoke } from "./tauri.js";

const POLL_MS = 60_000;
// Circumference of the r=6 circle in the markup (2 * PI * 6).
const CIRC = 37.699;

const host = document.getElementById("usage-rings");
const rings = new Map(); // name -> { root, fill, pct }

function ring(name) {
  if (!rings.has(name)) {
    const root = host?.querySelector(`.uring[data-ring="${name}"]`);
    if (!root) return null;
    rings.set(name, {
      root,
      fill: root.querySelector(".ufill"),
      pct: root.querySelector(".upct"),
    });
  }
  return rings.get(name);
}

/// Paint one ring. `percent` is 0-100; null/undefined dims it to "no data".
function paint(name, percent, tip) {
  const r = ring(name);
  if (!r) return;
  if (tip) r.root.title = tip;
  const known = typeof percent === "number" && Number.isFinite(percent);
  r.root.classList.toggle("unknown", !known);
  if (!known) {
    // Clear any severity left over from the last known value, or the ring keeps
    // showing red after the data goes away.
    r.root.classList.remove("warn", "crit");
    r.pct.textContent = "–";
    r.fill.style.strokeDashoffset = CIRC;
    return;
  }
  const p = Math.max(0, Math.min(100, percent));
  r.pct.textContent = `${Math.round(p)}%`;
  r.fill.style.strokeDashoffset = CIRC * (1 - p / 100);
  r.root.classList.toggle("warn", p >= 70 && p < 90);
  r.root.classList.toggle("crit", p >= 90);
}

function resetHint(iso) {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const mins = Math.round((t.getTime() - Date.now()) / 60000);
  if (mins <= 0) return " · resets now";
  if (mins < 60) return ` · resets in ${mins}m`;
  const hrs = Math.round(mins / 60);
  return hrs < 48 ? ` · resets in ${hrs}h` : ` · resets in ${Math.round(hrs / 24)}d`;
}

/// Context-window fill for the conversation on screen. Called by claude.js as
/// token counts arrive, and again on anchor switch so the ring always tracks
/// the conversation actually being displayed.
export function setSessionUsage(percent) {
  paint("session", percent, "Context used by this conversation");
}

async function poll() {
  try {
    const u = await invoke("usage_fetch");
    paint("fiveHour", u?.fiveHour?.percent, `5-hour limit${resetHint(u?.fiveHour?.resetsAt)}`);
    paint("week", u?.week?.percent, `Weekly limit${resetHint(u?.week?.resetsAt)}`);
  } catch {
    // No OAuth token, offline, or the endpoint moved — dim and try again later.
    paint("fiveHour", null, "5-hour limit — unavailable");
    paint("week", null, "Weekly limit — unavailable");
  }
}

export function initUsage() {
  if (!host) return;
  host.hidden = false;
  setSessionUsage(null);
  poll();
  setInterval(poll, POLL_MS);
  // A window regaining focus after a long idle stretch has stale numbers.
  window.addEventListener("focus", poll);
}
