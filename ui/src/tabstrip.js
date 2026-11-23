// The tab row every panel wears. By default it sits directly under the pane
// header — the header keeps its own title and controls, and the centre grip
// keeps its spot above it — and only appears once a panel holds two or more
// tabs: a lone tab is what the header already says. An owner can pass `mount`
// to seat the row elsewhere; the terminal puts it inside its header, between
// the title and the new-tab button.
//
// Tabs split the panel's width evenly (flex: 1 1 0) rather than sizing to their
// labels, so the row reads as one control and a tab never wanders under the
// grip. In a panel every tab is one fixed width instead, and a strip with more
// tabs than fit scrolls sideways (no scrollbar) with a shade over each edge
// that has tabs beyond it. Owners hand over a plain list of {id, title, subtitle?, dirty?,
// conflict?, rang?, closable?, gstat?, icon?, iconColor?} and the strip diffs it
// against what's on screen. `icon` is an SVG string worn left of the label —
// the panels' mixed strips (panels.js) use it to tell a shell from a file from
// an agent at a glance. `gstat` is a git status letter (M/A/D/R/U/C) worn as a small badge
// between the label and the close button; the badge span is always in the
// row at a fixed width, so appearing/disappearing never shifts the layout.
import { el } from "./dom.js";

const CLOSE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
  '<path d="M18 6l-12 12" /><path d="M6 6l12 12" /></svg>';

// Who else reads the strips' lists: the phone's one mixed tab strip
// (mobileTabs.js) shows the terminal's and the editor's tabs together, so it
// hears every render here, with the strip it came from (`strip.paneId`, and
// its onSelect / onClose to act through). The desktop has no watchers.
const watchers = new Set();

