// ⌘⇧A fleet palette: every agent on every known host, in one ⌘P-style list
// (mockup: docs/mockups/agentic-os/01-fleet.html — "Reuses the ⌘P shell").
//
// Data is one `fleet_list` invoke — the Rust fan-out across this machine and
// every connected SSH host — refreshed on open
// and lightly polled while the palette is up. Status is read from the agent
// dirs (~/.term-hut/agents) without attaching: the footer says so.
//
// The palette is a read-only list (owner decision 2026-09-26; "Agent control
// leaves the UI" in docs/plans/remote-server.md's Coordinator log): it opens
// agents and controls none. A stalled permission prompt shows its pending
// tool and command, and the hint says only that the agent is waiting — ↵
// would resume the session in a second process and leave the headless one
// blocked on its prompt, so nothing here claims to answer it. Dead agents
// are pruned by the listing after 14 days.
//
// ⌘⇧Y opens the selected agent's change review (agentReviewUi.js).
//
// ↵ opens the selected agent's own session in a terminal tab; ⌘↵ opens AND
// anchors — it activates (or, for a local agent, creates via anchorFolder)
// the anchor for that agent's cwd + host and binds the agent to it, so the
// workspace follows the session you just opened. Either way the palette
// resumes the agent itself: a local one in a new terminal tab that cd's to its
// cwd first, a remote one by copying that same line for its host.
import { invoke } from "./tauri.js";
import { div, el, tildify } from "./dom.js";
import { toast } from "./toast.js";
import { copyText } from "./clipboard.js";

// The anchor half of ⌘↵ lives in anchors.js, imported lazily at choose time:
// statically the palette would drag the whole anchors graph (ssh modal, menus,
// trust flow) into its own — heavy for a module that only needs four calls,
// and hostile to bun's stubbed-DOM tests. The seam is injectable for those
// tests; the app never touches it.
let anchorsMod = null;
async function anchorsApi() {
  if (!anchorsMod) anchorsMod = await import("./anchors.js");
  return anchorsMod;
}
export function _setAnchorsForTest(m) {
  anchorsMod = m;
}

// The data leg, seamed for the same reason: bun's suite shares one module
// registry, so tauri.js keeps whichever invoke stub the first test file
// installed — tests inject their own fetcher instead of fighting over it.
let fetchFleet = () => invoke("fleet_list", {});
export function _setFleetFetchForTest(fn) {
  fetchFleet = fn;
}

// Running a resume command means a PTY tab, which means terminals.js — a
// module whose import graph (xterm, the shell integration, the anchor's
// spawn) has no business loading just because the palette did. So it arrives
// on demand, behind a seam: the tests own no terminal to spawn into.
let runTab = async (command) => (await import("./terminals.js")).runInNewTab(command);
export function _setRunInNewTabForTest(fn) {
  runTab = fn;
}
// ⌘⇧Y reviews the selected agent's changes (agentReviewUi.js, #3) — an
// editor view tab, so its graph is the editor's and arrives on demand, behind
// a seam like the terminal above.
let reviewIt = async (agent) => (await import("./agentReviewUi.js")).reviewAgent(agent);
export function _setReviewForTest(fn) {
  reviewIt = fn;
}
// The toast, seamed too: toast.js keeps its host element from whichever test
// file touched it first, so the tests read what was said here instead.
let say = (message, kind) => toast(message, kind);
export function _setToastForTest(fn) {
  say = fn;
}

export const PLACEHOLDER = "agents everywhere — filter by label, cwd, or host";
/// The waiting sub-row's hint, the same for every runtime and host. It states
/// the fact and promises no way to answer: ↵ would resume a second process and
/// leave this one blocked on its prompt.
export const WAIT_HINT = "is waiting for permission";

/// How often the open palette re-reads the fleet. Light on purpose: each tick
/// is one fleet_list, served per-host from the backend's snapshot cache.
const POLL_MS = 3000;

