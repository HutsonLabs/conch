// A remote server as the chrome draws it: the server glyph with a status
// badge (green connected, red disconnected, yellow on the way; grey before
// anything has been asked of it; a space opened from Spaces draws the Spaces
// mark in the glyph's place), this machine's glyph beside it, and the
// server menu's Reconnect. Shared by the titlebar's server button, the server
// menu's rows and the folder picker, so they can never disagree about a host.
import { remoteStatus, hostName } from "./remoteUi.js";
import { chipModel } from "./remoteStatus.js";
import { connKey, activeConn, savedServer } from "./anchors.js";
import { invoke } from "./tauri.js";
import { isSpace } from "./hostPaths.js";
import { spaceMarkSvg } from "./spaceOpen.js";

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

// Each Spaces mark on the page gets its own gradient ids (spaceMarkSvg).
let spaceMarks = 0;

/// The glyph + badge, as markup: `<span class="srv-mark">svg<span class="srv-badge"></span></span>`.
/// A space (Open in term.hut, `kind: "space"`) draws the Spaces mark instead
/// of the server glyph, with the same badge; paintMark keeps the glyph right
/// for whichever server the mark is painted for.
export function serverMark(conn = null) {
  const mark = document.createElement("span");
  mark.className = "srv-mark";
  mark.innerHTML = '<span class="srv-badge"></span>';
  setGlyph(mark, conn);
  return mark;
}

/// Put the right glyph in `mark` for `conn`: what is saved about the server
/// decides, since a project's connection carries only the address.
function setGlyph(mark, conn) {
  const kind = isSpace(savedServer(conn) ?? conn) ? "space" : "server";
  if (mark.dataset.kind === kind) return;
  mark.dataset.kind = kind;
  mark.querySelector("svg")?.remove();
  mark.insertAdjacentHTML("afterbegin", kind === "space" ? spaceMarkSvg(++spaceMarks) : SERVER_SVG);
}

/// Where `conn` stands, as a badge tone and a sentence. `down` is the legacy
/// transport's word that the pooled connection died (ssh://state), for a
/// host the remote store has nothing on.
export function serverState(conn, down = false) {
  const model = chipModel(remoteStatus.get(conn), hostName(conn));
  if (model) return { tone: model.tone, label: model.label, tooltip: model.tooltip };
  if (down) return { tone: "bad", label: "Disconnected", tooltip: `Disconnected from ${hostName(conn)}` };
  return { tone: "idle", label: "", tooltip: hostName(conn) };
}

/// Tint a mark (and anything else keyed off its data-tone) for `conn`.
export function paintMark(node, conn, down = false) {
  if (node.classList.contains("srv-mark")) setGlyph(node, conn);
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
