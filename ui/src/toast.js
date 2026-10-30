// App-level toast + confirm, replacing window.alert / window.confirm.
//
// The native WebKit dialogs block the event loop, ignore the app's chrome
// entirely, and — for the destructive ones — put a system prompt in front of an
// operation that is already recoverable (deletes go to the Trash, discards
// restore from the index). These two do the same jobs in the app's own skin:
// errors report themselves without stopping the world, and the questions that
// genuinely deserve a stop get a real dialog reusing the .modal CSS.
//
// The git commit box keeps its own inline toast (tree.js commitToast) — that
// one is deliberately anchored under the message field, next to the button
// that produced it.

import { asDialog, announce } from "./a11y.js";
import { emptyLog, addEntry } from "./notifyLog.js";

const TOAST_MS = { ok: 2500, info: 4000, err: 8000 };

// A burst of failures (a batch delete over a dropped SSH connection, say) would
// otherwise stack toasts up under the titlebar past the point of reading. Keep
// the newest few; the rest have already been superseded by the time they'd be
// read — and the bell (notifyUi.js) still has every one.
const TOAST_MAX = 4;

let host = null;

// What the toasts said, for the bell. The toast leaves on its timer; its
// entry stays until it's dismissed.
let log = emptyLog();
const subs = new Set();
// Do not disturb: messages go straight to the bell, no popup.
let quiet = false;
// The bell's menu is open: a new message shows up in it, so no popup on top.
let shownElsewhere = false;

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

function toastHost() {
  if (host) return host;
  host = document.createElement("div");
  host.id = "toasts";
  document.body.appendChild(host);
  return host;
}

/// Show a transient message under the titlebar's right end, below the bell.
/// `kind` is "info" (default), "ok" or "err"; errors linger longest, and
/// hovering one holds it. Clicking one dismisses it early — and runs
/// `onClick` first, for the toast that is itself the button (a program's copy
/// a browser refused until the user clicks). Every message is also kept in
/// the bell's menu until it is dismissed there; with Do not disturb on, or
/// the menu open, that is the only place it goes.
export function toast(message, kind = "info", ms, onClick) {
  setNotifyLog(addEntry(log, { message, kind, onClick }));
  if (quiet || shownElsewhere) {
    // Do not disturb mutes the popup, not the bad news for a screen reader.
    if (kind === "err" || shownElsewhere) announce(message, kind === "err");
    return () => {};
  }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = String(message);
  let timer = null;
  const drop = () => {
    clearTimeout(timer);
    if (!el.isConnected || el.classList.contains("leaving")) return;
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 160);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(drop, ms ?? TOAST_MS[kind] ?? TOAST_MS.info);
  };
  el.addEventListener("click", () => {
    onClick?.();
    drop();
  });
  // Reading a long one shouldn't race its timer.
  el.addEventListener("mouseenter", () => clearTimeout(timer));
  el.addEventListener("mouseleave", arm);
  const parent = toastHost();
  parent.appendChild(el);
  const transient = parent.querySelectorAll(".toast:not(.card):not(.leaving)");
  for (let i = 0; i < transient.length - TOAST_MAX; i++) transient[i].remove();
  // A toast leaves on a timer and has no on-screen anchor a screen reader
  // would reach on its own.
  announce(message, kind === "err");
  arm();
  return drop;
}

/// Hide every toast on screen now (the bell's Dismiss all). Cards stay —
/// each has an owner that decides when it goes.
export function dropToasts() {
  host?.querySelectorAll(".toast:not(.card)").forEach((t) => t.remove());
}

/// Seat a caller-built card among the toasts: same corner, same chrome, but
/// no timer and no click-to-dismiss — it stays until its owner calls the
/// returned `drop` (the remote incident message, which leaves when the
/// workspace recovers). Never trimmed by the TOAST_MAX cap either: the cap
/// exists for bursts of superseded messages, and a card is the one message
/// standing in for a whole burst.
export function toastCard(el) {
  el.classList.add("toast", "card");
  toastHost().appendChild(el);
  return () => el.remove();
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
