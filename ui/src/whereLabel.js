// What the title bar's location crumbs say (`project › branch`), kept pure so
// bun can pin it (ui/test/whereLabel.test.js); titlebar.js paints it.
//
// The branch crumb always names something in a repo. The backend picks the
// name (hut_core::vcs::head_label): the branch you're on, else the workspace's
// name while its work has no branch, else main. With none of those (a plain
// detached HEAD) it says so. The project crumb is the repo, so a workspace
// reads `conch › tidy-up → main`, not `tidy-up › main → main`.
import { workspaceOf } from "./autoLand.js";

export const NO_BRANCH = "no branch";

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();

/// The project crumb's name for a project's path: its folder, or for a
/// workspace or worktree under `.worktrees/` the repo it belongs to.
export function projectName(path) {
  return baseName(workspaceOf(path)?.repo ?? path) || path;
}

/// A snapshot's branch, or null when it has none to name (git's own word for
/// a detached head, "HEAD", isn't one).
export function branchName(snap) {
  return snap?.branch && snap.branch !== "HEAD" ? snap.branch : null;
}

/// The branch crumb for a snapshot: `{ text, title }`, text "" outside a repo.
/// `op` is the operation in progress in words ("rebasing"), or null.
export function branchCrumb(snap, path, op = null) {
  const name = branchName(snap);
  const detached = !!snap && !snap.error && (!!snap.detached || snap.branch === "HEAD");
  if (!name && !op && !detached) return { text: "", title: "" };
  const text = name ? (op ? `${name} · ${op}` : name) : op ?? NO_BRANCH;
  const slug = workspaceOf(path)?.slug;
  const where = !name
    ? "Not on a branch"
    : snap.vcs === "jj" && name === slug
      ? `Workspace ${name}: its work has no branch of its own`
      : slug
        ? `On ${name}, in workspace ${slug}`
        : `On ${name}`;
  return { text, title: `${where}\nClick to switch branch` };
}
