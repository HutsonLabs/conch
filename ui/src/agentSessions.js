// The Sessions view's decisions (the sidebar's third segment), kept pure so
// bun can pin them (ui/test/agentSessions.test.js); agentSessionsUi.js does
// the DOM and the IO.
//
// A session is a shell running an agent: a window in term.hut's tmux
// listing (shellPersist.listSessions, the Shell sessions panel's source)
// whose foreground program is Claude Code, Codex, Gemini or aider
// (agentIcons.agentOf). What it is doing is read off its screen — the text
// tmux_capture returns, the same read-only capture command blocks use — and
// off its tab's BEL mark. Reading only: nothing here, or in the view, answers
// a prompt, stops an agent or removes one (owner decision 2026-09-26,
// noAgentControl.test.js). A waiting card shows the ask; the answer is typed
// in the session's own terminal.
import { agentOf, terminalLook } from "./agentIcons.js";

/// The programs that make a shell a session. The other agentIcons entries
/// (nvim, lazygit, htop) are full-screen tools, not agents.
const AGENTS = new Set(["claude", "codex", "gemini", "aider"]);

export const STATUS_LABEL = {
  waiting: "waiting on you",
  working: "working",
  error: "error",
  done: "finished",
  idle: "idle",
};

/// Attention order: what needs you first.
const ORDER = { waiting: 0, error: 1, working: 2, done: 3, idle: 4 };

/// An agent quiet for less than this has just finished; longer, it is idle.
const RECENT_SECS = 10 * 60;

/// Claude Code's permission dialogs, by their header line: the tool, what it
/// wants to do, and whether the line under the header is the target.
const HEADERS = {
  "Bash command": { tool: "Bash", verb: "run" },
  "Edit file": { tool: "Edit", verb: "edit" },
  "Create file": { tool: "Write", verb: "create" },
  "Write file": { tool: "Write", verb: "create" },
  "Fetch": { tool: "WebFetch", verb: "fetch" },
  "Tool use": { tool: "MCP", verb: "use" },
};

const RULE = /^[\s╭╰]*─{3,}[\s─╮╯]*$/;
const QUESTION = /^Do you want to .*\?$/;
const FIRST_CHOICE = /^(?:❯\s*)?1\.\s+Yes\b/;
const CHOICE = /^(?:❯\s*)?\d+\.\s/;

/// A screen line without the dialog's box edges and dashed rules.
const clean = (line) => line.replace(/^[\s│]+|[\s│]+$/g, "").replace(/^[╌\s]+$/, "");

/// What an agent's screen says: { working, ask, error, subagents }.
///   working    the spinner's "esc to interrupt" (or cancel) is up
///   ask        the permission prompt on screen, if it is the last thing
///              there: { tool, verb, target } (verb null: an unknown dialog,
///              target its question)
///   error      an idle screen ending in an API error
///   subagents  running Tasks while working
export function readScreen(text) {
  const raw = String(text ?? "").split("\n");
  const lines = raw.map(clean);
  const working = /esc to (?:interrupt|cancel)/i.test(text ?? "");
  const tail = lines.filter(Boolean).slice(-12);
  return {
    working,
    ask: working ? null : findAsk(raw, lines),
    error: !working && tail.some((l) => /API Error/.test(l)),
    subagents: working ? countSubagents(lines) : 0,
  };
}

function findAsk(raw, lines) {
  let q = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (QUESTION.test(lines[i]) && FIRST_CHOICE.test(lines.slice(i + 1).find(Boolean) ?? "")) {
      q = i;
      break;
    }
  }
  if (q < 0) return null;
  // Anything but the choices below it: the prompt has scrolled into history.
  if (lines.slice(q + 1).some((l) => l && !CHOICE.test(l) && !RULE.test(l))) return null;
  const question = lines[q];
  for (let i = q - 1; i >= 0 && !RULE.test(raw[i]); i--) {
    const h = HEADERS[lines[i]];
    if (!h) continue;
    const target = lines.slice(i + 1, q).find(Boolean) ?? "";
    return { ...h, target };
  }
  return { tool: "Claude", verb: null, target: question };
}

