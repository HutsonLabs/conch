// Agent fleet cards (styles: ui/agent-cards.css, spec:
// docs/mockups/agentic-os/05-agent-cards.html). The unit of the fleet
// dashboard: one card per agent dir in ~/.term-hut/agents, on every known
// host, rendered WITHOUT attaching. Every card is the same size — state
// changes the badge and the tinted left border, never the layout.
//
// Pure and data-driven: callers hand in an agent record (read from the agent
// dir by the dashboard) and get DOM back. Every verb — answering a permission
// ask, replying to a question, opening the workspace, starting a new
// session — surfaces as an `onAction(action, agent, value)` callback plus a
// bubbling "agent-card-action" CustomEvent, never as a backend invoke; the
// dashboard wires the verbs. Nothing here imports tauri.js, so the module
// runs under bun's document stub (ui/test/agentCard.test.js).
//
// The agent record (fields optional unless the face needs them):
//   { label, host,              // host: falsy = local, "deck.local" = ssh
//     cwd, branch, diffstat: {add, del},
//     state,                    // working | needs-permission | needs-question
//                               // | finished | error | exited
//     ask: {tool, command, sub},        // needs-permission
//     question: {text, sub},            // needs-question
//     summary: {text, sub},             // finished
//     error: {say, stderr},             // error — stderr verbatim, mono
//     heartbeat, exited: {sub},         // exited
//     tail: [{tool, arg, running}],     // recent tool calls, oldest first
//     time,                             // preformatted recency ("2m")
//     model, effort, permissionMode,
//     usage: { ctx: {percent, used, limit, runTokens},
//              fiveHour: {percent, resets, resetsLong},
//              week: {percent, resets, resetsLong},
//              tokens: {total, input, output, cacheRead} },
//     prompt, activity, started, turn, cliVersion, agentDir }  // overlay
import { div, el, mkBtn } from "./dom.js";

// State → presentation. Everything a face varies by state that isn't content:
// the card modifier class, the badge, and the state chip worn in the overlay
// and list rows. Unknown states render as exited — quiet, never alarming.
export const STATE_META = {
  "working": { cls: "is-working", badge: "abadge-working", chip: "st-working", label: "working" },
  "needs-permission": { cls: "is-needs", badge: "abadge-needs-input", chip: "st-wait", label: "waiting on you" },
  "needs-question": { cls: "is-needs", badge: "abadge-needs-input", chip: "st-wait", label: "waiting on you" },
  "finished": { cls: "is-done", badge: "abadge-done", chip: "st-done", label: "finished" },
  "error": { cls: "is-error", badge: "abadge-error", chip: "st-err", label: "error" },
  "exited": { cls: "is-dead", badge: "abadge-dead", chip: "st-dead", label: "exited" },
};

export function stateMeta(state) {
  return STATE_META[state] ?? STATE_META.exited;
}

export const QUICK_REPLY_PLACEHOLDER = "reply — ↵ sends without opening";

// Icon-only verbs and marks, straight from the mockup (safe static markup,
// set via innerHTML — the dom.js CHECK_SVG precedent).
const SVG_ATTRS =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round">';
export const NEW_SESSION_SVG =
  SVG_ATTRS + '<path d="M8 9h8"/><path d="M8 13h6"/>' +
  '<path d="M12.5 20.5l-.5.5l-3 -3h-3a3 3 0 0 1 -3 -3v-8a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v6"/>' +
  '<path d="M16 19h6"/><path d="M19 16v6"/></svg>';
export const OPEN_WORKSPACE_SVG =
  SVG_ATTRS + '<path d="M7 17l10-10"/><path d="M8 7h9v9"/></svg>';
export const REMOTE_SVG =
  SVG_ATTRS + '<path d="M12 12m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/>' +
  '<path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0 -8.49"/></svg>';
export const EFFORT_SVG =
  SVG_ATTRS + '<path d="M3.34 19a10 10 0 1 1 17.32 0"/><path d="M12 13l4 -4"/></svg>';
export const PERMISSION_SVG =
  SVG_ATTRS + '<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/>' +
  '<path d="M13.5 6.5l4 4"/></svg>';

