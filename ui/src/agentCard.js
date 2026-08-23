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
//     note,                             // one line for a face with no other
//     tail: [{tool, arg, running}],     // recent tool calls, oldest first
//     time,                             // preformatted recency ("2m")
//     model, effort, permissionMode,
//     usage: { ctx: {percent, used, limit, runTokens},
//              fiveHour: {percent, resets, resetsLong},
//              week: {percent, resets, resetsLong},
//              tokens: {total, input, output, cacheRead} },
//     prompt, activity, started, turn, cliVersion, agentDir,   // overlay
//     runtime,                  // the declared agent runtime ("claude")
//     capabilities: { answerPermission, reply, usage, toolTail },
//     resumeCommand,            // how this runtime picks the session back up
//                               // in a terminal; absent = no such verb
//     readOnly, external }      // a row nobody here owns (see below);
//                               // `external` may name the kind for its pill
//
// `capabilities` is what keeps a card honest across runtimes: each flag is a
// removal rule, so a runtime that cannot be asked for permission renders no
// allow/deny row at all rather than a dead one. A record that carries no
// capabilities (or omits a flag) reads as capable — absent means unknown, and
// unknown means Claude, the same default fleet.rs applies to an agent dir
// written before the field existed.
//
// `resumeCommand` is the same idea for a verb whose whole content is a command
// line: fleet.rs asks the runtime's adapter how it resumes and stamps the
// answer, so a runtime with no `--resume` (or an agent that has not reported a
// session id yet) simply has no "open in terminal" button. Nothing here parses
// it — the string is the host's to run, and the face only shows it in the
// tooltip so nobody has to guess what the button will do.
//
// `readOnly` is the frontend's own flag, not a backend capability: it marks a
// row term.hut is only observing (a TUI session from the CLI's registry), and
// drops every verb — there is no agent dir here to act on. `external` is what
// such a row wears on its face, so it never reads as an agent that lost its
// buttons.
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

/// A record's capabilities, with every missing flag reading as true. The
/// fleet stamps all four on every entry (fleet.rs enrich_entry), so a gap
/// here means a caller that predates the field — and everything that
/// predates the field is Claude Code, which can do all four.
export function caps(agent) {
  const c = agent?.capabilities ?? {};
  const on = (v) => v !== false;
  return {
    answerPermission: on(c.answerPermission),
    reply: on(c.reply),
    usage: on(c.usage),
    toolTail: on(c.toolTail),
  };
}

export const QUICK_REPLY_PLACEHOLDER = "reply — ↵ sends without opening";

/// Does this record get an "open in terminal" verb, and what does its tooltip
/// promise? Null for a read-only row (there is no agent dir here to act on,
/// and a TUI session the fleet is only watching is already open in a terminal
/// somewhere) and for a runtime that cannot be resumed.
///
/// A remote agent's tooltip says `copy` rather than `open`: the tab would be
/// spawned on this machine, and the session is on another one. The dashboard
/// makes that true — this only has to stop the face from promising otherwise.
export function resumeTip(agent) {
  const cmd = agent?.resumeCommand;
  if (!cmd || agent?.readOnly) return null;
  return agent.host ? `copy — ${cmd} on ${agent.host}` : `open in terminal — ${cmd}`;
}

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
export const OPEN_TERMINAL_SVG =
  SVG_ATTRS + '<path d="M5 7l5 5l-5 5"/><path d="M13 17h6"/></svg>';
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

/// The runtime the agent declares, worn beside the host mark: the fleet is
/// no longer all one program, and which one wrote these bytes decides what
/// the rest of the card is allowed to offer. Absent on records that predate
/// the field rather than guessed at.
function runtimeChip(runtime) {
  if (!runtime) return null;
  const c = el("span", "rt-chip tip", runtime);
  c.setAttribute("data-tip", `runtime · ${runtime}`);
  return c;
}

/// The runtime's proper name, for the places that write it out in full.
/// Only Claude Code has one worth spelling; every other runtime is known by
/// exactly the name it declared, and an undeclared one is Claude (the
/// DEFAULT_RUNTIME the fleet applies to dirs written before the field).
export function runtimeLabel(runtime) {
  if (!runtime || runtime === "claude") return "Claude Code";
  return runtime;
}

