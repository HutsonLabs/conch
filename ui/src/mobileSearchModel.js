// The Search tab's model, pure (design/iphone/search.html A, B, C; pinned by
// ui/test/mobileSearchModel.test.js). One field finds sessions, projects,
// commands and files across every connected server:
//
//   scopes   All · Sessions · Projects · Files · Commands, always in that
//            order; typed, each counts its hits (All the sum) and a kind
//            with none stays, dimmed — the row never reshuffles (B, note 1)
//   groups   sessions first (what's waiting on you), then projects,
//            commands (things to do), files; All shows PER_GROUP of each,
//            with Show all when there are more; a scope shows its whole kind
//   first    what Return opens: the first row shown (Q24: no Top hit row)
//   empty    nothing in the scope: what was searched (the servers, the
//            kinds, how many projects' files) and the likely reason — a
//            server that isn't connected, named first — with its one fix
//   recents  the queries (mobileStore searchRecents) and the places opened
//            from here, resolved against what's live now
//
// Rows are data: `title` and `quote` are parts (`{ t, m }`, m: marked), the
// DOM (mobileSearch.js) draws the marks as <mark>. Nothing here approves,
// stops or deletes an agent.
import { stateOf } from "./mobileStates.js";
import { lineOf } from "./mobileProjectModel.js";

export const SCOPES = [
  { id: "all", label: "All" },
  { id: "sessions", label: "Sessions" },
  { id: "projects", label: "Projects" },
  { id: "files", label: "Files" },
  { id: "commands", label: "Commands" },
];

/// The groups, in the order they're drawn (B, note 2).
export const GROUP_ORDER = ["sessions", "projects", "commands", "files"];
const TITLES = { sessions: "Sessions", projects: "Projects", commands: "Commands", files: "Files" };

/// Rows per group under All; Show all narrows to the kind.
export const PER_GROUP = 3;
/// The most a scope lists.
const SCOPE_MAX = 60;
/// Recent searches kept on this device.
export const RECENTS_MAX = 8;
/// Places opened from Search, kept for "Recently opened".
export const OPENED_MAX = 6;

const KIND_WORD = { session: "Session", project: "Project", file: "File", command: "Command" };
// What needs you first, then what's moving.
const STATE_ORDER = { waiting: 0, working: 1, done: 2, ended: 3, error: 4, unknown: 5 };

const norm = (q) => String(q ?? "").trim();
const has = (text, ql) => !!ql && typeof text === "string" && text.toLowerCase().includes(ql);

/// `text` cut at the first match of `q` (any case): `[{ t, m }]`.
export function marks(text, q) {
  const s = String(text ?? "");
  if (!s) return [];
  const ql = norm(q).toLowerCase();
  const i = ql ? s.toLowerCase().indexOf(ql) : -1;
  if (i < 0) return [{ t: s, m: false }];
  const out = [];
  if (i > 0) out.push({ t: s.slice(0, i), m: false });
  out.push({ t: s.slice(i, i + ql.length), m: true });
  if (i + ql.length < s.length) out.push({ t: s.slice(i + ql.length), m: false });
  return out;
}

