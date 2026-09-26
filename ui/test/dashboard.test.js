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

let invokes = []; // [cmd, args] in call order
let replies = {}; // cmd -> value | (args) => value
let confirms = []; // the confirm-modal options each destructive verb raised
let confirmAnswer = true; // what the stubbed modal answers
let winEvents = []; // CustomEvents dispatched on window
let anchored = []; // repos "open in terminal" pointed the app at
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
  // later test file that installs its own (some replace the whole window).
  // Delegate at call time to whatever shim is current.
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
    return !e.defaultPrevented;
  };
  globalThis.document = doc;
  globalThis.requestAnimationFrame ??= (fn) => fn();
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

beforeEach(async () => {
  invokes = [];
  replies = {};
  confirms = [];
  mod._setConfirmForTest((o) => {
    confirms.push(o);
    return Promise.resolve(confirmAnswer);
  });
  confirmAnswer = true;
  winEvents = [];
  // Stubbed for every test, not just the ones that assert it: the real one
  // mutates anchors.js module state, and bun shares one module registry
  // across files — a stray anchor here surfaces as a phantom recent pill in
  // newAgent.test.js.
  anchored = [];
  mod._setAnchorRepoForTest(async (dir) => void anchored.push(dir));
  closeFleet();
  mod._resetForTest();
});

/// The fleet is an ordinary panel now: main.js paints the body flag and
/// dashboard.js follows it. These do main.js's half, so the tests drive the
/// panel the same way the app does.
function openFleet() {
  doc.body.dataset.fleet = "on";
  mod.syncFleetPanel();
}
function closeFleet() {
  doc.body.dataset.fleet = "off";
  mod.syncFleetPanel();
}

const pane = () => doc.getElementById("fleet-pane");

/// Let a chain of awaits inside the module settle.
const settle = async (n = 20) => {
  for (; n--; ) await Promise.resolve();
};

// ---- fixtures ---------------------------------------------------------------

const NOW = Math.floor(Date.now() / 1000);

/// One fleet_list agent entry, local unless overridden.
function ag(id, state, over = {}) {
  return {
    id,
    state,
    live: state !== "exited",
    mtime: NOW - 120,
    host: "this mac",
    hostKind: "local",
    hostKey: "local",
    conn: null,
    stale: false,
    processGone: state === "exited",
    lastHeartbeat: NOW - 300,
    stateDetail: null,
    ...over,
    meta: {
      agent_id: id,
      label: id,
      cwd: `/Users/u/code/${id}`,
      model: "fable-5",
      permission_mode: "acceptEdits",
      ...(over.meta ?? {}),
    },
  };
}

/// The mockup's seven: 2 waiting, 2 working, 1 finished, 1 error, 1 exited.
function sevenAgents() {
  return [
    ag("ag_perm", "waiting-on-you", {
      mtime: NOW - 38 * 60,
      stateDetail: { reason: "permission", tool: "Bash", command: "cargo sqlx migrate run" },
    }),
    ag("ag_q", "waiting-on-you", {
      mtime: NOW - 4 * 60,
      host: "remote deck.local",
      hostKind: "ssh",
      hostKey: "ssh:@deck.local:0",
      conn: { host: "deck.local", user: null, port: null },
      stateDetail: { reason: "question", question: "Rotate the prod-shaped fixtures too?" },
    }),
    ag("ag_notes", "working", { mtime: NOW - 2 * 60 }),
    ag("ag_bench", "working", {
      mtime: NOW - 22 * 60,
      host: "remote gpu-box",
      hostKind: "ssh",
      hostKey: "ssh:@gpu-box:0",
      conn: { host: "gpu-box", user: null, port: null },
    }),
    ag("ag_eval", "error", {
      mtime: NOW - 3700,
      stateDetail: { message: "CUDA error: out of memory" },
    }),
    ag("ag_triage", "finished", {
      mtime: NOW - 7200,
      stateDetail: { summary: "Deduped the overnight crash reports into 3 findings." },
    }),
    ag("ag_docs", "exited", {
      mtime: NOW - 2 * 86400,
      stateDetail: { note: "process gone — transcript kept" },
    }),
  ];
}

// ---- #50: the panel shell ---------------------------------------------------

test("the panel becoming visible builds the pane once and keeps it", () => {
  expect(doc.body.dataset.fleet).toBe("off");
  openFleet();
  const p = pane();
  expect(p).not.toBeNull();
  expect(p.querySelector(".dash")).not.toBeNull();
  expect(p.querySelector(".dash-bar")).not.toBeNull();
  expect(p.querySelector(".dash-scroll")).not.toBeNull();
  closeFleet();
  // The pane is kept, only hidden by the body flag — no rebuild on re-open.
  openFleet();
  expect(pane()).toBe(p);
  closeFleet();
});

test("⌘⇧D and the titlebar button ask main.js for the panel, they don't paint it", () => {
  // The alias owns no flag of its own: it dispatches, and main.js decides —
  // including the refusal to close the last open panel.
  winEvents = [];
  mod.toggleDashboard();
  expect(winEvents.map((e) => [e.type, e.detail])).toEqual([["toggle-panel", "fleet"]]);
  expect(doc.body.dataset.fleet).toBe("off");
});

test("a panel-visibility event for the fleet starts and stops the poll", async () => {
  replies.fleet_list = { hosts: [], agents: [] };
  doc.body.dataset.fleet = "on";
  window.dispatchEvent(new CustomEvent("panel-visibility", { detail: { name: "fleet", on: true } }));
  await settle();
  expect(invokes.filter(([c]) => c === "fleet_list").length).toBe(1);
  // Another panel's visibility is none of this module's business.
  invokes = [];
  window.dispatchEvent(new CustomEvent("panel-visibility", { detail: { name: "editor", on: false } }));
  await settle();
  expect(invokes.length).toBe(0);
  closeFleet();
});

test("opening fetches the fleet and closing stops caring about the reply", async () => {
  replies.fleet_list = { hosts: [], agents: [] };
  openFleet();
  await Promise.resolve();
  expect(invokes.filter(([c]) => c === "fleet_list").length).toBe(1);
  closeFleet();
});

test("another panel coming forward leaves the fleet alone", () => {
  // It used to be a cover, so every show-panel dismissed it. It is a peer of
  // those panels now: opening the editor beside it changes nothing here.
  openFleet();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  expect(doc.body.dataset.fleet).toBe("on");
  closeFleet();
});

test("footer hints are the exact spec copy", () => {
  expect(mod.FOOT_HINTS).toEqual([
    ["↵", "open project"],
    ["n", "new session"],
    ["click", "card details"],
    ["⌘⇧A", "palette"],
  ]);
  expect(mod.FOOT_NOTE).toBe("status from ~/.term-hut/agents — no attach needed");
  openFleet();
  const foot = pane().querySelector(".dash-foot");
  expect(foot.textContent).toBe(
    "↵ open projectn new sessionclick card details⌘⇧A palette" +
      "status from ~/.term-hut/agents — no attach needed"
  );
  closeFleet();
});

