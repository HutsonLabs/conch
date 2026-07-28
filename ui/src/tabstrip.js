// The tab row every panel wears. It sits directly under the pane header — the
// header keeps its own title and controls, and the centre grip keeps its spot
// above it — and only appears once a panel holds two or more tabs: a lone tab
// is what the header already says.
//
// Tabs split the panel's width evenly (flex: 1 1 0) rather than sizing to their
// labels, so the row reads as one control and a tab never wanders under the
// grip. Owners hand over a plain list of {id, title, subtitle?, dirty?, closable?}
// and the strip diffs it against what's on screen.
import { el } from "./dom.js";

const CLOSE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
  'stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
  '<path d="M18 6l-12 12" /><path d="M6 6l12 12" /></svg>';

export class TabStrip {
  /// `paneId` is the pane element the row is inserted into, right after its
  /// header. `onSelect` / `onClose` receive a tab id.
  constructor(paneId, { onSelect, onClose }) {
    this.onSelect = onSelect;
    this.onClose = onClose;
    this.els = new Map(); // tab id -> { row, name, close }
    this.el = el("div", "pane-tabs");
    const pane = document.getElementById(paneId);
    pane.insertBefore(this.el, pane.querySelector(".pane-header").nextSibling);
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
      e.row.title = tab.subtitle ?? tab.title;
      e.row.classList.toggle("active", tab.id === activeId);
      e.row.classList.toggle("dirty", !!tab.dirty);
      // A tab that can't be closed keeps the button's space so the labels of
      // its neighbours stay put — it just can't be clicked.
      e.close.hidden = tab.closable === false;
      this.el.appendChild(e.row); // append moves an existing row — re-orders in place
    }
    for (const [id, e] of this.els) {
      if (seen.has(id)) continue;
      e.row.remove();
      this.els.delete(id);
    }
    // One tab needs no strip; the pane header already names it.
    this.el.dataset.count = tabs.length;
  }

  make(id) {
    const row = el("div", "pane-tab");
    const name = el("span", "tab-name");
    const close = el("button", "tab-x");
    close.innerHTML = CLOSE_SVG;
    close.title = "Close tab";
    close.addEventListener("mousedown", (ev) => ev.stopPropagation());
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onClose?.(id);
    });
    row.append(name, close);
    row.addEventListener("mousedown", () => this.onSelect?.(id));
    // Middle-click closes, the convention everywhere else tabs exist.
    row.addEventListener("auxclick", (ev) => {
      if (ev.button === 1) this.onClose?.(id);
    });
    return { row, name, close };
  }
}
