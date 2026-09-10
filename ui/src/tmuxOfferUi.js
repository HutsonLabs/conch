// The launch offer (decision: tmuxOffer.js): the dialog, the install, and
// the poll that promotes the ladder once the binary lands.
//
// The install runs in a terminal tab, exactly as the settings row does it: a
// package manager should be watchable, answerable and interruptible, and
// this app has a terminal. Afterwards the probe is polled so the promotion
// happens in place — new panes get windows without a relaunch — and a toast
// says so. "Don't ask again" flips the `tmuxOffer` preference off; Settings ▸
// Terminal flips it back on.
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { getSetting, setSettings } from "./settings.js";
import { bootId } from "./tauri.js";
import { refreshTmux, shellsReady, tmuxInfo, TMUX_HINT } from "./shellPersist.js";
import { runInNewTab } from "./terminals.js";
import { toast } from "./toast.js";
import { shouldOfferTmux } from "./tmuxOffer.js";

/// The dialog. Resolves { install, dontAsk }; Escape, Not now and a backdrop
/// click all resolve install: false (dontAsk still honoured — declining
/// forever is a legitimate answer, not a dismissal).
export function offerTmuxDialog(info) {
  return new Promise((resolve) => {
    const overlay = div("modal-overlay confirm-overlay");
    const panel = div("modal confirm-modal tmux-offer");
    panel.tabIndex = -1;

    const tooOld = !!info?.too_old;
    panel.appendChild(el("h2", "modal-title", tooOld ? "Update tmux?" : "Install tmux?"));
    panel.appendChild(
      el(
        "p",
        "confirm-body",
        tooOld
          ? `tmux ${info.version} is installed, but term.hut needs 3.2 or newer to keep shells alive across restarts.`
          : "term.hut keeps every shell in a tmux session named after its project, so shells — and the agents running in them — survive quitting the app. tmux isn't installed here.",
      ),
    );
    panel.appendChild(
      el(
        "p",
        "confirm-body",
        `Until then a restart replays saved scrollback into a fresh shell: history, but not your running jobs. ${tooOld ? "Update" : "Install"} runs \`${info?.install_hint ?? TMUX_HINT}\` in a terminal tab.`,
      ),
    );

    const ask = el("label", "paste-ask");
    const dontAsk = el("input");
    dontAsk.type = "checkbox";
    ask.append(dontAsk, el("span", null, "Don't ask again"));
    panel.appendChild(ask);

    let done = false;
    let release = null;
    const finish = (install) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve({ install, dontAsk: dontAsk.checked });
    };

    const actions = div("modal-actions");
    const later = mkBtn("Not now", "modal-btn", () => finish(false));
    const go = mkBtn(tooOld ? "Update" : "Install", "modal-btn primary", () => finish(true));
    actions.append(later, go);
    panel.appendChild(actions);
    overlay.appendChild(panel);

    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Enter" && document.activeElement !== dontAsk) {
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
    go.focus();
  });
}

/// Boot entry point (main.js): after the probe has settled, offer if there is
/// anything to offer. Never throws — an offer that fails to show is a quiet
/// launch, which is what the user had before.
export async function maybeOfferTmux() {
  try {
    await shellsReady();
    const info = tmuxInfo();
    if (!shouldOfferTmux({ info, offer: getSetting("tmuxOffer"), browser: !!bootId })) return;
    const { install, dontAsk } = await offerTmuxDialog(info);
    if (dontAsk) setSettings({ tmuxOffer: false });
    if (!install) return;
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
    await runInNewTab(info.install_hint ?? TMUX_HINT);
    watchTmuxInstall();
  } catch (e) {
    console.error("tmux offer", e);
  }
}

/// Poll the probe after an install was kicked off, so the ladder is promoted
/// the moment the binary lands rather than at the next launch. One watcher
/// at a time; gives up quietly after `forMs`.
let watching = false;
export function watchTmuxInstall({ everyMs = 5000, forMs = 10 * 60_000 } = {}) {
  if (watching) return;
  watching = true;
  const until = Date.now() + forMs;
  const tick = async () => {
    let info = null;
    try {
      info = await refreshTmux();
    } catch {
      // Keep polling; the binary may simply not be there yet.
    }
    if (info?.available) {
      watching = false;
      toast("tmux is installed — new shells now survive a restart.", "ok");
      return;
    }
    if (Date.now() > until) {
      watching = false;
      return;
    }
    setTimeout(tick, everyMs);
  };
  setTimeout(tick, everyMs);
}
