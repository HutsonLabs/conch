// Conch's Claude Code mods in the app's own chrome (design/claude-mods-chrome.html):
// one Claude button in the top bar and a sidebar of cards beside the
// panels, drawn from what the mods in the focused pane report. This module
// is the data side: the reports per pane, whether anything shows, and each
// card's contents. Pure apart from the small report store, so the states are
// testable without a DOM; claudeModsBar.js draws them.
//
// The channel. Each mod holds `conch mod link <mod>` open and reports a
// snapshot of itself (`{ id: <plugin name>, …its own fields }`) through it
// (claude-mods/shared/sidebar.ts → conch-server's mods.rs → hut_proto::mods);
// a pane's set arrives whole, as `pty://mods/<term>` with `{ gen, now, mods }`
// (terminals.js wire → setModReports; `now` is the host's clock). The design
// site's demo backend sends the same from its scenes (design/app/demo.ts,
// design/app/mods.ts). Back go the mods this page draws ([shownMods],
// claudeModsSay.js) and a card's
// button (claude_mod_action). Everything in a report is a pane's program's
// word: it is drawn as text and never as markup.
//
// A pane that shows a background session (`claude agents`; claudeJob.js reads
// which, [setPaneView]) has that session's reports in place of its own, and
// while it shows the list of them, none ([agentsView]).
//
// What shows, and when ([modsView]): the pane must have reported, and its
// host's Claude Code must be installed (claude_mods_list's
// claude.installed, the same answer Settings › Claude mods reads, for this
// machine or the pane's server). A mod that's off in Settings › Claude mods
// (that host's) has no card and no part in the button, whatever it last
// reported.
//
// The report shapes, by mod (times are epoch ms):
//   conch-status-bridge   { state, kind, detail, title, tool, since, session, turns,
//                           inTurn, turnAt, model, version }
//   conch-kit-desk        { repo, worktree, isUnlanded, unpushed, actions: [merge|push|release],
//                           pins: [{ id, page, target, text, at, isNew }],
//                           jobs: [{ kind, name, state, note, startedAt, finishedAt }],
//                           failed: [{ id, kind, name, note, at }], problem }
//   conch-secret-shield   { blocked, masked, events: [{ kind, text, tool, at }] }
//   conch-subagents       { agents: [{ id, parent, description, type, status, startedAt, endedAt, model,
//                           tokens, window, task, answer, steps: [{ at, label }], calls, files, lastAt }],
//                           transcript: { id, rows: [{ who, text, tools }] } | null, problem }
//   conch-quiet           { line } (the status line it keeps out of the terminal)
//   conch-collision-guard { pending: { path, by, session, tool, mins, stat, diff: [line], inTerminal } | null,
//                           last: { verdict, path, by, at } | null }
//   conch-cache-keeper    { ctx: { usedK, windowK }, limits: [{ label, pct, resets, kind, at }],
//                           cache: { coldAt, ttl } | null }
//                         (a limit's kind is the engine's, five_hour / seven_day / …, else
//                         its label says which; resets is how its reset reads, "Fri 9:00";
//                         at, when known, the reset's time, for "in 3d 14h")
//   conch-process-dock    { procs: [{ id, cmd, port, url, pid, status, since, exitCode, signal, endedAt,
//                           isHandled }], log: { id, lines } | null }
//   conch-touch-map       { base, total, files: [{ path, kinds: [read|edited|created], at, note, bash, count }] }
//                         (`path` under `base`, or absolute)
//   conch-pane-mentions   { draft, attached: [{ pane, desc, lines }], problem }
//   conch-detach          { agent: { id, label, status, last } | null, isStarting, problem }
//   conch-handoff         { phase, isOff, blocked, usedK, windowK, startK, latestK, count, held,
//                           putOff, file, keepDays } (phase: its types' Phase, watching / draining /
//                         stopping / writing / swapping)

/* ---- the store: each pane's latest reports ---- */

/// termId → { conn, mods: [report], skew }
const panes = new Map();

const changed = () => globalThis.dispatchEvent?.(new CustomEvent("claude-mod-reports"));

/// The pane's mods reported (the whole set; an empty one clears it).
/// `where.conn` is the pane's host (null: this machine); `now` the
/// sender's clock (epoch ms), kept as a skew from this one.
export function setModReports(termId, where, mods, now = null) {
  const list = Array.isArray(mods) ? mods.filter((m) => m && typeof m.id === "string") : [];
  if (!list.length && !panes.has(termId)) return;
  if (!list.length) panes.delete(termId);
  else panes.set(termId, { conn: where?.conn ?? null, mods: list, skew: Number.isFinite(now) ? now - Date.now() : 0 });
  changed();
}

