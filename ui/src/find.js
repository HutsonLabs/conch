// ⌘F find for the terminal — the one pane that scrolls text the browser's own
// controls can't reach. (The editor already has CodeMirror's search panel via
// searchKeymap, so keys.js leaves ⌘F alone there, and the fleet's ⌘F is its
// own filter box.)
//
// The backend is @xterm/addon-search — vendored rather than hand-rolled over
// term.buffer, because it brings match decorations and a live result count
// that a buffer walk would not; the bar's three toggles (case / regex / whole
// word) map straight onto the addon's own options. The bar itself stays
// generic (findQuery.js compiles the query) so a second pane could grow one.
import { searchDecorations } from "./theme.js";
import {
  activeSearch,
  focusTerminal,
  onTerminalSearchResults,
} from "./terminals.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { buildFindQuery } from "./findQuery.js";

const bars = new Map(); // target name -> Bar

// The three search toggles, shared (via settings.js) by both bars. `code`
// rather than `key`, because ⌥ turns KeyC into "ç" on a mac layout.
const TOGGLES = [
  { setting: "findCase", label: "Aa", title: "Match case (⌥⌘C)", code: "KeyC" },
  { setting: "findWord", label: "|ab|", title: "Whole word (⌥⌘W)", code: "KeyW" },
  { setting: "findRegex", label: ".*", title: "Regular expression (⌥⌘R)", code: "KeyR" },
];

class Bar {
  /// `makeBackend` receives the bar, because a backend may need to report a
  /// result count back into it.
  constructor(host, makeBackend) {
    this.el = document.createElement("div");
    this.el.className = "find-bar";
    this.input = document.createElement("input");
    this.input.className = "find-input";
    this.input.type = "text";
    this.input.placeholder = "Find";
    this.input.spellcheck = false;
    this.count = document.createElement("span");
    this.count.className = "find-count";
    this.el.append(this.input, this.count);
    this.toggleEls = new Map(); // setting key -> button
    for (const { setting, label, title } of TOGGLES) {
      const b = document.createElement("button");
      b.className = "find-btn find-toggle";
      b.textContent = label;
      b.title = title;
      b.setAttribute("aria-pressed", String(!!getSetting(setting)));
      b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret
      b.addEventListener("click", () => setSettings({ [setting]: !getSetting(setting) }));
      this.toggleEls.set(setting, b);
      this.el.appendChild(b);
    }
    for (const [label, title, run] of [
      ["↑", "Previous match (⇧⏎)", () => this.step(-1)],
      ["↓", "Next match (⏎)", () => this.step(1)],
      ["×", "Close (esc)", () => this.close()],
    ]) {
      const b = document.createElement("button");
      b.className = "find-btn";
      b.textContent = label;
      b.title = title;
      b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret
      b.addEventListener("click", run);
      this.el.appendChild(b);
    }
    host.appendChild(this.el);

    this.input.addEventListener("input", () => this.run(0));
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // the bar owns the keyboard while it's focused
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.step(e.shiftKey ? -1 : 1);
      } else if (e.metaKey && e.altKey && !e.ctrlKey) {
        // Scoped here rather than in the global KEYMAP: ⌥⌘ chords are already
        // spoken for there (⌘⌥←/→ pane cycling), and these only mean anything
        // while the bar has the keyboard anyway.
        const t = TOGGLES.find((t) => t.code === e.code);
        if (t) {
          e.preventDefault();
          setSettings({ [t.setting]: !getSetting(t.setting) });
        }
      }
    });
    this.backend = makeBackend(this);
  }

  /// The three toggles, in the shape both backends (and findQuery.js) take.
  searchOpts() {
    return {
      regex: !!getSetting("findRegex"),
      caseSensitive: !!getSetting("findCase"),
      wholeWord: !!getSetting("findWord"),
    };
  }

  /// A toggle moved (here or in the other bar): repaint the buttons and re-run
  /// the current search live.
  syncToggles() {
    for (const [setting, b] of this.toggleEls) {
      b.setAttribute("aria-pressed", String(!!getSetting(setting)));
    }
    if (this.isOpen && this.input.value) this.run(0);
  }

  /// `dir` 0 means "from where we are" — an incremental search as the query is
  /// typed, which must not skip a match that starts at the current position.
  run(dir) {
    const q = this.input.value;
    if (!q) {
      this.backend.clear();
      this.setCount("");
      this.input.classList.remove("nomatch");
      return;
    }
    const opts = this.searchOpts();
    if (!buildFindQuery(q, opts)) {
      // A regex that doesn't compile (yet — the user may be mid-pattern):
      // red tint, a dash where the count goes, and neither backend is asked
      // to search something that would throw.
      this.backend.clear();
      this.setCount("–");
      this.input.classList.add("nomatch");
      return;
    }
    const found = this.backend.find(q, dir, opts);
    this.input.classList.toggle("nomatch", !found);
  }

  step(dir) {
    if (this.input.value) this.run(dir);
    else this.input.focus();
  }

  setCount(text) {
    this.count.textContent = text;
  }

  open() {
    this.el.classList.add("open");
    this.input.focus();
    this.input.select();
    if (this.input.value) this.run(0);
  }

  close() {
    this.el.classList.remove("open");
    this.input.classList.remove("nomatch");
    this.backend.clear();
    this.backend.restoreFocus();
  }

  get isOpen() {
    return this.el.classList.contains("open");
  }
}

// --- Terminal backend ---

// The bar outlives any one terminal tab, so the addon is looked up per call —
// searching always applies to whichever tab is in front.
function terminalBackend(bar) {
  onTerminalSearchResults(({ resultIndex, resultCount }) => {
    bar.setCount(resultCount ? `${resultIndex + 1}/${resultCount}` : "");
  });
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
    clear() {
      activeSearch()?.clearDecorations();
      bar.setCount("");
    },
    restoreFocus() {
      focusTerminal();
    },
  };
}

/// Build the bar. Called once, from main.js.
export function initFind() {
  bars.set("terminal", new Bar(
    document.getElementById("terminal-pane"),
    (bar) => terminalBackend(bar),
  ));
  onSettingsChange((patch) => {
    if (!TOGGLES.some((t) => t.setting in patch)) return;
    for (const bar of bars.values()) bar.syncToggles();
  });
}

/// Open (or re-focus) the find bar over `target` — "terminal".
export function openFind(target) {
  bars.get(target)?.open();
}
