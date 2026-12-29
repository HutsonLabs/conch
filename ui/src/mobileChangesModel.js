import { canWrite, indexActions, snapAccess } from "./gitSnapshot.js";

// A project's Changes on the iPhone (design/iphone/project.html C;
// design/plans/iphone-redesign.md §3 "Project C", PJ3), as data: pure, no
// DOM, no invoke. mobileProjectChanges.js draws it.
//
// From one git://status snapshot (the status service's, gitSnapshot.js):
//   - the branch against its upstream, first, because it decides what's
//     safe: ↑ to push, ↓ to pull, each a word for VoiceOver;
//   - the one next step for the branch (Q12): Sync when behind (the pull
//     merges when there are local commits too, as pullGuard.js does, then the
//     push), Push N when only ahead, nothing in step;
//   - Staged, then Unstaged, as git groups them (a partly staged file is in
//     both, a conflict only under Unstaged; jj has no index, so one Changes
//     group), each with a count and a bulk action;
//   - a file as its status letter (the shape), name, folder and +/−, and the
//     sentence VoiceOver reads for it;
//   - a row's actions: what the swipe reveals and runs (Q13: stage or
//     unstage; today's initSwipeToStage, its thresholds kept), and Discard,
//     which always asks first (discardCopy).

/// A row's least height, and the width of one revealed action.
export const ROW_MIN = 60;
export const ACTION_W = 80;

/// The swipe, as mobileUi.js initSwipeToStage has it: it starts after 10pt
/// sideways (a vertical drag first is a scroll), rests open past 60, runs
/// the row's first action past 250, and stops at 280.
export const SWIPE = { start: 10, reveal: 60, full: 250, max: 280 };

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// The branch against its upstream, or null with no branch (detached).
export function upstreamModel(snap) {
  if (!snap?.branch) return null;
  const branch = snap.branch;
  const up = snap.upstream ?? null;
  if (!up) return { branch, meta: "No upstream", upstream: null, counts: [], label: `${branch}, no upstream` };
  const a = snap.ahead ?? 0;
  const b = snap.behind ?? 0;
  const counts = [];
  if (a) counts.push({ text: `↑${a}`, label: `${a} ahead` });
  if (b) counts.push({ text: `↓${b}`, label: `${b} behind` });
  let label;
  if (a && b) label = `${branch}, ${plural(a, "commit")} ahead of ${up}, ${b} behind`;
  else if (a) label = `${branch}, ${plural(a, "commit")} ahead of ${up}`;
  else if (b) label = `${branch}, ${plural(b, "commit")} behind ${up}`;
  else label = `${branch}, up to date with ${up}`;
  return { branch, meta: "against", upstream: up, counts, label };
}

/// The one button for the branch (Q12), or null when there's nothing safe
/// to do in one tap: in step, no upstream, detached, mid-operation, or a
/// repo the status service can't read. `steps` are the invokes, in order.
export function branchAction(snap) {
  if (!snap?.branch || !snap.upstream || snap.op || snap.error || !canWrite(snapAccess(snap))) return null;
  const a = snap.ahead ?? 0;
  const b = snap.behind ?? 0;
  if (b) {
    const note = a ? `Pull ${b}, then push ${a}` : `Pull ${b}`;
    return {
      kind: "sync", title: "Sync", icon: "refresh", note,
      label: `Sync: ${note.charAt(0).toLowerCase()}${note.slice(1)}`,
      steps: a ? [{ cmd: "git_pull", merge: true }, { cmd: "git_push" }] : [{ cmd: "git_pull", merge: false }],
    };
  }
  if (a) {
    return {
      kind: "push", title: `Push ${a}`, icon: "arrow-up", note: `${plural(a, "commit")} to ${snap.upstream}`,
      label: `Push ${plural(a, "commit")} to ${snap.upstream}`, steps: [{ cmd: "git_push" }],
    };
  }
  return null;
}

const STATUS = {
  M: { letter: "M", tone: "m", word: "modified" },
  A: { letter: "A", tone: "a", word: "added" },
  D: { letter: "D", tone: "d", word: "deleted" },
  R: { letter: "R", tone: "m", word: "renamed" },
  C: { letter: "C", tone: "a", word: "copied" },
  T: { letter: "T", tone: "m", word: "type changed" },
  U: { letter: "?", tone: "u", word: "untracked" }, // worktrees.rs v2_entry
  "?": { letter: "?", tone: "u", word: "untracked" },
};

/// A status letter as it's drawn: the letter is the shape, the tone backs
/// it up, the word is VoiceOver's (and the meta line's for untracked).
export function statusOf(code, { conflicted = false } = {}) {
  if (conflicted) return { letter: "!", tone: "d", word: "conflicted" };
  return { ...(STATUS[code] ?? STATUS.M) };
}

/// Every changed path once (the Changes segment's count).
export function changeCount(snap) {
  return new Set((snap?.entries ?? []).map((e) => e.path)).size;
}

