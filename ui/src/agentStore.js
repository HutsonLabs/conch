// The one read of "the agents at work" (agentModel.js), shared by every
// surface that shows them: the Sessions view and the notch
// (agentSessionsUi.js), the phone's pills and "waiting on you"
// (mobileUi.js), and ⌘⇧Y's choice of agent (agentReviewUi.js).
//
// Each pass reads, per host reached: the pane listing
// (shellPersist.listSessions), each agent pane's screen (pane_capture), Claude
// Code's own state (claude_state) and the detached agents (agents_list).
// A pane's screen is read again only when it could have changed
// (agentModel.captureSig): its tab here painted output since, or the
// listing's last-output time moved — the screen reads were the poll's main
// cost on an SSH link. Every pass ends in one list of cards, handed to the
// subscribers.
//
// The pace is the fastest any subscriber asks for (`demand`): the Sessions
// view up or the notch on is a few seconds, otherwise slower. With the page
// hidden (window minimized or closed to the tray, app in the background) and
// the notch off, nothing shows the cards, so the poll parks — no listing, no
// `claude_state` `ps -A`, no legacy tmux spawn — until the page shows again.
import { invoke } from "./tauri.js";
import { allAnchors, connKey, localLabel, placeTag } from "./anchors.js";
import { listSessions, projectFor, shellsReady } from "./shellPersist.js";
import { persistentPanes } from "./terminals.js";
import { agentOf } from "./agentIcons.js";
import { hasLocalMachine } from "./platform.js";
import { remoteStatus } from "./remoteUi.js";
import { backgroundCards, panePid, sessionCards } from "./agentSessions.js";
import { captureSig, detachedCards, passWanted } from "./agentModel.js";
import { notchOn } from "./notchSync.js";

const pageHidden = () => typeof document !== "undefined" && !!document.hidden;
const wanted = () => passWanted({ hidden: pageHidden(), notch: notchOn() });

const FAST_MS = 4000;
const SLOW_MS = 10000;
/// A screen or state read that hangs (a host gone to sleep) is a card that
/// goes by what the other reads said.
const CAPTURE_MS = 3000;
/// However quiet a pane looks, its screen is read again this many passes on
/// (a link that dropped output, a redraw nothing counted).
const RECAPTURE_EVERY = 15;

let cards = [];
let hosts = [];
let loaded = false;
let timer = null;
let loadSeq = 0;
let started = false;
let inflight = null;
const subs = new Set();
const demands = new Map(); // who -> fast?
/// Each pane's screen read still running, by card id: a pass that comes
/// round before the last one's read finished waits on it rather than
/// starting another, so reads never pile up on the link.
const capturing = new Map();
/// The last screen read per card id: { sig, text, pass }.
const screensKept = new Map();
let pass = 0;
/// A scheduled pass found nothing to show its cards: the poll waits for the
/// page to show (or the notch to come on) rather than ticking.
let parked = false;

/// The cards as the last pass left them.
export const agentCards = () => cards;
/// The hosts (`{ conn, sessions }`) the last pass listed.
export const agentHosts = () => hosts;
export const agentCardsLoaded = () => loaded;

/// Call `fn(cards, hosts)` after every pass (and now, if one has run).
/// Starts the poll. Answers an unsubscribe.
export function onAgentCards(fn) {
  subs.add(fn);
  if (loaded) fn(cards, hosts);
  start();
  return () => subs.delete(fn);
}

/// `who` wants the cards fast (a view on screen) or not.
export function agentDemand(who, fast) {
  const was = paceMs();
  demands.set(who, !!fast);
  start();
  if (paceMs() < was || (parked && wanted())) refreshAgentCards();
}

const paceMs = () => ([...demands.values()].some(Boolean) ? FAST_MS : SLOW_MS);

function start() {
  if (started) return;
  started = true;
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (parked && wanted()) refreshAgentCards();
    });
  }
  schedule(0);
}

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (wanted()) load();
    else parked = true;
  }, ms);
}

/// Read now (a launch, a view coming up); resolves after the pass.
export function refreshAgentCards() {
  started = true;
  parked = false;
  if (inflight) return inflight;
  clearTimeout(timer);
  return load();
}

