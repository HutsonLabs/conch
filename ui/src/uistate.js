// Persists lightweight layout state — which panels are open per workspace
// (panelsByRoot, keyed by anchor path, with "panels" as the launch snapshot /
// legacy fallback), their arrangement (order / sizes / stacking, under the
// "layout" key, owned by layout.js), the terminal's split trees per workspace
// (termSplits, keyed by anchor path — structure + ratios only, owned by
// terminals.js; restore spawns fresh shells into the remembered geometry),
// and the editor's open file + cursor per
// workspace (editorFiles, keyed by anchor path) — to localStorage, so the app
// reopens the way you left it. The editor's full tab set (editorOpen) also
// lives here but is session-scoped: editor.js clears it on launch so a restart
// starts with fresh tabs. The user's preferences ride along under the
// "settings" key, owned by settings.js. The file tree (tree.js) owns three
// keys: "treeExpanded" (expanded directories as root-relative paths, keyed by
// anchor root), "treeSort" (per-root sort mode) and "treeHideIgnored" (the
// global hide-gitignored toggle). The diff inbox's per-hunk sign-off
// ("diffInbox", agent id → file key → hunk id → true, owned by
// diffInboxPanel.js) is session-scoped like editorOpen: the panel wipes it at
// launch, so a restart starts with nothing signed off while a sign-off made
// inside the running app survives a repaint. "claudeTrustDeclined" (owned by
// claudeTrust.js, keyed by connection|path) remembers a declined "trust this
// folder for Claude?" so an anchor never nags twice. The settings modal
// (settingsModal.js) owns "settingsPane": the id of the section its rail was
// last left on, so a bare ⌘, reopens the pane you were in. The command palette
// (commandPalette.js) owns "paletteRecent": the ids of the last few commands
// run from it, most recent first, so they lead the list next time.
//
// Deliberately NOT persisted here: the file-explorer sidebar's open state (it
// always starts open — a product decision) and the window's size/position
// (handled natively by the Rust tauri-plugin-window-state). Which agent an
// anchor is bound to is owned by the anchors store.
const KEY = "termhut.ui.v1";

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // corrupt / unavailable storage — fall through to defaults
  }
  return {};
}

let cache = read();

export function getUiState() {
  return cache;
}

export function saveUiState(patch) {
  cache = { ...cache, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // storage full / disabled — non-fatal, we just won't restore next launch
  }
}
