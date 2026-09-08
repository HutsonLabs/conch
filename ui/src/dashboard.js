// The fleet panel (E9): every agent on every known host, one pane (mockups:
// docs/mockups/agentic-os/06-dashboard.html, 07-dashboard-list.html; titlebar
// delta: shell.html). It is an ordinary panel — ⌘3, the third slot beside the
// terminal and the editor — so it sits in the layout rather than over it: the
// file tree stays up beside it and Split composes it with a terminal like any
// other pane. ⌘⇧D, the titlebar button and the More… row are aliases onto the
// same panel, not a second way to show it.
//
// main.js owns panel visibility. This module learns about it from the
// `panel-visibility` event and owns only what visibility costs: the poll timer
// runs while the pane is on screen and stops when it isn't, and it dispatches
// `toggle-panel` when one of its own aliases is pressed.
//
// Data is `fleet_list` — the Rust fan-out across this machine, every paired
// peer, and every live pooled SSH connection — polled lightly while the panel
// is visible and read entirely from the agent dirs (~/.term-hut/agents): the
// footer says so, and nothing here attaches.
//
// index.html is coordinator-owned. The pane mount (#fleet-pane), the
// titlebar dashboard button (#dashboard-btn) and the ellipsis More… button
// (#more-btn) are applied at integration time; this module tolerates their
// absence (it creates its own pane mount) so ⌘⇧D works either way. Styles
// ride along in an injected module stylesheet (the agentContextCard.js
// precedent), reusing the shipped agent-cards.css for everything card-shaped.
import { invoke } from "./tauri.js";
import { div, el, tildify } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { copyText } from "./clipboard.js";
import { getUiState, saveUiState } from "./uistate.js";
import { settings } from "./settings.js";
import { filterFleet, fleetTime } from "./fleetPalette.js";
import { caps, renderAgentCard, renderAgentListRow, openAgentDetails } from "./agentCard.js";
import {
  isUncommitted,
  renderDrawer,
  broomTip,
  renderWorktreeGlyph,
  renderDirtyChip,
} from "./housekeeping.js";
import { sessionGlyph, mountSessionTree } from "./sessionTree.js";
import { mountDiffInbox, noteAgentEdits, pruneAgentEdits } from "./diffInboxPanel.js";
import { externalSessions, externalStateMeta } from "./sessionsList.js";

// The data leg, seamed like fleetPalette.js: bun's suite shares one module
// registry, so tests inject their own invoke instead of fighting over the
// tauri.js stub. Every backend call in this module goes through `call`.
let call = (cmd, args) => invoke(cmd, args);
export function _setInvokeForTest(fn) {
  call = fn;
}

// Running a resume command means a PTY tab, which means terminals.js — a
// module whose import graph (xterm, the shell integration, the anchor's
// spawn) has no business loading just because a fleet card was rendered. So
// it arrives on demand, behind the same kind of seam as `call`: the tests own
// no terminal to spawn into either.
let runTab = async (command) => (await import("./terminals.js")).runInNewTab(command);
export function _setRunInNewTabForTest(fn) {
  runTab = fn;
}

// Deleting agents is irreversible, so it goes through the app's confirm
// modal — seamed for the same reason `call` is: the suite's document stub
// doesn't run a real modal.
let confirmFn = (opts) => confirmDialog(opts);
export function _setConfirmForTest(fn) {
  confirmFn = fn;
}

/// How often the visible dashboard re-reads the fleet. Each tick is one
/// fleet_list, served per-host from the backend's snapshot cache.
export const POLL_MS = 4000;

/// Account rings re-fetch cadence (usage.js polls the same undocumented
/// endpoint at the same pace) and the worktree-footprint cache TTL — a
/// footprint is a git status on the agent's host, so it must not ride every
/// 4s fleet tick.
const USAGE_MS = 60_000;

/// The "outside term.hut" strip's refresh cadence. `claude agents --json`
/// boots the CLI on every call, so it must not ride the 4s fleet tick the
/// way the dir-read fleet_list does.
export const EXTERNAL_MS = 20_000;
const FOOTPRINT_TTL = 30_000;

/// Filter placeholder — exact copy (issue #51 / 06-dashboard.html).
export const FILTER_PLACEHOLDER = "filter — label, cwd, host";

/// The toast behind `new agent` until E10's dialog registers a listener that
/// preventDefault()s the event.
export const NEW_AGENT_TOAST =
  "the new-agent dialog isn't wired yet (E10) — run `th agent run` meanwhile";

// Footer hints — exact copy from the spec (issue #50 / 06-dashboard.html).
export const FOOT_HINTS = [
  ["↵", "open project"],
  ["n", "new session"],
  ["click", "card details"],
  ["⌘⇧A", "palette"],
];
export const FOOT_NOTE_PRE = "status from ";
export const FOOT_NOTE_PATH = "~/.term-hut/agents";
export const FOOT_NOTE_POST = " — no attach needed";
export const FOOT_NOTE = FOOT_NOTE_PRE + FOOT_NOTE_PATH + FOOT_NOTE_POST;

// --- module state ------------------------------------------------------------

let pane = null; // the #fleet-pane section, once ensured
let contentEl = null; // .dash-grid / .dash-list host inside .dash-scroll
let wired = false; // window listeners registered once
let pollTimer = null;
let seq = 0; // fetch generation — a slow reply can't overwrite a fast one

let fleet = { hosts: [], agents: [] };
let query = ""; // the filter field's live text
let chip = "all"; // the active state chip
let view = null; // "grid" | "list"; resolved lazily from the persisted pref

// toolbar DOM, built once by buildBar
let filterInput = null;
let chipsEl = null;
let ringEls = null; // { "5h": el, wk: el }
let gridBtn = null;
let listBtn = null;
let broomBtn = null;
let broomBadge = null;
let clearBtn = null; // the bulk "clear N finished" button
// Second click confirms; the 4s timer in onClearClick disarms, as does the
// count reaching zero. A repaint does *not* — the label follows the live count
// while armed, so an arm labelled "clear 3 finished" can confirm as five if
// two more agents finish in the meantime. That is the honest reading: the
// button says what it will do at the moment you press it.
let clearArmed = false;

// enrichment caches
const footprints = new Map(); // hostKey|cwd -> { at, fp }
const trees = new Map(); // agent id -> { mtime, tree } (housekeep_session_tree)
let usageAt = 0;
// Last tick's state per agent id, so the bell rings on transitions. Null
// until the first poll of an open fleet — see fleetBellEvents.
let bellStates = null;
let externalRows = []; // last good `claude agents --json` rows, pre-filtered
let externalAt = 0;
let hkRows = null; // last housekeep_scan rows (with conns re-attached)
let hkScan = null; // what that sweep covered: { repos, hosts, errors }
let drawerEl = null; // the open housekeeping drawer, if any
let overlayClose = null; // the open details overlay's close fn, if any

/// Is the fleet pane on screen? The body flag main.js paints for every panel
/// — this module no longer has an open/closed state of its own.
export const fleetOpen = () => document.body?.dataset?.fleet === "on";

/// Test hook: back to a cold module (data and caches, not the built pane).
export function _resetForTest() {
  fleet = { hosts: [], agents: [] };
  query = "";
  chip = "all";
  view = null;
  clearArmed = false;
  footprints.clear();
  changedAt.clear();
  trees.clear();
  usageAt = 0;
  bellStates = null;
  externalRows = [];
  externalAt = 0;
  hkRows = null;
  hkScan = null;
  closeHousekeeping();
  overlayClose?.();
  overlayClose = null;
  if (filterInput) filterInput.value = "";
}

// --- the ellipsis (More…) menu ----------------------------------------------
// Panel switching and the app actions fold in here per shell.html: a panels
// section (Terminal ⌘1 / Editor ⌘2 / Fleet ⌘3) and an app section (Settings…
// ⌘, / About term.hut). The model is pure — the coordinator (or a test) can
// render its own surface from it — and this module also ships the default
// popover renderer for the titlebar button.
//
// The fleet has one row, not two: it is a panel now, so a separate "Fleet
// dashboard ⌘⇧D" row would be the same panel listed twice. ⌘⇧D still works
// and the cheat sheet still documents it.

/// Which panels are on screen right now, straight from the body flags
/// main.js paints. Injectable for tests and for callers with their own state.
export function panelStates() {
  const ds = document.body?.dataset ?? {};
  return {
    terminal: ds.terminal === "on",
    editor: ds.editor === "on",
    fleet: ds.fleet === "on",
    // Settings ▸ Experiments, mirrored onto <body> by main.js. Read here rather
    // than from settings.js so moreMenuModel stays a pure function of the state
    // handed to it. Absent means on: a caller supplying its own state (a test,
    // or a surface with no body flags) gets the full menu, and only an explicit
    // "off" removes the row.
    fleetEnabled: ds.expFleet !== "off",
  };
}

