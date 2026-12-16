// The app's contextual hints (hints.js PLACE_HINTS) on screen: the project
// menu's line, painted as the menu opens, and the Sessions line, offered the
// first time an agent runs in this window with the Sessions view out of
// sight. Same switch (Settings › Editor › Contextual hints), same persisted
// counts and × as the editor's line (hintsUi.js), so a hint closed once is
// closed for good and the five-minute budget is one budget.
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting } from "./settings.js";
import { announce } from "./a11y.js";
import { el } from "./dom.js";
import { notify } from "./toast.js";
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

const sessionsVisible = () =>
  document.body.dataset.files === "on" && document.getElementById("sidebar")?.dataset.view === "sessions";

/// Bring the Sessions view up: the sidebar open, its Sessions segment chosen
/// (tree.js owns both; the segment's own click is the way in).
function showSessions() {
  if (document.body.dataset.files !== "on") document.getElementById("files-toggle")?.click();
  document.getElementById("sessions-view")?.click();
}

/// Called after every agent pass (agentStore.js): the Sessions line, once an
/// agent runs in one of this window's shells and the view isn't showing it.
/// Choosing "Show Sessions" is the lesson learned, so it retires the hint.
export function sessionsHint(cards) {
  if (!getSetting("sidebarSessions")) return;
  const agents = (cards ?? []).filter((c) => !c.detached && c.tab).length;
  const hint = nextPlaceHint("agents", { enabled: enabled(), agents, sessionsVisible: sessionsVisible() }, store.seen());
  if (!hint) return;
  store.shown(hint.id);
  notify({
    cat: "info",
    key: `hint:${hint.id}`,
    text: hint.text,
    ms: 8000,
    action: {
      label: "Show Sessions",
      run: () => {
        store.dismissed(hint.id);
        showSessions();
      },
    },
  });
}
