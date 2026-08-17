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

beforeEach(() => {
  invokes = [];
  replies = {};
  winEvents = [];
  mod.closeDashboard();
  mod._resetForTest();
  doc.body.dataset.dashboard = "off";
});

const pane = () => doc.getElementById("dashboard-pane");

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
      host: "ssh deck.local",
      hostKind: "ssh",
      hostKey: "ssh:@deck.local:0",
      conn: { host: "deck.local", user: null, port: null },
      stateDetail: { reason: "question", question: "Rotate the prod-shaped fixtures too?" },
    }),
    ag("ag_notes", "working", { mtime: NOW - 2 * 60 }),
    ag("ag_bench", "working", {
      mtime: NOW - 22 * 60,
      host: "ssh gpu-box",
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

// ---- #51: the toolbar -------------------------------------------------------

test("the filter field wears the exact placeholder", async () => {
  expect(mod.FILTER_PLACEHOLDER).toBe("filter — label, cwd, host");
  mod.openDashboard();
  const input = pane().querySelector(".df-input");
  expect(input.getAttribute("placeholder")).toBe("filter — label, cwd, host");
  mod.closeDashboard();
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
  mod.openDashboard();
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
  mod.closeDashboard();
});

test("clicking a chip filters; re-clicking it returns to all", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  mod.openDashboard();
  await settle();
  const working = pane().querySelectorAll(".fchip")[2];
  fire(working, "click");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_notes", "ag_bench"]);
  fire(pane().querySelectorAll(".fchip")[2], "click");
  expect(mod.visibleAgents().length).toBe(7);
  mod.closeDashboard();
});

test("typing in the filter narrows over label, cwd and host", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  mod.openDashboard();
  await settle();
  const input = pane().querySelector(".df-input");
  input.value = "gpu-box";
  fire(input, "input");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_bench"]);
  input.value = "code/ag_notes";
  fire(input, "input");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_notes"]);
  mod.closeDashboard();
});

test("the uncommitted chip is fed by housekeeping's dirty detection", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_footprint = (args) =>
    args.cwd === "/Users/u/code/ag_triage"
      ? { worktree: { repo: "/Users/u/code", name: "t", path: args.cwd }, exists: true,
          dirty: true, added: 102, deleted: 38 }
      : { worktree: null, exists: false, dirty: false, added: 0, deleted: 0 };
  mod.openDashboard();
  await settle();
  const chips = pane().querySelectorAll(".fchip");
  expect(chips[4].textContent).toBe("uncommitted 1");
  fire(chips[4], "click");
  expect(mod.visibleAgents().map((a) => a.id)).toEqual(["ag_triage"]);
  mod.closeDashboard();
});

test("grid/list choice persists across restarts via the ui-state blob", async () => {
  expect(mod.viewPref({})).toBe("grid");
  expect(mod.viewPref({ dashView: "list" })).toBe("list");
  mod.openDashboard();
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
  mod.closeDashboard();
});

test("account rings carry usage.js's window data in their tooltips", async () => {
  const soon = new Date(Date.now() + 72 * 60000).toISOString();
  const thu = new Date(Date.now() + 60 * 3600 * 1000);
  replies.usage_fetch = {
    fiveHour: { percent: 34, resetsAt: soon },
    week: { percent: 72, resetsAt: thu.toISOString() },
  };
  replies.fleet_list = { hosts: [], agents: [] };
  mod.openDashboard();
  await settle();
  const ms = pane().querySelector(".dash-right").querySelectorAll(".m");
  expect(ms[0].getAttribute("data-tip")).toBe("account 5h window · 34% · resets 1h 12m");
  expect(ms[1].getAttribute("data-tip")).toContain("account weekly · 72% · resets ");
  expect(ms[0].querySelector(".ring").style["--p"]).toBe("34");
  mod.closeDashboard();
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
  mod.openDashboard();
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
  mod.closeDashboard();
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
  mod.openDashboard();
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
  mod.closeDashboard();
});

test("remove-safe routes the checked rows through housekeep_remove and rescans", async () => {
  replies.fleet_list = { hosts: [], agents: sevenAgents() };
  replies.housekeep_scan = { rows: LEFTOVERS.map((r) => ({ ...r })) };
  replies.housekeep_remove = (args) => args.items.map((i) => ({ ...i, ok: true }));
  mod.openDashboard();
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
  mod.closeDashboard();
});

test("scanTargets sweeps one target per host+repo and skips peers and stale hosts", () => {
  const agents = [
    ag("ag_a", "working", { meta: { cwd: "/r/app/.claude/worktrees/x" } }),
    ag("ag_b", "working", { meta: { cwd: "/r/app/.claude/worktrees/y" } }),
    ag("ag_c", "working", {
      host: "ssh deck.local", hostKind: "ssh", hostKey: "ssh:@deck.local:0",
      conn: { host: "deck.local" }, meta: { cwd: "/r/app" },
    }),
    ag("ag_d", "working", { hostKind: "peer", host: "studio", meta: { cwd: "/r/peer" } }),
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