/// The menu as data: sections of { label, kbd?, action, checked? }.
export function moreMenuModel(state = panelStates()) {
  return [
    {
      title: "panels",
      items: [
        { label: "Terminal", kbd: "⌘1", action: "panel:terminal", checked: !!state.terminal },
        { label: "Editor", kbd: "⌘2", action: "panel:editor", checked: !!state.editor },
        // The fleet is an experiment (Settings ▸ Experiments): with it off the
        // row goes, rather than staying as a control that does nothing. ⌘3 is
        // inert in the same state — main.js paintPanel refuses the panel — so a
        // listed row would be the menu promising what the key won't do.
        ...(state.fleetEnabled === false
          ? []
          : [{ label: "Fleet", kbd: "⌘3", action: "panel:fleet", checked: !!state.fleet }]),
      ],
    },
    {
      title: "app",
      items: [
        { label: "Settings…", kbd: "⌘,", action: "settings" },
        { label: "About term.hut", action: "about" },
      ],
    },
  ];
}

/// Run one menu action. A panel row is a toggle, because it is drawn as one:
/// the model puts a ✓ on every panel that's open, and a checked row that only
/// ever opens is a control that lies about itself. So it rides "toggle-panel"
/// (main.js listens, same event as ⌘⇧D and the titlebar's fleet button) rather
/// than the tree's open-only "show-panel". Settings rides the titlebar gear so
/// the modal keeps its one entry point.
export function runMenuAction(action) {
  if (action.startsWith("panel:")) {
    window.dispatchEvent(new CustomEvent("toggle-panel", { detail: action.slice(6) }));
    return;
  }
  if (action === "settings") {
    const btn = document.getElementById("settings-btn");
    if (btn) btn.click();
    else toast("settings are unavailable here", "info");
    return;
  }
  if (action === "about") {
    const v = window.__TAURI__?.app?.getVersion?.();
    Promise.resolve(v)
      .then((ver) => toast(ver ? `term.hut ${ver}` : "term.hut", "info"))
      .catch(() => toast("term.hut", "info"));
  }
}

let menuEl = null; // non-null exactly while the More… menu is open

export function closeMoreMenu() {
  menuEl?.remove();
  menuEl = null;
}

/// Build the popover from the model. Pure DOM — positioning and dismissal
/// belong to toggleMoreMenu.
export function renderMoreMenu(model = moreMenuModel(), onAction = runMenuAction) {
  const pop = div("pop dash-menu");
  for (const sect of model) {
    pop.appendChild(div("pop-sect", sect.title));
    for (const it of sect.items) {
      const row = div("pop-row");
      row.appendChild(el("span", "lbl", it.label));
      if (it.checked) row.appendChild(el("span", "ck", "✓"));
      if (it.kbd) row.appendChild(el("kbd", null, it.kbd));
      row.addEventListener("click", () => {
        closeMoreMenu();
        onAction(it.action);
      });
      pop.appendChild(row);
    }
  }
  return pop;
}

/// Toggle the menu under its titlebar button (right-aligned, the bell-menu
/// convention). A click anywhere else closes it.
export function toggleMoreMenu(anchorBtn) {
  if (menuEl) {
    closeMoreMenu();
    return;
  }
  ensureStyles();
  menuEl = renderMoreMenu();
  document.body.appendChild(menuEl);
  const r = anchorBtn?.getBoundingClientRect?.();
  if (r) {
    const mw = menuEl.getBoundingClientRect?.()?.width || 220;
    menuEl.style.left = Math.max(6, Math.min(r.right - mw, window.innerWidth - mw - 6)) + "px";
    menuEl.style.top = r.bottom + 6 + "px";
  }
  const dismiss = (e) => {
    if (anchorBtn && (e.target === anchorBtn || anchorBtn.contains?.(e.target))) return;
    if (menuEl && !menuEl.contains?.(e.target)) closeMoreMenu();
    if (!menuEl) window.removeEventListener("mousedown", dismiss, true);
  };
  window.addEventListener("mousedown", dismiss, true);
}

// --- pure toolbar helpers ----------------------------------------------------

/// The bare host name for a fleet entry: null for local, "deck.local" for
/// `ssh deck.local`, a peer by its display name.
export function hostName(a) {
  if (!a || a.hostKind === "local" || !a.host) return null;
  return a.host.startsWith("ssh ") ? a.host.slice(4) : a.host;
}

/// The state chips with their live counts (06-dashboard.html: `all 7 ·
/// needs you 2 · working 2 · finished 1`, plus 09's `uncommitted` chip fed
/// by housekeeping's dirty detection).
export function chipModel(agents, uncommittedIds = new Set()) {
  const n = (f) => agents.filter(f).length;
  return [
    { id: "all", label: "all", count: agents.length },
    { id: "needs", label: "needs you", count: n((a) => a.state === "waiting-on-you") },
    { id: "working", label: "working", count: n((a) => a.state === "working") },
    { id: "finished", label: "finished", count: n((a) => a.state === "finished") },
    { id: "uncommitted", label: "uncommitted", count: n((a) => uncommittedIds.has(a.id)) },
  ];
}

/// Filter the fleet by the active chip.
export function applyChip(agents, chipId, uncommittedIds = new Set()) {
  switch (chipId) {
    case "needs": return agents.filter((a) => a.state === "waiting-on-you");
    case "working": return agents.filter((a) => a.state === "working");
    case "finished": return agents.filter((a) => a.state === "finished");
    case "uncommitted": return agents.filter((a) => uncommittedIds.has(a.id));
    default: return agents;
  }
}

/// The persisted grid/list choice ("grid" until someone picks list).
export function viewPref(state = getUiState()) {
  return state?.dashView === "list" ? "list" : "grid";
}

