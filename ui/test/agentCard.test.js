// Pins the agent fleet card component (ui/src/agentCard.js) to the mockup
// spec (docs/mockups/agentic-os/05-agent-cards.html): every state renders the
// same three-row layout — state changes the badge and the tinted left border,
// never the structure — with the face content, exact button labels, and the
// quick-reply placeholder the mockup shows.
//
// bun has no DOM (see markdown.test.js), and agentCard.js only touches
// `document` at call time through dom.js's helpers, so a small stub is
// enough: createElement/createTextNode, class lists, attributes, events with
// bubbling + stopPropagation, and a class/tag querySelector.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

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
    const props = {};
    this.style = {
      setProperty: (k, v) => (props[k] = String(v)),
      getPropertyValue: (k) => props[k] ?? "",
    };
    this.classList = {
      add: (...cs) => cs.forEach((c) => this._classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
      contains: (c) => this._classes.has(c),
      toggle: (c, f) => {
        const on = f ?? !this._classes.has(c);
        on ? this._classes.add(c) : this._classes.delete(c);
        return on;
      },
    };
  }
  get className() {
    return [...this._classes].join(" ");
  }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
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
  dispatchEvent(ev) {
    let node = this;
    while (node) {
      for (const fn of [...(node._listeners?.[ev.type] ?? [])]) fn(ev);
      if (!ev.bubbles || ev._stopped) break;
      node = node.parentNode;
    }
    return true;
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

const docListeners = {};
globalThis.document = {
  createElement: (t) => new FakeElement(t),
  createTextNode: (t) => new FakeText(t),
  body: new FakeElement("body"),
  addEventListener: (t, fn) => (docListeners[t] ??= []).push(fn),
  removeEventListener: (t, fn) =>
    (docListeners[t] = (docListeners[t] ?? []).filter((f) => f !== fn)),
};

/// Fire a synthetic event on a node — plain object, so stopPropagation is
/// observable by the stub's bubbling walk.
const fire = (node, type, extra = {}) =>
  node.dispatchEvent({
    type,
    bubbles: true,
    target: node,
    stopPropagation() {
      this._stopped = true;
    },
    ...extra,
  });

const docFire = (type, extra = {}) => {
  const ev = {
    type,
    stopPropagation() {},
    preventDefault() {},
    target: { tagName: "BODY" },
    ...extra,
  };
  for (const fn of [...(docListeners[type] ?? [])]) fn(ev);
};

const { renderAgentCard, STATE_META, stateMeta, QUICK_REPLY_PLACEHOLDER } =
  await import("../src/agentCard.js");

const CSS = readFileSync(new URL("../agent-cards.css", import.meta.url), "utf8");

// ---- fixtures ---------------------------------------------------------------

const TAIL = [
  { tool: "Bash", arg: "git log 26.8.35..HEAD --oneline" },
  { tool: "Read", arg: "docs/release-notes/26.8.35.md" },
  { tool: "Bash", arg: "git diff 26.8.35..HEAD --stat -- docs ui" },
  { tool: "Read", arg: "src-tauri/tauri.conf.json" },
  { tool: "Write", arg: "docs/release-notes/26.8.37.md", running: true },
];

const base = (state, extra = {}) => ({
  label: "release notes",
  state,
  cwd: "~/code/term.hut",
  branch: "main",
  diffstat: { add: 24, del: 6 },
  time: "2m",
  tail: TAIL,
  ...extra,
});

const AGENTS = {
  "working": base("working"),
  "needs-permission": base("needs-permission", {
    label: "schema migration",
    ask: {
      tool: "Bash",
      command: "cargo sqlx migrate run",
      sub: "against the staging database in .env — stalled 38m",
    },
  }),
  "needs-question": base("needs-question", {
    label: "fixtures",
    host: "deck.local",
    diffstat: null,
    question: {
      text: "Rotate the prod-shaped fixtures too, or staging only?",
      sub: "staging set rotated · seed checks green so far",
    },
  }),
  "finished": base("finished", {
    label: "nightly triage",
    host: "deck.local",
    summary: {
      text: "Deduped the overnight crash reports into 3 findings — the ws-reconnect flake is real, fix drafted in the diff.",
      sub: "started by cron · ran 22m · 41 files read",
    },
  }),
  "error": base("error", {
    label: "eval run",
    host: "gpu-box",
    diffstat: null,
    error: {
      say: "stopped on an error in shard 3",
      stderr: "CUDA error: out of memory (allocating 4.2 GiB on device 0)",
    },
  }),
  "exited": base("exited", {
    label: "docs sweep",
    host: "deck.local",
    diffstat: null,
    heartbeat: "Thu 11:42 pm — the host went down",
  }),
};

const btnLabels = (root) =>
  root.querySelectorAll("button.ac-btn").map((b) => b.textContent);

// ---- state mapping ----------------------------------------------------------

test("state meta maps all six states; unknown states render as exited", () => {
  expect(Object.keys(STATE_META)).toEqual([
    "working", "needs-permission", "needs-question", "finished", "error", "exited",
  ]);
  expect(stateMeta("working").cls).toBe("is-working");
  expect(stateMeta("needs-permission").cls).toBe("is-needs");
  expect(stateMeta("needs-question").badge).toBe("abadge-needs-input");
  expect(stateMeta("finished").cls).toBe("is-done");
  expect(stateMeta("error").cls).toBe("is-error");
  expect(stateMeta("exited").cls).toBe("is-dead");
  expect(stateMeta("banana")).toBe(STATE_META.exited);
});

// ---- layout invariance ------------------------------------------------------

test("every face is the same three-row shell — state never changes layout", () => {
  for (const agent of Object.values(AGENTS)) {
    const card = renderAgentCard(agent);
    expect(card.classList.contains("acard")).toBe(true);
    expect(card.children.map((c) => c.className.split(" ")[0])).toEqual([
      "ac-head", "ac-body", "ac-vitals",
    ]);
    // The head always carries badge, label, path spacer, the two verbs, time.
    const head = card.children[0];
    expect(head.querySelector(".abadge")).not.toBeNull();
    expect(head.querySelector(".ac-label")).not.toBeNull();
    expect(head.querySelector(".ac-path")).not.toBeNull();
    expect(head.querySelector("button.ac-new")).not.toBeNull();
    expect(head.querySelector("button.ac-open")).not.toBeNull();
    expect(head.querySelector(".ac-time")).not.toBeNull();
    // The body always starts with the activity window.
    expect(card.children[1].children[0].classList.contains("ac-tail")).toBe(true);
  }
});

test("badge and state class carry the state", () => {
  const cases = [
    ["working", "is-working", "abadge-working"],
    ["needs-permission", "is-needs", "abadge-needs-input"],
    ["needs-question", "is-needs", "abadge-needs-input"],
    ["finished", "is-done", "abadge-done"],
    ["error", "is-error", "abadge-error"],
    ["exited", "is-dead", "abadge-dead"],
  ];
  for (const [state, cls, badge] of cases) {
    const card = renderAgentCard(AGENTS[state]);
    expect(card.classList.contains(cls)).toBe(true);
    expect(card.querySelector(".ac-head .abadge") ?? card.querySelector(".abadge"))
      .not.toBeNull();
    expect(card.querySelector(".abadge").classList.contains(badge)).toBe(true);
  }
});

// ---- header -----------------------------------------------------------------

test("header: label, diff chip, verbs with their tooltips, recency", () => {
  const card = renderAgentCard(AGENTS["working"]);
  expect(card.querySelector(".ac-label").textContent).toBe("release notes");
  const diff = card.querySelector(".ac-head .status-diff") ?? card.querySelector(".status-diff");
  expect(diff.querySelector(".dadd").textContent).toBe("+24");
  expect(diff.querySelector(".ddel").textContent).toBe("-6");
  expect(card.querySelector("button.ac-new").getAttribute("data-tip")).toBe("new session here");
  expect(card.querySelector("button.ac-open").getAttribute("data-tip")).toBe("open workspace");
  expect(card.querySelector("button.ac-open").classList.contains("tr")).toBe(true);
  expect(card.querySelector(".ac-time").textContent).toBe("2m");
});

test("remote agents wear the broadcast glyph with the host in the tooltip; local cards don't", () => {
  const remote = renderAgentCard(AGENTS["needs-question"]);
  const rmt = remote.querySelector(".ac-path .rmt") ?? remote.querySelector(".rmt");
  expect(rmt.getAttribute("data-tip")).toBe("remote · ssh deck.local");
  expect(rmt.innerHTML).toContain("<svg");
  const local = renderAgentCard(AGENTS["working"]);
  expect(local.querySelector(".rmt")).toBeNull();
});

test("no diffstat, no diff chip", () => {
  const card = renderAgentCard(AGENTS["error"]);
  expect(card.querySelector(".status-diff")).toBeNull();
});

// ---- faces ------------------------------------------------------------------

test("working face: tool rows only, no actions", () => {
  const card = renderAgentCard(AGENTS["working"]);
  expect(card.querySelectorAll(".trow").length).toBe(5);
  expect(card.querySelector(".ac-actions")).toBeNull();
  expect(card.querySelector(".ac-reply")).toBeNull();
  expect(card.querySelector(".ac-say")).toBeNull();
});

test("permission face: the CLI's own prompt with the CLI's own choices", () => {
  const card = renderAgentCard(AGENTS["needs-permission"]);
  const say = card.querySelector(".ac-say");
  expect(say.textContent).toBe("Bash wants to run cargo sqlx migrate run");
  expect(say.querySelector(".chip").textContent).toBe("cargo sqlx migrate run");
  expect(card.querySelector(".ac-sub").textContent)
    .toBe("against the staging database in .env — stalled 38m");
  expect(btnLabels(card)).toEqual(["allow once", "always", "deny"]);
  const primary = card.querySelectorAll("button.ac-btn.primary");
  expect(primary.length).toBe(1);
  expect(primary[0].textContent).toBe("allow once");
});

test("question face: one-line quick reply with the exact placeholder", () => {
  const card = renderAgentCard(AGENTS["needs-question"]);
  expect(card.querySelector(".ac-say").textContent)
    .toBe("Rotate the prod-shaped fixtures too, or staging only?");
  const input = card.querySelector("input.ac-reply");
  expect(input.getAttribute("placeholder")).toBe("reply — ↵ sends without opening");
  expect(input.getAttribute("placeholder")).toBe(QUICK_REPLY_PLACEHOLDER);
  expect(card.querySelector(".ac-actions")).toBeNull();
});

test("finished face: closing summary leads, then review diff / dismiss", () => {
  const card = renderAgentCard(AGENTS["finished"]);
  const tail = card.querySelector(".ac-tail");
  expect(tail.children[0].classList.contains("ac-say")).toBe(true);
  expect(tail.children[0].textContent).toContain("3 findings");
  expect(tail.children[1].textContent).toBe("started by cron · ran 22m · 41 files read");
  // Only the most recent tool row rides under the summary.
  expect(card.querySelectorAll(".trow").length).toBe(1);
  expect(card.querySelector(".targ").textContent).toBe("docs/release-notes/26.8.37.md");
  expect(btnLabels(card)).toEqual(["review diff", "dismiss"]);
  expect(card.querySelector("button.ac-btn.primary").textContent).toBe("review diff");
});

test("error face: verbatim mono stderr line and try again", () => {
  const card = renderAgentCard(AGENTS["error"]);
  expect(card.querySelector(".ac-say").textContent).toBe("stopped on an error in shard 3");
  expect(card.querySelector(".ac-err").textContent)
    .toBe("CUDA error: out of memory (allocating 4.2 GiB on device 0)");
  expect(btnLabels(card)).toEqual(["try again"]);
  expect(card.querySelector("button.ac-btn.primary").textContent).toBe("try again");
});

test("exited face: quiet, never alarming — and no primary verb", () => {
  const card = renderAgentCard(AGENTS["exited"]);
  expect(card.querySelector(".ac-say").textContent).toBe("process gone — transcript kept");
  expect(card.querySelector(".ac-sub").textContent)
    .toBe("last heartbeat Thu 11:42 pm — the host went down");
  expect(btnLabels(card)).toEqual(["start again", "clean up"]);
  expect(card.querySelector("button.ac-btn.primary")).toBeNull();
});

// ---- actions ----------------------------------------------------------------

test("card click emits details; verb clicks emit their action and never details", () => {
  const seen = [];
  const card = renderAgentCard(AGENTS["needs-permission"], {
    onAction: (action) => seen.push(action),
  });
  fire(card, "click");
  expect(seen).toEqual(["details"]);
  seen.length = 0;
  fire(card.querySelector("button.ac-btn.primary"), "click");
  fire(card.querySelector("button.ac-new"), "click");
  fire(card.querySelector("button.ac-open"), "click");
  expect(seen).toEqual(["allow-once", "new-session", "open-workspace"]);
});

test("permission verbs map to allow-once / allow-always / deny", () => {
  const seen = [];
  const card = renderAgentCard(AGENTS["needs-permission"], {
    onAction: (action) => seen.push(action),
  });
  for (const b of card.querySelectorAll("button.ac-btn")) fire(b, "click");
  expect(seen).toEqual(["allow-once", "allow-always", "deny"]);
});

test("terminal-state verbs map per face", () => {
  const cases = [
    ["finished", ["review-diff", "dismiss"]],
    ["error", ["try-again"]],
    ["exited", ["start-again", "clean-up"]],
  ];
  for (const [state, actions] of cases) {
    const seen = [];
    const card = renderAgentCard(AGENTS[state], { onAction: (a) => seen.push(a) });
    for (const b of card.querySelectorAll("button.ac-btn")) fire(b, "click");
    expect(seen).toEqual(actions);
  }
});

test("quick reply: ↵ sends the trimmed text without opening; empty sends nothing", () => {
  const seen = [];
  const card = renderAgentCard(AGENTS["needs-question"], {
    onAction: (action, agent, value) => seen.push([action, value]),
  });
  const input = card.querySelector("input.ac-reply");
  input.value = "  staging only  ";
  fire(input, "keydown", { key: "Enter" });
  expect(seen).toEqual([["reply", "staging only"]]);
  expect(input.value).toBe("");
  input.value = "   ";
  fire(input, "keydown", { key: "Enter" });
  fire(input, "keydown", { key: "a" });
  expect(seen.length).toBe(1);
});

test("actions also surface as a bubbling agent-card-action CustomEvent", () => {
  const agent = AGENTS["error"];
  const card = renderAgentCard(agent);
  const seen = [];
  card.addEventListener("agent-card-action", (ev) => seen.push(ev.detail));
  fire(card.querySelector("button.ac-btn"), "click");
  expect(seen.length).toBe(1);
  expect(seen[0].action).toBe("try-again");
  expect(seen[0].agent).toBe(agent);
});

// ---- stylesheet invariants --------------------------------------------------

test("the ported stylesheet keeps the card unclipped — tooltips must escape", () => {
  const block = CSS.match(/\.acard\{[^}]*\}/s)?.[0] ?? "";
  expect(block).not.toBe("");
  expect(block).not.toContain("overflow");
  // Inner clipping is done by the body and tail instead.
  expect(CSS).toContain(".ac-body{");
  expect(CSS.match(/\.ac-body\{[^}]*\}/s)[0]).toContain("overflow:hidden");
});

test("state tints ride the left border, badge classes exist for all six faces", () => {
  for (const cls of ["is-working", "is-needs", "is-done", "is-error", "is-dead"]) {
    expect(CSS).toContain(`.acard.${cls}{border-left-color:`);
  }
  for (const b of ["working", "needs-input", "done", "error", "dead"]) {
    expect(CSS).toContain(`.abadge-${b}`);
  }
});
