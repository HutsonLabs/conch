// ⌘F in the code editor — the same floating bar the terminal has (findBar.js),
// mounted as CodeMirror's search panel in place of the library's default.
//
// Going through `search({ createPanel })` rather than parenting the bar next
// to the editor keeps every CodeMirror path intact: ⌘F / ⌘G / ⌘⇧G / Escape in
// the buffer, the match highlighting, and replace all stay the library's own,
// keyed off the SearchQuery the bar commits. The bar is built afresh each time
// the panel opens (that is what a panel is); what the user typed last is kept
// here so it reopens the way it was left, across tabs too — one view, many
// states.
import {
  search, setSearchQuery, findNext, findPrevious, replaceNext, replaceAll,
  openSearchPanel, closeSearchPanel, runScopeHandlers, EditorSelection, EditorView,
} from "../vendor/codemirror/codemirror.js";
import { Bar } from "./findBar.js";
import { toSearchQuery, matchFrom, matchStats, formatCount, seedQuery } from "./editorFind.js";

let lastQuery = "";
let lastReplace = "";
const bars = new WeakMap(); // view -> Bar, while its panel is up

function createPanel(view) {
  let bar;
  let query = null; // the SearchQuery last committed to the view
  let alive = true;

  const refreshCount = (sq) => {
    bar.setCount(formatCount(matchStats(sq, view.state, view.state.selection.main)));
  };
  // Push the bar's fields into CodeMirror's search state (which drives the
  // highlights and ⌘G) — only when something changed, so a keystroke that
  // doesn't alter the query doesn't churn a transaction.
  const commit = (q, opts, replace) => {
    const next = toSearchQuery(q, opts, replace);
    if (query && next.eq(query)) return query;
    query = next;
    view.dispatch({ effects: setSearchQuery.of(next) });
    return next;
  };

  const backend = {
    find(q, dir, opts) {
      const sq = commit(q, opts, bar.replaceValue());
      lastQuery = q;
      let found;
      if (dir > 0) found = findNext(view);
      else if (dir < 0) found = findPrevious(view);
      else {
        const m = matchFrom(sq, view.state, view.state.selection.main.from);
        found = !!m;
        if (m) {
          const selection = EditorSelection.single(m.from, m.to);
          view.dispatch({
            selection,
            effects: EditorView.scrollIntoView(selection.main, { y: "nearest" }),
            userEvent: "select.search",
          });
        }
      }
      refreshCount(sq);
      return found;
    },
    replace(q, replacement, opts, all) {
      const sq = commit(q, opts, replacement);
      lastQuery = q;
      lastReplace = replacement;
      const found = all ? replaceAll(view) : replaceNext(view);
      refreshCount(sq);
      return found;
    },
    clear() {
      commit("", {}, bar.replaceValue());
      bar.setCount("");
    },
    close() {
      // The query stays in CodeMirror's state on purpose: ⌘G after Escape
      // finds the next one, the way the library (and every editor) has it.
      closeSearchPanel(view);
      view.focus();
    },
    // ⌘G / ⌘⇧G / F3 while the bar has the keyboard — CodeMirror's own
    // bindings, run under the scope its default panel uses.
    onKey: (e) => runScopeHandlers(view, e, "search-panel"),
  };

  bar = new Bar(() => backend);
  // What openSearchPanel re-focuses when ⌘F lands on an open panel.
  bar.input.setAttribute("main-field", "true");
  bar.seed(seedQuery(view.state, lastQuery), lastReplace);
  bars.set(view, bar);

  return {
    dom: bar.el,
    top: true,
    mount() {
      // Deferred: mount runs inside the view update that opened the panel,
      // and open() dispatches (the search from the caret), which CodeMirror
      // refuses mid-update.
      queueMicrotask(() => { if (alive) bar.open(); });
    },
    update(u) {
      let adopted = false;
      for (const tr of u.transactions) {
        for (const ef of tr.effects) {
          if (!ef.is(setSearchQuery) || (query && ef.value.eq(query))) continue;
          // Something other than the bar set the query — ⌘F with a word
          // selected while the panel was already up. Show it and search.
          query = ef.value;
          bar.seed(query.search, query.replace);
          lastQuery = query.search;
          adopted = true;
        }
      }
      if (adopted) queueMicrotask(() => { if (alive) bar.run(0); });
      else if ((u.docChanged || u.selectionSet) && query?.valid && bar.input.value) refreshCount(query);
    },
    destroy() {
      alive = false;
      if (bars.get(view) === bar) bars.delete(view);
      bar.destroy();
    },
  };
}

/// ⌥⌘F: the bar with its replace row unfolded.
export function openFindReplace(view) {
  openSearchPanel(view);
  bars.get(view)?.showReplace(true);
  return true;
}

let listening = false;

/// The editor's search extension: CodeMirror's, with the bar as its panel.
/// Goes in every state's base extensions (editor.js).
export function editorFindExtensions() {
  if (!listening) {
    listening = true;
    // editorKeymap.js announces ⌥⌘F this way to stay a pure table.
    window.addEventListener("editor-find-replace", (e) => openFindReplace(e.detail.view));
  }
  return [search({ createPanel, top: true })];
}
