// The ⌘⇧A fleet palette (ui/src/fleetPalette.js) against the mockup spec
// (docs/mockups/agentic-os/01-fleet.html): grouping order (this mac → remote
// hosts), the exact state-chip vocabulary, live filtering over
// label/cwd/host, the selected waiting row's permission sub-row, stale
// dimming, the keyboard (↑/↓, ↵ open, ⌘↵ open + anchor, esc), and answering
// a stalled permission prompt in place (⌥A allow once, ⌥D deny), and an
// agent's lifecycle (⌥⌫ stop, ⇧⌥⌫ delete behind a confirm).
//
// ↵ resumes the agent here, in the palette: it used to broadcast `agent-open`
// for the fleet dashboard to handle, and the dashboard is gone (owner request
// 2026-09-26). The terminal tab, the clipboard and the toast go through the
// palette's seams (_setRunInNewTabForTest, _setToastForTest) — terminals.js
// has no business loading under bun, and toast.js keeps its host element from
// whichever test file touched it first.
//
// The allow/deny answer rides the palette's _setAnswerForTest seam for the
// same reason the fetcher does. The dashboard's cards used to be the only
// thing that answered an unattended agent's permission prompt; with them gone
// the palette is, because ↵ resumes the session in a second process and the
// headless one stays blocked on its prompt. The same goes for stopping and
// deleting an agent: the dashboard's cards and clear button were the only
// callers of agent_stop / agent_forget, and without a way in here agents
// would pile up in ~/.term-hut/agents on every host.
//
// bun has no DOM and no Tauri. The palette touches `document` only at call
// time, so the agentCard-style element stub works — plus a `window.__TAURI__`
// shim installed *before* the module graph is imported (the settingsModal.test.js
// precedent), which is how tauri.js's webview branch gets taken with an
// invoke we control. The anchors half of ⌘↵ goes through the palette's
// injectable seam (_setAnchorsForTest), so the heavy anchors.js graph never
// loads here and the anchor verbs are asserted directly.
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
    this.value = "";
    this.hidden = false;
  }
  get className() {
    return [...this._classes].join(" ");
  }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get classList() {
    const cs = this._classes;
    return { add: (...a) => a.forEach((c) => cs.add(c)), contains: (c) => cs.has(c),
      remove: (...a) => a.forEach((c) => cs.delete(c)) };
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
  setAttribute(k, v) {
    this.attrs[k] = String(v);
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
  focus() {}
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

/// Fire a listener-registered event on a node (keydown, input, mousedown).
const fire = (node, type, extra = {}) => {
  for (const fn of [...(node._listeners[type] ?? [])]) {
    fn({ type, target: node, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

// ---- environment, installed before the module graph loads -------------------

let fleetReply = null; // what the injected fleet fetcher resolves to
let fetchCount = 0;
let winEvents = []; // CustomEvents dispatched on window
let ran = []; // resume lines spawned into a terminal tab
let toasts = []; // [message, kind]
let copied = []; // clipboard writes
let log = []; // anchor verbs and spawns, interleaved, to pin their order
let answers = []; // agent_answer_permission args, in order
let answerReply = null; // () => Promise, what the injected answer resolves to
let lifecycle = []; // [command, args] for agent_stop / agent_forget, in order
let lifecycleReply = null; // () => Promise, what those resolve to
let confirms = []; // the confirm dialog's options, in order
let confirmReply = true; // what the injected confirm resolves to

const doc = {
  body: new FakeElement("body"),
  head: new FakeElement("head"),
  activeElement: null,
  createElement: (t) => new FakeElement(t),
  createTextNode: (t) => new FakeText(t),
  getElementById: () => null,
  addEventListener() {},
  removeEventListener() {},
  querySelector: (sel) => doc.body.querySelector(sel),
  querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
};

// ---- fake anchors module (the palette's injectable ⌘↵ seam) -----------------

let anchorState = []; // [{ id, path, agentId, connection }]
let anchorCalls = []; // [verb, ...args] in order
let nextAnchorId = 1;

const fakeAnchors = {
  allAnchors: () => anchorState.slice(),
  connKey: (c) => `${c.user ?? ""}@${c.host}:${c.port ?? 0}`,
  anchorFolder: async (path) => {
    anchorCalls.push(["anchorFolder", path]);
    const a = { id: `anc${nextAnchorId++}`, path, agentId: null, connection: null };
    anchorState.push(a);
    return a.id;
  },
  setActiveAnchor: (id) => {
    anchorCalls.push(["setActiveAnchor", id]);
    log.push(["setActiveAnchor", id]);
  },
  updateAnchor: (id, patch) => {
    anchorCalls.push(["updateAnchor", id, patch]);
    const a = anchorState.find((x) => x.id === id);
    if (a) Object.assign(a, patch);
  },
};

let mod;

beforeAll(async () => {
  // tauri.js may already be in the suite's shared module registry with another
  // file's invoke stub — or not loaded at all, in which case it needs a window
  // to exist. Either way the palette's seams take over both legs below.
  installDelegatingTauri();
  globalThis.window.dispatchEvent = (e) => winEvents.push(e);
  globalThis.document = doc;
  mod = await import("../src/fleetPalette.js");
  mod._setAnchorsForTest(fakeAnchors);
  mod._setFleetFetchForTest(() => {
    fetchCount++;
    return Promise.resolve(fleetReply);
  });
  mod._setRunInNewTabForTest(async (cmd) => {
    ran.push(cmd);
    log.push(["run", cmd]);
  });
  mod._setToastForTest((message, kind) => toasts.push([String(message), kind]));
  // Optional-called so that, before the seam exists, only the answer tests
  // fail rather than the whole file.
  mod._setAnswerForTest?.((args) => {
    answers.push(args);
    return answerReply();
  });
  mod._setLifecycleForTest?.((command, args) => {
    lifecycle.push([command, args]);
    return lifecycleReply();
  });
  mod._setConfirmForTest?.((opts) => {
    confirms.push(opts);
    return Promise.resolve(confirmReply);
  });
  globalThis.navigator = { clipboard: { writeText: (t) => (copied.push(t), Promise.resolve()) } };
});

// ---- fixtures ---------------------------------------------------------------

const NOW = Math.floor(Date.now() / 1000);

const HOSTS = [
  // Deliberately shuffled: remote ahead of local, so the mockup's order
  // (this mac → remote) is proven to come from grouping, not from the wire.
  { key: "ssh:@gpu-box:0", tag: "remote gpu-box", kind: "ssh", conn: { host: "gpu-box" },
    ok: false, stale: true },
  { key: "ssh:@deck.local:0", tag: "remote deck.local", kind: "ssh", conn: { host: "deck.local" },
    ok: true, stale: false },
  { key: "ssh:@studio:0", tag: "remote studio", kind: "ssh", conn: { host: "studio" },
    ok: true, stale: false },
  { key: "local", tag: "this mac", kind: "local", conn: null, ok: true, stale: false },
  // Present but silent — must not render a header.
  { key: "ssh:@empty:0", tag: "remote empty", kind: "ssh", conn: { host: "empty" },
    ok: true, stale: false },
];

const agent = (id, hostKey, host, hostKind, extra = {}) => ({
  id, live: true, pid: 100, bytes: 2048, mtime: NOW - 120,
  hostKey, host, hostKind, stale: false, conn: null,
  state: "working", stateDetail: null, meta: {},
  ...extra,
});

const AGENTS = [
  agent("a1", "local", "this mac", "local", {
    meta: { label: "release notes", cwd: "/Users/hutson/code/term.hut" },
    resumeCommand: "claude --resume s-a1",
  }),
  agent("a2", "local", "this mac", "local", {
    state: "waiting-on-you",
    stateDetail: { reason: "permission", tool: "Bash", command: "cargo sqlx migrate run",
      requestId: "req_a2" },
    mtime: NOW - 38 * 60,
    meta: { label: "schema migration", cwd: "/Users/hutson/code/qflow" },
  }),
  agent("a3", "ssh:@deck.local:0", "remote deck.local", "ssh", {
    state: "finished", stateDetail: { summary: "done" },
    conn: { host: "deck.local" }, live: false, mtime: NOW - 4 * 3600,
    meta: { label: "nightly triage", cwd: "/home/hut/work/term.hut" },
    resumeCommand: "claude --resume s-a3",
  }),
  agent("a4", "ssh:@deck.local:0", "remote deck.local", "ssh", {
    conn: { host: "deck.local" }, mtime: NOW - 72 * 60,
    meta: { label: "docs sweep", cwd: "/home/hut/work/qflow-docs" },
  }),
  agent("a5", "ssh:@gpu-box:0", "remote gpu-box", "ssh", {
    state: "exited", stateDetail: { note: "process gone — transcript kept" },
    conn: { host: "gpu-box" }, live: false, stale: true, mtime: NOW - 2 * 86400,
    meta: { label: "eval run", cwd: "/home/hut/exp/evals" },
  }),
  agent("a6", "ssh:@studio:0", "remote studio", "ssh", {
    state: "error", stateDetail: { message: "boom" },
    conn: { host: "studio" }, live: false,
    meta: { label: "bench", cwd: "/srv/bench" },
  }),
];

const FLEET = { hosts: HOSTS, agents: AGENTS };

/// Let every already-resolved promise in the open/refresh chain settle.
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const pal = () => doc.body.querySelector(".fleet-palette");
const input = () => pal().querySelector(".qopen-input");
const rows = () => pal().querySelectorAll(".qopen-item");
const agentRows = () => rows().filter((r) => r.querySelector(".qopen-name"));
const groups = () => pal().querySelectorAll(".qopen-group");

async function open() {
  fleetReply = FLEET;
  mod.openFleetPalette();
  await settle();
  return pal();
}

beforeEach(() => {
  mod.closeFleetPalette();
  fleetReply = null;
  fetchCount = 0;
  winEvents = [];
  ran = [];
  toasts = [];
  copied = [];
  log = [];
  anchorState = [];
  anchorCalls = [];
  answers = [];
  answerReply = () => Promise.resolve({ sent: true });
  lifecycle = [];
  lifecycleReply = () => Promise.resolve(null);
  confirms = [];
  confirmReply = true;
  doc.body.childNodes = [];
});

// ---- state-chip mapping ------------------------------------------------------

test("the wire states map to the mockup's exact chip labels and classes", () => {
  const want = {
    "working": ["st-working", "working"],
    "waiting-on-you": ["st-wait", "waiting on you"],
    "finished": ["st-done", "finished"],
    "error": ["st-err", "error"],
    "exited": ["st-dead", "exited"],
  };
  for (const [state, [chip, label]] of Object.entries(want)) {
    expect(mod.fleetStateMeta(state).chip).toBe(chip);
    expect(mod.fleetStateMeta(state).label).toBe(label);
  }
});

test("unknown states render as exited — quiet, never alarming", () => {
  expect(mod.fleetStateMeta("wat")).toBe(mod.FLEET_STATE_META.exited);
  expect(mod.fleetStateMeta(undefined).chip).toBe("st-dead");
});

// ---- recency ----------------------------------------------------------------

test("recency is relative while recent", () => {
  const now = Date.UTC(2026, 7, 16, 23, 0, 0);
  const at = (ms) => Math.floor(ms / 1000);
  expect(mod.fleetTime(at(now - 30e3), now)).toBe("now");
  expect(mod.fleetTime(at(now - 2 * 60e3), now)).toBe("2m");
  expect(mod.fleetTime(at(now - 38 * 60e3), now)).toBe("38m");
  expect(mod.fleetTime(at(now - 72 * 60e3), now)).toBe("1h 12m");
  expect(mod.fleetTime(at(now - 2 * 3600e3), now)).toBe("2h");
});

test("recency is clock time for earlier today, whole days beyond", () => {
  // Local-time constructions, since fleetTime renders local clock time.
  const now = new Date(2026, 7, 16, 23, 0, 0).getTime();
  const morning = new Date(2026, 7, 16, 6, 12, 0).getTime() / 1000;
  expect(mod.fleetTime(morning, now)).toBe("6:12 am");
  const afternoon = new Date(2026, 7, 16, 13, 5, 0).getTime() / 1000;
  expect(mod.fleetTime(afternoon, now)).toBe("1:05 pm");
  const twoDays = new Date(2026, 7, 14, 9, 0, 0).getTime() / 1000;
  expect(mod.fleetTime(twoDays, now)).toBe("2d");
  // Older than the relative window but across midnight: never "0d".
  const lateYesterday = new Date(2026, 7, 15, 23, 30, 0).getTime() / 1000;
  const earlyToday = new Date(2026, 7, 16, 3, 0, 0).getTime();
  expect(mod.fleetTime(lateYesterday, earlyToday)).toBe("1d");
});

// ---- filtering --------------------------------------------------------------

test("filter matches label, cwd, and host", () => {
  expect(mod.filterFleet(AGENTS, "release").map((a) => a.id)).toEqual(["a1"]);
  expect(mod.filterFleet(AGENTS, "qflow").map((a) => a.id)).toEqual(["a2", "a4"]);
  expect(mod.filterFleet(AGENTS, "deck").map((a) => a.id)).toEqual(["a3", "a4"]);
  expect(mod.filterFleet(AGENTS, "studio").map((a) => a.id)).toEqual(["a6"]);
});

test("filter matches the ~-shortened cwd and requires every term", () => {
  expect(mod.filterFleet(AGENTS, "~/code").map((a) => a.id)).toEqual(["a1", "a2"]);
  expect(mod.filterFleet(AGENTS, "deck qflow").map((a) => a.id)).toEqual(["a4"]);
  expect(mod.filterFleet(AGENTS, "zzz")).toEqual([]);
  expect(mod.filterFleet(AGENTS, "  ")).toBe(AGENTS);
});

// ---- grouping ---------------------------------------------------------------

test("groups order this mac first, then remote hosts", () => {
  const g = mod.groupFleet(FLEET);
  expect(g.map((x) => x.tag)).toEqual(["this mac", "remote gpu-box", "remote deck.local", "remote studio"]);
  expect(g[0].agents.map((a) => a.id)).toEqual(["a1", "a2"]);
});

test("hosts with nothing to show render no group; staleness rides the host leg", () => {
  const g = mod.groupFleet(FLEET);
  expect(g.find((x) => x.tag === "remote empty")).toBeUndefined();
  expect(g.find((x) => x.tag === "remote gpu-box").stale).toBe(true);
  expect(g.find((x) => x.tag === "this mac").stale).toBe(false);
});

// ---- the open palette -------------------------------------------------------

test("open shows the exact placeholder and fetches the fleet", async () => {
  await open();
  expect(input().placeholder).toBe("agents everywhere — filter by label, cwd, or host");
  expect(fetchCount).toBe(1);
});

test("group headers follow the mockup: plain `this mac`, host-chip `remote` prefix", async () => {
  await open();
  expect(groups().map((g) => g.textContent)).toEqual(
    ["this mac", "remotegpu-box", "remotedeck.local", "remotestudio"]);
  const remote = groups()[1];
  expect(remote.querySelector(".host-chip").textContent).toBe("remote");
  expect(groups()[0].querySelector(".host-chip")).toBeNull();
});

test("rows carry badge · label · cwd · state chip · recency", async () => {
  await open();
  const row = agentRows()[0];
  expect(row.querySelector(".abadge").className).toContain("abadge-working");
  expect(row.querySelector(".qopen-name").textContent).toBe("release notes");
  expect(row.querySelector(".qopen-dir").textContent).toBe("~/code/term.hut");
  expect(row.querySelector(".state-chip").textContent).toBe("working");
  expect(row.querySelector(".state-chip").className).toContain("st-working");
  expect(row.querySelector(".r-time").textContent).toBe("2m");
  // One badge per state down the list (group order: a1 a2 · a5 · a3 a4 · a6).
  const badges = agentRows().map((r) => r.querySelector(".abadge").className);
  expect(badges[1]).toContain("abadge-needs-input");
  expect(badges[2]).toContain("abadge-dead");
  expect(badges[3]).toContain("abadge-done");
  expect(badges[5]).toContain("abadge-error");
});

test("state chips down the list wear the exact vocabulary", async () => {
  await open();
  const chips = agentRows().map((r) => r.querySelector(".state-chip"));
  // group order: a1 a2 (local) · a5 (gpu-box) · a3 a4 (deck) · a6 (studio)
  expect(chips.map((c) => c.textContent)).toEqual(
    ["working", "waiting on you", "exited", "finished", "working", "error"]);
  expect(chips[1].className).toContain("st-wait");
  expect(chips[2].className).toContain("st-dead");
  expect(chips[3].className).toContain("st-done");
  expect(chips[5].className).toContain("st-err");
});

test("footer hints are the mockup's, with the right-aligned provenance note", async () => {
  await open();
  const foot = pal().querySelector(".qopen-foot");
  const spans = foot.children;
  expect(spans[0].textContent).toBe("↵ open");
  expect(spans[1].textContent).toBe("⌘↵ open + anchor");
  expect(spans[2].textContent).toBe("esc close");
  const note = foot.querySelector(".qf-note");
  expect(note.textContent).toBe("status from ~/.term-hut/agents — no attach needed");
});

test("a stale host renders dimmed — group header and rows", async () => {
  await open();
  const gpu = groups()[1];
  expect(gpu.className).toContain("stale");
  const evalRow = agentRows()[2]; // a5, the gpu-box agent
  expect(evalRow.querySelector(".qopen-name").textContent).toBe("eval run");
  expect(evalRow.className).toContain("stale");
  expect(agentRows()[0].className).not.toContain("stale");
});

// ---- the waiting sub-row ----------------------------------------------------

test("selecting the waiting row expands the pending-permission sub-row", async () => {
  await open();
  expect(pal().querySelector(".subrow")).toBeNull(); // a1 selected, no sub-row
  fire(input(), "keydown", { key: "ArrowDown" });
  const sub = pal().querySelector(".subrow");
  expect(sub).not.toBeNull();
  expect(sub.querySelector(".chip").textContent).toBe("cargo sqlx migrate run");
  // The runtime can answer, so the hint points at the answer keys below it —
  // ↵ would resume a second process and leave this one blocked.
  expect(sub.textContent).toBe(
    "Bash cargo sqlx migrate run is waiting for permission — ⌥A allows it once, ⌥D denies it");
  // …and it collapses again when the selection moves on.
  fire(input(), "keydown", { key: "ArrowDown" });
  expect(pal().querySelector(".subrow")).toBeNull();
});

// ---- keyboard ---------------------------------------------------------------

test("↑/↓ move the selection and wrap", async () => {
  await open();
  expect(agentRows()[0].className).toContain("sel");
  fire(input(), "keydown", { key: "ArrowUp" }); // wraps to the last row
  expect(agentRows()[5].className).toContain("sel");
  fire(input(), "keydown", { key: "ArrowDown" }); // wraps back to the first
  expect(agentRows()[0].className).toContain("sel");
});

test("typing filters live and re-selects the first hit", async () => {
  await open();
  input().value = "deck";
  fire(input(), "input");
  expect(agentRows().map((r) => r.querySelector(".qopen-name").textContent)).toEqual(
    ["nightly triage", "docs sweep"]);
  expect(groups().map((g) => g.textContent)).toEqual(["remotedeck.local"]);
  expect(agentRows()[0].className).toContain("sel");
  input().value = "zzz";
  fire(input(), "input");
  expect(agentRows()).toEqual([]);
  expect(pal().querySelector(".qopen-empty").hidden).toBe(false);
});

test("esc closes the palette", async () => {
  await open();
  fire(input(), "keydown", { key: "Escape" });
  expect(pal()).toBeNull();
});

test("↵ resumes the agent's own session in a terminal tab, in its cwd", async () => {
  await open();
  fire(input(), "keydown", { key: "Enter" });
  await settle();
  expect(pal()).toBeNull();
  // The command is the runtime's (fleet.rs stamps it on the entry); the cd is
  // the palette's, because a new tab spawns in the active workspace, which is
  // very often not the agent's.
  expect(ran).toEqual(["cd '/Users/hutson/code/term.hut' && claude --resume s-a1"]);
  // No anchor covered this agent and plain ↵ never creates or rebinds one.
  expect(anchorCalls).toEqual([]);
  // Nobody is left to hear a broadcast: the palette opens the agent itself.
  expect(winEvents.map((e) => e.type)).not.toContain("agent-open");
});

test("⌘↵ opens AND anchors: creates the local anchor, then resumes in it", async () => {
  await open();
  fire(input(), "keydown", { key: "Enter", metaKey: true });
  await settle();
  // Create the anchor, bind the agent to it, and make it active, so the tree
  // and the editor land on the repo the session opens in.
  expect(anchorCalls[0]).toEqual(["anchorFolder", "/Users/hutson/code/term.hut"]);
  const id = anchorCalls[1][1];
  expect(anchorCalls[1]).toEqual(["updateAnchor", id, { agentId: "a1" }]);
  expect(anchorCalls[2]).toEqual(["setActiveAnchor", id]);
  // The tab spawns after the switch, so it opens in the agent's workspace.
  expect(log).toEqual([
    ["setActiveAnchor", id],
    ["run", "cd '/Users/hutson/code/term.hut' && claude --resume s-a1"],
  ]);
  expect(winEvents.map((e) => e.type)).not.toContain("agent-open");
});

test("⌘↵ on a remote agent never mints an SSH anchor silently", async () => {
  await open();
  fire(input(), "keydown", { key: "ArrowUp" }); // wrap to a6, on studio, with no anchor
  fire(input(), "keydown", { key: "Enter", metaKey: true });
  await settle();
  expect(anchorCalls).toEqual([]); // no anchor to activate, none created
});

test("an agent with nothing to resume says so instead of doing nothing", async () => {
  await open();
  fire(input(), "keydown", { key: "ArrowUp" }); // a6: its runtime left no resume line
  fire(input(), "keydown", { key: "Enter" });
  await settle();
  expect(ran).toEqual([]);
  expect(copied).toEqual([]);
  expect(toasts.map(([m]) => m).join("\n")).toContain("can't be resumed");
});

test("a remote agent's resume is copied for its host, not spawned into a local shell", async () => {
  // There is no local tab that would be on deck.local, so hand over the exact
  // line to run there.
  await open();
  for (let i = 0; i < 3; i++) fire(input(), "keydown", { key: "ArrowDown" }); // to a3
  fire(input(), "keydown", { key: "Enter" });
  await settle();
  expect(ran).toEqual([]);
  expect(copied).toEqual(["cd '/home/hut/work/term.hut' && claude --resume s-a3"]);
  expect(toasts.map(([m]) => m).join("\n")).toContain("run it on deck.local");
});

test("a cwd with a quote in it is still one argument", async () => {
  fleetReply = {
    hosts: [HOSTS[3]],
    agents: [agent("q1", "local", "this mac", "local", {
      meta: { label: "quoted", cwd: "/Users/u/it's here" },
      resumeCommand: "claude --resume s-q1",
    })],
  };
  mod.openFleetPalette();
  await settle();
  fire(input(), "keydown", { key: "Enter" });
  await settle();
  expect(ran).toEqual([`cd '/Users/u/it'\\''s here' && claude --resume s-q1`]);
});

test("↵ on an agent whose workspace is already anchored activates that anchor first", async () => {
  anchorState = [
    { id: "aX", path: "/Users/hutson/code/term.hut", agentId: "a1", connection: null },
  ];
  await open();
  fire(input(), "keydown", { key: "Enter" });
  await settle();
  expect(anchorCalls).toEqual([["setActiveAnchor", "aX"]]);
  expect(log).toEqual([
    ["setActiveAnchor", "aX"],
    ["run", "cd '/Users/hutson/code/term.hut' && claude --resume s-a1"],
  ]);
});

test("an SSH agent finds its anchor by cwd + connection identity", async () => {
  anchorState = [
    // Same path on the wrong host must not match…
    { id: "aWrong", path: "/home/hut/work/term.hut", agentId: null,
      connection: { host: "gpu-box" } },
    // …the deck.local anchor does.
    { id: "aDeck", path: "/home/hut/work/term.hut", agentId: null,
      connection: { host: "deck.local" } },
  ];
  await open();
  for (let i = 0; i < 3; i++) fire(input(), "keydown", { key: "ArrowDown" }); // to a3
  fire(input(), "keydown", { key: "Enter", metaKey: true });
  await settle();
  expect(anchorCalls).toEqual([
    ["updateAnchor", "aDeck", { agentId: "a3" }],
    ["setActiveAnchor", "aDeck"],
  ]);
});

// ---- answering a stalled permission prompt ---------------------------------

/// ⌥A / ⌥D as the browser reports them on a Mac: the option layer turns the
/// key into å / ∂, so the palette reads the physical key (e.code).
const optKey = (letter) => ({
  key: letter === "A" ? "å" : "∂",
  code: `Key${letter}`,
  altKey: true,
});

const answerRow = () => pal().querySelector(".answer-row");

test("the selected waiting row offers allow and deny under its permission ask", async () => {
  await open();
  expect(answerRow()).toBeNull(); // a1 is working: nothing to answer
  fire(input(), "keydown", { key: "ArrowDown" }); // a2, waiting on Bash
  const row = answerRow();
  expect(row).not.toBeNull();
  expect(row.className).toContain("subrow");
  expect(row.querySelector(".answer-allow").textContent).toBe("⌥A allow once");
  expect(row.querySelector(".answer-deny").textContent).toBe("⌥D deny");
  // The permission ask itself still comes first.
  expect(pal().querySelector(".subrow")).not.toBe(row);
  fire(input(), "keydown", { key: "ArrowDown" });
  expect(answerRow()).toBeNull();
});

test("⌥A allows the pending tool once, and the palette stays up on a fresh fleet", async () => {
  await open();
  fire(input(), "keydown", { key: "ArrowDown" });
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(answers).toEqual([{ agentId: "a2", decision: "allow", requestId: "req_a2", conn: null }]);
  expect(pal()).not.toBeNull();
  expect(ran).toEqual([]); // answering is not resuming
  expect(fetchCount).toBe(2); // re-read, so the row leaves the waiting state
  expect(toasts).toEqual([["allowed Bash for schema migration", "info"]]);
});

test("clicking allow answers the same way", async () => {
  await open();
  fire(input(), "keydown", { key: "ArrowDown" });
  let prevented = false;
  fire(answerRow().querySelector(".answer-allow"), "mousedown", {
    preventDefault() {
      prevented = true;
    },
  });
  await settle();
  expect(prevented).toBe(true); // the input keeps focus, the palette stays up
  expect(answers).toEqual([{ agentId: "a2", decision: "allow", requestId: "req_a2", conn: null }]);
  expect(pal()).not.toBeNull();
});

test("⌥D denies, and a remote agent's answer goes to its host", async () => {
  fleetReply = {
    hosts: [HOSTS[1]],
    agents: [agent("r1", "ssh:@deck.local:0", "ssh deck.local", "ssh", {
      state: "waiting-on-you",
      stateDetail: { reason: "permission", tool: "Edit", command: "src/lib.rs", requestId: 11 },
      conn: { host: "deck.local" },
      meta: { label: "refactor", cwd: "/home/hut/work/term.hut" },
    })],
  };
  mod.openFleetPalette();
  await settle();
  fire(input(), "keydown", optKey("D"));
  await settle();
  expect(answers).toEqual([
    { agentId: "r1", decision: "deny", requestId: 11, conn: { host: "deck.local" } },
  ]);
  expect(toasts).toEqual([["denied Edit for refactor", "info"]]);
});

test("⌥A and ⌥D do nothing on a row that isn't waiting on a permission", async () => {
  await open(); // a1, working
  fire(input(), "keydown", optKey("A"));
  fire(input(), "keydown", optKey("D"));
  await settle();
  expect(answers).toEqual([]);
  expect(toasts).toEqual([]);
});

test("a runtime that can't answer a prompt gets no answer row and no answer keys", async () => {
  fleetReply = {
    hosts: [HOSTS[3]],
    agents: [agent("g1", "local", "this mac", "local", {
      state: "waiting-on-you",
      stateDetail: { reason: "permission", tool: "Bash", command: "make" },
      capabilities: { answerPermission: false },
      meta: { label: "generic", cwd: "/tmp/g" },
    })],
  };
  mod.openFleetPalette();
  await settle();
  expect(answerRow()).toBeNull();
  // With no answer keys, opening the session is the only way to answer it.
  expect(pal().querySelector(".subrow").textContent).toBe(
    "Bash make is waiting for permission — ↵ opens the session to answer it");
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(answers).toEqual([]);
});

test("an answer that fails says why and leaves the palette up", async () => {
  answerReply = () => Promise.reject("no pending permission request — it may already be answered");
  await open();
  fire(input(), "keydown", { key: "ArrowDown" });
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(answers.length).toBe(1);
  expect(pal()).not.toBeNull();
  expect(toasts).toEqual([[
    "couldn't answer schema migration: no pending permission request — it may already be answered",
    "error",
  ]]);
});

test("an entry from a host without request ids answers with a null requestId", async () => {
  // Older fleet entries carry no requestId; the answer still goes, and the
  // backend answers whatever request is pending, as it always did.
  fleetReply = {
    hosts: [HOSTS[3]],
    agents: [agent("o1", "local", "this mac", "local", {
      state: "waiting-on-you",
      stateDetail: { reason: "permission", tool: "Bash", command: "make" },
      meta: { label: "old", cwd: "/tmp/o" },
    })],
  };
  mod.openFleetPalette();
  await settle();
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(answers).toEqual([{ agentId: "o1", decision: "allow", requestId: null, conn: null }]);
});

test("the success toast names the tool the backend answered, not the stale row", async () => {
  answerReply = () => Promise.resolve({ sent: true, tool: "Write", requestId: "req_a2" });
  await open();
  fire(input(), "keydown", { key: "ArrowDown" });
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(toasts).toEqual([["allowed Write for schema migration", "info"]]);
});

test("a prompt another viewer already answered says so, never \"allowed\"", async () => {
  // The claim guard's structured loss: not an error, and not our answer.
  answerReply = () => Promise.resolve({
    sent: false,
    alreadyAnswered: { host: "deck", at: NOW - 3, state: "answered" },
    message: "already answered from deck 3s ago",
  });
  await open();
  fire(input(), "keydown", { key: "ArrowDown" });
  fire(input(), "keydown", optKey("A"));
  await settle();
  expect(answers.length).toBe(1);
  expect(toasts).toEqual([["already answered from deck 3s ago", "info"]]);
  expect(toasts.some(([m]) => m.startsWith("allowed"))).toBe(false);
  expect(pal()).not.toBeNull();
  expect(fetchCount).toBe(2); // re-read, so the row shows where it stands now
});

test("a waiting row from a stale host offers no answer keys", async () => {
  // Its host stopped answering: the row is the last thing it said, and an
  // answer could only fail against it.
  fleetReply = {
    hosts: [HOSTS[0]],
    agents: [agent("s1", "ssh:@gpu-box:0", "ssh gpu-box", "ssh", {
      state: "waiting-on-you", stale: true,
      stateDetail: { reason: "permission", tool: "Bash", command: "nvidia-smi", requestId: 3 },
      conn: { host: "gpu-box" },
      meta: { label: "evals", cwd: "/home/hut/exp" },
    })],
  };
  mod.openFleetPalette();
  await settle();
  expect(answerRow()).toBeNull();
  expect(pal().querySelector(".subrow").textContent).toBe(
    "Bash nvidia-smi is waiting for permission — ↵ opens the session to answer it");
  fire(input(), "keydown", optKey("A"));
  fire(input(), "keydown", optKey("D"));
  await settle();
  expect(answers).toEqual([]);
});

// ---- stopping and deleting an agent ------------------------------------------

/// ⌥⌫ and ⇧⌥⌫ as the browser reports them.
const stopKey = { key: "Backspace", code: "Backspace", altKey: true };
const deleteKey = { key: "Backspace", code: "Backspace", altKey: true, shiftKey: true };

test("the footer names the stop and delete keys after the mockup's", async () => {
  await open();
  const spans = pal().querySelector(".qopen-foot").children;
  expect(spans[3].textContent).toBe("⌥⌫ stop");
  expect(spans[4].textContent).toBe("⇧⌥⌫ delete");
});

test("⌥⌫ stops the selected running agent and keeps the palette up", async () => {
  await open(); // a1, live on this mac
  fire(input(), "keydown", stopKey);
  await settle();
  expect(lifecycle).toEqual([["agent_stop", { agentId: "a1", conn: null }]]);
  expect(confirms).toEqual([]); // stopping keeps the dir — no confirm
  expect(toasts).toEqual([["stopped release notes", "info"]]);
  expect(pal()).not.toBeNull();
  expect(fetchCount).toBe(2);
  expect(input().value).toBe(""); // swallowed, not a word-delete in the filter
});

test("⌥⌫ on a remote agent stops it on its own host", async () => {
  await open();
  for (let i = 0; i < 4; i++) fire(input(), "keydown", { key: "ArrowDown" }); // a4, deck.local
  fire(input(), "keydown", stopKey);
  await settle();
  expect(lifecycle).toEqual([["agent_stop", { agentId: "a4", conn: { host: "deck.local" } }]]);
});

test("⌥⌫ on an agent that isn't running sends nothing and says so", async () => {
  await open();
  for (let i = 0; i < 3; i++) fire(input(), "keydown", { key: "ArrowDown" }); // a3, finished
  fire(input(), "keydown", stopKey);
  await settle();
  expect(lifecycle).toEqual([]);
  expect(toasts).toEqual([["nightly triage isn't running", "info"]]);
});

test("⇧⌥⌫ deletes the selected agent after the app's confirm", async () => {
  await open();
  for (let i = 0; i < 3; i++) fire(input(), "keydown", { key: "ArrowDown" }); // a3
  fire(input(), "keydown", deleteKey);
  await settle();
  expect(confirms.length).toBe(1);
  expect(confirms[0].title).toBe("Delete this agent?");
  expect(confirms[0].danger).toBe(true);
  expect(confirms[0].confirmLabel).toBe("delete");
  expect(confirms[0].body).toContain("nightly triage");
  expect(confirms[0].body).toContain("~/.term-hut/agents");
  expect(lifecycle).toEqual([["agent_forget", { agentId: "a3", conn: { host: "deck.local" } }]]);
  expect(toasts).toEqual([["deleted nightly triage", "info"]]);
  expect(pal()).not.toBeNull();
});

test("declining the confirm deletes nothing", async () => {
  confirmReply = false;
  await open();
  fire(input(), "keydown", deleteKey);
  await settle();
  expect(confirms.length).toBe(1);
  expect(lifecycle).toEqual([]);
  expect(toasts).toEqual([]);
});

test("a stop or delete that fails says why", async () => {
  lifecycleReply = () => Promise.reject("agent not found");
  await open();
  fire(input(), "keydown", stopKey);
  await settle();
  fire(input(), "keydown", deleteKey);
  await settle();
  expect(lifecycle.map(([c]) => c)).toEqual(["agent_stop", "agent_forget"]);
  expect(toasts).toEqual([
    ["couldn't stop release notes: agent not found", "error"],
    ["couldn't delete release notes: agent not found", "error"],
  ]);
  expect(pal()).not.toBeNull();
});

test("a stale host's agents can't be stopped or deleted from here", async () => {
  await open();
  for (let i = 0; i < 2; i++) fire(input(), "keydown", { key: "ArrowDown" }); // a5, gpu-box (stale)
  fire(input(), "keydown", stopKey);
  fire(input(), "keydown", deleteKey);
  await settle();
  expect(confirms).toEqual([]);
  expect(lifecycle).toEqual([]);
  expect(toasts).toEqual([
    ["eval run is on a host that isn't answering", "info"],
    ["eval run is on a host that isn't answering", "info"],
  ]);
});