test("moreMenuModel carries shell.html's sections, order and chords", () => {
  const m = mod.moreMenuModel({ terminal: true, editor: false, fleet: true });
  expect(m.map((s) => s.title)).toEqual(["panels", "app"]);
  // Three panel rows, not four: the fleet is a panel now, so a separate
  // "Fleet dashboard" row would list the same thing twice.
  expect(m[0].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Terminal", "⌘1"],
    ["Editor", "⌘2"],
    ["Fleet", "⌘3"],
  ]);
  expect(m[1].items.map((i) => [i.label, i.kbd ?? null])).toEqual([
    ["Settings…", "⌘,"],
    ["About term.hut", null],
  ]);
  expect(m[0].items.map((i) => !!i.checked)).toEqual([true, false, true]);
});

test("menu panel rows toggle the panel, the fleet's row included", () => {
  // Drawn with a ✓ when the panel is open, so the row has to be able to put it
  // away again — "toggle-panel", not the open-only "show-panel".
  const menu = mod.renderMoreMenu(mod.moreMenuModel({ terminal: true, editor: false, fleet: false }));
  const rows = menu.querySelectorAll(".pop-row");
  expect(rows.length).toBe(5);
  fire(rows[2], "click"); // Fleet
  expect(winEvents.find((e) => e.type === "toggle-panel")?.detail).toBe("fleet");
  fire(rows[0], "click"); // Terminal, which is the checked row
  expect(winEvents.filter((e) => e.type === "toggle-panel").map((e) => e.detail))
    .toEqual(["fleet", "terminal"]);
  expect(winEvents.some((e) => e.type === "show-panel")).toBe(false);
});

test("the fleet row leaves the menu when its experiment is off", () => {
  // Settings ▸ Experiments ▸ Fleet dashboard, off. ⌘3 is inert in that state
  // (main.js paintPanel refuses the panel), so a row that stayed would be the
  // menu offering something the app declines to do.
  const off = mod.moreMenuModel({ terminal: true, editor: true, fleet: false, fleetEnabled: false });
  expect(off[0].items.map((i) => i.label)).toEqual(["Terminal", "Editor"]);
  // The app section is untouched — the experiment gates one panel, not the menu.
  expect(off[1].items.map((i) => i.label)).toEqual(["Settings…", "About term.hut"]);
  // Explicitly on, and absent (a caller with its own state, or no body flags),
  // both keep the row: only a definite "off" removes it.
  for (const state of [{ fleetEnabled: true }, {}]) {
    expect(mod.moreMenuModel(state)[0].items.map((i) => i.label))
      .toEqual(["Terminal", "Editor", "Fleet"]);
  }
});

test("panelStates reads the fleet experiment off the body flag main.js paints", () => {
  document.body.dataset.expFleet = "off";
  expect(mod.panelStates().fleetEnabled).toBe(false);
  document.body.dataset.expFleet = "on";
  expect(mod.panelStates().fleetEnabled).toBe(true);
  delete document.body.dataset.expFleet;
  expect(mod.panelStates().fleetEnabled).toBe(true); // absent means on
});

test("open panels wear the checkmark in the rendered menu", () => {
  const menu = mod.renderMoreMenu(mod.moreMenuModel({ terminal: true, editor: false, fleet: true }));
  const rows = menu.querySelectorAll(".pop-row");
  const hasCheck = (r) => !!r.querySelector(".ck");
  expect(rows.map(hasCheck)).toEqual([true, false, true, false, false]);
});

// ---- #51: the toolbar -------------------------------------------------------

test("the filter field wears the exact placeholder", async () => {
  expect(mod.FILTER_PLACEHOLDER).toBe("filter — label, cwd, host");
  openFleet();
  const input = pane().querySelector(".df-input");
  expect(input.getAttribute("placeholder")).toBe("filter — label, cwd, host");
  closeFleet();
});

test("chipModel counts the live fleet", () => {
  const chips = mod.chipModel(sevenAgents(), new Set(["ag_triage"]));
  expect(chips.map((c) => [c.id, c.label, c.count])).toEqual([
    ["all", "all", 7],
    ["needs", "needs you", 2],
    ["working", "working", 2],
    ["finished", "finished", 1],
    ["uncommitted", "uncommitted", 1],
  ]);
});

test("chips render live counts; zero-count chips wear the bare label", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle();
  const chips = pane().querySelectorAll(".fchip");
  expect(chips.map((c) => c.textContent)).toEqual([
    "all 7",
    "needs you 2",
    "working 2",
    "finished 1",
    "uncommitted", // no dirty worktrees — label only, like 09's `needs you`
  ]);
  expect(chips[0].classList.contains("active")).toBe(true);
  closeFleet();
});

test("clicking a chip filters; re-clicking it returns to all", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle();
  const working = pane().querySelectorAll(".fchip")[2];
  fire(working, "click");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_notes", "ag_bench"]);
  fire(pane().querySelectorAll(".fchip")[2], "click");
  expect(mod.visibleAgents().length).toBe(7);
  closeFleet();
});

test("typing in the filter narrows over label, cwd and host", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle();
  const input = pane().querySelector(".df-input");
  input.value = "gpu-box";
  fire(input, "input");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_bench"]);
  input.value = "code/ag_notes";
  fire(input, "input");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_notes"]);
  closeFleet();
});

test("the uncommitted chip is fed by housekeeping's dirty detection", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_footprint = (args) =>
    args.cwd === "/Users/u/code/ag_triage"
      ? { worktree: { repo: "/Users/u/code", name: "t", path: args.cwd }, exists: true,
          dirty: true, added: 102, deleted: 38 }
      : { worktree: null, exists: false, dirty: false, added: 0, deleted: 0 };
  openFleet();
  await settle();
  const chips = pane().querySelectorAll(".fchip");
  expect(chips[4].textContent).toBe("uncommitted 1");
  fire(chips[4], "click");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_triage"]);
  closeFleet();
});

test("the diff inbox is fed one git status per repo, and counts every file", async () => {
  // Two agents in one worktree and one in another: the feed is keyed on the
  // directory, so the shared repo is read once and both agents are told.
  replies.fleet_list = {
    hosts: [],
    agents: [
      ag("ag_a", "working", { meta: { cwd: "/Users/u/code/shared" } }),
      ag("ag_b", "working", { meta: { cwd: "/Users/u/code/shared" } }),
      ag("ag_c", "working", { meta: { cwd: "/Users/u/code/solo" } }),
    ],
  };
  replies.git_changed_files = (args) =>
    args.path === "/Users/u/code/shared"
      ? [{ path: "src/a.rs", status: "M", conflicted: false }]
      : [];
  openFleet();
  await settle(60);
  const reads = invokes.filter(([c]) => c === "git_changed_files").map(([, a]) => a.path);
  expect(reads).toEqual(["/Users/u/code/shared", "/Users/u/code/solo"]);
  // One file each for the two agents sharing the repo; the third has none.
  // Two toolbar badges wear .hk-count — the broom's, then the inbox's.
  const inbox = pane().querySelectorAll(".hk-count").at(-1);
  expect(inbox.hidden).toBe(false);
  expect(inbox.textContent).toBe("2");
  // A second tick inside the cache window re-reads nothing.
  invokes.length = 0;
  await mod.refreshDashboard();
  await settle(60);
  expect(invokes.filter(([c]) => c === "git_changed_files")).toEqual([]);
  closeFleet();
});

