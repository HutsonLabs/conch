// Auto-land's decisions, kept pure so bun can pin them
// (ui/test/autoLand.test.js); autoLandUi.js does the IO and titlebar.js the
// breadcrumb.
//
// An agent working in a jj workspace (`<repo>/.worktrees/<slug>`) lands that
// workspace on the bookmark its breadcrumb picks (hut_core::land) when it
// finishes a turn and goes idle. "Idle" is the Sessions view's own verdict
// (agentSessions.js cardStatus: working or waiting is busy; finished or idle
// is idle) for a Claude session, and the stream's for a detached agent
// (agents_list's turns/midTurn, from hut_core::history::turn_state). A land
// fires once per busy → idle transition, never on a first sighting: an agent
// already idle when the app starts isn't one that just finished.

/// The jj workspace a path is in, by its place under `.worktrees/`:
/// `{ root, repo, slug }`, or null.
export function workspaceOf(path) {
  const m = /^(.*)\/\.worktrees\/([^/]+)(?:\/.*)?$/.exec(String(path ?? "").replace(/\/+$/, ""));
  if (!m || !m[1] || !m[2]) return null;
  return { root: `${m[1]}/.worktrees/${m[2]}`, repo: m[1], slug: m[2] };
}

/// A Sessions card's status as busy or idle (null: neither, e.g. an error).
export function cardPhase(status) {
  if (status === "working" || status === "waiting") return "busy";
  if (status === "done" || status === "idle") return "idle";
  return null;
}

/// A detached agent's agents_list row as busy or idle: mid-turn is busy;
/// between turns (one finished, not mid-turn) is idle, live or exited. A
/// row from an older backend (no turn fields) is neither.
export function agentPhase(row) {
  if (typeof row?.midTurn !== "boolean") return null;
  if (row.midTurn) return row.live ? "busy" : null; // died mid-turn: nothing finished
  return (row.turns ?? 0) > 0 ? "idle" : null;
}

/// Watch entries `{ key, phase, cwd, conn }` against the phases seen last
/// (`prev`: key → phase). Returns the new map and the entries to land: those
/// that went busy → idle in a `.worktrees/` workspace, one per workspace
/// (per host).
export function idleTransitions(prev, entries) {
  const next = new Map();
  const land = [];
  const seen = new Set();
  for (const e of entries ?? []) {
    if (!e?.key || !e.phase) continue;
    next.set(e.key, e.phase);
    if (prev?.get(e.key) !== "busy" || e.phase !== "idle") continue;
    const ws = workspaceOf(e.cwd);
    if (!ws) continue;
    const id = `${e.connKey ?? ""}|${ws.root}`;
    if (seen.has(id)) continue;
    seen.add(id);
    land.push({ ...e, workspace: ws });
  }
  return { next, land };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/// The toast for a land report (hut_core::land::LandReport): `{ text, tone }`,
/// or null for one that says nothing worth a toast (nothing to land, or
/// work kit's hooks haven't landed yet). `manual`: the user asked, so
/// "nothing to land" is said too.
export function landToast(r, { manual = false } = {}) {
  if (!r) return null;
  const ws = r.workspace ?? "workspace";
  switch (r.outcome) {
    case "landed":
      return { text: `landed ${ws} → ${r.target}`, tone: "ok" };
    case "conflict": {
      const list = (r.changes ?? [])
        .map((c) => `${String(c.change).slice(0, 8)} ${c.subject || "(no description)"}${c.paths?.length ? ` (${c.paths.join(", ")})` : ""}`);
      const which = list.length ? `${plural(list.length, "change", "changes")} conflict: ${list.join("; ")}` : "its changes conflict";
      return {
        text: `${ws} didn't land on ${r.target}: ${which}. Resolve them in ${r.root ?? ws} ` +
          "(jj new <change>, fix the files, jj squash -u), then land again.",
        tone: "err",
      };
    }
    case "missingBookmark":
      return {
        text: `${ws} can't land: ${r.target} is not a local bookmark. Pick another target in the breadcrumb (term.hut never creates one).`,
        tone: "err",
      };
    case "busy":
      return { text: `${ws} is still being landed by another lander; try again when it's done.`, tone: "info" };
    case "nothing":
      return manual ? { text: `Nothing in ${ws} to land on ${r.target}`, tone: "info" } : null;
    case "pending":
      return manual ? { text: `${ws} has work not yet in ${r.target}; kit's hooks land it when its session stops`, tone: "info" } : null;
    default:
      return null;
  }
}

/// The breadcrumb's "land onto" label: `→ target`, flagged when the target
/// is missing.
export function landLabel(info) {
  if (!info?.target) return "";
  return info.missing ? `→ ${info.target} (missing)` : `→ ${info.target}`;
}

/// The "land onto" menu's bookmark rows: every local bookmark, the target
/// checked, the integration branch marked; a missing target is listed too
/// (checked, flagged) so it can be seen and replaced.
export function targetRows(info) {
  if (!info) return [];
  const names = [...(info.bookmarks ?? [])];
  if (info.target && !names.includes(info.target)) names.unshift(info.target);
  return names.map((name) => ({
    name,
    checked: name === info.target,
    integration: name === info.integration,
    missing: !(info.bookmarks ?? []).includes(name),
  }));
}

/// Who lands this workspace when its agent goes idle, for the menu's note.
export function landerNote(info, autoLand) {
  if (!autoLand) return "Auto-land is off: Land now lands it.";
  if (info?.kitHooks) return "kit's Claude hooks land it when a session stops.";
  return info?.kit ? "Lands through kit merge when its agent goes idle." : "Lands when its agent goes idle.";
}