/// Reset phrasing for the account-ring tooltips, the mockup's three shapes:
/// "34m", "1h 12m", and "Thu 9am" beyond two days out.
export function fmtReset(iso, nowMs = Date.now()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const mins = Math.round((t - nowMs) / 60000);
  if (mins <= 0) return "now";
  if (mins < 60) return `${mins}m`;
  if (mins < 48 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = new Date(t);
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  const h12 = d.getHours() % 12 || 12;
  const mm = d.getMinutes();
  return `${wd} ${h12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${d.getHours() < 12 ? "am" : "pm"}`;
}

/// Account-ring tooltip: `account 5h window · 34% · resets 1h 12m`. Failures
/// of the undocumented usage endpoint read as "no data", never as an error
/// (the usage.js posture).
export function accountTip(kind, w, nowMs = Date.now()) {
  const base = kind === "wk" ? "account weekly" : "account 5h window";
  const p = w?.percent;
  if (typeof p !== "number" || !Number.isFinite(p)) return `${base} · no data`;
  const pct = Math.round(Math.max(0, Math.min(100, p)));
  const reset = fmtReset(w.resetsAt, nowMs);
  return `${base} · ${pct}%` + (reset ? ` · resets ${reset}` : "");
}

/// The repos worth sweeping for the broom, derived from the fleet itself:
/// one target per host+repo an agent lives in (the footprint's worktree
/// repo when known — the agent cwd IS the worktree, not the repo — else the
/// cwd). Peer hosts are skipped: housekeep_scan speaks Option<SshConn>, and
/// a peer-shaped conn is not one; stale hosts are skipped as unreachable.
export function scanTargets(agents, fpLookup = fpOf) {
  const out = new Map();
  for (const a of agents ?? []) {
    const cwd = a.meta?.cwd;
    if (!cwd || a.hostKind === "peer" || a.stale) continue;
    const repo = fpLookup(a)?.worktree?.repo ?? cwd;
    const host = hostName(a);
    const key = `${host ?? ""}|${repo}`;
    if (!out.has(key)) out.set(key, { repo, host, conn: a.conn ?? null });
  }
  return [...out.values()];
}

// --- fleet entry → card record -----------------------------------------------

/// The display label, the palette's rule: meta label, else the cwd's last
/// segment, else the id.
export function agentLabel(a) {
  const cwd = a.meta?.cwd ?? "";
  return a.meta?.label || tildify(cwd).split("/").pop() || a.id || "";
}

/// The flat sort (06-dashboard.html): needs-you first — longest-stalled at
/// the top, that is what most needs a human — then everyone else by recency.
export function sortFleet(agents) {
  const needs = (a) => (a.state === "waiting-on-you" ? 1 : 0);
  return [...agents].sort((x, y) => {
    const n = needs(y) - needs(x);
    if (n) return n;
    if (needs(x)) return (x.mtime ?? 0) - (y.mtime ?? 0);
    return (y.mtime ?? 0) - (x.mtime ?? 0);
  });
}

/// The card face a wire entry wears: fleet.rs's `waiting-on-you` splits by
/// its detail's reason, every other state passes through. Shared by the card
/// record and the bell, which must agree about what a transition even is.
export function cardState(a) {
  if (a?.state !== "waiting-on-you") return a?.state;
  return a.stateDetail?.reason === "question" ? "needs-question" : "needs-permission";
}

/// One fleet_list entry as the agent record agentCard.js renders — the wire
/// states (fleet.rs derive_state) split into the card's six faces, the host
/// tag reduced to the bare name the remote glyph's tooltip wants, and the
/// worktree footprint folded in as the diff chip. `_fleet` keeps the raw
/// entry so the verbs can reach id + verbatim conn.
///
/// `runtime` and `capabilities` ride through verbatim: this is the one place
/// a wire entry becomes a card record, so a field dropped here is a field the
/// card can never see. Both are passed on exactly as the adapter stamped them
/// — including their absence, which agentCard.js reads as Claude Code.
export function toCardRecord(a, opts = {}) {
  const now = opts.now ?? Date.now();
  const d = a.stateDetail ?? {};
  const rec = {
    id: a.id,
    label: agentLabel(a),
    host: hostName(a),
    cwd: tildify(a.meta?.cwd ?? ""),
    state: a.state,
    time: fleetTime(a.mtime, now),
    runtime: a.runtime || undefined,
    capabilities: a.capabilities || undefined,
    resumeCommand: a.resumeCommand || undefined,
    readOnly: a.readOnly || undefined,
    external: a.external || undefined,
    note: a.note || undefined,
    model: a.meta?.model || undefined,
    permissionMode: a.meta?.permission_mode || undefined,
    agentDir: `~/.term-hut/agents/${a.id}`,
    stale: !!a.stale,
    // The recent tool calls fleet_list reads out of the same out.ndjson tail
    // it derives the state from — the card's activity window, no attach.
    tail: Array.isArray(a.toolTail) ? a.toolTail : [],
    _fleet: a,
  };
  if (a.meta?.started_by) rec.started = { by: `started by ${a.meta.started_by}` };
  switch (a.state) {
    case "waiting-on-you":
      rec.state = cardState(a);
      if (rec.state === "needs-question") rec.question = { text: d.question ?? "" };
      else rec.ask = { tool: d.tool ?? "Tool", command: d.command ?? null };
      break;
    case "finished":
      rec.summary = { text: d.summary ?? "" };
      break;
    case "error":
      rec.error = { say: "stopped on an error", stderr: d.message ?? "" };
      break;
    case "exited":
      rec.exited = {
        sub: a.lastHeartbeat ? `last heartbeat ${fleetTime(a.lastHeartbeat, now)}` : "",
      };
      break;
  }
  const fp = opts.footprint;
  if (fp?.exists && (fp.dirty || (fp.added ?? 0) > 0 || (fp.deleted ?? 0) > 0)) {
    rec.diffstat = { add: fp.added ?? 0, del: fp.deleted ?? 0 };
  }
  return rec;
}

// --- the bell ---------------------------------------------------------------
// The titlebar bell's source is this poll: every agent on every known host
// feeds it, on one rule: a card
// ENTERING a state that wants a human rings once, on the transition, not on
// every tick that finds it still there.
//
// The delivery is a `fleet-notify` window event that titlebar.js listens for
// (its `agents-blocked` precedent) rather than an import: titlebar.js pulls
// in terminals.js, quickopen.js and menu.js, and this module has to keep
// running under bun's document stub. Bell only, no OS banner — unattended
// agents already get one from announce.rs (unattended.js), and a second one
// for the same completion is noise.
//
// The limit worth stating: the poll runs only while the fleet is on screen,
// so an interactive agent that finishes while the fleet is closed rings
// nothing. Unattended agents are unaffected — announce://event is not this
// poll — and phase 3 (the fleet becoming a panel) narrows the rest.

/// The states worth a notice: something is waiting on the user, or the run
/// is over. `working` and `exited` never ring — nothing there is news a
/// person has to act on.
export const BELL_STATES = ["needs-permission", "needs-question", "error", "finished"];

/// What one entering agent says on the bell.
function bellNotice(a, state) {
  const label = agentLabel(a);
  const d = a.stateDetail ?? {};
  switch (state) {
    case "needs-permission":
      return {
        title: `${label} needs permission`,
        body: d.command ? `${d.tool ?? "Tool"} wants to run ${d.command}`
                        : `${d.tool ?? "Tool"} is waiting for permission`,
      };
    case "needs-question":
      return { title: `${label} has a question`, body: d.question ?? "" };
    case "error":
      return { title: `${label} stopped on an error`, body: d.message ?? "" };
    default:
      return { title: `${label} finished`, body: d.summary ?? "" };
  }
}

/// The notices this tick earns, plus the state map the next tick compares
/// against. Pure — `prev` null means "first look", which seeds silently.
///
/// An agent id we have never seen also seeds silently, for the same reason:
/// a host coming back online hands us a pile of agents whose states are
/// hours old, and a bell that rings for them is a bell about our own
/// reconnect. Only a state we watched change is news.
///
/// The two waiting-on-you notices are gated on the runtime's capability. A
/// runtime that can't be asked for permission never emits the state at all
/// (adapters/generic.rs), so this is a belt — but it is the same belt the
/// card wears, and the two must not disagree about what is answerable.
///
/// The terminal states are skipped for LOCAL agents, because announce.rs
/// already watches the local agents dir and reports every run that ends
/// (kind "finished", `isError` and all) — with a richer bell row, and
/// without needing the fleet to be on screen. Remote hosts are outside that
/// watcher entirely, so their endings ring from here or from nowhere.
export function fleetBellEvents(prev, agents) {
  const states = new Map();
  const notices = [];
  for (const a of agents ?? []) {
    if (!a?.id) continue;
    const state = cardState(a);
    states.set(a.id, state);
    if (!prev || !prev.has(a.id) || prev.get(a.id) === state) continue;
    if (!BELL_STATES.includes(state)) continue;
    const c = caps(a);
    if (state === "needs-permission" && !c.answerPermission) continue;
    if (state === "needs-question" && !c.reply) continue;
    if ((state === "finished" || state === "error") && a.hostKind === "local") continue;
    notices.push({ id: a.id, state, ...bellNotice(a, state) });
  }
  return { notices, states };
}

/// Ring for whatever this tick turned up. Clicking a notice opens that
/// agent's details overlay — the card is where the answer lives.
///
/// The tick also republishes the blocked count, which numbers the bell and the
/// dock icon (titlebar.js). It is a level, not an edge, so it is sent every
/// tick rather than only on the transitions the notices ride: an agent that
/// was already waiting when the poll started never crossed one.
function ringBell(agents) {
  const { notices, states } = fleetBellEvents(bellStates, agents);
  bellStates = states;
  if (typeof CustomEvent !== "function") return notices;
  const blocked = [...states.values()]
    .filter((st) => st === "needs-permission" || st === "needs-question").length;
  window.dispatchEvent(new CustomEvent("agents-blocked", { detail: blocked }));
  for (const n of notices) {
    window.dispatchEvent(new CustomEvent("fleet-notify", {
      detail: { ...n, onClick: () => openDetailsById(n.id) },
    }));
  }
  return notices;
}

/// Bring the fleet up on the agent a notice named, if it is still there.
function openDetailsById(id) {
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "fleet" }));
  const a = (fleet.agents ?? []).find((x) => x.id === id);
  if (a) onAction("details", toCardRecord(a, { footprint: fpOf(a) }));
}

// --- enrichment: footprints, usage, the broom scan ---------------------------

const fpKeyOf = (a) => `${a.hostKey ?? ""}|${a.meta?.cwd ?? ""}`;

function fpOf(a) {
  return footprints.get(fpKeyOf(a))?.fp ?? null;
}

/// Refresh one agent's worktree footprint if its cache entry is stale. The
/// claim is written before the await so a burst of ticks can't stack calls.
async function ensureFootprint(a, now) {
  const cwd = a.meta?.cwd;
  if (!cwd || a.hostKind === "peer" || a.stale) return;
  const key = fpKeyOf(a);
  const hit = footprints.get(key);
  if (hit && now - hit.at < FOOTPRINT_TTL) return;
  footprints.set(key, { at: now, fp: hit?.fp ?? null });
  const args = { cwd };
  if (a.conn) args.conn = a.conn;
  const fp = await call("housekeep_footprint", args).catch(() => null);
  const cur = footprints.get(key);
  if (cur && fp) cur.fp = fp;
}

// --- the diff inbox's feed ---------------------------------------------------
// One `git status --porcelain` per (host, cwd) on the footprint cadence, handed
// to diffInboxPanel.js. Deliberately keyed on the DIRECTORY, not the agent:
// several agents can share a worktree and the answer is the same for all of
// them, so the poll pays for it once. Peers and stale hosts are skipped for the
// same reason the footprints skip them — the call is a round trip to a machine
// we currently cannot reach.
const changedAt = new Map(); // hostKey|cwd -> unix ms of the last read

async function ensureChangedFiles(a, now) {
  const cwd = a.meta?.cwd;
  if (!cwd || a.hostKind === "peer" || a.stale) return;
  const key = fpKeyOf(a);
  const at = changedAt.get(key) ?? 0;
  // Claim before the await, so a burst of ticks can't stack calls; agents
  // sharing a cwd fall through on the same claim and are fed the same answer
  // by the tick that made it.
  if (now - at < FOOTPRINT_TTL) return;
  changedAt.set(key, now);
  const args = { path: cwd };
  if (a.conn) args.conn = a.conn;
  // A cwd that is not a repo (or a repo we cannot read) errors. That is not an
  // empty inbox — it is no answer — so the agent's last known list stands
  // rather than being cleared out from under a reader.
  const entries = await call("git_changed_files", args).catch(() => null);
  if (!entries) return;
  for (const b of fleet.agents ?? []) {
    if (fpKeyOf(b) !== key) continue;
    noteAgentEdits(
      { id: b.id, label: agentLabel(b), cwd, conn: b.conn ?? null, hostKey: b.hostKey ?? "local" },
      entries
    );
  }
}

