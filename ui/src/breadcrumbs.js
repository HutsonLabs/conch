// The breadcrumb trail in the editor header: `file › Class › method` for
// the caret, repainted as it moves. symbols.js decides which symbols enclose
// a position (breadcrumbAt, pure, tested); this module paints the chain into
// #editor-crumbs, right after the file name, and keeps the paints cheap.
//
// Cheap matters because this runs on every caret move. Three things keep it
// off the hot path: selection changes are debounced (SELECT_MS), the symbols
// are read from a per-version cache the picker shares (symbolPicker.js —
// a caret move never refetches), and an edit doesn't refetch either: the
// cached list's offsets are mapped through the change, which is exact for
// everything the edit didn't touch, and the real refetch waits for a
// typing pause (IDLE_MS). VS Code's bar behaves the same way.
//
// Hidden when there's nothing to say: no symbols in the file (plain text, a
// language with neither a server nor a grammar), or the caret outside every
// symbol. Prose is not special-cased: markdown's headings are its symbols
// (Title › Usage is exactly the orientation a long README wants), and .txt
// has none, so it hides on its own. Off altogether with editorBreadcrumbs.
//
// Clicking a crumb hands it to `onCrumb` — the picker opens on that crumb's
// siblings (see createSymbolNav) rather than merely jumping to it, because
// a crumb's own symbol is where the caret already is; the neighbours are the
// destinations worth a click.
import { breadcrumbAt } from "./symbols.js";
import { edEl } from "./editorDom.js";

const SELECT_MS = 150;  // caret-move debounce
const IDLE_MS = 1000;   // pause after an edit before the symbols are refetched

/// `ctx`: view() → the EditorView, symbols() → Promise<{ list, source }> for
/// the buffer's current version, enabled() → the preference, onCrumb(symbol,
/// list) → what a click does.
export function createBreadcrumbs(ctx) {
  let held = null;     // { doc, list }: the symbols painted last, keyed by the Text they fit
  let selTimer = null;
  let idleTimer = null;
  let painted = "";    // signature of the chain on screen, to skip no-op repaints

  // The current editor group's (editorDom.js): each panel showing files has
  // its own header, so this is looked up, not cached.
  const bar = () => edEl("editor-crumbs");

  function clear() {
    clearTimeout(selTimer);
    clearTimeout(idleTimer);
    selTimer = idleTimer = null;
    held = null;
    painted = "";
    const b = bar();
    if (b) {
      b.replaceChildren();
      b.hidden = true;
    }
  }

  function crumb(symbol, list) {
    const c = document.createElement("span");
    c.className = "crumb";
    c.dataset.kind = symbol.kindLabel;
    c.textContent = symbol.name;
    c.title = `${symbol.kindLabel} — click to pick among its siblings`;
    c.setAttribute("role", "button");
    c.tabIndex = 0;
    c.addEventListener("click", () => ctx.onCrumb(symbol, list));
    c.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      ctx.onCrumb(symbol, list);
    });
    return c;
  }

  function paintChain(list) {
    const b = bar();
    const view = ctx.view();
    if (!b || !view) return;
    const chain = ctx.enabled() && list.length
      ? breadcrumbAt(list, view.state.selection.main.head)
      : [];
    const sig = chain.map((s) => `${s.name}@${s.from}`).join("›");
    if (sig === painted) return;
    painted = sig;
    b.replaceChildren();
    if (!chain.length) {
      b.hidden = true;
      return;
    }
    for (const s of chain) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "›";
      b.append(sep, crumb(s, list));
    }
    b.title = chain.map((s) => s.name).join(" › ");
    b.hidden = false;
  }

  /// Paint for the buffer's current version: from the held list when it fits
  /// this version, else fetch (through the shared cache) and paint on arrival
  /// — dropping the answer if the buffer moved on meanwhile.
  function paint() {
    const view = ctx.view();
    if (!view) return;
    if (!ctx.enabled()) return paintChain([]);
    const doc = view.state.doc;
    if (held?.doc === doc) return paintChain(held.list);
    ctx.symbols().then((r) => {
      const v = ctx.view();
      if (!v || v.state.doc !== doc) return; // stale: the idle refetch will follow
      held = { doc, list: r.list };
      paintChain(r.list);
    });
  }

  /// One view update. An edit maps the held symbols through the change
  /// (positions stay exact for everything outside it) and arms the idle
  /// refetch; a caret move repaints after the debounce.
  function update(u) {
    if (u.docChanged) {
      if (held && held.doc === u.startState.doc) {
        const map = (p) => u.changes.mapPos(p);
        held = {
          doc: u.state.doc,
          list: held.list.map((s) => ({
            ...s, from: map(s.from), to: map(s.to, 1), selectionFrom: map(s.selectionFrom),
          })),
        };
      } else held = null;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        held = null; // force the fetch: the mapped list is a stand-in, not the truth
        paint();
      }, IDLE_MS);
    }
    if (u.selectionSet || u.docChanged) {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        selTimer = null;
        paint();
      }, SELECT_MS);
    }
  }

  /// A buffer came in front (or the preference flipped): repaint from scratch.
  function refresh() {
    clearTimeout(selTimer);
    clearTimeout(idleTimer);
    selTimer = idleTimer = null;
    held = null;
    painted = "";
    paint();
  }

  return { refresh, clear, update };
}
