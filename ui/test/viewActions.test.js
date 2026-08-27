// The panel's one top row (ui/src/viewActions.js): the slot a view puts its
// own buttons in instead of growing a toolbar under the header.
//
// What matters here is the diff. A view republishes its list whenever anything
// about it changes — the canvas does it on every frame that zooms — so the
// row has to reuse the elements already on screen (a button rebuilt under the
// pointer loses the hover and the click) and rebind the handlers that came
// with the new descriptors.
//
// bun has no DOM. The module touches `document` only at call time, so the
// agentCard-style element stub works; it needs one thing the others don't —
// an appendChild that *moves* a node that already has a parent, which is what
// re-ordering in place relies on.
import { test, expect, beforeAll, beforeEach } from "bun:test";

// ---- DOM stub ---------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._classes = new Set();
    this.attrs = {};
    this._listeners = {};
    this._html = "";
    this._text = "";
    this.hidden = false;
    this.disabled = false;
    this.title = "";
    this.dataset = {};
  }
  get className() {
    return [...this._classes].join(" ");
  }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get classList() {
    const cs = this._classes;
    return {
      add: (...a) => a.forEach((c) => cs.add(c)),
      remove: (...a) => a.forEach((c) => cs.delete(c)),
      contains: (c) => cs.has(c),
      toggle: (c, on) => (on ? cs.add(c) : cs.delete(c)),
    };
  }
  appendChild(n) {
    n.remove(); // an append of a node with a parent is a move
    n.parentNode = this;
    this.children.push(n);
    return n;
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    p.children = p.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = v == null ? "" : String(v);
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v) {
    this._html = String(v);
  }
  addEventListener(type, fn) {
    (this._listeners[type] ??= []).push(fn);
  }
  click() {
    (this._listeners.click ?? []).forEach((fn) => fn({}));
  }
}

let render;

beforeAll(async () => {
  const { renderActions } = await import("../src/viewActions.js");
  // The stub is installed for the duration of the call and taken straight back
  // out again. bun runs the whole suite in one process, and a global
  // `document` that outlives this file is picked up by the next one to load
  // the CodeMirror bundle, which reads documentElement.style at import time
  // and throws — six unrelated files, one leaked global.
  render = (host, list) => {
    const prior = globalThis.document;
    globalThis.document = { createElement: (tag) => new FakeElement(tag) };
    try {
      renderActions(host, list);
    } finally {
      if (prior === undefined) delete globalThis.document;
      else globalThis.document = prior;
    }
  };
});

let host;
beforeEach(() => {
  host = new FakeElement("span");
});

const ids = () => host.children.map((e) => e.getAttribute("aria-label") ?? e.textContent);

// ---- the row ----------------------------------------------------------------

test("an icon button is named for the screen reader and for the pointer", () => {
  render(host, [{ id: "fit", icon: "fit", title: "Fit the diagram to the pane", run() {} }]);
  const [b] = host.children;
  expect(b.tagName).toBe("BUTTON");
  expect(b.title).toBe("Fit the diagram to the pane");
  expect(b.getAttribute("aria-label")).toBe("Fit the diagram to the pane");
  expect(b.innerHTML).toStartWith("<svg");
  expect(b.className).toContain("pane-btn");
});

test("a label button falls back to its label as its name", () => {
  render(host, [{ id: "one", label: "1:1", run() {} }]);
  const [b] = host.children;
  expect(b.textContent).toBe("1:1");
  expect(b.getAttribute("aria-label")).toBe("1:1");
  expect(b.className).toContain("view-act-text");
});

test("an empty list takes the row out of the layout", () => {
  render(host, [{ id: "fit", icon: "fit", run() {} }]);
  expect(host.hidden).toBe(false);
  render(host, []);
  expect(host.children).toHaveLength(0);
  expect(host.hidden).toBe(true);
});

test("republishing reuses the elements and re-orders them in place", () => {
  render(host, [
    { id: "a", label: "a", run() {} },
    { id: "b", label: "b", run() {} },
  ]);
  const [a, b] = host.children;
  render(host, [
    { id: "b", label: "b", run() {} },
    { id: "a", label: "a", run() {} },
  ]);
  expect(host.children).toHaveLength(2);
  expect(host.children[0]).toBe(b);
  expect(host.children[1]).toBe(a);
});

test("an id that stops being published leaves the row", () => {
  render(host, [
    { id: "a", label: "a", run() {} },
    { id: "b", label: "b", run() {} },
  ]);
  render(host, [{ id: "a", label: "a", run() {} }]);
  expect(ids()).toEqual(["a"]);
});

test("a click runs the descriptor published last, not the one that built it", () => {
  const calls = [];
  render(host, [{ id: "save", icon: "save", title: "Save now", run: () => calls.push("first") }]);
  const [b] = host.children;
  render(host, [{ id: "save", icon: "save", title: "Saved", run: () => calls.push("second") }]);
  b.click();
  expect(calls).toEqual(["second"]);
  // One element, one listener: a republish must not double-fire.
  expect(b._listeners.click).toHaveLength(1);
});

test("a toggle says which way it is pressed", () => {
  render(host, [{ id: "s", icon: "scripts", title: "Run scripts", run() {}, toggle: true, on: false }]);
  const [b] = host.children;
  expect(b.getAttribute("aria-pressed")).toBe("false");
  expect(b.classList.contains("on")).toBe(false);
  render(host, [{ id: "s", icon: "scripts", title: "Stop scripts", run() {}, toggle: true, on: true }]);
  expect(b.getAttribute("aria-pressed")).toBe("true");
  expect(b.classList.contains("on")).toBe(true);
});

test("a disabled action stays in the row, dimmed", () => {
  render(host, [{ id: "save", icon: "save", title: "Saved", run() {}, disabled: true }]);
  expect(host.children[0].disabled).toBe(true);
  render(host, [{ id: "save", icon: "save", title: "Save now", run() {}, disabled: false }]);
  expect(host.children[0].disabled).toBe(false);
});

test("a status is a readout, not a button, and wears its tone", () => {
  render(host, [
    { id: "zoom", kind: "status", text: "140%" },
    { id: "err", kind: "status", text: "save failed", tone: "err" },
  ]);
  const [zoom, err] = host.children;
  expect(zoom.tagName).toBe("SPAN");
  expect(zoom.textContent).toBe("140%");
  expect(zoom.className).toBe("view-status");
  expect(err.className).toBe("view-status err");
});

test("the icon is only re-parsed when it changes", () => {
  render(host, [{ id: "z", icon: "zoomIn", title: "Zoom in", run() {} }]);
  const [b] = host.children;
  const first = b.innerHTML;
  render(host, [{ id: "z", icon: "zoomIn", title: "Zoom in more", run() {} }]);
  expect(b.innerHTML).toBe(first);
  render(host, [{ id: "z", icon: "zoomOut", title: "Zoom out", run() {} }]);
  expect(b.innerHTML).not.toBe(first);
});

test("a descriptor with no id has nothing to diff against and is skipped", () => {
  render(host, [{ icon: "fit", title: "Fit", run() {} }, { id: "a", label: "a", run() {} }]);
  expect(ids()).toEqual(["a"]);
});

test("a missing host is not an error — the pane may not be built yet", () => {
  expect(() => render(null, [{ id: "a", label: "a", run() {} }])).not.toThrow();
});
