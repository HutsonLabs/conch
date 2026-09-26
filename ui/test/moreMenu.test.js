// The titlebar's More… menu (ui/src/moreMenu.js). It lived in dashboard.js
// while the fleet panel did; with the fleet gone (owner request 2026-09-26)
// the menu stays — it is how the panels and Settings are reached by pointer —
// and moves into a module of its own, minus its Fleet row.
//
// Pinned: the menu's sections, order and chords; that a panel row toggles
// its panel (it is drawn with a ✓, so it must be able to put the panel
// away); the checkmarks; and that the titlebar button opens and closes it.
//
// bun has no DOM and no Tauri: a FakeElement tree (the fleetPalette.test.js
// precedent) plus a window shim installed before the module graph loads.
import { test, expect, beforeAll, beforeEach } from "bun:test";
import { installDelegatingTauri } from "./support/tauriShim.js";

// ---- DOM stub ---------------------------------------------------------------

class FakeText {
  constructor(t) {
    this.text = String(t);
    this.parentNode = null;
  }
  get textContent() {
    return this.text;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this._classes = new Set();
    this.attrs = {};
    this._listeners = {};
    this._html = "";
    this.id = "";
    this.dataset = {};
    const style = { setProperty: (k, v) => { style[k] = v; } };
    this.style = style;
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
      contains: (c) => cs.has(c),
      remove: (...a) => a.forEach((c) => cs.delete(c)),
      toggle: (c, on) => {
        const want = on === undefined ? !cs.has(c) : !!on;
        want ? cs.add(c) : cs.delete(c);
      },
    };
  }
  get children() {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }
  appendChild(n) {
    if (typeof n === "string") n = new FakeText(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  append(...ns) {
    ns.forEach((n) => this.appendChild(n));
  }
  insertBefore(n, ref) {
    n.parentNode = this;
    const i = this.childNodes.indexOf(ref);
    if (i < 0) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    return n;
  }
  replaceChildren(...ns) {
    this.childNodes = [];
    this.append(...ns);
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    p.childNodes = p.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
  contains(n) {
    if (n === this) return true;
    return this.children.some((c) => c.contains(n));
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "id") this.id = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.childNodes = [];
    if (v != null && v !== "") this.appendChild(new FakeText(v));
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v) {
    this._html = String(v);
  }
  addEventListener(t, fn) {
    (this._listeners[t] ??= []).push(fn);
  }
  removeEventListener(t, fn) {
    this._listeners[t] = (this._listeners[t] ?? []).filter((f) => f !== fn);
  }
  click() {
    fire(this, "click");
  }
  focus() {}
  getBoundingClientRect() {
    return { left: 0, right: 100, top: 0, bottom: 20, width: 100, height: 20 };
  }
  matches(sel) {
    const m = sel.match(/^([a-zA-Z]*)((?:\.[\w-]+)*)$/);
    if (!m) return false;
    if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
    const classes = m[2] ? m[2].slice(1).split(".") : [];
    return classes.every((c) => this._classes.has(c));
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

const fire = (node, type, extra = {}) => {
  for (const fn of [...(node._listeners[type] ?? [])]) {
    fn({ type, target: node, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

// ---- environment, installed before the module graph loads -------------------

let winEvents = []; // CustomEvents dispatched on window
let winListeners = {}; // type -> [fn]

function findById(n, id) {
  for (const c of n.children) {
    if (c.id === id) return c;
    const hit = findById(c, id);
    if (hit) return hit;
  }
  return null;
}

const doc = {
  body: new FakeElement("body"),
  head: new FakeElement("head"),
  activeElement: null,
  createElement: (t) => new FakeElement(t),
  createTextNode: (t) => new FakeText(t),
  getElementById: (id) => findById(doc.body, id) ?? findById(doc.head, id),
  addEventListener() {},
  removeEventListener() {},
  querySelector: (sel) => doc.body.querySelector(sel),
  querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
};

let mod;

beforeAll(async () => {
  const w = installDelegatingTauri();
  w.innerWidth = 1200;
  w.addEventListener = (t, fn) => (winListeners[t] ??= []).push(fn);
  w.removeEventListener = (t, fn) => {
    winListeners[t] = (winListeners[t] ?? []).filter((f) => f !== fn);
  };
  w.dispatchEvent = (e) => {
    winEvents.push(e);
    for (const fn of [...(winListeners[e.type] ?? [])]) fn(e);
    return true;
  };
  globalThis.document = doc;
  mod = await import("../src/moreMenu.js");
});

beforeEach(() => {
  mod.closeMoreMenu();
  winEvents = [];
  doc.body.childNodes = [];
  doc.body.dataset = {};
});

const rowsOf = (menu) => menu.querySelectorAll(".pop-row");
const labelsOf = (menu) => rowsOf(menu).map((r) => r.querySelector(".lbl")?.textContent);

// ---- the model ----------------------------------------------------------------

test("the menu is two panels and the app, with their chords", () => {
  const m = mod.moreMenuModel({ terminal: true, editor: false });
  expect(m.map((s) => s.title)).toEqual(["panels", "app"]);
  expect(m[0].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Terminal", "⌘1"],
    ["Editor", "⌘2"],
  ]);
  expect(m[1].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Settings…", "⌘,"],
    ["About term.hut", null],
  ]);
  expect(m[0].items.map((i) => !!i.checked)).toEqual([true, false]);
});

test("a stored or stray fleet flag brings no Fleet row back", () => {
  // An older build's state (the body flag, a `fleet` key in a caller's
  // state) must not resurrect a row for a panel that no longer exists.
  doc.body.dataset.fleet = "on";
  doc.body.dataset.expFleet = "on";
  for (const state of [mod.panelStates(), { terminal: true, editor: true, fleet: true, fleetEnabled: true }]) {
    expect(mod.moreMenuModel(state)[0].items.map((i) => i.label)).toEqual(["Terminal", "Editor"]);
  }
});

test("panelStates reads the two panels off the body flags main.js paints", () => {
  doc.body.dataset.terminal = "on";
  doc.body.dataset.editor = "off";
  expect(mod.panelStates()).toEqual({ terminal: true, editor: false });
});

// ---- the rendered menu ----------------------------------------------------------

test("panel rows toggle their panel — a checked row can put it away", () => {
  const menu = mod.renderMoreMenu(mod.moreMenuModel({ terminal: true, editor: false }));
  expect(labelsOf(menu)).toEqual(["Terminal", "Editor", "Settings…", "About term.hut"]);
  fire(rowsOf(menu)[1], "click"); // Editor
  fire(rowsOf(menu)[0], "click"); // Terminal, the checked row
  expect(winEvents.filter((e) => e.type === "toggle-panel").map((e) => e.detail))
    .toEqual(["editor", "terminal"]);
  expect(winEvents.some((e) => e.type === "show-panel")).toBe(false);
});

test("open panels wear the checkmark", () => {
  const menu = mod.renderMoreMenu(mod.moreMenuModel({ terminal: false, editor: true }));
  expect(rowsOf(menu).map((r) => !!r.querySelector(".ck"))).toEqual([false, true, false, false]);
});

test("Settings… rides the titlebar gear, so the modal keeps one entry point", () => {
  const gear = new FakeElement("button");
  gear.setAttribute("id", "settings-btn");
  let clicked = 0;
  gear.addEventListener("click", () => clicked++);
  doc.body.appendChild(gear);
  mod.runMenuAction("settings");
  expect(clicked).toBe(1);
});

// ---- the titlebar button -------------------------------------------------------------

test("the More… button opens the menu, and a second press closes it", () => {
  const btn = new FakeElement("button");
  btn.setAttribute("id", "more-btn");
  doc.body.appendChild(btn);
  mod.initMoreMenu();
  const open = () => doc.body.querySelectorAll(".pop-row").length > 0;
  expect(open()).toBe(false);
  fire(btn, "click");
  expect(open()).toBe(true);
  expect(labelsOf(doc.body)).toEqual(["Terminal", "Editor", "Settings…", "About term.hut"]);
  fire(btn, "click");
  expect(open()).toBe(false);
});
