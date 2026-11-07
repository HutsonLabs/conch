// The Shell sessions panel: every persistent shell term.hut has running, in
// every project, on this machine and on each SSH host already reached — and
// a Stop for each. Closing the last tab (unless termCloseLastTab ends it), a
// parked project or a window only hides a shell (it lives on in
// `tmux -L hut`), so this is where one is actually ended. The
// rules are shellSessions.js's (pure, bun-tested); the list and the kill are
// shellPersist.js's (tmux_sessions / tmux_kill in shells.rs, the same
// commands `th sessions` runs).
//
// Reached from ⌘⇧U, the command palette ("Shell sessions…"), the start
// screen's shell counts and the Sessions view (its idle count, its ⋯ menu).
// Shaped like the Ports panel (portsUi.js): the .qopen shell, a column
// header, a keyboard-first list.
//
// "Stop idle" reaches whatever has been quiet for the sessionsIdleMinutes
// setting — shells at a prompt, in a tab or not, and agents whose Sessions
// card says finished or idle (staleTargets). The background cleanup
// (initSessionsPanel) stops tab-less shells at a prompt after
// sessionsAutoStopHours, when that is on.
import { invoke } from "./tauri.js";
import { activeAnchor, allAnchors, connKey, localLabel, setActiveAnchor } from "./anchors.js";
import { connLabel } from "./hostPaths.js";
import { toast, confirmDialog } from "./toast.js";
import { getSetting } from "./settings.js";
import { agentStatuses } from "./agentSessionsUi.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { holdersOn, listSessions, projectFor, shellsReady, stopSessions } from "./shellPersist.js";
import { focusShell, tmuxPanes } from "./terminals.js";
import { ensurePortsStyles } from "./portsUi.js";
import {
  autoStopTargets, groupOf, idleFor, projectStopPrompt, projectTargets, quietSpan, sessionRows,
  sessionsSummary, stalePrompt, staleTargets, stopPrompt, tildePath,
} from "./shellSessions.js";

/// Re-list while the panel is up: a shell's program changes, one exits,
/// another window opens one.
const REFRESH_MS = 4000;
/// How often the background cleanup looks, when it is on.
const SWEEP_MS = 5 * 60 * 1000;

let panelEl = null; // the overlay, while open
let listEl, footEl, idleBtn;
let rows = [];
let sel = 0;
let timer = null;
let home = null;
let loadSeq = 0;
let loaded = false;

export const sessionsPanelOpen = () => !!panelEl;

export function closeSessionsPanel() {
  if (!panelEl) return;
  document.removeEventListener("keydown", onPanelKey, true);
  clearInterval(timer);
  timer = null;
  panelEl.release?.();
  panelEl.remove();
  panelEl = null;
}

/// Open the panel (or re-focus it). Keyboard: ↑↓ pick a shell, ⏎ goes to it,
/// ⌫ stops it, ⎋ closes.
export function openSessionsPanel() {
  ensureStyles();
  if (panelEl) {
    panelEl.querySelector(".sessions-panel").focus();
    return;
  }
  const overlay = div("modal-overlay qopen-overlay sessions-overlay");
  const panel = div("qopen sessions-panel");
  panel.tabIndex = -1;
  panel.setAttribute("aria-label", "Shell sessions");
  const head = div("ports-head");
  idleBtn = mkBtn("Stop idle", "pc-btn sessions-idle", () => stopIdle());
  head.append(el("span", "ports-title", "Shell sessions"),
    el("span", "ports-sub", "every shell still running, open in a tab or not"), idleBtn);
  const cols = div("sessions-row ports-cols");
  for (const c of ["Program", "Folder", "State", "PID", ""]) cols.appendChild(el("span", null, c));
  listEl = div("ports-list sessions-list");
  listEl.setAttribute("role", "listbox");
  footEl = div("qopen-foot");
  panel.append(head, cols, listEl, footEl);
  overlay.appendChild(panel);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeSessionsPanel(); });
  document.addEventListener("keydown", onPanelKey, true);
  document.body.appendChild(overlay);
  overlay.release = asDialog(overlay, panel);
  panelEl = overlay;
  sel = 0;
  rows = [];
  loaded = false;
  render();
  panel.focus();
  load();
  timer = setInterval(load, REFRESH_MS);
}

async function load() {
  const seq = ++loadSeq;
  await shellsReady();
  home ??= await invoke("resolve_local_dir", { path: "~" }).catch(() => null);
  const hosts = await listSessions();
  if (seq !== loadSeq || !panelEl) return;
  const keep = rows[sel]?.window;
  rows = sessionRows(hosts, tmuxPanes(), connKey, (c) => (c ? connLabel(c) : localLabel()), { holders: holdersOn() });
  loaded = true;
  const at = rows.findIndex((r) => r.window === keep);
  if (at >= 0) sel = at;
  render();
}

