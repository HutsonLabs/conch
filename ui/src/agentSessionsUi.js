// The sidebar's Sessions view: the third segment after Files and Git, one
// card per shell running an agent, on this Mac and on each SSH host already
// reached (docs/plans/sessions-sidebar.md; the approved mockup, at f4d14f9, was
// docs/mockups/agent-sidebar.html, at f4d14f9). The rules — which shells are sessions,
// what a screen says, the order — are agentSessions.js's (pure, bun-tested);
// this is the DOM and the IO.
//
// The listing is shellPersist.listSessions (pane_sessions, the Shell
// sessions panel's), with Claude Code's own state, and each agent's screen
// is pane_capture's (its holder's snapshot as text, read only). Nothing here
// answers a prompt (owner decision 2026-09-26, noAgentControl.test.js): a
// waiting card shows the ask and says where to answer it — the session's own
// terminal, which ↵ (or a click on the ask) opens. Ending a session is back
// (owner request 2026-11-01): the card's menu and ⌫ end one, the ⋯ menu
// every finished or idle one, always behind a confirm, by stopping its
// shell (shellPersist.stopSessions — pane_kill, the Shell sessions panel's
// Stop). The segment also carries an idle count (shellSessions.js
// staleTargets) that opens that panel.
//
// tree.js owns the segment and the filter bar and calls in here: showing the
// view, the filter's text, the ⋯ menu and + (the ⌘⇧N new-agent dialog).
import { invoke } from "./tauri.js";
import { activeAnchor, allAnchors, connKey, localLabel, placeTag, setActiveAnchor } from "./anchors.js";
import { confirmDialog, toast } from "./toast.js";
import { div, el } from "./dom.js";
import { showMenu, showMenuBelow } from "./menu.js";
import { getSetting, setSettings } from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { listSessions, projectFor, shellsReady, stopSessions } from "./shellPersist.js";
import { sessionRows, staleTargets } from "./shellSessions.js";
import { focusShell, newTab, showShell, persistentPanes } from "./terminals.js";
import { agentOf } from "./agentIcons.js";
import { notchCards, notchOn } from "./notchSync.js";
import { noteSessionCards } from "./autoLandUi.js";
import {
  STATUS_LABEL, backgroundCards, endPrompt, endable, filterCards, groupCards, orderCards, panePid, restingCards,
  sessionCards, waitingCount,
} from "./agentSessions.js";

/// Re-read while the view is up; slower behind Files or Git, where only the
/// segment's waiting count shows.
const SHOWN_MS = 4000;
const HIDDEN_MS = 10000;
/// A screen or Claude state read that hangs (a host gone to sleep) is a card
/// that goes by what the other reads said.
const CAPTURE_MS = 3000;
/// Each pane's screen read still running, by card id: a poll that comes
/// round before the last one's read finished (a slow link) waits on that
/// read rather than starting another, so reads never pile up on the link.
const capturing = new Map();

// Tabler robot (outline): running subagents; Tabler app-window: open shells —
// never the term.hut mark's >_ (owner comment on the mockup).
const ROBOT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7h10a2 2 0 0 1 2 2v1l1 1v3l-1 1v3a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-3l-1 -1v-3l1 -1v-1a2 2 0 0 1 2 -2z"/><path d="M10 16h4"/><circle cx="8.5" cy="11.5" r=".5" fill="currentColor"/><circle cx="15.5" cy="11.5" r=".5" fill="currentColor"/><path d="M9 7l-1 -4"/><path d="M15 7l1 -4"/></svg>';
const WINDOW = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z"/><path d="M6 8h.01"/><path d="M9 8h.01"/></svg>';
// Tabler git-branch: a session working in a linked worktree.
const BRANCH = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0"/><path d="M7 6m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0"/><path d="M17 6m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0"/><path d="M7 8l0 8"/><path d="M9 18h6a2 2 0 0 0 2 -2v-5"/><path d="M14 14l3 -3l3 3"/></svg>';
const MORE = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
const CHEV = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6l-6 6"/></svg>';

