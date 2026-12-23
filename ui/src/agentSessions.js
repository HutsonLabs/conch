// The Sessions view's decisions (the sidebar's third segment), kept pure so
// bun can pin them (ui/test/agentSessions.test.js); agentSessionsUi.js does
// the DOM and the IO.
//
// A session is a shell running an agent: a pane in term.hut's listing
// (shellPersist.listSessions, the Shell sessions panel's source) whose
// foreground program is Claude Code, Codex, Gemini or aider
// (agentIcons.agentOf). What it is doing is read off Claude Code's own state
// (claude_state), off its screen — the text pane_capture reads from the
// pane's holder, a read-only snapshot — and off its tab's BEL mark. Nothing here answers a prompt (owner decision
// 2026-09-26, noAgentControl.test.js): a waiting card shows the ask and the
// answer is typed in the session's own terminal. Ending a session came back
// on 2026-11-01 (owner request): it stops the agent's shell, the same
// pane_kill the Shell sessions panel's Stop runs — endable and endPrompt
// below decide which cards can go and what the confirm says.
import { agentOf, terminalLook } from "./agentIcons.js";
import { sessionRef, holderTab, agentTab } from "./mobileRouter.js";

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

/// What an agent's screen says: { working, ask, error, subagents, streams,
/// lastLine }.
///   working    the spinner's "esc to interrupt" (or cancel) is up, or a
///              stream is still running behind an idle prompt
///   ask        the permission prompt on screen, if it is the last thing
///              there: { tool, verb, target } (verb null: an unknown dialog,
///              target its question)
///   error      an idle screen ending in an API error
///   subagents  running Tasks while the spinner is up
///   streams    the background workflows in the footer: [{ name, done,
///              total, elapsed }]
///   lastLine   what the agent last said: its last message's first line
///              (Claude Code's ⏺, Codex's •, at the left edge), or null
export function readScreen(text) {
  const raw = String(text ?? "").split("\n");
  const lines = raw.map(clean);
  const spinning = /esc to (?:interrupt|cancel)/i.test(text ?? "");
  const streams = readStreams(lines);
  const working = spinning || streams.some((s) => s.done < s.total);
  const tail = lines.filter(Boolean).slice(-12);
  return {
    working,
    ask: spinning ? null : findAsk(raw, lines),
    error: !working && tail.some((l) => /API Error/.test(l)),
    subagents: spinning ? countSubagents(lines) : 0,
    streams,
    lastLine: lastSaid(raw),
  };
}

/// The first line of the agent's last message: a line that starts with its
/// bullet at the left edge (an indented bullet is a list inside a message).
function lastSaid(raw) {
  for (let i = raw.length - 1; i >= 0; i--) {
    const m = /^[⏺•]\s+(.*\S)/.exec(raw[i]);
    if (m) return m[1].trim();
  }
  return null;
}

/// A workflow's progress line in Claude Code's footer:
///   ◯ responsive-audit-streams  ▱▱▱▱▰▰▱▱  3/11 · 7m08s · ↓ 1.4m tokens
/// Its status glyph varies with the run's state, so any one is allowed.
const STREAM = /^(?:\S\s+)?(\S.*?)\s+[▰▱]{3,}\s+(\d+)\/(\d+)(?:\s*·\s*(\d[\dhms]*))?/;

/// The footer sits under the prompt box, so only lines below the last
/// prompt count — a transcript that quotes a progress line (a capture, a
/// paste) is above it. A dialog in place of the prompt hides the footer too.
function readStreams(lines) {
  let p = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^❯/.test(lines[i])) {
      p = i;
      break;
    }
  }
  if (p < 0) return [];
  const out = [];
  for (const l of lines.slice(p + 1)) {
    const m = STREAM.exec(l);
    if (m) out.push({ name: m[1], done: Number(m[2]), total: Number(m[3]), elapsed: m[4] ?? "" });
  }
  return out;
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

