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
//                           inTurn, turnAt, marks: [{ at, state, label }], model, version }
//   conch-kit-guard       { state, repo, path, change, deny: { command, jj, at } | null,
//                           decisions: [{ command, jj, at }], machines, secrets }
//   conch-kit-desk        { repo, actions: [merge|push|release], pins: [{ id, page, target, text, at, isNew }],
//                           jobs: [{ kind, name, state, note, startedAt, finishedAt }] }
//   conch-secret-shield   { blocked, masked, alert, events: [{ kind, text, tool, at }] }
//   conch-collision-guard { pending: { path, by, session, tool, mins, stat, diff: [line], inTerminal } | null,
//                           last: { verdict, path, by, at } | null }
//   conch-cache-keeper    { ctx: { usedK, windowK }, limits: [{ label, pct, resets, kind, at }],
//                           cache: { coldAt, ttl } | null }
//                         (a limit's kind is the engine's, five_hour / seven_day / …, else
//                         its label says which; resets is how its reset reads, "Fri 9:00";
//                         at, when known, the reset's time, for "in 3d 14h")
//   conch-process-dock    { procs: [{ id, cmd, port, pid, status, since }] }
//   conch-touch-map       { total, files: [{ path, kinds: [read|edited|created], at, note, bash, count }] }
//   conch-pane-mentions   { draft, attached: [{ pane, desc, lines }], problem }
//   conch-detach          { agent: { id, label, status, last } | null }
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
  kit: "conch-kit-guard",
  handoff: "conch-handoff",
  desk: "conch-kit-desk",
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

/// `mods`: the plugins a card speaks for (its own, or several with `mod` null).
const card = (id, mod, title, extra) => ({ id, mod, mods: mod ? [mod] : [], title, count: null, sum: "", urgent: false, lifted: false, ...extra });

function claudeCard(b, ctx) {
  if (!b) {
    return card("claude", MOD.bridge, "Claude Code", {
      sum: ctx.host,
      data: { bridge: false, host: ctx.host },
    });
  }
  const state = STATE_WORD[b.state] ? b.state : "idle";
  const live = state === "working" || state === "blocked";
  const line = state === "blocked" ? `Waiting on you${b.kind ? ` · ${b.kind}` : ""}`
    : live ? `${STATE_WORD[state]} · ${elapsed(ctx.now - (b.since ?? ctx.now))}` : STATE_WORD[state];
  return card("claude", MOD.bridge, b.title && b.title !== "Claude Code" ? b.title : "Claude Code", {
    sum: line,
    data: {
      bridge: true, state, line, detail: b.detail ?? null, tool: b.tool ?? null, turns: b.turns ?? 0,
      session: b.session ?? null, host: ctx.host, model: b.model ?? null, version: b.version ?? null,
    },
  });
}

function turnCard(b, ctx) {
  const marks = Array.isArray(b.marks) ? b.marks : [];
  const rows = marks.map((m, i) => ({
    state: m.state,
    label: m.label,
    at: countdown(Math.max(0, m.at - (b.turnAt ?? m.at))),
    last: i === marks.length - 1,
  }));
  const state = STATE_WORD[b.state] ? b.state : "idle";
  return card("turn", MOD.bridge, "Turn", {
    count: b.turns ? { n: b.turns, tone: null } : null,
    sum: marks.length ? `${marks.length} step${marks.length === 1 ? "" : "s"}` : "no turn yet",
    data: { title: b.title ?? "", state, rows, inTurn: !!b.inTurn, now: ctx.now },
  });
}

function collisionCard(r, ctx) {
  const p = r.pending ?? null;
  const last = r.last ?? null;
  return card("collision", MOD.collision, "Collision guard", {
    urgent: !!p,
    count: p ? { n: 1, tone: "y" } : null,
    sum: p ? "needs you" : "quiet",
    data: {
      pending: p,
      last: last ? { ...last, ago: ago(last.at, ctx.now) } : null,
    },
  });
}

