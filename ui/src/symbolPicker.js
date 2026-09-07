// ⌘⇧O go to symbol, and the symbol source behind it and the breadcrumb bar.
//
// The picker is quick open's shape (quickopen.js — same overlay, same list,
// same keys) over the buffer's symbols instead of the tree's files. What it
// adds is the preview: ↑/↓ scroll the editor to the highlighted symbol as you
// move (VS Code does this, and it is the difference between a list of names
// and a way of looking around a file), Enter keeps you there and focuses the
// buffer, Esc puts the scroll and the caret back where they were.
//
// The symbols come from one place, createSymbolNav, which both this overlay
// and breadcrumbs.js read: the language server's documentSymbol first
// (lsp.js), the syntax tree when the server is absent, errors, answers
// empty, or takes longer than SERVER_MS (symbols.js does the shapes; the tree
// outline is instant, so it is also what the overlay paints while the server
// is still thinking). Cached per document version — the state's Text, a
// fresh object after every edit and the same one after every caret move — so
// the breadcrumb bar's per-caret reads never refetch, and shared between the
// two consumers when both ask at once.
import { EditorView } from "../vendor/codemirror/codemirror.js";
import { lspDocumentSymbols } from "./lsp.js";
import {
  normalizeSymbols, outlineFromTree, filterSymbols, createSymbolCache, withFallback,
} from "./symbols.js";
import { createBreadcrumbs } from "./breadcrumbs.js";

const SERVER_MS = 1500; // how long the server gets before the tree answers instead
const MAX_ROWS = 300;   // rendered rows; the footer says how many are folded away

// A glyph per kind label for the badge left of the name. Not an icon set —
// the app ships no codicons — but enough to tell a class from its methods at
// a glance. Anything unlisted shows its first letter.
const BADGE = {
  class: "C", struct: "S", interface: "I", enum: "E", "enum member": "e",
  method: "m", function: "ƒ", constructor: "c", variable: "v", constant: "k",
  property: "p", field: "p", module: "M", namespace: "N", package: "N",
  type: "T", "type parameter": "T", impl: "impl", heading: "#",
  object: "o", string: "s", number: "n", boolean: "b", array: "[]", key: "key",
};

let current = null; // the nav editor.js created; openSymbolPicker() uses it

/// Open the picker for the buffer in front (a command palette can call this
/// without holding the view). A no-op before the editor exists.
export function openSymbolPicker() {
  current?.open();
}