/// Fan an action out to the caller: the callback first, then a bubbling
/// CustomEvent from the card/row/overlay root for delegated listeners.
function emit(node, opts, action, agent, value) {
  opts.onAction?.(action, agent, value);
  node.dispatchEvent(
    new CustomEvent("agent-card-action", { bubbles: true, detail: { action, agent, value } })
  );
}

/// An icon button wearing a .tip tooltip. Clicks never fall through to the
/// card's click-for-details.
function svgBtn(cls, tip, svg, onClick) {
  const b = el("button", cls);
  b.setAttribute("data-tip", tip);
  b.innerHTML = svg;
  b.addEventListener("click", (e) => {
    e.stopPropagation?.();
    onClick();
  });
  return b;
}

/// +N/-N chip, or null when the record carries no diffstat (the chip earns
/// its place only when there is a diff to review).
function diffChip(d) {
  if (!d || (d.add == null && d.del == null)) return null;
  const c = el("span", "status-diff");
  c.appendChild(el("span", "dadd", `+${d.add ?? 0}`));
  c.appendChild(el("span", "ddel", `-${d.del ?? 0}`));
  return c;
}

/// The dim broadcast glyph marking a remote agent; the host's name lives in
/// the tooltip, not on the face — remote-ness is a property, not a grouping.
function remoteMark(host) {
  const r = el("span", "rmt tip");
  r.setAttribute("data-tip", `remote · ssh ${host}`);
  r.innerHTML = REMOTE_SVG;
  return r;
}

// The activity zone is a five-line window onto the most recent tool tail —
// enough to see what an agent has been up to without opening anything.
// Anything older lives in the overlay. The window is enforced here as well
// as by the CSS clip: the card never builds DOM it will never show, and the
// tail is read from the agent dir without attaching.
export const TAIL_LINES = 5;

/// The last `n` entries of a tool tail (oldest first in, oldest first out).
export function tailWindow(tail, n = TAIL_LINES) {
  if (!Array.isArray(tail) || tail.length === 0) return [];
  return tail.slice(-n);
}

/// One quiet tool line: status dot, tool name, mono argument.
function toolRow(t) {
  const row = div("trow");
  row.appendChild(el("span", "tdot " + (t.running ? "run" : "ok")));
  row.appendChild(el("span", "tname", t.tool ?? ""));
  row.appendChild(el("span", "targ", t.arg ?? ""));
  return row;
}

// ---- the card ---------------------------------------------------------------

/// Render one agent card. `opts.onAction(action, agent, value)` receives:
/// details, new-session, open-workspace, allow-once, allow-always, deny,
/// reply (value = the typed text), review-diff, dismiss, try-again,
/// start-again, clean-up.
export function renderAgentCard(agent, opts = {}) {
  const card = div("acard " + stateMeta(agent.state).cls);
  card.appendChild(cardHead(agent, opts, card));
  card.appendChild(cardBody(agent, opts, card));
  card.appendChild(vitalsRow(agent));
  // Clicking the card (anywhere that isn't a verb) opens the details overlay
  // — the dashboard listens for "details" and mounts it.
  card.addEventListener("click", () => emit(card, opts, "details", agent));
  return card;
}

/// Header: badge · label · icon-only place marks · diff chip · the two verbs
/// (new session, open workspace) · recency. The full path and branch live in
/// the tooltips and the overlay, never on the face.
function cardHead(agent, opts, root) {
  const head = div("ac-head");
  head.appendChild(el("span", "abadge " + stateMeta(agent.state).badge));
  head.appendChild(el("span", "ac-label", agent.label ?? ""));
  const path = el("span", "ac-path");
  if (agent.host) path.appendChild(remoteMark(agent.host));
  head.appendChild(path);
  const diff = diffChip(agent.diffstat);
  if (diff) head.appendChild(diff);
  head.appendChild(
    svgBtn("ac-new tip", "new session here", NEW_SESSION_SVG, () =>
      emit(root, opts, "new-session", agent))
  );
  head.appendChild(
    svgBtn("ac-open tip tr", "open workspace", OPEN_WORKSPACE_SVG, () =>
      emit(root, opts, "open-workspace", agent))
  );
  head.appendChild(el("span", "ac-time", agent.time ?? ""));
  return head;
}

