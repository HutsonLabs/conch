// The paste-safety dialog: a preview of exactly what a flagged paste would
// send to the shell (pasteGate.js decides *whether* to stop), with Paste /
// Cancel and a per-shell "don't ask again". Modeled on toast.js's
// confirmDialog — same overlay classes, so the global key layer stands down
// and a modal underneath leaves these keys alone — but separate because it
// carries a scrollable preview and a checkbox that dialog has no room for.
//
// All text lands via textContent (dom.js el/div), so clipboard content can't
// smuggle markup into the DOM.
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";

// The preview is informational, not an editor: cap what's rendered so a
// multi-megabyte mis-copy can't wedge the layout pass. The count line still
// reports the real size, and the whole text is what gets pasted.
const PREVIEW_MAX_CHARS = 20000;

/// Show the paste preview. Resolves { ok, dontAsk }; Escape, Cancel and a
/// backdrop click all resolve { ok: false }. `targets` is how many shells the
/// paste goes to — more than one while broadcasting (broadcast.js), where the
/// one dialog speaks for the whole group and says how big it is.
export function confirmPaste(text, lineCount, { targets = 1 } = {}) {
  return new Promise((resolve) => {
    const overlay = div("modal-overlay confirm-overlay");
    const panel = div("modal paste-modal");
    panel.tabIndex = -1;

    const many = targets > 1;
    panel.appendChild(el("h2", "modal-title",
      many ? `Paste into ${targets} terminals?` : "Paste into the terminal?"));
    const size =
      lineCount > 1
        ? `${lineCount} lines (${text.length} characters)`
        : `${text.length} characters`;
    panel.appendChild(div("paste-meta", many
      ? `${size} will be sent to each of ${targets} shells — broadcast is on.`
      : `${size} will be sent to the shell.`));

    const clipped = text.length > PREVIEW_MAX_CHARS;
    panel.appendChild(
      el("pre", "paste-preview", clipped ? text.slice(0, PREVIEW_MAX_CHARS) : text),
    );
    if (clipped) {
      panel.appendChild(
        div("paste-meta", `Preview truncated — ${text.length - PREVIEW_MAX_CHARS} more characters follow.`),
      );
    }

    const ask = el("label", "paste-ask");
    const dontAsk = el("input");
    dontAsk.type = "checkbox";
    ask.append(dontAsk, el("span", null, many ? "Don't ask again for these shells" : "Don't ask again for this shell"));
    panel.appendChild(ask);

    let done = false;
    let release = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve({ ok, dontAsk: ok && dontAsk.checked });
    };

    const actions = div("modal-actions");
    actions.append(
      mkBtn("Cancel", "modal-btn", () => finish(false)),
      mkBtn("Paste", "modal-btn primary", () => finish(true)),
    );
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
    panel.focus();
  });
}