/// `ctx`: view() → the EditorView (null before the first open), doc() → the
/// live buffer's { root, path, ext } for the server request (null when no
/// file is in the buffer), breadcrumbs() → the editorBreadcrumbs preference.
export function createSymbolNav(ctx) {
  const cache = createSymbolCache();

  /// The symbols for the buffer's current version, as { list, source }.
  /// Resolves to an empty list when there is no buffer.
  function symbols() {
    const view = ctx.view();
    if (!view) return Promise.resolve({ list: [], source: "tree" });
    const state = view.state;
    return cache.resolve(state.doc, async () => {
      const d = ctx.doc();
      const tree = () => outlineFromTree(state);
      if (!d) return { list: tree(), source: "tree" };
      const server = lspDocumentSymbols({ ...d, text: state.doc.toString() })
        .then((raw) => normalizeSymbols(raw, state.doc));
      return withFallback(server, tree, SERVER_MS);
    });
  }

  const crumbs = createBreadcrumbs({
    view: ctx.view,
    symbols,
    enabled: ctx.breadcrumbs,
    // A click on a crumb opens this picker on that crumb's siblings (the
    // other methods of the class, the other headings under the same
    // parent), the way VS Code's crumb dropdown works — with the clicked
    // one highlighted, so Esc is "never mind" and ↑/↓ browse the neighbours.
    onCrumb: (symbol, list) => {
      const parent = symbol.path.slice(0, -1).join("\0");
      const items = list.filter(
        (s) => s.depth === symbol.depth && s.path.slice(0, -1).join("\0") === parent,
      );
      open({ items, select: items.findIndex((s) => s.from === symbol.from && s.name === symbol.name) });
    },
  });

  const api = {
    symbols,
    open: (opts) => open(opts),
    /// A buffer came in front: repaint the trail for it.
    refresh: () => crumbs.refresh(),
    /// No buffer (a diff tab, a preview): nothing to say where you are in.
    clear: () => { crumbs.clear(); },
    /// Every view update, from editor.js's updateListener.
    update: (u) => crumbs.update(u),
  };

  // ---- The overlay -------------------------------------------------------

  let overlay = null;
  let listEl, inputEl, emptyEl, footEl;
  let rows = [];      // the filtered rows on screen
  let sel = 0;
  let all = [];       // every symbol offered (the buffer's, or one crumb's siblings)
  let source = "";    // "lsp" | "tree" | "" while loading
  let origin = null;  // { selection, scrollTop } to restore on Esc
  let gen = 0;        // open generation; a late server reply for a closed picker is dropped

  function close({ restore } = {}) {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    gen++;
    const view = ctx.view();
    if (view && origin && restore) {
      view.dispatch({ selection: origin.selection });
      view.scrollDOM.scrollTop = origin.scrollTop;
    }
    origin = null;
    view?.focus();
  }

  /// Scroll the buffer to a symbol and put the caret on its name — the
  /// preview as ↑/↓ move, and the jump itself on Enter.
  function reveal(symbol) {
    const view = ctx.view();
    if (!view || !symbol) return;
    const at = Math.min(symbol.selectionFrom, view.state.doc.length);
    view.dispatch({
      selection: { anchor: at },
      effects: EditorView.scrollIntoView(at, { y: "center" }),
    });
  }

  function nameNode(s) {
    const name = document.createElement("span");
    name.className = "qopen-name sym-name";
    if (!s.hits?.length) {
      name.textContent = s.name;
      return name;
    }
    // The matched characters in bold, the rest plain.
    const hit = new Set(s.hits);
    let run = "";
    let bold = false;
    const flush = () => {
      if (!run) return;
      const el = document.createElement(bold ? "b" : "span");
      el.textContent = run;
      name.appendChild(el);
      run = "";
    };
    for (let i = 0; i < s.name.length; i++) {
      const b = hit.has(i);
      if (b !== bold) { flush(); bold = b; }
      run += s.name[i];
    }
    flush();
    return name;
  }

  function rowFor(s, i) {
    const row = document.createElement("div");
    row.className = "qopen-item sym-item" + (i === sel ? " sel" : "");
    row.dataset.kind = s.kindLabel;
    // Nesting reads as indentation, as it does in every outline view.
    row.style.paddingLeft = `${0.625 + s.depth * 0.875}rem`;
    const badge = document.createElement("span");
    badge.className = "sym-badge";
    badge.textContent = BADGE[s.kindLabel] ?? s.kindLabel[0].toUpperCase();
    badge.title = s.kindLabel;
    row.appendChild(badge);
    row.appendChild(nameNode(s));
    const kind = document.createElement("span");
    kind.className = "qopen-dir sym-kind";
    kind.textContent = s.kindLabel;
    row.appendChild(kind);
    // mousedown, not click: the input's blur would otherwise close the
    // palette before the click landed (quickopen.js's reasoning).
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      sel = i;
      choose();
    });
    return row;
  }

  function render() {
    const frag = document.createDocumentFragment();
    let group = null;
    rows.slice(0, MAX_ROWS).forEach((s, i) => {
      if (s.group && s.group !== group) {
        group = s.group;
        const h = document.createElement("div");
        h.className = "sym-group";
        h.textContent = group;
        frag.appendChild(h);
      }
      frag.appendChild(rowFor(s, i));
    });
    listEl.replaceChildren(frag);
    emptyEl.hidden = rows.length > 0 || !source;
    emptyEl.textContent = all.length ? "no matching symbols" : "no symbols in this file";
    const hidden = rows.length - MAX_ROWS;
    footEl.textContent = !source ? "asking the language server…"
      : hidden > 0 ? `${hidden} more — keep typing`
      : source === "tree" ? "from the syntax tree" : "";
    footEl.hidden = !footEl.textContent;
    listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }

  function move(delta) {
    if (!rows.length) return;
    sel = (sel + delta + rows.length) % rows.length;
    render();
    reveal(rows[sel]);
  }

  function choose() {
    const s = rows[sel];
    if (!s) return;
    reveal(s);
    close();
  }

  function applyFilter() {
    rows = filterSymbols(all, inputEl.value);
    sel = 0;
    render();
  }

  function onKey(e) {
    // The palette owns the keyboard while it's up.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close({ restore: true });
    } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose();
    }
  }

  /// Open the picker. `items` narrows it to a given list (a crumb's
  /// siblings) with `select` highlighted; otherwise it lists the buffer,
  /// tree outline first and the server's answer when it lands.
  function open({ items, select = 0 } = {}) {
    const view = ctx.view();
    if (!view) return;
    if (overlay) return inputEl.focus();
    const myGen = ++gen;
    origin = { selection: view.state.selection, scrollTop: view.scrollDOM.scrollTop };

    overlay = document.createElement("div");
    overlay.className = "modal-overlay qopen-overlay sym-overlay";
    const panel = document.createElement("div");
    panel.className = "qopen sym-picker";
    inputEl = document.createElement("input");
    inputEl.className = "qopen-input";
    inputEl.type = "text";
    inputEl.spellcheck = false;
    inputEl.autocapitalize = "off";
    inputEl.placeholder = "Go to symbol…  (: groups by kind)";
    listEl = document.createElement("div");
    listEl.className = "qopen-list";
    emptyEl = document.createElement("div");
    emptyEl.className = "qopen-empty";
    footEl = document.createElement("div");
    footEl.className = "qopen-foot sym-foot";
    panel.append(inputEl, listEl, emptyEl, footEl);
    overlay.appendChild(panel);
    inputEl.addEventListener("input", applyFilter);
    inputEl.addEventListener("keydown", onKey);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) close({ restore: true });
    });
    document.body.appendChild(overlay);
    inputEl.focus();

    if (items) {
      all = items;
      source = "lsp";
      rows = filterSymbols(all, "");
      sel = Math.max(0, select);
      render();
      return;
    }
    // Paint the tree's outline at once — it is synchronous — then the
    // server's when it arrives, unless the picker has closed or the cache
    // already had the answer (in which case this is the only paint).
    const cached = cache.get(view.state.doc);
    if (cached) {
      all = cached.list;
      source = cached.source;
    } else {
      all = outlineFromTree(view.state);
      source = "";
    }
    applyFilter();
    if (cached) return;
    symbols().then((r) => {
      if (myGen !== gen || !overlay) return;
      all = r.list;
      source = r.source;
      applyFilter();
    });
  }

  window.addEventListener("editor-go-to-symbol", () => open());
  current = api;
  return api;
}