/// Body: the activity window (tool tail + the face's own lines, bottom-
/// anchored and clipped by CSS) plus the face's action row / quick reply,
/// which sits outside the clipped region so it is always fully visible.
function cardBody(agent, opts, root) {
  const body = div("ac-body");
  const tail = div("ac-tail");
  const rows = tailWindow(agent.tail).map(toolRow);
  const extras = faceLines(agent);
  // The finished face leads with the agent's own closing summary; every
  // other face keeps the log order — rows first, the ask/question/error
  // lines below them (the mockup's reading order).
  const parts = agent.state === "finished" ? [...extras, ...rows.slice(-1)] : [...rows, ...extras];
  for (const p of parts) tail.appendChild(p);
  body.appendChild(tail);
  const foot = faceActions(agent, opts, root);
  if (foot) body.appendChild(foot);
  return body;
}

/// The state-specific lines inside the activity window.
function faceLines(agent) {
  switch (agent.state) {
    case "needs-permission": {
      const a = agent.ask ?? {};
      const say = div("ac-say");
      if (a.command != null) {
        say.append(`${a.tool ?? "Tool"} wants to run `);
        say.appendChild(el("span", "chip", a.command));
      } else {
        say.append(`${a.tool ?? "Tool"} is waiting for permission`);
      }
      return a.sub ? [say, div("ac-sub", a.sub)] : [say];
    }
    case "needs-question": {
      const q = agent.question ?? {};
      const out = [div("ac-say", q.text ?? "")];
      if (q.sub) out.push(div("ac-sub", q.sub));
      return out;
    }
    case "finished": {
      const s = agent.summary ?? {};
      const out = [div("ac-say", s.text ?? "")];
      if (s.sub) out.push(div("ac-sub", s.sub));
      return out;
    }
    case "error": {
      const e = agent.error ?? {};
      const out = [div("ac-say", e.say ?? "stopped on an error")];
      if (e.stderr) out.push(div("ac-err", e.stderr));
      return out;
    }
    case "exited": {
      const out = [div("ac-say", "process gone — transcript kept")];
      const sub = agent.exited?.sub ??
        (agent.heartbeat ? `last heartbeat ${agent.heartbeat}` : "");
      if (sub) out.push(div("ac-sub", sub));
      return out;
    }
    default:
      return [];
  }
}

/// The face's verbs: the CLI's own choices for a permission ask, a one-line
/// quick reply for a question (most answers are one line — longer ones go
/// through the workspace composer), and the wrap-up verbs for the terminal
/// states. Working has none.
function faceActions(agent, opts, root) {
  switch (agent.state) {
    case "needs-permission":
      return actionRow(root, opts, agent, [
        ["allow once", "allow-once", true],
        ["always", "allow-always"],
        ["deny", "deny"],
      ]);
    case "needs-question":
      return quickReply(root, opts, agent);
    case "finished":
      return actionRow(root, opts, agent, [
        ["review diff", "review-diff", true],
        ["dismiss", "dismiss"],
      ]);
    case "error":
      return actionRow(root, opts, agent, [["try again", "try-again", true]]);
    case "exited":
      return actionRow(root, opts, agent, [
        ["start again", "start-again"],
        ["clean up", "clean-up"],
      ]);
    default:
      return null;
  }
}

function actionRow(root, opts, agent, defs) {
  const row = div("ac-actions");
  for (const [label, action, primary] of defs) {
    row.appendChild(
      mkBtn(label, "ac-btn" + (primary ? " primary" : ""), (e) => {
        e.stopPropagation?.();
        emit(root, opts, action, agent);
      })
    );
  }
  return row;
}