test("grid/list choice persists across restarts via the ui-state blob", async () => {
  expect(mod.viewPref({})).toBe("grid");
  expect(mod.viewPref({ dashView: "list" })).toBe("list");
  openFleet();
  const [gridBtn, listBtn] = pane().querySelectorAll(".dtool");
  expect(gridBtn.classList.contains("active")).toBe(true);
  fire(listBtn, "click");
  const { getUiState } = await import("../src/uistate.js");
  expect(getUiState().dashView).toBe("list");
  expect(mod.currentView()).toBe("list");
  expect(listBtn.classList.contains("active")).toBe(true);
  expect(gridBtn.classList.contains("active")).toBe(false);
  fire(gridBtn, "click");
  expect(getUiState().dashView).toBe("grid");
  closeFleet();
});

test("account rings carry usage.js's window data in their tooltips", async () => {
  const soon = new Date(Date.now() + 72 * 60000).toISOString();
  const thu = new Date(Date.now() + 60 * 3600 * 1000);
  replies.usage_fetch = {
    fiveHour: { percent: 34, resetsAt: soon },
    week: { percent: 72, resetsAt: thu.toISOString() },
  };
  replies.fleet_list = { hosts: [], agents: [] };
  openFleet();
  await settle();
  const ms = pane().querySelector(".dash-right").querySelectorAll(".m");
  expect(ms[0].getAttribute("data-tip")).toBe("account 5h window · 34% · resets 1h 12m");
  expect(ms[1].getAttribute("data-tip")).toContain("account weekly · 72% · resets ");
  expect(ms[0].querySelector(".ring").style["--p"]).toBe("34");
  closeFleet();
});

test("fmtReset speaks the mockup's three shapes", () => {
  const now = new Date(2026, 7, 17, 12, 0).getTime(); // a Monday
  const at = (d) => d.toISOString();
  expect(mod.fmtReset(null)).toBe(null);
  expect(mod.fmtReset(at(new Date(2026, 7, 17, 11, 0)), now)).toBe("now");
  expect(mod.fmtReset(at(new Date(2026, 7, 17, 12, 34)), now)).toBe("34m");
  expect(mod.fmtReset(at(new Date(2026, 7, 17, 14, 0)), now)).toBe("2h");
  expect(mod.fmtReset(at(new Date(2026, 7, 17, 13, 12)), now)).toBe("1h 12m");
  expect(mod.fmtReset(at(new Date(2026, 7, 20, 9, 0)), now)).toBe("Thu 9am");
  expect(mod.accountTip("5h", null)).toBe("account 5h window · no data");
  expect(mod.accountTip("wk", { percent: 72 })).toBe("account weekly · 72%");
});

test("new agent dispatches the E10 contract and says so while nothing listens", async () => {
  openFleet();
  const newBtn = pane().querySelector(".dash-new");
  fire(newBtn, "click");
  const ev = winEvents.find((e) => e.type === "new-agent-open");
  expect(ev).toBeDefined();
  expect(doc.body.querySelector(".toast")?.textContent).toBe(mod.NEW_AGENT_TOAST);
  doc.body.querySelectorAll(".toast").forEach((t) => t.remove());
  // Once a listener claims the event (E10's dialog), the toast stands down.
  const claim = (e) => e.preventDefault();
  winListeners["new-agent-open"] = [claim];
  fire(newBtn, "click");
  expect(doc.body.querySelector(".toast")).toBeNull();
  delete winListeners["new-agent-open"];
  closeFleet();
});

const LEFTOVERS = [
  { kind: "wt", repo: "/Users/u/code/app", host: null, name: "e9", branch: "e9",
    path: "/Users/u/code/app/.claude/worktrees/e9", dirty: false, added: 0, deleted: 0,
    merged: true, ahead: 0, ageDays: 3, safe: true },
  { kind: "wt", repo: "/Users/u/code/app", host: null, name: "wip", branch: "wip",
    path: "/Users/u/code/app/.claude/worktrees/wip", dirty: true, added: 12, deleted: 3,
    merged: false, ahead: 1, ageDays: 1, safe: false },
];

test("the broom wears the leftover count and opens the drawer", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = { rows: LEFTOVERS.map((r) => ({ ...r })) };
  openFleet();
  await settle(40);
  const broom = pane().querySelectorAll(".dtool")[2];
  expect(broom.querySelector(".hk-count").textContent).toBe("2");
  expect(broom.getAttribute("title")).toBe(
    "Housekeeping — 2 leftovers, 1 with uncommitted changes"
  );
  fire(broom, "click");
  await settle(40);
  const drawer = pane().querySelector(".hk");
  expect(drawer).not.toBeNull();
  // safe rows pre-checked, dirty never — housekeeping.js's rule, live here
  expect(drawer.querySelector(".hk-clean").textContent).toBe("remove 1 safe");
  closeFleet();
});

test("an empty sweep says what it swept, and a failed repo is never silent", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = {
    rows: [],
    errors: [{ repo: "/Users/u/code/app", host: null, error: "not a git repository" }],
  };
  openFleet();
  await settle(40);
  const broom = pane().querySelectorAll(".dtool")[2];
  expect(broom.querySelector(".hk-count").hidden).toBe(true);
  fire(broom, "click");
  await settle(40);
  const drawer = pane().querySelector(".hk");
  // seven agents in seven cwds across the fixture's three hosts
  const empty = drawer.querySelector(".hk-empty");
  expect(empty.querySelector(".t").textContent).toBe(
    "swept 7 repos on 3 hosts · no leftover worktrees or agent branches"
  );
  expect(empty.querySelector(".s").textContent).toContain(".claude/worktrees/");
  expect(drawer.querySelector(".hk-err").querySelector(".meta").textContent)
    .toBe("not a git repository");
  closeFleet();
});

test("a sweep that threw outright reports every repo it could not read", async () => {
  // The call itself failing is not "nothing to clean": it failed for all seven
  // targets, so there are seven error rows and the empty state says the sweep
  // could not run rather than blessing it.
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = () => Promise.reject(new Error("ssh: connection refused"));
  openFleet();
  await settle(40);
  fire(pane().querySelectorAll(".dtool")[2], "click");
  await settle(40);
  const drawer = pane().querySelector(".hk");
  expect(drawer.querySelector(".hk-empty").querySelector(".t").textContent).toBe(
    "could not sweep 7 repos on 3 hosts · this is not a clean bill of health"
  );
  const errs = drawer.querySelectorAll(".hk-err");
  expect(errs.length).toBe(7);
  // Every row names a real subject — an empty span was the old symptom.
  for (const e of errs) expect(e.querySelector(".what").textContent.trim().length).toBeGreaterThan(0);
  closeFleet();
});

test("the sweep excludes the worktrees of agents that are still alive", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = { rows: [], errors: [] };
  openFleet();
  await settle(40);
  const scan = invokes.find(([c]) => c === "housekeep_scan");
  // Keyed by host ("" = local), so an exclusion can only suppress a leftover
  // on the machine the live agent is actually running on.
  const local = scan[1].excludePaths[""] ?? [];
  // the exited one's tree is fair game; every live agent's is its workspace
  expect(local).not.toContain("/Users/u/code/ag_gone");
  expect(local).toContain("/Users/u/code/ag_triage");
  closeFleet();
});