/// Hear every strip's render: `fn(strip, tabs, activeId)`. Returns an
/// unsubscribe function.
export function watchStrips(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

export class TabStrip {
  /// `paneId` is the pane element the row is inserted into, right after its
  /// header. `mount` overrides that placement with an explicit
  /// `{ parent, before }` pair — the terminal seats its strip inside the header
  /// itself, ahead of the header's buttons, rather than on a row of its own.
  /// `onSelect` / `onClose` / `onRename` receive a tab id; `onMenu` also
  /// gets the event, so the owner can place its own menu. Owners that can't
  /// rename simply leave both off, and the tab grows no right-click.
  constructor(paneId, { onSelect, onClose, onMenu, onRename, mount }) {
    this.paneId = paneId;
    this.onSelect = onSelect;
    this.onClose = onClose;
    this.onMenu = onMenu;
    this.onRename = onRename;
    this.els = new Map(); // tab id -> { row, name, gstat, close }
    this.el = el("div", "pane-tabs");
    this.el.setAttribute("role", "tablist");
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    // Overflow: tabs are a fixed width (index.html), so a full strip scrolls
    // sideways with its scrollbar hidden. A plain mouse wheel only says "up /
    // down", so turn that into sideways travel; trackpads already send dx.
    this.el.addEventListener("scroll", () => this.shade(), { passive: true });
    this.el.addEventListener("wheel", (e) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      if (this.el.scrollWidth <= this.el.clientWidth) return;
      this.el.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
    if (typeof ResizeObserver === "function")
      new ResizeObserver(() => this.shade()).observe(this.el);
    this.activeId = null;
    const pane = document.getElementById(paneId);
    if (mount) mount.parent.insertBefore(this.el, mount.before ?? null);
    else pane.insertBefore(this.el, pane.querySelector(".pane-header").nextSibling);
  }

  /// Arrow keys walk the strip, Home/End jump to its ends, and Delete closes —
  /// the standard tablist keyboard contract. The global layer already owns the
  /// shortcuts that reach a tab without focusing the strip first (⌃⇥ to cycle,
  /// ⌘1…9 to jump, ⌘⇧W to close), so this is about operating the strip once
  /// you have tabbed into it, not the only way in.
  onKey(e) {
    // Only the row itself, never a descendant: an open rename field lives
    // inside the row, and Backspace there means "delete a character".
    const rows = [...this.el.children];
    const at = rows.indexOf(e.target);
    if (at < 0) return;
    // DOM order, not Map order — render() re-orders rows in place with
    // appendChild while `els` keeps its original insertion order, so the Map
    // is not a reliable left-to-right reading of the strip.
    const idOf = (row) => [...this.els].find(([, v]) => v.row === row)?.[0];
    const go = (i) => {
      const row = rows[(i + rows.length) % rows.length];
      const id = idOf(row);
      if (id == null) return;
      this.onSelect?.(id);
      row.focus();
    };
    const here = idOf(rows[at]);
    if (e.key === "ArrowRight") go(at + 1);
    else if (e.key === "ArrowLeft") go(at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(rows.length - 1);
    else if (e.key === "Delete" || e.key === "Backspace") {
      if (this.els.get(here)?.close.hidden) return;
      this.onClose?.(here);
    } else if (e.key === "F2" && this.onRename) this.onRename(here);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  /// Paint `tabs` with `activeId` in front. Cheap enough to call on every
  /// change — rows are reused, so only the labels and classes churn.
  render(tabs, activeId) {
    const seen = new Set();
    for (const tab of tabs) {
      seen.add(tab.id);
      let e = this.els.get(tab.id);
      if (!e) {
        e = this.make(tab.id);
        this.els.set(tab.id, e);
      }
      e.name.textContent = tab.title;
      // Compare before writing: a strip re-renders on every title tick, and
      // re-parsing an unchanged SVG would restart nothing but still churn.
      const icon = tab.icon ?? "";
      if (e.icon !== icon) {
        e.icon = icon;
        e.ic.innerHTML = icon;
        e.ic.hidden = !icon;
      }
      e.ic.style.color = tab.iconColor ?? "";
      e.row.title = tab.subtitle ?? tab.title;
      // The last message a program in the tab sent (OSC 9/777/99, terminals.js).
      if (tab.note) e.row.title += `\n${tab.note}`;
      const active = tab.id === activeId;
      e.row.classList.toggle("active", active);
      e.row.classList.toggle("dirty", !!tab.dirty);
      // Conflict outranks dirty: the file changed on disk under unsaved edits.
      e.row.classList.toggle("conflict", !!tab.conflict);
      // A shell in the tab rang (BEL) and hasn't been looked at since.
      e.row.classList.toggle("rang", !!tab.rang);
      // A program's OSC 9;4 progress (terminals.js): a spinner, a percent
      // bar along the tab's foot, or an error tint.
      const pg = tab.progress?.state;
      e.row.classList.toggle("pg-busy", pg === "indeterminate");
      e.row.classList.toggle("pg-value", pg === "value" || (pg === "error" && tab.progress.pct != null));
      e.row.classList.toggle("pg-error", pg === "error");
      e.row.style.setProperty("--pg", `${tab.progress?.pct ?? 0}%`);
      e.row.setAttribute("aria-selected", String(active));
      // Roving tabindex: the strip is one tab stop and the arrows move within
      // it, so ⇥ out of the terminal doesn't have to walk every open tab.
      e.row.tabIndex = active ? 0 : -1;
      // A tab that can't be closed keeps the button's space so the labels of
      // its neighbours stay put — it just can't be clicked.
      e.close.hidden = tab.closable === false;
      // Git badge: reuses the tree's .gstat color classes (index.html), on a
      // fixed-width span so the label/close layout never moves.
      const g = tab.gstat ?? "";
      e.gstat.textContent = g;
      e.gstat.className = g ? `tab-gstat gstat ${g.toLowerCase()}` : "tab-gstat";
      // Re-order in place, but only a row that is out of place: moving a row
      // (even onto itself) blurs whatever has focus inside it — an open
      // rename field — and a strip re-renders on every title tick.
      const at = this.el.children[seen.size - 1] ?? null;
      if (at !== e.row) this.el.insertBefore(e.row, at);
    }
    for (const [id, e] of this.els) {
      if (seen.has(id)) continue;
      e.row.remove();
      this.els.delete(id);
    }
    // One tab needs no strip; the pane header already names it.
    this.el.dataset.count = tabs.length;
    // A newly fronted tab is pulled into view; a title tick leaves the
    // scroll where the user put it.
    if (activeId !== this.activeId) {
      this.activeId = activeId;
      this.reveal(this.els.get(activeId)?.row);
    }
    this.shade();
    for (const fn of watchers) fn(this, tabs, activeId);
  }

  /// Scroll the strip just far enough that `row` is wholly visible, clear
  /// of the edge shades.
  reveal(row) {
    if (!row || this.el.scrollWidth <= this.el.clientWidth) return;
    const pad = 16; // the shade's width, so the tab doesn't sit under it
    const r = row.getBoundingClientRect(), b = this.el.getBoundingClientRect();
    const left = r.left - b.left + this.el.scrollLeft;
    const right = left + r.width;
    if (left - pad < this.el.scrollLeft) this.el.scrollLeft = Math.max(0, left - pad);
    else if (right + pad > this.el.scrollLeft + this.el.clientWidth)
      this.el.scrollLeft = right + pad - this.el.clientWidth;
  }

  /// Shade whichever edge has tabs scrolled out past it.
  shade() {
    const { scrollLeft, scrollWidth, clientWidth } = this.el;
    this.el.classList.toggle("more-left", scrollLeft > 1);
    this.el.classList.toggle("more-right", scrollLeft + clientWidth < scrollWidth - 1);
  }

  make(id) {
    const row = el("div", "pane-tab");
    row.setAttribute("role", "tab");
    row.dataset.tab = id; // what tests and the panels' drag key off
    const ic = el("span", "tab-ic");
    ic.setAttribute("aria-hidden", "true");
    ic.hidden = true;
    const name = el("span", "tab-name");
    const gstat = el("span", "tab-gstat");
    gstat.setAttribute("aria-hidden", "true"); // the row title already says it
    const close = el("button", "tab-x");
    close.innerHTML = CLOSE_SVG;
    close.title = "Close tab";
    // A tab must not contain its own tab stop — it would double the arrow
    // walk and break the roving pattern. Delete on the focused tab (and the
    // global ⌘⇧W) is the keyboard path to the same thing.
    close.tabIndex = -1;
    close.setAttribute("aria-hidden", "true");
    close.addEventListener("mousedown", (ev) => ev.stopPropagation());
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onClose?.(id);
    });
    row.append(ic, name, gstat, close);
    row.addEventListener("mousedown", () => this.onSelect?.(id));
    // Middle-click closes, the convention everywhere else tabs exist.
    row.addEventListener("auxclick", (ev) => {
      if (ev.button === 1) this.onClose?.(id);
    });
    if (this.onMenu) {
      row.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        // Right-click acts on the tab under the pointer, so bring it forward
        // first — a menu about a tab you can't see reads as a misfire.
        this.onSelect?.(id);
        this.onMenu(id, ev);
      });
      // A finger has no right button, and WKWebView doesn't turn a
      // long-press into a contextmenu: hold a tab to get the same menu.
      onLongPress(row, (at) => {
        this.onSelect?.(id);
        this.onMenu(id, at);
      });
    }
    // Double-click is where people already reach for a tab rename; the menu
    // entry is the discoverable path to the same thing.
    if (this.onRename) row.addEventListener("dblclick", () => this.onRename(id));
    return { row, ic, icon: "", name, gstat, close };
  }

  /// Swap a tab's label for a text field. `commit` gets the trimmed name;
  /// Escape, an empty name, or an unchanged one just puts the label back.
  /// A tab that closed mid-edit drops the field with its row.
  ///
  /// `value` opens the field on something other than the label (a terminal
  /// tab's prefix), and `empty` lets an emptied field commit "" — the owner's
  /// reset. Returns false when the row isn't on screen to edit (a lone tab's
  /// hidden strip), so the owner can ask some other way.
  beginRename(id, commit, { value, empty = false } = {}) {
    const e = this.els.get(id);
    if (!e || !e.name.isConnected || !e.row.getClientRects().length) return false;
    const before = value ?? e.name.textContent;
    const field = el("input", "tab-edit");
    field.value = before;
    field.spellcheck = false;
    e.name.replaceWith(field);
    field.focus();
    field.select();

    let closed = false;
    const close = (name) => {
      if (closed) return;
      closed = true;
      // render() keeps writing to the detached label, so it's already current.
      field.replaceWith(e.name);
      if (name !== null && (name || empty) && name !== before) commit(name);
    };
    // The row's own handlers would re-select the tab and steal the caret.
    field.addEventListener("mousedown", (ev) => ev.stopPropagation());
    field.addEventListener("dblclick", (ev) => ev.stopPropagation());
    field.addEventListener("blur", () => close(field.value.trim()));
    field.addEventListener("keydown", (ev) => {
      // Typing a name shouldn't reach the app's shortcuts.
      ev.stopPropagation();
      if (ev.key === "Enter") close(field.value.trim());
      else if (ev.key === "Escape") close(null);
    });
    return true;
  }
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 8; // px a finger may wander before it is a drag

/// Call `fn({ clientX, clientY })` when a touch rests on `el` for
/// LONG_PRESS_MS without moving, and swallow the click that follows it.
/// Mouse and pen are left alone: they have a right button.
export function onLongPress(el, fn) {
  let timer = 0, start = null, fired = false;
  const cancel = () => { clearTimeout(timer); timer = 0; start = null; };
  el.addEventListener("pointerdown", (e) => {
    fired = false;
    if (e.pointerType !== "touch") return;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => {
      fired = true;
      const at = { clientX: start.x, clientY: start.y };
      cancel();
      fn(at);
    }, LONG_PRESS_MS);
  });
  el.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_SLOP) cancel();
  });
  for (const t of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(t, cancel);
  el.addEventListener("click", (e) => {
    if (!fired) return;
    fired = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}
