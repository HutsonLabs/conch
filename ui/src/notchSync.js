// The notch's feed (src-tauri/src/notch.rs, ui/notch.html): the main window
// works out what the overlay shows and pushes it there; the overlay only
// draws, and answers.
//
// What it shows is the Sessions cards (agentSessionsUi.js hands every load
// over here, for every host) and the permission requests waiting on a
// PermissionRequest hook (hut_core::notch). A request arrives as a
// `notch://ask` from this machine's broker or, relayed with its `conn`, a
// host's hut-server; `notch://gone` retires it, whoever answered. Each load
// also calls `notch_listen` on every host — idempotent, it binds the host's
// broker and, with "Answer permission prompts" on, keeps the hook in its
// ~/.claude/settings.json — and its answer resets that host's waiting list,
// so an ask missed while a host reconnected still shows.
//
// Switching the notch (or its prompts) off takes the hook back out on this
// machine and every host listed since: a hook nothing listens to answers
// nothing, but the settings file should say what the app does.
//
// Beside them, the shells whose programs report their status with OSC 7501
// (programStatus.js), pushed as they change; a click on one brings its
// shell forward (`notch-open-pane`).
//
// The overlay asks for the state when its page loads (`notch://ready`) and
// says which card was clicked (`notch://open`); only the main window feeds
// it, so a second window's poll doesn't make it flicker between two lists.
import { invoke, listen, inApp, ownLabel } from "./tauri.js";
import { settings, onSettingsChange } from "./settings.js";
import { connKey, placeTag } from "./anchors.js";
import { programStatuses } from "./programStatus.js";

/// Host key → conn, for every host a load has listed.
const hosts = new Map();
/// `${hostKey}|${id}` → the ask, with its host's key and conn.
const asks = new Map();
let cards = [];
let problem = null;
let started = false;

const keyOf = (conn) => (conn ? connKey(conn) : "");
const isFeeder = () => inApp && (ownLabel === "main" || ownLabel == null);

/// Whether the notch is on: the Sessions poll keeps its fast pace for it.
export const notchOn = () => started && !!settings().notch;

/// Whether permission prompts are answered through the notch's hook here.
export const notchAnswers = () => started && approvals();

/// The ask session `sessionId` on `conn`'s host waits on, for a chat over it
/// (claudeChat.js); `notch-asks` says they changed.
export function notchAskOf(sessionId, conn) {
  if (!sessionId || !notchAnswers()) return null;
  return [...asks.values()].find((a) => a.sessionId === sessionId && a.hostKey === keyOf(conn)) ?? null;
}

/// Answer one, as the overlay does; false when it was settled already.
export async function decideAsk(ask, allow) {
  const ok = await invoke("notch_decide", ask.conn ? { id: ask.id, allow, conn: ask.conn } : { id: ask.id, allow });
  asks.delete(`${ask.hostKey}|${ask.id}`);
  push();
  return ok;
}

/// Why the notch couldn't be set up, or null.
export const notchProblem = () => problem;

function report(next) {
  if (next === problem) return;
  problem = next;
  window.dispatchEvent(new CustomEvent("notch-status", { detail: problem }));
}

const approvals = () => !!settings().notch && settings().notchApprovals !== false;

/// The slice of a card the overlay draws.
const slim = (c) => ({
  id: c.id,
  name: c.name,
  status: c.status,
  host: c.host,
  hostKey: c.hostKey ?? "",
  project: c.project ?? "",
  agent: c.agent,
  doing: c.doing ?? null,
  detail: c.detail ?? null,
  subagents: c.subagents ?? 0,
  ask: c.ask ?? null,
  cwd: c.cwd ?? null,
  claudeId: c.claudeId ?? null,
});

function push() {
  window.dispatchEvent(new Event("notch-asks"));
  if (!notchOn()) return;
  const payload = {
    cards: cards.map(slim),
    asks: [...asks.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)),
    programs: programStatuses(),
  };
  window.__TAURI__?.event?.emitTo?.("notch", "notch://state", payload).catch?.(() => {});
}

/// agentSessionsUi.js, after every load: the cards, and the hosts listed.
export function notchCards(next, conns) {
  if (!notchOn()) return;
  cards = next;
  for (const conn of conns) hosts.set(keyOf(conn), conn);
  push();
  for (const conn of conns) listenOn(conn);
}

async function listenOn(conn) {
  const hostKey = keyOf(conn);
  try {
    const r = await invoke("notch_listen", conn ? { install: approvals(), conn } : { install: approvals() });
    for (const k of [...asks.keys()]) if (asks.get(k).hostKey === hostKey) asks.delete(k);
    for (const a of r?.asks ?? []) addAsk(a, conn);
    if (!conn) report(null);
    push();
  } catch (e) {
    // A host whose hut-server predates the notch answers "does not serve":
    // its sessions still show, its prompts stay in its terminal.
    if (!conn) report(String(e));
  }
}

function addAsk(a, conn) {
  const hostKey = keyOf(conn ?? a.conn ?? null);
  const c = conn ?? a.conn ?? null;
  asks.set(`${hostKey}|${a.id}`, { ...a, hostKey, conn: c, hostLabel: placeTag(c) });
}

function dropAsk(a) {
  asks.delete(`${keyOf(a.conn ?? null)}|${a.id}`);
}

function configure() {
  const on = !!settings().notch;
  invoke("notch_window_configure", { enabled: on })
    .then(() => report(null))
    .catch((e) => report(String(e)));
  if (!approvals()) removeHooks();
  if (!on) {
    asks.clear();
    cards = [];
  }
}

function removeHooks() {
  invoke("notch_hook_remove", {}).catch(() => {});
  for (const [key, conn] of hosts) {
    if (key) invoke("notch_hook_remove", { conn }).catch(() => {});
  }
}

/// GUI only, desktop only (main.js): a browser page has no overlay to feed.
export function initNotch() {
  if (!isFeeder() || started) return;
  started = true;
  configure();
  onSettingsChange((patch) => {
    if ("notch" in patch || "notchApprovals" in patch) {
      configure();
      // Back on: the next load lists the hosts and installs the hook.
      if (settings().notch) window.dispatchEvent(new CustomEvent("sessions-refresh"));
    }
  });
  listen("notch://ask", (e) => {
    addAsk(e.payload, e.payload?.conn ?? null);
    push();
  });
  listen("notch://gone", (e) => {
    dropAsk(e.payload ?? {});
    push();
  });
  listen("notch://ready", () => push());
  window.addEventListener("program-status", () => push());
  listen("notch://open", async (e) => {
    const w = window.__TAURI__?.window?.getCurrentWindow?.();
    try {
      await w?.unminimize?.();
      await w?.show?.();
      await w?.setFocus?.();
    } catch {
      // The card still opens in the window as it is.
    }
    if (e.payload?.term) window.dispatchEvent(new CustomEvent("notch-open-pane", { detail: e.payload.term }));
    else window.dispatchEvent(new CustomEvent("notch-open-session", { detail: e.payload?.id }));
  });
}