/// A card's status, from its window, its screen, its tab's BEL and — when
/// the CLI's own state names its session — what the CLI says it is doing:
/// waiting on you, busy, idle at the prompt with a background shell still
/// running ("shell"), or idle with a stream still running.
export function cardStatus({ dead = false, screen = null, rang = false, activity = null, now, claude = null }) {
  if (dead || screen?.error) return "error";
  if (screen?.ask || claude?.status === "waiting") return "waiting";
  if (claude?.status === "busy" || claude?.status === "shell" || claude?.workflows?.some(running)) return "working";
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

// --- The CLI's own state (hut_core::claude_state) -----------------------------
//
// `claude_state` reads Claude Code's files on this machine: a session per
// live process (its *current* cwd, busy/idle, name), a background job's
// one-line detail, and each workflow's agents. It beats the screen wherever
// it reaches — a Stream fanned out behind an idle prompt is busy there — and
// the screen stays for what only it shows (the ask) and for SSH hosts whose
// conch-server can't read it. An SSH host's is read there, by its conch-server,
// against that host's process tree: a pane is matched by its holder's pid
// (panePid), the parent of the pane's shell. Claude Code's sessions file
// records nothing of a holder's (no HUT_PANE), so the process tree is the
// one link a holder pane has to its session.

const running = (wf) => !wf.finished && (!wf.agents.length || wf.agents.some((a) => !a.done));

const under = (dir, root) => !!dir && !!root && (dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`));

/// Does a session belong to this directory? Its repo (the main worktree's
/// root) or its cwd, either side of the other: a pane in the repo root
/// owns a session working in one of its worktrees.
const sameTree = (sess, dir) =>
  !!dir && [sess.repo, sess.cwd].some((d) => under(d, dir) || under(dir, d));

/// The pid claude_state resolves a pane by: its shell's where the listing
/// has it (this machine's), else its holder's, from the holder's window id
/// (`@h<pid>`, panes.rs list_line) — an SSH host's listing has only that,
/// and the holder is the shell's parent, so the claude under the shell is
/// under it too. Null for a legacy pane on a host (a tmux window id).
export function panePid(s) {
  if (s?.pid != null) return s.pid;
  const m = /^@h(\d+)$/.exec(s?.window ?? "");
  return m ? Number(m[1]) : null;
}

/// The session a pane runs, or null.
///
/// A pane whose claude has a sessions file is that session — the process
/// tree said so. A `claude agents` client shows one background job, named
/// in its title; several sessions may carry a name, so the one in the
/// pane's directory wins, then a background job (that's what clients show),
/// then the most recently active. Its list view ("2 awaiting input · claude
/// agents") shows no one session.
export function matchClaude(s, title, state) {
  const pid = panePid(s);
  const pane = pid == null ? null : state?.panes?.find((p) => p.panePid === pid);
  if (!pane) return null;
  const sessions = state.sessions ?? [];
  if (pane.sessionPid != null) return sessions.find((x) => x.pid === pane.sessionPid) ?? null;
  if (!pane.client) return null;
  const name = String(title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim().toLowerCase();
  if (!name || /claude agents$/.test(name)) return null;
  const score = (x) => (sameTree(x, s.cwd) ? 4 : 0) + (x.kind === "bg" ? 2 : 0);
  return sessions
    .filter((x) => x.name?.toLowerCase() === name)
    .sort((a, b) => score(b) - score(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null;
}

/// What a tool call does to its target, for "Bash wants to run …".
const VERBS = { Bash: "run", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write", WebFetch: "fetch", Read: "read" };

/// A busy session's call in flight, as what it's doing.
const DOING = {
  Bash: "running a command", Edit: "editing files", MultiEdit: "editing files", NotebookEdit: "editing a notebook",
  Write: "writing files", Read: "reading files", Grep: "searching", Glob: "searching", WebFetch: "fetching a page",
  WebSearch: "searching the web", Agent: "running subagents", Task: "running subagents", Workflow: "starting a stream",
};

/// The CLI's reasons for waiting that are not a tool call, in words.
const WAITING = {
  "input needed": ["input needed", "Needs your input in its terminal"],
  "dialog open": ["dialog open", "A dialog is open in its terminal"],
  "sandbox request": ["network access", "A sandboxed command wants network access"],
  "worker request": ["subagent asks", "A subagent needs your approval"],
  "goal proposal": ["goal proposed", "Proposed a session goal"],
};

/// The ask a waiting session puts to you, from its call in flight: a
/// question with its options, a plan to approve, a tool to allow — or, when
/// it waits on something else, the CLI's own words for it.
export function claudeAsk(sess) {
  if (sess?.status !== "waiting") return null;
  const p = sess.pending;
  const toolAsk = !["dialog open", "sandbox request", "worker request", "goal proposal"].includes(sess.waitingFor);
  if (p && toolAsk) {
    if (p.question) return { kind: "question", tool: "Claude", verb: null, target: p.question, options: p.options ?? [], more: p.more ?? 0 };
    if (p.tool === "ExitPlanMode") return { kind: "plan", tool: "Claude", verb: null, target: "Approve the plan?" };
    return { kind: "permission", tool: p.tool, verb: VERBS[p.tool] ?? "use", target: p.target ?? "" };
  }
  return { kind: "input", tool: "Claude", verb: null, target: sess.jobNeeds ?? WAITING[sess.waitingFor]?.[1] ?? "Needs you in its terminal" };
}

/// The status, qualified: what kind of working or waiting this is, for the
/// card's chip. Null when there is nothing to add to the plain status.
export function claudeDoing(sess, status, ask) {
  if (status === "waiting") {
    if (ask?.kind === "question") return "question for you";
    if (ask?.kind === "plan") return "plan to approve";
    if (ask?.verb) return `approve ${ask.tool}`;
    return WAITING[sess?.waitingFor]?.[0] ?? null;
  }
  if (status !== "working" || !sess) return null;
  if (sess.status === "busy") {
    const t = sess.pending?.tool;
    return !t ? "thinking" : DOING[t] ?? `using ${t}`;
  }
  if (sess.status === "shell") return "background shell";
  if (sess.workflows?.some(running)) return "stream running";
  return null;
}

/// "7m08s", "1h02m": how long a stream has run.
export function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}h${pad(m)}m` : m ? `${m}m${pad(s % 60)}s` : `${s}s`;
}

const base = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();

/// A session's workflows as the card's stream rows: progress, and the
/// agents still running with the worktree each one works in.
export const claudeStreams = (sess, nowMs) => (sess?.workflows ?? []).map((wf) => ({
  name: wf.name,
  done: wf.agents.filter((a) => a.done).length,
  total: wf.agents.length,
  elapsed: wf.startedAt ? elapsed(nowMs - wf.startedAt) : "",
  running: wf.agents.filter((a) => !a.done).map((a) => ({ label: a.label ?? a.id, worktree: a.worktree ?? null })),
  live: running(wf),
}));

/// Where a session works, when that isn't its repo's root: the linked
/// worktree's name and branch — a worktree, filed under its project.
export const claudeWhere = (sess) =>
  sess?.worktree ? { worktree: base(sess.worktree), branch: sess.branch ?? null, path: sess.worktree } : null;

/// The term.hut project a directory belongs to: the deepest local project
/// holding the session's repo, else its cwd. `places`: `[{ path, project }]`.
export function placeFor(sess, places) {
  for (const dir of [sess.repo, sess.cwd]) {
    const hit = (places ?? []).filter((p) => under(dir, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (hit) return hit;
  }
  return null;
}

/// Claude sessions no pane here shows — background jobs, a session in some
/// other terminal — that work in one of a host's projects (or one of its
/// worktrees). Read-only, like every card: opening one switches to its
/// project; the agent itself is attached with `claude agents`.
///
/// `label` names the host; `hostKey` (anchors.connKey) and `conn` say which:
/// this machine's (the default, "" and null) or a server's, whose
/// conch-server read `state` there. A server's card ids carry its key, so two
/// servers' sessions never collide.
export function backgroundCards(state, taken, places, label, nowMs, { hostKey = "", conn = null } = {}) {
  const cards = [];
  for (const sess of state?.sessions ?? []) {
    if (taken.has(sess.sessionId)) continue;
    const place = placeFor(sess, places);
    if (!place) continue;
    const status = cardStatus({ claude: sess, activity: sess.updatedAt ? sess.updatedAt / 1000 : null, now: nowMs });
    const streams = claudeStreams(sess, nowMs);
    const ask = status === "waiting" ? claudeAsk(sess) : null;
    cards.push({
      id: hostKey ? `claude|${hostKey}|${sess.sessionId}` : `claude|${sess.sessionId}`,
      name: sess.name || base(sess.cwd),
      status,
      host: label,
      hostKey,
      conn,
      project: place.project,
      session: null,
      window: null,
      cwd: sess.cwd,
      // Where the agent itself works (claude_state follows it into a
      // worktree): what auto-land (autoLand.js) lands.
      agentCwd: sess.cwd ?? null,
      agent: "claude",
      background: true,
      activity: sess.updatedAt ? sess.updatedAt / 1000 : null,
      shells: 0,
      subagents: streams.reduce((n, st) => n + st.running.length, 0),
      streams,
      where: claudeWhere(sess),
      detail: status === "working" ? sess.jobDetail ?? null : null,
      // No screen to read: the job's own line for what it needs, else what
      // it is doing.
      lastLine: (status === "waiting" ? sess.jobNeeds : null) ?? sess.jobDetail ?? null,
      holder: null,
      doing: claudeDoing(sess, status, ask),
      running: status === "working" ? sess.shells ?? [] : [],
      claudeId: sess.sessionId,
      // What ⌘⇧Y review roots and counts from (agentModel.reviewTarget).
      repo: sess.repo ?? null,
      startedAt: sess.startedAt ?? null,
      ask,
      tab: null,
    });
  }
  return cards;
}

/// The cards, one per agent shell, in listing order.
///
///   hosts    listSessions(): `[{ conn, sessions: [PaneSession] }]`
///   open     persistentPanes(): `connKey|session` → `{ termId, title, live, rang }`
///   screens  `connKey|session` → that pane's screen text, where known
///   keyOf    anchors.connKey; labelOf: conn → the host's name
///   claude   claude_state() per host (hostKey → state, "" for this
///            machine), or this machine's alone, or null
export function sessionCards(hosts, open, screens, keyOf, labelOf, nowMs, claude = null) {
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
      // Each host's state is read against its own process tree.
      const state = claude instanceof Map ? claude.get(hostKey) : conn ? null : claude;
      const sess = matchClaude(s, title, state);
      // A host's listing has no last-output time; its Claude's own record
      // of the session does.
      const activity = s.activity ?? (sess?.updatedAt ? sess.updatedAt / 1000 : null);
      const status = cardStatus({ dead: s.dead, screen, rang: !!tab?.rang, activity, now: nowMs, claude: sess });
      const fromFiles = sess?.workflows?.length ? claudeStreams(sess, nowMs) : null;
      // The files know a question the screen parser doesn't; the screen
      // still has the ask when the files don't reach (SSH, unmatched).
      const ask = status === "waiting" ? claudeAsk(sess) ?? screen?.ask ?? null : null;
      const streams = fromFiles ?? screen?.streams ?? [];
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
        agentCwd: sess?.cwd ?? s.cwd ?? null,
        agent,
        activity,
        // Which device's pane this is, on a server (agentPanes): `{ install,
        // mine }`, null on this machine. Another device's pane is shown,
        // never ended from here.
        holder: s.holder ?? null,
        // What the agent last said, off its screen, where read.
        lastLine: screen?.lastLine ?? null,
        // The pane's process has exited (status stays "error", which the
        // desktop shows as it always has): the iPhone reads it as
        // "Ended · 21:27" (mobileStates.js), at its last activity, in ms.
        ended: !!s.dead,
        endedAt: s.dead && s.activity != null ? s.activity * 1000 : null,
        shells: list.filter((x) => x.project === s.project).length,
        // A stream's unfinished agents run as subagents do, behind an idle prompt.
        subagents: (screen?.subagents ?? 0) + streams.reduce((n, st) => n + Math.max(0, st.total - st.done), 0),
        streams,
        where: claudeWhere(sess),
        detail: status === "working" ? sess?.jobDetail ?? null : null,
        doing: claudeDoing(sess, status, ask),
        running: status === "working" ? sess?.shells ?? [] : [],
        claudeId: sess?.sessionId ?? null,
        repo: sess?.repo ?? null,
        startedAt: sess?.startedAt ?? null,
        ask,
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

/// Can this card be ended from the view? Only one with a shell behind it: a
/// background job (no pane here) has nothing for pane_kill to reach, and
/// another device's pane on a server is that device's to end.
export const endable = (c) => !!c?.session && !c.background && c.holder?.mine !== false;

// --- Every server's panes (the phone's agents) --------------------------------

/// A holder's name: `hut_<install>_<paneKey>`, or `hut_<paneKey>` for a pane
/// the host's own desktop runs (hostLayout.js parseHolder).
const HOLDER = /^hut_(?:([a-z0-9]{4,24})_)?(sh_[a-z0-9]{6,32})$/;

/// A server's panes as the agents read wants them, from its listing
/// (shellReconcile.parseWindows(pane_list_remote, installId)): this
/// install's (`paneKey` set) and every other device's holder — the
/// server's own desktop's, a laptop's — each marked `holder: { install,
/// mine }`, in listSessions's row shape. Windows outside our namespace are
/// left out. Separate from listSessions, whose rows the Shell sessions
/// panel and its orphan sweep scope to this install alone.
export function agentPanes(windows, installId) {
  const out = [];
  for (const w of windows ?? []) {
    const m = HOLDER.exec(w?.name ?? "");
    if (!w?.paneKey && !m) continue;
    const install = m ? m[1] ?? null : installId ?? null;
    out.push({
      window: w.id, session: w.name, project: w.project ?? "", dead: !!w.dead,
      pid: null, activity: null, clients: null, command: w.command ?? null, cwd: w.cwd ?? null,
      holder: { install, mine: !!w.paneKey && !!installId },
    });
  }
  return out;
}

/// The ref the phone opens a card by (mobileRouter.js sessionRef): its
/// server, the project's anchor, and a pane by its holder's name or a
/// paneless agent (a background Claude session, a detached agent) by its
/// id. Null without a project here to put it under, or for this machine's
/// card (the phone has no machine of its own).
export function cardRef(card, anchor) {
  if (!anchor?.id || !card?.hostKey) return null;
  if (card.session) return sessionRef(card.hostKey, anchor.id, holderTab(card.session));
  const id = card.claudeId ?? card.agentId ?? null;
  return id ? sessionRef(card.hostKey, anchor.id, agentTab(id)) : null;
}

/// The cards "End finished and idle sessions" reaches: nothing in flight,
/// nothing waiting on you.
export const restingCards = (cards) => cards.filter((c) => endable(c) && (c.status === "done" || c.status === "idle"));

/// The confirm before ending sessions. Always asked: an agent's context is
/// what goes with it. Names a working or waiting one, since that is work cut
/// off mid-way.
export function endPrompt(cards) {
  const n = cards.length;
  const busy = cards.filter((c) => c.status === "working" || c.status === "waiting");
  const open = cards.filter((c) => c.tab).length;
  const head = n === 1
    ? `This stops ${cards[0].agent ?? "the agent"} and its shell in ${cards[0].project}.`
    : `This stops ${n} agents and their shells.`;
  const mid = !busy.length ? ""
    : busy.length === 1 ? ` “${busy[0].name}” is ${STATUS_LABEL[busy[0].status]}.`
    : ` ${busy.length} of them are working or waiting on you.`;
  const tail = open ? ` ${open === 1 ? "A tab showing one says" : `${open} tabs showing them say`} it exited.` : "";
  return {
    title: n === 1 ? `End “${cards[0].name}”?` : `End ${n} sessions?`,
    body: head + mid + tail,
    confirmLabel: n === 1 ? "End" : `End ${n}`,
  };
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
