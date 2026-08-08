// Multi-select model for the file tree (tree.js). Pure: a selection is
// `{anchor, set}` — the anchor row is where a shift-range extends from, the
// set holds the selected paths. Every operation returns a new selection; the
// caller repaints from it.

export const makeSelection = () => ({ anchor: null, set: new Set() });

/// Plain click: the row becomes the whole selection and the range anchor.
export const selectOnly = (_sel, path) => ({ anchor: path, set: new Set([path]) });

/// ⌘-click: toggle the row in and out. Toggling in moves the anchor there;
/// toggling the anchor itself out clears it.
export function selectToggle(sel, path) {
  const set = new Set(sel.set);
  if (set.has(path)) {
    set.delete(path);
    return { anchor: sel.anchor === path ? null : sel.anchor, set };
  }
  set.add(path);
  return { anchor: path, set };
}

/// ⇧-click: select the contiguous run between the anchor and the clicked row
/// in `order` (the visible-row order). No usable anchor degrades to a plain
/// click. The anchor stays put so successive shift-clicks re-pivot around it.
export function selectRange(sel, order, path) {
  const anchor = sel.anchor != null && order.includes(sel.anchor) ? sel.anchor : null;
  if (anchor == null) return selectOnly(sel, path);
  const i = order.indexOf(anchor);
  const j = order.indexOf(path);
  if (j < 0) return selectOnly(sel, path);
  const [lo, hi] = i < j ? [i, j] : [j, i];
  return { anchor, set: new Set(order.slice(lo, hi + 1)) };
}

/// Drop selected paths that no longer exist (`alive` is a predicate).
export function pruneSelection(sel, alive) {
  const set = new Set([...sel.set].filter(alive));
  return { anchor: sel.anchor != null && alive(sel.anchor) ? sel.anchor : null, set };
}

/// Strip paths that sit inside another selected directory — trashing or
/// moving the parent already covers them, and operating on both would race.
export const topLevelOnly = (paths) =>
  paths.filter((p) => !paths.some((q) => q !== p && p.startsWith(q + "/")));
