// App-level notifications + confirm, replacing window.alert / window.confirm.
//
// The native WebKit dialogs block the event loop, ignore the app's chrome
// entirely, and — for the destructive ones — put a system prompt in front of an
// operation that is already recoverable (deletes go to the Trash, discards
// restore from the index). These do the same jobs in the app's own skin:
// errors report themselves without stopping the world, and the questions that
// genuinely deserve a stop get a real dialog reusing the .modal CSS.
//
// Every notification goes through notify(). First the filter
// (setNotifyFilter — Settings ▸ Notifications ▸ Minimal notifications, on by
// default) decides whether it's worth saying at all: what doesn't pass is
// only said to a screen reader — no popup, no entry in the bell. What passes
// is one line under the titlebar's bell that leaves on its own, and an entry
// in the bell's log (notifyUi.js) that stays until it's dismissed. The popup
// is the part that gets rationed — Do not disturb, a category switched off
// in Settings ▸ Notifications, a burst in one category — and whatever is
// rationed out is still in the bell.
//
// The git commit box keeps its own inline toast (tree.js commitToast) — that
// one is deliberately anchored under the message field, next to the button
// that produced it.

import { asDialog, announce } from "./a11y.js";
import { emptyLog, addEntry } from "./notifyLog.js";

/// What a notification is about. Each has a popup switch in Settings ▸
/// Notifications (setNotifyPopups); Do not disturb is the master switch over
/// all of them.
export const CATEGORIES = ["error", "done", "info", "connection", "ports"];

/// How long a popup stays, by kind; hovering one holds it.
export const NOTIFY_MS = { ok: 1500, info: 3000, err: 6000 };

/// Popups on screen at once: the newest two. A burst past that has been
/// superseded by the time it would be read — and the bell has every one.
export const NOTIFY_MAX = 2;

/// One popup per category per this long; the rest of a burst goes to the
/// bell only. A repeat of a message already on screen isn't a new popup —
/// it bumps that one's ×N.
export const RATE_MS = 3000;

const KIND_OF = { error: "err", done: "ok" };
const CAT_OF = { err: "error", ok: "done" };

let host = null;

// What the toasts said, for the bell. The toast leaves on its timer; its
// entry stays until it's dismissed.
let log = emptyLog();
const subs = new Set();
// Do not disturb: messages go straight to the bell, no popup.
let quiet = false;
// The bell's menu is open: a new message shows up in it, so no popup on top.
let shownElsewhere = false;
// Settings ▸ Notifications: which categories may pop up (cat → bool).
let popupOk = () => true;
// Whether a notification is already explained elsewhere (a remote
// workspace's open incident, remoteUi.js): the bell only.
let covered = () => false;
// Whether a notification is worth recording at all (Minimal notifications,
// notifyUi.js): `({ cat, key, kind, text, ws, action, onScreen, covered })`.
let keep = () => true;
// The visible popups, by key, and when each category last put one up.
const shown = new Map();
const lastPopup = new Map();

export const notifyLog = () => log;
export const notifyQuiet = () => quiet;

/// Replace the log (notifyUi.js's dismiss / clear / mark-read) and tell
/// everyone watching it.
export function setNotifyLog(next) {
  if (next === log) return;
  log = next;
  for (const fn of subs) fn(log);
}

