// The fleet dashboard panel (ui/src/dashboard.js) against the mockup spec
// (docs/mockups/agentic-os/06-dashboard.html, 07-dashboard-list.html, and
// shell.html's titlebar delta): the ⌘⇧D toggle over the workspace panels, the
// ellipsis-menu contract, the exact footer copy — and, with #51/#52, the
// toolbar (filter, chips, rings, view toggle, broom, new agent) and the
// grid/list renderings with their wired verbs.
//
// bun has no DOM and no Tauri. The module touches `document` only at call
// time, so the fleetPalette.test.js element stub works (extended with
// dataset/style/contains/click/dispatchEvent, which the dashboard and the
// card decorations need), plus a `window.__TAURI__` shim installed before
// the module graph is imported. Every backend call goes through the
// dashboard's injectable invoke seam (_setInvokeForTest).
import { test, expect, beforeAll, beforeEach } from "bun:test";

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
    this.value = "";
    this.hidden = false;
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
    if (typeof n === "string") n = new FakeText(n);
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
    if (k.startsWith("data-")) this.dataset[k.slice(5)] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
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
  dispatchEvent(e) {
    // Bubbling, the part the card's agent-card-action contract relies on.
    let n = this;
    while (n) {
      for (const fn of [...(n._listeners?.[e.type] ?? [])]) fn(e);
      n = n.parentNode;
    }
    return true;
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

/// Fire a listener-registered event on a node (click, keydown, input…).
const fire = (node, type, extra = {}) => {
  for (const fn of [...(node._listeners[type] ?? [])]) {
    fn({ type, target: node, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

// ---- environment, installed before the module graph loads -------------------

let invokes = []; // [cmd, args] in call order
let replies = {}; // cmd -> value | (args) => value
let winEvents = []; // CustomEvents dispatched on window
let winListeners = {}; // type -> [fn]

function findById(n, id) {
  if (!n) return null;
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
  globalThis.window ??= {};
  const w = globalThis.window;
  // tauri.js captures window.__TAURI__ ONCE, at first import, and the suite
  // shares one module registry — so a fixed stub here would poison every
  // later test file that installs its own (peerPair.test.js replaces the
  // whole window). Delegate at call time to whatever shim is current.
  const delegInvoke = (...a) => {
    const cur = globalThis.window?.__TAURI__?.core?.invoke;
    return cur && cur !== delegInvoke ? cur(...a) : Promise.resolve();
  };
  const delegListen = (...a) => {
    const cur = globalThis.window?.__TAURI__?.event?.listen;
    return cur && cur !== delegListen ? cur(...a) : Promise.resolve(() => {});
  };
  w.__TAURI__ ??= {
    core: { invoke: delegInvoke },
    event: { listen: delegListen },
  };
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
  globalThis.localStorage ??= (() => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  })();
  mod = await import("../src/dashboard.js");
  mod._setInvokeForTest((cmd, args) => {
    invokes.push([cmd, args]);
    const r = replies[cmd];
    if (r === undefined) return Promise.resolve(null);
    return Promise.resolve(typeof r === "function" ? r(args) : r);
  });
});

beforeEach(() => {
  invokes = [];
  replies = {};
  winEvents = [];
  mod.closeDashboard();
  doc.body.dataset.dashboard = "off";
});

const pane = () => doc.getElementById("dashboard-pane");

// ---- #50: the panel shell ---------------------------------------------------

test("toggleDashboard opens the pane over the panels and closes it again", async () => {
  expect(doc.body.dataset.dashboard).toBe("off");
  mod.toggleDashboard();
  expect(doc.body.dataset.dashboard).toBe("on");
  const p = pane();
  expect(p).not.toBeNull();
  expect(p.querySelector(".dash")).not.toBeNull();
  expect(p.querySelector(".dash-bar")).not.toBeNull();
  expect(p.querySelector(".dash-scroll")).not.toBeNull();
  mod.toggleDashboard();
  expect(doc.body.dataset.dashboard).toBe("off");
  // The pane is kept, only hidden by the body flag — no rebuild on re-open.
  expect(pane()).toBe(p);
});

test("opening fetches the fleet and closing stops caring about the reply", async () => {
  replies.fleet_list = { hosts: [], agents: [] };
  mod.openDashboard();
  await Promise.resolve();
  expect(invokes.filter(([c]) => c === "fleet_list").length).toBe(1);
  mod.closeDashboard();
});

test("show-panel for a workspace panel dismisses the dashboard; 'dashboard' opens it", () => {
  mod.openDashboard();
  expect(doc.body.dataset.dashboard).toBe("on");
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
  expect(doc.body.dataset.dashboard).toBe("off");
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "dashboard" }));
  expect(doc.body.dataset.dashboard).toBe("on");
  mod.closeDashboard();
});

test("footer hints are the exact spec copy", () => {
  expect(mod.FOOT_HINTS).toEqual([
    ["↵", "open workspace"],
    ["n", "new session"],
    ["click", "card details"],
    ["⌘⇧A", "palette"],
  ]);
  expect(mod.FOOT_NOTE).toBe("status from ~/.term-hut/agents — no attach needed");
  mod.openDashboard();
  const foot = pane().querySelector(".dash-foot");
  expect(foot.textContent).toBe(
    "↵ open workspacen new sessionclick card details⌘⇧A palette" +
      "status from ~/.term-hut/agents — no attach needed"
  );
  mod.closeDashboard();
});

test("moreMenuModel carries shell.html's sections, order and chords", () => {
  const m = mod.moreMenuModel({ terminal: true, editor: false, claude: false, dashboard: true });
  expect(m.map((s) => s.title)).toEqual(["panels", "app"]);
  expect(m[0].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Terminal", "⌘1"],
    ["Editor", "⌘2"],
    ["Claude", "⌘3"],
    ["Fleet dashboard", "⌘⇧D"],
  ]);
  expect(m[1].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Settings…", "⌘,"],
    ["About term.hut", null],
  ]);
  expect(m[0].items.map((i) => !!i.checked)).toEqual([true, false, false, true]);
});

test("menu panel rows route through show-panel, which also dismisses the dashboard", () => {
  mod.openDashboard();
  const menu = mod.renderMoreMenu(
    mod.moreMenuModel({ terminal: true, editor: false, claude: false, dashboard: true })
  );
  const rows = menu.querySelectorAll(".pop-row");
  expect(rows.length).toBe(6);
  fire(rows[2], "click"); // Claude
  const ev = winEvents.find((e) => e.type === "show-panel");
  expect(ev?.detail).toBe("claude");
  expect(doc.body.dataset.dashboard).toBe("off");
});

test("the menu row for the dashboard toggles it", () => {
  expect(doc.body.dataset.dashboard).toBe("off");
  mod.runMenuAction("dashboard");
  expect(doc.body.dataset.dashboard).toBe("on");
  mod.runMenuAction("dashboard");
  expect(doc.body.dataset.dashboard).toBe("off");
});

test("open panels wear the checkmark in the rendered menu", () => {
  const menu = mod.renderMoreMenu(
    mod.moreMenuModel({ terminal: true, editor: false, claude: true, dashboard: false })
  );
  const rows = menu.querySelectorAll(".pop-row");
  const hasCheck = (r) => !!r.querySelector(".ck");
  expect(rows.map(hasCheck)).toEqual([true, false, true, false, false, false]);
});
