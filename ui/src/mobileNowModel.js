// The iPhone's Now tab as data, pure (ui/test/mobileNowModel.test.js;
// design/iphone/now.html A, B; accessibility.html A, F, H;
// design/plans/iphone-redesign.md §3, the Now row). mobileNow.js draws it.
//
// Every agent on every connected server (agentStore.js agentCards), in three
// groups, in the order you need them (mobileStates.js GROUPS):
//
//   Waiting on you   newest first (the question you were just asked on top)
//   Working          longest-running first
//   Done recently    newest first: finished in the last ten minutes (the
//                    cards' own window, agentSessions.js cardStatus), and
//                    every agent whose process exited, as "Ended · 9:27"
//                    (Q20, 24-hour)
//
// Left out: an agent in the error state (its screen read failed), and every
// agent on a server that can't be reached right now (Q14: no last-known rows;
// NOW2 draws that server's state).
//
// Each row: the project, the agent's own last words (a waiting one quoted),
// agent · branch · server, the time ("2m"; "2 min ago" at the accessibility
// sizes, accessibility A), and the one sentence VoiceOver reads, in
// accessibility H's fixed order (agent, project, the state in words, the
// ask, when), with branch and server as its more content.
//
// The server strip: a chip per server with its health as shape + word,
// drawn 30pt and hit at 44 (Q17), and for VoiceOver one adjustable
// (role="slider" with aria-valuetext, Q19) whose value is a server; a
// double-tap filters Now to it (mobileStore `nowServerFilter`).
//
// Nothing here answers, stops or removes an agent: a row opens its session.
import { stateOf, GROUPS, groupOf } from "./mobileStates.js";
import { lineOf } from "./mobileProjectModel.js";
import { rowLabel, sectionLabel } from "./mobileA11y.js";

/// A server chip: drawn 30pt tall, 44pt to the finger (Q17, `.m-slop`).
export const CHIP_DRAWN = 30;
export const CHIP_HIT = 44;
/// "Done recently": the last ten minutes (agentSessions.js RECENT_SECS).
export const RECENT_MS = 10 * 60_000;

const MIN = 60_000;

/// A card's time, in ms: when it ended for one that did, else its last
/// activity (the cards carry seconds).
function cardMs(c) {
  if ((c.ended === true || c.status === "ended") && typeof c.endedAt === "number") return c.endedAt;
  return typeof c.activity === "number" ? c.activity * 1000 : null;
}

