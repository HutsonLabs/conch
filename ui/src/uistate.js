// Persists lightweight layout state — which panels are open per workspace
// (panelsByRoot, keyed by anchor path, with "panels" as the launch snapshot /
// legacy fallback), their arrangement (order / sizes / stacking, under the
// "layout" key, owned by layout.js), the terminal's split trees per workspace
// (termSplits, keyed by anchor path — structure + ratios only, owned by
// terminals.js; restore spawns fresh shells into the remembered geometry),
// and the editor's open file + cursor per
// workspace (editorFiles, keyed by anchor path) — to localStorage, so the app
// reopens the way you left it. The chat composer's per-conversation drafts
// ride along under "chatDrafts" (keyed by conversation key, owned by
// claude.js / composerDraft.js), so unfinished text survives a restart. The editor's full tab set (editorOpen) also
// lives here but is session-scoped: editor.js clears it on launch so a restart
// starts with fresh tabs. The user's preferences ride along under the
// "settings" key, owned by settings.js. The file tree (tree.js) owns three
// keys: "treeExpanded" (expanded directories as root-relative paths, keyed by
// anchor root), "treeSort" (per-root sort mode) and "treeHideIgnored" (the
// global hide-gitignored toggle). Focus view's expanded turns ride along under
// "chatFolds" (conversation key → user-message uuid → true, owned by
// focusFold.js) and are session-scoped like editorOpen: claude.js wipes them on
// launch, so a restart starts folded but a re-attach/resume inside the running
// app puts the user's opened turns back. The docked chat widgets — the todo
// strip, the turn rail, and the shared context bar pinned open — keep their
// open/closed state under
// "chatChrome" (conversation key → widget → true, owned by chatChrome.js) on
// exactly the same session-scoped terms, so a restart is uncluttered. The
// session diff inbox's per-hunk sign-off ("diffInbox", conversation key → file
// key → hunk id → true, owned by diffInboxPanel.js) is session-scoped for the
// same reason: it refers to hunks of a transcript a restart has thrown away.
// "claudeTrustDeclined" (owned by claudeTrust.js, keyed by
// connection|path) remembers a declined
// "trust this folder for Claude?" so an anchor never nags twice.
//
// Deliberately NOT persisted here: the file-explorer sidebar's open state (it
// always starts open — a product decision) and the window's size/position
// (handled natively by the Rust tauri-plugin-window-state). Claude session
// continuity is owned by the anchors store.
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