let rootEl = null;
let countEl = null;
let idleEl = null;
let idleCount = 0;
let shown = false;
let cards = [];
let loaded = false;
let query = "";
let sel = null; // a card id
let renaming = null; // a card id
let timer = null;
let loadSeq = 0;
const folded = new Set(); // hosts whose group is shut

const names = () => getUiState().sessionNames ?? {};

/// Wire the view to its root and the segment's count. Starts the slow poll
/// for the count straight away.
/// The Claude session a terminal shows, as the last read matched it:
/// `{ sessionId, cwd }`, or null when no card for that shell knows one. Read
/// by a branch (claudeBranchUi.js), which starts a new process; nothing here
/// reaches the session itself.
export function claudeOfShell(termId) {
  const c = cards.find((x) => x.tab?.termId === termId && x.claudeId);
  return c ? { sessionId: c.claudeId, cwd: c.cwd ?? null } : null;
}

/// Each persistent agent shell's status as the last read saw it, by
/// `hostKey|session` — what the Shell sessions panel's Stop idle goes by.
export function agentStatuses() {
  return new Map(cards.filter(endable).map((c) => [c.id, c.status]));
}

const openShellSessions = () => window.dispatchEvent(new CustomEvent("sessions-open"));

export function initSessionsView() {
  rootEl = document.getElementById("sessions-root");
  countEl = document.getElementById("sessions-count");
  idleEl = document.getElementById("sessions-idle");
  idleEl?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openShellSessions();
  });
  if (!rootEl) return;
  ensureStyles();
  rootEl.tabIndex = 0;
  rootEl.setAttribute("role", "listbox");
  rootEl.setAttribute("aria-label", "Sessions");
  rootEl.addEventListener("keydown", onKey);
  // The notch's click on a card, and its switch coming on (notchSync.js).
  window.addEventListener("notch-open-session", (e) => openSessionById(e.detail));
  window.addEventListener("sessions-refresh", () => schedule(0));
  render();
  schedule(0);
}

/// tree.js setView: the Sessions view came up or went.
export function showSessionsView(on) {
  shown = on;
  if (on) {
    render();
    schedule(0);
  }
}

/// The filter bar's text, while Sessions shows.
export function setSessionsFilter(q) {
  query = q;
  render();
}
export const sessionsFilter = () => query;

/// ↵ in the filter: the first card's terminal.
export function openFirstSession() {
  const first = visible()[0];
  if (first) openTerminal(first);
}

/// +: a new agent, from the app's own dialog (⌘⇧N).
export function newSession() {
  window.dispatchEvent(new CustomEvent("new-agent-open", { cancelable: true }));
}

/// ⋯: the view's options, kept with the other settings.
export function sessionsMoreMenu(ev, btn) {
  const opt = (label, key) => {
    const flip = () => {
      setSettings({ [key]: !getSetting(key) });
      render();
    };
    return { label, run: flip, check: { on: !!getSetting(key), run: flip } };
  };
  const resting = restingCards(cards);
  showMenuBelow(ev, btn, [
    opt("Group by server", "sessionsGroup"),
    opt("Show the ask on waiting cards", "sessionsShowAsk"),
    opt("Show subagent and shell counts", "sessionsShowCounts"),
    "-",
    { label: "New session…  ⌘⇧N", run: newSession },
    { label: resting.length ? `End finished and idle sessions (${resting.length})…` : "End finished and idle sessions",
      disabled: !resting.length, run: () => endSessions(withNames(resting)) },
    { label: "Manage all sessions and shells…  ⌘⇧U", run: openShellSessions },
  ]);
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(load, ms);
}

