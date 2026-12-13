// Auto-land's IO (the rules are autoLand.js's, pure and bun-tested): watch
// agents go idle and land their jj workspaces, and land one on demand (the
// breadcrumb's Land now, titlebar.js).
//
// Two sources say when an agent goes idle, both already read for other
// views: the Sessions view's cards (agentSessionsUi.js hands each read here,
// noteSessionCards: Claude sessions in panes and background jobs, on this
// Mac and on each SSH host reached), and the detached agents' listing
// (agents_list's turns/midTurn), polled here while auto-land is on. The
// land itself is hut_core::land on the workspace's own host (`jj_land`,
// auto): kit merge or the native steps, or, when kit's Claude hooks are
// installed there, only a report of what they did. The `autoLand` setting
// (Settings ▸ Git) turns the automatic half off; transitions are still
// tracked so turning it back on never lands stale idles.
import { invoke } from "./tauri.js";
import { toast } from "./toast.js";
import { getSetting } from "./settings.js";
import { connKey } from "./anchors.js";
import { agentPhase, cardPhase, idleTransitions, landToast, workspaceOf } from "./autoLand.js";

/// How often the detached agents' listing is read for turn ends.
const AGENTS_MS = 10000;

let cardPhases = new Map();
let agentPhases = new Map();
/// The hosts the Sessions view last saw (`hostKey` → conn): the detached
/// agents are read on each of them.
const hosts = new Map([["", null]]);
/// Lands running, by `hostKey|workspace root`: one at a time per workspace.
const inflight = new Set();
let timer = null;

const on = () => getSetting("autoLand") !== false;

/// Land `path`'s jj workspace on its target. `auto`: an agent just went idle
/// there (kit's hooks, when installed, have landed it and this only reports).
/// Toasts the outcome; resolves with the report, or null.
export async function landWorkspace(path, conn, { auto = false, claude = true } = {}) {
  const ws = workspaceOf(path);
  const id = `${conn ? connKey(conn) : ""}|${ws?.root ?? path}`;
  if (inflight.has(id)) return null;
  inflight.add(id);
  try {
    const r = await invoke("jj_land", { path: ws?.root ?? path, auto, onto: null, claude, conn: conn ?? null });
    const t = landToast(r, { manual: !auto });
    if (t) toast(t.text, t.tone);
    if (r?.outcome === "landed") {
      for (const root of [ws?.root ?? path, ws?.repo].filter(Boolean)) {
        invoke("git_status_poke", { root, conn: conn ?? null }).catch(() => {});
      }
    }
    window.dispatchEvent(new CustomEvent("jj-landed", { detail: { path, report: r } }));
    return r;
  } catch (e) {
    toast(`Landing ${ws?.slug ?? path} failed: ${e}`, "err");
    return null;
  } finally {
    inflight.delete(id);
  }
}

/// The Sessions view's latest cards (agentSessionsUi.js load): land the
/// workspaces whose agent just went idle.
export function noteSessionCards(cards) {
  for (const c of cards ?? []) if (c.hostKey && c.conn) hosts.set(c.hostKey, c.conn);
  const entries = (cards ?? []).map((c) => ({
    key: c.id, phase: cardPhase(c.status), cwd: c.agentCwd ?? c.cwd, conn: c.conn ?? null, connKey: c.hostKey ?? "",
    claude: c.agent === "claude",
  }));
  const { next, land } = idleTransitions(cardPhases, entries);
  cardPhases = next;
  if (!on()) return;
  for (const e of land) landWorkspace(e.workspace.root, e.conn, { auto: true, claude: e.claude });
}

/// One read of every known host's detached agents.
async function pollAgents() {
  try {
    if (!on()) return;
    const entries = [];
    await Promise.all([...hosts].map(async ([key, conn]) => {
      const rows = await invoke("agents_list", { conn }).catch(() => null);
      for (const row of rows ?? []) {
        entries.push({
          key: `${key}|${row.id}`, phase: agentPhase(row), cwd: row.meta?.cwd ?? null, conn, connKey: key,
          claude: (row.meta?.runtime ?? "claude") === "claude",
        });
      }
    }));
    const { next, land } = idleTransitions(agentPhases, entries);
    agentPhases = next;
    for (const e of land) landWorkspace(e.workspace.root, e.conn, { auto: true, claude: e.claude });
  } finally {
    timer = setTimeout(pollAgents, AGENTS_MS);
  }
}

/// Start watching the detached agents (main.js, once).
export function initAutoLand() {
  if (timer) return;
  timer = setTimeout(pollAgents, 0);
}
