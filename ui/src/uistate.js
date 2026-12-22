// Persists lightweight layout state — which panels are open per workspace
// (panelsByRoot, keyed by anchor path, with "panels" as the launch snapshot /
// legacy fallback), their arrangement (order / sizes / stacking, under the
// "layout" key, owned by layout.js), the terminal's split trees per workspace
// (termSplits, keyed by anchor path — structure + ratios only, owned by
// terminals.js; restore spawns fresh shells into the remembered geometry; its
// tabs' renames ride beside it in termTabLabels, index for index; a remote
// project's last copy of its host layout, with the edits made offline, is
// termHostLayouts, keyed by connection|path, owned by terminals.js),
// and the editor's open file + cursor per
// workspace (editorFiles, keyed by anchor path) — to localStorage, so the app
// reopens the way you left it. The editor's full tab set (editorOpen) also
// lives here but is session-scoped: editor.js clears it on launch so a restart
// starts with fresh tabs. The user's preferences ride along under the
// "settings" key, owned by settings.js. The file tree (tree.js) owns three
// keys: "treeExpanded" (expanded directories as root-relative paths, keyed by
// anchor root), "treeSort" (per-root sort mode) and "treeHideIgnored" (the
// global hide-gitignored toggle). "claudeTrustDeclined" (owned by
// claudeTrust.js, keyed by connection|path) remembers a declined "trust this
// folder for Claude?" so an anchor never nags twice. The settings modal
// (settingsModal.js) owns "settingsPane": the id of the section its rail was
// last left on, so a bare ⌘, reopens the pane you were in. The command palette
// (commandPalette.js) owns "paletteRecent": the ids of the last few commands
// run from it, most recent first, so they lead the list next time. The Ports
// card (portsUi.js) owns "portsIgnored": per connection, the processes (or
// :ports) its "Ignore" silenced. The config file (configSync.js) leaves
// "configFile" behind: its last-read settings and keybind lines, which boot
// paints with until the backend reads the file again. kit (kitUi.js) owns
// "kitJjAsked": per repo root, that "Use jj for this repo" was offered (or
// what came of it), so it is offered once. The Claude button (claudeModsBar.js)
// owns "claudeModsSidebar" and "claudeModsFolded" (the card sidebar open, the
// folded cards) and the shared "claudeModsOrder", "claudeModsHidden" and
// "claudeModsHideHint" (the cards' order, the ones hidden with their ✕, and
// that the first hide's hint was shown; Settings › Claude mods shows them again).
//
// Deliberately NOT persisted here: the file-explorer sidebar's open state (it
// always starts open — a product decision) and the window's size/position
// (handled natively by the Rust tauri-plugin-window-state). Which agent an
// anchor is bound to is owned by the anchors store.
//
// Several windows (File ▸ New Window): each keeps its own layout, and the
// preferences stay one set across them — see winState.js for the shape.
// Another window's write to a shared key reaches this one through the
// `storage` event, which refreshes the cache and tells onSharedChange
// subscribers (settings.js re-applies a theme picked elsewhere).
import {
  KEY, winOf, blobKey, blobKeyForLabel, compose, mainBlob, extraBlob, sharedWrite, sharedOf,
  ownBlobIsCurrent, refreshShared, staleBlobKeys,
} from "./winState.js";

const WIN = winOf(globalThis.__HUT_WIN__, globalThis.location?.search ?? "");
const OWN_KEY = blobKey(WIN);
const IS_MAIN = OWN_KEY === KEY;
// Which webview wrote an extra native window's blob (main.rs open_window).
const BORN = globalThis.__HUT_WIN_BORN__ ?? null;

// A served page's `?win=` tab keeps its layout in sessionStorage: it
// survives that tab's reloads and goes with the tab, so browser windows
// never leave blobs behind (and no browser code ever sweeps them).
function ownStorage() {
  try {
    if (!IS_MAIN && globalThis.__HUT_WIN__ == null) return globalThis.sessionStorage ?? null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function load(key, store = globalThis.localStorage) {
  try {
    const raw = store?.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch {
    // corrupt / unavailable storage — fall through to defaults
  }
  return {};
}

function write(key, value, store = globalThis.localStorage) {
  try {
    store?.setItem(key, JSON.stringify(value));
  } catch {
    // storage full / disabled — non-fatal, we just won't restore next launch
  }
}

function read() {
  if (IS_MAIN) return load(KEY);
  let own = load(OWN_KEY, ownStorage());
  if (!ownBlobIsCurrent(own, BORN)) {
    // A window that had this number before us (the app quit with it open).
    // Its shells were ended with it; the next sweep collects what's left.
    own = {};
  }
  return compose(own, load(KEY));
}

let cache = read();
// Claim our blob straight away — stamped, and emptied if it was stale — so
// another window's sweep reads this window's panes, not a predecessor's.
if (!IS_MAIN) write(OWN_KEY, extraBlob(cache, BORN), ownStorage());

export function getUiState() {
  return cache;
}

export function saveUiState(patch) {
  cache = { ...cache, ...patch };
  if (IS_MAIN) {
    write(KEY, mainBlob(load(KEY), cache, patch));
    return;
  }
  write(OWN_KEY, extraBlob(cache, BORN), ownStorage());
  if (Object.keys(sharedOf(patch)).length) write(KEY, sharedWrite(load(KEY), patch));
}

/// A shared key as storage has it right now, for a read-modify-write that
/// must not start from a cache a moment behind another window's write.
export function freshShared(key) {
  return load(KEY)[key];
}

const sharedListeners = new Set();

/// Subscribe to shared keys another window changed: `fn(keys)`, after the
/// cache already holds the new values.
export function onSharedChange(fn) {
  sharedListeners.add(fn);
  return () => sharedListeners.delete(fn);
}

// Fires in every other same-origin page when one writes: exactly the "another
// window changed a preference" signal. Our own writes never arrive here.
globalThis.addEventListener?.("storage", (e) => {
  if (e.key !== null && e.key !== KEY) return;
  const { cache: next, changed } = refreshShared(cache, load(KEY));
  if (!changed.length) return;
  cache = next;
  for (const fn of sharedListeners) {
    try {
      fn(changed);
    } catch (err) {
      console.error("shared uistate listener failed", err);
    }
  }
});

/// The uistate of the native windows labelled `labels` (other than this
/// one), read fresh — what the shell sweeps union over, so no window ever
/// reaps another open window's panes.
export function windowStates(labels) {
  const out = [];
  for (const label of labels) {
    const key = blobKeyForLabel(label);
    if (key && key !== OWN_KEY) out.push(load(key));
  }
  return out;
}

/// Forget a closed window's layout. Never main's, never our own.
export function dropWindowState(label) {
  const key = blobKeyForLabel(label);
  if (!key || key === KEY || key === OWN_KEY) return;
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // nothing to free
  }
}

/// Delete the blobs of windows that are not open (`liveLabels`): left by a
/// window whose shells nobody retired. Returns their states, so the caller
/// knows which panes went with them.
export function dropStaleWindowStates(liveLabels) {
  let keys = [];
  try {
    const ls = globalThis.localStorage;
    for (let i = 0; i < (ls?.length ?? 0); i++) keys.push(ls.key(i));
  } catch {
    keys = [];
  }
  const stale = staleBlobKeys(keys, liveLabels).filter((k) => k !== OWN_KEY);
  const states = stale.map((k) => load(k));
  for (const k of stale) {
    try {
      globalThis.localStorage.removeItem(k);
    } catch {
      // nothing to free
    }
  }
  return states;
}
