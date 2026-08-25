// Titlebar pairing pill, beside the update pill.
//
// Discovery already ran — mDNS browses for the life of the daemon
// (src-tauri/src/workspace.rs) — but until now the only way to learn that
// another machine was sitting on the network offering to pair was to open
// settings and look. That is backwards: finding a device is news, and news
// belongs where the app already puts news, next to "an update is ready".
//
// Same shape and the same one action as the update pill: it appears when there
// is something to say, and clicking it takes you to the one place that can act
// on it — Settings ▸ Pairing. It never pairs anything by itself; pairing is a
// six-word comparison on two screens, and no titlebar button can stand in for
// that.
//
// Not GUI-only, unlike the update pill: a `th web` browser page can pair
// perfectly well, so it gets the same nudge.
import { invoke, listen } from "./tauri.js";
import { expEnabled } from "./settings.js";

/// How long to wait for a burst of discovery events to finish before asking
/// what the network looks like. Long enough to collapse a cluster, short
/// enough that a device appearing still feels immediate.
const COALESCE_MS = 400;

export function initPairingChip() {
  // Experiment-gated. With pairing off the daemon never browses, so the answer
  // would always be "nothing found" — but the point is that nothing subscribes
  // and nothing polls, not that the pill happens to stay empty.
  if (!expEnabled("Pairing")) return;
  const btn = document.getElementById("pairing-btn");
  const label = document.getElementById("pairing-btn-text");
  if (!btn || !label) return;

  let shown = -1;
  const paint = (devices) => {
    const n = devices?.length ?? 0;
    if (n === shown) return;
    shown = n;
    btn.hidden = n === 0;
    if (!n) return;
    label.textContent = n === 1 ? "1 device found" : `${n} devices found`;
    btn.setAttribute(
      "aria-label",
      `${n === 1 ? "One device" : `${n} devices`} found on this network — open pairing settings`,
    );
  };
  const ask = () =>
    invoke("peer_discovered")
      .then(paint)
      .catch(() => paint([]));

  // Coalesce bursts. mDNS arrivals come in clusters — several instances answer
  // one query within a few hundred milliseconds — and each event answered
  // separately is an IPC round trip and a pairing-store read for an answer
  // that would have been identical. A trailing debounce collapses a cluster
  // into the one call whose answer is current.
  let pending = null;
  const refresh = () => {
    clearTimeout(pending);
    pending = setTimeout(ask, COALESCE_MS);
  };

  // Two events, because two different things change the answer: mDNS arrivals
  // and expiries (workspace://peers), and pairing or dismissing one of them
  // (peer://changed). Both are cheap to re-derive from, and `shown` makes a
  // redundant one free.
  listen("workspace://peers", refresh).catch(() => {});
  listen("peer://changed", refresh).catch(() => {});
  // Discovery usually resolves before this page finishes loading, so the
  // events alone would leave a found device unannounced until the next one
  // arrived. Asked directly rather than through the debounce: there is no
  // burst to collapse at boot, and the pill should be right immediately.
  ask();

  // Imported at click time, not at load: the pill is titlebar chrome and the
  // settings modal is a large graph that nothing in the titlebar needs until
  // somebody asks for it.
  btn.addEventListener("click", async () => {
    const { openSettings } = await import("./settingsModal.js");
    openSettings("peers");
  });
}
