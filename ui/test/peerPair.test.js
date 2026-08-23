// The pairing wizard's safety properties (ui/src/peerPair.js).
//
// Everything pinned here is load-bearing for the trust model in
// docs/plans/peer-pairing-v2.md. There is no SSH in it and no channel that was
// trusted in advance: the six words ARE the authentication, so they have to
// reach the screen intact, they have to be answerable exactly once, and the
// safe answer has to be the easy one. A session left open holds a prompt on
// somebody else's screen, so every exit must answer it.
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

const TARGET = { host: "10.0.0.7", name: "studio" };

const SESSION = {
  sessionId: "s1",
  sas: ["anchor", "bramble", "cinder", "dovetail", "ember", "fathom"],
  remoteName: "studio",
  remoteFingerprint: "aabbcc",
  initiated: true,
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

/// Open the wizard as the initiator and run it to the six-word step.
async function toSasStep(session = SESSION) {
  replies.peer_pair_start = session;
  const done = peerPair.openPeerPair(TARGET);
  await settle();
  // Wrapped: an async function would await a bare promise return, and this one
  // stays pending until the user answers.
  return { done };
}

// --- Reaching the words ----------------------------------------------------

test("pairing dials the address it was given, with no gate in front of it", async () => {
  // The whole point of v2: no SSH connection is consulted, nothing is asked
  // about a workspace, and the first thing that happens is the dial.
  await toSasStep();
  expect(argsFor("peer_pair_start")).toEqual([{ host: "10.0.0.7", port: null }]);
  expect(argsFor("peer_can_pair")).toHaveLength(0);
});

test("a device that is not expecting anyone is a dead end, not a retry loop", async () => {
  replies.peer_pair_start = new Error("10.0.0.7 is not accepting pairing right now");
  const done = peerPair.openPeerPair(TARGET);
  await settle();
  expect(bodyText()).toContain("not accepting pairing");
  // Nothing on screen offers to force it: the other machine has to open its
  // own window, and no button here can do that.
  expect(buttons().map((b) => b.textContent)).toEqual(["Close"]);
  button("Close").click();
  expect(await done).toBe(false);
});

test("an incoming session shows the same words without anyone pressing anything", async () => {
  const done = peerPair.openPeerOffer({ ...SESSION, initiated: false });
  await settle();
  // No dial: this side is the one that was dialed.
  expect(argsFor("peer_pair_start")).toHaveLength(0);
  expect(modal().querySelectorAll(".peer-word-t").map((w) => w.textContent)).toEqual(SESSION.sas);
  expect(bodyText()).toContain("asking to pair");
  replies.peer_pair_answer = { paired: false };
  button("They don't match").click();
  await settle();
  expect(await done).toBe(false);
});

// --- The six words ---------------------------------------------------------

test("all six words render, in order, with the device to compare them against", async () => {
  await toSasStep();
  const words = modal().querySelectorAll(".peer-word-t").map((w) => w.textContent);
  expect(words).toEqual(SESSION.sas);
  expect(bodyText()).toContain("studio");
  // The instruction to compare is on screen with the words, not behind an OK.
  expect(modal().querySelector(".peer-compare").textContent).toContain("same words");
});

test("the words are numbered so two people can read them out in step", async () => {
  await toSasStep();
  expect(modal().querySelectorAll(".peer-word-n").map((n) => n.textContent))
    .toEqual(["1", "2", "3", "4", "5", "6"]);
});

test("the approval screen promises a direct link, not an SSH one", async () => {
  // The copy is a claim about which wire the user's files will move over.
  // Pairing no longer implies SSH in any state, and saying otherwise here
  // would be the one place a user could reasonably form that belief.
  await toSasStep();
  expect(bodyText()).toContain("no SSH involved");
});

test("rejecting is the focused answer, and approving is not the primary button", async () => {
  await toSasStep();
  const reject = button("They don't match");
  const approve = button("They match — pair");
  expect(doc.activeElement).toBe(reject);
  expect(reject.classes).toContain("primary");
  expect(approve.classes).not.toContain("primary");
});

// --- Answering ---------------------------------------------------------------

test("reject answers the session with approved:false and pairs nothing", async () => {
  replies.peer_pair_answer = { paired: false };
  const { done } = await toSasStep();
  button("They don't match").click();
  await settle();
  expect(argsFor("peer_pair_answer")).toEqual([{ sessionId: "s1", approved: false }]);
  expect(await done).toBe(false);
  expect(modal()).toBeNull(); // gone, not sitting on an answered session
});

test("closing the modal on an open session declines it rather than leaving it up", async () => {
  // The session holds a prompt on the *other* machine's screen; walking away
  // is an answer, and it is sent as one.
  replies.peer_pair_answer = { paired: false };
  const { done } = await toSasStep();
  pressKey("Escape");
  await settle();
  expect(argsFor("peer_pair_answer")).toEqual([{ sessionId: "s1", approved: false }]);
  expect(await done).toBe(false);
});

test("approve pairs, and only then does the wizard report success", async () => {
  replies.peer_pair_answer = { paired: true, id: "peer-aabbcc" };
  const { done } = await toSasStep();
  button("They match — pair").click();
  await settle();
  expect(argsFor("peer_pair_answer")).toEqual([{ sessionId: "s1", approved: true }]);
  expect(await done).toBe(true);
});

test("an approval the other side declined is not a pairing, and says whose no it was", async () => {
  replies.peer_pair_answer = { paired: false, reason: "studio declined the pairing" };
  await toSasStep();
  button("They match — pair").click();
  await settle();
  // The modal deliberately stays up saying which way it failed — approving a
  // pairing that silently didn't happen is the outcome worth being loud about.
  expect(bodyText()).toContain("did not complete");
  expect(bodyText()).toContain("studio declined");
});

// --- Mid-flight exits and re-entry ------------------------------------------

test("cancelling while the dial is in flight declines the session the moment it lands", async () => {
  // By the time peer_pair_start resolves it has already put a prompt on the
  // other machine's screen. If the user walked away first, the late session
  // must be declined right then — exactly once — not painted into a dead modal
  // and left holding that prompt up until a backend timeout.
  let releaseStart;
  replies.peer_pair_start = () => new Promise((r) => { releaseStart = r; });
  replies.peer_pair_answer = { paired: false };
  const done = peerPair.openPeerPair(TARGET);
  await settle();
  button("Cancel").click();
  expect(await done).toBe(false);
  expect(modal()).toBeNull();
  // Nothing declined yet: at the moment of cancel, no session existed.
  expect(argsFor("peer_pair_answer")).toHaveLength(0);
  releaseStart(SESSION);
  await settle();
  // The stranded session is declined exactly once, and no six words ever
  // rendered — there is nobody left to compare them.
  expect(argsFor("peer_pair_answer")).toEqual([{ sessionId: "s1", approved: false }]);
  expect(doc.body.querySelectorAll(".peer-word")).toHaveLength(0);
});

test("a second click while the answer is on the wire changes nothing", async () => {
  // The second click of a double-click lands after the first repaints the
  // action row, so it hits whatever occupies that spot by then — drive it at
  // the original button (still wired, just detached), at every button the
  // modal now shows, and at Escape. None of it may retract or re-send the
  // answer, and the wizard must resolve with the backend's outcome.
  let releaseAnswer;
  replies.peer_pair_answer = () => new Promise((r) => { releaseAnswer = r; });
  const { done } = await toSasStep();
  const approve = button("They match — pair");
  approve.click();
  approve.click();
  buttons().forEach((b) => b.click());
  pressKey("Escape");
  await settle();
  expect(modal()).not.toBeNull(); // still up, still waiting on the backend
  releaseAnswer({ paired: true });
  await settle();
  expect(argsFor("peer_pair_answer")).toEqual([{ sessionId: "s1", approved: true }]);
  expect(await done).toBe(true);
});

// --- The badge shared with settings and the switcher -----------------------

test("a version-skewed device outranks offline and names the fix on the other machine", () => {
  const b = peerPair.peerBadge({ online: true, degraded: true });
  expect(b.label).toBe("needs update");
  expect(b.cls).toContain("degraded");
  expect(b.title).toContain("Update the older machine");
  // The backend's own reason wins when it has one: it names the version.
  expect(peerPair.peerBadge({ degraded: true, degradedReason: "on 26.8.1" }).title)
    .toBe("on 26.8.1");
  // A skewed device that is also offline still reads as skewed: that is the
  // state with something to do about it.
  expect(peerPair.peerBadge({ online: false, degraded: true }).label).toBe("needs update");
});

test("a reachable device reads as remote, and nothing claims an SSH fallback", () => {
  const online = peerPair.peerBadge({ online: true, degraded: false });
  expect(online.label).toBe("remote");
  const offline = peerPair.peerBadge({ online: false, degraded: false });
  expect(offline.label).toBe("offline");
  // The old copy told the user their work would keep flowing over SSH. It
  // won't, and a badge that says so would be the app lying about which wire
  // the files are on.
  expect(`${online.title} ${offline.title}`).not.toContain("SSH");
  expect(peerPair.peerBadge(null)).toBeNull();
});
