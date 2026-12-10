// The bell — the titlebar's right end, opposite the crumbs. Toasts still pop
// up under it for a moment and leave on their timers (toast.js); the bell
// keeps what they said until it's dismissed. Its badge counts what arrived
// since the menu was last open (red when one of those is an error); opening
// the menu reads them. Each entry can be copied or dismissed, an entry whose
// toast was a button (a copy the browser refused) still runs it on a click,
// and Do not disturb sends messages here without the popup. Settings ▸
// Notifications says which categories pop up at all (popupAllowed), and
// its Minimal notifications switch (on by default) keeps out of the bell
// whatever doesn't need fixing (notifyAllowed).
//
// ⌘⇧B opens and closes the menu, ⌘⇧X dismisses everything (keys.js); in the
// menu ↑/↓ move between entries and ⌫ dismisses the one in focus.
import {
  notifyLog, setNotifyLog, onNotifyLog, notifyQuiet, setNotifyQuiet, setNotifyShownElsewhere, dropToasts,
  setNotifyPopups, setNotifyFilter,
} from "./toast.js";
import { getSetting } from "./settings.js";
import { ageLabel, badgeOf, clearAll, dismiss, markAllRead, worthNotifying } from "./notifyLog.js";
import { div, el } from "./dom.js";
import { getUiState, saveUiState } from "./uistate.js";
import { copyText } from "./clipboard.js";

const bellBtn = () => document.getElementById("notify-btn");
const badgeEl = () => document.getElementById("notify-badge");
const menuEl = () => document.getElementById("notify-menu");

const svg = (paths) =>
  '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  paths.map((d) => `<path d="${d}"/>`).join("") + "</svg>";
// Tabler bell / bell-off / copy / x.
const BELL = svg(["M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3H4a4 4 0 0 0 2-3v-3a7 7 0 0 1 4-6", "M9 17v1a3 3 0 0 0 6 0v-1"]);
const BELL_OFF = svg([
  "M9.346 5.353c.21-.129.428-.246.654-.353a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3m-1 3H4a4 4 0 0 0 2-3v-3a7 7 0 0 1 1.273-3.707",
  "M9 17v1a3 3 0 0 0 6 0v-1", "M3 3l18 18",
]);
const COPY = svg(["M7 9.667A2.667 2.667 0 0 1 9.667 7h8.666A2.667 2.667 0 0 1 21 9.667v8.666A2.667 2.667 0 0 1 18.333 21H9.667A2.667 2.667 0 0 1 7 18.333z", "M4.012 16.737A2 2 0 0 1 3 15V5c0-1.1.9-2 2-2h10c.75 0 1.158.385 1.5 1"]);
const CROSS = svg(["M18 6L6 18", "M6 6l12 12"]);

let open = false;
let ageTimer = null;
// What was unread when the menu opened, or arrived while it's open: those
// rows keep their "new" tint for this opening, after the log reads them.
const fresh = new Set();

function paintBell() {
  const btn = bellBtn();
  if (!btn) return;
  const b = badgeOf(notifyLog());
  const badge = badgeEl();
  badge.textContent = b.text;
  badge.hidden = !b.n;
  badge.classList.toggle("err", b.err);
  btn.querySelector(".nb-on").hidden = notifyQuiet();
  btn.querySelector(".nb-off").hidden = !notifyQuiet();
  const what = b.n ? `${b.n} new notification${b.n === 1 ? "" : "s"}` : "Notifications";
  btn.setAttribute("aria-label", what + (notifyQuiet() ? " (Do not disturb)" : ""));
  btn.querySelector(".hut-tip-text").textContent = notifyQuiet() ? "Notifications — Do not disturb" : "Notifications";
}