async function load() {
  const seq = ++loadSeq;
  try {
    await shellsReady();
    const hosts = await listSessions();
    const open = persistentPanes();
    const screens = new Map();
    await Promise.all(hosts.flatMap(({ conn, sessions }) => sessions.map(async (s) => {
      const id = `${conn ? connKey(conn) : ""}|${s.session}`;
      if (s.dead || !agentOf(s.command, open.get(id)?.title || s.title || "")) return;
      const text = await capture(conn, s.session, id);
      if (text != null) screens.set(id, text);
    })));
    // Each host's Claude state, by its panes' pids (agentSessions.panePid):
    // this machine's here, an SSH host's from its hut-server, against that
    // host's own process tree.
    const claude = new Map();
    await Promise.all(hosts.map(async ({ conn, sessions }) => {
      const pids = sessions.map(panePid).filter((p) => p != null);
      claude.set(conn ? connKey(conn) : "", await claudeState(pids, conn));
    }));
    if (seq !== loadSeq) return;
    const now = Date.now();
    const rows = sessionRows(hosts, open, connKey, placeTag);
    const shells = sessionCards(hosts, open, screens, connKey, placeTag, now, claude);
    const taken = new Set(shells.map((c) => c.claudeId).filter(Boolean));
    const places = allAnchors().filter((a) => !a.connection && a.path).map((a) => ({ path: a.path, project: projectFor(a) ?? a.name }));
    cards = [...shells, ...backgroundCards(claude.get("") ?? null, taken, places, localLabel(), now)];
    idleCount = staleTargets(rows, {
      nowMs: now, minutes: Math.max(1, Number(getSetting("sessionsIdleMinutes")) || 60), agents: agentStatuses(),
    }).length;
    loaded = true;
    render();
    notchCards(orderCards(withNames(cards)), hosts.map((h) => h.conn));
    // An agent that just went idle in a jj workspace lands it (autoLand.js).
    noteSessionCards(cards);
  } catch {
    // Nothing here may throw into the sidebar: the next poll tries again.
  } finally {
    // The notch shows them from any app: it wants them as fresh as the view.
    if (seq === loadSeq) schedule(shown || notchOn() ? SHOWN_MS : HIDDEN_MS);
  }
}

/// Claude Code's own state on a host (hut_core::claude_state), or null when
/// the app can't read it (an older backend or hut-server, the browser
/// preview): the cards then go by their screens and the listing.
function claudeState(panePids, conn) {
  const ask = invoke("claude_state", conn ? { panePids, conn } : { panePids });
  return Promise.race([ask.catch(() => null), new Promise((r) => setTimeout(() => r(null), CAPTURE_MS))]);
}

/// The screen only (history 0): the prompt, the spinner and the last lines.
/// One read per pane at a time (`capturing`), keyed by its card id.
function capture(conn, session, id) {
  let ask = capturing.get(id);
  if (!ask) {
    ask = (conn
      ? invoke("pane_capture_remote", { conn, session, history: 0 })
      : invoke("pane_capture", { session, history: 0 })
    ).catch(() => null).finally(() => capturing.delete(id));
    capturing.set(id, ask);
  }
  return Promise.race([ask, new Promise((r) => setTimeout(() => r(null), CAPTURE_MS))]);
}

const withNames = (list) => {
  const n = names();
  return list.map((c) => (n[c.id] ? { ...c, name: n[c.id] } : c));
};
const visible = () => orderCards(filterCards(withNames(cards), query));

function paintCount() {
  if (!countEl) return;
  const n = waitingCount(cards);
  countEl.hidden = !n;
  countEl.textContent = n ? String(n) : "";
  if (idleEl) {
    idleEl.hidden = !idleCount;
    idleEl.textContent = idleCount ? String(idleCount) : "";
    idleEl.title = `${idleCount} idle — shells and agents with nothing to do. Click to review and stop them (⌘⇧U)`;
  }
  const seg = document.getElementById("sessions-view");
  if (seg) {
    seg.title = [n ? `${n} waiting on you` : "", idleCount ? `${idleCount} idle` : ""].filter(Boolean)
      .reduce((t, part) => `${t} · ${part}`, "Sessions");
  }
}

