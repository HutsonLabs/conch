// Tool-permission approval cards.
// The CLI sends a can_use_tool control_request; we render Allow / Allow-always /
// Reject and answer with a control_response (doubly-nested payload, echoing the
// request_id and tool_use_id). AskUserQuestion gets the interactive picker
// (questionCard.js) instead of the yes/no card.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { renderQuestionCard } from "./questionCard.js";
import { append } from "./convs.js";
import { toolHint } from "./stream.js";

export function handleControlRequest(conv, m) {
  const req = m.request ?? {};
  if (req.subtype !== "can_use_tool") return;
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
    d.textContent = detail.slice(0, 2000);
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
  payload.toolUseID = req.tool_use_id;
  try {
    await invoke("claude_control", {
      anchorId: conv.key,
      msg: {
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: payload },
      },
    });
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
}
