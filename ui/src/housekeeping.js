// Housekeeping surfaces (E11): the marks a run's footprint leaves on the card
// — the worktree glyph in the path slot and the yellow uncommitted chip that
// OUTLIVES the run — plus, in later issues, the broom drawer over every
// leftover worktree and branch.
//
// Standalone like sessionTree.js: everything renders from plain data (the
// Rust housekeep_footprint / housekeep_scan results), the pure helpers carry
// the logic the tests pin, and nothing here imports modules the dashboard
// epic owns.

/// Chip tooltip, exact copy (mockup 09-housekeeping.html): why the chip is
/// yellow, why it never disappears on its own.
export const DIRTY_TIP =
  "finished with uncommitted changes — never auto-cleaned; review or commit";

/// The chip's text — `+102 -38 uncommitted` — or null when there is nothing
/// uncommitted (no chip; the marks stay quiet on a clean run).
export function dirtyChipText(fp) {
  if (!isUncommitted(fp)) return null;
  return `+${fp.added ?? 0} -${fp.deleted ?? 0} uncommitted`;
}

/// The `uncommitted` filter-chip predicate: a worktree that still exists and
/// still holds changes. True after the run ends — that is the point.
export function isUncommitted(fp) {
  return !!(fp && fp.worktree && fp.exists && fp.dirty);
}

/// Worktree glyph tooltip: `worktree .claude/worktrees/<name>`.
export function worktreeTip(name) {
  return `worktree .claude/worktrees/${name}`;
}

// --- DOM skin ---------------------------------------------------------------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// The Codicon-style git-branch-through mark the mockup's path slot wears.
const WT_SVG =
  '<svg viewBox="-1 -1 12 12" fill="currentColor"><path d="M8.854 7.146a.5.5 ' +
  "0 0 0-.707.707l.146.146H5.75a.75.75 0 0 1-.75-.75v-3.5a.75.75 0 0 1 " +
  ".75-.75h2.543l-.146.146a.5.5 0 0 0 .708.707l1-1a.5.5 0 0 0 0-.707l-1-1a.5" +
  ".5 0 0 0-.707.707l.146.146H5.751c-.965 0-1.75.785-1.75 1.75v1.25H.5a.5.5 " +
  "0 0 0 0 1H4v1.25c0 .965.785 1.75 1.75 1.75h2.543l-.146.146a.5.5 0 0 0 " +
  '.708.707l1-1a.5.5 0 0 0 0-.707l-1-1z" stroke="currentColor" stroke-width="0.5"/></svg>';

/// The path-slot glyph: this branch is a worktree branch, not the repo's
/// HEAD. Null when the agent isn't in a worktree.
export function renderWorktreeGlyph(fp) {
  if (!fp?.worktree) return null;
  const span = el("span", "wtg tip tb");
  span.dataset.tip = worktreeTip(fp.worktree.name);
  span.innerHTML = WT_SVG; // static markup, no interpolation
  return span;
}

/// The yellow attention chip. Null when there is nothing uncommitted; the
/// caller re-renders from a fresh footprint whenever the run's state moves
/// (the footprint itself is a read of the leftover tree, so a finished run
/// keeps its chip until someone commits or cleans).
export function renderDirtyChip(fp) {
  const text = dirtyChipText(fp);
  if (!text) return null;
  const span = el("span", "dirty tip tb", text);
  span.dataset.tip = DIRTY_TIP;
  return span;
}
