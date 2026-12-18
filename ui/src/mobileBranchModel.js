// The branch sheet on the iPhone (design/iphone/project.html D;
// design/plans/iphone-redesign.md §3 "Project D", PJ4), as data: pure, no
// DOM, no invoke. mobileBranchSheet.js draws it.
//
// The data is the desktop branch menu's (titlebar.js openBranchMenu):
// git_branches' `{ local: [{ name, current, upstream, ahead, behind }],
// remote: ["origin/x", …] }`, plus what the screen already knows: the
// status snapshot's ↑ ↓, the project's child projects (the worktrees the app
// follows, anchors.js) and the agent cards working in a worktree of it
// (agentSessions.js claudeWhere).
//
//   - Worktrees first: the current checkout (checked, with its path and
//     ↑ ↓), then each other worktree; one an agent works in says so. One
//     the app follows as a project opens it; one it doesn't opens the
//     session of the agent working there, or is greyed with the reason —
//     git refuses to check out a branch another worktree holds.
//   - Then the branches no worktree holds, each with its upstream (or
//     "local only") and ↑ ↓ when known; then the remote branches no local
//     one tracks (switching to one makes a local tracking branch), capped as
//     the desktop caps them.
//   - The filter narrows every group; each row is one sentence for VoiceOver.
//   - A new branch's name is checked before git sees it (git's
//     check-ref-format rules, in words), and a switch git refuses for local
//     changes offers stash & switch, as the desktop does (never under jj,
//     which has no stash).
import { stateOf } from "./mobileStates.js";
import { indexActions } from "./gitSnapshot.js";

/// The desktop's cap (titlebar.js REMOTE_SHOW_CAP): a hundred rows is a
/// scroll, a thousand is a wall.
export const REMOTE_CAP = 100;

const trim = (p) => String(p ?? "").replace(/\/+$/, "");

/// A path as a row shows it: from the project's root when it's under it
/// (".worktrees/x"), else from home ("~/code/x"), else whole.
export function shortPath(path, root) {
  const p = trim(path);
  const r = trim(root);
  if (r && p !== r && p.startsWith(`${r}/`)) return p.slice(r.length + 1);
  const home = p.match(/^\/(?:Users|home)\/[^/]+(?=\/|$)/);
  if (home) return `~${p.slice(home[0].length)}`;
  if (p.startsWith("/root/") || p === "/root") return `~${p.slice(5)}`;
  return p;
}

const abText = (ahead, behind) => [ahead > 0 ? `↑${ahead}` : "", behind > 0 ? `↓${behind}` : ""].filter(Boolean).join(" ");
const abWords = (ahead, behind) => [ahead > 0 ? `${ahead} ahead` : "", behind > 0 ? `${behind} behind` : ""].filter(Boolean);

// The state that says most, for a worktree with more than one agent in it.
const RANK = { waiting: 0, working: 1, error: 2, done: 3, ended: 4, unknown: 5 };

/// Why a worktree the app doesn't follow, with no agent session to open,
/// can't be picked: git refuses a branch another worktree has checked out.
export const NOT_HERE = "Checked out in its own worktree";

/// The Worktrees group: the checkout at `root` on `branch` (↑ `ahead`
/// ↓ `behind`), then the other worktrees, from `children` (`{ id, path,
/// branch }`, the projects the app follows under this one) and `cards` (the
/// project's agent cards; one with `where.path` works in a worktree).
export function worktreeRows({ root, branch = null, ahead = 0, behind = 0, children = [], cards = [] } = {}) {
  const rows = [];
  const here = trim(root);
  if (branch) {
    const ab = abText(ahead, behind);
    rows.push({
      kind: "worktree", name: branch, current: true, path: here, anchorId: null, state: null, open: null, disabled: null,
      meta: [shortPath(here, ""), ...(ab ? [ab] : [])],
      label: [branch, "current", ...abWords(ahead, behind)].join(", "),
    });
  }
  const others = new Map();
  const at = (path) => {
    const p = trim(path);
    if (!p || p === here) return null;
    if (!others.has(p)) others.set(p, { path: p, branch: null, anchorId: null, state: null, agent: null, open: null, openRank: 9 });
    return others.get(p);
  };
  for (const c of children ?? []) {
    const w = at(c?.path);
    if (!w) continue;
    w.anchorId = c.id ?? null;
    w.branch = c.branch ?? w.branch;
  }
  for (const card of cards ?? []) {
    const w = at(card?.where?.path);
    if (!w) continue;
    w.branch = w.branch ?? card.where.branch ?? null;
    const st = stateOf(card);
    const rank = RANK[st.kind] ?? 9;
    if (!w.state || rank < (RANK[w.state.kind] ?? 9)) {
      w.state = st;
      w.agent = card.agent ?? "agent";
    }
    // The session to open there: the one that says most, of those the
    // phone can open (a card with a ref).
    if (card.ref && (!w.open || rank < w.openRank)) {
      w.open = card.ref;
      w.openRank = rank;
    }
  }
  for (const w of others.values()) {
    const name = w.branch ?? w.path.split("/").pop();
    const rel = shortPath(w.path, here);
    const state = w.state && w.state.word
      ? { kind: w.state.kind, glyph: w.state.glyph, tone: w.state.tone, word: `${w.agent} ${w.state.word.toLowerCase()}` }
      : null;
    // Not followed as a project: git won't check its branch out here, so
    // the row opens the agent's session there, or says why it can't.
    const open = w.anchorId ? null : w.open;
    const disabled = w.anchorId || open ? null : NOT_HERE;
    rows.push({
      kind: "worktree", name, branch: w.branch, current: false, path: w.path, anchorId: w.anchorId, state, open, disabled,
      meta: disabled ? [rel, disabled] : [rel],
      label: [name, ...(state ? [state.word] : []), `in ${rel}`, ...(disabled ? [`unavailable: ${disabled.toLowerCase()}`] : [])].join(", "),
    });
  }
  return rows;
}

