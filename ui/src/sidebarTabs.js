// Which of the sidebar's Files / Git / Sessions tabs show (Settings ▸
// Appearance ▸ Layout: sidebarFiles, sidebarGit, sidebarSessions). Pure, for
// tests; tree.js paints it.
//
// At least one is always on: the modal locks the last switch, the loader
// (settings.js) puts Files back on a stored all-off, and visibleViews falls
// back to Files whatever it is given. With a single tab there is nothing to
// switch between, so the switcher goes and the view moves up into its place.

/// The views in the switcher's order, and the setting behind each.
export const VIEWS = ["files", "git", "sessions"];
export const TAB_KEYS = { files: "sidebarFiles", git: "sidebarGit", sessions: "sidebarSessions" };

const on = (s) => VIEWS.filter((v) => s?.[TAB_KEYS[v]] !== false);

/// The views whose tab shows, in order; never empty (Files when all are off).
/// An unset key is on.
export function visibleViews(s) {
  const views = on(s);
  return views.length ? views : ["files"];
}

/// Whether the switcher shows: only with something to switch between.
export const showSwitcher = (views) => views.length > 1;

/// The view the sidebar shows: the current one while its tab is visible,
/// else the first visible one.
export const activeView = (current, views) => (views.includes(current) ? current : views[0]);

/// The thumb's slot: the active view's place among the visible tabs.
export const thumbIndex = (view, views) => Math.max(0, views.indexOf(view));

/// The setting key of the one tab left on (its switch is locked), or null.
export function lockedKey(s) {
  const views = on(s);
  return views.length === 1 ? TAB_KEYS[views[0]] : null;
}

/// The stored settings with Files back on when all three are off, or null
/// when there is nothing to fix.
export function guardSidebarTabs(stored) {
  if (!stored || on(stored).length) return null;
  return { ...stored, sidebarFiles: true };
}
