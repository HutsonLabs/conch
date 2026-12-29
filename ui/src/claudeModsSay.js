// What this page tells the backend about each pane's Claude Code mods: the
// ones it draws a card for (claude_mods_shown → hut_proto::mods). The mods draw
// nothing in the terminal, but two of them keep Claude Code's own lines out of
// it while the cards say the same (the status line and hints, the subagents),
// and the collision guard asks about an edit there unless a page on its pane
// has its card. So the answer must be true: the list of cards the sidebar can
// show (claudeModsModel.js shownMods), nothing at all while that isn't known,
// and an empty list from a page that can show none (its host has no Claude
// Code).
import { invoke, listen } from "./tauri.js";
import { reportingPanes } from "./claudeModsModel.js";

/// How often it is said again unchanged: a backend that lost it (a
/// reconnected browser, a shell started again) hears it soon.
const AGAIN_MS = 20_000;

const said = new Map();

/// Say it for every reporting pane, where it changed (`again`: all of them).
/// `shownOf(termId)` answers the mods this page draws there, or null.
export function sayShown(shownOf, again = false) {
  const live = new Set(reportingPanes());
  for (const id of said.keys()) if (!live.has(id)) said.delete(id);
  for (const id of live) {
    const mods = shownOf(id);
    const text = JSON.stringify(mods);
    // Never heard and nothing to say yet.
    if (mods === null && !said.has(id)) continue;
    if (!again && said.get(id) === text) continue;
    said.set(id, text);
    Promise.resolve(invoke("claude_mods_shown", { termId: id, mods })).catch(() => said.delete(id));
  }
}

/// Keep saying it, as reports come and at intervals.
export function keepSaying(shownOf) {
  window.addEventListener("claude-mod-reports", () => sayShown(shownOf));
  listen("ws://resync", () => sayShown(shownOf, true));
  setInterval(() => sayShown(shownOf, true), AGAIN_MS);
  sayShown(shownOf);
}
