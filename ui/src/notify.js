// Per-anchor alert badges + OS notifications for the chat panel.
// Badge states are surfaced on the anchor chip; needs-input / done / error also
// fire an OS notification whenever the user isn't actually looking at that
// conversation — either it's a background anchor, or it's the active one but the
// app window is unfocused (they alt-tabbed away). Anchorless (__global__)
// conversations have no chip.
//
// This is no longer the bell's main source. Agent notices come from the fleet
// poll now (dashboard.js fleetBellEvents → the `fleet-notify` event), which
// sees every agent on every host rather than the one conversation a panel
// happens to be attached to. What stays here is chat-scoped: the anchor chips'
// badges, the OS banners for those conversations, and the unattended agents'
// announce feed below — the one notification path that does not depend on any
// panel or poll being open.
import { setAnchorBadge, setAnchorActivity } from "./anchors.js";
import { notifyBell, setBellFooter } from "./titlebar.js";
import { getCurrent, convs } from "./convs.js";
import { getSetting } from "./settings.js";
import { listen } from "./tauri.js";
import {
  handleAnnounce, isOwnAgent, renderUnattendedFooter, UNATTENDED_CSS,
} from "./unattended.js";

let notifyGranted = false;
// Whether the app window currently has focus. When it doesn't, even the active
// conversation's completions are "background" for notification purposes.
let appFocused = typeof document !== "undefined" ? document.hasFocus() : true;

// True when the user isn't watching this conversation right now, so its
// completion / permission prompt warrants an OS notification.
export function isBackground(conv) {
  return conv !== getCurrent() || !appFocused;
}

export async function initNotifications() {
  // Track window focus so completions while the user is away still notify. On
  // regaining focus, clear the active conversation's stale alert badge (they're
  // looking at it now).
  window.addEventListener("focus", () => {
    appFocused = true;
    const cur = getCurrent();
    if (cur && !cur.busy) badge(cur, "idle");
  });
  window.addEventListener("blur", () => {
    appFocused = false;
  });

  initUnattended();

  const n = window.__TAURI__?.notification;
  if (!n) return;
  try {
    notifyGranted = await n.isPermissionGranted();
    if (!notifyGranted) notifyGranted = (await n.requestPermission()) === "granted";
  } catch {
    // notifications unavailable; badges still work
  }
}

function osNotify(title, body) {
  // The bell always records; only the OS banner is opt-out (Settings ▸ Claude).
  if (!getSetting("claudeNotify")) return;
  sendOsNotification(title, body);
}

/// The raw OS banner, no chat-panel gating or bell — for surfaces outside the
/// chat (terminals.js's long-command completions). Best-effort everywhere.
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
// just means badges and the bell carry the news alone.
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

// Every OS notification also lands on the titlebar bell, where it stays until
// the user clicks it (or views that anchor's conversation).
export function notify(conv, title, body) {
  osNotify(title, body);
  notifyBell(conv.anchorId, title, body);
}

export function badge(conv, state) {
  if (conv.anchorId) setAnchorBadge(conv.anchorId, state);
}

// Live-activity label on the anchor chip (the running tool/action), so a
// background agent's current step is visible without switching to it.
export function activityLabel(conv, text) {
  if (conv.anchorId) setAnchorActivity(conv.anchorId, text);
}

// --- Unattended agents (E7) --------------------------------------------------
// The bell's rows for agents nobody is watching, from the backend's
// announce://event feed (src-tauri/src/announce.rs). The rendering and the
// event → row derivation live in unattended.js (standalone, bun-tested in
// ui/test/notify.test.js); this is the wiring — the subscription, the
// own-agent filter over convs, the OS banner + bell entry, the popover
// footer, and the injected row styles.
function initUnattended() {
  ensureUnattendedStyles();
  setBellFooter(renderUnattendedFooter);
  listen("announce://event", (e) =>
    handleAnnounce(e.payload, {
      // Agents this GUI's own conversations spawned/attached stay quiet:
      // their turns already notify through notify()/badge() above, and a
      // second banner for the same completion would be noise.
      isOwn: (agentId) => isOwnAgent(agentId, convs.values()),
      notify: (title, body, onClick, row) => {
        osNotify(title, body);
        notifyBell(null, title, body, onClick, row);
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
