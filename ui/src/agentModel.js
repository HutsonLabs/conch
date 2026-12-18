// One model of "the agents at work", whichever way they run — kept pure so
// bun pins it (ui/test/agentModel.test.js); agentStore.js does the IO.
//
// term.hut has two kinds of agent:
//
//   a session   an agent TUI (claude, codex, gemini, aider) in a terminal
//               shell, read off the pane listing, its screen and Claude
//               Code's own files (agentSessions.js sessionCards), plus the
//               Claude sessions no pane here shows (backgroundCards)
//   detached    a `conch agent run` agent (⌘⇧N, the Sessions view's +, cron):
//               nohup'd behind a FIFO in ~/.term-hut/agents/<id>/, listed by
//               agents_list
//
// They used to live in two models that never met: the Sessions view showed
// only the first, while ⌘⇧Y review, the phone's pills and its "waiting on
// you" read only the second. Here both become the same card (the Sessions
// view's shape, agentSessions.js), so every surface reads one list:
// the Sessions view, the notch, the phone's project and server rows, and
// ⌘⇧Y, which reviews a session's edits through local history's credit of
// its transcript (hut_core::history, `claude:<sessionId>`) exactly as it
// reviews a detached agent's.
//
// Nothing here stops, forgets or answers an agent (noAgentControl.test.js).
import { STATUS_LABEL, placeFor } from "./agentSessions.js";

/// A detached agent quiet for less than this is "finished"; a dead one
/// older than this is history, not a card (review still finds it).
const RECENT_SECS = 10 * 60;

const base = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();

/// One agents_list row's status: mid-turn is working; between turns it has
/// finished (recently) or is idle; dead and recent is finished.
export function detachedStatus(row, nowMs) {
  const quiet = row?.mtime != null ? nowMs / 1000 - row.mtime : Infinity;
  if (row?.live === true) {
    if (row.midTurn) return "working";
    // Spawned and not yet through its first turn: it is starting work.
    if (!row.turns) return quiet < RECENT_SECS ? "working" : "idle";
    return quiet < RECENT_SECS ? "done" : "idle";
  }
  return quiet < RECENT_SECS ? "done" : null;
}

/// A host's detached agents as cards: the live ones, and the dead ones that
/// finished moments ago. `places`: that host's projects, `[{ path, project }]`
/// (agentSessions.placeFor).
export function detachedCards(rows, { conn = null, hostKey = "", host = "", places = [], nowMs }) {
  const cards = [];
  for (const row of rows ?? []) {
    if (!row?.id) continue;
    const status = detachedStatus(row, nowMs);
    if (!status) continue;
    const cwd = row.meta?.cwd ?? null;
    const place = cwd ? placeFor({ cwd }, places) : null;
    cards.push({
      id: `agent|${hostKey}|${row.id}`,
      name: row.meta?.label || base(cwd) || row.id,
      status,
      host,
      hostKey,
      conn,
      project: place?.project ?? base(cwd),
      session: null,
      window: null,
      cwd,
      agentCwd: cwd,
      agent: row.meta?.runtime || "claude",
      background: true,
      detached: true,
      agentId: row.id,
      activity: row.mtime ?? null,
      shells: 0,
      subagents: 0,
      streams: [],
      where: null,
      detail: null,
      doing: status === "working" ? (row.turns ? `turn ${row.turns + 1}` : "starting") : null,
      running: [],
      claudeId: null,
      ask: null,
      tab: null,
      row,
    });
  }
  return cards;
}

/// Is `dir` the anchor's directory or under it?
const under = (dir, root) => {
  if (!dir || !root) return false;
  const r = root.replace(/\/+$/, "");
  return dir === r || dir.startsWith(`${r}/`);
};

/// The project (anchor) a card works in: on the card's host, the deepest
/// anchor holding the agent's directory (or its pane's), else the one its
/// pane's listing names. `anchors`: `[{ id, path, connection, project? }]`;
/// `keyOf`: anchors.connKey.
export function anchorOfCard(card, anchors, keyOf) {
  const mine = (anchors ?? []).filter((a) => (a.connection ? keyOf(a.connection) : "") === (card.hostKey ?? ""));
  for (const dir of [card.agentCwd, card.cwd]) {
    const hit = mine.filter((a) => under(dir, a.path)).sort((x, y) => y.path.length - x.path.length)[0];
    if (hit) return hit;
  }
  return mine.find((a) => a.project && a.project === card.project) ?? null;
}

