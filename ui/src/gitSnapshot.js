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

/// Which version control a snapshot (or a git_review_base listing) says its
/// repo is under: "jj" for a jj workspace, else "git" — a snapshot from a
/// build that predates the field is git.
export function snapVcs(snap) {
  return snap?.vcs === "jj" ? "jj" : "git";
}

/// What Conch may write in the repo (hut_core::vcs::Access): "jj" (a jj
/// workspace), "legacy" (a git worktree of a repo that uses jj: git's own
/// writes, until it lands), "read-only" (plain git) or "needs-jj" (a jj repo
/// on a host without jj). A conch-server from before the field still takes
/// git's writes, so without it a git repo is "legacy".
export function snapAccess(snap) {
  if (["jj", "legacy", "read-only", "needs-jj"].includes(snap?.access)) return snap.access;
  return snapVcs(snap) === "jj" ? "jj" : "legacy";
}

/// The actions that work on git's index, by the repo's access: only where
/// git writes. jj has no index to stage into and no stash (every edit is
/// already in the working-copy change). "git" reads as "legacy".
export function indexActions(access) {
  const git = access === "legacy" || access === "git";
  return { stage: git, stash: git };
}

/// Whether anything at all may be written: discard, branches, push, pull.
export const canWrite = (access) => access !== "read-only" && access !== "needs-jj";

/// Whether the commit button can go: git commits its index, so a message
/// and something staged (an amend needs no staged entry). A jj workspace has
/// no commit box (changesPanel.js).
export function commitEnabled({ message, amend, entries }) {
  return !!String(message ?? "").trim() && (amend || (entries ?? []).some((e) => e.index));
}

/// A history row's context-menu actions, by the repo's access: none where
/// nothing may be written. jj has
/// no soft/mixed reset: its answer is Undo (`jj undo`), the workspace's last
/// operation, whichever commit was right-clicked.
export function historyActions(access) {
  if (!canWrite(access)) return [];
  return access === "jj" ? ["revert", "undo"] : ["revert", "reset"];
}

/// The backend's refusal of a jj push when `@-` has no bookmark
/// (hut_core::jj::NEEDS_BOOKMARK): the UI asks for a name instead.
export function needsBookmark(err) {
  return /no bookmark on @- to push/i.test(String(err ?? ""));
}

/// What's wrong with a bookmark name typed for a jj push, else null: the
/// checks the field can make as it's typed (the backend also refuses the
/// integration branch, which only it knows; `integration` makes the same
/// check here when the caller has it).
export function pushNameProblem(name, integration) {
  const n = String(name ?? "").trim();
  if (!n) return "Name the bookmark to push";
  if (integration && n === integration) {
    return `${n} is the integration branch: kit lands and pushes it`;
  }
  if (n.startsWith("worktree-")) return "worktree-* names belong to kit's agent worktrees";
  if (
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(n) ||
    n.startsWith("-") || n.startsWith("/") || n.endsWith("/") || n.endsWith(".") ||
    n.endsWith(".lock") || n.includes("..") || n.includes("@{") || n.includes("//") ||
    n === "@" || n.split("/").some((p) => p.startsWith("."))
  ) {
    return "Not a valid branch name";
  }
  return null;
}