function entryRow(entry) {
  const row = div(`notif-item ${entry.kind}${fresh.has(entry.id) ? " unread" : ""}${entry.onClick ? " acts" : ""}`);
  row.tabIndex = 0;
  row.dataset.id = entry.id;
  row.setAttribute("role", "listitem");
  const body = div("notif-body");
  body.appendChild(div("notif-text", entry.message));
  const meta = div("notif-meta", ageLabel(entry.at) + (entry.count > 1 ? ` · ×${entry.count}` : ""));
  meta.title = new Date(entry.at).toLocaleString();
  body.appendChild(meta);
  row.appendChild(body);
  const acts = div("notif-acts");
  const copy = el("button", "notif-act");
  copy.innerHTML = COPY;
  copy.title = "Copy";
  copy.setAttribute("aria-label", "Copy the message");
  copy.addEventListener("click", (e) => {
    e.stopPropagation();
    copyText(entry.message);
    copy.classList.add("done");
  });
  const x = el("button", "notif-act");
  x.innerHTML = CROSS;
  x.title = "Dismiss (⌫)";
  x.setAttribute("aria-label", "Dismiss");
  x.addEventListener("click", (e) => {
    e.stopPropagation();
    dismissRow(entry.id);
  });
  acts.append(copy, x);
  row.appendChild(acts);
  // The toast that was a button is still one here: run it, and it's done.
  if (entry.onClick) {
    row.title = "Click to run";
    row.addEventListener("click", () => {
      entry.onClick();
      dismissRow(entry.id);
    });
  }
  return row;
}

/// Dismiss one entry, keeping focus in the list (on the next row, else the
/// one before) so ⌫ can walk down it.
function dismissRow(id) {
  const rows = [...menuEl().querySelectorAll(".notif-item")];
  const i = rows.findIndex((r) => r.dataset.id === String(id));
  const hadFocus = menuEl().contains(document.activeElement);
  setNotifyLog(dismiss(notifyLog(), id));
  if (!hadFocus) return;
  const next = menuEl().querySelectorAll(".notif-item")[Math.min(i, rows.length - 2)];
  (next ?? menuEl().querySelector(".notif-clear:not(:disabled)") ?? bellBtn()).focus();
}

function paintMenu() {
  const menu = menuEl();
  if (!menu || !open) return;
  const log = notifyLog();
  menu.querySelector(".notif-clear").disabled = !log.entries.length;
  const dnd = menu.querySelector(".notif-dnd");
  dnd.setAttribute("aria-pressed", String(notifyQuiet()));
  dnd.innerHTML = notifyQuiet() ? BELL_OFF : BELL;
  dnd.title = notifyQuiet() ? "Do not disturb is on — popups are off" : "Do not disturb — keep messages here, no popups";
  const list = menu.querySelector(".notif-list");
  // A repaint (the ages ticking, a message arriving) keeps the row in focus.
  const focused = list.contains(document.activeElement) && document.activeElement.closest(".notif-item")?.dataset.id;
  list.replaceChildren(
    ...(log.entries.length ? log.entries.map(entryRow) : [div("notif-empty", "No notifications")]),
  );
  if (focused) list.querySelector(`.notif-item[data-id="${focused}"]`)?.focus();
}

/// Every change to the log repaints the bell, and the menu if it's up —
/// where a message arriving while it's open is read on arrival.
function onLog() {
  if (open && notifyLog().entries.some((e) => !e.read)) {
    for (const e of notifyLog().entries) if (!e.read) fresh.add(e.id);
    setNotifyLog(markAllRead(notifyLog())); // repaints, through here again
    return;
  }
  paintBell();
  paintMenu();
}

export function openNotifications() {
  if (open) return;
  open = true;
  setNotifyShownElsewhere(true);
  // The toasts sit where the menu opens.
  dropToasts();
  const btn = bellBtn();
  const menu = menuEl();
  btn.setAttribute("aria-expanded", "true");
  for (const e of notifyLog().entries) if (!e.read) fresh.add(e.id);
  paintMenu();
  menu.classList.add("open");
  // The bell sits in the toggle group at the window's left, so the menu
  // opens under it from its left edge (kept on screen). The bell can be
  // switched off (Settings ▸ Appearance ▸ Layout): then the menu takes the
  // window's top-left corner, under the top bar's row.
  const r = btn.getBoundingClientRect();
  const off = !r.width;
  const room = window.innerWidth - menu.offsetWidth - 6;
  menu.style.left = Math.max(6, Math.min(off ? 12 : r.left, room)) + "px";
  menu.style.right = "auto";
  menu.style.top = (off ? document.getElementById("titlebar")?.offsetHeight || 52 : r.bottom + 6) + "px";
  setNotifyLog(markAllRead(notifyLog()));
  (menu.querySelector(".notif-item") ?? menu.querySelector(".notif-dnd")).focus();
  ageTimer = setInterval(paintMenu, 30_000);
}