/// The Branches group (the local branches no worktree holds: `taken`) and
/// the remote ones no local branch tracks, capped at REMOTE_CAP (`more`
/// says how many weren't drawn).
export function branchRows({ local = [], remote = [], taken = new Set() } = {}) {
  const tracked = new Set((local ?? []).map((b) => b.upstream).filter(Boolean));
  const branches = (local ?? [])
    .filter((b) => b?.name && !b.current && !taken.has(b.name))
    .map((b) => {
      const ab = abText(b.ahead ?? 0, b.behind ?? 0);
      return {
        kind: "branch", name: b.name, current: false, upstream: b.upstream ?? null,
        meta: [b.upstream ?? "local only", ...(ab ? [ab] : [])],
        label: [b.name, b.upstream ? `tracks ${b.upstream}` : "local only", ...abWords(b.ahead ?? 0, b.behind ?? 0)].join(", "),
      };
    });
  const all = (remote ?? []).filter((n) => n && !tracked.has(n));
  const remotes = all.slice(0, REMOTE_CAP).map((name) => ({
    kind: "remote", name, current: false,
    meta: ["switching makes a local branch"],
    label: `${name}, remote. Switching makes a local branch`,
  }));
  return { branches, remotes, more: Math.max(0, all.length - REMOTE_CAP) };
}

/// The whole sheet: `{ worktrees, branches, remotes, more, empty }`, every
/// group narrowed by `query` (case-blind). The current branch's ↑ ↓ are
/// git_branches' own when it knows them, else the status snapshot's.
export function sheetModel({ root, branch = null, ahead = 0, behind = 0, branches = {}, children = [], cards = [], query = "" } = {}) {
  const local = branches?.local ?? [];
  const cur = local.find((b) => b.current) ?? null;
  const name = branch ?? cur?.name ?? null;
  const own = cur && cur.name === name && cur.ahead != null;
  const wts = worktreeRows({
    root, branch: name, ahead: own ? cur.ahead : ahead, behind: own ? cur.behind ?? 0 : behind, children, cards,
  });
  const taken = new Set(wts.map((w) => w.branch ?? w.name));
  const rest = branchRows({ local, remote: branches?.remote ?? [], taken });
  const q = String(query ?? "").trim().toLowerCase();
  const match = (r) => !q || r.name.toLowerCase().includes(q);
  const out = {
    worktrees: wts.filter(match),
    branches: rest.branches.filter(match),
    remotes: rest.remotes.filter(match),
    more: q ? 0 : rest.more,
  };
  const none = !out.worktrees.length && !out.branches.length && !out.remotes.length;
  out.empty = none ? (q ? `No branches match “${String(query).trim()}”` : "No branches") : null;
  return out;
}

/// What's wrong with `name` for a new branch, in words, or null. git's
/// check-ref-format rules, plus a name `existing` already has.
export function validateBranchName(name, existing = []) {
  const n = String(name ?? "").trim();
  if (!n) return "Name the branch";
  if (/\s/.test(n)) return "A branch name can't have spaces";
  if (n.includes("..")) return "A branch name can't have “..”";
  if (/[~^:?*[\\]/.test(n)) return "A branch name can't have ~ ^ : ? * [ or \\";
  const bad =
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(n) || n === "@" || n.includes("@{") || n.startsWith("-") ||
    n.startsWith("/") || n.endsWith("/") || n.endsWith(".") || n.endsWith(".lock") || n.includes("//") ||
    n.split("/").some((part) => part.startsWith("."));
  if (bad) return `“${n}” isn't a name git accepts`;
  if ((existing ?? []).includes(n)) return `There's already a branch called ${n}`;
  return null;
}

/// Did git refuse a switch for local changes it would overwrite, where a
/// stash can carry them (titlebar.js dirtyCheckout)?
export function dirtyRefusal(msg, vcs) {
  return indexActions(vcs).stash && /overwritten by checkout|commit your changes or stash/i.test(String(msg ?? ""));
}

/// The toasts, as the desktop's.
export const switchedToast = (name, vcs) => (vcs === "jj" ? `New change on ${name}` : `Switched to ${name}`);
export const createdToast = (name, vcs) => (vcs === "jj" ? `Created bookmark ${name}` : `Created and switched to ${name}`);
export const newBranchTitle = (vcs) => (vcs === "jj" ? "New bookmark" : "New branch");