test("a live agent on one host can't hide a leftover at the same path on another", () => {
  // Same person, same layout, two machines: the paths are identical and a flat
  // list handed to every target would over-exclude across the pair.
  const by = mod.livePathsByHost([
    { id: "a", meta: { cwd: "/Users/u/code/x/.claude/worktrees/fix" } },
    { id: "b", host: "deck.local", meta: { cwd: "/Users/u/code/x/.claude/worktrees/fix" } },
    { id: "c", processGone: true, meta: { cwd: "/Users/u/code/dead" } },
    { id: "d", stale: true, host: "deck.local", meta: { cwd: "/Users/u/code/stale" } },
  ]);
  expect(by).toEqual({
    "": ["/Users/u/code/x/.claude/worktrees/fix"],
    "deck.local": ["/Users/u/code/x/.claude/worktrees/fix"],
  });
});

test("remove-safe routes the checked rows through housekeep_remove and rescans", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = { rows: LEFTOVERS.map((r) => ({ ...r })) };
  replies.housekeep_remove = (args) => args.items.map((i) => ({ ...i, ok: true }));
  openFleet();
  await settle(40);
  fire(pane().querySelectorAll(".dtool")[2], "click");
  await settle(40);
  fire(pane().querySelector(".hk-clean"), "click");
  await settle(60);
  const rm = invokes.find(([c]) => c === "housekeep_remove");
  expect(rm).toBeDefined();
  expect(rm[1].items).toEqual([
    { kind: "wt", repo: "/Users/u/code/app", path: "/Users/u/code/app/.claude/worktrees/e9",
      branch: "e9", conn: null },
  ]);
  expect(invokes.filter(([c]) => c === "housekeep_scan").length).toBeGreaterThanOrEqual(2);
  closeFleet();
});

test("scanTargets sweeps one target per host+repo and skips stale hosts", () => {
  const agents = [
    ag("ag_a", "working", { meta: { cwd: "/r/app/.claude/worktrees/x" } }),
    ag("ag_b", "working", { meta: { cwd: "/r/app/.claude/worktrees/y" } }),
    ag("ag_c", "working", {
      host: "remote deck.local", hostKind: "ssh", hostKey: "ssh:@deck.local:0",
      conn: { host: "deck.local" }, meta: { cwd: "/r/app" },
    }),
    ag("ag_e", "working", { stale: true, meta: { cwd: "/r/stale" } }),
  ];
  const fp = (a) =>
    a.meta.cwd.includes("/.claude/worktrees/")
      ? { worktree: { repo: "/r/app", name: "x", path: a.meta.cwd } }
      : null;
  expect(mod.scanTargets(agents, fp)).toEqual([
    { repo: "/r/app", host: null, conn: null },
    { repo: "/r/app", host: "deck.local", conn: { host: "deck.local" } },
  ]);
});

// ---- #52: the views ---------------------------------------------------------

test("sortFleet puts needs-you first (longest-stalled up top), then recency", () => {
  expect(mod.sortFleet(sevenAgents()).map((a) => a.id)).toEqual([
    "ag_perm", // stalled 38m — most in need of a human
    "ag_q", // stalled 4m
    "ag_notes", // 2m
    "ag_bench", // 22m
    "ag_eval", // ~1h
    "ag_triage", // 2h
    "ag_docs", // 2d
  ]);
});

test("toCardRecord splits the wire states into the card's faces", () => {
  const [perm, q, , , err, done, dead] = sevenAgents();
  const p = mod.toCardRecord(perm);
  expect(p.state).toBe("needs-permission");
  expect(p.ask).toEqual({ tool: "Bash", command: "cargo sqlx migrate run" });
  expect(p.host).toBe(null); // local — no broadcast glyph
  const qq = mod.toCardRecord(q);
  expect(qq.state).toBe("needs-question");
  expect(qq.question.text).toBe("Rotate the prod-shaped fixtures too?");
  expect(qq.host).toBe("deck.local"); // "remote deck.local" reduced to the name
  const e = mod.toCardRecord(err);
  expect(e.state).toBe("error");
  expect(e.error.stderr).toBe("CUDA error: out of memory");
  const f = mod.toCardRecord(done);
  expect(f.summary.text).toContain("3 findings");
  const x = mod.toCardRecord(dead);
  expect(x.state).toBe("exited");
  expect(x.exited.sub).toMatch(/^last heartbeat /);
  expect(x.agentDir).toBe("~/.term-hut/agents/ag_docs");
});

test("hostName reduces fleet.rs's remote host tag to the bare host", () => {
  expect(mod.hostName({ host: "remote deck.local", hostKind: "ssh" })).toBe("deck.local");
  expect(mod.hostName({ host: "this mac", hostKind: "local" })).toBe(null);
  expect(mod.hostName(null)).toBe(null);
});

// ---- the bell ---------------------------------------------------------------
// The titlebar bell's source is this poll now, not the chat panel: every
// agent on every known host, ringing on the TRANSITION into a state that
// wants a human.

const NO_CAPS = { answerPermission: false, reply: false, usage: false, toolTail: false };
const remote = (over = {}) =>
  ({ host: "remote deck.local", hostKind: "ssh", hostKey: "ssh:@deck.local:0", ...over });
const states = (pairs) => new Map(pairs);

test("the bell rings on the transition, never on the tick that finds it again", () => {
  const working = [ag("ag_a", "working")];
  const done = [ag("ag_a", "finished", remote({ stateDetail: { summary: "3 findings" } }))];

  // First look seeds silently: a fleet full of finished agents is history.
  const first = mod.fleetBellEvents(null, done);
  expect(first.notices).toEqual([]);
  expect(first.states).toEqual(states([["ag_a", "finished"]]));

  const entered = mod.fleetBellEvents(states([["ag_a", "working"]]), done);
  expect(entered.notices.map((n) => [n.id, n.state, n.title, n.body]))
    .toEqual([["ag_a", "finished", "ag_a finished", "3 findings"]]);
  // Still finished on the next tick — the news already broke.
  expect(mod.fleetBellEvents(entered.states, done).notices).toEqual([]);
  // And back to working rings nothing: that is not a state anyone must act on.
  expect(mod.fleetBellEvents(entered.states, working).notices).toEqual([]);
});

test("an agent we have never seen seeds silently — a reconnect is not news", () => {
  // A host coming back hands us agents whose states are hours old.
  const fresh = [ag("ag_new", "finished", remote({ stateDetail: { summary: "done" } }))];
  const got = mod.fleetBellEvents(states([["ag_other", "working"]]), fresh);
  expect(got.notices).toEqual([]);
  expect(got.states.get("ag_new")).toBe("finished");
});

