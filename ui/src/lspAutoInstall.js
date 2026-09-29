// Automatic language-server installs, pure: which servers a workspace's
// files call for, which of those actually need installing, the reducer that
// walks the installs one at a time, the words and the fraction the titlebar
// bar shows, and the record that keeps a workspace from being scanned twice
// a session and a failed install from being retried until the next launch.
// No DOM, no Tauri — lspAutoInstallUi.js does the scanning, the invokes and
// the painting; lsp.js's hint bar reads hintFor to stand down.
//
// Why this exists: the click-driven install (lspStatusUi.js) asks once per
// file type — open a .py, click Install, open a .go, click Install — which
// is "too many steps" for something the app can work out on its own. When a
// workspace opens, the backend tallies its files by extension; from that the
// servers it needs follow, and the ones missing get installed in turn, with
// the progress in the top row where a wait belongs and an × to stop it. No
// prompt: the setting (lspAutoInstall, on by default) is the consent, and
// the × is the veto — a declined server stays declined.
//
// The install policy — brew first, bun when the server is an npm package,
// never npm/npx, the no-sudo portable route when there's no brew — is
// lspStatus.js's installPlan / installCommand; this module only decides
// who gets it.
//
// Sessions: SESSION is minted once per module load, i.e. per app run. A
// failure is recorded with it, so "don't retry a failed install" holds for
// this session and lapses on the next launch (the user may have fixed the
// cause); an in-progress mark left by a session that died is likewise
// ignored. Declines (the × and the hint bar's own dismissal) carry no
// session: no is no.
import { SERVERS, BREW_INSTALL, installPlan, installCommand, runnable } from "./lspStatus.js";
import { hostKey } from "./hostPaths.js";

export const SESSION = (Math.random().toString(36) + "000000").slice(2, 10);

// --- What the workspace needs -----------------------------------------------

/// The servers implied by an extension tally ({ ext: count }), most files
/// first; a server's extensions pool into one count, ties keep the table's
/// order, unknown extensions and zero counts don't figure.
export function serversForWorkspace(exts, servers = SERVERS) {
  if (!exts) return [];
  const counts = servers.map((server, order) => ({
    server, order,
    n: server.exts.reduce((sum, e) => sum + (Number(exts[e]) || 0), 0),
  }));
  return counts
    .filter((c) => c.n > 0)
    .sort((a, b) => b.n - a.n || a.order - b.order)
    .map((c) => c.server);
}

/// The queue: [{ server, command }] for every needed server that can't run
/// (`probe(name)` answers for its bin and for "bun") and has a plan — a
/// bun-launchable server with bun there has none — minus the ids in `skip`
/// (declined, or failed this session).
/// Whether a plan can run with nobody watching. The Homebrew installer stops
/// at a sudo prompt and `xcode-select --install` pops a GUI dialog; neither
/// is ours to fire from a background queue, so servers behind them stay with
/// the hint bar, where the person clicks. (The Xcode servers are the reason
/// this checks each step, not just the first.)
export const unattended = (steps) =>
  steps.every((s) => s !== BREW_INSTALL && !s.startsWith("xcode-select"));

export function planInstalls(needed, probe, { hasBrew, hasBun, mac = true }, { skip } = {}) {
  const out = [];
  for (const server of needed ?? []) {
    if (skip?.has(server.id)) continue;
    if (runnable(server, { hasBin: !!probe?.(server.bin), hasBun })) continue;
    const steps = installPlan(server, { hasBrew, hasBun, mac });
    if (!steps.length || !unattended(steps)) continue;
    out.push({ server, command: installCommand(steps) });
  }
  return out;
}

// --- The queue reducer -------------------------------------------------------
//
// One state for the whole run: the steps (each with an id the backend echoes
// on its events), which one is current, the last output line of it, and the
// outcome per server id once known:
//   installed  the command finished and the binary probed present
//   missing    it finished but the binary still isn't there (xcode-select
//              hands off to a GUI installer; a formula that put it elsewhere)
//   failed     non-zero exit — `code`, and `detail` (the backend's reason,
//              else the last line)
//   cancelled  the × while it ran; skipped — never started because of it