// --- state → presentation ----------------------------------------------------
// The wire states of fleet.rs (derive_state) mapped to the mockup's badge and
// state-chip classes. Chip labels are exact mockup copy; the st-* chips,
// st-err included, live in agent-cards.css. Unknown states render as exited —
// quiet, never alarming.
export const FLEET_STATE_META = {
  "working": { badge: "abadge-working", chip: "st-working", label: "working" },
  "waiting-on-you": { badge: "abadge-needs-input", chip: "st-wait", label: "waiting on you" },
  "finished": { badge: "abadge-done", chip: "st-done", label: "finished" },
  "error": { badge: "abadge-error", chip: "st-err", label: "error" },
  "exited": { badge: "abadge-dead", chip: "st-dead", label: "exited" },
};

export function fleetStateMeta(state) {
  return FLEET_STATE_META[state] ?? FLEET_STATE_META.exited;
}

// --- recency -----------------------------------------------------------------

/// The mockup's recency column: relative while recent ("2m", "1h 12m"),
/// clock time for earlier today ("6:12 am"), whole days beyond ("2d").
export function fleetTime(mtimeSec, nowMs = Date.now()) {
  const age = Math.max(0, Math.floor(nowMs / 1000 - (mtimeSec ?? 0)));
  if (age < 60) return "now";
  if (age < 3600) return `${Math.floor(age / 60)}m`;
  if (age < 3 * 3600) {
    const h = Math.floor(age / 3600);
    const m = Math.floor((age % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const then = new Date(mtimeSec * 1000);
  const now = new Date(nowMs);
  if (
    then.getFullYear() === now.getFullYear() &&
    then.getMonth() === now.getMonth() &&
    then.getDate() === now.getDate()
  ) {
    const h12 = then.getHours() % 12 || 12;
    const mm = String(then.getMinutes()).padStart(2, "0");
    return `${h12}:${mm} ${then.getHours() < 12 ? "am" : "pm"}`;
  }
  return `${Math.max(1, Math.floor(age / 86400))}d`;
}

// --- filtering / grouping ----------------------------------------------------

function labelOf(a) {
  const cwd = a.meta?.cwd ?? "";
  return a.meta?.label || tildify(cwd).split("/").pop() || a.id || "";
}

/// Live filter over label, cwd (raw and ~-shortened), and host tag.
/// Whitespace-separated terms must all match somewhere (the drawer's rule).
export function filterFleet(agents, query) {
  const terms = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return agents;
  return agents.filter((a) => {
    const hay = [labelOf(a), a.meta?.cwd, tildify(a.meta?.cwd ?? ""), a.host]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

const KIND_ORDER = { local: 0, ssh: 1 };

/// Group tagged fleet entries by host, in the mockup's order: `this mac`
/// first, then the `remote <host>` groups. Hosts that answered
/// with nothing (or whose agents the filter removed) don't render a header.
/// A host's staleness comes from the hosts leg when present, else from its
/// entries — either way the whole group dims together.
export function groupFleet(data) {
  const hosts = Array.isArray(data?.hosts) ? data.hosts : [];
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const byKey = new Map();
  const order = [];
  const ensure = (key, tag, kind, stale) => {
    if (!byKey.has(key)) {
      byKey.set(key, { key, tag: tag ?? key, kind: kind ?? "ssh", stale: !!stale, agents: [] });
      order.push(key);
    }
    return byKey.get(key);
  };
  for (const h of hosts) ensure(h.key, h.tag, h.kind, h.stale);
  for (const a of agents) {
    const g = ensure(a.hostKey, a.host, a.hostKind, a.stale);
    g.agents.push(a);
  }
  return order
    .map((k) => byKey.get(k))
    .filter((g) => g.agents.length)
    .sort((x, y) => (KIND_ORDER[x.kind] ?? 2) - (KIND_ORDER[y.kind] ?? 2)); // stable
}

// --- open / anchor -----------------------------------------------------------

/// The anchor already covering this agent: bound to it outright, or sitting
/// on the same cwd on the same host (local ⇔ no connection; ssh matched by
/// connKey).
function findAnchorFor(A, a) {
  const anchors = A.allAnchors();
  const bound = anchors.find((x) => x.agentId === a.id);
  if (bound) return bound.id;
  const cwd = a.meta?.cwd;
  if (!cwd) return null;
  const conn = a.conn ?? null;
  const hit = anchors.find((x) => {
    if (x.path !== cwd) return false;
    if (!conn) return !x.connection;
    return !!x.connection && A.connKey(x.connection) === A.connKey(conn);
  });
  return hit?.id ?? null;
}

/// Single-quote a path for /bin/sh. Agent cwds come from meta.jsonl, not from
/// a prompt, but a path with a space in it is ordinary and one with a quote in
/// it must still not become two arguments.
function shellQuote(s) {
  return `'${String(s ?? "").replace(/'/g, `'\\''`)}'`;
}

/// The bare host name of a remote entry ("deck.local" for `ssh deck.local`),
/// or null for one on this machine.
function remoteHost(a) {
  if (a.hostKind === "local" || !a.host) return null;
  return a.host.startsWith("remote ") ? a.host.slice(7) : a.host;
}

/// Resume the agent's own session. The command is the runtime's (fleet.rs
/// stamps it on the entry); the cd is ours, because a new tab spawns in the
/// active workspace, which is very often not the agent's. A remote agent has
/// no local tab that would be on its host, so the exact line is handed over
/// to run there instead.
async function resume(agent) {
  const cmd = agent.resumeCommand;
  if (!cmd) {
    say(`${labelOf(agent)} can't be resumed from here — its dir is ~/.term-hut/agents/${agent.id}`, "info");
    return;
  }
  const cwd = agent.meta?.cwd ?? "";
  const line = cwd ? `cd ${shellQuote(cwd)} && ${cmd}` : cmd;
  const host = remoteHost(agent);
  if (host) {
    const ok = await copyText(line);
    say(ok ? `copied — run it on ${host}: ${line}` : `run it on ${host}: ${line}`, "info");
    return;
  }
  await runTab(line);
}

/// ↵ / ⌘↵. Both close the palette and resume the agent (resume above). ⌘↵
/// first makes the agent's workspace the active anchor — creating it for a
/// local cwd — and binds the agent to it (updateAnchor), so the tree, the
/// editor and the new tab all land on the repo the session runs in. Plain ↵
/// activates an anchor that already covers the agent but never creates or
/// rebinds one.
async function choose(agent, { anchor = false } = {}) {
  if (!agent) return;
  closeFleetPalette();
  const A = await anchorsApi().catch(() => null);
  let anchorId = A ? findAnchorFor(A, agent) : null;
  if (A && anchor) {
    if (!anchorId && !agent.conn && agent.meta?.cwd) {
      anchorId = await A.anchorFolder(agent.meta.cwd).catch(() => null);
    }
    if (anchorId) {
      A.updateAnchor(anchorId, { agentId: agent.id });
      A.setActiveAnchor(anchorId);
    }
  } else if (A && anchorId) {
    A.setActiveAnchor(anchorId);
  }
  await resume(agent);
}

// --- the palette -------------------------------------------------------------

let overlay = null; // non-null exactly while the palette is open
let inputEl, listEl, emptyEl;
let fleet = { hosts: [], agents: [] };
let flat = []; // the selectable rows, in group order
let sel = 0;
let selId = null; // survives a refresh re-render
let seq = 0; // fetch generation, so a slow reply can't overwrite a fast one
let pollTimer = null;

export function closeFleetPalette() {
  if (!overlay) return;
  clearInterval(pollTimer);
  pollTimer = null;
  seq++; // orphan any in-flight fetch
  overlay.remove();
  overlay = null;
}

/// The group header row: `this mac` plain, `remote <host>` with the accent
/// host-chip prefix.
function groupHeader(g) {
  const head = div("qopen-group" + (g.stale ? " stale" : ""));
  if (g.kind === "ssh" && g.tag.startsWith("remote ")) {
    head.appendChild(el("span", "host-chip", "remote"));
    head.append(g.tag.slice(7));
  } else {
    head.append(g.tag);
  }
  return head;
}

/// One agent row: state badge · label · cwd · state chip · recency.
function agentRow(a, i) {
  const meta = fleetStateMeta(a.state);
  const row = div(
    "qopen-item" + (i === sel ? " sel" : "") + (a.stale ? " stale" : "")
  );
  row.appendChild(el("span", "abadge " + meta.badge));
  row.appendChild(el("span", "qopen-name", labelOf(a)));
  row.appendChild(el("span", "qopen-dir", tildify(a.meta?.cwd ?? "")));
  row.appendChild(el("span", "state-chip " + meta.chip, meta.label));
  row.appendChild(el("span", "r-time", fleetTime(a.mtime)));
  // mousedown, not click: the input's blur would otherwise close the palette
  // before the click landed. ⌘-click mirrors ⌘↵.
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(a, { anchor: !!e.metaKey });
  });
  return row;
}

/// The selected waiting-on-you row's expansion: pending tool + the command
/// in a chip + the waiting hint.
function waitingSubRow(a) {
  const d = a.stateDetail ?? {};
  const row = div("qopen-item subrow");
  row.appendChild(el("span", "abadge"));
  const body = el("span", "qopen-dir");
  body.append(`${d.tool || "Tool"} `);
  if (d.command) {
    body.appendChild(el("span", "chip", d.command));
    body.append(" ");
  }
  body.append(WAIT_HINT);
  row.appendChild(body);
  return row;
}

function render() {
  if (!overlay) return;
  const visible = filterFleet(fleet.agents ?? [], inputEl.value);
  const groups = groupFleet({ hosts: fleet.hosts, agents: visible });
  flat = groups.flatMap((g) => g.agents);
  sel = Math.max(0, selId ? flat.findIndex((a) => a.id === selId) : 0);
  if (sel >= flat.length) sel = 0;
  selId = flat[sel]?.id ?? null;

  const nodes = [];
  let i = 0;
  for (const g of groups) {
    nodes.push(groupHeader(g));
    for (const a of g.agents) {
      nodes.push(agentRow(a, i));
      // The selected waiting row expands its pending permission ask.
      if (
        i === sel &&
        a.state === "waiting-on-you" &&
        a.stateDetail?.reason === "permission"
      ) {
        nodes.push(waitingSubRow(a));
      }
      i++;
    }
  }
  listEl.replaceChildren(...nodes);
  emptyEl.hidden = flat.length > 0;
  listEl.querySelector(".qopen-item.sel")?.scrollIntoView?.({ block: "nearest" });
}

function move(delta) {
  if (!flat.length) return;
  sel = (sel + delta + flat.length) % flat.length;
  selId = flat[sel]?.id ?? null;
  render();
}

function onKey(e) {
  // The palette owns the keyboard while it's up — nothing here should also
  // reach the global layer or whatever was focused underneath.
  e.stopPropagation();
  if (e.key === "Escape") {
    e.preventDefault();
    closeFleetPalette();
  } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose(flat[sel], { anchor: !!e.metaKey });
  } else if (e.metaKey && e.key === "Y") {
    // ⌘⇧Y (bound on the capital, as keys.js binds it): the global chord,
    // here for the selected row — what it changed, to keep or undo. Read-only
    // toward the agent, like the rest of the palette.
    e.preventDefault();
    const agent = flat[sel];
    if (!agent) return;
    closeFleetPalette();
    reviewIt(agent);
  }
}

async function refresh() {
  const gen = ++seq;
  const data = await fetchFleet().catch(() => null);
  if (gen !== seq || !overlay || !data) return; // superseded, closed, or failed
  fleet = data;
  render();
}

// The app's one search glyph — the titlebar's palette button draws the same.
const SEARCH_SVG =
  '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-linecap="round" ' +
  'stroke-linejoin="round" stroke-width="2" d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0-14 0m18 11l-6-6"/></svg>';

const FOOT_HINTS = [
  ["↵", "open"],
  ["⌘↵", "open + anchor"],
  ["⌘⇧Y", "review changes"],
  ["esc", "close"],
];

function footRow() {
  const foot = div("qopen-foot");
  for (const [k, label] of FOOT_HINTS) {
    const s = el("span");
    s.appendChild(el("b", null, k));
    s.append(` ${label}`);
    foot.appendChild(s);
  }
  const note = el("span", "qf-note");
  note.append("status from ");
  note.appendChild(el("b", null, "~/.term-hut/agents"));
  note.append(" — no attach needed");
  foot.appendChild(note);
  return foot;
}

/// Open the palette (or, if it's already up, just re-focus it). Carries the
/// .modal-overlay class so keys.js stands down while it's on screen. Opens
/// over whatever panel is up — it never switches panels itself.
export function openFleetPalette() {
  if (overlay) {
    inputEl.focus();
    refresh();
    return;
  }
  ensureStyles();
  overlay = document.createElement("div");
  overlay.className = "modal-overlay qopen-overlay fleet-overlay";

  const panel = div("qopen fleet-palette");
  const inputRow = div("fleet-inputrow");
  const icon = el("span", "fleet-search");
  icon.innerHTML = SEARCH_SVG;
  inputEl = document.createElement("input");
  inputEl.className = "qopen-input";
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = PLACEHOLDER;
  inputRow.append(icon, inputEl);

  listEl = div("qopen-list");
  emptyEl = div("qopen-empty", "no matching agents");
  emptyEl.hidden = true;
  panel.append(inputRow, listEl, emptyEl, footRow());
  overlay.appendChild(panel);

  inputEl.addEventListener("input", () => {
    selId = null; // a new filter selects its first hit
    render();
  });
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeFleetPalette();
  });

  fleet = { hosts: [], agents: [] };
  flat = [];
  sel = 0;
  selId = null;
  document.body.appendChild(overlay);
  render();
  inputEl.focus();
  refresh(); // fresh on open…
  pollTimer = setInterval(refresh, POLL_MS); // …and lightly live while up
}

