// "Go back to here" in the panel's undo list: say what it would undo, ask,
// and do it. When something else happened in the meantime it asks again with
// the new list. The rules are hut_core::go_back's, the words goBackModel.js's.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { asDialog } from "./a11y.js";
import { toast } from "./toast.js";
import { plainError } from "./commitReviewModel.js";
import { goBackCopy, isNewer } from "./goBackModel.js";

/// Resolves true once the repo went back.
export async function goBackTo({ root, conn, op }) {
  try {
    let again = false;
    for (;;) {
      const plan = await invoke("jj_go_back_plan", { path: root, op, conn });
      if (plan.why) {
        toast(`Can't go back to here. ${plan.why}`, "err");
        return false;
      }
      if (!(await ask(goBackCopy(plan), again))) return false;
      try {
        await invoke("jj_change", { path: root, action: { op: "goBack", to: op, newest: plan.newest }, conn });
        toast("Went back. Undo takes it back.", "ok");
        return true;
      } catch (e) {
        if (!isNewer(e)) throw e;
        again = true;
      }
    }
  } catch (e) {
    toast(plainError(e), "err");
    return false;
  }
}

function ask({ title, steps, body }, again) {
  return new Promise((resolve) => {
    const overlay = div("modal-overlay confirm-overlay");
    const panel = div("modal confirm-modal");
    panel.append(el("h2", "modal-title", title));
    if (again) panel.append(el("p", "confirm-body", "Something else happened since you asked, so here is the list again."));
    panel.append(el("p", "confirm-body", "This undoes, newest first:"));
    const list = el("ul", "gb-steps");
    for (const s of steps) list.append(el("li", null, s));
    panel.append(list, el("p", "confirm-body", body));
    const actions = div("modal-actions");
    const cancel = el("button", "modal-btn", "Cancel");
    const ok = el("button", "modal-btn primary danger", "Go back");
    actions.append(cancel, ok);
    panel.append(actions);
    overlay.append(panel);
    let release = null;
    const finish = (v) => {
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(v);
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key !== "Escape") return;
      e.preventDefault();
      finish(false);
    };
    cancel.addEventListener("click", () => finish(false));
    ok.addEventListener("click", () => finish(true));
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) finish(false); });
    document.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    release = asDialog(overlay, panel);
    cancel.focus();
  });
}