function rowOf(e, code, staged, stats) {
  const full = String(e.path ?? "");
  const isDir = full.endsWith("/");
  const path = isDir ? full.slice(0, -1) : full;
  const cut = path.lastIndexOf("/");
  const st = stats.get(full) ?? stats.get(path) ?? { added: 0, deleted: 0 };
  const status = statusOf(code, { conflicted: !staged && !!e.conflicted });
  const untracked = status.word === "untracked";
  return {
    key: `${staged ? "staged" : "unstaged"}:${full}`,
    path: full,
    name: cut >= 0 ? path.slice(cut + 1) : path,
    dir: cut >= 0 ? path.slice(0, cut) : "",
    status,
    staged,
    untracked,
    conflicted: status.word === "conflicted",
    added: st.added ?? 0,
    deleted: st.deleted ?? 0,
    plus: !untracked && st.added ? `+${st.added}` : null,
    minus: !untracked && st.deleted ? `−${st.deleted}` : null,
    note: untracked ? "untracked" : null,
  };
}

/// Staged, then Unstaged (jj: one Changes group), each in the snapshot's
/// order; an empty group isn't there.
export function changeGroups(snap) {
  const entries = snap?.entries ?? [];
  if (!entries.length) return [];
  const stats = new Map((snap?.stats?.files ?? []).map((f) => [f.path, f]));
  // One list where there is no staging: jj, and a repo Conch only reads.
  if (!indexActions(snapAccess(snap)).stage) {
    const rows = entries.map((e) => rowOf(e, e.work || e.index || e.status, false, stats));
    return [{ id: "unstaged", title: "Changes", count: rows.length, bulk: null, rows }];
  }
  const staged = entries.filter((e) => e.index && !e.conflicted).map((e) => rowOf(e, e.index, true, stats));
  const unstaged = entries.filter((e) => e.work || e.conflicted).map((e) => rowOf(e, e.work || e.index, false, stats));
  const out = [];
  if (staged.length) out.push({ id: "staged", title: "Staged", count: staged.length, bulk: { id: "unstage-all", label: "Unstage all" }, rows: staged });
  if (unstaged.length) {
    const stageable = unstaged.some((r) => !r.conflicted);
    out.push({ id: "unstaged", title: "Unstaged", count: unstaged.length, bulk: stageable ? { id: "stage-all", label: "Stage all" } : null, rows: unstaged });
  }
  return out;
}

/// The sentence VoiceOver reads for a row: name, folder, status, size.
export function rowLabel(r) {
  const parts = [r.name];
  if (r.dir) parts.push(`in ${r.dir}`);
  parts.push(r.status.word);
  if (r.conflicted) parts.push("resolve it in the file");
  else if (!r.untracked) {
    if (r.added) parts.push(`${plural(r.added, "line")} added`);
    if (r.deleted) parts.push(r.added ? `${r.deleted} removed` : `${plural(r.deleted, "line")} removed`);
  }
  return parts.join(", ");
}

/// A row's actions, in the order the swipe reveals them (the first is what
/// a full swipe runs). VoiceOver gets the same, as buttons in the row.
export function rowActions(r, { access = "legacy" } = {}) {
  if (r.conflicted || !canWrite(access)) return [];
  const discard = {
    id: "discard", title: r.untracked ? "Delete" : "Discard",
    label: r.untracked ? `Delete ${r.name}` : `Discard changes to ${r.name}`, destructive: true,
  };
  if (!indexActions(access).stage) return [discard];
  if (r.staged) return [{ id: "unstage", title: "Unstage", label: `Unstage ${r.name}`, cmd: "git_unstage" }];
  return [{ id: "stage", title: "Stage", label: `Stage ${r.name}`, cmd: "git_stage" }, discard];
}

/// What a moving touch on a row is: still deciding, a scroll (cancel), or
/// the swipe (track).
export function swipeMove({ dx, dy }) {
  if (Math.abs(dy) > SWIPE.start && Math.abs(dy) > Math.abs(dx)) return "cancel";
  if (Math.abs(dx) < SWIPE.start) return "wait";
  return "track";
}

/// Where a swipe that ended at `dx` (negative: to the left) leaves the row.
export function swipeEnd(dx) {
  if (dx < -SWIPE.full) return "run";
  if (dx < -SWIPE.reveal) return "reveal";
  return "reset";
}

/// The Discard confirmation's words. Tracked: back to the staged state
/// (jj: to @-). Untracked: git has no copy, so it's a delete, and on a
/// server there's no Trash (tree.js trashPrompt).
export function discardCopy(r, { server = "", vcs = "git" } = {}) {
  if (r.untracked) {
    return {
      title: `Delete ${r.name}?`,
      body: `It's untracked, so git has no copy: it's deleted${server ? ` on ${server}` : ""}. This can't be undone.`,
      confirm: "Delete",
    };
  }
  return {
    title: `Discard changes to ${r.name}?`,
    body: vcs === "jj"
      ? `${r.name} goes back to its state in the parent change (@-). Undo can bring the edits back.`
      : `${r.name} goes back to its staged state. This can't be undone.`,
    confirm: "Discard changes",
  };
}
