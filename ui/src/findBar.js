// The ⌘F find bar — one component, two hosts. The terminal (find.js) and the
// code editor (editorFindUi.js) each bring a backend that knows how to search
// its own surface; the bar owns everything the user sees and touches: the
// floating pill, the query and replace fields, the three toggles (persisted
// through settings.js and shared, so flipping "Aa" over the terminal flips it
// over the editor too), the live count, and the keyboard.
//
// Backend contract (`makeBackend(bar)` returns it):
//   find(q, dir, opts) -> bool     dir −1 / 0 / 1: previous, from here, next.
//                                  0 is the incremental search as the query is
//                                  typed — it must not skip a match that
//                                  starts at the current position.
//   clear()                        The query was emptied: drop any highlight.
//   close()                        The bar closed: tidy up, focus goes home.
//   replace?(q, r, opts, all)      Present ⇒ the bar grows a replace row.
//   onKey?(e) -> bool              A key the bar itself doesn't take.
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { buildFindQuery } from "./findQuery.js";

// The three search toggles. `code` rather than `key`, because ⌥ turns KeyC
// into "ç" on a mac layout.
export const TOGGLES = [
  { setting: "findCase", label: "Aa", title: "Match case (⌥⌘C)", code: "KeyC" },
  { setting: "findWord", label: "|ab|", title: "Whole word (⌥⌘W)", code: "KeyW" },
  { setting: "findRegex", label: ".*", title: "Regular expression (⌥⌘R)", code: "KeyR" },
];

const live = new Set(); // every bar currently built — the toggles repaint them all
let syncing = false;

function button(className, label, title, run) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = label;
  b.title = title;
  b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret
  if (run) b.addEventListener("click", run);
  return b;
}

function field(placeholder) {
  const input = document.createElement("input");
  input.className = "find-input";
  input.type = "text";
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  input.spellcheck = false;
  input.autocapitalize = "off";
  return input;
}

export class Bar {
  /// `host` may be null: the editor hands `bar.el` to CodeMirror as a panel
  /// instead of parenting it itself.
  constructor(makeBackend, host = null) {
    this.el = document.createElement("div");
    this.el.className = "find-bar";
    const row = document.createElement("div");
    row.className = "find-row";
    this.input = field("Find");
    this.count = document.createElement("span");
    this.count.className = "find-count";
    this.toggleEls = new Map(); // setting key -> button
    const toggles = TOGGLES.map(({ setting, label, title }) => {
      const b = button("find-btn find-toggle", label, title,
        () => setSettings({ [setting]: !getSetting(setting) }));
      b.setAttribute("aria-pressed", String(!!getSetting(setting)));
      this.toggleEls.set(setting, b);
      return b;
    });
    row.append(
      this.input, this.count, ...toggles,
      button("find-btn", "↑", "Previous match (⇧⏎)", () => this.step(-1)),
      button("find-btn", "↓", "Next match (⏎)", () => this.step(1)),
      button("find-btn", "×", "Close (esc)", () => this.close()),
    );
    this.el.appendChild(row);
    this.input.addEventListener("input", () => this.run(0));
    this.input.addEventListener("keydown", (e) => this.onKey(e));

    this.backend = makeBackend(this);
    this.replaceInput = null;
    this.expandBtn = null;
    if (this.backend.replace) {
      // Folded away until ⌥⌘F or the chevron: ⌘F is "find", and a replace
      // field nobody asked for is one more thing between the eye and the count.
      this.expandBtn = button("find-btn find-expand", "›", "Replace (⌥⌘F)",
        () => this.showReplace(!this.replaceShown));
      this.expandBtn.setAttribute("aria-expanded", "false");
      row.prepend(this.expandBtn);
      const rrow = document.createElement("div");
      rrow.className = "find-row find-row-replace";
      this.replaceInput = field("Replace");
      this.replaceInput.addEventListener("keydown", (e) => this.onKey(e));
      rrow.append(
        this.replaceInput,
        button("find-btn find-word", "Replace", "Replace this match (⏎)", () => this.replace(false)),
        button("find-btn find-word", "All", "Replace every match (⌥⏎)", () => this.replace(true)),
      );
      this.el.appendChild(rrow);
    }
    host?.appendChild(this.el);
    live.add(this);
    if (!syncing) {
      syncing = true;
      onSettingsChange((patch) => {
        if (!TOGGLES.some((t) => t.setting in patch)) return;
        for (const bar of live) bar.syncToggles();
      });
    }
  }

  onKey(e) {
    e.stopPropagation(); // the bar owns the keyboard while it's focused
    const inReplace = e.target === this.replaceInput;
    if (e.key === "Escape") {
      e.preventDefault();
      this.close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (inReplace) this.replace(e.altKey);
      else this.step(e.shiftKey ? -1 : 1);
    } else if (e.metaKey && e.altKey && !e.ctrlKey) {
      // Scoped here rather than in the global KEYMAP: ⌥⌘ chords are already
      // spoken for there (⌘⌥←/→ pane cycling), and these only mean anything
      // while the bar has the keyboard anyway.
      const t = TOGGLES.find((t) => t.code === e.code);
      if (t) {
        e.preventDefault();
        setSettings({ [t.setting]: !getSetting(t.setting) });
      } else if (e.code === "KeyF" && this.replaceInput) {
        e.preventDefault();
        this.showReplace(!this.replaceShown);
      }
    } else if (this.backend.onKey?.(e)) {
      e.preventDefault();
    }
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

  /// The query, validated. Null when there is nothing to search or the regex
  /// doesn't compile (yet — the user may be mid-pattern): red tint, a dash
  /// where the count goes, and no backend is asked to search something that
  /// would throw.
  validQuery() {
    const q = this.input.value;
    if (!q) {
      this.backend.clear();
      this.setCount("");
      this.input.classList.remove("nomatch");
      return null;
    }
    const opts = this.searchOpts();
    if (!buildFindQuery(q, opts)) {
      this.backend.clear();
      this.setCount("–");
      this.input.classList.add("nomatch");
      return null;
    }
    return { q, opts };
  }

  /// `dir` 0 means "from where we are" — an incremental search as the query is
  /// typed, which must not skip a match that starts at the current position.
  run(dir) {
    const v = this.validQuery();
    if (!v) return;
    const found = this.backend.find(v.q, dir, v.opts);
    this.input.classList.toggle("nomatch", !found);
  }

  step(dir) {
    if (this.input.value) this.run(dir);
    else this.input.focus();
  }

  replace(all) {
    const v = this.validQuery();
    if (!v) return;
    const found = this.backend.replace(v.q, this.replaceInput.value, v.opts, all);
    this.input.classList.toggle("nomatch", !found);
  }

  replaceValue() {
    return this.replaceInput?.value ?? "";
  }

  /// Prefill both fields without searching — what the bar reopens with.
  seed(q, replacement = "") {
    this.input.value = q;
    if (this.replaceInput) this.replaceInput.value = replacement;
  }

  setCount(text) {
    this.count.textContent = text;
  }

  get replaceShown() {
    return this.el.classList.contains("replace");
  }

  showReplace(on) {
    if (!this.replaceInput) return;
    this.el.classList.toggle("replace", on);
    this.expandBtn.setAttribute("aria-expanded", String(on));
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
    this.backend.close();
  }

  /// The host took the bar down (the editor's panel closing). The DOM is the
  /// host's to remove; this just stops the toggles repainting a dead bar.
  destroy() {
    live.delete(this);
  }

  get isOpen() {
    return this.el.classList.contains("open");
  }
}
