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

const TOAST_MS = { ok: 2500, info: 4000, err: 8000 };

let host = null;

function toastHost() {
  if (host) return host;
  host = document.createElement("div");
  host.id = "toasts";
  document.body.appendChild(host);
  return host;
}

/// Show a transient message. `kind` is "info" (default), "ok" or "err";
/// errors linger longest. Clicking one dismisses it early.
export function toast(message, kind = "info", ms) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = String(message);
  const drop = () => {
    clearTimeout(timer);
    el.remove();
  };
  el.addEventListener("click", drop);
  toastHost().appendChild(el);
  const timer = setTimeout(drop, ms ?? TOAST_MS[kind] ?? TOAST_MS.info);
  return drop;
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
    const finish = (answer) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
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
    // A destructive action opens with Cancel under the finger, so a stray
    // Return doesn't confirm it by muscle memory.
    (danger ? cancel : ok).focus();
  });
}