test("the four bell states say what happened; working and exited say nothing", () => {
  const from = (over) => {
    const a = ag("ag_x", "working");
    const b = ag("ag_x", over.state, remote(over));
    return mod.fleetBellEvents(mod.fleetBellEvents(null, [a]).states, [b]).notices;
  };
  expect(mod.BELL_STATES)
    .toEqual(["needs-permission", "needs-question", "error", "finished"]);
  expect(from({
    state: "waiting-on-you",
    stateDetail: { reason: "permission", tool: "Bash", command: "cargo sqlx migrate run" },
  })[0]).toMatchObject({
    state: "needs-permission",
    title: "ag_x needs permission",
    body: "Bash wants to run cargo sqlx migrate run",
  });
  expect(from({ state: "waiting-on-you", stateDetail: { reason: "question", question: "staging only?" } })[0])
    .toMatchObject({ state: "needs-question", title: "ag_x has a question", body: "staging only?" });
  expect(from({ state: "error", stateDetail: { message: "CUDA error" } })[0])
    .toMatchObject({ state: "error", title: "ag_x stopped on an error", body: "CUDA error" });
  expect(from({ state: "exited" })).toEqual([]);
});

test("a runtime that can't be answered rings no waiting-on-you notice", () => {
  const seed = states([["ag_g", "working"]]);
  const asking = (over) => [ag("ag_g", "waiting-on-you", remote({
    capabilities: NO_CAPS, ...over,
  }))];
  expect(mod.fleetBellEvents(seed, asking({
    stateDetail: { reason: "permission", tool: "Bash" },
  })).notices).toEqual([]);
  expect(mod.fleetBellEvents(seed, asking({
    stateDetail: { reason: "question", question: "which?" },
  })).notices).toEqual([]);
  // The same states from a capable runtime do ring.
  expect(mod.fleetBellEvents(seed, [ag("ag_g", "waiting-on-you", remote({
    stateDetail: { reason: "question", question: "which?" },
  }))]).notices.length).toBe(1);
});

test("local endings stay with announce.rs; remote endings ring from here", () => {
  const seed = states([["ag_l", "working"], ["ag_r", "working"]]);
  const ended = (id, over) => ag(id, "finished", { stateDetail: { summary: "s" }, ...over });
  // announce.rs watches the local agents dir and already reports these, with
  // a richer row and without needing the fleet on screen.
  expect(mod.fleetBellEvents(seed, [ended("ag_l")]).notices).toEqual([]);
  expect(mod.fleetBellEvents(seed, [ag("ag_l", "error", { stateDetail: { message: "boom" } })]).notices)
    .toEqual([]);
  // Its watcher never leaves this machine, so a remote ending rings or nothing does.
  expect(mod.fleetBellEvents(seed, [ended("ag_r", remote())]).notices.map((n) => n.id))
    .toEqual(["ag_r"]);
});

test("the poll fans its notices out as fleet-notify window events", async () => {
  replies.fleet_list = { hosts: [], agents: [ag("ag_a", "working")] };
  openFleet();
  await settle();
  winEvents.length = 0;
  replies.fleet_list = { hosts: [], agents: [
    ag("ag_a", "waiting-on-you", {
      stateDetail: { reason: "permission", tool: "Bash", command: "rm -rf build" },
    }),
  ] };
  await mod.refreshDashboard();
  const fired = winEvents.filter((e) => e.type === "fleet-notify");
  expect(fired.length).toBe(1);
  expect(fired[0].detail.title).toBe("ag_a needs permission");
  expect(fired[0].detail.body).toBe("Bash wants to run rm -rf build");
  // The fleet knows how to get back to the agent; the bell only holds the notice.
  expect(typeof fired[0].detail.onClick).toBe("function");
  fired[0].detail.onClick();
  expect(pane().querySelector(".ovl-wrap")).not.toBeNull();
});

test("closing the fleet forgets the baseline, so reopening rings for no history", async () => {
  replies.fleet_list = { hosts: [], agents: [ag("ag_a", "working")] };
  openFleet();
  await settle();
  closeFleet();
  replies.fleet_list = { hosts: [], agents: [ag("ag_a", "finished", remote({
    stateDetail: { summary: "landed while you were away" },
  }))] };
  openFleet();
  winEvents.length = 0;
  await mod.refreshDashboard();
  expect(winEvents.filter((e) => e.type === "fleet-notify")).toEqual([]);
});

test("toCardRecord carries the runtime and its capabilities to the card", () => {
  // The one place a wire entry becomes a card record: what it drops here, the
  // card can never see. Both fields ride through exactly as the adapter
  // stamped them (fleet.rs enrich_entry).
  const caps = { answerPermission: false, reply: false, usage: false, toolTail: false };
  const rec = mod.toCardRecord(ag("ag_g", "working", { runtime: "codex", capabilities: caps }));
  expect(rec.runtime).toBe("codex");
  expect(rec.capabilities).toEqual(caps);
  // An entry from a backend that predates the fields guesses at neither —
  // agentCard.js is where absent turns back into Claude Code.
  const old = mod.toCardRecord(ag("ag_a", "working"));
  expect(old.runtime).toBeUndefined();
  expect(old.capabilities).toBeUndefined();
});

test("toCardRecord folds the worktree footprint in as the diff chip", () => {
  const fp = { worktree: { repo: "/r", name: "x", path: "/r/.claude/worktrees/x" },
    exists: true, dirty: true, added: 183, deleted: 42 };
  expect(mod.toCardRecord(ag("ag_a", "working"), { footprint: fp }).diffstat)
    .toEqual({ add: 183, del: 42 });
  expect(mod.toCardRecord(ag("ag_a", "working"), { footprint: { exists: false } }).diffstat)
    .toBeUndefined();
});

const content = () => pane().querySelector(".dash-scroll").children[0];

test("the grid is one flat run of cards; remote agents wear the dim broadcast glyph", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle(40);
  expect(content().className).toContain("dash-grid");
  const cards = content().querySelectorAll(".acard");
  expect(cards.length).toBe(7);
  const withRmt = cards.filter((c) => c.querySelector(".rmt"));
  expect(withRmt.length).toBe(2); // deck.local + gpu-box, nobody else
  expect(withRmt[0].querySelector(".rmt").getAttribute("data-tip"))
    .toBe("remote server deck.local");
  closeFleet();
});

test("stale hosts dim their cards to last-known values", async () => {
  const agents = sevenAgents();
  agents[3].stale = true; // gpu-box went quiet
  replies.fleet_list = { hosts: [], agents };
  openFleet();
  await settle(40);
  const cards = content().querySelectorAll(".acard");
  expect(cards.map((c) => c.classList.contains("stale"))).toEqual(
    [false, false, false, true, false, false, false]
  );
  closeFleet();
});

test("list view renders the same data and sort as rows, and a view switch keeps the filter", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle(40);
  const input = pane().querySelector(".df-input");
  input.value = "deck";
  fire(input, "input");
  expect(content().querySelectorAll(".acard").length).toBe(1);
  const [, listBtn] = pane().querySelectorAll(".dtool");
  fire(listBtn, "click");
  expect(content().className).toContain("dash-list");
  const rows = content().querySelectorAll(".lrow");
  expect(rows.length).toBe(1); // the filter survived the switch
  expect(input.value).toBe("deck");
  expect(rows[0].querySelector(".l-label").textContent).toBe("ag_q");
  // and unfiltered, the rows keep the grid's sort
  input.value = "";
  fire(input, "input");
  expect(content().querySelectorAll(".lrow").map((r) => r.querySelector(".l-label").textContent))
    .toEqual(["ag_perm", "ag_q", "ag_notes", "ag_bench", "ag_eval", "ag_triage", "ag_docs"]);
  fire(pane().querySelectorAll(".dtool")[0], "click"); // back to grid for the next tests
  closeFleet();
});

