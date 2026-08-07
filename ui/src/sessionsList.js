// Pure logic for the sessions drawer (ui/src/claude.js): filter matching,
// project grouping, and keyboard-highlight movement. No DOM — everything here
// is exercised by ui/test/sessionsList.test.js.

/// Case-insensitive substring match of `query` against any of `fields`.
/// An empty (or whitespace-only) query matches everything — that's the
/// drawer's "no filter" state. Null/undefined fields are skipped, since agent
/// meta and session records are best-effort shapes.
export function matchesFilter(query, fields) {
  const q = (query ?? "").trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => f != null && String(f).toLowerCase().includes(q));
}

/// Recent-transcript rows ({ id, title, cwd, mtime }) matching `query` over
/// title, cwd, and session id.
export function filterSessions(sessions, query) {
  return sessions.filter((s) => matchesFilter(query, [s.title, s.cwd, s.id]));
}

/// Agent rows ({ id, meta: { label, cwd, session_id } }) matching `query`.
/// The label is what the drawer shows as the title, so it's the title field.
export function filterAgents(agents, query) {
  return agents.filter((a) =>
    matchesFilter(query, [a.meta?.label, a.meta?.cwd, a.id, a.meta?.session_id])
  );
}

/// Group transcript rows by project (cwd). Returns
/// [{ cwd, name, mtime, sessions }] with groups ordered most-recent-first
/// (by the newest transcript inside each), and each group's sessions newest
/// first. A missing cwd groups under "" and displays as "?".
export function groupSessions(sessions) {
  const byCwd = new Map();
  for (const s of sessions) {
    const key = s.cwd ?? "";
    if (!byCwd.has(key)) byCwd.set(key, []);
    byCwd.get(key).push(s);
  }
  const groups = [...byCwd.entries()].map(([cwd, list]) => {
    list.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
    return { cwd, name: projectName(cwd), mtime: list[0]?.mtime ?? 0, sessions: list };
  });
  groups.sort((a, b) => b.mtime - a.mtime);
  return groups;
}

/// Display name for a group header: the path's basename ("/a/b/repo" → "repo").
export function projectName(cwd) {
  if (!cwd) return "?";
  const parts = String(cwd).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "?";
}

/// Move the keyboard highlight by `delta` over `count` visible rows. -1 means
/// nothing highlighted; the first press in either direction lands on an end
/// rather than skipping past it, and movement clamps at the ends (no wrap —
/// the drawer is a list, not a carousel).
export function moveHighlight(index, delta, count) {
  if (count <= 0) return -1;
  if (index < 0) return delta > 0 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, index + delta));
}
