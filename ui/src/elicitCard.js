// MCP elicitation + request_user_dialog cards (protocol notes §9).
//
// Elicitation: an MCP server asked the *user* for input mid-tool. Form mode
// renders requested_schema's fields (elicitProto.buildFormModel — string,
// number/integer, boolean, enum, multi-select) and answers
// {action:"accept", content:{...}} / {action:"decline"} / {action:"cancel"}.
// url mode shows the link with an open-in-browser button (links.openExternal);
// the server learns completion out-of-band, so Accept just confirms the user
// proceeded.
//
// request_user_dialog: only the kinds elicitProto.dialogModel knows (the same
// set sendInitialize advertises) get a card; each button answers
// {behavior:"completed", result} or {behavior:"cancelled"}.
//
// Both card types register in conv.permCards keyed by request_id, so
// claude.js's cancelControl resolves them exactly like permission cards when
// the CLI withdraws the request.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { append } from "./convs.js";
import { refreshFold } from "./focusFold.js";
import { openExternal } from "./links.js";
import {
  buildFormModel, initialFormValues, validateFormValues, buildAcceptContent,
  dialogModel,
} from "./elicitProto.js";

// Send the inner response payload for a control_request. Throws on delivery
// failure so the card can stay live for a retry.
async function sendControlAnswer(conv, requestId, payload) {
  await invoke("agent_control", {
    anchorId: conv.key,
    msg: {
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response: payload },
    },
  });
}

// Shared card scaffolding: title row, optional server/meta line, body text.
function cardShell(cls, title, meta, body) {
  const card = div("perm-card elicit-card" + (cls ? " " + cls : ""));
  const t = div("ptitle");
  t.appendChild(document.createTextNode(title));
  if (meta) t.appendChild(el("span", "ptool", " " + meta));
  card.appendChild(t);
  if (body) card.appendChild(div("elicit-msg", body));
  return card;
}

// Resolve a card: send the answer, then flip it to its verdict state. The
// permCards entry goes first so a control_cancel_request racing the click
// can't double-resolve it.
function makeResolver(conv, requestId, card) {
  return async (payload, verdict) => {
    if (!conv.permCards.has(requestId)) return; // cancelled under us
    conv.permCards.delete(requestId);
    try {
      await sendControlAnswer(conv, requestId, payload);
    } catch (err) {
      conv.permCards.set(requestId, card); // still live — retryable
      append(conv, div("err-line", String(err)));
      return;
    }
    card.classList.add("resolved");
    for (const b of card.querySelectorAll("button, input, select")) b.disabled = true;
    card.appendChild(div("perm-verdict", `— ${verdict}`));
    refreshFold(conv);
  };
}

// One form field → its row (label + control). `controls` collects a reader
// per key so submit can harvest values without tracking input events.
function fieldRow(f, values, controls) {
  const row = div("elicit-field");
  const label = el("label", "elicit-label", f.title);
  if (f.required) label.appendChild(el("span", "elicit-req", " *"));
  row.appendChild(label);
  if (f.description) row.appendChild(div("elicit-desc", f.description));

  let read;
  if (f.kind === "boolean") {
    const wrap = el("label", "elicit-check");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = values[f.key] === true;
    wrap.append(box, document.createTextNode(" yes"));
    row.appendChild(wrap);
    read = () => box.checked;
  } else if (f.kind === "enum") {
    const sel = document.createElement("select");
    sel.className = "elicit-input";
    if (!f.required) sel.appendChild(el("option", null, "—")).value = "";
    for (const o of f.options) {
      const opt = el("option", null, o.label);
      opt.value = o.value;
      sel.appendChild(opt);
    }
    sel.value = values[f.key] != null ? String(values[f.key]) : (f.required ? f.options[0]?.value ?? "" : "");
    row.appendChild(sel);
    read = () => sel.value;
  } else if (f.kind === "multiselect") {
    const boxes = [];
    const group = div("elicit-multi");
    for (const o of f.options) {
      const wrap = el("label", "elicit-check");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = o.value;
      box.checked = Array.isArray(values[f.key]) && values[f.key].includes(o.value);
      wrap.append(box, document.createTextNode(" " + o.label));
      group.appendChild(wrap);
      boxes.push(box);
    }
    row.appendChild(group);
    read = () => boxes.filter((b) => b.checked).map((b) => b.value);
  } else {
    const input = document.createElement("input");
    input.className = "elicit-input";
    if (f.kind === "number" || f.kind === "integer") {
      input.type = "number";
      if (f.kind === "integer") input.step = "1";
      if (f.minimum != null) input.min = String(f.minimum);
      if (f.maximum != null) input.max = String(f.maximum);
    } else {
      input.type =
        f.format === "email" ? "email" : f.format === "uri" ? "url" :
        f.format === "date" ? "date" : f.format === "date-time" ? "datetime-local" : "text";
    }
    if (values[f.key] != null && values[f.key] !== "") input.value = String(values[f.key]);
    input.addEventListener("keydown", (ev) => ev.stopPropagation());
    row.appendChild(input);
    read = () => input.value;
  }
  const err = div("elicit-err");
  row.appendChild(err);
  controls.set(f.key, { read, err });
  return row;
}