test("allow once / always / deny ride agent_answer_permission and refresh after", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.agent_answer_permission = { sent: true };
  openFleet();
  await settle(40);
  const permCard = content().querySelectorAll(".acard")[0];
  const [allow, always, deny] = permCard.querySelector(".ac-actions").querySelectorAll("button");
  expect([allow.textContent, always.textContent, deny.textContent])
    .toEqual(["allow once", "always", "deny"]);
  const fleetCalls = () => invokes.filter(([c]) => c === "fleet_list").length;
  const before = fleetCalls();
  fire(allow, "click");
  await settle(40);
  let sent = invokes.filter(([c]) => c === "agent_answer_permission");
  expect(sent.length).toBe(1);
  expect(sent[0][1]).toEqual({ agentId: "ag_perm", decision: "allow" }); // local: no conn
  expect(fleetCalls()).toBe(before + 1); // refreshed right after acting
  fire(deny, "click");
  await settle(40);
  sent = invokes.filter(([c]) => c === "agent_answer_permission");
  expect(sent[1][1].decision).toBe("deny");
  closeFleet();
});

test("the quick reply sends agent_answer_text with the verbatim conn", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.agent_answer_text = { sent: true };
  openFleet();
  await settle(40);
  const qCard = content().querySelectorAll(".acard")[1]; // ag_q, remote
  const reply = qCard.querySelector(".ac-reply");
  reply.value = "staging only";
  fire(reply, "keydown", { key: "Enter" });
  await settle(40);
  const sent = invokes.find(([c]) => c === "agent_answer_text");
  expect(sent[1]).toEqual({
    agentId: "ag_q",
    text: "staging only",
    conn: { host: "deck.local", user: null, port: null }, // untouched
  });
  closeFleet();
});

test("an alreadyAnswered result surfaces as a toast, then refreshes", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.agent_answer_permission = {
    sent: false,
    alreadyAnswered: { host: "deck.local", at: NOW - 120 },
    message: "already answered from deck.local 2m ago",
  };
  openFleet();
  await settle(40);
  doc.body.querySelectorAll(".toast").forEach((t) => t.remove());
  const permCard = content().querySelectorAll(".acard")[0];
  fire(permCard.querySelector(".ac-actions").querySelectorAll("button")[0], "click");
  await settle(40);
  expect(doc.body.querySelector(".toast")?.textContent)
    .toBe("already answered from deck.local 2m ago");
  closeFleet();
});

test("open in terminal spawns the runtime's own resume line, in the agent's cwd", async () => {
  // The command comes from fleet.rs (the adapter spelled it); the cd is this
  // module's, because runInNewTab spawns in the active workspace.
  const ran = [];
  mod._setRunInNewTabForTest(async (cmd) => ran.push(cmd));
  replies.fleet_list = {
    hosts: [],
    agents: [ag("ag_notes", "working", { resumeCommand: "claude --resume 5f2c-9a" })],
  };
  openFleet();
  await settle(40);
  fire(content().querySelectorAll(".acard")[0].querySelector(".ac-term"), "click");
  await settle(40);
  expect(ran).toEqual(["cd '/Users/u/code/ag_notes' && claude --resume 5f2c-9a"]);
  // and it followed the agent into its own repo rather than resuming it
  // against whatever workspace happened to be on screen.
  expect(anchored).toEqual(["/Users/u/code/ag_notes"]);
  closeFleet();
});

test("a remote agent's resume anchors nothing — there is no local repo to open", async () => {
  // The command goes to the clipboard for the other machine to run; pointing
  // this one at a path that only exists over there would be a lie.
  mod._setRunInNewTabForTest(async () => {});
  global.navigator = { clipboard: { writeText: () => Promise.resolve() } };
  replies.fleet_list = {
    hosts: [],
    agents: [
      ag("ag_far", "working", {
        host: "remote gpu-box",
        hostKind: "ssh",
        hostKey: "ssh:@gpu-box:0",
        conn: { host: "gpu-box", user: null, port: null },
        resumeCommand: "claude --resume 77b1",
      }),
    ],
  };
  openFleet();
  await settle(40);
  fire(content().querySelectorAll(".acard")[0].querySelector(".ac-term"), "click");
  await settle(40);
  expect(anchored).toEqual([]);
  closeFleet();
});

test("a remote agent's resume is copied, not spawned into a local shell", async () => {
  // There is no local tab that would be on deck.local, and the entry's conn
  // may not even be an ssh target — so hand over the line to run there.
  const ran = [];
  mod._setRunInNewTabForTest(async (cmd) => ran.push(cmd));
  const copied = [];
  global.navigator = { clipboard: { writeText: (t) => (copied.push(t), Promise.resolve()) } };
  replies.fleet_list = {
    hosts: [],
    agents: [
      ag("ag_bench", "working", {
        host: "remote gpu-box",
        hostKind: "ssh",
        hostKey: "ssh:@gpu-box:0",
        conn: { host: "gpu-box", user: null, port: null },
        resumeCommand: "claude --resume 77b1",
      }),
    ],
  };
  openFleet();
  await settle(40);
  doc.body.querySelectorAll(".toast").forEach((t) => t.remove());
  fire(content().querySelectorAll(".acard")[0].querySelector(".ac-term"), "click");
  await settle(40);
  expect(ran).toEqual([]);
  expect(copied).toEqual(["cd '/Users/u/code/ag_bench' && claude --resume 77b1"]);
  expect(doc.body.querySelector(".toast")?.textContent).toContain("run it on gpu-box");
  closeFleet();
});

test("a cwd with a quote in it is still one argument", () => {
  expect(mod.shellQuote("/Users/u/it's here")).toBe(`'/Users/u/it'\''s here'`);
});

test("review diff / try again / start again resume the session (their real verbs are TODO)", async () => {
  const ran = [];
  mod._setRunInNewTabForTest(async (cmd) => ran.push(cmd));
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  for (const [idx, label] of [[4, "try again"], [5, "review diff"], [6, "start again"]]) {
    openFleet();
    await settle(40);
    const card = content().querySelectorAll(".acard")[idx];
    const btn = card.querySelector(".ac-actions").querySelectorAll("button")
      .find((b) => b.textContent === label);
    ran.length = 0;
    fire(btn, "click");
    await settle(40);
    expect(ran.length + (doc.body.querySelector(".toast") ? 1 : 0)).toBe(1);
    doc.body.querySelectorAll(".toast").forEach((t) => t.remove());
  }
  closeFleet();
});

