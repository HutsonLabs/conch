// The pairing wizard's safety properties (ui/src/peerPair.js).
//
// Everything pinned here is load-bearing for the trust model in
// docs/plans/peer-pairing.md: SSH is the bootstrap channel *and* the permanent
// fallback, so an anchor without a live SSH connection has no trust root to
// pair from — and the six words are the only thing that upgrades TOFU to
// verified, so they have to reach the screen intact and the safe answer has to
// be the easy one.
//
// bun has no DOM and no Tauri. The wizard only touches `document` at call time,
// so the same minimal-stub approach the markdown/codeBlocks tests use works
// here — plus a `window.__TAURI__` shim installed *before* the module graph is
// imported, which is how tauri.js's own webview branch gets taken with an
// invoke we control (rather than it trying to open a WebSocket).
import { test, expect, beforeAll, beforeEach } from "bun:test";

// --- Fake DOM --------------------------------------------------------------
// Class and tag selectors only; that is all the wizard and a11y.js ask for.

class FakeNode {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.className = "";
    this.children = [];
    this.parent = null;
    this.attrs = {};
    this.style = {};
    this.listeners = new Map();
    this.ownText = "";
    this.focused = false;
    this.classList = {
      add: (c) => {
        this.className = `${this.className} ${c}`.trim();
      },
      remove: () => {},
    };
  }
  get classes() {
    return this.className.split(/\s+/).filter(Boolean);
  }
  get textContent() {
    return this.children.length
      ? this.children.map((c) => c.textContent).join("")
      : this.ownText;
  }
  set textContent(v) {
    this.children = [];
    this.ownText = String(v);
  }
  appendChild(c) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  append(...cs) {
    for (const c of cs) this.appendChild(c);
  }
  replaceChildren(...cs) {
    this.children = [];
    for (const c of cs) this.appendChild(c);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  get isConnected() {
    for (let n = this; n; n = n.parent) if (n === doc.body) return true;
    return false;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  hasAttribute(k) {
    return k in this.attrs;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this.listeners.get(type) ?? [];
    this.listeners.set(type, l.filter((f) => f !== fn));
  }
  click() {
    for (const fn of this.listeners.get("click") ?? []) fn({ target: this });
  }
  focus() {
    doc.activeElement = this;
  }
  matches(sel) {
    return sel.split(",").some((s) => {
      s = s.trim();
      return s.startsWith(".") ? this.classes.includes(s.slice(1)) : this.tag === s;
    });
  }
  descendants() {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
  querySelector(sel) {
    return this.descendants().find((n) => n.matches(sel)) ?? null;
  }
  querySelectorAll(sel) {
    return this.descendants().filter((n) => n.matches(sel));
  }
  closest(sel) {
    for (let n = this; n; n = n.parent) if (n.matches(sel)) return n;
    return null;
  }
}

const doc = {
  body: new FakeNode("body"),
  head: new FakeNode("head"),
  activeElement: null,
  listeners: new Map(),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (t) => Object.assign(new FakeNode("#text"), { ownText: String(t) }),
  addEventListener: (type, fn) => {
    if (!doc.listeners.has(type)) doc.listeners.set(type, []);
    doc.listeners.get(type).push(fn);
  },
  removeEventListener: (type, fn) => {
    doc.listeners.set(type, (doc.listeners.get(type) ?? []).filter((f) => f !== fn));
  },
  querySelector: (sel) => doc.body.querySelector(sel),
  querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
};

/// Fire a document-level key event the way the app's capture-phase listeners
/// see it (Escape is the one this suite drives).
function pressKey(key) {
  for (const fn of doc.listeners.get("keydown") ?? []) {
    fn({ key, stopPropagation() {}, preventDefault() {}, target: doc.body });
  }
}

// --- Fake backend ----------------------------------------------------------

let calls = []; // [cmd, args] in order
let replies = {}; // cmd -> value | (args) => value | Error to throw

function fakeInvoke(cmd, args) {
  calls.push([cmd, args]);
  const r = replies[cmd];
  if (r === undefined) return Promise.reject(new Error(`no stub for ${cmd}`));
  if (r instanceof Error) return Promise.reject(r);
  return Promise.resolve(typeof r === "function" ? r(args) : r);
}

const argsFor = (cmd) => calls.filter(([c]) => c === cmd).map(([, a]) => a);

let peerPair;

beforeAll(async () => {
  globalThis.window = { __TAURI__: { core: { invoke: fakeInvoke }, event: { listen: () => {} } } };
  globalThis.document = doc;
  globalThis.requestAnimationFrame = (fn) => fn();
  peerPair = await import("../src/peerPair.js");
});

beforeEach(() => {
  calls = [];
  replies = {};
  doc.body.children = [];
  doc.listeners.clear(); // a wizard left open by a failing test must not see the next one's keys
  doc.activeElement = null;
});

const ANCHOR = { id: "a1", path: "/srv/app", connection: { host: "studio.local", user: "hut" } };

const OFFER = {
  offerId: "o1",
  sas: ["anchor", "bramble", "cinder", "dovetail", "ember", "fathom"],
  localFingerprint: "SHA256:aaaa",
  remoteFingerprint: "SHA256:bbbb",
  remoteHostname: "studio.local",
};

/// Let every already-resolved promise in the wizard's chain settle. The steps
/// are `await invoke(...)` one after another, so a few turns of the microtask
/// queue is all it takes — no timers are involved.
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const modal = () => doc.querySelector(".peer-modal");
const buttons = () => modal().querySelectorAll("button");
const button = (label) => buttons().find((b) => b.textContent === label) ?? null;
const bodyText = () => modal().textContent;

/// Open the wizard and run it to the six-word step.
async function toSasStep() {
  replies.peer_can_pair = true;
  replies.peer_probe = { fingerprint: "SHA256:bbbb", port: 7421, version: "26.8.37", hostname: "studio.local" };
  replies.peer_begin = OFFER;
  const done = peerPair.openPeerPair(ANCHOR);
  await settle();
  button("Show the words").click();
  await settle();
  // Wrapped: an async function would await a bare promise return, and this one
  // stays pending until the user answers.
  return { done };
}

// --- The hard gate ---------------------------------------------------------

test("a workspace with no working SSH connection cannot be paired", async () => {
  replies.peer_can_pair = false;
  const done = peerPair.openPeerPair(ANCHOR);
  await settle();
  expect(bodyText()).toContain(peerPair.GATE_MESSAGE);
  // The gate is a dead end, not a warning: nothing that could start a pairing
  // was reached, and no button offers to try anyway.
  expect(argsFor("peer_probe")).toHaveLength(0);
  expect(argsFor("peer_begin")).toHaveLength(0);
  expect(buttons().map((b) => b.textContent).sort()).toEqual(["Close", "Set up SSH…"]);
  button("Close").click();
  expect(await done).toBe(false);
});

test("the gate asks the backend every time rather than trusting the caller", async () => {
  replies.peer_can_pair = false;
  peerPair.openPeerPair(ANCHOR);
  await settle();
  expect(argsFor("peer_can_pair")).toEqual([{ anchorId: "a1" }]);
});

test("a gate that fails to answer blocks too", async () => {
  // Erring toward "cannot pair" is the only safe direction: an unanswered gate
  // is not an open one.
  replies.peer_can_pair = new Error("ssh channel closed");
  peerPair.openPeerPair(ANCHOR);
  await settle();
  expect(bodyText()).toContain(peerPair.GATE_MESSAGE);
  expect(bodyText()).toContain("ssh channel closed");
  expect(argsFor("peer_begin")).toHaveLength(0);
});

test("a passed gate goes on to probe, and probing alone opens no offer", async () => {
  replies.peer_can_pair = true;
  replies.peer_probe = { hostname: "studio.local", version: "26.8.37", port: 7421, fingerprint: "SHA256:bbbb" };
  peerPair.openPeerPair(ANCHOR);
  await settle();
  expect(bodyText()).toContain("studio.local");
  // peer_begin puts a prompt on the other machine's screen — it waits for an
  // explicit "show the words".
  expect(argsFor("peer_begin")).toHaveLength(0);
  expect(button("Show the words")).not.toBeNull();
});

// --- The six words ---------------------------------------------------------

test("all six words render, in order, with the host to compare them against", async () => {
  await toSasStep();
  const words = modal().querySelectorAll(".peer-word-t").map((w) => w.textContent);
  expect(words).toEqual(OFFER.sas);
  expect(bodyText()).toContain("studio.local");
  // The instruction to compare is on screen with the words, not behind an OK.
  expect(modal().querySelector(".peer-compare").textContent).toContain("same words");
});

test("the words are numbered so two people can read them out in step", async () => {
  await toSasStep();
  expect(modal().querySelectorAll(".peer-word-n").map((n) => n.textContent))
    .toEqual(["1", "2", "3", "4", "5", "6"]);
});

test("a version-skewed offer says on the approval screen that it will run degraded", async () => {
  // The SSH fallback is silent by design at run time, which is exactly why the
  // approval screen must be loud about it: this is the user's one chance to
  // learn the pair starts degraded rather than diagnosing it later.
  replies.peer_can_pair = true;
  replies.peer_probe = { fingerprint: "SHA256:bbbb", port: 7421, version: "26.9.0", hostname: "studio.local" };
  replies.peer_begin = { ...OFFER, degraded: true, degradationReason: "peer protocol 2 vs 1" };
  peerPair.openPeerPair(ANCHOR);
  await settle();
  button("Show the words").click();
  await settle();
  const note = modal().querySelector(".peer-degraded-note");
  expect(note).not.toBeNull();
  expect(note.textContent).toContain("SSH fallback");
  expect(note.textContent).toContain("peer protocol 2 vs 1");
});

test("a full-strength offer carries no degradation note", async () => {
  await toSasStep();
  expect(modal().querySelector(".peer-degraded-note")).toBeNull();
});

test("rejecting is the focused answer, and approving is not the primary button", async () => {
  await toSasStep();
  const reject = button("They don't match");
  const approve = button("They match — pair");
  expect(doc.activeElement).toBe(reject);
  expect(reject.classes).toContain("primary");
  expect(approve.classes).not.toContain("primary");
});

// --- Answering the offer ---------------------------------------------------

test("reject sends peer_confirm with approved:false and pairs nothing", async () => {
  replies.peer_confirm = { paired: false };
  const { done } = await toSasStep();
  button("They don't match").click();
  await settle();
  expect(argsFor("peer_confirm")).toEqual([{ offerId: "o1", approved: false }]);
  expect(await done).toBe(false);
  expect(modal()).toBeNull(); // the modal is gone, not sitting on an answered offer
});

test("closing the modal on an open offer declines it rather than leaving it up", async () => {
  // The offer holds a prompt on the *other* machine's screen; walking away is
  // an answer, and it is sent as one.
  replies.peer_confirm = { paired: false };
  const { done } = await toSasStep();
  pressKey("Escape");
  await settle();
  expect(argsFor("peer_confirm")).toEqual([{ offerId: "o1", approved: false }]);
  expect(await done).toBe(false);
});

test("approve pairs, and only then does the wizard report success", async () => {
  replies.peer_confirm = { paired: true };
  const { done } = await toSasStep();
  button("They match — pair").click();
  await settle();
  expect(argsFor("peer_confirm")).toEqual([{ offerId: "o1", approved: true }]);
  expect(await done).toBe(true);
});

test("an approval the other side never completed is not a pairing", async () => {
  replies.peer_confirm = { paired: false };
  await toSasStep();
  button("They match — pair").click();
  await settle();
  // The modal deliberately stays up saying which way it failed — approving a
  // pairing that silently didn't happen is the outcome worth being loud about.
  expect(bodyText()).toContain("did not complete");
  expect(bodyText()).toContain("studio.local");
});

// --- Mid-flight exits and re-entry ------------------------------------------

test("cancelling while the offer is opening declines it the moment it arrives", async () => {
  // peer_begin has already put a prompt on the other machine's screen by the
  // time it resolves. If the user walked away first, the late offer must be
  // declined right then — exactly once — not painted into a dead modal and
  // left holding that prompt up until a backend timeout.
  replies.peer_can_pair = true;
  replies.peer_probe = { fingerprint: "SHA256:bbbb", port: 7421, version: "26.8.37", hostname: "studio.local" };
  let releaseBegin;
  replies.peer_begin = () => new Promise((r) => { releaseBegin = r; });
  replies.peer_confirm = { paired: false };
  const done = peerPair.openPeerPair(ANCHOR);
  await settle();
  button("Show the words").click();
  await settle();
  button("Cancel").click();
  expect(await done).toBe(false);
  expect(modal()).toBeNull();
  // Nothing declined yet: at the moment of cancel, no offer existed.
  expect(argsFor("peer_confirm")).toHaveLength(0);
  releaseBegin(OFFER);
  await settle();
  // The stranded offer is declined exactly once, and no six words ever
  // rendered — there is nobody left to compare them.
  expect(argsFor("peer_confirm")).toEqual([{ offerId: "o1", approved: false }]);
  expect(doc.body.querySelectorAll(".peer-word")).toHaveLength(0);
});

test("a second click while the approval is on the wire changes nothing", async () => {
  // The second click of a double-click lands after the first repaints the
  // action row, so it hits whatever occupies that spot by then — drive it at
  // the original button (still wired, just detached), at every button the
  // modal now shows, and at Escape. None of it may retract or re-send the
  // answer, and the wizard must resolve with the backend's outcome.
  let releaseConfirm;
  replies.peer_confirm = () => new Promise((r) => { releaseConfirm = r; });
  const { done } = await toSasStep();
  const approve = button("They match — pair");
  approve.click();
  approve.click();
  buttons().forEach((b) => b.click());
  pressKey("Escape");
  await settle();
  expect(modal()).not.toBeNull(); // still up, still waiting on the backend
  releaseConfirm({ paired: true });
  await settle();
  expect(argsFor("peer_confirm")).toEqual([{ offerId: "o1", approved: true }]);
  expect(await done).toBe(true);
});

test("the blocked state's SSH hand-off opens this workspace's connection, not a blank form", async () => {
  // "Set up SSH…" exists to fix the connection the gate just refused, so it
  // must open the SSH modal in its repair mode over this anchor — fields
  // already carrying where the workspace lives — not the create-a-new-
  // workspace form, whose resolved result would have no taker here.
  replies.peer_can_pair = false;
  replies.ssh_config_hosts = [];
  const done = peerPair.openPeerPair(ANCHOR);
  await settle();
  button("Set up SSH…").click();
  expect(await done).toBe(false);
  // The SSH modal arrives via dynamic import — give it a real tick, not just
  // microtasks.
  await new Promise((r) => setTimeout(r, 10));
  await settle();
  const ssh = doc.querySelector(".ssh-modal");
  expect(ssh).not.toBeNull();
  expect(ssh.querySelector(".modal-title").textContent).toBe("Workspace connection");
  const values = ssh.querySelectorAll("input").map((i) => i.value);
  expect(values).toContain(ANCHOR.connection.host);
  expect(values).toContain(ANCHOR.path);
});

// --- The badge shared with settings and the switcher -----------------------

test("degraded outranks offline and names the fix on the other machine", () => {
  const b = peerPair.peerBadge({ online: true, degraded: true });
  expect(b.label).toBe("degraded");
  expect(b.cls).toContain("degraded");
  expect(b.title).toContain("SSH fallback");
  expect(b.title).toContain("Update the other machine");
  // A degraded peer that is also offline still reads as degraded: that is the
  // state with something to do about it.
  expect(peerPair.peerBadge({ online: false, degraded: true }).label).toBe("degraded");
});

test("online and offline peers read as themselves, and a missing peer says nothing", () => {
  expect(peerPair.peerBadge({ online: true, degraded: false }).label).toBe("direct");
  expect(peerPair.peerBadge({ online: false, degraded: false }).label).toBe("offline");
  expect(peerPair.peerBadge(null)).toBeNull();
});