function countSubagents(lines) {
  for (const l of lines) {
    const m = /(?:waiting on|running)\s+(\d+)\s+(?:sub)?agents?/i.exec(l) ?? /(\d+)\s+subagents?\s+(?:working|running)/i.exec(l);
    if (m) return Number(m[1]);
  }
  let n = 0;
  lines.forEach((l, i) => {
    if (!/^⏺\s*(?:Task|Agent)\(/.test(l)) return;
    const next = lines.slice(i + 1).find(Boolean) ?? "";
    if (!/^⎿\s*Done\b/.test(next)) n++;
  });
  return n;
}

/// One line for an ask: "Bash wants to run cargo publish -p provenance".
export const askText = (ask) => (!ask ? "" : ask.verb ? `${ask.tool} wants to ${ask.verb} ${ask.target}` : ask.target);

/// A card's status, from its window, its screen and its tab's BEL.
export function cardStatus({ dead = false, screen = null, rang = false, activity = null, now }) {
  if (dead || screen?.error) return "error";
  if (screen?.ask) return "waiting";
  if (screen?.working) return "working";
  if (rang) return "done";
  if (activity != null && now / 1000 - activity < RECENT_SECS) return "done";
  return "idle";
}

/// The agent's own title (agents title their task) without its spinner
/// glyph; the agent and project when it has none of its own.
export function sessionName(title, label, project) {
  const t = String(title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!t || t.toLowerCase() === String(label).toLowerCase()) return `${label} · ${project}`;
  return t;
}

/// The cards, one per agent shell, in listing order.
///
///   hosts    listSessions(): `[{ conn, sessions: [TmuxSession] }]`
///   open     tmuxPanes(): `connKey|session` → `{ termId, title, live, rang }`
///   screens  `connKey|session` → that window's captured screen text
///   keyOf    anchors.connKey; labelOf: conn → the host's name
export function sessionCards(hosts, open, screens, keyOf, labelOf, nowMs) {
  const cards = [];
  for (const { conn, sessions } of hosts ?? []) {
    const hostKey = conn ? keyOf(conn) : "";
    const host = labelOf(conn);
    const list = sessions ?? [];
    for (const s of list) {
      const id = `${hostKey}|${s.session}`;
      const tab = open?.get(id) ?? null;
      // The tab's title is the freshest; the listing's pane_title covers a
      // shell no tab here shows.
      const title = tab?.title || s.title || "";
      const agent = agentOf(s.command, title);
      if (!AGENTS.has(agent)) continue;
      const text = screens?.get(id);
      const screen = typeof text === "string" ? readScreen(text) : null;
      const status = cardStatus({ dead: s.dead, screen, rang: !!tab?.rang, activity: s.activity, now: nowMs });
      cards.push({
        id,
        name: sessionName(title, terminalLook(s.command, title).label, s.project),
        status,
        host,
        hostKey,
        conn,
        project: s.project,
        session: s.session,
        window: s.window,
        cwd: s.cwd,
        agent,
        activity: s.activity,
        shells: list.filter((x) => x.project === s.project).length,
        subagents: screen?.subagents ?? 0,
        ask: status === "waiting" ? screen.ask : null,
        tab,
      });
    }
  }
  return cards;
}

/// What needs you first, then the newest activity.
export const orderCards = (cards) =>
  [...cards].sort((a, b) => ORDER[a.status] - ORDER[b.status] || (b.activity ?? 0) - (a.activity ?? 0));

/// The filter bar, in Sessions: a session's name, project or host.
export function filterCards(cards, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return cards;
  return cards.filter((c) => [c.name, c.project, c.host].some((f) => String(f ?? "").toLowerCase().includes(q)));
}

/// The Sessions segment's count: sessions waiting on you.
export const waitingCount = (cards) => cards.filter((c) => c.status === "waiting").length;

/// "Group by server": `[host, cards]` in the order the hosts first appear.
export function groupCards(cards) {
  const g = new Map();
  for (const c of cards) {
    if (!g.has(c.host)) g.set(c.host, []);
    g.get(c.host).push(c);
  }
  return [...g];
}