test("open workspace resumes the agent's own session in a terminal tab", async () => {
  // There is nothing to attach to, so the verb lands where the work actually
  // is — and says so plainly when the runtime can't be resumed.
  const ran = [];
  mod._setRunInNewTabForTest(async (cmd) => ran.push(cmd));
  replies.fleet_list = {
    hosts: [],
    agents: [ag("ag_notes", "working", { resumeCommand: "claude --resume 5f2c-9a" })],
  };
  openFleet();
  await settle(40);
  winEvents = [];
  fire(content().querySelectorAll(".acard")[0].querySelector(".ac-open"), "click");
  await settle(40);
  expect(winEvents.map((e) => e.type).filter((t) => t !== "resize")).toEqual([]);
  expect(ran).toEqual(["cd '/Users/u/code/ag_notes' && claude --resume 5f2c-9a"]);
  closeFleet();
});

test("an agent with nothing to resume says so instead of doing nothing", async () => {
  const ran = [];
  mod._setRunInNewTabForTest(async (cmd) => ran.push(cmd));
  replies.fleet_list = { hosts: [], agents: [ag("ag_notes", "working")] };
  openFleet();
  await settle(40);
  doc.body.querySelectorAll(".toast").forEach((t) => t.remove());
  fire(content().querySelectorAll(".acard")[0].querySelector(".ac-open"), "click");
  await settle(40);
  expect(ran).toEqual([]);
  expect(doc.body.querySelector(".toast")?.textContent).toContain("can't be resumed");
  closeFleet();
});

test("the panels section is exactly the three panels that exist", () => {
  expect(mod.moreMenuModel({}).at(0).items.map((i) => [i.label, i.kbd]))
    .toEqual([["Terminal", "⌘1"], ["Editor", "⌘2"], ["Fleet", "⌘3"]]);
});

test("delete confirms, clears the agent for real, and the counts follow", async () => {
  let agents = sevenAgents();
  replies.fleet_list = () => ({ hosts: [], agents });
  replies.agents_clear_all = (args) => {
    agents = agents.filter((a) => !args.agentIds.includes(a.id));
    return null;
  };
  openFleet();
  await settle(40);
  const doneCard = content().querySelectorAll(".acard")[5]; // ag_triage, finished
  const del = doneCard.querySelector(".ac-actions").querySelectorAll("button")
    .find((b) => b.textContent === "delete");
  fire(del, "click");
  await settle(60);
  expect(confirms.length).toBe(1);
  expect(confirms[0].danger).toBe(true);
  const clear = invokes.find(([c]) => c === "agents_clear_all");
  expect(clear[1]).toEqual({ agentIds: ["ag_triage"], conn: null });
  // The card is gone because the agent dir is gone — not because the
  // dashboard is hiding it.
  expect(content().querySelectorAll(".acard").length).toBe(6);
  expect(pane().querySelectorAll(".fchip")[0].textContent).toBe("all 6");
  expect(pane().querySelectorAll(".fchip")[3].textContent).toBe("finished");
  closeFleet();
});

test("a declined confirm deletes nothing", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle(40);
  confirmAnswer = false;
  const doneCard = content().querySelectorAll(".acard")[5];
  fire(doneCard.querySelector(".ac-actions").querySelectorAll("button")
    .find((b) => b.textContent === "delete"), "click");
  await settle(40);
  expect(invokes.some(([c]) => c === "agents_clear_all")).toBe(false);
  expect(content().querySelectorAll(".acard").length).toBe(7);
  closeFleet();
});

test("the bulk clear arms first, then deletes exactly the visible finished agents", async () => {
  let agents = [...sevenAgents(), ag("ag_other", "finished", { meta: { cwd: "/Users/u/code/zzz" } })];
  replies.fleet_list = () => ({ hosts: [], agents });
  replies.agents_clear_all = (args) => {
    agents = agents.filter((a) => !args.agentIds.includes(a.id));
    return null;
  };
  openFleet();
  await settle(40);
  const clearBtn = () => pane().querySelector(".dash-clear");
  expect(clearBtn().hidden).toBe(false);
  expect(clearBtn().textContent).toBe("clear 2 finished");

  // the filter narrows the blast radius: only ag_triage is on screen
  const input = pane().querySelector(".df-input");
  input.value = "triage";
  fire(input, "input");
  expect(clearBtn().textContent).toBe("clear 1 finished");

  fire(clearBtn(), "click"); // arms, deletes nothing
  expect(clearBtn().textContent).toBe("delete 1 — click to confirm");
  expect(invokes.some(([c]) => c === "agents_clear_all")).toBe(false);

  fire(clearBtn(), "click");
  await settle(60);
  const clear = invokes.find(([c]) => c === "agents_clear_all");
  expect(clear[1]).toEqual({ agentIds: ["ag_triage"], conn: null });
  expect(agents.some((a) => a.id === "ag_other")).toBe(true); // filtered out, untouched
  closeFleet();
});

test("the bulk clear groups by host, one round trip each", async () => {
  const agents = [
    ag("ag_a", "finished"),
    ag("ag_b", "finished", { host: "remote deck.local", hostKind: "ssh", hostKey: "ssh:deck",
                             conn: { host: "deck.local" } }),
  ];
  replies.fleet_list = { hosts: [], agents };
  replies.agents_clear_all = null;
  openFleet();
  await settle(40);
  fire(pane().querySelector(".dash-clear"), "click");
  fire(pane().querySelector(".dash-clear"), "click");
  await settle(60);
  const calls = invokes.filter(([c]) => c === "agents_clear_all").map(([, a]) => a);
  expect(calls).toEqual([
    { agentIds: ["ag_a"], conn: null },
    { agentIds: ["ag_b"], conn: { host: "deck.local" } },
  ]);
  closeFleet();
});

test("the card's activity window draws fleet_list's tool tail", async () => {
  const agents = sevenAgents();
  agents[0].toolTail = [
    { tool: "Read", arg: "src/fleet.rs", running: false },
    { tool: "Bash", arg: "cargo test", running: true },
  ];
  replies.fleet_list = { hosts: [], agents };
  openFleet();
  await settle(40);
  // needs-you sorts first, and ag_migrate is the longest-stalled of the two
  const card = content().querySelectorAll(".acard")[0];
  const rows = card.querySelectorAll(".trow");
  expect(rows.length).toBe(2);
  expect(rows[0].querySelector(".tname").textContent).toBe("Read");
  expect(rows[0].querySelector(".targ").textContent).toBe("src/fleet.rs");
  expect(rows[1].querySelector(".tdot").className).toContain("run");
  closeFleet();
});

test("an entry with no tool tail still renders (the field is optional on the wire)", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  openFleet();
  await settle(40);
  expect(content().querySelectorAll(".acard")[0].querySelectorAll(".trow").length).toBe(0);
  closeFleet();
});

test("worktree marker and dirty chip come from the housekeeping footprint", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_footprint = (args) =>
    args.cwd === "/Users/u/code/ag_triage"
      ? { worktree: { repo: "/Users/u/code", name: "triage-0816", path: args.cwd },
          exists: true, dirty: true, added: 102, deleted: 38 }
      : { worktree: null, exists: false, dirty: false, added: 0, deleted: 0 };
  openFleet();
  await settle(40);
  const card = content().querySelectorAll(".acard")[5]; // ag_triage
  expect(card.querySelector(".wtg").getAttribute("data-tip"))
    .toBe("worktree .claude/worktrees/triage-0816");
  expect(card.querySelector(".dirty").textContent).toBe("+102 -38 uncommitted");
  expect(card.querySelector(".status-diff").textContent).toBe("+102-38");
  expect(content().querySelectorAll(".acard")[0].querySelector(".wtg")).toBeNull();
  closeFleet();
});