/// The pane is gone.
export function dropModReports(termId) {
  const had = views.delete(termId);
  if (panes.delete(termId) || had) changed();
}

/// termId → { conn, job, list }: the panes that show a background session
/// (`job`, its id) or Claude's list of them.
const views = new Map();

/// What the pane shows changed (claudeJob.js): the reports were the last
/// one's.
export function setPaneView(termId, where, { job = null, list = false } = {}) {
  if (job || list) views.set(termId, { conn: where?.conn ?? null, job, list });
  else views.delete(termId);
  panes.delete(termId);
  changed();
}

/// `{ conn, job, list }` of a pane that shows a background session or the
/// list, or null.
export const paneViewOf = (termId) => views.get(termId) ?? null;

/// What the pane last reported: `{ conn, mods, skew }`, or null.
export const modReportsOf = (termId) => panes.get(termId) ?? null;

/// The panes with reports.
export const reportingPanes = () => [...panes.keys()];

/* ---- the view ---- */

export const MOD = {
  bridge: "conch-status-bridge",
  mentions: "conch-pane-mentions",
  dock: "conch-process-dock",
  collision: "conch-collision-guard",
  cache: "conch-cache-keeper",
  touch: "conch-touch-map",
  shield: "conch-secret-shield",
  detach: "conch-detach",
  handoff: "conch-handoff",
  desk: "conch-kit-desk",
  agents: "conch-subagents",
  quiet: "conch-quiet",
};

const STATE_WORD = { idle: "Idle", working: "Working", blocked: "Waiting on you", done: "Done", error: "Error" };