export function onNotifyLog(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function setNotifyQuiet(on) {
  quiet = !!on;
  for (const fn of subs) fn(log);
}

export function setNotifyShownElsewhere(on) {
  shownElsewhere = !!on;
}

/// Install the per-category popup switch: `(cat) => bool`.
export function setNotifyPopups(fn) {
  popupOk = typeof fn === "function" ? fn : () => true;
}

/// Install the check that holds a popup back because something on screen
/// already explains it: `({ cat, key, kind, text, ws }) => bool`.
export function setNotifyCovered(fn) {
  covered = typeof fn === "function" ? fn : () => false;
}

/// Install the check that decides whether a notification is said at all —
/// popup and bell entry both: `({ cat, key, kind, text, ws, action,
/// onScreen, covered }) => bool`. What it turns away is announced to a
/// screen reader only.
export function setNotifyFilter(fn) {
  keep = typeof fn === "function" ? fn : () => true;
}

function toastHost() {
  if (host) return host;
  host = document.createElement("div");
  host.id = "toasts";
  document.body.appendChild(host);
  return host;
}

/// What a notification's click runs, whatever shape it was given in: a
/// function, or `{ label, run }`.
const runOf = (action) => (typeof action === "function" ? action : action?.run ?? null);

/// Say something. `cat` is one of CATEGORIES (default from `kind`); `kind`
/// is "info", "ok" or "err" (default from `cat`) and picks the color and the
/// timer; `key` names the thing it's about — a second notify with the same
/// key replaces the first on screen and in the bell, counting ×N, instead of
/// stacking (default: the category and the text). `action` is a function the
/// popup's click runs, or `{ label, run }` for a popup that shows it as a
/// button; either way the bell's entry runs it too. `ms` shortens the timer
/// (or sets it outright for a popup with an action — something to click
/// needs its own time). `ws` names the remote workspace it's about, when it
/// isn't the one on screen (setNotifyCovered). `onScreen` says the app
/// already shows this state where it lives (the titlebar chip's lost or
/// not-answering server), so Minimal notifications drops it. Returns a
/// function that takes the popup down.
export function notify({ cat, key, kind, text, action = null, ms, ws, onScreen = false } = {}) {
  kind ??= KIND_OF[cat] ?? "info";
  cat ??= CAT_OF[kind] ?? "info";
  const message = String(text ?? "");
  key ??= `${cat}:${message}`;
  const run = runOf(action);
  const isCovered = !!covered({ cat, key, kind, text: message, ws });
  if (!keep({ cat, key, kind, text: message, ws, action, onScreen, covered: isCovered })) {
    // Not worth a popup or a bell entry, but a screen reader still hears
    // what its click did.
    announce(message, kind === "err");
    return () => {};
  }
  setNotifyLog(addEntry(log, { message, kind, key, onClick: run }));
  if (quiet || shownElsewhere || !popupOk(cat) || isCovered) {
    // Do not disturb mutes the popup, not the bad news for a screen reader.
    if (kind === "err" || shownElsewhere) announce(message, kind === "err");
    return () => {};
  }
  const base = NOTIFY_MS[kind] ?? NOTIFY_MS.info;
  const dur = ms == null ? base : run ? ms : Math.min(ms, base);
  const live = shown.get(key);
  if (live?.el.isConnected && !live.el.classList.contains("leaving")) {
    live.update(message, kind, dur, action);
    return live.drop;
  }
  const now = Date.now();
  if (now - (lastPopup.get(cat) ?? -Infinity) < RATE_MS) return () => {};
  lastPopup.set(cat, now);
  return popup(key, message, kind, dur, action);
}

function popup(key, message, kind, dur, action) {
  const el = document.createElement("div");
  const textEl = document.createElement("span");
  textEl.className = "toast-text";
  const countEl = document.createElement("span");
  countEl.className = "toast-count";
  el.append(textEl, countEl);
  let count = 1;
  let ms = dur;
  let act = action;
  let actBtn = null;
  let timer = null;
  const paint = (msg, k) => {
    el.className = `toast ${k}`;
    // One line on screen; the bell keeps the rest.
    textEl.textContent = msg.split("\n")[0];
    el.title = msg;
    countEl.textContent = count > 1 ? `×${count}` : "";
    actBtn?.remove();
    actBtn = null;
    if (act?.label) {
      actBtn = document.createElement("button");
      actBtn.className = "toast-act";
      actBtn.textContent = act.label;
      actBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        runOf(act)?.();
        drop();
      });
      el.appendChild(actBtn);
    }
  };
  const drop = () => {
    clearTimeout(timer);
    if (shown.get(key)?.el === el) shown.delete(key);
    if (!el.isConnected || el.classList.contains("leaving")) return;
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 160);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(drop, ms);
  };
  const update = (msg, k, d, a) => {
    count++;
    ms = d;
    act = a ?? act;
    paint(msg, k);
    if (!el.matches(":hover")) arm();
  };
  paint(message, kind);
  el.addEventListener("click", () => {
    // A labelled action is its button's; a bare one is the whole popup's.
    if (!act?.label) runOf(act)?.();
    drop();
  });
  // Reading one shouldn't race its timer.
  el.addEventListener("mouseenter", () => clearTimeout(timer));
  el.addEventListener("mouseleave", arm);
  const parent = toastHost();
  parent.appendChild(el);
  shown.set(key, { el, drop, update });
  const transient = parent.querySelectorAll(".toast:not(.leaving)");
  for (let i = 0; i < transient.length - NOTIFY_MAX; i++) transient[i].remove();
  // A toast leaves on a timer and has no on-screen anchor a screen reader
  // would reach on its own.
  announce(message, kind === "err");
  arm();
  return drop;
}

/// The old call: `toast(message, kind, ms, onClick)`, a notify whose
/// category follows its kind ("err" an error, "ok" done, else info).
export function toast(message, kind = "info", ms, onClick) {
  return notify({ text: message, kind, ms, action: onClick ?? null });
}

/// Hide every toast on screen now (the bell's Dismiss all).
export function dropToasts() {
  host?.querySelectorAll(".toast").forEach((t) => t.remove());
  shown.clear();
}