test("the subagent glyph opens the session-tree popover on the card", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_session_tree = (args) =>
    args.agentId === "ag_notes"
      ? { label: "ag_notes", total: 3, live: 2, subagentsLive: 1, mainLive: true,
          mainTurns: 4, mainTokens: 12000,
          subagents: [
            { name: "style pass", live: true, tokens: 900, isolated: false },
            { name: "diff review", live: false, tokens: 1200, isolated: true },
          ] }
      : { label: args.label, total: 1, live: 1, subagents: [] };
  openFleet();
  await settle(60);
  const cards = content().querySelectorAll(".acard");
  const notes = cards[2]; // ag_notes
  const glyph = notes.querySelector(".subs");
  expect(glyph).not.toBeNull();
  expect(glyph.getAttribute("data-tip"))
    .toBe("3 sessions this run · 1 subagent live — click for the tree");
  expect(cards[0].querySelector(".subs")).toBeNull(); // no subagents, no glyph
  fire(glyph, "click");
  const pop = notes.querySelector(".st-pop");
  expect(pop).not.toBeNull();
  expect(pop.querySelectorAll(".st-row").length).toBe(3); // main + 2 subagents
  closeFleet();
});

// ---- sessions term.hut only watches (claude agents --json, 2.1.237 fields) --
// Promoted from a strip below the grid to fleet rows: a TUI session someone
// started in a terminal tab is an agent working in a directory on this
// machine, and belongs in the same list as everything else. What makes it
// different is that we cannot speak to it — so the row is read-only, its
// capabilities are all false, and it wears no host tag.

test("registry rows term.hut doesn't own become read-only fleet rows", async () => {
  replies.fleet_list = {
    hosts: [],
    agents: [ag("ag_mine", "working", { pid: 11, meta: { session_id: "s-mine" } })],
  };
  replies.claude_agents_registry = [
    // owned: matches ag_mine's recorded session id → filtered out
    { pid: 11, cwd: "/w", kind: "interactive", startedAt: 1, sessionId: "s-mine", name: "mine" },
    // an interactive TUI mid-turn, with the 2.1.237 status/state fields
    { pid: 22, cwd: "/w/app", kind: "interactive", startedAt: NOW * 1000 - 60_000,
      sessionId: "s-tui", name: "app-fix", status: "busy", state: "working" },
    // an idle background job
    { pid: 33, id: "abcd1234", cwd: "/w/job", kind: "background",
      startedAt: NOW * 1000 - 120_000, sessionId: "s-job", name: "nightly triage",
      status: "idle" },
  ];
  openFleet();
  await settle(60);
  const cards = content().querySelectorAll(".acard");
  // One list, not two: the agent dir and the two sessions we only watch.
  // Sorted by recency with everything else — not parked at the bottom.
  expect(cards.map((c) => c.querySelector(".ac-label").textContent))
    .toEqual(["app-fix", "ag_mine", "nightly triage"]);
  const tui = cards[0];
  expect(tui.querySelector(".ext-pill").textContent).toBe("external");
  expect(cards[2].querySelector(".ext-pill").textContent).toBe("background");
  // Read-only: no verbs at all, and the runtime is the CLI's own.
  expect(tui.querySelector(".ac-new")).toBeNull();
  expect(tui.querySelector(".ac-open")).toBeNull();
  expect(tui.querySelector(".rt-chip").textContent).toBe("claude");
  // No host tag — the registry is read on this machine only.
  expect(tui.querySelector(".rmt")).toBeNull();
  // What the registry does say, on the row's one line.
  expect(tui.querySelector(".ac-say").textContent).toBe("working · started 1m ago");
  expect(cards[2].querySelector(".ac-say").textContent).toBe("idle · started 2m ago");
  // Nothing we can't do is offered: no rings, no answers.
  expect(tui.querySelectorAll(".ac-vitals .m").length).toBe(0);
  closeFleet();
});

test("watched sessions count in the chips and answer the filter like any row", async () => {
  replies.fleet_list = { hosts: [], agents: [ag("ag_mine", "finished")] };
  replies.claude_agents_registry = [
    { pid: 22, cwd: "/w/app", kind: "interactive", startedAt: NOW * 1000,
      sessionId: "s-tui", name: "app-fix", status: "busy" },
  ];
  openFleet();
  await settle(60);
  const chips = pane().querySelectorAll(".fchip").map((c) => c.textContent);
  expect(chips[0]).toBe("all 2");
  expect(chips.find((t) => t.startsWith("working"))).toBe("working 1");
  expect(chips.find((t) => t.startsWith("finished"))).toBe("finished 1");
  // The bulk clear is about agent dirs; a session we only watch is not one.
  expect(mod.clearableAgents(mod.visibleAgents()).map((a) => a.id)).toEqual(["ag_mine"]);
  closeFleet();
});

test("externalEntries: fleet-shaped, honest about what it isn't", () => {
  const rows = [{ pid: 22, cwd: "/w/app", kind: "interactive", startedAt: NOW * 1000 - 60_000,
    sessionId: "s-tui", name: "app-fix", status: "busy", state: "working" }];
  const [e] = mod.externalEntries(rows, { now: NOW * 1000 });
  expect(e.id).toBe("ext:s-tui"); // cannot collide with an agent dir's id
  expect(e.state).toBe("working"); // the registry never says a run ended
  expect(e.mtime).toBe(NOW - 60); // startedAt is millis, the fleet's clock is seconds
  expect(e.readOnly).toBe(true);
  expect(e.capabilities)
    .toEqual({ answerPermission: false, reply: false, usage: false, toolTail: false });
  expect(e.runtime).toBe("claude");
  expect(e.meta.cwd).toBe("/w/app");
  expect(mod.externalEntries([])).toEqual([]);
  // A pre-2.1.237 registry says only that the process exists.
  const [old] = mod.externalEntries([{ pid: 9, cwd: "/w", sessionId: "s", startedAt: 0 }]);
  expect(old.note).toBe("");
});

test("the registry is polled on its own slow cadence, not every fleet tick", async () => {
  replies.fleet_list = { hosts: [], agents: [] };
  replies.claude_agents_registry = [];
  openFleet();
  await settle(30);
  await mod.refreshDashboard(); // a second tick inside EXTERNAL_MS
  await settle(30);
  expect(invokes.filter(([c]) => c === "claude_agents_registry").length).toBe(1);
  closeFleet();
});

test("a registry error (old CLI) adds no rows and breaks nothing", async () => {
  replies.fleet_list = { hosts: [], agents: [ag("ag_mine", "working")] };
  replies.claude_agents_registry = () => Promise.reject(new Error("unknown command agents"));
  openFleet();
  await settle(30);
  expect(content().querySelectorAll(".acard").length).toBe(1);
  expect(content().querySelectorAll(".ext-pill").length).toBe(0);
  closeFleet();
});