/// kit guard's row: only a deny since the last prompt. That it is on, and what
/// it denied before, is nothing to look at.
function guardRow(r, ctx) {
  const d = r?.deny ?? null;
  if (!d) return null;
  const what = d.command?.startsWith?.("jj ") ? "a jj command" : "a git write";
  return { id: "guard", mod: MOD.kit, label: "kit guard", text: `denied ${what}`, tone: "r", short: `denied ${what}`, data: { ...d, what, ago: ago(d.at, ctx.now) } };
}

const listOf = (v) => (Array.isArray(v) ? v : []);
const JOB_WORD = { merge: "Landing", release: "Release", verify: "Verify", run: "Run" };
const JOB_STATE = { running: "working", ok: "done", failed: "error", lost: "error" };

/// The pins left on the repo's pages (kit desk), the new ones counted.
function pinsRow(r, ctx) {
  const pins = listOf(r?.pins).map((p) => ({
    id: p.id, where: p.target ? `${p.page} · ${p.target}` : p.page, text: p.text || "(no text)", ago: ago(p.at, ctx.now), isNew: !!p.isNew,
  })).reverse();
  if (!pins.length) return null;
  const fresh = pins.filter((p) => p.isNew).length;
  const text = `${pins.length} open${fresh ? ` · ${fresh} new` : ""}`;
  return {
    id: "pins", mod: MOD.desk, label: "Pins", text, tone: fresh ? "y" : null, short: fresh ? `${fresh} new pin${fresh === 1 ? "" : "s"}` : "",
    data: { pins: pins.slice(0, 5), more: Math.max(0, pins.length - 5) },
  };
}

/// What kit is doing (landings, releases, verifies, runs) and just did.
const kitJobs = (r, ctx) => listOf(r?.jobs).map((j) => ({
  state: JOB_STATE[j.state] ?? "idle", label: `${JOB_WORD[j.kind] ?? j.kind} ${j.name}`,
  note: j.state === "lost" ? "stopped without a word" : j.note ?? "",
  took: elapsed((j.finishedAt ?? ctx.now) - j.startedAt),
}));