/// "now", "12s", "4m", "2h", "3d" since `at`.
export function ago(at, now) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
/// "4m 07s" (or "12s").
export function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
/// m:ss under ten minutes, whole minutes under the hour, then h:mm.
export function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}h`;
}

/// The names of the mods that are on, from claude_mods_list's state; null
/// while it isn't known.
export function enabledOf(state) {
  if (!state || !Array.isArray(state.mods)) return null;
  return new Set(state.mods.filter((m) => m.enabled).map((m) => m.name));
}

/// Whether the Claude button and the sidebar exist for a pane: its host has
/// Claude Code (claude_mods_list's claude.installed — not known yet is no)
/// and the pane has heard from its mods at all.
export function modsPresent(state, reports) {
  return state?.claude?.installed === true && !!reports?.mods?.length;
}

/// A report from a mod the switches say is off means the switches are
/// stale (turned on from somewhere else): read them again.
export function switchesStale(state, reports) {
  const on = enabledOf(state);
  return !!on && !!reports?.mods?.some((r) => !on.has(r.id));
}

/// `mods`: the plugins a card speaks for. `urgent`: it can't be hidden until
/// it is answered. `lifted`: it goes on top while it is there.
const card = (id, mods, extra) => ({ id, mods, title: CARD_NAME[id], count: null, sum: "", urgent: false, lifted: false, ...extra });
const listOf = (v) => (Array.isArray(v) ? v : []);
/// A list of records; anything else in it is left out.
const rowsOf = (v) => listOf(v).filter((r) => r && typeof r === "object");

/// Session: what this Claude is doing, how full it is, and the two ways to
/// hand its work on. What the background mods have to say is a line here (the
/// shield's count, an @pane that wasn't attached), and so is the status line
/// conch-quiet keeps out of the terminal.
function sessionCard(by, ctx) {
  const b = by.get(MOD.bridge) ?? null;
  const usage = by.has(MOD.cache) ? usageOf(by.get(MOD.cache), ctx) : null;
  const detach = by.get(MOD.detach) ?? null;
  const state = b && STATE_WORD[b.state] ? b.state : "idle";
  const live = state === "working" || state === "blocked";
  const line = state === "blocked" ? `Waiting on you${b.kind ? ` · ${b.kind}` : ""}`
    : live ? `${STATE_WORD[state]} · ${elapsed(ctx.now - (b.since ?? ctx.now))}` : STATE_WORD[state];
  return card("claude", [MOD.bridge, MOD.cache, MOD.shield, MOD.mentions, MOD.handoff, MOD.detach, MOD.quiet].filter((id) => by.has(id)), {
    sum: b ? line : ctx.host,
    data: {
      bridge: !!b, state, line, host: ctx.host, model: b?.model ?? null,
      title: b?.title && b.title !== "Claude Code" ? b.title : "",
      step: live ? b.tool ?? null : null, detail: state === "blocked" || state === "error" ? b.detail ?? null : null,
      usage, shield: shieldOf(by.get(MOD.shield), ctx),
      statusLine: typeof by.get(MOD.quiet)?.line === "string" ? by.get(MOD.quiet).line : "",
      pane: by.get(MOD.mentions)?.problem ?? null,
      handoff: by.has(MOD.handoff) ? handoffOf(by.get(MOD.handoff)) : null,
      detach: detach && { agent: detach.agent ?? null, isStarting: !!detach.isStarting, problem: detach.problem ?? null },
    },
  });
}

/// The shield's line, once it caught something; it opens to what.
function shieldOf(r, ctx) {
  const blocked = r?.blocked ?? 0, masked = r?.masked ?? 0;
  if (!blocked && !masked) return null;
  return {
    text: [blocked && `${blocked} blocked`, masked && `${masked} masked`].filter(Boolean).join(" · "),
    open: ctx.lines.has("shield"),
    events: rowsOf(r.events).slice(-4).reverse()
      .map((e) => ({ kind: e.kind, text: e.text, meta: `${e.tool ?? ""}${e.tool ? " · " : ""}${ago(e.at, ctx.now)}` })),
  };
}

/// A process that went down by itself, not well, and nobody has dealt with.
const crashed = (p) => p.status === "exited" && p.exitCode !== 0 && !p.isHandled;
const howEnded = (p) => (p.exitCode != null ? `exited with code ${p.exitCode}` : p.signal ? `ended by ${p.signal}` : "exited");

/// Needs you: whatever waits on the person, each with its answer, and nothing
/// else: an edit the collision guard holds, kit jobs that failed, processes
/// that went down, new pins. Null while nothing does.
function needsCard(by, ctx) {
  const edit = by.get(MOD.collision)?.pending ?? null;
  const desk = by.get(MOD.desk);
  const failed = rowsOf(desk?.failed).map((j) => ({
    kind: "job", mod: MOD.desk, id: j.id, title: `${JOB_WORD[j.kind] ?? j.kind} failed`, name: j.name ?? "", text: j.note ?? "", ago: ago(j.at, ctx.now),
  })).reverse();
  const down = rowsOf(by.get(MOD.dock)?.procs).filter(crashed).map((p) => ({
    kind: "proc", mod: MOD.dock, id: p.id, title: `${p.id} ${howEnded(p)}`, name: "", text: p.cmd ?? "", ago: p.endedAt ? ago(p.endedAt, ctx.now) : "",
  })).reverse();
  const pins = rowsOf(desk?.pins).filter((p) => p.isNew).map((p) => ({
    kind: "pin", mod: MOD.desk, id: p.id, title: `Pin on ${p.page}`, name: p.target ?? "", text: p.text || "(no text)", ago: ago(p.at, ctx.now),
  })).reverse();
  const items = [...(edit ? [{ kind: "edit", mod: MOD.collision, id: "edit", edit }] : []), ...failed, ...down, ...pins];
  if (!items.length) return null;
  return card("needs", [MOD.collision, MOD.desk, MOD.dock].filter((id) => by.has(id)), {
    urgent: !!edit && !edit.inTerminal, lifted: true, count: { n: items.length, tone: failed.length || down.length ? "r" : "y" },
    sum: edit ? "an edit waits" : failed.length || down.length ? "something failed" : `${pins.length} new pin${pins.length === 1 ? "" : "s"}`,
    data: { items: items.slice(0, 8), more: Math.max(0, items.length - 8) },
  });
}

const LIVE = new Set(["pending", "running", "waiting", "idle"]);
const AGENT_WORD = { pending: "starting", running: "working", waiting: "waiting", idle: "idle", completed: "done", failed: "failed", killed: "stopped" };
const AGENT_STATE = { pending: "working", running: "working", waiting: "blocked", idle: "idle", completed: "done", failed: "error", killed: "idle" };
/// How long a working agent may show no sign of life before it is said.
const SILENT_MS = 180_000;
/// The same step this many times in a row reads as going in circles.
const REPEATS = 3;
const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n ?? 0}`);
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

/// What about an agent is worth a look: `[{ text, tone }]`.
function agentFlags(a, live, list, now) {
  const flags = [];
  if (a.status === "failed") flags.push({ text: "failed", tone: "r" });
  if (a.status === "waiting") flags.push({ text: "waits for an answer in the terminal", tone: "y" });
  if (a.status === "running" && now - (a.lastAt ?? now) >= SILENT_MS) flags.push({ text: `quiet for ${ago(a.lastAt, now)}`, tone: "y" });
  const steps = rowsOf(a.steps).map((s) => s.label);
  const last = steps.slice(-REPEATS);
  if (live && last.length === REPEATS && last.every((l) => l === last[0])) {
    let n = REPEATS;
    while (steps[steps.length - 1 - n] === last[0]) n++;
    flags.push({ text: `the same step ${n} times`, tone: "y" });
  }
  for (const other of live ? list : []) {
    if (other.id === a.id || !LIVE.has(other.status)) continue;
    const both = listOf(a.files).find((f) => listOf(other.files).includes(f));
    if (both) flags.push({ text: `${baseName(both)} is also edited by ${other.description || other.id}`, tone: "y" });
  }
  return flags;
}