/// Render an elicitation control_request as an interactive card. Returns true
/// when a card was rendered; false means the request is a shape we can't
/// collect (malformed schema, unknown mode) and the caller should auto-decline.
export function renderElicitCard(conv, requestId, req) {
  const mode = req.mode ?? "form";
  if (mode === "url") return renderUrlElicit(conv, requestId, req);
  if (mode !== "form") return false;
  const model = buildFormModel(req.requested_schema);
  if (!model) return false;

  const card = cardShell(
    "elicit-form-card",
    req.title || "Input requested",
    req.mcp_server_name ?? "",
    req.message ?? req.description ?? "",
  );
  const resolve = makeResolver(conv, requestId, card);

  const values = initialFormValues(model.fields);
  const controls = new Map();
  const form = div("elicit-fields");
  for (const f of model.fields) form.appendChild(fieldRow(f, values, controls));
  card.appendChild(form);

  const actions = div("perm-actions");
  actions.append(
    mkBtn("Submit", "pallow", () => {
      const raw = {};
      for (const [key, c] of controls) raw[key] = c.read();
      const { ok, errors } = validateFormValues(model.fields, raw);
      for (const [key, c] of controls) c.err.textContent = errors[key] ?? "";
      if (!ok) return;
      resolve({ action: "accept", content: buildAcceptContent(model.fields, raw) }, "submitted");
    }),
    mkBtn("Decline", "pdeny", () => resolve({ action: "decline" }, "declined")),
    mkBtn("Dismiss", "pdismiss", () => resolve({ action: "cancel" }, "dismissed")),
  );
  card.appendChild(actions);

  conv.permCards.set(requestId, card);
  append(conv, card);
  return true;
}

// url-mode elicitation: show the link, open it externally on click, and let
// the user confirm or refuse. The server completes the flow out-of-band
// (notifications/elicitation/complete), so Accept only means "I opened it".
function renderUrlElicit(conv, requestId, req) {
  const url = req.url;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  const card = cardShell(
    "elicit-url-card",
    req.title || "Input requested",
    req.mcp_server_name ?? "",
    req.message ?? req.description ?? "This server needs you to visit a link to continue.",
  );
  const resolve = makeResolver(conv, requestId, card);

  const urlRow = div("elicit-url");
  urlRow.appendChild(el("span", "elicit-url-text", url));
  urlRow.appendChild(mkBtn("Open link", "elicit-open", () => openExternal(url)));
  card.appendChild(urlRow);

  const actions = div("perm-actions");
  actions.append(
    mkBtn("Continue", "pallow", () => resolve({ action: "accept" }, "accepted")),
    mkBtn("Decline", "pdeny", () => resolve({ action: "decline" }, "declined")),
    mkBtn("Dismiss", "pdismiss", () => resolve({ action: "cancel" }, "dismissed")),
  );
  card.appendChild(actions);

  conv.permCards.set(requestId, card);
  append(conv, card);
  return true;
}

/// Render a request_user_dialog for a kind term.hut advertises. Returns true
/// when a card was rendered; false → caller answers {behavior:"cancelled"}.
export function renderDialogCard(conv, requestId, req) {
  const model = dialogModel(req.dialog_kind, req.payload ?? {});
  if (!model) return false;
  const card = cardShell("elicit-dialog-card", model.title, "", model.body);
  const resolve = makeResolver(conv, requestId, card);
  const actions = div("perm-actions");
  for (const o of model.options) {
    actions.appendChild(mkBtn(o.label, o.primary ? "pallow" : "pdismiss", () =>
      o.result == null
        ? resolve({ behavior: "cancelled" }, "dismissed")
        : resolve({ behavior: "completed", result: o.result }, o.label.toLowerCase())));
  }
  card.appendChild(actions);
  conv.permCards.set(requestId, card);
  append(conv, card);
  return true;
}