/// End sessions: stop each one's shell, after a confirm that always
/// shows. One stopSessions per host; the next read redraws the cards.
async function endSessions(list) {
  const targets = list.filter(endable);
  if (!targets.length) return;
  if (!(await confirmDialog({ ...endPrompt(targets), danger: true }))) {
    rootEl?.focus({ preventScroll: true });
    return;
  }
  const byHost = new Map();
  for (const c of targets) {
    if (!byHost.has(c.hostKey)) byHost.set(c.hostKey, { conn: c.conn, names: [] });
    byHost.get(c.hostKey).names.push(c.session);
  }
  for (const { conn, names } of byHost.values()) {
    try {
      await stopSessions(names, conn);
    } catch (e) {
      toast(`Couldn't end ${names.length === 1 ? "the session" : "those sessions"} — ${e}`, "err");
    }
  }
  cards = cards.filter((c) => !targets.some((t) => t.id === c.id));
  render();
  rootEl?.focus({ preventScroll: true });
  schedule(0);
}

function render() {
  paintCount();
  if (!rootEl || !shown) return;
  const list = visible();
  if (sel && !list.some((c) => c.id === sel)) sel = null;
  const hadFocus = rootEl.contains(document.activeElement);
  rootEl.textContent = "";
  if (!list.length) {
    const msg = !loaded ? "Reading sessions…"
      : cards.length ? "No session matches"
      : "No sessions. A shell running Claude Code, Codex, Gemini or aider shows here — ⌘⇧N starts one.";
    rootEl.appendChild(div("sessions-empty", msg));
    return;
  }
  if (!getSetting("sessionsGroup")) {
    for (const c of list) rootEl.appendChild(card(c));
  } else {
    for (const [host, members] of groupCards(list)) {
      const shut = folded.has(host);
      const g = div(`grp${shut ? "" : " open"}`);
      g.title = `${shut ? "Show" : "Hide"} ${host}'s sessions`;
      const chev = el("span", "chev");
      chev.innerHTML = CHEV;
      g.append(chev, el("span", "gname", host));
      if (shut && members.some((c) => c.status === "waiting")) {
        const dot = el("span", "ab waiting");
        dot.title = "A session here is waiting on you";
        g.appendChild(dot);
      }
      g.appendChild(el("span", "n", String(members.length)));
      g.addEventListener("click", () => {
        if (folded.has(host)) folded.delete(host);
        else folded.add(host);
        render();
      });
      rootEl.appendChild(g);
      if (!shut) for (const c of members) rootEl.appendChild(card(c));
    }
  }
  if (hadFocus && !rootEl.contains(document.activeElement)) rootEl.focus({ preventScroll: true });
  rootEl.querySelector(".scard.sel")?.scrollIntoView?.({ block: "nearest" });
}

/// A workflow's progress: its name, a bar of finished agents, the count and
/// how long it has run; from the CLI's files, the agents still running under
/// it, each with its worktree in the tooltip.
function streamRow(st) {
  const live = st.live ?? st.done < st.total;
  const wrap = div("stream-wrap");
  const r = div(`stream${live ? " live" : ""}`);
  r.title = `${st.name}: ${st.done} of ${st.total} agents finished${st.elapsed ? ` · ${st.elapsed}` : ""}`;
  const bar = el("span", "bar");
  const fill = el("span", "fill");
  fill.style.width = `${st.total ? (100 * st.done) / st.total : 0}%`;
  bar.appendChild(fill);
  r.append(el("span", "snm", st.name), bar, el("span", "n", `${st.done}/${st.total}`));
  if (st.elapsed) r.appendChild(el("span", "t", st.elapsed));
  wrap.appendChild(r);
  if (st.running?.length) {
    const who = div("stream-agents");
    for (const a of st.running) {
      const chip = el("span", "sa", a.label);
      chip.title = a.worktree ? `${a.label} · ${a.worktree}` : a.label;
      who.appendChild(chip);
    }
    wrap.appendChild(who);
  }
  return wrap;
}

/// A worktree's name and branch, under the card: where in its project the
/// agent works.
function whereRow(w) {
  const r = div("where");
  r.title = w.path;
  r.innerHTML = BRANCH;
  r.append(el("span", "wt", w.worktree));
  if (w.branch && w.branch !== w.worktree) r.append(el("span", "br", w.branch));
  return r;
}

