// The diff inbox's DOM half (ui/src/diffInboxPanel.js) after the phase-4
// remount: the toggle now lives on the fleet bar, the inbox is keyed by agent
// id, and the feed is the fleet poll's per-agent `git status` rather than
// anything a transcript said. What is pinned here is exactly that seam — the
// keying, the replace-don't-accumulate feed, the prune, and what the toggle
// says — plus the status vocabulary the rows read from.
//
// bun has no DOM and no Tauri; the module touches `document` only at call
// time, so the dashboard.test.js element stub works. The two heavy graphs the
// panel reaches (the editor, the anchors) come in through its own injectable
// seams, so neither is loaded here.
import { test, expect, beforeAll, beforeEach } from "bun:test";
import { withReviewed, isReviewed, editKey } from "../src/diffInbox.js";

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
  hasAttribute(k) {
    return this.getAttribute(k) != null;
  }
  getAttribute(k) {
    if (k in this.attrs) return this.attrs[k];
    // dataset writes (housekeeping/sessionTree set `el.dataset.tip`) read
    // back through getAttribute the way real DOM syncs them.
    if (k.startsWith("data-")) return this.dataset[k.slice(5)] ?? null;
    return null;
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

let winEvents = [];
let winListeners = {};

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
let uistate;
let button;

beforeAll(async () => {
  globalThis.window ??= {};
  const w = globalThis.window;
  // tauri.js captures window.__TAURI__ once, at first import, and the suite
  // shares one module registry — so delegate at call time to whatever shim is
  // current rather than pinning one (the dashboard.test.js precedent).
  const delegInvoke = (...a) => {
    const cur = globalThis.window?.__TAURI__?.core?.invoke;
    return cur && cur !== delegInvoke ? cur(...a) : Promise.resolve();
  };
  const delegListen = (...a) => {
    const cur = globalThis.window?.__TAURI__?.event?.listen;
    return cur && cur !== delegListen ? cur(...a) : Promise.resolve(() => {});
  };
  w.__TAURI__ ??= { core: { invoke: delegInvoke }, event: { listen: delegListen } };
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
  mod = await import("../src/diffInboxPanel.js");
  uistate = await import("../src/uistate.js");
  // Nothing here clicks Open, and no workspace is active: both seams answer
  // for graphs the suite deliberately never loads.
  mod._setAnchorsForTest({ activeConn: () => null });
  mod._setEditorForTest({ openInEditor() {}, agentEdited: async () => {} });
});

beforeEach(() => {
  mod._resetForTest();
  winEvents = [];
  doc.body.childNodes = [];
  button = new FakeElement("button");
  button.hidden = true;
  const badge = new FakeElement("span");
  badge.className = "hk-count";
  badge.hidden = true;
  button.appendChild(badge);
  mod.mountDiffInbox(button);
});

// ---- fixtures ---------------------------------------------------------------

const agent = (over = {}) => ({
  id: "ag_nightly",
  label: "nightly triage",
  cwd: "/Users/u/code/term.hut",
  conn: null,
  hostKey: "local",
  ...over,
});

const entry = (path, status = "M", over = {}) => ({
  path,
  status,
  index: "",
  work: status,
  conflicted: false,
  ...over,
});

const badge = () => button.querySelector(".hk-count");
const openPanel = () => doc.body.querySelector(".dinbox");
const rows = () => doc.body.querySelectorAll(".dinbox-file");
const heads = () => doc.body.querySelectorAll(".dinbox-agent");

// ---- the status vocabulary --------------------------------------------------

test("a porcelain letter becomes the word the row shows", () => {
  expect(mod.statusWord(entry("a", "M"))).toBe("modified");
  expect(mod.statusWord(entry("a", "A"))).toBe("added");
  expect(mod.statusWord(entry("a", "D"))).toBe("deleted");
  expect(mod.statusWord(entry("a", "R"))).toBe("renamed");
  expect(mod.statusWord(entry("a", "U"))).toBe("untracked");
  // A conflict outranks its letter — it is the thing you need to know first.
  expect(mod.statusWord(entry("a", "M", { conflicted: true }))).toBe("conflicted");
  // An unknown letter is quoted rather than renamed "changed": a row that
  // guesses is worse than one that repeats git.
  expect(mod.statusWord(entry("a", "Z"))).toBe("Z");
});

// ---- the feed ---------------------------------------------------------------

test("the toggle stays hidden until an agent has uncommitted work", () => {
  expect(button.hidden).toBe(true);
  mod.noteAgentEdits(agent(), [entry("src/a.js")]);
  expect(button.hidden).toBe(false);
  expect(badge().textContent).toBe("1");
  expect(button.title).toBe(
    "Uncommitted edits — 1 file changed across nightly triage"
  );
});

test("git status paths are joined onto the agent's cwd, not the active anchor", () => {
  mod.noteAgentEdits(agent(), [entry("src/a.js"), entry("docs/b.md", "U")]);
  mod.openDiffInbox();
  // Newest first, which for one poll is git's own order reversed.
  const names = rows().map((r) => r.querySelector(".qopen-name").textContent);
  expect(names).toEqual(["b.md", "a.js"]);
  // The dir span is rendered relative to the agent's own root.
  expect(rows()[1].querySelector(".qopen-dir").textContent).toBe("src");
});

test("each poll REPLACES the agent's list — a committed file leaves the inbox", () => {
  mod.noteAgentEdits(agent(), [entry("a.js"), entry("b.js")]);
  expect(badge().textContent).toBe("2");
  mod.noteAgentEdits(agent(), [entry("b.js")]);
  expect(badge().textContent).toBe("1");
  mod.openDiffInbox();
  expect(rows().map((r) => r.querySelector(".qopen-name").textContent)).toEqual(["b.js"]);
});

test("an empty git status drops the agent's section entirely", () => {
  mod.noteAgentEdits(agent(), [entry("a.js")]);
  mod.noteAgentEdits(agent(), []);
  expect(button.hidden).toBe(true);
  mod.openDiffInbox();
  expect(openPanel().querySelector(".dinbox-empty").textContent)
    .toContain("No agent has uncommitted work right now");
});

test("an agent with no cwd is not filed under a root the inbox would guess", () => {
  mod.noteAgentEdits(agent({ cwd: "" }), [entry("a.js")]);
  mod.noteAgentEdits({ label: "no id", cwd: "/tmp" }, [entry("a.js")]);
  expect(button.hidden).toBe(true);
});

test("two agents are two sections, each labelled, and the count is the total", () => {
  mod.noteAgentEdits(agent(), [entry("a.js")]);
  mod.noteAgentEdits(
    agent({ id: "ag_docs", label: "doc sweep", cwd: "/Users/u/code/site" }),
    [entry("index.md"), entry("about.md")]
  );
  expect(badge().textContent).toBe("3");
  expect(button.title).toBe(
    "Uncommitted edits — 3 files changed across 2 agents"
  );
  mod.openDiffInbox();
  expect(heads().map((h) => h.querySelector(".dagent-name").textContent))
    .toEqual(["nightly triage", "doc sweep"]);
  expect(heads()[1].querySelector(".dagent-count").textContent).toBe("2 files changed");
  expect(rows().length).toBe(3);
});

test("an agent that leaves the fleet loses its section on the next prune", () => {
  mod.noteAgentEdits(agent(), [entry("a.js")]);
  mod.noteAgentEdits(agent({ id: "ag_docs", label: "doc sweep" }), [entry("b.js")]);
  mod.pruneAgentEdits(["ag_docs"]);
  expect(badge().textContent).toBe("1");
  mod.openDiffInbox();
  expect(heads().map((h) => h.querySelector(".dagent-name").textContent)).toEqual(["doc sweep"]);
  // Pruning to nothing puts the toggle away rather than leaving an empty one.
  mod.pruneAgentEdits([]);
  expect(button.hidden).toBe(true);
});

// ---- keying -----------------------------------------------------------------

test("review marks are keyed by agent id, so two agents never share a sign-off", () => {
  expect(uistate.getUiState().diffInbox ?? {}).toEqual({});
  const file = editKey("local", "/Users/u/code/term.hut/a.js");
  const next = withReviewed({}, "ag_nightly", file, "h1", true);
  expect(Object.keys(next)).toEqual(["ag_nightly"]);
  expect(isReviewed(next, "ag_docs", file, "h1")).toBe(false);
});

test("mounting wipes the review store rather than migrating it", () => {
  uistate.saveUiState({ diffInbox: { conv_7: { "local /a": { h1: true } } } });
  mod.mountDiffInbox(button);
  expect(uistate.getUiState().diffInbox).toEqual({});
});