/// Subagents: each under the one that started it, with what it is doing now;
/// an ended one is its result. Null while there are none.
function agentsCard(r, ctx) {
  const list = rowsOf(r?.agents);
  if (!list.length) return null;
  const known = new Set(list.map((a) => a.id));
  const under = new Map();
  for (const a of list) {
    const parent = known.has(a.parent) && a.parent !== a.id ? a.parent : null;
    under.set(parent, [...(under.get(parent) ?? []), a]);
  }
  const rows = [];
  const seen = new Set();
  const add = (a, depth) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    const live = LIVE.has(a.status);
    const steps = rowsOf(a.steps);
    const files = listOf(a.files);
    rows.push({
      id: a.id, depth: Math.min(depth, 3), live, name: a.description || a.type || a.id, type: a.type ?? "",
      state: AGENT_STATE[a.status] ?? "idle", word: AGENT_WORD[a.status] ?? "working",
      took: elapsed((a.endedAt ?? ctx.now) - (a.startedAt ?? ctx.now)),
      line: live ? steps.at(-1)?.label ?? "starting" : a.answer ?? AGENT_WORD[a.status] ?? "",
      meta: [`${a.calls ?? 0} call${a.calls === 1 ? "" : "s"}`, a.tokens ? `${kTokens(a.tokens)} tokens` : "",
        files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "),
      flags: agentFlags(a, live, list, ctx.now), open: ctx.lines.has(`agent:${a.id}`),
      model: a.model ?? "", task: a.task ?? "", answer: a.answer ?? "", files,
      steps: steps.slice(-6).map((s) => ({ label: s.label, ago: ago(s.at, ctx.now) })),
      transcript: r.transcript?.id === a.id ? rowsOf(r.transcript.rows) : null,
    });
    for (const child of under.get(a.id) ?? []) add(child, depth + 1);
  };
  for (const a of under.get(null) ?? []) add(a, 0);
  // A circle of parents has no top: said flat, never left out.
  for (const a of list) add(a, 0);
  const live = rows.filter((a) => a.live).length;
  const flagged = rows.some((a) => a.flags.length);
  return card("agents", [MOD.agents], {
    count: live ? { n: live, tone: flagged ? "y" : null } : null,
    sum: live ? `${live} working` : `${rows.length} finished`,
    data: { rows, ended: rows.length - live, problem: r.problem ?? null },
  });
}

const JOB_WORD = { merge: "Landing", push: "Push", release: "Release", verify: "Verify", run: "Run" };
const JOB_STATE = { running: "working", ok: "done", failed: "error", lost: "error" };

/// What kit is doing (landings, releases, verifies, runs) and just did.
const kitJobs = (r, ctx) => rowsOf(r?.jobs).map((j) => ({
  state: JOB_STATE[j.state] ?? "idle", label: `${JOB_WORD[j.kind] ?? j.kind} ${j.name}`,
  note: j.state === "lost" ? "stopped without a word" : j.note ?? "",
  took: elapsed((j.finishedAt ?? ctx.now) - j.startedAt),
}));

const KIT_ACTIONS = [["merge", "Merge"], ["push", "Push"], ["release", "Release"]];

/// Ship: what this repo has to land, push or release, with the buttons that
/// apply, and what kit is doing about it. Null outside a kit repo.
function shipCard(r, ctx) {
  const offered = listOf(r?.actions);
  const jobs = kitJobs(r, ctx);
  const problem = r?.problem ?? null;
  if (!offered.length && !jobs.length && !problem) return null;
  const live = jobs.find((j) => j.state === "working");
  const todo = [r.isUnlanded ? "work to land" : "", r.unpushed ? `${r.unpushed} to push` : ""].filter(Boolean).join(" · ");
  return card("ship", [MOD.desk], {
    sum: live ? live.label : todo || "nothing waits",
    data: {
      repo: r.repo ?? "", todo, problem, canReview: !!r.isUnlanded, jobs: jobs.slice(0, 3),
      acts: KIT_ACTIONS.filter(([op]) => offered.includes(op)).map(([op, label]) => ({ op, label })),
    },
  });
}