function uncommittedIds(agents) {
  return new Set(agents.filter((a) => isUncommitted(fpOf(a))).map((a) => a.id));
}

function treeOf(a) {
  return trees.get(a.id)?.tree ?? null;
}

/// Refresh one agent's session tree when its stream moved (mtime is the
/// stream's own clock, so an idle agent costs nothing per tick). Peers are
/// skipped for the same Option<SshConn> reason as the footprints.
async function ensureTree(a, _now) {
  if (a.hostKind === "peer" || a.stale) return;
  const hit = trees.get(a.id);
  if (hit && hit.mtime === a.mtime) return;
  trees.set(a.id, { mtime: a.mtime, tree: hit?.tree ?? null });
  const args = { agentId: a.id, label: agentLabel(a), live: !a.processGone };
  if (a.conn) args.conn = a.conn;
  const tree = await call("housekeep_session_tree", args).catch(() => null);
  const cur = trees.get(a.id);
  if (cur && tree) cur.tree = tree;
}

/// The CLI's own registry, for sessions term.hut didn't spawn. Local-host
/// only: the registry rows carry no host tag, so a remote
/// row would be indistinguishable from a local one here. 2.1.237 registries
/// add `status`/`state` per row, which is what makes these rows worth a
/// place on a dashboard — "exists" alone was drawer material. Err (CLI
/// predates the registry) keeps the last good rows; an empty answer clears.
async function maybeExternal() {
  const now = Date.now();
  if (now - externalAt < EXTERNAL_MS) return;
  externalAt = now;
  const registry = await call("claude_agents_registry", { conn: null }).catch(() => null);
  if (registry == null) return;
  const local = (fleet.agents ?? []).filter((a) => !hostName(a));
  externalRows = externalSessions(registry, {
    sessionIds: local.map((a) => a.meta?.session_id),
    pids: local.map((a) => a.pid),
  });
  render();
}

// --- sessions term.hut only watches ------------------------------------------
// A TUI session a user started in a terminal tab is exactly what the fleet
// should show: it is an agent working in a directory on this machine, and the
// only thing that makes it different from the rows beside it is that term.hut
// did not spawn it and cannot speak to it. So it becomes a fleet row rather
// than a strip underneath one — a second list beside the first is not how you
// read a fleet.
//
// The honesty is kept in three places: the row is `readOnly` (no verb here
// acts on an agent dir, because there isn't one), its capabilities are all
// false (we are not attached and cannot answer anything), and it carries no
// host tag — the registry is read on this machine only, so a remote row would
// be indistinguishable from a local one.

/// Registry rows as fleet-shaped entries. The `ext:` id prefix cannot collide
/// with an agent dir's, `startedAt` is epoch millis where the fleet's mtime is
/// seconds, and the state is only ever `working`: the registry says whether a
/// process exists and whether it is mid-turn, never that a run ended. What it
/// does say lands in `note`, which is the row's only line — there is no tool
/// tail to read without attaching.
export function externalEntries(rows, opts = {}) {
  const now = opts.now ?? Date.now();
  return (rows ?? []).map((r) => {
    const st = externalStateMeta(r);
    // startedAt is epoch millis; fleetTime reads seconds against a millis now.
    const age = r.startedAt ? fleetTime(Math.floor(r.startedAt / 1000), now) : "";
    const started = age ? (age === "now" ? "just started" : `started ${age} ago`) : "";
    return {
      id: `ext:${r.sessionId || r.pid || ""}`,
      state: "working",
      // `idle` is a real word the registry says and the six card states have
      // no face for. The badge means alive, which is true; the note carries
      // the distinction rather than inventing a seventh state for it.
      note: [st.word, started].filter(Boolean).join(" · "),
      runtime: "claude",
      capabilities: { answerPermission: false, reply: false, usage: false, toolTail: false },
      readOnly: true,
      external: r.kind === "background" ? "background" : "external",
      host: "this mac",
      hostKind: "local",
      hostKey: "local",
      conn: null,
      stale: false,
      processGone: false,
      pid: r.pid,
      mtime: r.startedAt ? Math.floor(r.startedAt / 1000) : 0,
      stateDetail: null,
      meta: {
        label: r.name || r.sessionId || String(r.pid ?? "?"),
        cwd: r.cwd ?? "",
        session_id: r.sessionId,
      },
    };
  });
}

/// Every row the fleet shows: the agent dirs, plus the sessions it only
/// watches. Enrichment (footprints, session trees, the broom, clearing) runs
/// over `fleet.agents` alone — none of it has anything to read for a row with
/// no agent dir behind it.
function allEntries() {
  return [...(fleet.agents ?? []), ...externalEntries(externalRows)];
}

async function maybeUsage() {
  if (Date.now() - usageAt < USAGE_MS) return;
  usageAt = Date.now();
  const u = await call("usage_fetch", {}).catch(() => null);
  paintRings(u);
}

function paintRings(u) {
  if (!ringEls) return;
  for (const [kind, key] of [["5h", "fiveHour"], ["wk", "week"]]) {
    const m = ringEls[kind];
    const w = u?.[key];
    m.setAttribute("data-tip", accountTip(kind, w));
    const p = typeof w?.percent === "number" && Number.isFinite(w.percent)
      ? Math.round(Math.max(0, Math.min(100, w.percent))) : 0;
    m.querySelector(".ring")?.style.setProperty("--p", String(p));
  }
}

/// Sweep the fleet's repos for leftovers and repaint the broom badge. Rows
/// get their host's conn re-attached (housekeep_scan reports only the host
/// label), which removal and review need back.
async function scanLeftovers() {
  const targets = scanTargets(fleet.agents ?? []);
  // A call that throws failed every target, not one of them: one error row per
  // repo, each naming its own repo. Anything less and hkScan.repos counts
  // sweeps that never happened, and the drawer says "swept 3 repos · no
  // leftovers" over three exceptions.
  const res = targets.length
    ? await call("housekeep_scan", { targets, excludePaths: livePaths() }).catch((e) => ({
        rows: [],
        errors: targets.map((t) => ({ repo: t.repo, host: t.host ?? null, error: String(e) })),
      }))
    : { rows: [], errors: [] };
  hkRows = res?.rows ?? [];
  // What the sweep covered, so an empty result can describe itself instead
  // of rendering as a blank box.
  hkScan = {
    repos: targets.length,
    hosts: new Set(targets.map((t) => t.host ?? "")).size,
    errors: res?.errors ?? [],
  };
  const connOf = new Map(targets.map((t) => [t.host ?? "", t.conn]));
  for (const r of hkRows) r.conn = connOf.get(r.host ?? "") ?? null;
  paintBroom();
}

/// The worktrees of agents that are still alive, keyed by the host they are
/// alive ON ("" = local, scanTargets' own key): a running agent's tree is its
/// workspace, not a leftover, and the scan takes the exclusions from the only
/// side that knows liveness.
///
/// Keyed rather than flat because paths repeat across machines. One person
/// with the same layout on two hosts has ~/code/x/.claude/worktrees/fix-y on
/// both, and a flat list handed to every target would let a live agent here
/// hide a real leftover there.
export function livePathsByHost(agents) {
  const by = {};
  for (const a of agents ?? []) {
    if (a.processGone || a.stale || !a.meta?.cwd) continue;
    const key = hostName(a) ?? "";
    (by[key] ??= []).push(a.meta.cwd);
  }
  return by;
}

const livePaths = () => livePathsByHost(fleet.agents ?? []);

function paintBroom() {
  if (!broomBtn) return;
  const n = hkRows?.length ?? 0;
  broomBtn.setAttribute("title", broomTip(hkRows ?? []));
  broomBadge.hidden = n === 0;
  broomBadge.textContent = n ? String(n) : "";
}

// --- the housekeeping drawer -------------------------------------------------

function closeHousekeeping() {
  if (!drawerEl) return;
  document.removeEventListener("keydown", onDrawerKey, true);
  drawerEl.remove();
  drawerEl = null;
}

function onDrawerKey(e) {
  if (e.key !== "Escape") return;
  e.preventDefault?.();
  e.stopPropagation?.();
  closeHousekeeping();
}

