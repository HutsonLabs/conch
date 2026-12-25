// The iPhone's project screen, Sessions, pure (design/iphone/project.html A;
// design/plans/iphone-redesign.md §3 "Project", PJ1; pinned by
// ui/test/mobileProjectModel.test.js). What the screen says, with no DOM:
//
//   the header     the name (the large title), the branch capsule with ↑ / ↓
//                  against its upstream (it opens the branch sheet, PJ4), the
//                  server with its health as a shape (and a word when it
//                  isn't connected: never colour alone)
//   the segments   Sessions · Files · Changes, 40pt drawn and 44pt to the
//                  finger (Q17); Sessions carries the waiting badge, Changes
//                  the count, Files nothing; the last one is remembered per
//                  project on this device (mobileStore `projectSeg`)
//   the rows       agents first, in the session order (mobileTabs.js
//                  mergeTabs), then the agents no tab here shows (another
//                  device's pane, a detached agent; what needs you first),
//                  then the shells. An agent: the shape in the lead, the word
//                  in the meta with its branch, its own last line (a waiting
//                  one quotes its question). A shell: running gets the ring
//                  and its command, idle just says "At the prompt"
//   VoiceOver      one sentence per row (accessibility.html H's order:
//                  name, state, the line, when)
//   the actions    New shell (glass) and New agent (the one primary, Q11)
//
// Nothing here approves, stops or deletes an agent: a row opens the
// session, where you answer in the agent's own TUI.
import { stateOf } from "./mobileStates.js";
import { tabDot } from "./mobileTabs.js";

/// The segmented control: 40pt drawn, a 44pt hit (Q17, `.m-slop`).
export const SEG_DRAWN = 40;
export const SEG_HIT = 44;
/// The bottom actions' height (project A note 5: 54pt, in the thumb zone).
export const ACTION_H = 54;
/// A row is never shorter than this (kit.css `.row`).
export const ROW_MIN = 60;

export const SEGMENTS = [
  { id: "sessions", title: "Sessions" },
  { id: "files", title: "Files" },
  { id: "changes", title: "Changes" },
];
const SEG_IDS = SEGMENTS.map((s) => s.id);
const isSeg = (s) => SEG_IDS.includes(s);

/// The segment to show: the route's own when it names Files or Changes (a
/// link, Search), else the one this project was last on, else Sessions.
/// A plain open (the route says Sessions) goes back to where you were.
export function resolveSeg(routeSeg, remembered) {
  if (isSeg(routeSeg) && routeSeg !== "sessions") return routeSeg;
  return isSeg(remembered) ? remembered : "sessions";
}

