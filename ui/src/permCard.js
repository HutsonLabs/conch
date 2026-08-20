// Tool-permission approval cards.
// The CLI sends a can_use_tool control_request; we render Allow / Allow-always /
// Reject and answer with a control_response (doubly-nested payload, echoing the
// request_id and tool_use_id). AskUserQuestion gets the interactive picker
// (questionCard.js) instead of the yes/no card.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { renderQuestionCard } from "./questionCard.js";
import { renderPlanCard } from "./planCard.js";
import { append } from "./convs.js";
import { refreshFold } from "./focusFold.js";
import { announce } from "./a11y.js";
import { toolHint } from "./stream.js";
import { setClippedText, PERM_DETAIL_CLIP } from "./clip.js";

export function handleControlRequest(conv, m) {
  const req = m.request ?? {};
  if (req.subtype !== "can_use_tool") return;
  // Spoken only for the conversation on screen (the todo strip's mount rule):
  // a background session's request announces through its badge/notification
  // path, and naming a tool with no visible card would just confuse.
  if (conv.logEl?.isConnected) {
    announce(
      req.tool_name === "ExitPlanMode"
        ? "Claude asks to approve the plan"
        : `Claude asks to use ${req.tool_name ?? "a tool"}`
    );
  }
  // ExitPlanMode is the plan-approval prompt: a dedicated card with the plan
  // rendered as markdown and the extension's three buttons (planCard.js,
  // protocol notes §2).
  if (req.tool_name === "ExitPlanMode") {
    renderPlanCard(conv, m.request_id, req);
    return;
  }
  // AskUserQuestion is a tool like any other on the wire, but answering it means
  // *filling in* its input, not just allowing it — render the interactive
  // picker instead of the yes/no card. Falls back to the generic card if the
  // payload isn't the shape we expect.
  if (req.tool_name === "AskUserQuestion" && Array.isArray(req.input?.questions)
      && req.input.questions.length) {
    renderQuestionCard(m.request_id, req, {
      append: (card) => append(conv, card),
      permCards: conv.permCards,
      respond: (updatedInput) =>
        respondPermission(conv, m.request_id, req, "allow", updatedInput),
    });
  } else {
    renderPermCard(conv, m.request_id, req);
  }
}

function permDetail(req) {
  const inp = req.input ?? {};
  const hint = toolHint(inp);
  if (hint != null) return String(hint);
  return Object.keys(inp).length ? JSON.stringify(inp, null, 2) : "";
}

function renderPermCard(conv, requestId, req) {
  const card = div("perm-card");
  const title = div("ptitle");
  title.appendChild(document.createTextNode("Allow "));
  title.appendChild(el("span", "ptool", req.tool_name ?? "tool"));
  title.appendChild(document.createTextNode("?"));
  card.appendChild(title);
  const detail = permDetail(req);
  if (detail) {
    const d = div("pdetail");
    // Clipped with a visible "show more" expander (clip.js) — approving a
    // tool call on a silently truncated command would be worse than noise.
    setClippedText(d, detail, PERM_DETAIL_CLIP);
    card.appendChild(d);
  }
  const actions = div("perm-actions");
  actions.append(
    mkBtn("Allow", "pallow", () => respondPermission(conv, requestId, req, "allow")),
    mkBtn("Allow always", "palways", () => respondPermission(conv, requestId, req, "always")),
    mkBtn("Reject", "pdeny", () => respondPermission(conv, requestId, req, "deny"))
  );
  card.appendChild(actions);
  conv.permCards.set(requestId, card);
  append(conv, card);
}

/// Send the doubly-nested control_response envelope for a can_use_tool answer
/// (stamping toolUseID). Shared with the dedicated plan card, which builds its
/// own payloads. Throws on delivery failure — the card stays live for a retry.
export async function sendPermissionAnswer(conv, requestId, req, payload) {
  payload.toolUseID = req.tool_use_id;
  await invoke("agent_control", {
    anchorId: conv.key,
    msg: {
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response: payload },
    },
  });
}

async function respondPermission(conv, requestId, req, decision, updatedInput) {
  let payload;
  if (decision === "deny") {
    payload = { behavior: "deny", message: "User rejected this tool call." };
  } else {
    payload = { behavior: "allow", updatedInput: updatedInput ?? req.input ?? {} };
    if (decision === "always" && Array.isArray(req.permission_suggestions)) {
      payload.updatedPermissions = req.permission_suggestions;
    }
  }
  try {
    await sendPermissionAnswer(conv, requestId, req, payload);
  } catch (err) {
    append(conv, div("err-line", String(err)));
    return;
  }
  const card = conv.permCards.get(requestId);
  if (card) {
    card.classList.add("resolved");
    const verdict =
      decision === "deny" ? "rejected" : decision === "always" ? "allowed (always)" : "allowed";
    card.appendChild(div("perm-verdict", `— ${verdict}`));
    conv.permCards.delete(requestId);
  }
  // The fold's "Waiting for permission…" label is stale now (focusFold.js).
  refreshFold(conv);
}
