// OS notification banners, and the unattended agents' bell feed.
//
// Two jobs, both small. The first is a best-effort OS banner
// (`sendOsNotification`) that any surface can raise — terminals.js uses it when
// a long command finishes while the window is in the background. The second is
// the announce://event subscription: the backend (src-tauri/src/announce.rs)
// announces agents nobody is watching as they appear and finish, and those
// become rows in the titlebar bell. That feed is the one notification path that
// does not depend on any panel or poll being open, which is exactly why it
// lives here rather than in the fleet.
//
// Agent notices for agents the fleet *is* watching come from the fleet poll
// instead (dashboard.js fleetBellEvents → the `fleet-notify` event), which sees
// every agent on every host.
import { notifyBell, setBellFooter } from "./titlebar.js";
import { getSetting } from "./settings.js";
import { listen } from "./tauri.js";
import {
  handleAnnounce, renderUnattendedFooter, UNATTENDED_CSS,
} from "./unattended.js";

let notifyGranted = false;

export async function initNotifications() {
  initUnattended();

  const n = window.__TAURI__?.notification;
  if (!n) return;
  try {
    notifyGranted = await n.isPermissionGranted();
    if (!notifyGranted) notifyGranted = (await n.requestPermission()) === "granted";
  } catch {
    // notifications unavailable; the bell still records everything
  }
}

function osNotify(title, body) {
  // The bell always records; only the OS banner is opt-out (Settings ▸ Agents).
  if (!getSetting("claudeNotify")) return;
  sendOsNotification(title, body);
}

/// The raw OS banner, no opt-out gate and no bell entry — for surfaces that
/// raise their own notices (terminals.js's long-command completions).
/// Best-effort everywhere.
export function sendOsNotification(title, body) {
  if (window.__TAURI__) {
    if (!notifyGranted) return;
    try {
      window.__TAURI__.notification.sendNotification({ title, body });
    } catch {
      // best-effort
    }
    return;
  }
  webNotify(title, body);
}

// Browser fallback: the web Notification API. Permission is requested lazily —
// at the first notification-worthy moment rather than page load — and a denial
// just means the bell carries the news alone.
function webNotify(title, body) {
  if (typeof Notification === "undefined") return;
  const show = () => {
    try {
      new Notification(title, { body });
    } catch {
      // best-effort
    }
  };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default")
    Notification.requestPermission()
      .then((p) => p === "granted" && show())
      .catch(() => {});
}

// --- Unattended agents -------------------------------------------------------
// The bell's rows for agents nobody is watching. The rendering and the
// event → row derivation live in unattended.js (standalone, bun-tested in
// ui/test/unattended.test.js); this is the wiring — the subscription, the OS
// banner + bell entry, the popover footer, and the injected row styles.
function initUnattended() {
  ensureUnattendedStyles();
  setBellFooter(renderUnattendedFooter);
  listen("announce://event", (e) =>
    handleAnnounce(e.payload, {
      notify: (title, body, onClick, row) => {
        osNotify(title, body);
        notifyBell(title, body, onClick, row);
      },
    })
  );
}

// Injected once rather than living in index.html — the popover chrome there
// predates these rows. Tokens only.
let unattendedStyle = null;
function ensureUnattendedStyles() {
  if (unattendedStyle || typeof document === "undefined" || !document.head) return;
  unattendedStyle = document.head.appendChild(document.createElement("style"));
  unattendedStyle.textContent = UNATTENDED_CSS;
}