export function closeNotifications({ refocus = false } = {}) {
  if (!open) return;
  open = false;
  setNotifyShownElsewhere(false);
  clearInterval(ageTimer);
  menuEl().classList.remove("open");
  bellBtn().setAttribute("aria-expanded", "false");
  // The "new" tint was for this opening only.
  fresh.clear();
  if (refocus) bellBtn().focus();
}

export function toggleNotifications() {
  if (open) closeNotifications({ refocus: true });
  else openNotifications();
}

/// Dismiss every notification, and every toast still on screen.
export function clearNotifications() {
  dropToasts();
  setNotifyLog(clearAll(notifyLog()));
  if (open && menuEl().contains(document.activeElement)) menuEl().querySelector(".notif-dnd").focus();
}

export function toggleDoNotDisturb() {
  setNotifyQuiet(!notifyQuiet());
  saveUiState({ notifyQuiet: notifyQuiet() });
  if (notifyQuiet()) dropToasts();
}

function menuKeys(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeNotifications({ refocus: true });
    return;
  }
  const row = e.target.closest?.(".notif-item");
  const rows = [...menuEl().querySelectorAll(".notif-item")];
  if (row && (e.key === "Backspace" || e.key === "Delete")) {
    e.preventDefault();
    dismissRow(Number(row.dataset.id));
  } else if (row && e.key === "Enter" && e.target === row) {
    e.preventDefault();
    row.click();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (!rows.length) return;
    e.preventDefault();
    const i = rows.indexOf(row);
    const n = i < 0 ? 0 : (i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows[n].focus();
  }
}

/// Whether a category may pop up (Settings ▸ Notifications). Ports follow
/// their own setting, which also decides whether a forward is announced at
/// all; info, and anything without a switch, always may.
export function popupAllowed(cat) {
  if (cat === "ports") return getSetting("ports.announce") === "toast";
  const on = getSetting(`notify.${cat}`);
  return on === undefined ? true : !!on;
}

/// Whether a notification is said at all (Settings ▸ Notifications ▸
/// Minimal notifications): with it on, only what needs fixing
/// (notifyLog.js worthNotifying); with it off, everything.
export function notifyAllowed(n) {
  return getSetting("notify.minimal") === false || worthNotifying(n);
}

export function initNotifications() {
  setNotifyPopups(popupAllowed);
  setNotifyFilter(notifyAllowed);
  const btn = bellBtn();
  const menu = menuEl();
  if (!btn || !menu) return;
  setNotifyQuiet(!!getUiState().notifyQuiet);
  btn.querySelector(".nb-on").innerHTML = BELL;
  btn.querySelector(".nb-off").innerHTML = BELL_OFF;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleNotifications();
  });
  menu.querySelector(".notif-clear").addEventListener("click", () => clearNotifications());
  menu.querySelector(".notif-dnd").addEventListener("click", () => toggleDoNotDisturb());
  menu.addEventListener("keydown", menuKeys);
  // Anything outside the bell and its menu closes it — on mousedown and in
  // the capture phase, since the titlebar's own crumbs stop their clicks.
  document.addEventListener(
    "mousedown",
    (e) => {
      if (open && !e.target.closest("#notify-menu, #notify-btn")) closeNotifications();
    },
    true,
  );
  window.addEventListener("blur", () => closeNotifications());
  onNotifyLog(onLog);
  paintBell();
}
