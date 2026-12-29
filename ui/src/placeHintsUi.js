// The app's contextual hints (hints.js PLACE_HINTS) on screen: the project
// menu's line, painted as the menu opens. Same switch (Settings › Editor ›
// Contextual hints), same persisted counts and × as the editor's line
// (hintsUi.js), so a hint closed once is closed for good and the five-minute
// budget is one budget.
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting } from "./settings.js";
import { announce } from "./a11y.js";
import { el } from "./dom.js";
import { hintStore, nextPlaceHint } from "./hints.js";

const store = hintStore({ getUiState, saveUiState });
const enabled = () => getSetting("editorHints") !== false;

/// The project menu just opened (titlebar.js): its hint line, at the foot,
/// when one is due. The menu repaints itself from scratch, which takes the
/// line with it — a hint is for the moment it opened.
export function projectMenuHint(menu, projects) {
  if (!menu) return;
  menu.querySelector(".title-menu-hint")?.remove();
  const hint = nextPlaceHint("project-menu", { enabled: enabled(), projects }, store.seen());
  if (!hint) return;
  const line = el("div", "title-menu-hint");
  line.appendChild(el("span", "hint-text", hint.text));
  const close = el("button", "hint-close", "✕");
  close.type = "button";
  close.title = "Don't show this again";
  close.setAttribute("aria-label", "Dismiss this hint for good");
  close.addEventListener("click", (e) => {
    e.stopPropagation();
    store.dismissed(hint.id);
    line.remove();
  });
  line.appendChild(close);
  menu.appendChild(line);
  store.shown(hint.id);
  announce(hint.text);
}