/// The broom's drawer over the pane: every leftover worktree and branch,
/// housekeeping.js's renderDrawer skinned by the .hk styles index.html
/// already carries. Opening rescans, so the drawer never shows a stale sweep.
export async function openHousekeeping() {
  ensurePane();
  closeHousekeeping();
  await scanLeftovers();
  const { el: drawer } = renderDrawer(hkRows ?? [], {
    autoClean: { enabled: settings().hkAutoClean, days: settings().hkAutoCleanDays },
    scan: hkScan ?? {},
    errors: hkScan?.errors ?? [],
    onClose: closeHousekeeping,
    // TODO(E9): a per-row review surface (open the leftover worktree in a
    // workspace) needs an anchor hand-off that has no event contract yet.
    onReview: (row) => toast(`review ${row.path ?? row.branch} in its project`, "info"),
    // TODO(E9): PR creation has no backend command yet.
    onMakePr: () => toast("make PR isn't wired yet", "info"),
    onRemove: async (rows) => {
      const items = rows.map((r) => ({
        kind: r.kind,
        repo: r.repo,
        path: r.path ?? null,
        branch: r.branch ?? null,
        conn: r.conn ?? null,
      }));
      const res = await call("housekeep_remove", { items }).catch((e) => {
        toast(String(e), "err");
        return null;
      });
      const failed = Array.isArray(res) ? res.filter((r) => !r.ok) : [];
      for (const f of failed) toast(`${f.path ?? f.branch}: ${f.error}`, "err");
      footprints.clear(); // removed trees change the dirty chips too
      await openHousekeeping(); // rescan + re-render the drawer
      refreshDashboard();
    },
  });
  drawerEl = drawer;
  pane.appendChild(drawer);
  document.addEventListener("keydown", onDrawerKey, true);
}

// --- the new-agent hand-off --------------------------------------------------

/// Dispatch the `new-agent-open` contract (E10's dialog listens and
/// preventDefault()s once it exists). Unhandled, it says so instead of
/// silently doing nothing.
export function openNewAgent(detail = {}) {
  const ev = new CustomEvent("new-agent-open", { detail, cancelable: true });
  const unhandled = window.dispatchEvent(ev);
  if (unhandled) toast(NEW_AGENT_TOAST, "info");
}

// --- the pane ----------------------------------------------------------------

function footRow() {
  const foot = div("dash-foot");
  for (const [k, label] of FOOT_HINTS) {
    const s = el("span");
    s.appendChild(el("b", null, k));
    s.append(` ${label}`);
    foot.appendChild(s);
  }
  const note = el("span", "df-note");
  note.append(FOOT_NOTE_PRE);
  note.appendChild(el("b", null, FOOT_NOTE_PATH));
  note.append(FOOT_NOTE_POST);
  foot.appendChild(note);
  return foot;
}

/// Find or create the pane mount, and build the .dash scaffolding into it
/// once. index.html's coordinator-applied `<section id="fleet-pane">` wins
/// when present; without it the section is created next to the other panes so
/// the module works before integration (and under tests).
function ensurePane() {
  if (pane) return pane;
  ensureStyles();
  pane = document.getElementById("fleet-pane");
  if (!pane) {
    pane = document.createElement("section");
    pane.id = "fleet-pane";
    pane.setAttribute("aria-label", "Fleet");
    (document.getElementById("panes") ?? document.body).appendChild(pane);
  }
  const dash = div("dash");
  dash.appendChild(buildBar());
  const scroll = div("dash-scroll");
  contentEl = div("dash-grid");
  scroll.appendChild(contentEl);
  dash.appendChild(scroll);
  dash.appendChild(footRow());
  pane.appendChild(dash);
  return pane;
}

// Icon-only toolbar marks, straight from the mockup (safe static markup, set
// via innerHTML — the dom.js CHECK_SVG precedent).
const SVG15 =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" ' +
  'stroke-linecap="round" stroke-linejoin="round">';
// The pane-close X wears the other headers' stroke weight, not the toolbar's.
const SVG_ATTRS2 =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round">';
const CLOSE_SVG =
  SVG_ATTRS2 + '<path d="M18 6l-12 12"/><path d="M6 6l12 12"/></svg>';
const SEARCH_SVG =
  SVG15 + '<path d="M10 10m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0"/><path d="M21 21l-6 -6"/></svg>';
const GRID_SVG =
  SVG15 + '<path d="M4 4h6v6H4z"/><path d="M14 4h6v6h-6z"/><path d="M4 14h6v6H4z"/>' +
  '<path d="M14 14h6v6h-6z"/></svg>';
const LIST_SVG = SVG15 + '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/></svg>';
const BROOM_SVG =
  SVG15 + '<path d="M19 3l-8.5 8.5"/><path d="M10 11l3 3"/>' +
  '<path d="M5 21c3.5 -1 5.5 -3 6.5 -6l-3 -3c-3 1 -5 3 -6 6.5z"/></svg>';
// A file with a pencil — the diff inbox's toggle.
const INBOX_SVG =
  SVG15 + '<path d="M14 3v4a1 1 0 0 0 1 1h4"/>' +
  '<path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z"/>' +
  '<path d="M9 15l3 0"/><path d="M9 11l6 0"/></svg>';

export const currentView = () => view ?? (view = viewPref());

function setView(v) {
  if (v !== "grid" && v !== "list") return;
  view = v;
  saveUiState({ dashView: v });
  paintViewButtons();
  render();
}

function paintViewButtons() {
  gridBtn?.classList.toggle("active", currentView() === "grid");
  listBtn?.classList.toggle("active", currentView() === "list");
}

/// One toolbar icon button. `onClick` is optional — the diff inbox's toggle
/// arrives here bare and has its own handler bound by the module that owns it.
function dtool(title, svg, onClick) {
  const b = el("button", "dtool");
  b.setAttribute("title", title);
  b.innerHTML = svg;
  if (onClick) {
    b.addEventListener("click", (e) => {
      e.stopPropagation?.();
      onClick();
    });
  }
  return b;
}

function meterEl(kind) {
  const m = el("span", "m tip tb");
  m.setAttribute("data-tip", accountTip(kind, null));
  const ring = el("span", "ring");
  ring.style.setProperty("--p", "0");
  m.appendChild(ring);
  m.appendChild(el("span", "ml", kind));
  return m;
}

/// The toolbar (06-dashboard.html): filter · state chips · account rings ·
/// grid/list toggle · broom · the accent new-agent CTA.
function buildBar() {
  const bar = div("dash-bar");

  const wrap = div("dash-filter");
  const icon = el("span", "df-icon");
  icon.innerHTML = SEARCH_SVG;
  filterInput = document.createElement("input");
  filterInput.className = "df-input";
  filterInput.type = "text";
  filterInput.spellcheck = false;
  filterInput.setAttribute("placeholder", FILTER_PLACEHOLDER);
  filterInput.addEventListener("input", () => {
    query = filterInput.value ?? "";
    render();
  });
  wrap.append(icon, filterInput);
  bar.appendChild(wrap);

  chipsEl = div("dash-chips"); // display:contents — the chips sit in the bar's flow
  bar.appendChild(chipsEl);

  const right = div("dash-right");
  // The bulk clear sits with the chips it answers to (the `finished` count),
  // not with the panel verbs: it acts on the list, not on the panel.
  clearBtn = el("button", "dash-clear");
  clearBtn.hidden = true;
  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation?.();
    onClearClick();
  });
  right.appendChild(clearBtn);
  ringEls = { "5h": meterEl("5h"), wk: meterEl("wk") };
  right.appendChild(ringEls["5h"]);
  right.appendChild(ringEls.wk);
  right.appendChild(el("span", "vsep"));
  // .dview marks the pair a narrow panel sheds first — the view is a
  // remembered preference, so losing the toggle costs nothing you can't get
  // back by widening the pane.
  gridBtn = dtool("Grid view", GRID_SVG, () => setView("grid"));
  listBtn = dtool("List view", LIST_SVG, () => setView("list"));
  gridBtn.classList.add("dview");
  listBtn.classList.add("dview");
  right.appendChild(gridBtn);
  right.appendChild(listBtn);
  broomBtn = dtool("Housekeeping", BROOM_SVG, () => {
    openHousekeeping();
  });
  broomBadge = el("span", "hk-count");
  broomBadge.hidden = true;
  broomBtn.appendChild(broomBadge);
  right.appendChild(broomBtn);
  // The diff inbox. It lives here rather than on a card because the work it
  // reviews spans agents, and because it must be reachable when the card that
  // produced the edits has already finished and been cleared.
  const inboxBtn = dtool("Uncommitted edits", INBOX_SVG);
  inboxBtn.hidden = true;
  inboxBtn.appendChild(Object.assign(el("span", "hk-count"), { hidden: true }));
  mountDiffInbox(inboxBtn);
  right.appendChild(inboxBtn);
  const newBtn = el("button", "dash-new", "new agent");
  newBtn.addEventListener("click", () => openNewAgent());
  right.appendChild(newBtn);
  // The X every other pane wears in its header. This pane has a toolbar
  // instead of a header, so it rides at the end of it — same class, same
  // data-pane contract main.js binds (and the same CSS rule hides it when
  // this is the last open panel).
  const closeBtn = el("button", "pane-btn pane-close");
  closeBtn.innerHTML = CLOSE_SVG;
  closeBtn.dataset && (closeBtn.dataset.pane = "fleet");
  closeBtn.setAttribute("title", "Close the fleet");
  closeBtn.setAttribute("aria-label", "Close the fleet");
  right.appendChild(closeBtn);
  bar.appendChild(right);

  paintViewButtons();
  return bar;
}

