// ⌘F find for the terminal — the one pane that scrolls text the browser's own
// controls can't reach. The bar itself is findBar.js, shared with the editor
// (editorFindUi.js); this is the terminal's backend for it, plus the keys.js
// entry point. (The fleet's ⌘F is its own filter box.)
//
// The backend is @xterm/addon-search — vendored rather than hand-rolled over
// term.buffer, because it brings match decorations and a live result count
// that a buffer walk would not; the bar's three toggles (case / regex / whole
// word) map straight onto the addon's own options.
import { searchDecorations } from "./theme.js";
import {
  activeSearch,
  focusTerminal,
  onTerminalSearchResults,
} from "./terminals.js";
import { Bar } from "./findBar.js";

const bars = new Map(); // target name -> Bar

// The bar outlives any one terminal tab, so the addon is looked up per call —
// searching always applies to whichever tab is in front.
function terminalBackend(bar) {
  onTerminalSearchResults(({ resultIndex, resultCount }) => {
    bar.setCount(resultCount ? `${resultIndex + 1}/${resultCount}` : "");
  });
  const clear = () => {
    activeSearch()?.clearDecorations();
    bar.setCount("");
  };
  return {
    find(q, dir, { regex, caseSensitive, wholeWord }) {
      const addon = activeSearch();
      if (!addon) return false;
      // Re-derived per call, not cached: the decoration colors come from the
      // active theme's tokens, and the bar outlives any number of theme
      // switches.
      const opts = () => ({ decorations: searchDecorations(), regex, caseSensitive, wholeWord });
      // try/catch belt to the bar's buildFindQuery suspenders — the addon
      // compiles the regex itself, and it must never throw out of a keystroke.
      try {
        // incremental keeps a still-growing query anchored on the match it
        // already found instead of walking forward on every keystroke.
        if (dir < 0) return addon.findPrevious(q, opts());
        return addon.findNext(q, { ...opts(), incremental: dir === 0 });
      } catch {
        return false;
      }
    },
    clear,
    close() {
      clear();
      focusTerminal();
    },
  };
}

/// Build the bar. Called once, from main.js.
export function initFind() {
  bars.set("terminal", new Bar(terminalBackend, document.getElementById("terminal-pane")));
}

/// Open (or re-focus) the find bar over `target` — "terminal".
export function openFind(target) {
  bars.get(target)?.open();
}