/// Ask a yes/no question. Resolves true only if the confirm button is chosen;
/// Escape, Cancel and a backdrop click all resolve false.
///
/// The overlay carries .modal-overlay (so the global key layer stands down)
/// and .confirm-overlay (so a modal underneath knows to leave these keys
/// alone — see the onKey guards in settingsModal.js / sshModal.js).
export function confirmDialog({ title, body, confirmLabel = "OK", danger = false }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay confirm-overlay";
    const panel = document.createElement("div");
    panel.className = "modal confirm-modal";

    const h = document.createElement("h2");
    h.className = "modal-title";
    h.textContent = title;
    panel.appendChild(h);
    if (body) {
      const p = document.createElement("p");
      p.className = "confirm-body";
      p.textContent = body;
      panel.appendChild(p);
    }

    let done = false;
    let release = null;
    const finish = (answer) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(answer);
    };

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "modal-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => finish(false));
    const ok = document.createElement("button");
    ok.className = "modal-btn primary" + (danger ? " danger" : "");
    ok.textContent = confirmLabel;
    ok.addEventListener("click", () => finish(true));
    actions.append(cancel, ok);
    panel.appendChild(actions);
    overlay.appendChild(panel);

    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter" && !danger) {
        // On a destructive dialog Enter is left to activate whatever is
        // focused — which is Cancel (see below).
        e.preventDefault();
        finish(true);
      }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish(false);
    });

    document.body.appendChild(overlay);
    release = asDialog(overlay, panel);
    // A destructive action opens with Cancel under the finger, so a stray
    // Return doesn't confirm it by muscle memory.
    (danger ? cancel : ok).focus();
  });
}

/// Ask a question with more than one affirmative answer (Replace / Keep Both).
/// `choices` is [{id, label, danger?}]; resolves the chosen id, or null —
/// Escape, Cancel and a backdrop click all mean "leave things alone". Same
/// chrome as confirmDialog; Enter activates whichever button holds focus,
/// which opens as Cancel whenever any choice is destructive.
export function choiceDialog({ title, body, choices }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay confirm-overlay";
    const panel = document.createElement("div");
    panel.className = "modal confirm-modal";

    const h = document.createElement("h2");
    h.className = "modal-title";
    h.textContent = title;
    panel.appendChild(h);
    if (body) {
      const p = document.createElement("p");
      p.className = "confirm-body";
      p.textContent = body;
      panel.appendChild(p);
    }

    let done = false;
    let release = null;
    const finish = (answer) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(answer);
    };

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "modal-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => finish(null));
    actions.appendChild(cancel);
    for (const c of choices) {
      const b = document.createElement("button");
      b.className = "modal-btn primary" + (c.danger ? " danger" : "");
      b.textContent = c.label;
      b.addEventListener("click", () => finish(c.id));
      actions.appendChild(b);
    }
    panel.appendChild(actions);
    overlay.appendChild(panel);

    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      }
      // Enter is left to activate the focused button (a UA default, so it
      // survives the stopPropagation above).
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish(null);
    });

    document.body.appendChild(overlay);
    release = asDialog(overlay, panel);
    (choices.some((c) => c.danger) ? cancel : actions.lastElementChild).focus();
  });
}

/// Ask for one line of text. Resolves to the string, or null if cancelled.
///
/// `validate(value)` runs on every keystroke and on submit; returning a string
/// disables the confirm button and shows that string as the reason. Rename is
/// the caller this exists for: the check that a new name is usable belongs
/// next to the field being typed into, not in a toast after the fact.
export function promptDialog({
  title, body, value = "", placeholder = "", confirmLabel = "OK", validate,
}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay confirm-overlay";
    const panel = document.createElement("div");
    panel.className = "modal confirm-modal";

    const h = document.createElement("h2");
    h.className = "modal-title";
    h.textContent = title;
    panel.appendChild(h);
    if (body) {
      const p = document.createElement("p");
      p.className = "confirm-body";
      p.textContent = body;
      panel.appendChild(p);
    }

    const input = document.createElement("input");
    input.type = "text";
    input.className = "prompt-input";
    input.value = value;
    input.placeholder = placeholder;
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.autocomplete = "off";
    panel.appendChild(input);

    const why = document.createElement("div");
    why.className = "prompt-why";
    panel.appendChild(why);

    let done = false;
    let release = null;
    const finish = (answer) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(answer);
    };

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "modal-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => finish(null));
    const ok = document.createElement("button");
    ok.className = "modal-btn primary";
    ok.textContent = confirmLabel;
    actions.appendChild(cancel);
    actions.appendChild(ok);
    panel.appendChild(actions);
    overlay.appendChild(panel);

    // The reason shows only once there is something to complain about *and*
    // the field has been touched — an empty field on open is not yet an error.
    let touched = false;
    const check = () => {
      const problem = validate ? validate(input.value) : null;
      ok.disabled = !!problem;
      why.textContent = touched && problem ? problem : "";
      return !problem;
    };
    input.addEventListener("input", () => { touched = true; check(); });
    ok.addEventListener("click", () => { touched = true; if (check()) finish(input.value); });

    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter") {
        e.preventDefault();
        touched = true;
        if (check()) finish(input.value);
      }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish(null);
    });

    document.body.appendChild(overlay);
    release = asDialog(overlay, panel);
    check();
    input.focus();
    input.select();
  });
}