// --- styles ------------------------------------------------------------------
// index.html is coordinator-owned, so the palette's own styles ride along
// here (the agentContextCard.js precedent). Everything the ⌘P shell already
// provides (.qopen, .qopen-list, .qopen-item, .qopen-name, .qopen-dir,
// .qopen-foot) is reused untouched; agent-cards.css provides the global
// .state-chip/.st-* set. This block adds only what the fleet rows need:
// the search-icon input row, badges/chips scoped to the palette, group
// headers, the host chip, recency, the waiting sub-row, and stale dimming.
const CSS = `
.fleet-inputrow{display:flex;align-items:center;gap:0.5rem;
  border-bottom:1px solid var(--border);padding-left:0.875rem}
.fleet-search{display:inline-flex;flex:none;color:var(--subtext)}
.fleet-search svg{width:0.9375rem;height:0.9375rem}
.fleet-inputrow .qopen-input{flex:1;min-width:0;border-bottom:0;padding-left:0}
.fleet-palette .qopen-item{cursor:pointer}
.fleet-palette .qopen-item .abadge{align-self:center;flex:none;
  width:0.4375rem;height:0.4375rem;border-radius:50%}
.fleet-palette .abadge-working{background:var(--green);
  animation:badge-breathe 1.6s ease-in-out infinite}
.fleet-palette .abadge-needs-input{background:var(--accent);
  animation:pill-pulse 1.2s ease-in-out infinite}
.fleet-palette .abadge-done{background:var(--green)}
.fleet-palette .abadge-error{background:var(--red)}
.fleet-palette .abadge-dead{background:var(--border-strong)}
@media (prefers-reduced-motion:reduce){
  .fleet-palette .abadge-working,.fleet-palette .abadge-needs-input{animation:none}}
.fleet-palette .qopen-group{display:flex;align-items:center;gap:0.375rem;
  padding:0.4375rem 0.625rem 0.125rem;font-size:0.625rem;letter-spacing:0.04em;
  text-transform:uppercase;color:var(--ctp-overlay2)}
.fleet-palette .host-chip{background:var(--accent);color:var(--bg);
  font-size:0.5625rem;font-weight:600;letter-spacing:0.04em;
  text-transform:uppercase;padding:1px 0.25rem;border-radius:0.1875rem}
.fleet-palette .r-time{flex:none;font-family:var(--font-mono);
  font-size:0.625rem;color:var(--ctp-overlay1)}
.fleet-palette .chip{font-family:var(--font-mono);font-size:0.92em;
  background:var(--code-chip-bg);color:var(--ctp-yellow);
  padding:1px 5px;border-radius:5px}
.fleet-palette .qopen-item.subrow{padding-top:0}
.fleet-palette .subrow .abadge{background:transparent;animation:none}
.fleet-palette .qopen-group.stale,.fleet-palette .qopen-item.stale{opacity:0.45}
`;

function ensureStyles() {
  if (document.getElementById?.("fleet-palette-style")) return;
  const s = document.createElement("style");
  s.id = "fleet-palette-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