/// Relative time as a row draws it: "now", "2m", "1h", "1d"; at the
/// accessibility sizes the row has the width, so no abbreviation: "just
/// now", "2 min ago", "1 hr ago", "2 days ago" (accessibility A, note 1).
export function relTime(ms, nowMs, { ax = false } = {}) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, nowMs - ms) / MIN);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (!ax) return m < 1 ? "now" : m < 60 ? `${m}m` : h < 24 ? `${h}h` : `${d}d`;
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (h < 24) return `${h} hr ago`;
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/// A line as VoiceOver should say it: "(y/n)" is "y or n", a path's "::"
/// a pause (accessibility H: "Run cargo test -p hut-proto? y or n",
/// "Rewriting Parser advance").
export function spokenLine(line) {
  return String(line ?? "")
    .replace(/[([]\s*y\s*\/\s*n\s*[)\]]/gi, "y or n")
    .replace(/::/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/// The inline title's summary (now B): "2 waiting · 2 working".
export function summaryLine({ waiting = 0, working = 0 } = {}) {
  return [waiting ? `${waiting} waiting` : "", working ? `${working} working` : ""].filter(Boolean).join(" · ");
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const isUp = (entry) => entry?.state === "connected";

/// Should this card be on Now, and under which group? Null to leave it out.
function placeOf(c, st, nowMs) {
  if (st.kind === "ended") return "done";
  if (c.status === "error" || c.status === "idle") return null;
  const g = groupOf(st.kind);
  if (g === "done") {
    const ms = cardMs(c);
    if (ms == null || nowMs - ms >= RECENT_MS) return null;
  }
  return g;
}

function rowOf(c, st, { nowMs, server, nameOf, branchOf }) {
  const ms = cardMs(c);
  const project = nameOf?.(c) || c.project || c.name || "";
  const agent = c.agent || "agent";
  const line = lineOf(c);
  const branch = branchOf?.(c) ?? null;
  const ended = st.kind === "ended";
  const time = relTime(ms, nowMs);
  const minutes = ms == null ? null : Math.floor(Math.max(0, nowMs - ms) / MIN);
  // VoiceOver says "Ended at 9:27", not the separator.
  const word = ended ? cap(st.label) : st.word;
  return {
    id: c.id,
    ref: c.ref ?? null,
    hostKey: c.hostKey ?? "",
    project,
    agent,
    state: st,
    line,
    quote: st.kind === "waiting",
    branch,
    server,
    time,
    timeAx: ended ? st.word : relTime(ms, nowMs, { ax: true }),
    trail: ended ? st.word : time,
    ms,
    label: rowLabel({ agent, project, word, asking: spokenLine(line), minutes }),
    description: [branch ? `Branch ${branch}.` : "", server ? `Server ${server}.` : ""].filter(Boolean).join(" "),
    hint: "Opens the session",
  };
}

const SORTS = {
  // Newest first.
  waiting: (a, b) => (b.ms ?? 0) - (a.ms ?? 0),
  // The one that has run longest first.
  working: (a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity),
  done: (a, b) => (b.ms ?? 0) - (a.ms ?? 0),
};

/// Now, as data: `{ groups, badge, summary, filter, strip, noServers }`.
///
///   cards     agentStore.js agentCards()
///   servers   `[{ key, name, entry }]` in the servers' order: anchors.js
///             connKey, this device's name for it, its remoteStatus entry
///   filter    the server key Now is narrowed to (mobileStore
///             `nowServerFilter`), or null; one no longer listed is none
///   cursor    the strip's adjustable value, where VoiceOver moved it (null:
///             the filtered server, else the first)
///   nameOf    card → the project's name here (its anchor's folder)
///   branchOf  card → the branch it works on, or null
export function nowModel({ cards = [], servers = [], filter = null, cursor = null, nowMs = Date.now(), nameOf = null, branchOf = null } = {}) {
  const byKey = new Map(servers.map((s) => [s.key, s]));
  const f = filter != null && byKey.has(filter) ? filter : null;
  const all = { waiting: [], working: [], done: [] };
  for (const c of cards ?? []) {
    if (!c || typeof c !== "object") continue;
    const srv = byKey.get(c.hostKey ?? "") ?? null;
    // Q14: a server listed here that isn't connected shows nothing.
    if (srv && !isUp(srv.entry)) continue;
    const st = stateOf(c);
    const g = placeOf(c, st, nowMs);
    if (!g) continue;
    all[g].push(rowOf(c, st, { nowMs, server: srv?.name ?? c.host ?? "", nameOf, branchOf }));
  }
  for (const g of Object.keys(all)) all[g].sort((a, b) => SORTS[g](a, b) || a.project.localeCompare(b.project) || String(a.id).localeCompare(String(b.id)));
  const badge = all.waiting.length;
  const groups = GROUPS.map(({ id, title }) => {
    const rows = f ? all[id].filter((r) => r.hostKey === f) : all[id];
    return { id, title, count: rows.length, label: sectionLabel(title, rows.length), rows };
  });
  const count = (id) => groups.find((g) => g.id === id).count;
  return {
    groups,
    badge,
    summary: summaryLine({ waiting: count("waiting"), working: count("working") }),
    filter: f,
    strip: stripModel(servers, { filter: f, cursor }),
    noServers: servers.length === 0,
  };
}

/// The server strip: `{ chips, role, label, hint, min, max, value,
/// valueText }`. A chip: `{ key, name, text, glyph, tone, word, selected }`
/// — a connected server just its name and a dot, any other its word too
/// ("pi · Disconnected"), never colour alone.
export function stripModel(servers = [], { filter = null, cursor = null } = {}) {
  const chips = servers.map((s) => {
    const st = stateOf(s.entry ?? {});
    const up = isUp(s.entry);
    return {
      key: s.key,
      name: s.name,
      text: up || !st.word ? s.name : `${s.name} · ${st.word}`,
      glyph: st.glyph,
      tone: st.tone,
      word: up ? "Connected" : st.word,
      spoken: up ? "connected" : st.word ? st.word.toLowerCase() : st.label,
      selected: s.key === filter,
    };
  });
  const max = Math.max(0, chips.length - 1);
  // The value: where VoiceOver last moved it, else the filtered server,
  // else the first.
  const fi = chips.findIndex((c) => c.selected);
  const value = cursor != null ? Math.min(Math.max(0, cursor | 0), max) : fi >= 0 ? fi : 0;
  const c = chips[value];
  return {
    chips,
    role: "slider",
    label: "Servers",
    hint: "Swipe up or down to choose a server, double-tap to filter.",
    min: 0,
    max,
    value,
    valueText: c ? `${c.name}, ${c.spoken}${c.selected ? ", filtered" : ""}` : "",
  };
}

/// The adjustable's next value: one step up or down, kept in range.
export function stepStrip(value, dir, n) {
  const max = Math.max(0, n - 1);
  return Math.min(max, Math.max(0, Math.min(value, max) + Math.sign(dir)));
}

/// A tap (or VoiceOver's double-tap) on a server: filter to it, or back to
/// every server when it's the one filtered.
export const toggleFilter = (filter, key) => (filter === key ? null : key);

/// The toolbar's Filter by server: All servers, then each server (with its
/// word when it isn't connected); the current choice checked. Ids, not
/// actions: mobileNow.js binds them.
export function filterMenu(servers = [], filter = null) {
  return [
    { id: null, label: "All servers", checked: filter == null },
    "-",
    ...servers.map((s) => {
      const st = stateOf(s.entry ?? {});
      const e = { id: s.key, label: s.name };
      if (!isUp(s.entry) && st.word) e.sub = st.word;
      e.checked = s.key === filter;
      return e;
    }),
  ];
}