function onPanelKey(e) {
  if (!panelEl) return;
  // A confirm on top has the keyboard.
  if (document.querySelector(".confirm-overlay")) return;
  const r = rows[sel];
  if (e.key === "Escape") closeSessionsPanel();
  else if (e.key === "ArrowDown") sel = Math.min(rows.length - 1, sel + 1);
  else if (e.key === "ArrowUp") sel = Math.max(0, sel - 1);
  else if (e.key === "Enter" && r) goTo(r);
  else if ((e.key === "Backspace" || e.key === "Delete") && r) stop([r]);
  else return;
  e.preventDefault();
  e.stopPropagation();
  render();
}

/// ⏎: the tab showing the shell, when it is in this workspace; else switch
/// to the project it belongs to, whose workspace re-attaches its panes.
function goTo(r) {
  if (r.tab?.live) {
    closeSessionsPanel();
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
    focusShell(r.tab.termId);
    return;
  }
  const anchor = allAnchors().find(
    (a) => projectFor(a) === r.project && (a.connection ? connKey(a.connection) : "") === r.hostKey,
  );
  if (!anchor) {
    toast(`No project here opens “${r.project}” — tmux -L hut attach -t ${r.project}`, "info");
    return;
  }
  closeSessionsPanel();
  setActiveAnchor(anchor.id);
}

const idleMinutes = () => Math.max(1, Number(getSetting("sessionsIdleMinutes")) || 60);
const stale = () => staleTargets(rows, { nowMs: Date.now(), minutes: idleMinutes(), agents: agentStatuses() });

/// "Stop idle": everything quiet past the threshold, asking first when a tab
/// or an agent is among them.
function stopIdle() {
  const targets = stale();
  return stop(targets, stalePrompt(targets, idleMinutes()));
}

/// Stop shells, asking first when any of them is running a program. One
/// tmux_kill per host; the list is read again afterwards rather than
/// trimmed by hand, so what is shown is what tmux says.
async function stop(targets, ask = stopPrompt(targets)) {
  if (!targets.length) return;
  if (ask && !(await confirmDialog({ ...ask, danger: true }))) {
    panelEl?.querySelector(".sessions-panel")?.focus();
    return;
  }
  const byHost = new Map();
  for (const r of targets) {
    if (!byHost.has(r.hostKey)) byHost.set(r.hostKey, { conn: r.conn, names: [] });
    byHost.get(r.hostKey).names.push(r.session);
  }
  for (const { conn, names } of byHost.values()) {
    try {
      await stopSessions(names, conn);
    } catch (e) {
      toast(`Couldn't stop ${names.length === 1 ? "the shell" : "those shells"} — ${e}`, "err");
    }
  }
  panelEl?.querySelector(".sessions-panel")?.focus();
  if (panelEl) await load();
}

/// "Stop this project's shells…" (the project chip's menu, the palette):
/// every shell of one project on its own host, after a confirm that always
/// shows. Manual only — nothing calls this on a timer or on close.
export async function stopProjectShells(anchor) {
  const project = projectFor(anchor);
  const label = baseName(anchor?.path);
  if (!project) {
    toast(`${label} has no shells to stop`, "info");
    return;
  }
  await shellsReady();
  const hostKey = anchor.connection ? connKey(anchor.connection) : "";
  const all = sessionRows(await listSessions(), tmuxPanes(), connKey, (c) => (c ? connLabel(c) : localLabel()));
  const targets = projectTargets(all, project, hostKey);
  if (!targets.length) {
    toast(`No shells running in ${label}`, "info");
    return;
  }
  await stop(targets, projectStopPrompt(targets, label));
}

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || "this project";

function render() {
  if (!panelEl) return;
  const now = Date.now();
  sel = Math.max(0, Math.min(sel, rows.length - 1));
  listEl.textContent = "";
  if (!rows.length) {
    listEl.appendChild(div("qopen-empty", loaded
      ? "No shells running. Every terminal tab's shell is listed here — and keeps running after its tab closes, until it is stopped."
      : "Reading shells…"));
  }
  let group = null;
  rows.forEach((r, i) => {
    const g = groupOf(r);
    if (g !== group) {
      group = g;
      const members = rows.filter((x) => groupOf(x) === g);
      const head = div("sessions-group");
      head.appendChild(el("span", "sg-name", g));
      head.appendChild(el("span", "sg-count", String(members.length)));
      if (members.length > 1) head.appendChild(mkBtn("Stop all", "pc-btn", () => stop(members)));
      listEl.appendChild(head);
    }
    const row = div(`sessions-row ports-item${i === sel ? " sel" : ""}${r.dead ? " closed" : ""}`);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === sel));
    const prog = el("span", r.idle ? "sr-prog" : "sr-prog busy");
    prog.append(r.dead ? "exited" : r.command || "?");
    if (r.tab?.title) prog.appendChild(el("span", "pr-dim", ` ${r.tab.title}`));
    // Still in tmux from before holders were the default: it runs on there
    // until it ends; its next shell is a holder.
    if (r.legacy) prog.appendChild(el("span", "pr-dim sr-legacy", " legacy (tmux)"));
    const state = r.tab ? (r.tab.live ? "open in a tab" : "open, other project")
      : r.clients > 0 ? "attached elsewhere"
      : r.idle ? (idleFor(r.activity, now) || "idle") : (idleFor(r.activity, now) || "running");
    const btn = mkBtn("Stop", "pc-btn", (e) => {
      e.stopPropagation();
      stop([r]);
    });
    row.append(prog,
      el("span", "pr-dim sr-cwd", r.hostKey ? r.cwd ?? "" : tildePath(r.cwd, home)),
      el("span", r.tab ? "sr-open" : "pr-dim", state),
      el("span", "pr-dim", r.pid != null ? String(r.pid) : "—"),
      btn);
    row.title = r.session;
    row.addEventListener("mousedown", (e) => {
      if (e.target === btn) return;
      sel = i;
      render();
    });
    row.addEventListener("dblclick", () => goTo(r));
    listEl.appendChild(row);
  });
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  const idle = stale().length;
  idleBtn.disabled = !idle;
  idleBtn.textContent = idle ? `Stop idle (${idle})` : "Stop idle";
  idleBtn.title = `Stop every shell at a prompt and every finished agent quiet for over ${quietSpan(idleMinutes())}`
    + " — Settings › Terminal › Idle sessions sets how long";
  footEl.textContent = "";
  for (const [k, label] of [["↑↓", "pick"], ["⏎", "go to"], ["⌫", "stop"], ["esc", "close"]]) {
    const s = el("span");
    s.appendChild(el("b", null, k));
    s.append(` ${label}`);
    footEl.appendChild(s);
  }
  footEl.appendChild(el("span", "qf-note", sessionsSummary(rows, idle)));
}