/// The cards in one project: a card that knows its project (agentStore.js
/// sets `anchorId`, null for none) is placed by it; one that doesn't is
/// placed by `anchorOfCard`.
export function cardsOfAnchor(cards, anchorId, anchors, keyOf) {
  return (cards ?? []).filter((c) => (c.anchorId !== undefined ? c.anchorId : anchorOfCard(c, anchors, keyOf)?.id ?? null) === anchorId);
}

/// Per project: how many agents wait on you and how many work — across
/// every project and host the cards reach, not just the open one.
/// → Map anchor id → { waiting, working }
export function projectCounts(cards, anchors, keyOf) {
  const out = new Map();
  for (const c of cards ?? []) {
    if (c.status !== "waiting" && c.status !== "working") continue;
    const a = anchorOfCard(c, anchors, keyOf);
    if (!a) continue;
    const n = out.get(a.id) ?? { waiting: 0, working: 0 };
    n[c.status] += 1;
    out.set(a.id, n);
  }
  return out;
}

/// What ⌘⇧Y reviews for a card: the detached agent's own row, or — for a
/// Claude Code session — a row of the same shape whose id is the one local
/// history credits the session's changes to (`claude:<sessionId>`), rooted
/// at its worktree (else repo, else cwd), counted from the process's start.
/// Null for a session whose agent leaves no transcript we read (codex, …).
export function reviewTarget(card) {
  if (!card) return null;
  if (card.detached) return card.row ? { ...card.row, conn: card.conn ?? null } : null;
  if (!card.claudeId) return null;
  const root = card.where?.path ?? card.repo ?? card.agentCwd ?? card.cwd;
  if (!root) return null;
  return {
    id: `claude:${card.claudeId}`,
    kind: "session",
    conn: card.conn ?? null,
    live: card.status === "working" || card.status === "waiting",
    state: STATUS_LABEL[card.status] ?? card.status,
    mtime: card.activity ?? null,
    meta: {
      cwd: root,
      label: card.name,
      started_at: card.startedAt ? Math.floor(card.startedAt / 1000) : undefined,
    },
  };
}

/// Attention order for picking one: waiting, working, then the newest.
const RANK = { waiting: 0, working: 1, error: 2, done: 3, idle: 4 };

/// ⌘⇧Y's agent for a project: the anchor's bound agent if a card is it,
/// else the reviewable card in the project that most needs you (waiting,
/// working, then the most recently active). Null when no card there has a
/// review target — the caller falls back to agents_list's older agents.
export function reviewPick(cards, anchor, keyOf) {
  if (!anchor) return null;
  const here = (cards ?? []).filter((c) => reviewTarget(c) && anchorOfCard(c, [anchor], keyOf));
  const bound = anchor.agentId && here.find((c) => c.agentId === anchor.agentId);
  if (bound) return bound;
  return [...here].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || (b.activity ?? 0) - (a.activity ?? 0))[0] ?? null;
}

/// The cards the notch and auto-land go by: the sessions (auto-land polls
/// the detached agents itself; the notch shows terminals to answer in).
export const sessionOnly = (cards) => (cards ?? []).filter((c) => !c.detached);

/// Is a scheduled pass of the agent poll (agentStore.js) worth running?
/// Only while something can show its cards: the page, or the notch, which
/// shows them over any app. Hidden with the notch off, the poll parks.
export const passWanted = ({ hidden, notch }) => !hidden || !!notch;

/// Should a pane's screen be read again? Only when something could have
/// changed it since the last read: its open tab here (in the workspace in
/// front) has painted output since (`outSeq`), or — no tab — the listing's last-output second is not
/// one the last read had already seen whole. With neither (an SSH host's
/// pane no tab shows), always. `last`: the previous read's `{ sig }`.
export function captureSig(row, tab, startSec) {
  // Only a tab of the workspace in front: a parked one's stream may wait.
  if (tab?.live && Number.isFinite(tab.outSeq)) return `o${tab.outSeq}`;
  // Output in the same second as the read may have landed after it.
  if (row?.activity != null && row.activity < startSec) return `a${row.activity}`;
  return null;
}

/// The line ⌥⌘T types into its new tab: the resolved `claude`, quoted for
/// the shell, else the bare name for the shell to find.
export function agentCommand(bin) {
  const b = String(bin ?? "").trim();
  if (!b) return "claude";
  return /^[\w@%+=:,./-]+$/.test(b) ? b : `'${b.replace(/'/g, "'\\''")}'`;
}
