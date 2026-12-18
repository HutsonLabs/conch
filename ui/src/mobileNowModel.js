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
//                    an agent whose process exited in those ten minutes, as
//                    "Ended · 9:27" (Q20, 24-hour); both age out alike
//
// Left out: an agent in the error state (its screen read failed), and every
// agent on a server that can't be reached right now (Q14: no last-known rows).
//
// The states (NOW2; now C, states A, D, E), as `kind`:
//
//   firstRun  no servers yet (states A): the model in one sentence, a worked
//             example, Add server
//   offline   the phone has no network (states E): one card, every server an
//             empty ring (unknown, not down), nothing listed — Q14 again: no
//             last-known rows, so none of states E's "As of 9:38" list
//   quiet     nothing waits or works (now C): the servers it looked at, how
//             many finished in the last day (shown on request), Start an agent
//   list      the groups
//
// A server that can't be reached (disconnected) is a section of its own under
// Waiting on you (states D): its head and the inline error row (the cause,
// the host and timeout, the hint, Reconnect; mobileProjectsModel.js
// errorRow), and no rows (Q14 collapses states D's last-known ones).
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
import { errorRow } from "./mobileProjectsModel.js";

/// A server chip: drawn 30pt tall, 44pt to the finger (Q17, `.m-slop`).
export const CHIP_DRAWN = 30;
export const CHIP_HIT = 44;
/// "Done recently": the last ten minutes (agentSessions.js RECENT_SECS).
export const RECENT_MS = 10 * 60_000;

/// "N finished in the last day" (now C).
export const DAY_MS = 24 * 60 * 60_000;

const MIN = 60_000;

/// First run (states A): what a project is and that it outlives the app, a
/// worked example of server › project › sessions (a picture: VoiceOver
/// reads `label`), and the one next step.
export const FIRST_RUN = {
  title: "Your projects, on your own servers",
  say: [
    "Add a server you can sign in to.",
    "Each project there is a folder anchored to its branch, with its own agents and terminals, and they keep running when you put the phone down.",
  ],
  tree: [
    { level: 0, icon: "server", name: "studio", sub: "a server · your Mac, a VM, a Pi" },
    { level: 1, icon: "projects", name: "term.hut", sub: "a project", branch: "main" },
    { level: 2, icon: "sparkle", name: "claude", sub: "an agent" },
    { level: 2, icon: "terminal", name: "zsh", sub: "a terminal" },
  ],
  label: "For example: the server studio has the project term.hut on branch main, with a claude session and a zsh terminal",
  cta: "Add server",
  help: "How term.hut connects",
};

/// The first run's help: signing in is the first step; hut-server after.
/// (The word SSH stays out: ui/test/remoteNaming.test.js keeps it to the
/// connect stage and the key strings.)
export const HOW_IT_CONNECTS = [
  "term.hut signs in to each server with a key made on this iPhone, then starts hut-server there and talks to it from then on.",
  "Your agents and terminals run on the server, so they keep going when you put the phone down, and every device you use sees the same ones.",
  "Nothing goes through a relay and there's no account: just your servers and this phone.",
];

const OFFLINE = {
  title: "You're offline",
  text: "term.hut reaches your servers over the network. Now fills in again by itself when you're back.",
  action: "Try again",
};

