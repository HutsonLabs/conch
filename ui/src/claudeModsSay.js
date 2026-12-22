// What this page tells the backend about each pane's Claude Code mods: the
// ones it draws a card for (claude_mods_shown → hut_proto::mods). A mod draws
// in the terminal unless every page on its pane that says anything has a card
// for it, so the answer must be true: the list of cards the sidebar can show
// (claudeModsModel.js shownMods), nothing at all while that isn't known, and
// an empty list from a page with no sidebar (a phone, an iPad), whose person
// has only the terminal.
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