function card(c) {
  const e = div(`scard ${c.status}${c.id === sel ? " sel" : ""}`);
  e.dataset.sid = c.id;
  e.setAttribute("role", "option");
  e.setAttribute("aria-selected", String(c.id === sel));
  e.title = `${c.project} · ${c.host}`;

  const l1 = div("l1");
  const dot = el("span", `ab ${c.status}`);
  dot.title = STATUS_LABEL[c.status];
  const nm = el("span", "nm");
  if (renaming === c.id) nm.appendChild(renameInput(c));
  else nm.textContent = c.name;
  const more = el("button", "more");
  more.title = "Session actions";
  more.setAttribute("aria-label", "Session actions");
  more.innerHTML = MORE;
  more.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const r = more.getBoundingClientRect();
    menu(c, r.left, r.bottom + 4);
  });
  l1.append(dot, nm, more);

  const l2 = div("l2");
  const chip = el("span", `chip ${c.status}`, c.doing ?? STATUS_LABEL[c.status]);
  chip.title = STATUS_LABEL[c.status];
  l2.appendChild(chip);
  if (!getSetting("sessionsGroup")) l2.appendChild(el("span", "host", c.background ? `${c.host} · background` : c.host));
  l2.appendChild(el("span", "sp"));
  if (getSetting("sessionsShowCounts")) {
    const cnts = el("span", "cnts");
    if (c.subagents) cnts.appendChild(count("cnt live", ROBOT, c.subagents, `${c.subagents} subagent${c.subagents > 1 ? "s" : ""} running`));
    if (!c.background) cnts.appendChild(count("cnt", WINDOW, c.shells, `${c.shells} shell${c.shells > 1 ? "s" : ""} open`));
    l2.appendChild(cnts);
  }
  e.append(l1, l2);
  if (c.where) e.appendChild(whereRow(c.where));
  if (c.detail) e.appendChild(div("detail", c.detail));
  for (const cmd of (c.running ?? []).slice(0, 2)) {
    const r = div("shell-run", `$ ${cmd}`);
    r.title = cmd;
    e.appendChild(r);
  }
  for (const st of c.streams) e.appendChild(streamRow(st));

  if (c.ask && getSetting("sessionsShowAsk")) {
    const ask = div("ask");
    if (c.ask.verb) {
      ask.append(el("b", null, c.ask.tool), ` wants to ${c.ask.verb} `, el("code", null, c.ask.target));
    } else {
      ask.append(c.ask.target);
    }
    // A question's choices, to read here; the answer is given in the terminal.
    if (c.ask.options?.length) {
      const opts = div("opts");
      for (const o of c.ask.options) opts.appendChild(el("span", "opt", o));
      ask.appendChild(opts);
    }
    if (c.ask.more) ask.appendChild(el("span", "more-q", `+${c.ask.more} more question${c.ask.more > 1 ? "s" : ""}`));
    ask.appendChild(el("span", "go", "Answer it in the session's terminal ↵"));
    ask.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openTerminal(c);
    });
    e.appendChild(ask);
  }

  e.addEventListener("click", () => {
    if (renaming === c.id) return;
    rootEl.focus({ preventScroll: true });
    select(c);
  });
  e.addEventListener("dblclick", () => openTerminal(c));
  e.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    menu(c, ev.clientX, ev.clientY);
  });
  return e;
}

function count(cls, icon, n, title) {
  const s = el("span", cls);
  s.title = title;
  s.innerHTML = icon;
  s.append(String(n));
  return s;
}

function renameInput(c) {
  const input = el("input");
  input.value = c.name;
  input.setAttribute("aria-label", "Session name");
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    renaming = null;
    if (keep) {
      const next = { ...names() };
      const v = input.value.trim();
      if (v) next[c.id] = v;
      else delete next[c.id];
      saveUiState({ sessionNames: next });
    }
    render();
    rootEl.focus({ preventScroll: true });
  };
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") finish(true);
    else if (ev.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (ev) => ev.stopPropagation());
  queueMicrotask(() => {
    input.focus();
    input.select();
  });
  return input;
}

