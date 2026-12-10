// The notification log — the pure half of the bell (notifyUi.js). A toast
// still shows for a moment and leaves on its timer; what it said stays here
// until it's dismissed, so a message that landed while you were looking at
// another pane is still there to read. No DOM, no storage: toast.js feeds
// it (notify), notifyUi.js paints it, ui/test/notifyLog.test.js pins it.
//
// Not every message gets here. With Settings ▸ Notifications ▸ Minimal
// notifications on (the default), only what needs fixing is kept — see
// worthNotifying below; confirmations and progress are said to a screen
// reader and nothing more.
//
// Session-only on purpose. A toast reports something about the app as it is
// now ("Pushed main", "Connection lost"); after a relaunch it would describe
// a state that no longer exists.

// The oldest go first past this — a burst of failures over a dropped
// connection is one problem, and the menu only needs its recent half.
export const LOG_MAX = 50;

/// A fresh log: entries newest first, and the ones not yet seen.
export function emptyLog() {
  return { entries: [], nextId: 1 };
}

/// Minimal notifications (Settings ▸ Notifications, `notify.minimal`): is
/// this something the user has to act on? Errors are, and so is anything
/// carrying a labelled action (`{ label, run }` — Discard, Retry: a call to
/// action). A confirmation ("Pushed main") or a progress line
/// ("Reconnecting…") isn't. Nor is an error the app already shows on
/// screen: a connection note (`cat` "connection"), a notify marked
/// `onScreen` (a remote workspace lost or not answering — the titlebar chip
/// says so), or one `covered` by an open incident (remoteUi.js). Ports
/// stay: they only ever speak when Settings ▸ Notifications ▸ Ports was
/// switched on to hear them.
export function worthNotifying({ cat, kind, action = null, onScreen = false, covered = false } = {}) {
  if (cat === "connection" || onScreen || covered) return false;
  if (cat === "ports") return true;
  if (kind === "err") return true;
  return !!(action && typeof action === "object" && action.label && typeof action.run === "function");
}

/// Record a message. One about the same thing as an entry already in the
/// log (same `key`; without one, same text and kind) folds into it — its
/// count goes up, its text becomes the newest, and it moves to the top at
/// now — instead of stacking copies; it goes unread again either way.
export function addEntry(log, { message, kind = "info", key, at = Date.now(), onClick = null }) {
  const text = String(message);
  key ??= `${kind}:${text}`;
  const had = log.entries.find((e) => e.key === key);
  if (had) {
    const bumped = { ...had, message: text, kind, at, count: had.count + 1, read: false, onClick: onClick ?? had.onClick };
    return { ...log, entries: [bumped, ...log.entries.filter((e) => e !== had)] };
  }
  const entry = { id: log.nextId, key, message: text, kind, at, count: 1, read: false, onClick };
  return { entries: [entry, ...log.entries].slice(0, LOG_MAX), nextId: log.nextId + 1 };
}

/// Dismiss one entry.
export function dismiss(log, id) {
  return { ...log, entries: log.entries.filter((e) => e.id !== id) };
}

/// Dismiss everything.
export function clearAll(log) {
  return { ...log, entries: [] };
}

/// Opening the menu reads everything in it.
export function markAllRead(log) {
  if (log.entries.every((e) => e.read)) return log;
  return { ...log, entries: log.entries.map((e) => (e.read ? e : { ...e, read: true })) };
}

/// The bell's badge: how many are unread, and whether any of those is an
/// error (the badge turns red). `text` caps at 9+ so it stays one chip.
export function badgeOf(log) {
  const unread = log.entries.filter((e) => !e.read);
  const n = unread.length;
  return { n, err: unread.some((e) => e.kind === "err"), text: n > 9 ? "9+" : n ? String(n) : "" };
}

/// An entry's age for the menu: "now", "5m", "2h", "3d".
export function ageLabel(at, now = Date.now()) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