function paintChips(model) {
  if (!chipsEl) return;
  const btns = model.map((c) => {
    const b = el("button", "fchip" + (chip === c.id ? " active" : ""), c.label + " ");
    // Zero-count chips wear the bare label (09's `needs you`); `all` always
    // carries its count.
    if (c.count > 0 || c.id === "all") b.appendChild(el("b", null, String(c.count)));
    else b.textContent = c.label;
    b.dataset && (b.dataset.chip = c.id);
    b.addEventListener("click", () => {
      chip = chip === c.id ? "all" : c.id; // re-click returns to all
      render();
    });
    return b;
  });
  chipsEl.replaceChildren(...btns);
}

/// The agents the current filter + chip leave on screen, in render order:
/// needs-you first, then recency — the same list feeds both views.
export function visibleAgents() {
  const base = allEntries();
  const un = uncommittedIds(base);
  return sortFleet(applyChip(filterFleet(base, query), chip, un));
}

// Render the pane from current state: chips with live counts, then the
// grid/list content.
function render() {
  if (!pane) return;
  const base = allEntries();
  paintChips(chipModel(base, uncommittedIds(base)));
  const list = visibleAgents();
  paintClearButton(list);
  renderContent(list);
}

// --- the views ---------------------------------------------------------------

/// Both views, one flat sequence — no host grouping: remoteness is the dim
/// broadcast glyph agentCard.js already renders from `record.host`, and a
/// stale host's cards dim to last-known values.
function renderContent(list) {
  if (!contentEl) return;
  // Never yank a half-typed quick reply out from under the user: skip this
  // repaint while the caret sits in a reply box holding text. The next tick
  // repaints once the reply is sent or abandoned.
  const at = document.activeElement;
  if (at && at.classList?.contains?.("ac-reply") && at.value && pane.contains?.(at)) return;
  const grid = currentView() === "grid";
  contentEl.className = grid ? "dash-grid" : "dash-list";
  if (!list.length) {
    contentEl.replaceChildren(div("dash-empty", "no matching agents"));
    return;
  }
  const nodes = list.map((a) => {
    const fp = fpOf(a);
    const rec = toCardRecord(a, { footprint: fp });
    const node = grid
      ? renderAgentCard(rec, { onAction })
      : renderAgentListRow(rec, { onAction });
    if (a.stale) node.classList.add("stale");
    decorate(node, a, fp, grid);
    return node;
  });
  contentEl.replaceChildren(...nodes);
}

/// The E11 marks on top of the plain card/row: the subagent glyph by the
/// label (click → session-tree popover), the worktree glyph in the path
/// slot, and — cards only, a row has no room for the long form — the yellow
/// uncommitted chip that outlives the run.
function decorate(node, a, fp, grid) {
  const glyph = sessionGlyph(treeOf(a), (t) => openTreePop(node, t));
  if (glyph) {
    const anchor = node.querySelector(grid ? ".ac-path" : ".l-place");
    anchor?.parentNode?.insertBefore(glyph, anchor);
  }
  const wtg = renderWorktreeGlyph(fp);
  if (wtg) {
    if (grid) node.querySelector(".ac-path")?.appendChild(wtg);
    else {
      const place = node.querySelector(".l-place");
      place?.insertBefore(wtg, place.querySelector(".dir"));
    }
  }
  if (grid) {
    const chipEl = renderDirtyChip(fp);
    if (chipEl) {
      const newBtn = node.querySelector(".ac-new");
      newBtn?.parentNode?.insertBefore(chipEl, newBtn);
    }
  }
}

function closeTreePops() {
  pane?.querySelectorAll?.(".st-pop")?.forEach((p) => p.remove());
}

function openTreePop(node, tree) {
  closeTreePops();
  const pop = mountSessionTree(node, tree);
  // Clicks inside the popover must not fall through to the card's
  // click-for-details; the next click anywhere else dismisses it.
  pop.addEventListener?.("click", (e) => e.stopPropagation?.());
  document.addEventListener("mousedown", closeTreePops, { once: true, capture: true });
}

// --- the verbs ---------------------------------------------------------------
// "Open in terminal" is the one that replaces attaching: it spawns the tab the
// runtime says resumes this session. Everything else is unchanged.
// Answers ride the unattached answers.rs commands with the entry's verbatim
// conn (fleet_list's stateDetail carries no request id, so the backend's own
// pending-request re-read is the guard; an alreadyAnswered result surfaces
// as a toast). Opening an agent's work is always an explicit verb, never a
// side effect of clicking around a card.

function onAction(action, rec, value) {
  const a = rec._fleet ?? rec;
  // A session we only watch has no agent dir to act on. The card renders no
  // verb for it; this is the belt for the ones that arrive by key or event.
  if (rec.readOnly && action !== "details" && action !== "close") return;
  switch (action) {
    case "details":
      closeTreePops();
      overlayClose?.();
      overlayClose = openAgentDetails(rec, {
        onAction,
        host: pane,
        onClose: () => (overlayClose = null),
      });
      break;
    case "allow-once":
      answerPermission(a, "allow");
      break;
    case "allow-always":
      answerPermission(a, "always");
      break;
    case "deny":
      answerPermission(a, "deny");
      break;
    case "reply":
      // The list row's bare `reply` button carries no text — that face's
      // one-liner lives on the card/overlay, so open the overlay to type it.
      if (value) answerText(a, value);
      else onAction("details", rec);
      break;
    case "open-workspace":
    // TODO(E9): review-diff should land in the diff inbox once an event
    // contract for it exists; the resumed session is the review surface today.
    case "review-diff":
    // TODO(E9): try-again wants a real unattached restart verb (backend);
    // resuming the session puts a retry one keystroke away meanwhile.
    case "try-again":
    // TODO(E9): start-again means respawning a dead agent — E10's
    // `th agent run` surface; resuming shows the kept transcript meanwhile.
    case "start-again":
      openAgentWork(a, rec);
      break;
    case "open-terminal":
      openInTerminal(a, rec);
      break;
    case "new-session":
      openNewAgent({ cwd: a.meta?.cwd ?? null, host: a.host ?? null, conn: a.conn ?? null });
      break;
    case "forget":
      // For real: kill whatever is still alive and delete the agent dir. The
      // dashboard has no hide-it-here state, so a card leaves only when the
      // thing behind it is gone — on this host and on every other viewer.
      confirmForget([a], rec?.label ?? agentLabel(a));
      break;
  }
}

/// Pick an agent's session up in a real terminal — the fleet's one way into
/// an agent, and the reason nothing here ever attaches.
///
/// The command is the runtime's, stamped onto the entry by fleet.rs; nothing
/// here knows what `--resume` is. The cwd is prepended because runInNewTab
/// spawns in the *active workspace*, which is very often not this agent's —
/// a resume in the wrong directory is a worse answer than no button.
///
/// A remote agent gets the command on the clipboard instead. newTab has no
/// remote-host parameter, and the entry's conn may be a paired peer rather
/// than an ssh target, so there is no honest local tab to spawn: handing over
/// the exact line to run over there is the true version of this verb.
async function openInTerminal(a, rec) {
  const cmd = a.resumeCommand ?? rec?.resumeCommand;
  if (!cmd) return;
  const cwd = a.meta?.cwd ?? "";
  const line = cwd ? `cd ${shellQuote(cwd)} && ${cmd}` : cmd;
  const host = hostName(a);
  if (host) {
    const ok = await copyText(line);
    toast(ok ? `copied — run it on ${host}: ${line}` : `run it on ${host}: ${line}`, "info");
    return;
  }
  overlayClose?.();
  overlayClose = null;
  // An agent usually lives in a repo that isn't the one on screen, so follow
  // it: anchor its directory before the tab spawns, and the file tree, the
  // git chip and the new tab's cwd all land on the agent's work instead of on
  // whatever happened to be open. Its cwd, not the footprint's parent repo —
  // a worktree agent's edits are in the worktree, which is also exactly where
  // the resume line cd's to, so the tree and the terminal agree.
  await followRepo(cwd);
  await runTab(line);
}

/// Point the app at `dir` when it isn't already there. Local anchors only:
/// this path is never reached for a remote agent (that arm copies the command
/// instead), and anchorFolder only speaks local.
///
/// Behind the same seam as `call` and `runTab`, and for a sharper reason:
/// anchoring mutates anchors.js module state, bun's suite shares one module
/// registry across files, so a test that resumed an agent would leave a real
/// anchor behind for whatever ran next.
let anchorRepo = async (dir) => {
  const { anchorFolder, activePath } = await import("./anchors.js");
  if (activePath() === dir) return;
  await anchorFolder(dir);
};
export function _setAnchorRepoForTest(fn) {
  anchorRepo = fn;
}

/// Best effort — a repo that can't be anchored must not swallow the resume.
async function followRepo(dir) {
  if (!dir) return;
  try {
    await anchorRepo(dir);
  } catch (e) {
    // The tab still spawns and still cd's — only the tree stayed put.
    console.warn("fleet: could not anchor", dir, e);
  }
}

/// Single-quote a path for /bin/sh. Agent cwds come from meta.jsonl, not from
/// a prompt, but a path with a space in it is ordinary and one with a quote in
/// it must still not become two arguments.
export function shellQuote(s) {
  return `'${String(s ?? "").replace(/'/g, `'\''`)}'`;
}