/// The "we only watch this one" pill: a session from the CLI's own registry,
/// running in a terminal somewhere on this machine. No agent dir, no verbs.
/// The record may name the kind ("background"); `true` reads as "external".
function externalPill(external) {
  return el("span", "ext-pill", typeof external === "string" ? external : "external");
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
/// details, new-session, open-workspace, open-terminal, allow-once,
/// allow-always, deny, reply (value = the typed text), review-diff, forget,
/// try-again, start-again.
///
/// `forget` is a deletion, not a hide: the terminal faces have no "hide it
/// here" verb, because a card that outlives what it describes is how a fleet
/// stops being trustworthy. The host confirms and does the removing.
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

/// Header: badge · label · icon-only place marks (remote glyph, runtime
/// chip) · diff chip · the verbs (open in terminal where the runtime can be
/// resumed, new session, open workspace) · recency. The full path and branch
/// live in the tooltips and the overlay, never on the face. A read-only row
/// carries none of the verbs — they all act on an agent dir it does not have.
function cardHead(agent, opts, root) {
  const head = div("ac-head");
  head.appendChild(el("span", "abadge " + stateMeta(agent.state).badge));
  head.appendChild(el("span", "ac-label", agent.label ?? ""));
  const path = el("span", "ac-path");
  if (agent.host) path.appendChild(remoteMark(agent.host));
  const rt = runtimeChip(agent.runtime);
  if (rt) path.appendChild(rt);
  head.appendChild(path);
  const diff = diffChip(agent.diffstat);
  if (diff) head.appendChild(diff);
  if (agent.external) head.appendChild(externalPill(agent.external));
  const tip = resumeTip(agent);
  if (!agent.readOnly) {
    if (tip) {
      head.appendChild(
        svgBtn("ac-term tip", tip, OPEN_TERMINAL_SVG, () =>
          emit(root, opts, "open-terminal", agent))
      );
    }
    head.appendChild(
      svgBtn("ac-new tip", "new session here", NEW_SESSION_SVG, () =>
        emit(root, opts, "new-session", agent))
    );
    head.appendChild(
      svgBtn("ac-open tip tr", "open workspace", OPEN_WORKSPACE_SVG, () =>
        emit(root, opts, "open-workspace", agent))
    );
  }
  head.appendChild(el("span", "ac-time", agent.time ?? ""));
  return head;
}

/// Body: the activity window (tool tail + the face's own lines, bottom-
/// anchored and clipped by CSS) plus the face's action row / quick reply,
/// which sits outside the clipped region so it is always fully visible.
function cardBody(agent, opts, root) {
  const body = div("ac-body");
  const tail = div("ac-tail");
  // A runtime that doesn't name its tool calls has no tail to window — the
  // adapter sends none, and the card invents none from raw output.
  const rows = caps(agent).toolTail ? tailWindow(agent.tail).map(toolRow) : [];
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
      // Working is the only face with no line of its own, so a runtime that
      // names no tool calls (or a session we only watch) would render an
      // empty window. `note` is what such a record says instead — supplied
      // by the caller, never invented here.
      return agent.note ? [div("ac-say", agent.note)] : [];
  }
}