function load() {
  if (inflight) return inflight;
  inflight = loadOnce().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function loadOnce() {
  const seq = ++loadSeq;
  pass += 1;
  try {
    await shellsReady();
    const listed = await listSessions();
    const open = persistentPanes();
    const startSec = Math.floor(Date.now() / 1000);
    const screens = new Map();
    const seen = new Set();
    await Promise.all(listed.flatMap(({ conn, sessions }) => sessions.map(async (s) => {
      const id = `${conn ? connKey(conn) : ""}|${s.session}`;
      const tab = open.get(id);
      if (s.dead || !agentOf(s.command, tab?.title || s.title || "")) return;
      seen.add(id);
      const sig = captureSig(s, tab, startSec);
      const kept = screensKept.get(id);
      if (kept && sig && kept.sig === sig && pass - kept.pass < RECAPTURE_EVERY) {
        screens.set(id, kept.text);
        return;
      }
      const text = await capture(conn, s.session, id);
      if (text != null) {
        screens.set(id, text);
        screensKept.set(id, { sig, text, pass });
      }
    })));
    for (const id of [...screensKept.keys()]) if (!seen.has(id)) screensKept.delete(id);
    // Each host's Claude state, by its panes' pids (agentSessions.panePid),
    // and its detached agents: this machine's here, an SSH host's from its
    // hut-server, against that host's own process tree.
    const claude = new Map();
    const detached = new Map();
    // The hosts listed, this machine, and every other server a project is
    // on that is connected now (its detached agents run whether or not a
    // shell of ours is open there — the phone's server list counts them).
    const reach = [...listed];
    const has = (key) => reach.some((h) => (h.conn ? connKey(h.conn) : "") === key);
    if (hasLocalMachine && !has("")) reach.push({ conn: null, sessions: [] });
    for (const a of allAnchors()) {
      const key = a.connection ? connKey(a.connection) : null;
      if (key && !has(key) && remoteStatus.get(a.connection)?.state === "connected") reach.push({ conn: a.connection, sessions: [] });
    }
    await Promise.all(reach.map(async ({ conn, sessions }) => {
      const key = conn ? connKey(conn) : "";
      const pids = sessions.map(panePid).filter((p) => p != null);
      const [state, rows] = await Promise.all([claudeState(pids, conn), agentsList(conn)]);
      claude.set(key, state);
      detached.set(key, { conn, rows });
    }));
    if (seq !== loadSeq) return;
    const now = Date.now();
    const anchors = allAnchors();
    const placesOn = (key) => anchors
      .filter((a) => (a.connection ? connKey(a.connection) : "") === key && a.path)
      .map((a) => ({ path: a.path, project: projectFor(a) ?? a.name }));
    const shells = sessionCards(listed, open, screens, connKey, placeTag, now, claude);
    const taken = new Set(shells.map((c) => c.claudeId).filter(Boolean));
    const next = [...shells, ...backgroundCards(claude.get("") ?? null, taken, placesOn(""), localLabel(), now)];
    for (const [key, { conn, rows }] of detached) {
      next.push(...detachedCards(rows, { conn, hostKey: key, host: placeTag(conn), places: placesOn(key), nowMs: now }));
    }
    cards = next;
    hosts = listed;
    loaded = true;
    for (const fn of subs) {
      try {
        fn(cards, hosts);
      } catch {
        // One surface's paint must not starve the others.
      }
    }
  } catch {
    // Nothing here may throw into a surface: the next pass tries again.
  } finally {
    if (seq === loadSeq) schedule(paceMs());
  }
}

/// Claude Code's own state on a host (hut_core::claude_state), or null when
/// the app can't read it (an older backend or hut-server, the browser
/// preview): the cards then go by their screens and the listing.
function claudeState(panePids, conn) {
  const ask = invoke("claude_state", conn ? { panePids, conn } : { panePids });
  return Promise.race([ask.catch(() => null), new Promise((r) => setTimeout(() => r(null), CAPTURE_MS))]);
}

/// A host's detached agents, or none when it can't say in time.
function agentsList(conn) {
  const ask = invoke("agents_list", { conn });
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