async function answerPermission(a, decision) {
  try {
    const args = { agentId: a.id, decision };
    if (a.conn) args.conn = a.conn;
    const r = await call("agent_answer_permission", args);
    if (r?.alreadyAnswered) toast(r.message ?? "already answered", "info");
  } catch (e) {
    toast(String(e), "err");
  }
  refreshDashboard();
}

async function answerText(a, text) {
  try {
    const args = { agentId: a.id, text };
    if (a.conn) args.conn = a.conn;
    const r = await call("agent_answer_text", args);
    if (r?.alreadyAnswered) toast(r.message ?? "already answered", "info");
  } catch (e) {
    toast(String(e), "err");
  }
  refreshDashboard();
}

/// Open the agent's work where a human can act on it — the exit from a card
/// for open-workspace and the three verbs that borrow it.
///
/// The agent's own TUI is the surface, so this is "open in terminal". A
/// runtime that can't be resumed has no surface at all, and says so rather
/// than doing nothing.
function openAgentWork(a, rec) {
  if (a.resumeCommand ?? rec?.resumeCommand) return void openInTerminal(a, rec);
  toast(`${rec?.label ?? agentLabel(a)} can't be resumed from here — its dir is ${
    `~/.term-hut/agents/${a.id}`}`, "info");
}

/// The fleet entries a bulk clear would take: the finished ones the current
/// filter and chip leave on screen. Narrowing the filter narrows the blast
/// radius, which is the point — `clear` never reaches past what you can see.
export function clearableAgents(list) {
  return (list ?? []).filter((a) => a.state === "finished" && !a.external);
}

/// The bulk button's label — `clear 3 finished`, or its armed second-click
/// form. Zero clearable agents means no button at all (paintClearButton).
export function clearLabel(n, armed = false) {
  return armed ? `delete ${n} — click to confirm` : `clear ${n} finished`;
}

/// Delete agents for real, one round trip per host: agents_clear_all kills
/// whatever is alive and removes the dirs. Peer-hosted agents are skipped
/// out loud — the agent commands speak SSH conns, and a peer conn is not one
/// (the same limit the footprints and the broom already carry).
export async function forgetAgents(entries) {
  const list = (entries ?? []).filter(Boolean);
  const peers = list.filter((a) => a.hostKind === "peer");
  if (peers.length) {
    toast(`${peers.length} agent(s) on paired peers can't be cleared from here yet`, "info");
  }
  const reachable = list.filter((a) => a.hostKind !== "peer");
  if (!reachable.length) return 0;
  const byHost = new Map(); // conn identity -> { conn, ids }
  for (const a of reachable) {
    const key = JSON.stringify(a.conn ?? null);
    if (!byHost.has(key)) byHost.set(key, { conn: a.conn ?? null, ids: [] });
    byHost.get(key).ids.push(a.id);
  }
  let gone = 0;
  for (const { conn, ids } of byHost.values()) {
    try {
      await call("agents_clear_all", { agentIds: ids, conn });
      gone += ids.length;
    } catch (e) {
      toast(String(e), "err");
    }
  }
  if (gone) toast(gone === 1 ? "agent deleted" : `${gone} agents deleted`, "info");
  // The dirs are gone, so every cache keyed on them is stale. The footprint is
  // keyed on the cwd rather than the agent id, and the cwd usually outlives the
  // agent — but "usually" is not a reason to keep an entry nothing will ask
  // for again, and if the worktree went too the next agent in a recycled path
  // would read this one's diffstat.
  for (const a of reachable) {
    trees.delete(a.id);
    footprints.delete(fpKeyOf(a));
  }
  await refreshDashboard();
  return gone;
}

/// One card's delete, behind the app's confirm modal — the transcript goes
/// with the dir, and nothing here can put it back.
async function confirmForget(entries, label) {
  const ok = await confirmFn({
    title: "Delete this agent?",
    body:
      `${label} — its directory in ~/.term-hut/agents, transcript and all, ` +
      "is removed. A running agent is stopped first. This can't be undone.",
    confirmLabel: "delete",
    danger: true,
  });
  if (ok) await forgetAgents(entries);
}

/// The toolbar's bulk clear. First click arms, second deletes — a modal for
/// every stray finished run would be the thing that stops you tidying up.
function paintClearButton(list) {
  if (!clearBtn) return;
  const n = clearableAgents(list).length;
  clearBtn.hidden = n === 0;
  if (!n) {
    clearArmed = false;
    return;
  }
  clearBtn.textContent = clearLabel(n, clearArmed);
  clearBtn.classList.toggle("armed", clearArmed);
  clearBtn.setAttribute(
    "title",
    `delete ${n} finished agent(s) — their dirs in ~/.term-hut/agents go too`
  );
}

async function onClearClick() {
  const targets = clearableAgents(visibleAgents());
  if (!targets.length) return;
  if (!clearArmed) {
    clearArmed = true;
    paintClearButton(visibleAgents());
    setTimeout(() => {
      if (!clearArmed) return;
      clearArmed = false;
      paintClearButton(visibleAgents());
    }, 4000);
    return;
  }
  clearArmed = false;
  await forgetAgents(targets);
}

// --- data --------------------------------------------------------------------

/// One fleet_list round trip plus the enrichment the toolbar and cards read
/// (worktree footprints, account rings); keeps the last good answer on
/// failure. Public so verbs can force a refresh right after acting.
export async function refreshDashboard() {
  const gen = ++seq;
  maybeUsage();
  const data = await call("fleet_list", {}).catch(() => null);
  if (gen !== seq || !fleetOpen()) return;
  if (data) fleet = data;
  ringBell(fleet.agents ?? []);
  maybeExternal(); // fire-and-forget, like maybeUsage: paints its own strip
  const now = Date.now();
  // The inbox is pruned before the reads, not after: an agent that has left
  // the fleet must lose its section on the tick that notices, whatever the
  // in-flight git calls come back with.
  pruneAgentEdits((fleet.agents ?? []).map((a) => a.id));
  await Promise.all(
    (fleet.agents ?? []).flatMap((a) => [
      ensureFootprint(a, now), ensureTree(a, now), ensureChangedFiles(a, now),
    ])
  );
  if (gen !== seq || !fleetOpen()) return;
  render();
}

// --- visibility --------------------------------------------------------------
// Everything opening and closing the fleet used to do beyond making the pane
// visible — which is main.js's job now — happens here instead, hung off the
// panel becoming visible or hidden.

function paintButton(on) {
  const btn = document.getElementById("dashboard-btn");
  if (!btn) return;
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
}

/// The pane came on screen: build it if this is the first time, paint the
/// titlebar button, and start polling. Idempotent — a repeated sync must not
/// stack a second timer.
function onFleetShown() {
  ensurePane();
  paintButton(true);
  refreshDashboard().then(() => scanLeftovers().catch(() => {}));
  if (!pollTimer) pollTimer = setInterval(refreshDashboard, POLL_MS);
}

/// The pane went away. Stop the poll, orphan whatever fetch is in flight, and
/// forget the bell's baseline: whatever happened while the fleet was off
/// screen is history by the time it comes back, and history is not a
/// notification.
function onFleetHidden() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  seq++;
  bellStates = null;
  paintButton(false);
}

/// Bring this module in step with the body flag, whatever painted it. Called
/// on every panel-visibility event and once at init — main.js restores the
/// panel set during bootstrap, which is before initDashboard has a listener.
export function syncFleetPanel() {
  ensureWired(); // whoever syncs us first also wants us following from then on
  fleetOpen() ? onFleetShown() : onFleetHidden();
}

/// ⌘⇧D, the titlebar button and the More… row all land here. They are aliases
/// onto the panel, so this asks main.js to toggle it — main.js owns the flag,
/// the layout, and the rule that the last open panel never closes.
export function toggleDashboard() {
  window.dispatchEvent(new CustomEvent("toggle-panel", { detail: "fleet" }));
}

/// Move the caret into the filter box — focusPanel's fleet arm. The pane may
/// not have been built yet the first time the panel is opened.
export function focusFleetFilter() {
  ensurePane();
  filterInput?.focus?.();
}

/// Window listeners, once.
function ensureWired() {
  if (wired) return;
  wired = true;
  window.addEventListener("panel-visibility", (e) => {
    if (e.detail?.name === "fleet") syncFleetPanel();
  });
  // "Open this agent", from anywhere that names one: the bell's unattended
  // rows (unattended.js, id only) and the ⌘⇧A palette (fleetPalette.js, which
  // has the whole entry in hand). One handler because opening an agent is one
  // decision — resume its session in a terminal tab — and openInTerminal is
  // where the cwd prefix and the remote-host copy-out already live.
  //
  // An id we have never polled (a remote host, an agent announced seconds
  // ago) has no command to run, so the fleet is the honest answer: that is
  // where it will show up.
  window.addEventListener("agent-open", (e) => {
    const a = e.detail?.agent ?? (fleet.agents ?? []).find((x) => x.id === e.detail?.agentId);
    if (a?.resumeCommand) void openInTerminal(a, null);
    else window.dispatchEvent(new CustomEvent("show-panel", { detail: "fleet" }));
  });
}