/// The face's verbs: the CLI's own choices for a permission ask, a one-line
/// quick reply for a question (most answers are one line — longer ones go
/// through the workspace composer), and the wrap-up verbs for the terminal
/// states. Working has none.
///
/// Gated on the runtime's capabilities, and gated by *absence*: a runtime
/// that cannot be answered shows no allow/deny row and one that cannot be
/// replied to shows no reply box, rather than either wearing a button that
/// would do nothing. The state still renders — what the agent is waiting on
/// is worth saying even where only its own terminal can answer it.
function faceActions(agent, opts, root) {
  if (agent.readOnly) return null;
  const c = caps(agent);
  switch (agent.state) {
    case "needs-permission":
      if (!c.answerPermission) return null;
      return actionRow(root, opts, agent, [
        ["allow once", "allow-once", true],
        ["always", "allow-always"],
        ["deny", "deny"],
      ]);
    case "needs-question":
      return c.reply ? quickReply(root, opts, agent) : null;
    case "finished":
      return actionRow(root, opts, agent, [
        ["review diff", "review-diff", true],
        ["delete", "forget"],
      ]);
    case "error":
      return actionRow(root, opts, agent, [["try again", "try-again", true]]);
    case "exited":
      return actionRow(root, opts, agent, [
        ["start again", "start-again"],
        ["delete", "forget"],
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
  // No usage capability, no rings: three dials reading 0% would be a claim
  // about the run rather than an admission that nobody counted.
  const u = caps(agent).usage ? agent.usage : null;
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

// ---- the list row -----------------------------------------------------------
// The dashboard's list mode: the same agent on one line — same left border,
// same badge, same click-for-overlay, the composer's context ring, and the
// same verbs. The right-side cells are fixed-width (CSS) so twenty agents
// scan like a table.

/// The one quick action a row carries where the state wants one. Working and
/// exited rows carry none — nothing is waiting on the user. The two
/// waiting-on-you actions are gated the same way the card's are: a runtime
/// that cannot be answered from here offers no button for it.
export function quickAction(state, c = caps()) {
  switch (state) {
    case "needs-permission":
      return c.answerPermission
        ? { label: "allow once", action: "allow-once", primary: true } : null;
    case "needs-question": return c.reply ? { label: "reply", action: "reply" } : null;
    case "error": return { label: "try again", action: "try-again" };
    case "finished": return { label: "review diff", action: "review-diff", primary: true };
    default: return null;
  }
}

// The dir cell keeps the END of the path via the CSS rtl-ellipsis trick;
// these LRM guards stop the leading ~/. punctuation from migrating to the
// wrong side under the flipped direction (the markup's &lrm; entities).
export const LRM = "\u200E";
export function dirDisplay(dir) {
  return dir ? LRM + dir + LRM : "";
}

/// The card's activity window folded to its last line.
function listActivity(agent) {
  const act = el("span", "l-act");
  switch (agent.state) {
    case "needs-permission": {
      const a = agent.ask ?? {};
      const txt = el("span", "txt");
      if (a.command != null) {
        txt.append(`${a.tool ?? "Tool"} wants to run `);
        txt.appendChild(el("span", "chip", a.command));
      } else {
        txt.append(`${a.tool ?? "Tool"} is waiting for permission`);
      }
      act.appendChild(txt);
      break;
    }
    case "needs-question":
      act.appendChild(el("span", "txt", agent.question?.text ?? ""));
      break;
    case "finished":
      act.appendChild(el("span", "txt", agent.summary?.text ?? ""));
      break;
    case "error":
      act.appendChild(el("span", "err", agent.error?.stderr ?? agent.error?.say ?? ""));
      break;
    case "exited": {
      const sub = agent.exited?.sub ??
        (agent.heartbeat ? `last heartbeat ${agent.heartbeat}` : "");
      act.appendChild(el("span", "txt",
        "process gone — transcript kept" + (sub ? ` · ${sub}` : "")));
      break;
    }
    default: {
      const last = caps(agent).toolTail ? tailWindow(agent.tail, 1)[0] : null;
      if (last) {
        act.appendChild(el("span", "tdot " + (last.running ? "run" : "ok")));
        act.appendChild(el("span", "tname", last.tool ?? ""));
        act.appendChild(el("span", "targ", last.arg ?? ""));
      } else if (agent.note) {
        act.appendChild(el("span", "txt", agent.note));
      }
    }
  }
  return act;
}

/// Render one list row. Same action set as the card, plus the state-mapped
/// quick action; clicking the row opens the details overlay ("details").
export function renderAgentListRow(agent, opts = {}) {
  const meta = stateMeta(agent.state);
  const row = div("lrow " + meta.cls);
  row.appendChild(el("span", "abadge " + meta.badge));
  row.appendChild(el("span", "l-label", agent.label ?? ""));

  const place = el("span", "l-place");
  if (agent.host) place.appendChild(remoteMark(agent.host));
  const rt = runtimeChip(agent.runtime);
  if (rt) place.appendChild(rt);
  place.appendChild(el("span", "dir", dirDisplay(agent.cwd)));
  if (agent.branch) place.appendChild(el("span", "branch", agent.branch));
  const diff = diffChip(agent.diffstat);
  if (diff) place.appendChild(diff);
  if (agent.external) place.appendChild(externalPill(agent.external));
  row.appendChild(place);

  row.appendChild(listActivity(agent));

  const qa = agent.readOnly ? null : quickAction(agent.state, caps(agent));
  if (qa) {
    row.appendChild(
      mkBtn(qa.label, "ac-btn" + (qa.primary ? " primary" : "") + " l-quick", (e) => {
        e.stopPropagation?.();
        emit(row, opts, qa.action, agent);
      })
    );
  }

  // The row's one ring, on the same terms as the card's three: absent
  // rather than printing 0% for a runtime that reports no tokens. The cell
  // itself stays, so the fixed-width columns still line up.
  const ctx = el("span", "l-ctx tip");
  if (caps(agent).usage) {
    ctx.setAttribute("data-tip", "ctx " + ctxTip(agent.usage?.ctx));
    ctx.appendChild(ringEl(agent.usage?.ctx?.percent));
    ctx.append(`${clampPct(agent.usage?.ctx?.percent)}%`);
  }
  row.appendChild(ctx);

  const model = el("span", "l-model");
  if (agent.model) model.appendChild(el("span", "model-chip", agent.model));
  row.appendChild(model);

  const state = el("span", "l-state");
  state.appendChild(el("span", "state-chip " + meta.chip, meta.label));
  row.appendChild(state);

  row.appendChild(el("span", "r-time", agent.time ?? ""));
  const rtip = resumeTip(agent);
  if (!agent.readOnly) {
    if (rtip) {
      row.appendChild(
        svgBtn("ac-term tip", rtip, OPEN_TERMINAL_SVG, () =>
          emit(row, opts, "open-terminal", agent))
      );
    }
    row.appendChild(
      svgBtn("ac-new tip", "new session here", NEW_SESSION_SVG, () =>
        emit(row, opts, "new-session", agent))
    );
    row.appendChild(
      svgBtn("ac-open tip tr", "open workspace", OPEN_WORKSPACE_SVG, () =>
        emit(row, opts, "open-workspace", agent))
    );
  }
  row.addEventListener("click", () => emit(row, opts, "details", agent));
  return row;
}

// ---- the details overlay ----------------------------------------------------
// Everything the fixed-size card trims lands here: the pending ask with room
// to explain itself, full usage numbers, the untruncated path and branch,
// the run's provenance, and the transcript tail. Still a pure read of the
// agent dir — opening the workspace is the explicit button, never a side
// effect of clicking around.

/// A key · value overlay row. Value parts may be strings or elements;
/// null/undefined parts are dropped.
function ovlRow(key, ...parts) {
  const row = div("ovl-row");
  row.appendChild(el("span", "k", key));
  const v = el("span", "v");
  for (const p of parts) if (p != null) v.append(p);
  row.appendChild(v);
  return row;
}

const bold = (text) => el("b", null, text);

/// The ask block's explicit exit: a labeled open-workspace button (static
/// markup + static label, set via innerHTML like the icon verbs).
function openWorkspaceBtn(root, opts, agent) {
  const b = el("button", "ac-open");
  b.innerHTML = "open workspace " + OPEN_WORKSPACE_SVG;
  b.addEventListener("click", (e) => {
    e.stopPropagation?.();
    emit(root, opts, "open-workspace", agent);
  });
  return b;
}

/// The pending-ask block for the two needs-input states: the face's own
/// say/sub lines, the answer verbs (or the quick reply), and the explicit
/// open-workspace exit. The answering half is capability-gated exactly as
/// the card's is; what remains is the ask itself and the way out to the
/// workspace, which is where an unanswerable ask has to be answered.
function ovlAsk(agent, opts, root) {
  const box = div("ovl-ask");
  for (const line of faceLines(agent)) box.appendChild(line);
  const c = caps(agent);
  const actions = div("ac-actions");
  if (agent.state === "needs-permission") {
    if (c.answerPermission) {
      for (const [label, action, primary] of [
        ["allow once", "allow-once", true],
        ["always", "allow-always"],
        ["deny", "deny"],
      ]) {
        actions.appendChild(
          mkBtn(label, "ac-btn" + (primary ? " primary" : ""), (e) => {
            e.stopPropagation?.();
            emit(root, opts, action, agent);
          })
        );
      }
    }
  } else if (c.reply) {
    actions.appendChild(quickReply(root, opts, agent));
  }
  if (!agent.readOnly) actions.appendChild(openWorkspaceBtn(root, opts, agent));
  if (actions.children.length) box.appendChild(actions);
  return box;
}

function ovlUsage(agent, body) {
  // Same rule as the vitals row: a runtime that counts no tokens gets no
  // usage section at all, not a section full of zeroes.
  const u = caps(agent).usage ? agent.usage : null;
  if (!u) return;
  body.appendChild(div("ovl-sect", "usage"));
  if (u.ctx) {
    const extra = u.ctx.used != null && u.ctx.limit != null
      ? ` · ${fmtTok(u.ctx.used)} / ${fmtTok(u.ctx.limit)}` : null;
    body.appendChild(ovlRow("context", ringEl(u.ctx.percent), bold(`${clampPct(u.ctx.percent)}%`), extra));
  }
  const windowRow = (key, w) => {
    if (!w) return;
    const resets = w.resetsLong ?? w.resets;
    body.appendChild(ovlRow(key, ringEl(w.percent), bold(`${clampPct(w.percent)}%`),
      resets ? ` · resets ${resets}` : null));
  };
  windowRow("5h window", u.fiveHour);
  windowRow("weekly", u.week);
  if (u.tokens) {
    const t = u.tokens;
    const parts = [];
    if (t.input != null) parts.push(`${fmtTok(t.input)} in`);
    if (t.output != null) parts.push(`${fmtTok(t.output)} out`);
    if (t.cacheRead != null) parts.push(`${fmtTok(t.cacheRead)} cache-read`);
    body.appendChild(ovlRow("tokens", bold(fmtTok(t.total)),
      " total" + (parts.length ? " · " + parts.join(" · ") : "")));
  }
}

function ovlRun(agent, body, opts, root) {
  body.appendChild(div("ovl-sect", "run"));
  if (agent.model) {
    body.appendChild(ovlRow("model", el("span", "model-chip", agent.model),
      agent.effort ? ` ${agent.effort} effort` : null));
  }
  if (agent.permissionMode) {
    body.appendChild(ovlRow("permission mode",
      vicoEl("vico", permTip(agent.permissionMode), PERMISSION_SVG), agent.permissionMode));
  }
  const place = [agent.host ? `ssh ${agent.host}` : "this mac", agent.cwd, agent.branch]
    .filter(Boolean).join(" · ");
  body.appendChild(ovlRow("location", place, diffChip(agent.diffstat)));
  const started = [agent.started?.at, agent.started?.by,
    agent.turn != null ? `turn ${agent.turn}` : null].filter(Boolean).join(" · ");
  if (started) body.appendChild(ovlRow("started", started));
  if (agent.runtime) {
    body.appendChild(ovlRow("runtime", el("span", "rt-chip", agent.runtime)));
  }
  if (agent.cliVersion) {
    body.appendChild(ovlRow("cli", `${runtimeLabel(agent.runtime)} v${agent.cliVersion}`));
  }
  if (agent.agentDir) body.appendChild(ovlRow("agent dir", agent.agentDir));
  const tip = resumeTip(agent);
  if (tip) {
    // The command in full, with the button that runs it — the one place the
    // face is allowed to be verbose about what "open in terminal" means.
    const b = el("button", "ac-open");
    b.innerHTML = (agent.host ? "copy resume command " : "open in terminal ") + OPEN_TERMINAL_SVG;
    b.setAttribute("title", tip);
    b.addEventListener("click", (e) => {
      e.stopPropagation?.();
      emit(root, opts, "open-terminal", agent);
    });
    body.appendChild(ovlRow("resume", el("code", "ovl-cmd", agent.resumeCommand), b));
  }
}

function ovlActivity(agent, body) {
  body.appendChild(div("ovl-sect", "recent activity"));
  if (agent.prompt) body.appendChild(div("msg user", agent.prompt));
  for (const t of agent.activity ?? agent.tail ?? []) body.appendChild(toolRow(t));
}

function ovlFoot(agent) {
  const foot = div("ovl-foot");
  const kb = (key, label) => {
    const s = el("span");
    s.appendChild(bold(key));
    s.append(` ${label}`);
    return s;
  };
  // ↵ maps to the state's pending answer; only the permission overlay has
  // one, and only where the runtime can be told. The hints are the keys
  // openAgentDetails actually binds — never a key that would do nothing.
  if (agent.state === "needs-permission" && !agent.readOnly && caps(agent).answerPermission) {
    foot.appendChild(kb("↵", "allow once"));
  }
  if (!agent.readOnly) {
    foot.appendChild(kb("o", "open workspace"));
    foot.appendChild(kb("n", "new session"));
    if (resumeTip(agent)) foot.appendChild(kb("t", agent.host ? "copy resume" : "in terminal"));
  }
  foot.appendChild(kb("esc", "close"));
  foot.appendChild(el("span", "right", "read from the agent dir — still not attached"));
  return foot;
}

/// Render the details overlay: a full-window scrim wrapping the fixed-height
/// .ovl card. Emits "close" (x button, scrim click) alongside the card's
/// action set; openAgentDetails handles the mounting and the keys.
export function renderAgentDetails(agent, opts = {}) {
  const meta = stateMeta(agent.state);
  const wrap = div("ovl-wrap");
  const ovl = div("ovl");

  const head = div("ovl-head");
  head.appendChild(el("span", "abadge " + meta.badge));
  head.appendChild(el("span", "t", agent.label ?? ""));
  head.appendChild(el("span", "state-chip " + meta.chip, meta.label));
  head.appendChild(mkBtn("esc ✕", "x", (e) => {
    e.stopPropagation?.();
    emit(wrap, opts, "close", agent);
  }));
  ovl.appendChild(head);

  const body = div("ovl-body");
  if (agent.state === "needs-permission" || agent.state === "needs-question") {
    body.appendChild(ovlAsk(agent, opts, wrap));
  }
  ovlUsage(agent, body);
  ovlRun(agent, body, opts, wrap);
  ovlActivity(agent, body);
  ovl.appendChild(body);

  ovl.appendChild(ovlFoot(agent));
  wrap.appendChild(ovl);
  // Clicking the scrim (the wrap itself, never its children) closes.
  wrap.addEventListener("click", (e) => {
    if (e.target === wrap) emit(wrap, opts, "close", agent);
  });
  return wrap;
}

/// Mount the overlay and wire its keys: esc closes, o opens the workspace,
/// n starts a new session, t picks the session up in a terminal where the
/// runtime can be resumed, ↵ answers a pending permission ask — all inert
/// while typing in the quick reply, and all but esc inert on a read-only
/// row or a runtime that can't be answered. Returns the close function.
export function openAgentDetails(agent, opts = {}) {
  const mount = opts.host ?? document.body;
  const wrap = renderAgentDetails(agent, opts);
  const close = () => {
    document.removeEventListener("keydown", onKey);
    wrap.remove();
    opts.onClose?.();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      close();
      return;
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (agent.readOnly) return; // nothing here to open, start or answer
    if (e.key === "o") emit(wrap, opts, "open-workspace", agent);
    else if (e.key === "n") emit(wrap, opts, "new-session", agent);
    else if (e.key === "t" && resumeTip(agent)) emit(wrap, opts, "open-terminal", agent);
    else if (e.key === "Enter" && agent.state === "needs-permission" &&
             caps(agent).answerPermission) {
      emit(wrap, opts, "allow-once", agent);
    }
  };
  wrap.addEventListener("agent-card-action", (ev) => {
    if (ev.detail?.action === "close") close();
  });
  document.addEventListener("keydown", onKey);
  mount.appendChild(wrap);
  return close;
}