/// The card's menu. Answering a prompt is not here, by owner decision
/// (noAgentControl.test.js); ending the session is, behind a confirm.
function menu(c, x, y) {
  sel = c.id;
  render();
  const gitTab = document.getElementById("git-toggle");
  const items = [
    { label: "Open terminal", run: () => openTerminal(c) },
    // Not with the Git tab hidden (Settings ▸ Layout): there is no view to show.
    ...(gitTab && !gitTab.hidden ? [{ label: "Show changes", run: () => select(c).then(() => gitTab.click()) }] : []),
    "-",
    { label: "Rename…", run: () => { renaming = c.id; render(); } },
    { label: "New shell in this session", run: () => select(c).then(() => newTab()) },
  ];
  if (endable(c)) items.push("-", { label: "End session…  ⌫", run: () => endSessions([c]) });
  showMenu(x, y, items);
}

function onKey(ev) {
  if (ev.target !== rootEl) return;
  const list = visible();
  const at = list.findIndex((c) => c.id === sel);
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    const next = list[Math.max(0, Math.min(list.length - 1, at + (ev.key === "ArrowDown" ? 1 : -1)))];
    if (next) select(next);
  } else if (ev.key === "Enter" && list[at]) {
    openTerminal(list[at]);
  } else if ((ev.key === "Backspace" || ev.key === "Delete") && endable(list[at])) {
    endSessions([list[at]]);
  } else return;
  ev.preventDefault();
  ev.stopPropagation();
}

/// The project's workspace for a card: the anchor whose project and
/// host are the card's.
const anchorFor = (c) => allAnchors().find(
  (a) => projectFor(a) === c.project && (a.connection ? connKey(a.connection) : "") === c.hostKey,
);

const liveTab = (c) => {
  const t = persistentPanes().get(c.id);
  return t?.live ? t : null;
};

async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/// Make a card the current session: its project's workspace (the panel's
/// tabs, the title bar's capsule, Files and Git follow the active anchor) and
/// its agent's tab in front. The keyboard stays on the list.
export function select(c) {
  sel = c.id;
  render();
  return bringUp(c, false);
}

/// The notch's click on a card (notchSync.js): its terminal, as ↵ opens it.
function openSessionById(id) {
  const c = cards.find((x) => x.id === id);
  if (c) openTerminal(c);
}

/// ↵ / the ask / Open terminal: the same, then the caret in the agent's shell.
function openTerminal(c) {
  sel = c.id;
  render();
  return bringUp(c, true);
}

async function bringUp(c, focus) {
  // No pane here shows a background session: its project, and how to reach it.
  if (c.background) {
    const anchor = anchorFor(c);
    if (anchor && anchor.id !== activeAnchor()?.id) setActiveAnchor(anchor.id);
    if (focus) toast(`“${c.name}” runs in the background — attach with claude agents`, "info");
    else if (shown) rootEl.focus({ preventScroll: true });
    return;
  }
  let tab = liveTab(c);
  if (!tab) {
    const anchor = anchorFor(c);
    if (!anchor) {
      if (focus) toast(`No project here opens “${c.project}”`, "info");
      return;
    }
    if (anchor.id !== activeAnchor()?.id) {
      setActiveAnchor(anchor.id);
      if (!focus && shown) rootEl.focus({ preventScroll: true });
    }
    tab = await waitFor(() => liveTab(c), 2000);
  }
  if (tab && focus) {
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
    focusShell(tab.termId);
    return;
  }
  if (tab) showShell(tab.termId);
  else if (focus) toast(`“${c.name}” isn't open in a tab here`, "info");
  if (!focus && shown) rootEl.focus({ preventScroll: true });
}