/// Names as a sentence says them: "studio", "studio or pi", "studio, box or pi".
export function orList(names = []) {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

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
  if (st.kind !== "ended" && (c.status === "error" || c.status === "idle")) return null;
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

/// Has this card finished (done, quiet or ended) in the last day? (now C)
function finishedToday(c, st, nowMs) {
  if (st.kind !== "done" && st.kind !== "ended") return false;
  if (c.status === "error" && st.kind !== "ended") return false;
  const ms = cardMs(c);
  return ms != null && nowMs - ms < DAY_MS;
}

const isDown = (entry) => entry?.state === "disconnected";

/// Now, as data: `{ kind, groups, down, quiet, pending, finished, offline,
/// badge, summary, filter, strip, noServers }`.
///
///   cards     agentStore.js agentCards()
///   servers   `[{ key, name, conn, entry }]` in the servers' order: anchors.js
///             connKey, this device's name for it, its descriptor, its
///             remoteStatus entry
///   filter    the server key Now is narrowed to (mobileStore
///             `nowServerFilter`), or null; one no longer listed is none
///   cursor    the strip's adjustable value, where VoiceOver moved it (null:
///             the filtered server, else the first)
///   offline   the phone has no network (navigator.onLine false; states E)
///   ax        an accessibility size: the inline title is only "Now"
///   nameOf    card → the project's name here (its anchor's folder)
///   branchOf  card → the branch it works on, or null
export function nowModel({
  cards = [], servers = [], filter = null, cursor = null, nowMs = Date.now(), offline = false, ax = false, nameOf = null, branchOf = null,
} = {}) {
  const byKey = new Map(servers.map((s) => [s.key, s]));
  const f = filter != null && byKey.has(filter) ? filter : null;
  const inScope = (s) => f == null || s.key === f;
  const all = { waiting: [], working: [], done: [] };
  const fin = [];
  for (const c of offline ? [] : cards ?? []) {
    if (!c || typeof c !== "object") continue;
    const srv = byKey.get(c.hostKey ?? "") ?? null;
    // Q14: a server listed here that isn't connected shows nothing.
    if (srv && !isUp(srv.entry)) continue;
    const st = stateOf(c);
    const ctx = { nowMs, server: srv?.name ?? c.host ?? "", nameOf, branchOf };
    if (finishedToday(c, st, nowMs) && (!srv || inScope(srv))) fin.push(rowOf(c, st, ctx));
    const g = placeOf(c, st, nowMs);
    if (!g) continue;
    all[g].push(rowOf(c, st, ctx));
  }
  for (const g of Object.keys(all)) all[g].sort((a, b) => SORTS[g](a, b) || a.project.localeCompare(b.project) || String(a.id).localeCompare(String(b.id)));
  fin.sort((a, b) => SORTS.done(a, b) || a.project.localeCompare(b.project));
  const badge = all.waiting.length;
  const groups = GROUPS.map(({ id, title }) => {
    const rows = f ? all[id].filter((r) => r.hostKey === f) : all[id];
    return { id, title, count: rows.length, label: sectionLabel(title, rows.length), rows };
  });
  const count = (id) => groups.find((g) => g.id === id).count;
  const scope = servers.filter(inScope);
  const down = offline ? [] : scope.filter((s) => isDown(s.entry)).map((s) => {
    const error = errorRow(s.entry?.error ?? null, { name: s.name, conn: s.conn });
    const title = `On ${s.name}`;
    return { key: s.key, name: s.name, conn: s.conn ?? null, title, error, label: `${title}, ${error.title.toLowerCase()}` };
  });
  const kind = servers.length === 0 ? "firstRun" : offline ? "offline" : count("waiting") + count("working") ? "list" : "quiet";
  let quiet = null;
  let pending = null;
  if (kind === "quiet") {
    const up = scope.filter((s) => isUp(s.entry)).map((s) => s.name);
    const waitingOn = scope.filter((s) => !isUp(s.entry) && !isDown(s.entry)).map((s) => s.name);
    if (up.length) {
      const n = fin.length;
      quiet = {
        title: "Nothing needs you",
        text: `No agent on ${orList(up)} is waiting or working.${n ? ` ${n} finished in the last day.` : ""}`,
        cta: "Start an agent",
        more: n ? "Show what finished" : null,
        finished: n,
      };
    } else if (waitingOn.length) {
      pending = `Waiting to hear from ${orList(waitingOn)}.`;
    }
  }
  const finTitle = "Finished in the last day";
  return {
    kind,
    groups,
    down,
    quiet,
    pending,
    finished: { id: "finished", title: finTitle, count: fin.length, label: sectionLabel(finTitle, fin.length), rows: fin },
    offline: kind === "offline" ? { ...OFFLINE } : null,
    badge: kind === "offline" ? 0 : badge,
    summary: ax || kind === "offline" ? "" : summaryLine({ waiting: count("waiting"), working: count("working") }),
    filter: f,
    strip: stripModel(servers, { filter: f, cursor, offline }),
    noServers: servers.length === 0,
  };
}

/// The server strip: `{ chips, role, label, hint, min, max, value,
/// valueText, stale }`. A chip: `{ key, name, text, glyph, tone, word,
/// selected }` — a connected server just its name and a dot, any other its
/// word too ("pi · Disconnected"), never colour alone. Offline (states E)
/// every chip is an empty ring with no word: unknown, not down (`stale`).
export function stripModel(servers = [], { filter = null, cursor = null, offline = false } = {}) {
  const chips = servers.map((s) => {
    const st = stateOf(s.entry ?? {}, { offline });
    const up = !offline && isUp(s.entry);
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
    stale: !!offline,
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