/// A time until, coarse: "3d 14h", "2h 14m", "14m".
export function until(ms) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
const ttlWord = (secs) => (secs % 3600 === 0 ? `${secs / 3600}h` : secs % 60 === 0 ? `${secs / 60}m` : `${secs}s`);
const clampPct = (p) => Math.min(100, Math.max(0, Math.round(p ?? 0)));
/// Which window a limit is: the engine's kind when the report has one,
/// else what its label says.
const windowOf = (l) =>
  l.kind === "five_hour" || (!l.kind && /^5\s*-?\s*h/i.test(l.label ?? "")) ? "h5"
    : l.kind === "seven_day" || (!l.kind && /week|^wk\b|^7\s*-?\s*d/i.test(l.label ?? "")) ? "wk"
      : null;

/// How full it is: a ring each for the prompt cache, the context, the 5-hour and the
/// weekly limit, then any other window as a bar, each meter with its ARIA
/// values (now / max / text). A window the engine didn't report is left out, never shown as
/// zero; a reset with no `at` says only what `resets` says.
function usageOf(r, ctx) {
  const used = r.ctx?.usedK ?? 0, win = r.ctx?.windowK || 200;
  const pct = Math.min(100, Math.round((used / win) * 100));
  const limits = rowsOf(r.limits).map((l) => {
    const w = windowOf(l);
    return {
      w, label: l.label ?? (w === "h5" ? "5-hour" : w === "wk" ? "Weekly" : l.kind ?? "Limit"), pct: clampPct(l.pct),
      resets: l.resets ?? "", in: Number.isFinite(l.at) ? until(l.at - ctx.now) : "",
    };
  });
  const rings = [];
  if (r.cache?.coldAt) {
    const ttlS = r.cache.ttl ?? 3600, ttl = ttlS * 1000;
    const left = Math.max(0, r.cache.coldAt - ctx.now);
    const word = left <= 0 ? "cold" : left <= Math.min(300_000, ttl / 5) ? "cooling" : "warm";
    rings.push({
      m: "cache", cap: "Cache", val: countdown(left), sub: `${word} · ${ttlWord(ttlS)} TTL`,
      now: Math.min(Math.ceil(left / 1000), ttlS), max: ttlS, pct: Math.min(100, Math.round((left / ttl) * 100)),
      text: left > 0 ? `${countdown(left)} left of ${ttlWord(ttlS)}` : "cold",
    });
  } else {
    rings.push({ m: "cache", cap: "Cache", val: "—", sub: "no request yet", now: 0, max: 100, pct: 0, text: "cold, no request yet" });
  }
  rings.push({ m: "ctx", cap: "Context", val: `${pct}%`, sub: `${used}k / ${win}k`, now: pct, max: 100, pct, text: `${pct}% · ${used}k of ${win}k tokens` });
  const h5 = limits.find((l) => l.w === "h5");
  if (h5) {
    const reset = h5.in ? `resets in ${h5.in}` : h5.resets ? `resets ${h5.resets}` : "";
    rings.push({ m: "h5", cap: "5-hour", val: `${h5.pct}%`, sub: reset, now: h5.pct, max: 100, pct: h5.pct, text: `${h5.pct}% used${reset ? ` · ${reset}` : ""}` });
  }
  const resetOf = (l) => (l.resets ? `resets ${l.resets}${l.in ? `, in ${l.in}` : ""}` : l.in ? `resets in ${l.in}` : "");
  const textOf = (l) => `${l.pct}% used${resetOf(l) ? ` · ${resetOf(l)}` : ""}`;
  const wk = limits.find((l) => l.w === "wk");
  if (wk) rings.push({ m: "wk", cap: "Weekly", val: `${wk.pct}%`, sub: wk.in ? `${wk.in} left` : "", now: wk.pct, max: 100, pct: wk.pct, text: textOf(wk) });
  const bars = limits.filter((l) => l !== h5 && l !== wk)
    .map((l) => ({ m: l.w ?? "other", label: l.label, pct: l.pct, resets: l.resets, in: l.in, text: textOf(l) }));
  return { rings, bars };
}

const PROC_WORD = { starting: "starting…", ready: "running", stopped: "stopped", exited: "exited" };
/// Running: the processes the dock keeps. Null while it has none.
function runningCard(r, ctx) {
  const procs = rowsOf(r?.procs).map((p) => {
    const status = PROC_WORD[p.status] ? p.status : "ready";
    const up = status === "ready" || status === "starting";
    return {
      id: p.id, cmd: p.cmd, port: p.port ? `:${p.port}` : "", pid: p.pid ?? null, status, live: up,
      word: status === "exited" ? howEnded(p) : PROC_WORD[status],
      up: status === "ready" && p.since ? `up ${ago(p.since, ctx.now)}` : "",
      url: status !== "ready" ? null : p.url ?? (p.port ? `http://localhost:${p.port}/` : null),
      canFix: crashed(p),
      log: r.log?.id === p.id ? listOf(r.log.lines).map(String) : null,
    };
  });
  if (!procs.length) return null;
  const live = procs.filter((p) => p.live).length;
  return card("running", [MOD.dock], { count: live ? { n: live, tone: null } : null, sum: live ? `${live} running` : "none running", data: { procs } });
}