/// The remembered segments with `project`'s set to `seg` (a copy).
export function rememberSeg(map, project, seg) {
  const base = map && typeof map === "object" && !Array.isArray(map) ? map : {};
  if (!isSeg(seg) || !project) return { ...base };
  return { ...base, [project]: seg };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// The header: `{ title, branch: { name, ab, label } | null, server: {
/// name, glyph, tone, word, label } }`. `serverState` is the server's
/// remoteStatus entry (`{ state }`).
export function headerModel({ name, branch = null, ahead = 0, behind = 0, server = "", serverState = null } = {}) {
  let b = null;
  if (branch) {
    const up = ahead > 0 ? `↑${ahead}` : "";
    const down = behind > 0 ? `↓${behind}` : "";
    const counts = [ahead > 0 ? `${ahead} ahead` : "", behind > 0 ? `${behind} behind` : ""].filter(Boolean);
    b = {
      name: branch,
      ab: [up, down].filter(Boolean).join(" "),
      label: `Branch ${[branch, ...counts].join(", ")}. Branches and worktrees`,
    };
  }
  const st = stateOf(serverState ?? {});
  const up = st.kind === "done";
  return {
    title: name ?? "",
    branch: b,
    server: {
      name: server ?? "",
      glyph: st.glyph,
      tone: st.tone,
      // A connected server is the dot alone (project A); anything else says
      // what it is, so health is never colour alone.
      word: up ? "" : st.word,
      label: `Server ${server}, ${st.label}`,
    },
  };
}

/// The segmented control, in order, with what each carries.
export function segmentsModel({ seg = "sessions", waiting = 0, changes = 0 } = {}) {
  return SEGMENTS.map(({ id, title }) => {
    let badge = null;
    if (id === "sessions" && waiting > 0) badge = { n: waiting, kind: "waiting", label: `${waiting} waiting` };
    if (id === "changes" && changes > 0) badge = { n: changes, kind: "count", label: plural(changes, "change") };
    return { id, title, selected: id === seg, badge, label: badge ? `${title}, ${badge.label}` : title };
  });
}

// --- the rows -----------------------------------------------------------------

/// An ask as one line (agentSessions.js askText's form).
const askLine = (ask) => (!ask ? "" : ask.verb ? `${ask.tool} wants to ${ask.verb} ${ask.target}` : String(ask.target ?? ""));

/// An agent card's last line: its own, its question, the listing's (a
/// detached agent's meta, which says more than its turn count), what it's
/// doing, the job's detail; else null.
export function lineOf(card) {
  if (!card || typeof card !== "object") return null;
  const pick = [card.lastLine, askLine(card.ask), card.row?.meta?.lastLine, card.doing, card.detail];
  for (const v of pick) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
}

/// Relative time as the rows draw it: "now", "2m", "1h", "1d".
export function ago(ms, nowMs) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/// …and as VoiceOver says it: "just now", "2 minutes ago".
export function spokenAgo(ms, nowMs) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${plural(m, "minute")} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${plural(h, "hour")} ago`;
  return `${plural(Math.floor(h / 24), "day")} ago`;
}

const CLAUDE_TITLE = /^[^\w\s]?\s*claude( code)?\b/i;
const STATUS_RANK = { waiting: 0, working: 1, done: 2, ended: 3, error: 4, unknown: 5 };
const cardMs = (c) => (typeof c?.activity === "number" ? c.activity * 1000 : null);

/// An agent's tab goes by the agent's name ("claude"), as the mockups write
/// it, while its title is only the product's ("Claude Code"); a task title
/// or a rename stays.
const agentName = (title, agent) => {
  const t = String(title ?? "").trim();
  if (!t || /^[^\w\s]?\s*claude( code)?$/i.test(t)) return agent || "claude";
  return t;
};

/// The state of a tab's agent without a card: its title's frame (✳ idle at
/// its prompt is waiting on you, a spinner is working), else done.
function tabAgentState(t) {
  const dot = tabDot({ owner: "term" }, t.state ?? null);
  return stateOf({ status: dot === "wait" ? "waiting" : dot === "run" ? "working" : "done" });
}

function agentRow({ ref, name, card, state, nowMs, branch, here = false, end }) {
  const st = state ?? stateOf(card);
  const at = cardMs(card);
  // An agent in a tab here with nothing saying otherwise works on the
  // project's own branch.
  const own = card?.where?.branch ?? card?.row?.meta?.branch ?? card?.branch ?? (here ? branch : null);
  return {
    kind: "agent",
    ref: ref ?? null,
    name,
    state: st,
    line: lineOf(card),
    quote: st.kind === "waiting",
    branch: own,
    worktree: !!(own && branch && own !== branch),
    end,
    time: ago(at, nowMs),
    spoken: spokenAgo(at, nowMs),
  };
}

const RUNNING = { ...stateOf({ status: "working" }), word: "Running", label: "running" };

/// The Sessions segment's rows.
///
///   tabs     the project's terminal tabs in the session order:
///            `{ ref, title, agent, state: { title, running, command? },
///            cwd?, card? }` (terminals.js tabStates; `card` the agent card
///            this tab shows, when it's known)
///   cards    the project's agent cards no tab here shows
///   session  ref → its full session ref (mobileRouter.js sessionRef)
///   end      (a tab's, a card's) what its ✕ ends, passed through
///            (mobileEndSession.js); none, no ✕
///   branch   the project's branch: an agent on another is in a worktree
///
/// → `{ agents, shells, waiting }`.
export function sessionRows({ tabs = [], cards = [], nowMs = Date.now(), branch = null, session = (r) => r } = {}) {
  const agents = [];
  const shells = [];
  for (const t of tabs ?? []) {
    const agent = t.agent ?? t.state?.agent ?? t.card?.agent ?? (CLAUDE_TITLE.test(t.title ?? "") || CLAUDE_TITLE.test(t.state?.title ?? "") ? "claude" : null);
    const ref = session(t.ref);
    if (agent) {
      agents.push(agentRow({
        ref, name: agentName(t.title, agent), card: t.card ?? null,
        state: t.card ? stateOf(t.card) : tabAgentState(t), nowMs, branch, here: true, end: t.end,
      }));
      continue;
    }
    const running = !!t.state?.running;
    const cmd = String(t.state?.command ?? (running ? t.state?.title : "") ?? "").trim();
    // A running shell's title is usually its command (the shell sets it):
    // the command goes on the line, and the title says what it is.
    const title = String(t.title ?? "").trim();
    shells.push({
      kind: "shell",
      ref,
      end: t.end,
      name: title && !(cmd && title === cmd) ? title : "Shell",
      cwd: t.cwd ?? null,
      running,
      state: running ? RUNNING : { kind: "idle", word: "At the prompt", glyph: null, tone: "muted", label: "at the prompt" },
      line: running && cmd ? `$ ${cmd}` : null,
    });
  }
  const loose = [...(cards ?? [])]
    .map((c) => ({ c, st: stateOf(c) }))
    .sort((a, b) => (STATUS_RANK[a.st.kind] ?? 9) - (STATUS_RANK[b.st.kind] ?? 9) || (cardMs(b.c) ?? 0) - (cardMs(a.c) ?? 0));
  for (const { c, st } of loose) {
    agents.push(agentRow({ ref: c.ref ?? null, name: c.agent || c.name || "agent", card: c, state: st, nowMs, branch, end: c.end }));
  }
  return { agents, shells, waiting: agents.filter((r) => r.state.kind === "waiting").length };
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/// The one sentence VoiceOver reads for a row: the name, the state, the
/// line, when ("claude, Waiting on you: Allow edit to mobileNav.js? 2
/// minutes ago"); a shell: its name, where, and what it's doing.
export function rowLabel(row) {
  if (!row) return "";
  if (row.kind === "shell") {
    const head = [row.name, row.cwd].filter(Boolean).join(", ");
    const cmd = row.line ? row.line.replace(/^\$\s*/, "") : "";
    return `${head}, ${row.state.label}${cmd ? `: ${cmd}` : ""}`;
  }
  const word = row.state.word || row.state.label;
  let s = `${row.name}, ${word}`;
  if (row.line) s += `: ${row.line}`;
  if (row.spoken) s += `${/[.?!]$/.test(s) ? "" : "."} ${cap(row.spoken)}`;
  return s;
}

/// The bottom actions, left to right: New shell on glass, New agent filled
/// (the one primary, Q11).
export function bottomActions() {
  return [
    { id: "shell", title: "New shell", icon: "terminal", primary: false },
    { id: "agent", title: "New agent", icon: "sparkle", primary: true },
  ];
}