/// The question face's one-line reply. ↵ sends without opening the
/// workspace; an empty reply sends nothing.
function quickReply(root, opts, agent) {
  const input = el("input", "ac-reply");
  input.setAttribute("type", "text");
  input.setAttribute("placeholder", QUICK_REPLY_PLACEHOLDER);
  input.addEventListener("click", (e) => e.stopPropagation?.());
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const text = (input.value ?? "").trim();
    if (!text) return;
    e.stopPropagation?.();
    emit(root, opts, "reply", agent, text);
    input.value = "";
  });
  return input;
}

// ---- vitals -----------------------------------------------------------------
// The composer's context row on one line, in the composer's order: model
// chip, ctx/5h/wk rings, effort dial, permission pencil. Only labels on the
// face; the numbers, resets, and token totals live in the tooltips.

/// Clamp a percentage the way usage.js paints its rings: 0–100, rounded;
/// anything unknown reads as 0 (the exited card's vitals are last-known, so
/// a record with numbers keeps them).
export function clampPct(p) {
  if (typeof p !== "number" || !Number.isFinite(p)) return 0;
  return Math.round(Math.max(0, Math.min(100, p)));
}

/// Token counts the way the mockup writes them: 84k, 12.8k, 143.2k, 612k.
/// Strings pass through untouched, so preformatted records keep their text.
export function fmtTok(n) {
  if (n == null) return "";
  if (typeof n === "string") return n;
  if (!Number.isFinite(n)) return "";
  if (Math.abs(n) < 1000) return String(n);
  const one = (v) => {
    const r = Math.round(v * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
  };
  const k = n / 1000;
  return Math.abs(k) < 1000 ? `${one(k)}k` : `${one(k / 1000)}M`;
}

/// Context-ring tooltip: `42% · 84k / 200k · run 12.8k tok`. Parts the
/// record doesn't carry are simply absent.
export function ctxTip(c = {}) {
  const parts = [`${clampPct(c.percent)}%`];
  if (c.used != null && c.limit != null) parts.push(`${fmtTok(c.used)} / ${fmtTok(c.limit)}`);
  if (c.runTokens != null) parts.push(`run ${fmtTok(c.runTokens)} tok`);
  return parts.join(" · ");
}

/// Rolling-window tooltip: `34% · resets 1h 12m`.
export function windowTip(w = {}) {
  const parts = [`${clampPct(w.percent)}%`];
  if (w.resets) parts.push(`resets ${w.resets}`);
  return parts.join(" · ");
}

export const effortTip = (effort) => `effort · ${effort ?? "—"}`;
export const permTip = (mode) => `permission · ${mode ?? "—"}`;

/// The composer's conic ring, percent carried as the --p custom property.
function ringEl(percent) {
  const r = el("span", "ring");
  r.style.setProperty("--p", String(clampPct(percent)));
  return r;
}

/// Ring + tiny label pair, numbers in the tooltip.
function meter(label, tip, percent) {
  const m = el("span", "m tip");
  m.setAttribute("data-tip", tip);
  m.appendChild(ringEl(percent));
  m.appendChild(el("span", "ml", label));
  return m;
}

function vicoEl(cls, tip, svg) {
  const s = el("span", cls);
  s.setAttribute("data-tip", tip);
  s.innerHTML = svg;
  return s;
}

function vitalsRow(agent) {
  const row = div("ac-vitals");
  if (agent.model) row.appendChild(el("span", "model-chip", agent.model));
  const u = agent.usage;
  if (u) {
    row.appendChild(meter("ctx", ctxTip(u.ctx), u.ctx?.percent));
    row.appendChild(meter("5h", windowTip(u.fiveHour), u.fiveHour?.percent));
    row.appendChild(meter("wk", windowTip(u.week), u.week?.percent));
  }
  const group = el("span", "vgroup");
  if (agent.effort != null) {
    group.appendChild(vicoEl("vico tip", effortTip(agent.effort), EFFORT_SVG));
  }
  if (agent.permissionMode != null) {
    group.appendChild(vicoEl("vico tip tr", permTip(agent.permissionMode), PERMISSION_SVG));
  }
  if (group.children.length) row.appendChild(group);
  row.appendChild(el("span", "hint", "click for details"));
  return row;
}
