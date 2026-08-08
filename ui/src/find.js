// ⌘F find, for the two panes that scroll text the browser's own controls can't
// reach: the terminal and the chat log. (The editor already has CodeMirror's
// search panel via searchKeymap, so keys.js leaves ⌘F alone there.)
//
// One bar, two backends. The terminal's is @xterm/addon-search — vendored
// rather than hand-rolled over term.buffer, because it brings match
// decorations and a live result count that a buffer walk would not; the bar's
// three toggles (case / regex / whole word) map straight onto the addon's own
// options. The chat log's used to be window.find(), but WebKit's text search
// can't do regex, so it's now a TreeWalker over #chat-log's text nodes driven
// by the same compiled query (findQuery.js) — which also buys the chat bar a
// real match count for free.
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

// --- Chat log backend ---
// A regex walk over #chat-log's text nodes. Matches are recollected on every
// call — the log grows live under the bar, and one exec pass over even a long
// transcript is cheap next to rendering it. Matches can't span element
// boundaries (window.find() could cross them), which for a chat log means a
// query can't straddle e.g. a bold span — an acceptable trade for regex
// support. The current match is painted with the native selection, same as
// the window.find() approach painted it.

function chatBackend(bar, log) {
  let current = null; // {node, start, end} of the active match

  const collect = (re) => {
    const matches = [];
    const walker = document.createTreeWalker(log, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.nodeValue;
      if (!text) continue;
      re.lastIndex = 0;
      for (let m; (m = re.exec(text)); ) {
        // A zero-length match (regex "a*") must not pin the loop in place.
        if (!m[0]) {
          re.lastIndex++;
          continue;
        }
        matches.push({ node: n, start: m.index, end: m.index + m[0].length });
      }
    }
    return matches;
  };

  // Document order of two matches; equal only for the same node + offset.
  const cmp = (a, b) => {
    if (a.node === b.node) return a.start - b.start;
    return a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  };

  const inLog = () => {
    const sel = window.getSelection();
    return sel.rangeCount > 0 && log.contains(sel.getRangeAt(0).commonAncestorContainer);
  };

  const select = ({ node, start, end }) => {
    const r = document.createRange();
    r.setStart(node, start);
    r.setEnd(node, end);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    node.parentElement?.scrollIntoView({ block: "center" });
  };

  return {
    find(q, dir, opts) {
      const re = buildFindQuery(q, opts);
      if (!re) return false; // the bar already painted the invalid-pattern UX
      const matches = collect(re);
      if (current && !log.contains(current.node)) current = null; // re-rendered away
      if (!matches.length) {
        this.clear();
        return false;
      }
      let i;
      if (!current) {
        i = dir < 0 ? matches.length - 1 : 0;
      } else if (dir === 0) {
        // Incremental: stay on (or after) the match already found, so a
        // still-growing query doesn't walk forward on every keystroke.
        i = matches.findIndex((m) => cmp(m, current) >= 0);
        if (i < 0) i = 0;
      } else if (dir > 0) {
        i = matches.findIndex((m) => cmp(m, current) > 0);
        if (i < 0) i = 0; // wrap
      } else {
        i = matches.findLastIndex((m) => cmp(m, current) < 0);
        if (i < 0) i = matches.length - 1; // wrap
      }
      current = matches[i];
      select(current);
      bar.setCount(`${i + 1}/${matches.length}`);
      return true;
    },
    clear() {
      current = null;
      if (inLog()) window.getSelection().removeAllRanges();
      bar.setCount("");
    },
    restoreFocus() {
      document.getElementById("chat-input")?.focus();
    },
  };
}

/// Build both bars. Called once, from main.js.
export function initFind() {
  bars.set("terminal", new Bar(
    document.getElementById("terminal-pane"),
    (bar) => terminalBackend(bar),
  ));
  bars.set("chat", new Bar(
    document.getElementById("claude-pane"),
    (bar) => chatBackend(bar, document.getElementById("chat-log")),
  ));
  onSettingsChange((patch) => {
    if (!TOGGLES.some((t) => t.setting in patch)) return;
    for (const bar of bars.values()) bar.syncToggles();
  });
}

/// Open (or re-focus) the find bar over `target` — "terminal" or "chat".
export function openFind(target) {
  bars.get(target)?.open();
}