/// Changes: the files this session edited or created, the latest first. Null
/// while it changed none.
function changesCard(r, ctx) {
  const base = typeof r?.base === "string" ? r.base.replace(/\/+$/, "") : "";
  const files = rowsOf(r?.files).filter((f) => typeof f.path === "string" && listOf(f.kinds).some((k) => k !== "read")).map((f) => {
    const cut = f.path.lastIndexOf("/") + 1;
    return {
      kind: f.kinds.includes("created") ? "C" : "E", dir: f.path.slice(0, cut), file: f.path.slice(cut), ago: ago(f.at, ctx.now), at: f.at, note: f.note ?? "",
      path: f.path.startsWith("/") ? f.path : base ? `${base}/${f.path}` : null,
    };
  }).sort((a, b) => b.at - a.at);
  if (!files.length) return null;
  const n = (k) => files.filter((f) => f.kind === k).length;
  const total = Math.max(files.length, Number.isFinite(r.total) ? r.total : 0);
  const all = ctx.lines.has("changes");
  const shown = all ? files : files.slice(0, CHANGES);
  return card("changes", [MOD.touch], {
    count: { n: total, tone: null },
    sum: [n("E") && `${n("E")} edited`, n("C") && `${n("C")} created`].filter(Boolean).join(" · "),
    data: { base, files: shown, more: files.length - shown.length, all },
  });
}
/// How many files Changes lists before its Show all.
const CHANGES = 8;

/// Session's handoff: whether it is time for one (`due`: the button is lit),
/// how full the chat is against the range the automatic one runs in, and what
/// it is doing.
function handoffOf(r) {
  const used = r.usedK ?? 0, win = r.windowK || 0;
  const phase = r.isOff ? "off" : r.blocked ? "blocked" : r.phase ?? "watching";
  const busy = ["draining", "stopping", "writing", "swapping"].includes(phase);
  const from = r.startK ? `${r.startK}k` : "", by = r.latestK ? `${r.latestK}k` : "";
  const count = r.count ?? 0;
  const [head, sum, line] = {
    watching: ["Watching", count ? `${count} so far` : from ? `at ${from}` : "on",
      from ? `Hands off between ${from} and ${by}, when a turn ends.` : "Hands off to a fresh chat when this one fills up."],
    draining: ["Waiting for the turn to end", "when this turn ends", r.putOff ? `Put off: ${r.putOff}. It tries again when the next turn ends.` : `No new subagents start. At ${by} the turn is ended between two steps.`],
    stopping: ["Ending the turn", "ending the turn", "The turn is being ended between two steps."],
    writing: ["Handing off", "writing", "Claude writes it, the mod checks and saves it."],
    swapping: ["Handing off", "starting the fresh chat", "The file is saved and a fresh chat starts in this pane."],
    off: ["Off", "off", ""],
    blocked: ["Can't hand off here", "unavailable", r.blocked ?? ""],
  }[phase] ?? ["Watching", "on", ""];
  const pct = (k) => (win ? Math.min(100, Math.max(0, Math.round((k / win) * 100))) : 0);
  const at = phase === "writing" ? 0 : phase === "swapping" ? 1 : -1;
  return {
    phase, busy, head, sum, line, count, used: win ? `${used}k / ${win}k` : "", pct: pct(used),
    band: from ? { left: pct(r.startK), width: Math.max(1, pct(r.latestK) - pct(r.startK)) } : null,
    held: busy && r.held ? `${r.held} new subagent${r.held === 1 ? "" : "s"} held for the fresh chat.` : "",
    steps: at < 0 ? [] : ["Write the handoff", "Save it, start the fresh chat"]
      .map((label, i) => ({ label, state: i < at ? "done" : i === at ? "working" : "wait" })),
    due: busy || (!!r.startK && used >= r.startK),
    // Being made already: there is nothing more to press for.
    canStart: !["writing", "swapping", "stopping"].includes(phase),
    // Its automatic handoff's switch; none while one is being made.
    auto: ["writing", "swapping", "stopping"].includes(phase) ? null : phase === "off" || phase === "blocked" ? "on" : "off",
  };
}

/* ---- the person's order, the cards they hid, the tab they follow ---- */