export const EMPTY = Object.freeze({
  phase: "idle", run: null, items: [], index: -1, line: null, outcomes: {}, cancelled: false,
});

export function currentStep(state) {
  return state?.phase === "running" ? state.items[state.index] ?? null : null;
}

const advance = (s, outcome) => {
  const outcomes = { ...s.outcomes, [s.items[s.index].server.id]: outcome };
  const index = s.index + 1;
  const phase = index < s.items.length ? "running" : "finished";
  return { ...s, outcomes, index: phase === "running" ? index : s.index, line: null, phase };
};

/// Fold one event: { type: "start", items, run } (run names the batch — ids
/// are `${run}:${server.id}`); { type: "line", id, line }; { type: "done",
/// id, found }; { type: "failed", id, code, detail }; { type: "skip", id };
/// { type: "cancel" }. Events naming a step that isn't current (the
/// backend's own "failed" for a step already cancelled) change nothing.
export function nextQueue(prev, event) {
  const s = prev ?? EMPTY;
  if (!event) return s;
  if (event.type === "start") {
    const items = (event.items ?? []).map((it) => ({ ...it, id: `${event.run}:${it.server.id}` }));
    return {
      phase: items.length ? "running" : "finished", run: event.run ?? null,
      items, index: items.length ? 0 : -1, line: null, outcomes: {}, cancelled: false,
    };
  }
  const cur = currentStep(s);
  if (!cur) return s;
  switch (event.type) {
    case "cancel": {
      const outcomes = { ...s.outcomes, [cur.server.id]: { result: "cancelled" } };
      for (const it of s.items.slice(s.index + 1)) outcomes[it.server.id] = { result: "skipped" };
      return { ...s, outcomes, phase: "finished", line: null, cancelled: true };
    }
    case "line":
      return event.id === cur.id ? { ...s, line: event.line ?? null } : s;
    case "done":
      if (event.id !== cur.id) return s;
      return advance(s, event.found
        ? { result: "installed" }
        : { result: "missing", detail: `finished, but ${cur.server.bin.replace(/^xcrun:/, "")} still isn't on PATH` });
    case "failed":
      if (event.id !== cur.id) return s;
      return advance(s, {
        result: "failed", code: event.code ?? null,
        detail: event.detail ?? s.line ?? `exit ${event.code ?? "?"}`,
      });
    case "skip":
      return event.id === cur.id ? advance(s, { result: "skipped" }) : s;
    default:
      return s;
  }
}

// --- What the bar says ----------------------------------------------------------

const LINE_MAX = 48;

const clip = (line) => {
  const t = String(line ?? "").trim().replace(/\s+/g, " ");
  return t.length > LINE_MAX ? t.slice(0, LINE_MAX - 1) + "…" : t;
};

/// "Installing pyright (2 of 3) · Downloading…", the fraction of servers
/// done over total (the bar can't know how far one brew is), indeterminate
/// while a step runs. Hidden when idle.
export function progressLabel(state) {
  const s = state ?? EMPTY;
  const total = s.items.length;
  if (s.phase === "idle" || !total) {
    return { text: "", fraction: 0, indeterminate: false, hidden: true };
  }
  if (s.phase === "finished") {
    return { text: s.cancelled ? "Installs cancelled" : "Installs finished",
      fraction: 1, indeterminate: false, hidden: false };
  }
  const cur = s.items[s.index];
  const head = `Installing ${cur.server.name} (${s.index + 1} of ${total})`;
  const tail = clip(s.line);
  return {
    text: tail ? `${head} · ${tail}` : head,
    fraction: s.index / total,
    indeterminate: true,
    hidden: false,
  };
}

// --- The summary -----------------------------------------------------------------