/// The background cleanup (sessionsAutoStopHours): stop tab-less shells at a
/// prompt that have been quiet that long, on every host already reached, and
/// say so. Every window runs it; another window's tabs are clients of their
/// shells, which keeps them out (watchedElsewhere).
async function sweep() {
  const hours = Number(getSetting("sessionsAutoStopHours")) || 0;
  if (!(hours > 0)) return;
  await shellsReady();
  const all = sessionRows(await listSessions(), tmuxPanes(), connKey, (c) => (c ? connLabel(c) : localLabel()));
  const targets = autoStopTargets(all, Date.now(), hours);
  if (!targets.length) return;
  const byHost = new Map();
  for (const r of targets) {
    if (!byHost.has(r.hostKey)) byHost.set(r.hostKey, { conn: r.conn, names: [] });
    byHost.get(r.hostKey).names.push(r.session);
  }
  let n = 0;
  for (const { conn, names } of byHost.values()) {
    try {
      await stopSessions(names, conn);
      n += names.length;
    } catch {
      // A host gone quiet: the next sweep tries again.
    }
  }
  if (n) toast(`Stopped ${n} idle shell${n === 1 ? "" : "s"} — quiet over ${quietSpan(hours * 60)} with no tab`, "info");
  if (panelEl) await load();
}

export function initSessionsPanel() {
  window.addEventListener("sessions-open", () => openSessionsPanel());
  setInterval(() => sweep().catch(() => {}), SWEEP_MS);
  // detail: an anchor id, or none for the active project.
  window.addEventListener("sessions-stop-project", (e) => {
    const id = e.detail?.anchorId;
    const anchor = id ? allAnchors().find((a) => a.id === id) : activeAnchor();
    if (anchor) stopProjectShells(anchor);
    else toast("No project open", "info");
  });
}

// --- styles --------------------------------------------------------------------------------
// Module-owned, like portsUi.js's, whose header, list and button classes
// (.ports-head, .ports-list, .ports-item, .pc-btn) this reuses; only the
// grid and the group rows are new. Loads portsUi's sheet too, since the
// Ports panel may never have been opened.
const CSS = `
.sessions-panel{width:min(52rem,92vw)}
.sessions-panel:focus{outline:none}
.sessions-panel .sessions-idle{margin-left:auto}
.sessions-panel .sessions-idle:disabled{opacity:0.5;cursor:default}
.sessions-panel .sessions-idle:disabled:hover{color:var(--text-alt)}
.sessions-row{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1.4fr) 8.5rem 3.5rem 3.5rem;
  gap:0.625rem;align-items:center;padding:0.3125rem 0.875rem;font-size:0.6875rem}
.sessions-row>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sessions-list{max-height:56vh}
.sessions-group{display:flex;align-items:center;gap:0.5rem;padding:0.5rem 0.875rem 0.1875rem;
  font-size:0.625rem;color:var(--subtext)}
.sessions-group .sg-name{color:var(--text);font-weight:600}
.sessions-group .pc-btn{margin-left:auto}
.ports-item .sr-prog{font-family:var(--font-mono);color:var(--text-alt)}
.ports-item .sr-prog.busy{color:var(--ctp-peach)}
.ports-item .sr-cwd{font-family:var(--font-mono)}
.ports-item .sr-open{color:var(--ctp-green)}
`;

function ensureStyles() {
  ensurePortsStyles();
  if (document.getElementById("sessions-style")) return;
  const s = document.createElement("style");
  s.id = "sessions-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
