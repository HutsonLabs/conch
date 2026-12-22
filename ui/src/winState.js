// The pure half of multi-window uistate (File ▸ New Window): which blob a
// window keeps its layout in, how the preferences every window shares are
// merged in and out of it, and which window tidies up after a closed one.
// DOM- and storage-free so it is unit-tested (ui/test/winState.test.js);
// uistate.js and shellPersist.js do the IO.
//
// Every window of the app shares one origin (tauri://localhost), so one
// localStorage. Main keeps the blob it always had, `termhut.ui.v1`; the
// window numbered n keeps `termhut.ui.v1.win<n>`. Layout is per window —
// two windows restoring one split tree would attach the same shells by their
// pane keys — but the user's preferences are one set: SHARED keys live only
// in main's blob, whichever window reads or writes them.

export const KEY = "termhut.ui.v1";

/// The keys every window shares. Each is written whole by its owner
/// (settings.js, commandPalette.js, claudeTrust.js, hints.js, lsp.js,
/// claudeModsBar.js for the Claude cards' order and hidden ones, and
/// tree.js for the global hide-gitignored toggle), so a write carries only
/// the shared keys it actually patched: re-writing one from a stale cache is
/// how a theme picked in one window used to be undone by the other's next
/// layout save. A hint dismissed once stays dismissed everywhere. Per-root
/// tree state (treeExpanded, treeSort) stays with each window's layout.
export const SHARED = [
  "settings",
  "paletteRecent",
  "claudeTrustDeclined",
  "hints",
  "lspHintDismissed",
  "treeHideIgnored",
  "portsIgnored",
  "configFile",
  "notifyQuiet",
  "claudeModsOrder",
  "claudeModsHidden",
  "claudeModsHideHint",
];

const WIN_RE = /^[a-z0-9]{1,24}$/i;

/// This page's window id: the number open_window's init script sets as
/// `__HUT_WIN__` (a second native window), or a served page's `?win=` (a
/// browser tab opened by New Window). Null for main and for a plain page —
/// anything that isn't a short token is ignored rather than trusted into a
/// storage key.
export function winOf(hutWin, search = "") {
  const raw = hutWin ?? new URLSearchParams(search).get("win");
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  return WIN_RE.test(s) ? s : null;
}

/// The storage key of window `win`'s blob (null: main's).
export const blobKey = (win) => (win ? `${KEY}.win${win}` : KEY);

/// The blob a native window label keeps its layout in: `main` → main's,
/// `win-<n>` → n's. Null for anything else.
export function blobKeyForLabel(label) {
  if (label === "main") return KEY;
  const m = /^win-(\d+)$/.exec(label ?? "");
  return m ? blobKey(m[1]) : null;
}

/// The window label whose blob is `key`, or null if `key` is no window's.
export function labelForBlobKey(key) {
  if (key === KEY) return "main";
  const m = /^termhut\.ui\.v1\.win(\d+)$/.exec(key ?? "");
  return m ? `win-${m[1]}` : null;
}

const pick = (obj, keys) => {
  const out = {};
  for (const k of keys) if (obj && k in obj) out[k] = obj[k];
  return out;
};

/// The SHARED keys present in a blob (or patch).
export const sharedOf = (obj) => pick(obj, SHARED);

/// Everything but the SHARED keys (and the `__born` stamp): what a window
/// other than main writes to its own blob.
export function ownOf(obj) {
  const out = { ...obj };
  for (const k of SHARED) delete out[k];
  delete out.__born;
  return out;
}

/// A window's view: its own blob with the shared keys as main's blob has
/// them (absent there means absent here — an extra window's blob never
/// carries its own stale copy).
export function compose(own, first) {
  return { ...ownOf(own), ...sharedOf(first) };
}

/// What main writes back on a save: the blob as it is in storage NOW (so
/// shared keys another window just wrote survive), main's own layout from its
/// cache, and only the shared keys this patch set.
export function mainBlob(stored, cache, patch) {
  return { ...stored, ...ownOf(cache), ...sharedOf(patch) };
}

/// What an extra window writes: its own layout only, stamped with the
/// webview it belongs to.
export const extraBlob = (cache, born) => (born ? { ...ownOf(cache), __born: born } : ownOf(cache));

/// Main's blob after an extra window's save: only the shared keys it patched.
export const sharedWrite = (stored, patch) => ({ ...stored, ...sharedOf(patch) });

/// An extra window's own blob is its layout only if that webview wrote it:
/// the app quitting with window n open leaves n's blob behind, and the next
/// window to get n must start empty rather than restore panes whose shells
/// are gone. No stamp to compare (a browser tab) trusts the blob.
export const ownBlobIsCurrent = (blob, born) => !born || !blob || blob.__born === born;

/// Refresh a cache's shared keys from main's blob as another window left it
/// (the `storage` event). Returns the next cache and the shared keys whose
/// value actually changed, compared by content: every save rewrites the
/// blob, and a no-op must not re-fire settings listeners.
export function refreshShared(cache, first) {
  const next = { ...cache };
  const changed = [];
  for (const k of SHARED) {
    const had = k in cache;
    const has = !!first && k in first;
    if (!had && !has) continue;
    if (had && has && JSON.stringify(cache[k]) === JSON.stringify(first[k])) continue;
    if (has) next[k] = first[k];
    else delete next[k];
    changed.push(k);
  }
  return { cache: next, changed };
}

/// The keys of `next` whose value differs from `prev` (content-compared):
/// settings.js hands exactly these to its change listeners.
export function diffKeys(prev, next) {
  const out = {};
  for (const k of new Set([...Object.keys(prev ?? {}), ...Object.keys(next ?? {})])) {
    if (JSON.stringify(prev?.[k]) !== JSON.stringify(next?.[k])) out[k] = next?.[k];
  }
  return out;
}

/// Which of the open windows retires a closed one's shells and blob: main
/// when it is open, else the lowest-numbered. Exactly one, so two survivors
/// never race each other's kills; none (null) when nothing is open, in which
/// case the next boot's sweep collects them.
export function retirer(labels) {
  if (labels.includes("main")) return "main";
  const nums = labels
    .map((l) => /^win-(\d+)$/.exec(l))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
  return nums.length ? `win-${nums[0]}` : null;
}

/// The window blobs in `storageKeys` whose window is not in `liveLabels`:
/// left behind by a window that closed without anyone retiring it (the app
/// quit with it open). Never main's.
export function staleBlobKeys(storageKeys, liveLabels) {
  const live = new Set(liveLabels);
  return storageKeys.filter((k) => {
    const label = labelForBlobKey(k);
    return label && label !== "main" && !live.has(label);
  });
}
