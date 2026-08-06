// ExitPlanMode plan-approval card (protocol notes §2).
// Arrives as a normal can_use_tool with tool_name "ExitPlanMode"; instead of
// the generic yes/no card, the plan renders as markdown under "Accept this
// plan?" with the extension's three buttons. Both accepting buttons switch the
// permission mode FIRST (a separate set_permission_mode control_request, via
// claude.js so the picker and composer tint follow), then answer the
// permission; rejecting denies — interrupt:true bare, or the standard
// rejection prefix + typed feedback with interrupt:false.
import { div, mkBtn } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import { append } from "./convs.js";
import { refreshFold } from "./focusFold.js";
import { sendPermissionAnswer } from "./permCard.js";
import { applyPermMode } from "./claude.js";
import { planAnswer, planModeFor } from "./planApproval.js";

export function renderPlanCard(conv, requestId, req) {
  const input = req.input ?? {};
  const card = div("perm-card plan-card");
  card.appendChild(div("ptitle", "Accept this plan?"));
  // The plan body reuses the transcript's markdown pipeline (.msg scopes the
  // markdown CSS, exactly as assistant text does).
  const body = div("msg plan-md");
  renderMarkdown(body, String(input.plan ?? ""));
  card.appendChild(body);

  // Optional feedback for "No, keep planning": typed text flips the deny from
  // a bare interrupt to prefix+feedback (planApproval.js).
  const feedback = document.createElement("textarea");
  feedback.className = "plan-feedback";
  feedback.rows = 1;
  feedback.placeholder = "Optional feedback for “No, keep planning”…";
  feedback.addEventListener("keydown", (ev) => ev.stopPropagation());
  card.appendChild(feedback);

  async function finish(kind, verdict) {
    const payload = planAnswer(kind, input, feedback.value);
    const mode = planModeFor(kind);
    try {
      // Mode first, answer second — the wire order the extension uses.
      if (mode) await applyPermMode(conv, mode);
      await sendPermissionAnswer(conv, requestId, req, payload);
    } catch (err) {
      // Card stays live so the user can retry; the CLI is still waiting.
      append(conv, div("err-line", String(err)));
      return;
    }
    conv.permCards.delete(requestId);
    card.classList.add("resolved");
    card.appendChild(div("perm-verdict", `— ${verdict}`));
    refreshFold(conv);
  }

  const actions = div("perm-actions");
  actions.append(
    mkBtn("Yes, and auto-accept", "pallow", () =>
      finish("auto", "accepted · auto-accepting edits")),
    mkBtn("Yes, and manually approve edits", "palways", () =>
      finish("manual", "accepted · approving edits manually")),
    mkBtn("No, keep planning", "pdeny", () =>
      finish("deny", "rejected — still planning")),
  );
  card.appendChild(actions);
  conv.permCards.set(requestId, card);
  append(conv, card);
}