/// Coordinator entry point (main.js bootstrap): wire the titlebar buttons.
/// Idempotent, and optional — ⌘⇧D self-initializes through toggleDashboard.
export function initDashboard() {
  ensureWired();
  ensureStyles(); // the titlebar buttons wear this stylesheet from launch
  const dashBtn = document.getElementById("dashboard-btn");
  dashBtn?.addEventListener("click", () => toggleDashboard());
  const moreBtn = document.getElementById("more-btn");
  moreBtn?.addEventListener("click", (e) => {
    e.stopPropagation?.();
    toggleMoreMenu(moreBtn);
  });
  // restoreLayout paints the saved panel set before this runs, so the first
  // sync is ours to make rather than an event's.
  syncFleetPanel();
}

// --- styles ------------------------------------------------------------------
// index.html is coordinator-owned, so the fleet's chrome rides along here
// (the agentContextCard.js precedent). Cards, rows, chips, rings, tooltips
// and the details overlay all come from the shipped agent-cards.css; the
// .hk drawer and .st-pop session-tree skins are already in index.html. This
// block adds the pane's contents (mockup 06/07) and the More… popover. The
// #fleet-pane box itself sits in index.html beside its three siblings — a
// panel's visibility stopped being this module's business when it stopped
// being a cover over the workspace.
const CSS = `
.dash{flex:1;display:flex;flex-direction:column;min-height:0;container-type:inline-size}
/* The bar wraps rather than overflowing: this is a panel, so its width is
   whatever the split leaves it, and an unwrapped row pushed the verbs on the
   right — the close X last of all — off the edge where nothing could reach
   them. row-gap keeps the wrapped lines from touching. */
.dash-bar{flex:none;display:flex;flex-wrap:wrap;align-items:center;
  gap:0.4375rem;row-gap:0.375rem;padding:0.625rem 0.75rem 0.5625rem}

/* toolbar: filter, state chips, then the account's windows and the panel
   verbs — right-to-left by weight (mockup 06/07/09) */
.dash-filter{display:flex;align-items:center;gap:0.4375rem;flex:0 1 15rem;min-width:8rem;
  background:var(--surface);border:1px solid var(--border);border-radius:0.4375rem;
  padding:0.25rem 0.5625rem}
.dash-filter .df-icon{display:inline-flex;flex:none;color:var(--subtext)}
.dash-filter .df-icon svg{width:0.8125rem;height:0.8125rem}
.dash-filter .df-input{flex:1;min-width:0;border:0;background:transparent;outline:none;
  font-family:inherit;font-size:0.6875rem;color:var(--text)}
.dash-filter .df-input::placeholder{color:var(--ctp-overlay1)}
.dash-chips{display:contents}
.fchip{border:1px solid var(--border);background:transparent;border-radius:999px;
  padding:0.125rem 0.625rem;font-size:0.6875rem;color:var(--subtext);white-space:nowrap;
  font-family:inherit;cursor:pointer}
.fchip b{font-weight:600;color:var(--text-alt)}
.fchip:hover{color:var(--text);background:var(--bg)}
.fchip.active{background:color-mix(in srgb,var(--accent) 18%,transparent);
  border-color:color-mix(in srgb,var(--accent) 45%,var(--border));color:var(--text)}
/* The verbs stay one unbroken cluster — they wrap as a block, never mid-way,
   so the close X never ends up orphaned on a line of its own. */
.dash-right{margin-left:auto;display:flex;flex-wrap:nowrap;align-items:center;
  gap:0.625rem}
.dash-right .vsep{width:1px;height:1rem;background:var(--border)}
/* Narrow panels shed the bar in priority order. The filter and the close X
   are never shed: one is how you find an agent in a long list, the other is
   how you put the panel away. Container queries, not media queries — the
   fleet is a pane in a split, so the viewport says nothing useful about it. */
@container (max-width: 34rem){
  .dash-right .m,.dash-right .vsep{display:none}
}
@container (max-width: 26rem){
  .dash-right .dtool.dview{display:none}
  .dash-filter{flex-basis:100%}
}
@container (max-width: 20rem){
  .dash-new{padding:0.25rem 0.5rem;font-size:0.625rem}
}
.dtool{position:relative;display:flex;align-items:center;color:var(--subtext);
  padding:0.1875rem;border-radius:0.3125rem;border:0;background:transparent;cursor:pointer}
.dtool:hover{color:var(--text)}
.dtool.active{color:var(--text)}
.dtool svg{width:0.9375rem;height:0.9375rem;display:block}
/* the display:flex above outranks the UA's [hidden] rule, so a tool that
   hides itself (the diff inbox, until there is work) needs this */
.dtool[hidden]{display:none}
.dtool .hk-count[hidden]{display:none}
.dash-clear{border:1px solid var(--border);background:transparent;border-radius:0.4375rem;
  padding:0.1875rem 0.5625rem;font-size:0.6875rem;color:var(--subtext);white-space:nowrap;
  font-family:inherit;cursor:pointer}
.dash-clear:hover{color:var(--text);border-color:var(--border-strong)}
/* armed = one more click deletes; the colour is the warning, the label says
   so in words */
.dash-clear.armed{color:var(--red);border-color:color-mix(in srgb,var(--red) 55%,var(--border));
  background:color-mix(in srgb,var(--red) 12%,transparent)}
.dash-clear[hidden]{display:none}
.dash-new{background:var(--accent);color:var(--bg);font-weight:600;border:0;cursor:pointer;
  border-radius:0.4375rem;padding:0.25rem 0.6875rem;font-size:0.6875rem;white-space:nowrap;
  font-family:inherit}
.dash-scroll{flex:1;min-height:0;overflow-y:auto;padding:0.125rem 0.75rem 0.75rem}
.dash-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(20.5rem,1fr));gap:0.625rem}
.dash-list{display:block}
.dash-empty{padding:1.5rem;font-size:0.6875rem;color:var(--subtext);text-align:center}
/* stale hosts dim to last-known values, the palette's rule */
.dash .acard.stale,.dash .lrow.stale{opacity:0.45}
/* the session-tree popover anchors to its card/row (index.html positions
   .st-pop; the .pop base visual isn't in index.html, so it rides here) */
.dash .acard,.dash .lrow{position:relative}
.dash .pop{position:absolute;background:var(--bg-alt);border:1px solid var(--border);
  border-radius:0.75rem;overflow:hidden;box-shadow:0 0.75rem 2rem hsla(240,21%,4%,0.5)}
.dash .pop-head{display:flex;align-items:baseline;gap:0.5rem;
  padding:0.625rem 0.875rem;border-bottom:1px solid var(--border)}
.dash .pop-head .t{font-weight:600;font-size:0.75rem;color:var(--text)}
.dash .pop-head .s{font-size:0.625rem;color:var(--subtext);font-family:var(--font-mono)}
.dash .pop-foot{padding:0.4375rem 0.875rem 0.625rem;border-top:1px solid var(--border);
  font-size:0.625rem;line-height:1.45;color:var(--subtext)}
.dash-foot{flex:none;display:flex;gap:1rem;padding:0.4375rem 0.875rem;
  border-top:1px solid var(--border);font-size:0.625rem;color:var(--ctp-overlay1)}
.dash-foot b{color:var(--ctp-overlay2);font-weight:500}
.dash-foot .df-note{margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* the two coordinator-added titlebar buttons (the #settings-btn recipe), so
   index.html only needs their markup */
#dashboard-btn,#more-btn{-webkit-app-region:no-drag;border:0;background:transparent;
  color:var(--subtext);padding:4px;cursor:pointer;position:relative;
  display:flex;align-items:center}
#dashboard-btn:hover,#more-btn:hover,#dashboard-btn.active{color:var(--text)}
#dashboard-btn svg,#more-btn svg{width:0.9375rem;height:0.9375rem;display:block}

/* the More… popover (shell.html's ellipsis menu) */
.dash-menu{position:fixed;z-index:40;width:13.75rem;padding-bottom:0.375rem;
  background:var(--bg-alt);border:1px solid var(--border);border-radius:0.75rem;
  overflow:hidden;box-shadow:0 0.75rem 2rem hsla(240,21%,4%,0.5)}
.dash-menu .pop-sect{display:flex;align-items:center;gap:0.375rem;
  padding:0.5625rem 0.875rem 0.125rem;font-size:0.625rem;letter-spacing:0.04em;
  text-transform:uppercase;color:var(--ctp-overlay2)}
.dash-menu .pop-row{display:flex;align-items:center;gap:0.5rem;
  padding:0.3125rem 0.625rem;margin:0 0.25rem;border-radius:0.375rem;cursor:default}
.dash-menu .pop-row:hover{background:var(--surface)}
.dash-menu .pop-row .lbl{flex:1;font-size:0.75rem;color:var(--text)}
.dash-menu .pop-row .ck{color:var(--green);font-size:0.6875rem}
.dash-menu kbd{font-family:var(--font-mono);font-size:0.625rem;
  border:1px solid var(--border);border-radius:0.25rem;padding:0 0.25rem;
  color:var(--subtext)}
`;

function ensureStyles() {
  if (document.getElementById?.("dashboard-style")) return;
  const s = document.createElement("style");
  s.id = "dashboard-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
