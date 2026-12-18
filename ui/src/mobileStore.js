// What the phone layout keeps on the device, beside the anchors doc: tab
// renames and the accessory's place (mobileNav.js saveNav). localStorage,
// like uistate.js. Server names moved into the anchors doc's `serverNames`
// (anchors.js nameServer), so every layout on the device shares them;
// migrateServerNames brings over the ones kept here before. anchors.js is
// imported there, when it runs, so the store itself loads without a DOM (the
// unit tests import it bare).

const NAMES = "hut.mobile.serverNames";
const NAV = "hut.mobile.nav";
const TAB_NAMES = "hut.mobile.tabNames";

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode / full: a name or a place not remembered is no loss.
  }
}

/// Once, after the anchors doc loads: the names the phone sheet kept here
/// (connKey → name) go to the doc (anchorsSync.js namesToMigrate), and the
/// old key goes once the doc holds them — kept for another launch if saving
/// failed. A name for a server since forgotten is dropped with it.
export async function migrateServerNames() {
  const old = read(NAMES, null);
  if (old == null) return;
  const { anchorsSnapshot, nameServer, serverName } = await import("./anchors.js");
  const { namesToMigrate } = await import("./anchorsSync.js");
  const moving = namesToMigrate(old, anchorsSnapshot());
  for (const [conn, name] of moving) await nameServer(conn, name);
  if (moving.every(([conn]) => serverName(conn))) {
    try {
      localStorage.removeItem(NAMES);
    } catch {
      // Unreadable storage: nothing to keep migrating from either.
    }
  }
}

/// The tab strip's renames: a tab's stable key (mobileTabs.js keyOf) → name.
export const tabNames = () => read(TAB_NAMES, {});

/// Rename the tab kept under `key` (empty: its own title again).
export function setTabName(key, name) {
  if (!key) return;
  const names = tabNames();
  if (name) names[key] = name;
  else delete names[key];
  // A few hundred renames is years of tabs; keep the newest.
  const keys = Object.keys(names);
  for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete names[k];
  write(TAB_NAMES, names);
}

export const loadNav = () => read(NAV, null);
export const storeNav = (saved) => write(NAV, saved);

// The redesign's device-local state (design/plans/iphone-redesign.md §3,
// "State and settings keys"), named here once so screen slices don't share
// edits to this file. Each is view state for this device only, never synced:
// - searchRecents: the Search tab's recent queries, newest first.
// - searchOpened: the places opened from Search, newest first, as
//   `{ kind, key, at }` (its "Recently opened"; mobileSearchModel.js addOpened).
// - nowServerFilter: the server Now is narrowed to (null: every server).
// - reviewFolds: Review's folded hunks, hunk key → true (view state, Q4).
// - dpadSpot: the D-pad's snap spot per orientation (null: the hand's default).
// - dpadTucked: the edge the D-pad is tucked to, "left" | "right" (null: out).
// - projectSeg: the Project screen's last segment (null: its first).
export const STORE_KEYS = Object.freeze({
  searchRecents: "searchRecents",
  searchOpened: "searchOpened",
  nowServerFilter: "nowServerFilter",
  reviewFolds: "reviewFolds",
  dpadSpot: "dpadSpot",
  dpadTucked: "dpadTucked",
  projectSeg: "projectSeg",
});

const STORE_DEFAULTS = {
  searchRecents: [],
  searchOpened: [],
  nowServerFilter: null,
  reviewFolds: {},
  dpadSpot: { portrait: null, landscape: null },
  dpadTucked: null,
  projectSeg: null,
};

const storeKey = (key) => `hut.mobile.${key}`;

/// The value kept on this device under `key` (a STORE_KEYS name, or any
/// other), or its default — a fresh copy, so mutating it changes nothing
/// stored. An unnamed key with nothing stored is null.
export function storeGet(key) {
  const fallback = structuredClone(STORE_DEFAULTS[key] ?? null);
  return read(storeKey(key), fallback);
}

/// Keep `value` (JSON) under `key` on this device; null clears it back to
/// its default. A full or private storage loses it quietly.
export function storeSet(key, value) {
  if (value == null) {
    try {
      localStorage.removeItem(storeKey(key));
    } catch {
      // Unreadable storage: nothing kept to clear.
    }
    return;
  }
  write(storeKey(key), value);
}

/// How the copy names this device: "this iPhone", "this iPad", "this phone".
export function deviceName() {
  const ua = navigator.userAgent || "";
  if (document.documentElement.classList.contains("ipad")) return "this iPad";
  if (/iPhone|iPod/.test(ua)) return "this iPhone";
  if (/Android/.test(ua)) return "this phone";
  return "this iPhone";
}
