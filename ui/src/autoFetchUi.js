// Background fetching, wired to the app (the model is autoFetch.js): a pass
// once the restored workspace has settled, then every Settings ▸ Git
// interval, and on coming back to the window when the last pass is older
// than that. Nothing runs while the window is hidden — a minimized app has
// nobody to show a ↓ count to — and a hidden stretch longer than the interval
// is caught up the moment the window shows again.
//
// One window fetches: the main one (as the notch's feed, notchSync.js). A
// second window's commit guard still fetches the repo it's about to commit
// to on its own (fetchRepo, pullGuard.js). A browser page or the phone never
// fetches in the background: the Mac running the app already does, and a
// phone on cellular has better things to spend its radio on.
import { invoke, inApp, ownLabel } from "./tauri.js";
import { allAnchors, anchorsSettled } from "./anchors.js";
import { getSetting, onSettingsChange } from "./settings.js";
import { isMobile } from "./platform.js";
import { remoteStatus } from "./remoteUi.js";
import { createAutoFetcher, fetchTargets, isDue } from "./autoFetch.js";

// How long after launch the first pass waits once the anchors settle: the
// restore's own git traffic (status watches, the tree, the LSP) goes first.
const FIRST_PASS_DELAY_MS = 15_000;
// How often the due check runs. The interval itself is minutes; this only
// bounds how late a due pass can start.
const TICK_MS = 30_000;

const fetcher = createAutoFetcher({
  invoke,
  // A remote project fetches only while its host's session is up: asking a
  // disconnected one would dial it (autoFetch.js).
  targets: () => fetchTargets(allAnchors(), (conn) => remoteStatus.get(conn)?.state === "connected"),
  log: (line) => console.info(line),
  poke: ({ path, conn }) => invoke("git_status_poke", { root: path, conn }).catch(() => {}),
});

/// When `path` (on `conn`) last fetched successfully in this window, or null.
export const lastFetchedAt = (path, conn = null) => fetcher.fetchedAt(path, conn);

/// Fetch one repo now, sharing a fetch already in flight for it. Resolves
/// true when it landed; never rejects.
export const fetchRepo = (path, conn = null) => fetcher.fetchRepo(path, conn);

const enabled = () => !!getSetting("gitAutoFetch");
const minutes = () => Number(getSetting("gitAutoFetchMinutes")) || 5;

function maybePass() {
  if (!enabled() || document.hidden) return;
  if (!isDue(fetcher.lastPassAt(), Date.now(), minutes())) return;
  fetcher.pass(enabled);
}

let started = false;

export function initAutoFetch() {
  if (started || !inApp || isMobile || (ownLabel !== "main" && ownLabel != null)) return;
  started = true;
  anchorsSettled().then(() => setTimeout(maybePass, FIRST_PASS_DELAY_MS));
  setInterval(maybePass, TICK_MS);
  window.addEventListener("focus", maybePass);
  document.addEventListener("visibilitychange", maybePass);
  // Turned on (or the interval shortened): the due check reads the new
  // values on its next tick; turning on asks right away.
  onSettingsChange((patch) => {
    if (patch.gitAutoFetch === true || "gitAutoFetchMinutes" in patch) maybePass();
  });
}
