// A remote server as the chrome draws it: the server glyph with a status
// badge (green connected, red disconnected, yellow on the way; grey before
// anything has been asked of it), this machine's glyph beside it, and the
// server menu's Reconnect. Shared by the titlebar's server button, the server
// menu's rows and the folder picker, so they can never disagree about a host.
import { remoteStatus, hostName, isWedged } from "./remoteUi.js";
import { chipModel } from "./remoteStatus.js";
import { connKey, activeConn } from "./anchors.js";
import { invoke } from "./tauri.js";

const SERVER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" ' +
  'd="M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zm0 8a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zm4-7v.01M7 16v.01M11 8h6m-6 8h6" />' +
  "</svg>";

// Tabler's device-laptop, for this machine: the server button names it when no
// server is selected.
const LOCAL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" ' +
  'd="M3 19h18M5 7a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z" />' +
  "</svg>";

/// The glyph + badge, as markup: `<span class="srv-mark">svg<span class="srv-badge"></span></span>`.
export function serverMark() {
  const mark = document.createElement("span");
  mark.className = "srv-mark";
  mark.innerHTML = SERVER_SVG + '<span class="srv-badge"></span>';
  return mark;
}

/// Where `conn` stands, as a badge tone and a sentence. `down` is the legacy
/// transport's word that the pooled connection died (ssh://state), for a
/// host the remote store has nothing on.
///
/// A connected server whose requests have stopped coming back (remoteUi.js
/// isWedged) is "Not answering": the link is fine, the daemon isn't, and its
/// menu offers Restart server.
export function serverState(conn, down = false) {
  const model = chipModel(remoteStatus.get(conn), hostName(conn));
  if (model?.tone === "ok" && isWedged(conn)) {
    return { tone: "warn", label: "Not answering", tooltip: `term.hut's server on ${hostName(conn)} isn't answering` };
  }
  if (model) return { tone: model.tone, label: model.label, tooltip: model.tooltip };
  if (down) return { tone: "bad", label: "Disconnected", tooltip: `Disconnected from ${hostName(conn)}` };
  return { tone: "idle", label: "", tooltip: hostName(conn) };
}

/// Tint a mark (and anything else keyed off its data-tone) for `conn`.
export function paintMark(node, conn, down = false) {
  const s = serverState(conn, down);
  node.dataset.tone = s.tone;
  return s;
}

/// This machine's glyph: `<span class="loc-mark">svg</span>`. No badge — there
/// is no connection to this machine to be up or down.
export function localMark() {
  const mark = document.createElement("span");
  mark.className = "loc-mark";
  mark.innerHTML = LOCAL_SVG;
  return mark;
}

/// The server menu's Reconnect. The workspace on screen reconnects through
/// main.js, which also restarts its panes; a background server only needs its
/// session retried.
export function reconnectServer(conn) {
  const active = activeConn();
  if (active && connKey(active) === connKey(conn)) window.dispatchEvent(new Event("reconnect-workspace"));
  else invoke("remote_remedy", { conn, remedy: "retry" }).catch(() => {});
}