/// "a", "a and b", "a, b and c".
export function joinNames(names) {
  const n = (names ?? []).filter(Boolean);
  if (n.length <= 1) return n[0] ?? "";
  return `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// --- rows -------------------------------------------------------------------------

/// The short word a result row prints beside its quote ("Waiting", not
/// "Waiting on you": the quote says what it waits on).
const shortWord = (st) => (st.kind === "waiting" ? "Waiting" : st.word);

const stateBits = (st, word = st.word) => ({ kind: st.kind, word, glyph: st.glyph, tone: st.tone, label: st.label });

const timeOf = (card) => (typeof card?.activity === "number" ? card.activity * 1000 : null);

function sessionRow(s, q, nowMs) {
  const st = stateOf(s.card);
  const line = lineOf(s.card);
  return {
    kind: "session",
    ref: s.ref,
    key: s.ref,
    title: marks(s.project, q),
    muted: `${s.agent} · ${s.server}`,
    state: stateBits(st, shortWord(st)),
    quote: line ? marks(line, q) : [],
    time: openedAgo(timeOf(s.card), nowMs),
    label: `Session: ${s.agent} in ${s.project} on ${s.server}, ${st.label}${line ? `: ${line}` : ""}`,
  };
}

function projectRow(p, q) {
  return {
    kind: "project",
    id: p.id,
    key: p.id,
    title: marks(p.name, q),
    meta: ["Project", p.server, ...(p.branch ? [p.branch] : [])],
    label: `Project: ${p.name} on ${p.server}${p.branch ? `, branch ${p.branch}` : ""}`,
  };
}

function commandRow(c, q) {
  const meta = [c.kind ?? "Command", ...(c.sub ? [c.sub] : [])];
  return {
    kind: "command",
    id: c.id,
    key: c.id,
    title: marks(c.label, q),
    meta,
    label: `Command: ${c.label}, ${meta.join(", ")}`,
  };
}

function fileRow(f, q) {
  const cut = f.path.lastIndexOf("/");
  const name = f.path.slice(cut + 1);
  const dir = cut > 0 ? f.path.slice(0, cut) : "";
  return {
    kind: "file",
    project: f.project.id,
    path: f.path,
    key: `${f.project.id}:${f.path}`,
    name,
    dir,
    title: marks(name, q),
    meta: [...(dir ? [dir] : []), f.project.name],
    label: `File: ${name}${dir ? ` in ${dir}` : ""}, ${f.project.name}`,
  };
}

// --- matching ---------------------------------------------------------------------

function matchSessions(sessions, ql) {
  return (sessions ?? [])
    .filter((s) => [s.project, s.agent, s.server, lineOf(s.card), s.card?.name].some((t) => has(t, ql)))
    .map((s) => ({ s, st: stateOf(s.card).kind }))
    .sort((a, b) => (STATE_ORDER[a.st] ?? 9) - (STATE_ORDER[b.st] ?? 9) || (timeOf(b.s.card) ?? 0) - (timeOf(a.s.card) ?? 0))
    .map((x) => x.s);
}

const matchProjects = (projects, ql) => (projects ?? []).filter((p) => [p.name, p.branch, p.server].some((t) => has(t, ql)));
const matchCommands = (commands, ql) => (commands ?? []).filter((c) => has(c.label, ql));

/// fs_search's hits for this query (a stale answer for another one drops
/// out), names that match before paths that only do in a folder.
function matchFiles(files, ql) {
  const name = (p) => p.slice(p.lastIndexOf("/") + 1);
  return (files ?? [])
    .filter((f) => f?.project && has(f.path, ql))
    .map((f, i) => ({ f, i, n: has(name(f.path), ql) ? 0 : 1 }))
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .map((x) => x.f);
}

// --- the model --------------------------------------------------------------------

/// The screen for `query` in `scope`:
/// `{ query, scope, scopes, groups, first, empty }`.
///
/// Inputs (all plain data): `sessions` — `{ ref, agent, project, server,
/// card }` for the agents on connected servers; `projects` — `{ id, name,
/// server, branch }`; `commands` — `{ id, label, kind, sub }`; `files` —
/// fs_search's hits, `{ project: { id, name, server }, path }`; `servers` —
/// `{ name, state, projects }` for the reason; `pending` — files still being
/// searched (no "no results" yet).
export function searchModel({
  query = "", scope = "all", sessions = [], projects = [], commands = [], files = [], servers = [],
  pending = false, nowMs = Date.now(),
} = {}) {
  const q = norm(query);
  const ql = q.toLowerCase();
  const sc = SCOPES.some((s) => s.id === scope) ? scope : "all";
  if (!q) {
    return {
      query: "", scope: sc,
      scopes: SCOPES.map((s) => ({ id: s.id, label: s.label, name: s.label, count: null, dim: false, on: s.id === sc })),
      groups: [], first: null, empty: null,
    };
  }
  const hits = {
    sessions: matchSessions(sessions, ql).map((s) => sessionRow(s, q, nowMs)),
    projects: matchProjects(projects, ql).map((p) => projectRow(p, q)),
    commands: matchCommands(commands, ql).map((c) => commandRow(c, q)),
    files: matchFiles(files, ql).map((f) => fileRow(f, q)),
  };
  const total = GROUP_ORDER.reduce((n, id) => n + hits[id].length, 0);
  const scopes = SCOPES.map((s) => {
    const count = s.id === "all" ? total : hits[s.id].length;
    const label = s.id === "all" ? `All, ${plural(count, "result")}` : `${s.label}, ${count || "none"}`;
    return { id: s.id, label, name: s.label, count, dim: s.id !== "all" && count === 0, on: s.id === sc };
  });
  const ids = sc === "all" ? GROUP_ORDER : [sc];
  const groups = ids
    .filter((id) => hits[id].length)
    .map((id) => {
      const max = sc === "all" ? PER_GROUP : SCOPE_MAX;
      return { id, title: TITLES[id], count: hits[id].length, rows: hits[id].slice(0, max), more: hits[id].length > max && sc === "all" };
    });
  const first = groups[0]?.rows[0] ?? null;
  const empty = groups.length || pending ? null : emptyReason({ query: q, scope: sc, servers });
  return { query: q, scope: sc, scopes, groups, first, empty };
}

/// What Return opens: the first result shown, or null.
export const firstResult = (model) => model?.first ?? null;

// --- no results -------------------------------------------------------------------

const UP = "connected";

/// A server's state, as the reason says it.
const stateWord = (state) => (state === "connecting" || state === "reconnecting" ? "is still connecting" : "is disconnected");

/// Nothing found: `{ title, searched, why, action }`. `why` is
/// `{ lead, rest }` (the lead is bold) or null; `action` the one next step,
/// `{ label, server }` (Reconnect the first server that's down), or null.
export function emptyReason({ query = "", scope = "all", servers = [] } = {}) {
  const q = norm(query);
  const up = (servers ?? []).filter((s) => s.state === UP);
  const down = (servers ?? []).filter((s) => s.state !== UP);
  const names = joinNames(up.map((s) => s.name));
  const n = up.reduce((t, s) => t + (s.projects ?? 0), 0);
  const files = `file names in ${plural(n, "project")}`;
  let searched;
  if (scope === "commands" || (!up.length && scope === "all")) searched = "Searched commands on this iPhone.";
  else if (scope === "files") searched = `Searched ${files}.`;
  else if (scope === "sessions" || scope === "projects") searched = up.length ? `Searched ${scope} on ${names}.` : `No server is connected to search ${scope} on.`;
  else searched = `Searched sessions, projects and commands on ${names}, and ${files}.`;

  let why = null;
  let action = null;
  if (down.length && scope !== "commands") {
    const lost = down.reduce((t, s) => t + (s.projects ?? 0), 0);
    const one = down.length === 1;
    const words = new Set(down.map((s) => stateWord(s.state)));
    const verb = one ? stateWord(down[0].state) : words.size === 1 && words.has("is disconnected") ? "are disconnected" : "aren't connected";
    why = {
      lead: `${joinNames(down.map((s) => s.name))} ${verb},`,
      rest: ` so ${one ? "its" : "their"} ${plural(lost, "project")} ${lost === 1 ? "wasn't" : "weren't"} searched.`,
    };
    action = { label: `Reconnect ${down[0].name}`, server: down[0].name };
  }
  const kind = SCOPES.find((s) => s.id === scope);
  const title = scope === "all" || !kind ? `No results for “${q}”` : `No ${kind.label.toLowerCase()} match “${q}”`;
  return { title, searched, why, action };
}

// --- recents ----------------------------------------------------------------------

/// The recent searches with `q` on top: no repeats (any case), at most
/// RECENTS_MAX. A blank query changes nothing.
export function addRecent(list, q) {
  const s = norm(q);
  const prev = Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  if (!s) return prev;
  return [s, ...prev.filter((x) => x.toLowerCase() !== s.toLowerCase())].slice(0, RECENTS_MAX);
}

/// The places opened from Search with `entry` (`{ kind, key }`) on top, at
/// `at` ms: one per place, at most OPENED_MAX.
export function addOpened(list, entry, at = Date.now()) {
  const prev = Array.isArray(list) ? list.filter((x) => x && x.kind && x.key != null) : [];
  return [{ kind: entry.kind, key: entry.key, at }, ...prev.filter((x) => !(x.kind === entry.kind && x.key === entry.key))].slice(0, OPENED_MAX);
}

/// When a place was opened, as search A prints it: "now", "2m", "1h",
/// "Yesterday", "3d".
export function openedAgo(ms, nowMs = Date.now()) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  if (h < 48) return "Yesterday";
  return `${Math.floor(h / 24)}d`;
}

/// "Recently opened" (search A): each opened place resolved against what's
/// live now — a session with its state, a project, a file in a project
/// still here, a command — and the ones that are gone dropped.
export function openedRows(opened, { sessions = [], projects = [], commands = [], nowMs = Date.now() } = {}) {
  const rows = [];
  for (const o of opened ?? []) {
    const time = openedAgo(o.at, nowMs);
    if (o.kind === "session") {
      const s = (sessions ?? []).find((x) => x.ref === o.key);
      if (!s) continue;
      const st = stateOf(s.card);
      rows.push({
        kind: "session", ref: s.ref, key: s.ref, time,
        title: marks(s.project, ""), muted: s.agent, state: stateBits(st), meta: [s.server],
        label: `Session: ${s.agent} in ${s.project}, ${st.label}, ${s.server}`,
      });
    } else if (o.kind === "project") {
      const p = (projects ?? []).find((x) => x.id === o.key);
      if (p) rows.push({ ...projectRow(p, ""), time });
    } else if (o.kind === "file") {
      const cut = String(o.key).indexOf(":");
      const p = (projects ?? []).find((x) => x.id === String(o.key).slice(0, cut));
      if (!p || cut < 0) continue;
      const r = fileRow({ project: p, path: String(o.key).slice(cut + 1) }, "");
      rows.push({ ...r, meta: ["File", ...r.meta], time });
    } else if (o.kind === "command") {
      const c = (commands ?? []).find((x) => x.id === o.key);
      if (c) rows.push({ ...commandRow(c, ""), meta: ["Command", ...(c.kind && c.kind !== "Command" ? [c.kind] : [])], time });
    }
  }
  return rows;
}