/// Where the person's arrangement is kept (uistate, shared by every window,
/// winState.js SHARED): the cards' order, the ones hidden with their ✕, and
/// whether the first hide's "Settings › Claude mods brings it back" was said.
export const CARD_KEYS = { order: "claudeModsOrder", hidden: "claudeModsHidden", hint: "claudeModsHideHint" };

/// Every card, in its default place. What needs the person is on top whenever
/// it is there; Session is always there.
export const CARD_IDS = ["needs", "claude", "agents", "ship", "running", "changes"];

/// What a card is called wherever it is named (its header, its ✕, Settings'
/// Show, the announcements).
export const CARD_NAME = {
  needs: "Needs you", claude: "Session", agents: "Subagents", ship: "Ship", running: "Running", changes: "Changes",
};

/// The person's kept order (uistate claudeModsOrder) made whole: unknown
/// ids dropped, and a card it doesn't name yet (one added since) right after
/// the card it follows by default, or first.
export function baseOrder(order) {
  const o = (Array.isArray(order) ? order : []).filter((id, i, a) => CARD_IDS.includes(id) && a.indexOf(id) === i);
  CARD_IDS.forEach((id, i) => {
    if (o.includes(id)) return;
    let at = 0;
    for (let k = i - 1; k >= 0; k--) {
      const j = o.indexOf(CARD_IDS[k]);
      if (j >= 0) {
        at = j + 1;
        break;
      }
    }
    o.splice(at, 0, id);
  });
  return o;
}

/// A new order of the cards on screen (`shown`, a drag or a keyboard move),
/// written back into the whole order: the cards not on screen (hidden, or
/// whose mod is off) keep their places, the shown ones fill theirs in the
/// new order.
export function reorder(order, shown) {
  const set = new Set(shown);
  const rest = [...shown];
  return baseOrder(order).map((id) => (set.has(id) ? rest.shift() : id));
}

/// The cards that rose to the top and were placed by hand since (they don't
/// rise again): `placed` minus what is no longer there, plus `add` (the risen
/// ones, after a move).
export function placedNow(placed, risenIds, add = []) {
  const urg = new Set(risenIds);
  return new Set([...(placed ?? []), ...add].filter((id) => urg.has(id)));
}

/// The hidden cards, in the person's order, for Settings › Claude mods'
/// Show: `[{ id, title }]`.
export const hiddenCards = (order, hidden) =>
  baseOrder(order).filter((id) => hidden?.has?.(id)).map((id) => ({ id, title: CARD_NAME[id] }));

/// Which Claude session the button and the cards follow. `focus` is the
/// focused panel's front tab's shell (`{ termId, conn }`; null when it is a
/// file or there is none); `isClaude(termId)` whether a pane is a Claude
/// session (its mods report and its host has Claude Code); `last` the
/// session this answered last time. Answers `{ session, onClaude, last }`:
/// on a Claude tab, that one; on any other, the last one still there (the
/// button keeps its dot, the sidebar closes), else none.
export function followTab({ focus, isClaude, last }) {
  if (focus && isClaude(focus.termId)) return { session: focus, onClaude: true, last: focus };
  const keep = last && isClaude(last.termId) ? last : null;
  return { session: keep, onClaude: false, last: keep };
}

/// What a click on the Claude button (or ⌥⌘I) does: "toggle" the sidebar on
/// a Claude tab, "return" to the last Claude tab from any other, null when
/// there is no button.
export const capAction = (f) => (!f?.session ? null : f.onClaude ? "toggle" : "return");

/// The Claude button's look for `f` ([followTab]) with the sidebar `open` as
/// the person left it: `on` (the button's aria-pressed and its cap's
/// data-on, index.html's well pressed in) only while the sidebar shows, on a
/// Claude tab; off it is just the mark and its dot on the bar. An edit that
/// waits on its card (`waits`, [editWaits]) shows the sidebar however it was
/// left: the terminal doesn't ask while a card does. null when there is no
/// button.
export const capState = (f, open, waits = false) => (!f?.session ? null : { on: (!!open || waits) && f.onClaude });

/// Whether an edit waits on the collision card's Allow / Deny.
export const editWaits = (reports) =>
  !!reports?.mods?.some((r) => r.id === MOD.collision && r.pending && !r.pending.inTerminal);

/// The mods whose word stands in for lines of the terminal, and the card it is
/// on. They keep those lines back only while that card is really on screen.
const STANDS_IN = { [MOD.quiet]: "claude", [MOD.agents]: "agents" };

