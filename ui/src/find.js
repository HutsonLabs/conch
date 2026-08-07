// ⌘F find, for the two panes that scroll text the browser's own controls can't
// reach: the terminal and the chat log. (The editor already has CodeMirror's
// search panel via searchKeymap, so keys.js leaves ⌘F alone there.)
//
// One bar, two backends. The terminal's is @xterm/addon-search — vendored
// rather than hand-rolled over term.buffer, because it brings match
// decorations and a live result count that a buffer walk would not. The chat
// log's is window.find(), which WKWebView implements; it searches the whole
// document rather than one element, so the seek below re-seeds it into
// #chat-log whenever it wanders out.
import { searchDecorations } from "./theme.js";
import {
  activeSearch,
  focusTerminal,
  onTerminalSearchResults,
} from "./terminals.js";

const bars = new Map(); // target name -> Bar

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
      }
    });
    this.backend = makeBackend(this);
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
    const found = this.backend.find(q, dir);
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
  // Re-derived per call, not cached: the decoration colors come from the
  // active theme's tokens, and the bar outlives any number of theme switches.
  const opts = () => ({ decorations: searchDecorations() });
  onTerminalSearchResults(({ resultIndex, resultCount }) => {
    bar.setCount(resultCount ? `${resultIndex + 1}/${resultCount}` : "");
  });
  return {
    find(q, dir) {
      const addon = activeSearch();
      if (!addon) return false;
      // incremental keeps a still-growing query anchored on the match it
      // already found instead of walking forward on every keystroke.
      if (dir < 0) return addon.findPrevious(q, opts());
      return addon.findNext(q, { ...opts(), incremental: dir === 0 });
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
// window.find() has no element scope and no result count; what it does give,
// for free, is WebKit's own text search with wrapping and native selection
// painting. Keeping the selection inside #chat-log is on us.

function chatBackend(log) {
  const seek = () => {
    const sel = window.getSelection();
    const r = document.createRange();
    r.setStart(log, 0);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  };
  const inLog = () => {
    const sel = window.getSelection();
    return sel.rangeCount > 0 && log.contains(sel.getRangeAt(0).commonAncestorContainer);
  };
  return {
    find(q, dir) {
      if (!inLog()) seek();
      // (term, caseSensitive, backwards, wrap, wholeWord, searchInFrames, showDialog)
      let hit = window.find(q, false, dir < 0, true, false, false, false);
      if (hit && !inLog()) {
        // Wandered into the composer or the titlebar — restart inside the log.
        seek();
        hit = window.find(q, false, dir < 0, true, false, false, false);
        if (!inLog()) hit = false;
      }
      if (hit) {
        const node = window.getSelection().getRangeAt(0).startContainer;
        (node.nodeType === 1 ? node : node.parentElement)?.scrollIntoView({ block: "center" });
      }
      return hit;
    },
    clear() {
      if (inLog()) window.getSelection().removeAllRanges();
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
    () => chatBackend(document.getElementById("chat-log")),
  ));
}

/// Open (or re-focus) the find bar over `target` — "terminal" or "chat".
export function openFind(target) {
  bars.get(target)?.open();
}