/// The run's outcomes by kind, in queue order.
export function summary(state) {
  const s = state ?? EMPTY;
  const installed = [];
  const failed = [];
  for (const it of s.items) {
    const o = s.outcomes[it.server.id];
    if (!o) continue;
    if (o.result === "installed") installed.push(it.server.name);
    else if (o.result === "failed" || o.result === "missing") {
      failed.push({ name: it.server.name, detail: o.detail ?? null });
    }
  }
  return { installed, failed, cancelled: !!s.cancelled };
}

/// The toast at the end: "pyright, gopls installed"; a failure with its last
/// line; both when both happened; a bare cancel when nothing landed.
export function summaryToast(state) {
  const { installed, failed, cancelled } = summary(state);
  const parts = [];
  if (installed.length) parts.push(`${installed.join(", ")} installed`);
  for (const f of failed) parts.push(f.detail ? `${f.name} failed: ${f.detail}` : `${f.name} failed`);
  if (!parts.length) {
    return { message: cancelled ? "Language-server installs cancelled" : "Nothing to install", kind: "info" };
  }
  return { message: parts.join(" · "), kind: failed.length ? "err" : "ok" };
}

// --- Memo: one scan per workspace per session ---------------------------------------

export function workspaceKey(anchor) {
  return `${hostKey(anchor?.connection ?? null)}|${anchor?.path ?? ""}`;
}

export function createMemo() {
  const seen = new Set();
  return { seen: (k) => seen.has(k), mark: (k) => { seen.add(k); } };
}

// --- The persisted record (ui state, key "lspAutoInstall") ------------------------
//
// { failed: { [id]: { session, at, detail, shown? } }, declined: { [id]: true },
//   active: { [id]: session } }

const rec = (r) => ({ failed: { ...(r?.failed ?? {}) }, declined: { ...(r?.declined ?? {}) },
  active: { ...(r?.active ?? {}) } });

/// Fold a finished run in: failures pinned to the session (retried next
/// launch), cancelled/skipped declined for good, a success wiping both.
export function recordOutcomes(prev, state, { session, now = Date.now() }) {
  const r = rec(prev);
  for (const [id, o] of Object.entries(state?.outcomes ?? {})) {
    switch (o.result) {
      case "installed":
        delete r.failed[id];
        delete r.declined[id];
        break;
      case "failed":
      case "missing":
        r.failed[id] = { session, at: now, detail: o.detail ?? null };
        break;
      case "cancelled":
      case "skipped":
        r.declined[id] = true;
        break;
      default:
        break;
    }
    delete r.active[id];
  }
  return r;
}

/// The server ids the planner leaves alone: declined ones, this session's
/// failures, and the hint bar's own dismissals (`dismissed`, lsp.js's
/// lspHintDismissed map) — a bar closed with "don't suggest again" is a no.
export function skipSet(record, session, dismissed) {
  const out = new Set();
  for (const [id, on] of Object.entries(record?.declined ?? {})) if (on) out.add(id);
  for (const [id, f] of Object.entries(record?.failed ?? {})) if (f?.session === session) out.add(id);
  for (const [id, on] of Object.entries(dismissed ?? {})) if (on) out.add(id);
  return out;
}

/// Mark `ids` as being handled by this session's queue.
export function markHandling(prev, ids, session) {
  const r = rec(prev);
  for (const id of ids) r.active[id] = session;
  return r;
}

export function clearHandling(prev, ids) {
  const r = rec(prev);
  for (const id of ids) delete r.active[id];
  return r;
}

/// What the hint bar should know about a server: { kind: "handling" } while
/// this session's queue has it (the bar stays down — the top row is the
/// status), { kind: "failed", detail } once for a failure not yet shown,
/// else null.
export function hintFor(record, id, session) {
  if (record?.active?.[id] === session) return { kind: "handling" };
  const f = record?.failed?.[id];
  if (f && f.session === session && !f.shown) return { kind: "failed", detail: f.detail ?? null };
  return null;
}

export function markHintShown(prev, id) {
  const r = rec(prev);
  if (r.failed[id]) r.failed[id] = { ...r.failed[id], shown: true };
  return r;
}