/// The mods this page draws a card for in a pane, for the mods themselves
/// (claudeModsSay.js; the collision guard asks here instead of in the
/// terminal): those with a part in a card that are on on its host. null while
/// the host's switches aren't known; none where the sidebar can't show. A card
/// the person hid still counts, and the collision guard counts while an edit
/// waits whatever its switch says, since its card shows then. The two that keep
/// lines out of the terminal ([STANDS_IN]) count only while the cards are
/// `open` with theirs neither `hidden` nor `folded`: anything else brings the
/// lines back.
export function shownMods(state, reports, { open = false, hidden, folded } = {}) {
  if (!state || !reports?.mods?.length) return null;
  if (state.claude?.installed !== true) return [];
  const on = enabledOf(state) ?? new Set();
  const has = new Set(Object.values(MOD));
  const onScreen = (id) => open && !hidden?.has(STANDS_IN[id]) && !folded?.has(STANDS_IN[id]);
  return reports.mods.map((r) => r.id)
    .filter((id) => has.has(id) && (on.has(id) || (id === MOD.collision && editWaits(reports))))
    .filter((id) => !(id in STANDS_IN) || onScreen(id));
}

/// [modsView]'s answer for a pane with no reports of its own to show: `view`
/// ([paneViewOf]) is Claude's list of agents, or an agent whose mods haven't
/// reported yet. No cards, and a `note` in their place. Null where there
/// would be none anyway: no Claude Code on the host, or every mod off.
export function agentsView({ state, view, host = "This Mac" } = {}) {
  if (!view || state?.claude?.installed !== true || !enabledOf(state)?.size) return null;
  const note = view.list
    ? { title: "Open an agent to see its cards.", text: "Claude's list of agents is on screen now. Each agent has cards of its own: what it is doing, what it changed and what waits on you." }
    : { title: "Reading this agent's cards…", text: "They show once its mods report." };
  return { tone: "on", label: `Claude agents on ${host}`, allOff: false, needs: 0, risenIds: [], closed: [], cards: [], note };
}

/// Everything the Claude button and the sidebar show for one pane, or null
/// when they don't exist ([modsPresent]). `state` is its host's
/// claude_mods_list answer, `reports` its modReportsOf, `host` the host's
/// name as the app says it; `ui` the sidebar's own: `folded` (a Set of card
/// ids), `lines` (a Set of what is opened inside the cards: "shield",
/// "changes", "agent:<id>"), the person's `order` ([baseOrder]), the cards they
/// `hidden` (a Set) and the risen ones they `placed` ([placedNow]).
///
/// Answers `{ tone, label, allOff, needs, risenIds, closed, cards }`: the
/// button's dot (status bridge's state; "on" without it), its tooltip,
/// whether every mod is off, how many things wait on the person, the cards
/// that go on top while they are there, the hidden cards that would show (in
/// order), and the cards on screen in the person's order. Needs you rises to
/// the top unless placed by hand since; while an edit waits it shows even if
/// hidden, and can't be closed or folded. Each card is
/// `{ id, mods, name, title, count, sum, urgent, closable, folded, data }`.
export function modsView({ state, reports, now = Date.now(), host = "This Mac", ui = {} } = {}) {
  if (!modsPresent(state, reports)) return null;
  const on = enabledOf(state) ?? new Set();
  const waits = editWaits(reports);
  const by = new Map(reports.mods.filter((r) => on.has(r.id) || (waits && r.id === MOD.collision)).map((r) => [r.id, r]));
  const ctx = { now, host, lines: ui.lines ?? new Set() };
  const session = sessionCard(by, ctx);
  const all = new Map([
    needsCard(by, ctx), session, agentsCard(by.get(MOD.agents), ctx), shipCard(by.get(MOD.desk), ctx),
    runningCard(by.get(MOD.dock), ctx), changesCard(by.get(MOD.touch), ctx),
  ].filter(Boolean).map((c) => [c.id, c]));
  const hidden = ui.hidden ?? new Set();
  const placed = ui.placed ?? new Set();
  const present = baseOrder(ui.order).filter((id) => all.has(id));
  const risenIds = present.filter((id) => all.get(id).lifted);
  let shown = present.filter((id) => !hidden.has(id) || all.get(id).urgent);
  const up = shown.filter((id) => all.get(id).lifted && !placed.has(id));
  shown = [...up, ...shown.filter((id) => !up.includes(id))];
  const cards = shown.map((id) => {
    const c = all.get(id);
    return { ...c, name: CARD_NAME[id], closable: !c.urgent, folded: !!ui.folded?.has?.(id) && !c.urgent };
  });
  const hasBridge = by.has(MOD.bridge);
  return {
    tone: hasBridge ? session.data.state : "on",
    label: hasBridge ? `Claude Code — ${session.data.line}` : `Claude Code on ${host}`,
    allOff: on.size === 0 || by.size === 0, needs: all.get("needs")?.count.n ?? 0, risenIds,
    closed: present.filter((id) => !shown.includes(id)), cards,
  };
}