// --- styles --------------------------------------------------------------------------------
// Module-owned, like shellSessionsUi.js's: the cards (B3), the status dots
// and chips, the counts and the server groups. The segment and the view's
// root live in index.html with the rest of the sidebar shell.
const CSS = `
#sessions-root .sessions-empty{margin:1.125rem 0.625rem;font-size:0.75rem;color:var(--ctp-overlay1);text-align:center}
#sessions-root .ab{width:8px;height:8px;border-radius:50%;flex:none;background:var(--ctp-surface2)}
#sessions-root .ab.working{background:var(--green);animation:hut-breathe 1.6s ease-in-out infinite}
#sessions-root .ab.waiting{background:var(--accent);animation:hut-pulse 1.2s ease-in-out infinite}
#sessions-root .ab.done{background:var(--green)}
#sessions-root .ab.error{background:var(--red)}
#sessions-root .ab.idle{background:transparent;box-shadow:inset 0 0 0 1.5px var(--ctp-overlay1)}
@keyframes hut-breathe{50%{opacity:.35}}
@keyframes hut-pulse{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--accent) 55%,transparent)}70%{box-shadow:0 0 0 5px transparent}}
@media (prefers-reduced-motion: reduce){#sessions-root .ab{animation:none!important}}
#sessions-root .chip{font:600 0.625rem var(--font-ui);padding:1px 7px;border-radius:99px;white-space:nowrap;flex:none}
#sessions-root .chip.working,#sessions-root .chip.done{background:color-mix(in srgb,var(--green) 15%,transparent);color:var(--green)}
#sessions-root .chip.waiting{background:color-mix(in srgb,var(--accent) 20%,transparent);color:var(--text)}
#sessions-root .chip.error{background:color-mix(in srgb,var(--red) 16%,transparent);color:var(--red)}
#sessions-root .chip.idle{background:color-mix(in srgb,var(--ctp-overlay1) 18%,transparent);color:var(--ctp-overlay2)}
#sessions-root .cnts{display:flex;gap:8px;flex:none}
#sessions-root .cnt{display:flex;align-items:center;gap:3px;font:0.6875rem var(--font-mono);color:var(--ctp-overlay1)}
#sessions-root .cnt svg{width:13px;height:13px;display:block}
#sessions-root .cnt.live{color:var(--subtext)}
#sessions-root .scard{position:relative;border-radius:10px;padding:7px 9px 8px;margin:0 0 4px;color:var(--subtext);cursor:default}
#sessions-root .scard:hover{background:color-mix(in srgb,var(--text) 5%,transparent)}
#sessions-root .scard .l1{display:flex;align-items:center;gap:8px;white-space:nowrap}
#sessions-root .scard .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--text);font-size:0.78125rem}
#sessions-root .scard .nm input{width:100%;font-size:0.78125rem;border:0;outline:1px solid var(--accent);border-radius:4px;background:var(--bg);color:var(--text);padding:0 3px}
#sessions-root .scard .more{opacity:0;width:20px;height:18px;border:0;background:none;padding:0;border-radius:5px;display:grid;place-items:center;color:var(--ctp-overlay2);margin:-2px -4px -2px 0;cursor:pointer}
#sessions-root .scard .more svg{display:block}
#sessions-root .scard:hover .more,#sessions-root .scard .more:focus-visible{opacity:1}
#sessions-root .scard .more:hover{background:color-mix(in srgb,var(--text) 10%,transparent)}
#sessions-root .scard .l2{display:flex;align-items:center;gap:8px;margin:3px 0 0 16px}
#sessions-root .scard .host{font:0.65625rem var(--font-mono);color:var(--ctp-overlay1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
#sessions-root .scard .sp{flex:1}
#sessions-root .scard .ask{margin:6px 0 0 16px;padding:6px 8px;border-radius:8px;background:color-mix(in srgb,var(--bg) 55%,transparent);
  box-shadow:inset 0 0 0 1px var(--glass-edge);font-size:0.71875rem;color:var(--subtext);line-height:1.4;white-space:normal;cursor:pointer;overflow-wrap:anywhere}
#sessions-root .scard .ask:hover{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 50%,transparent)}
#sessions-root .scard .ask code{font:0.6875rem var(--font-mono);color:var(--text);background:color-mix(in srgb,var(--text) 8%,transparent);padding:0 4px;border-radius:4px}
#sessions-root .scard .ask .opts{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px}
#sessions-root .scard .ask .opt{font-size:0.65625rem;padding:1px 6px;border-radius:5px;color:var(--text);background:color-mix(in srgb,var(--accent) 16%,transparent)}
#sessions-root .scard .ask .more-q{display:block;margin-top:4px;font-size:0.65625rem;color:var(--ctp-overlay1)}
#sessions-root .scard .shell-run{margin:3px 0 0 16px;font:0.65625rem var(--font-mono);color:var(--ctp-overlay1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sessions-root .scard .ask .go{display:block;margin-top:3px;font-size:0.65625rem;color:var(--ctp-overlay1)}
#sessions-root .scard .where{display:flex;align-items:center;gap:5px;margin:4px 0 0 16px;font:0.65625rem var(--font-mono);color:var(--ctp-overlay1);white-space:nowrap;min-width:0}
#sessions-root .scard .where svg{width:11px;height:11px;flex:none}
#sessions-root .scard .where .wt{color:var(--subtext);overflow:hidden;text-overflow:ellipsis;min-width:0}
#sessions-root .scard .where .br{overflow:hidden;text-overflow:ellipsis;min-width:0}
#sessions-root .scard .detail{margin:4px 0 0 16px;font-size:0.6875rem;color:var(--ctp-overlay2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sessions-root .scard .stream-agents{display:flex;flex-wrap:wrap;gap:3px;margin:4px 0 0 16px}
#sessions-root .scard .stream-agents .sa{font:0.625rem var(--font-mono);padding:0 5px;border-radius:4px;color:var(--subtext);background:color-mix(in srgb,var(--ctp-mauve) 14%,transparent)}
#sessions-root .scard .stream{display:flex;align-items:center;gap:6px;margin:4px 0 0 16px;font:0.65625rem var(--font-mono);color:var(--ctp-overlay1);white-space:nowrap}
#sessions-root .scard .stream .snm{flex:0 1 auto;min-width:0;max-width:45%;overflow:hidden;text-overflow:ellipsis;color:var(--subtext)}
#sessions-root .scard .stream .bar{position:relative;flex:1 1 40px;min-width:28px;height:4px;border-radius:2px;overflow:hidden;background:color-mix(in srgb,var(--text) 12%,transparent)}
#sessions-root .scard .stream .fill{position:absolute;inset:0 auto 0 0;border-radius:2px;background:var(--ctp-mauve);transition:width .4s}
/* Running with nothing finished yet still moves: a sweep across the empty track. */
#sessions-root .scard .stream.live .bar::after{content:"";position:absolute;inset:0;width:30%;background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--ctp-mauve) 60%,transparent),transparent);animation:hut-sweep 1.8s linear infinite}
@keyframes hut-sweep{from{transform:translateX(-100%)}to{transform:translateX(340%)}}
@media (prefers-reduced-motion: reduce){#sessions-root .scard .stream .bar::after{animation:none;display:none}}
#sessions-root .scard .stream .n,#sessions-root .scard .stream .t{flex:none}
#sessions-root .scard.waiting{background:color-mix(in srgb,var(--accent) 13%,transparent);box-shadow:inset 2px 0 0 var(--accent)}
#sessions-root .scard.sel{background:var(--accent-sel)}
#sessions-root .scard.idle{opacity:.62}
#sessions-root .scard.idle.sel{opacity:1}
#sessions-root:focus-visible .scard.sel{outline:2px solid var(--accent);outline-offset:-2px}
#sessions-root .grp{display:flex;align-items:center;gap:6px;height:26px;margin:8px 0 2px;padding:0 9px;border-radius:7px;font:600 0.6875rem var(--font-ui);color:var(--ctp-overlay2);cursor:pointer}
#sessions-root .grp:first-child{margin-top:0}
#sessions-root .grp:hover{background:color-mix(in srgb,var(--text) 5%,transparent)}
#sessions-root .grp .chev{width:12px;color:var(--ctp-overlay1);transition:transform .15s}
#sessions-root .grp .chev svg{display:block}
#sessions-root .grp.open .chev{transform:rotate(90deg)}
#sessions-root .grp .n{margin-left:auto;font:700 0.625rem var(--font-mono);color:var(--ctp-overlay1)}
#sessions-root .grp .ab{width:7px;height:7px}
`;

function ensureStyles() {
  if (document.getElementById("agent-sessions-style")) return;
  const s = document.createElement("style");
  s.id = "agent-sessions-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
