// Pure helpers for git://status snapshots (the consolidated status service,
// #53). The backend pushes one snapshot per watched repo whenever anything
// changed; these functions turn it into the shapes the UI keeps — no DOM, no
// invoke, so they're unit-testable.

/// Sum every file's churn onto each of its ancestor directories, so a
/// collapsed folder can say how much moved inside it without being expanded.
export function rollUpDirStats(stats) {
  const dirStats = new Map();
  for (const [rel, st] of stats) {
    let i = rel.lastIndexOf("/");
    while (i > 0) {
      const dir = rel.slice(0, i);
      const acc = dirStats.get(dir) || { added: 0, deleted: 0 };
      acc.added += st.added;
      acc.deleted += st.deleted;
      dirStats.set(dir, acc);
      i = rel.lastIndexOf("/", i - 1);
    }
  }
  return dirStats;
}

/// snapshot → the state maps the tree keeps: entries verbatim, path → status
/// letter, every ancestor dir of a change, per-file churn and its dir roll-up.
/// Untracked directories arrive from porcelain with a trailing slash.
export function snapshotMaps(snap) {
  const entries = snap?.entries ?? [];
  const files = new Map(entries.map((e) => [e.path, e.status]));
  const dirs = new Set();
  for (const rel of files.keys()) {
    if (rel.endsWith("/")) dirs.add(rel.slice(0, -1));
    let i = rel.lastIndexOf("/", rel.length - 2);
    while (i > 0) {
      dirs.add(rel.slice(0, i));
      i = rel.lastIndexOf("/", i - 1);
    }
  }
  const stats = new Map(
    (snap?.stats?.files ?? []).map((f) => [f.path, { added: f.added, deleted: f.deleted }]),
  );
  return { entries, files, dirs, stats, dirStats: rollUpDirStats(stats) };
}

/// The snapshot of a folder that isn't in a git repo at all — git's own
/// "fatal: not a git repository (or any of the parent directories): .git".
/// Not trouble to report: the sidebar disables its git view instead.
export function isNotRepo(snap) {
  return /not a git repository/i.test(snap?.error ?? "");
}

/// What the sidebar banner should show for a snapshot: a git failure wins
/// (the last good state stays on screen behind it — a broken repo must not
/// read as "clean"), then an in-progress merge/rebase/cherry-pick, else
/// nothing. No repo at all is not a failure (isNotRepo).
export function bannerFor(snap) {
  if (isNotRepo(snap)) return null;
  if (snap?.error) return { kind: "err", text: snap.error };
  if (snap?.op) return { kind: "op", text: `${snap.op} in progress` };
  return null;
}

/// "↑2 ↓1" readout vs upstream, or "" when there's no upstream or nothing to
/// say. ahead/behind are null (unknown) with no upstream — that's silence,
/// not zero.
export function aheadBehind(snap) {
  if (!snap?.upstream) return "";
  const a = snap.ahead ?? 0;
  const b = snap.behind ?? 0;
  if (!a && !b) return "";
  return [a ? `↑${a}` : "", b ? `↓${b}` : ""].filter(Boolean).join(" ");
}