function shieldCard(r, ctx) {
  const blocked = r.blocked ?? 0, masked = r.masked ?? 0;
  const events = (Array.isArray(r.events) ? r.events : []).slice(-4).reverse()
    .map((e) => ({ kind: e.kind, text: e.text, meta: `${e.tool ?? ""}${e.tool ? " · " : ""}${ago(e.at, ctx.now)}` }));
  return card("shield", MOD.shield, "Secret shield", {
    urgent: !!r.alert,
    count: blocked ? { n: blocked, tone: "r" } : masked ? { n: masked, tone: null } : null,
    sum: `${blocked} blocked · ${masked} masked`,
    data: { blocked, masked, alert: r.alert ?? null, events },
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

/// Usage: a ring each for the prompt cache, the context, the 5-hour and the
/// weekly limit, then any other window as a bar, each meter with its ARIA
/// values (now / max / text). The header says when the week resets (else the
/// 5 hours). A window the engine didn't report is left out, never shown as
/// zero; a reset with no `at` says only what `resets` says.
function usageCard(r, ctx) {
  const used = r.ctx?.usedK ?? 0, win = r.ctx?.windowK || 200;
  const pct = Math.min(100, Math.round((used / win) * 100));
  const limits = (Array.isArray(r.limits) ? r.limits : []).map((l) => {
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
  const next = [wk, h5].find((l) => l && (l.resets || l.in));
  const sum = next ? (next.resets ? `resets ${next.resets}` : `resets in ${next.in}`) : `${pct}% context`;
  return card("usage", MOD.cache, "Usage", { sum, data: { rings, bars } });
}

const PROC_WORD = { starting: "starting…", ready: "running", stopped: "stopped", exited: "exited" };
function procsRow(r, ctx) {
  const procs = listOf(r?.procs).map((p) => ({
    id: p.id, cmd: p.cmd, port: p.port ? `:${p.port}` : "", pid: p.pid ?? null,
    status: PROC_WORD[p.status] ? p.status : "ready",
    word: PROC_WORD[p.status] ?? "running",
    up: p.status === "ready" && p.since ? `up ${ago(p.since, ctx.now)}` : "",
  }));
  if (!procs.length) return null;
  const live = procs.filter((p) => p.status === "ready" || p.status === "starting").length;
  const text = live ? `${live} running` : "none running";
  return { id: "procs", mod: MOD.dock, label: "Processes", text, tone: null, short: live ? text : "", data: { procs } };
}

function filesRow(r, ctx) {
  const files = listOf(r?.files).map((f) => {
    const kinds = new Set(f.kinds ?? []);
    const kind = kinds.has("created") ? "C" : kinds.has("edited") ? "E" : "R";
    const cut = f.path.lastIndexOf("/") + 1;
    return { kind, dir: f.path.slice(0, cut), file: f.path.slice(cut), ago: ago(f.at, ctx.now), at: f.at, note: f.note ?? "" };
  }).sort((a, b) => b.at - a.at);
  const n = (k) => files.filter((f) => f.kind === k).length;
  // A long session's report lists the latest and says how many there are.
  const total = Math.max(files.length, Number.isFinite(r?.total) ? r.total : 0);
  if (!total) return null;
  const filter = ["R", "E", "C"].includes(ctx.touchFilter) ? ctx.touchFilter : "all";
  const changed = [n("E") && `${n("E")} edited`, n("C") && `${n("C")} created`].filter(Boolean).join(" · ");
  return {
    id: "files", mod: MOD.touch, label: "Files", text: changed || `${total} read`, tone: null, short: changed,
    data: {
      filter,
      chips: [["all", "All"], ["R", `Read ${n("R")}`], ["E", `Edited ${n("E")}`], ["C", `Created ${n("C")}`]],
      files: files.filter((f) => filter === "all" || f.kind === filter),
      total,
    },
  };
}

/// The panes whose screens went along with the last prompt (or are about to).
function panesRow(r) {
  const attached = listOf(r?.attached);
  const [draft, problem] = [r?.draft ?? null, r?.problem ?? null];
  if (!draft && !problem && !attached.length) return null;
  const text = draft ? `@pane:${draft} in the prompt` : problem ? "not attached" : `${attached.length} attached`;
  return { id: "panes", mod: MOD.mentions, label: "Panes", text, tone: problem && !draft ? "y" : null, short: "", data: { draft, attached, problem } };
}

/// Activity: one card for the mods that only have something to say now and
/// then (kit guard, kit desk's pins, the process dock, the touch map, @pane).
/// A line each, only while it says something, that opens to its detail
/// (`ctx.activity`, a Set of the open lines).
function activityCard(by, ctx) {
  const mods = [MOD.kit, MOD.desk, MOD.dock, MOD.touch, MOD.mentions].filter((id) => by.has(id));
  if (!mods.length) return null;
  const rows = [
    guardRow(by.get(MOD.kit), ctx), pinsRow(by.get(MOD.desk), ctx), procsRow(by.get(MOD.dock), ctx),
    filesRow(by.get(MOD.touch), ctx), panesRow(by.get(MOD.mentions)),
  ].filter(Boolean).map((r) => ({ ...r, open: ctx.activity.has(r.id) }));
  return card("activity", null, "Activity", {
    mods, sum: rows.map((r) => r.short).filter(Boolean).slice(0, 2).join(" · ") || "quiet", data: { rows },
  });
}

function detachCard(r) {
  const a = r.agent ?? null;
  return card("detach", MOD.detach, "Detach", {
    sum: a ? `${a.id} · ${a.status}` : "in this pane",
    data: { agent: a },
  });
}

/// Quick Actions' handoff: how full the chat is against the range it hands
/// off in, what it is doing, and the last file.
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
    off: ["Off", "off", "This chat fills up and is compacted, as without the mod."],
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
    file: r.file ?? null, keepDays: r.keepDays ?? null,
    // Its automatic handoff's switch; none while one is being made.
    auto: ["writing", "swapping", "stopping"].includes(phase) ? null : phase === "off" || phase === "blocked" ? "on" : "off",
  };
}

const KIT_ACTIONS = [["merge", "Merge"], ["push", "Push"], ["release", "Release"]];

/// Quick Actions: Handoff (conch-handoff) and kit's Merge, Push and Release
/// (conch-kit-desk, those its report offers), what kit is doing about them,
/// and where the automatic handoff stands. It rises under Claude's card from
/// the moment a handoff is due until it is done.
function actionsCard(by, ctx) {
  const h = by.has(MOD.handoff) ? handoffOf(by.get(MOD.handoff)) : null;
  const desk = by.get(MOD.desk);
  const offered = listOf(desk?.actions);
  const jobs = kitJobs(desk, ctx);
  const acts = [
    ...(h ? [{ mod: MOD.handoff, op: "now", label: "Handoff", disabled: h.auto === null }] : []),
    ...KIT_ACTIONS.filter(([op]) => offered.includes(op)).map(([op, label]) => ({ mod: MOD.desk, op, label, disabled: false })),
  ];
  if (!acts.length && !jobs.length) return null;
  const live = jobs.find((j) => j.state === "working");
  return card("actions", null, "Quick Actions", {
    mods: [MOD.handoff, MOD.desk].filter((id) => by.has(id)), lifted: !!h?.busy,
    sum: h?.busy ? h.sum : live ? live.label : "",
    data: { acts, jobs: jobs.slice(0, 3), handoff: h },
  });
}

/* ---- the person's order, the cards they hid, the tab they follow ---- */

/// Where the person's arrangement is kept (uistate, shared by every window,
/// winState.js SHARED): the cards' order, the ones hidden with their ✕, and
/// whether the first hide's "Settings › Claude mods brings it back" was said.
export const CARD_KEYS = { order: "claudeModsOrder", hidden: "claudeModsHidden", hint: "claudeModsHideHint" };

/// Every card, in its default place: Claude first, then the turn, the shield,
/// Usage, Quick Actions, Activity, detach, and the collision guard last (it
/// rises when it waits on you).
export const CARD_IDS = ["claude", "turn", "shield", "usage", "actions", "activity", "detach", "collision"];

/// What a card is called wherever it is named (its ✕, Settings' Show, the
/// announcements): Claude's header may carry the session's title instead.
export const CARD_NAME = {
  claude: "Claude Code", turn: "Turn", shield: "Secret shield", usage: "Usage", actions: "Quick Actions", activity: "Activity",
  detach: "Detach", collision: "Collision guard",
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

/// The cards that wait on the person and were placed by hand since they
/// started waiting (they don't rise again): `placed` minus what no longer
/// waits, plus `add` (the waiting ones, after a move).
export function placedNow(placed, urgentIds, add = []) {
  const urg = new Set(urgentIds);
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

/// The mods this page draws a card for in a pane, for the mods themselves
/// (claudeModsSay.js; the collision guard asks here instead of in the
/// terminal): those with a card here that are on on its host. null while the
/// host's switches aren't known; none where the sidebar can't show. A card the
/// person closed with its ✕ still counts, and the collision guard counts while
/// an edit waits whatever its switch says, since its card shows then.
export function shownMods(state, reports) {
  if (!state || !reports?.mods?.length) return null;
  if (state.claude?.installed !== true) return [];
  const on = enabledOf(state) ?? new Set();
  const has = new Set(Object.values(MOD));
  return reports.mods.map((r) => r.id)
    .filter((id) => has.has(id) && (on.has(id) || (id === MOD.collision && editWaits(reports))));
}

/// [modsView]'s answer for a pane with no reports of its own to show: `view`
/// ([paneViewOf]) is Claude's list of agents, or an agent whose mods haven't
/// reported yet. No cards, and a `note` in their place. Null where there
/// would be none anyway: no Claude Code on the host, or every mod off.
export function agentsView({ state, view, host = "This Mac" } = {}) {
  if (!view || state?.claude?.installed !== true || !enabledOf(state)?.size) return null;
  const note = view.list
    ? { title: "Open an agent to see its cards.", text: "Claude's list of agents is on screen now. Each agent has cards of its own: its turn, usage, files and edits that wait on you." }
    : { title: "Reading this agent's cards…", text: "They show once its mods report." };
  return { tone: "on", label: `Claude agents on ${host}`, allOff: false, needs: 0, urgentIds: [], closed: [], cards: [], note };
}

/// Everything the Claude button and the sidebar show for one pane, or null
/// when they don't exist ([modsPresent]). `state` is its host's
/// claude_mods_list answer, `reports` its modReportsOf, `host` the host's
/// name as the app says it; `ui` the sidebar's own: `folded` (a Set of card
/// ids), `activity` (a Set of Activity's open lines), `touchFilter`, the person's `order` ([baseOrder]), the cards they
/// `hidden` (a Set) and the waiting ones they `placed` ([placedNow]).
///
/// Answers `{ tone, label, allOff, needs, urgentIds, closed, cards }`: the
/// button's dot (status bridge's state; "on" without it), its tooltip,
/// whether every mod is off, how many cards wait on the person and which,
/// the hidden cards that would show (in order), and the cards on screen in
/// the person's order — a card that waits on you shows even if hidden, and
/// rises under Claude's unless placed by hand since. Each card is
/// `{ id, mod, mods, name, title, count, sum, urgent, closable, folded, data }`;
/// one that waits on you can't be closed until it's answered.
export function modsView({ state, reports, now = Date.now(), host = "This Mac", ui = {} } = {}) {
  if (!modsPresent(state, reports)) return null;
  const on = enabledOf(state) ?? new Set();
  const waits = editWaits(reports);
  const by = new Map(reports.mods.filter((r) => on.has(r.id) || (waits && r.id === MOD.collision)).map((r) => [r.id, r]));
  const ctx = { now, host, touchFilter: ui.touchFilter ?? "all", activity: ui.activity ?? new Set() };
  const b = by.get(MOD.bridge) ?? null;
  const claude = claudeCard(b, ctx);
  const all = new Map([["claude", claude]]);
  if (b) all.set("turn", turnCard(b, ctx));
  const BUILD = [[MOD.shield, shieldCard], [MOD.cache, usageCard], [MOD.detach, detachCard], [MOD.collision, collisionCard]];
  const made = [...BUILD.filter(([id]) => by.has(id)).map(([id, make]) => make(by.get(id), ctx)), actionsCard(by, ctx), activityCard(by, ctx)];
  for (const c of made) if (c) all.set(c.id, c);
  const hidden = ui.hidden ?? new Set();
  const placed = ui.placed ?? new Set();
  const present = baseOrder(ui.order).filter((id) => all.has(id));
  const urgentIds = present.filter((id) => all.get(id).urgent);
  let shown = present.filter((id) => !hidden.has(id) || all.get(id).urgent);
  const up = shown.filter((id) => (all.get(id).urgent || all.get(id).lifted) && !placed.has(id));
  shown = shown.filter((id) => !up.includes(id));
  shown.splice(shown.indexOf("claude") + 1, 0, ...up);
  const cards = shown.map((id) => {
    const c = all.get(id);
    return { ...c, name: CARD_NAME[id], closable: !c.urgent, folded: !!ui.folded?.has?.(id) && !(waits && id === "collision") };
  });
  const tone = b ? claude.data.state : "on";
  const label = b ? `Claude Code — ${claude.data.line}` : `Claude Code on ${host}`;
  return {
    tone, label, allOff: on.size === 0 || by.size === 0, needs: urgentIds.length, urgentIds,
    closed: present.filter((id) => !shown.includes(id)), cards,
  };
}
