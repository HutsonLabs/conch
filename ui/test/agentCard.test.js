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

const {
  renderAgentCard, STATE_META, stateMeta, QUICK_REPLY_PLACEHOLDER,
  clampPct, fmtTok, ctxTip, windowTip, effortTip, permTip,
  TAIL_LINES, tailWindow,
  renderAgentDetails, openAgentDetails,
  renderAgentListRow, quickAction, dirDisplay, LRM,
  caps, runtimeLabel, resumeTip,
} = await import("../src/agentCard.js");

const CSS = readFileSync(new URL("../agent-cards.css", import.meta.url), "utf8");

// ---- fixtures ---------------------------------------------------------------

const TAIL = [
  { tool: "Bash", arg: "git log 26.8.35..HEAD --oneline" },
  { tool: "Read", arg: "docs/release-notes/26.8.35.md" },
  { tool: "Bash", arg: "git diff 26.8.35..HEAD --stat -- docs ui" },
  { tool: "Read", arg: "src-tauri/tauri.conf.json" },
  { tool: "Write", arg: "docs/release-notes/26.8.37.md", running: true },
];

const USAGE = {
  ctx: { percent: 42, used: 84000, limit: 200000, runTokens: 12800 },
  fiveHour: { percent: 34, resets: "1h 12m" },
  week: { percent: 72, resets: "Thu 9am" },
};

const base = (state, extra = {}) => ({
  label: "release notes",
  state,
  cwd: "~/code/term.hut",
  branch: "main",
  diffstat: { add: 24, del: 6 },
  time: "2m",
  tail: TAIL,
  model: "fable-5",
  effort: "medium",
  permissionMode: "acceptEdits",
  usage: USAGE,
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
  expect(card.querySelector("button.ac-open").getAttribute("data-tip")).toBe("open project");
  expect(card.querySelector("button.ac-open").classList.contains("tr")).toBe(true);
  expect(card.querySelector(".ac-time").textContent).toBe("2m");
});

test("remote agents wear the broadcast glyph with the host in the tooltip; local cards don't", () => {
  const remote = renderAgentCard(AGENTS["needs-question"]);
  const rmt = remote.querySelector(".ac-path .rmt") ?? remote.querySelector(".rmt");
  expect(rmt.getAttribute("data-tip")).toBe("remote server deck.local");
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

test("finished face: closing summary leads, then review diff / delete", () => {
  const card = renderAgentCard(AGENTS["finished"]);
  const tail = card.querySelector(".ac-tail");
  expect(tail.children[0].classList.contains("ac-say")).toBe(true);
  expect(tail.children[0].textContent).toContain("3 findings");
  expect(tail.children[1].textContent).toBe("started by cron · ran 22m · 41 files read");
  // Only the most recent tool row rides under the summary.
  expect(card.querySelectorAll(".trow").length).toBe(1);
  expect(card.querySelector(".targ").textContent).toBe("docs/release-notes/26.8.37.md");
  expect(btnLabels(card)).toEqual(["review diff", "delete"]);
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
  expect(btnLabels(card)).toEqual(["start again", "delete"]);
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
    ["finished", ["review-diff", "forget"]],
    ["error", ["try-again"]],
    ["exited", ["start-again", "forget"]],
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

// ---- activity zone ----------------------------------------------------------

test("tailWindow keeps the last five entries, oldest first", () => {
  const long = Array.from({ length: 9 }, (_, i) => ({ tool: "Bash", arg: `cmd ${i}` }));
  expect(TAIL_LINES).toBe(5);
  const win = tailWindow(long);
  expect(win.length).toBe(5);
  expect(win.map((t) => t.arg)).toEqual(["cmd 4", "cmd 5", "cmd 6", "cmd 7", "cmd 8"]);
  expect(tailWindow(long.slice(0, 3)).length).toBe(3);
  expect(tailWindow([])).toEqual([]);
  expect(tailWindow(null)).toEqual([]);
});

test("a card with a long tail draws exactly the five-line window", () => {
  const long = Array.from({ length: 12 }, (_, i) => ({ tool: "Read", arg: `file-${i}.rs` }));
  const card = renderAgentCard(base("working", { tail: long }));
  const rows = card.querySelectorAll(".trow");
  expect(rows.length).toBe(5);
  expect(rows[0].querySelector(".targ").textContent).toBe("file-7.rs");
  expect(rows[4].querySelector(".targ").textContent).toBe("file-11.rs");
});

test("the running row wears the run dot; settled rows the ok dot", () => {
  const card = renderAgentCard(AGENTS["working"]);
  const dots = card.querySelectorAll(".tdot");
  expect(dots.slice(0, 4).every((d) => d.classList.contains("ok"))).toBe(true);
  const last = dots[4];
  expect(last.classList.contains("run")).toBe(true);
  expect(last.classList.contains("ok")).toBe(false);
  // and the row carries the name + mono argument the mockup shows
  const row = card.querySelectorAll(".trow")[4];
  expect(row.querySelector(".tname").textContent).toBe("Write");
  expect(row.querySelector(".targ").textContent).toBe("docs/release-notes/26.8.37.md");
});

test("the tail window is bottom-anchored and clipped by the stylesheet", () => {
  const block = CSS.match(/\.ac-tail\{[^}]*\}/s)?.[0] ?? "";
  expect(block).toContain("overflow:hidden");
  expect(block).toContain("justify-content:flex-end");
  expect(block).toContain("mask-image");
});

// ---- vitals -----------------------------------------------------------------

test("token counts format the way the mockup writes them", () => {
  expect(fmtTok(84000)).toBe("84k");
  expect(fmtTok(200000)).toBe("200k");
  expect(fmtTok(12800)).toBe("12.8k");
  expect(fmtTok(81400)).toBe("81.4k");
  expect(fmtTok(143200)).toBe("143.2k");
  expect(fmtTok(612000)).toBe("612k");
  expect(fmtTok(950)).toBe("950");
  expect(fmtTok(1_200_000)).toBe("1.2M");
  expect(fmtTok("84k")).toBe("84k"); // preformatted records pass through
  expect(fmtTok(null)).toBe("");
});

test("ring percent mapping clamps to 0–100 and rounds, like usage.js", () => {
  expect(clampPct(42)).toBe(42);
  expect(clampPct(61.4)).toBe(61);
  expect(clampPct(150)).toBe(100);
  expect(clampPct(-5)).toBe(0);
  expect(clampPct(null)).toBe(0);
  expect(clampPct(NaN)).toBe(0);
});

test("tooltip text matches the mockup exactly", () => {
  expect(ctxTip({ percent: 42, used: 84000, limit: 200000, runTokens: 12800 }))
    .toBe("42% · 84k / 200k · run 12.8k tok");
  expect(ctxTip({ percent: 61, used: 122000, limit: 200000, runTokens: 81400 }))
    .toBe("61% · 122k / 200k · run 81.4k tok");
  expect(windowTip({ percent: 34, resets: "1h 12m" })).toBe("34% · resets 1h 12m");
  expect(windowTip({ percent: 72, resets: "Thu 9am" })).toBe("72% · resets Thu 9am");
  expect(effortTip("high")).toBe("effort · high");
  expect(permTip("acceptEdits")).toBe("permission · acceptEdits");
});

test("tooltips drop the parts the record doesn't carry", () => {
  expect(ctxTip({ percent: 42 })).toBe("42%");
  expect(ctxTip({ percent: 42, runTokens: 12800 })).toBe("42% · run 12.8k tok");
  expect(windowTip({ percent: 34 })).toBe("34%");
  expect(ctxTip()).toBe("0%");
});

test("vitals row keeps the composer's order — chip, ctx/5h/wk, icons, hint", () => {
  const card = renderAgentCard(AGENTS["working"]);
  const vitals = card.children[2];
  expect(vitals.children.map((c) => c.className.split(" ")[0])).toEqual([
    "model-chip", "m", "m", "m", "vgroup", "hint",
  ]);
  expect(vitals.children[0].textContent).toBe("fable-5");
  const meters = vitals.querySelectorAll(".m");
  expect(meters.map((m) => m.querySelector(".ml").textContent)).toEqual(["ctx", "5h", "wk"]);
  expect(meters.map((m) => m.getAttribute("data-tip"))).toEqual([
    "42% · 84k / 200k · run 12.8k tok",
    "34% · resets 1h 12m",
    "72% · resets Thu 9am",
  ]);
  expect(vitals.querySelector(".hint").textContent).toBe("click for details");
});

test("rings carry their percent as --p", () => {
  const card = renderAgentCard(AGENTS["working"]);
  const rings = card.querySelectorAll(".ring");
  expect(rings.length).toBe(3);
  expect(rings.map((r) => r.style.getPropertyValue("--p"))).toEqual(["42", "34", "72"]);
});

test("effort and permission icons sit in the vgroup, numbers in tooltips only", () => {
  const card = renderAgentCard(AGENTS["needs-permission"]);
  const group = card.querySelector(".vgroup");
  const icons = group.querySelectorAll(".vico");
  expect(icons.length).toBe(2);
  expect(icons[0].getAttribute("data-tip")).toBe("effort · medium");
  expect(icons[0].innerHTML).toContain("<svg");
  expect(icons[1].getAttribute("data-tip")).toBe("permission · acceptEdits");
  // the right-edge icon keeps its tooltip inside the card
  expect(icons[1].classList.contains("tr")).toBe(true);
  // labels only on the face — the numbers never appear as text
  expect(group.textContent).toBe("");
});

test("a record with no usage still renders the strip — layout, not data, is fixed", () => {
  const card = renderAgentCard(base("working", { usage: null, model: null, effort: null, permissionMode: null }));
  const vitals = card.children[2];
  expect(vitals.classList.contains("ac-vitals")).toBe(true);
  expect(vitals.querySelectorAll(".ring").length).toBe(0);
  expect(vitals.querySelector(".hint").textContent).toBe("click for details");
});

// ---- details overlay --------------------------------------------------------

// The mockup's schema-migration overlay, field for field.
const OVL_AGENT = {
  label: "schema migration",
  state: "needs-permission",
  cwd: "~/code/qflow",
  branch: "migrate-v9",
  diffstat: { add: 183, del: 42 },
  ask: {
    tool: "Bash",
    command: "cargo sqlx migrate run",
    sub: "against the staging database in .env — stalled 38m",
  },
  model: "fable-5",
  effort: "high",
  permissionMode: "acceptEdits",
  usage: {
    ctx: { percent: 61, used: 122000, limit: 200000, runTokens: 81400 },
    fiveHour: { percent: 34, resets: "1h 12m", resetsLong: "in 1h 12m (3:47 pm)" },
    week: { percent: 72, resets: "Thu 9am", resetsLong: "Thu 9am (in 3d)" },
    tokens: { total: 81400, input: 48100, output: 33300, cacheRead: 612000 },
  },
  started: { at: "9:41 am", by: "by you, from this mac" },
  turn: 12,
  cliVersion: "2.1.233",
  agentDir: "~/.term-hut/agents/ag_x2c81mfq0d/",
  prompt: "apply the v9 schema migration to staging and verify the seed data still loads",
  activity: [
    { tool: "Read", arg: "migrations/0009_orders_split.sql" },
    { tool: "Edit", arg: "migrations/0009_orders_split.sql" },
    { tool: "Bash", arg: "cargo sqlx prepare --check" },
    { tool: "Bash", arg: "cargo sqlx migrate run — waiting for permission", running: true },
  ],
};

const rowByKey = (root, key) =>
  root.querySelectorAll(".ovl-row").find((r) => r.querySelector(".k").textContent === key);

test("overlay head: badge · label · state chip · esc ✕", () => {
  const ovl = renderAgentDetails(OVL_AGENT);
  expect(ovl.classList.contains("ovl-wrap")).toBe(true);
  const head = ovl.querySelector(".ovl-head");
  expect(head.querySelector(".abadge").classList.contains("abadge-needs-input")).toBe(true);
  expect(head.querySelector(".t").textContent).toBe("schema migration");
  const chip = head.querySelector(".state-chip");
  expect(chip.classList.contains("st-wait")).toBe(true);
  expect(chip.textContent).toBe("waiting on you");
  expect(head.querySelector("button.x").textContent).toBe("esc ✕");
});

test("pending-ask block: the CLI's prompt, its choices, and the explicit exit", () => {
  const ovl = renderAgentDetails(OVL_AGENT);
  const ask = ovl.querySelector(".ovl-ask");
  expect(ask.querySelector(".ac-say").textContent).toBe("Bash wants to run cargo sqlx migrate run");
  expect(ask.querySelector(".ac-sub").textContent)
    .toBe("against the staging database in .env — stalled 38m");
  expect(ask.querySelectorAll("button.ac-btn").map((b) => b.textContent))
    .toEqual(["allow once", "always", "deny"]);
  const open = ask.querySelector("button.ac-open");
  expect(open.innerHTML).toContain("open project");
});

test("a question overlay carries the quick reply in its ask block", () => {
  const seen = [];
  const ovl = renderAgentDetails(AGENTS["needs-question"], {
    onAction: (a, _agent, v) => seen.push([a, v]),
  });
  const input = ovl.querySelector(".ovl-ask").querySelector("input.ac-reply");
  expect(input.getAttribute("placeholder")).toBe(QUICK_REPLY_PLACEHOLDER);
  input.value = "staging only";
  fire(input, "keydown", { key: "Enter" });
  expect(seen).toEqual([["reply", "staging only"]]);
});

test("overlay omits the ask block outside the needs-input states", () => {
  expect(renderAgentDetails(AGENTS["working"]).querySelector(".ovl-ask")).toBeNull();
  expect(renderAgentDetails(AGENTS["finished"]).querySelector(".ovl-ask")).toBeNull();
});

test("usage section: context, both windows with long resets, token breakdown", () => {
  const ovl = renderAgentDetails(OVL_AGENT);
  expect(rowByKey(ovl, "context").querySelector(".v").textContent).toBe("61% · 122k / 200k");
  expect(rowByKey(ovl, "5h window").querySelector(".v").textContent)
    .toBe("34% · resets in 1h 12m (3:47 pm)");
  expect(rowByKey(ovl, "weekly").querySelector(".v").textContent)
    .toBe("72% · resets Thu 9am (in 3d)");
  expect(rowByKey(ovl, "tokens").querySelector(".v").textContent)
    .toBe("81.4k total · 48.1k in · 33.3k out · 612k cache-read");
  // the percent rows carry rings like the card face
  expect(rowByKey(ovl, "context").querySelector(".ring").style.getPropertyValue("--p")).toBe("61");
});

test("run section: model+effort, permission, location, provenance, cli, agent dir", () => {
  const ovl = renderAgentDetails(OVL_AGENT);
  expect(rowByKey(ovl, "model").querySelector(".v").textContent).toBe("fable-5 high effort");
  expect(rowByKey(ovl, "model").querySelector(".model-chip").textContent).toBe("fable-5");
  expect(rowByKey(ovl, "permission mode").querySelector(".v").textContent).toBe("acceptEdits");
  const loc = rowByKey(ovl, "location");
  expect(loc.querySelector(".v").textContent).toBe("this mac · ~/code/qflow · migrate-v9+183-42");
  expect(loc.querySelector(".status-diff").querySelector(".dadd").textContent).toBe("+183");
  expect(rowByKey(ovl, "started").querySelector(".v").textContent)
    .toBe("9:41 am · by you, from this mac · turn 12");
  expect(rowByKey(ovl, "cli").querySelector(".v").textContent).toBe("Claude Code v2.1.233");
  expect(rowByKey(ovl, "agent dir").querySelector(".v").textContent)
    .toBe("~/.term-hut/agents/ag_x2c81mfq0d/");
});

test("a remote agent's location leads with its remote host tag", () => {
  const ovl = renderAgentDetails(AGENTS["needs-question"]);
  expect(rowByKey(ovl, "location").querySelector(".v").textContent)
    .toBe("remote deck.local · ~/code/term.hut · main");
});

test("recent activity: the original ask, then the transcript's tool rows", () => {
  const ovl = renderAgentDetails(OVL_AGENT);
  const sects = ovl.querySelectorAll(".ovl-sect").map((s) => s.textContent);
  expect(sects).toEqual(["usage", "run", "recent activity"]);
  const msg = ovl.querySelector(".msg.user");
  expect(msg.textContent)
    .toBe("apply the v9 schema migration to staging and verify the seed data still loads");
  const rows = ovl.querySelector(".ovl-body").querySelectorAll(".trow");
  expect(rows.length).toBe(4);
  expect(rows[3].querySelector(".tdot").classList.contains("run")).toBe(true);
  expect(rows[3].querySelector(".targ").textContent)
    .toBe("cargo sqlx migrate run — waiting for permission");
});

test("footer exact: keys on the left, the not-attached note on the right", () => {
  const foot = renderAgentDetails(OVL_AGENT).querySelector(".ovl-foot");
  expect(foot.children.map((c) => c.textContent)).toEqual([
    "↵ allow once", "o open project", "n new session", "esc close",
    "read from the agent dir — still not attached",
  ]);
  expect(foot.children[4].classList.contains("right")).toBe(true);
  // no pending answer, no ↵ hint
  const plain = renderAgentDetails(AGENTS["working"]).querySelector(".ovl-foot");
  expect(plain.children.map((c) => c.textContent)).toEqual([
    "o open project", "n new session", "esc close",
    "read from the agent dir — still not attached",
  ]);
});

test("openAgentDetails mounts, esc closes, and the key listener is released", () => {
  const host = new FakeElement("div");
  let closed = 0;
  openAgentDetails(OVL_AGENT, { host, onClose: () => closed++ });
  expect(host.querySelector(".ovl")).not.toBeNull();
  docFire("keydown", { key: "Escape" });
  expect(host.querySelector(".ovl")).toBeNull();
  expect(closed).toBe(1);
  docFire("keydown", { key: "Escape" });
  expect(closed).toBe(1); // listener removed with the overlay
});

test("x button and scrim click close; clicks inside the card do not", () => {
  const host = new FakeElement("div");
  let closed = 0;
  openAgentDetails(OVL_AGENT, { host, onClose: () => closed++ });
  fire(host.querySelector(".ovl-body"), "click");
  expect(closed).toBe(0);
  fire(host.querySelector("button.x"), "click");
  expect(closed).toBe(1);
  openAgentDetails(OVL_AGENT, { host, onClose: () => closed++ });
  fire(host.querySelector(".ovl-wrap"), "click"); // target is the scrim itself
  expect(closed).toBe(2);
});

test("overlay keys: o and n emit their verbs, ↵ answers a pending ask — never while typing", () => {
  const host = new FakeElement("div");
  const seen = [];
  const close = openAgentDetails(OVL_AGENT, { host, onAction: (a) => seen.push(a) });
  docFire("keydown", { key: "o" });
  docFire("keydown", { key: "n" });
  docFire("keydown", { key: "Enter" });
  expect(seen).toEqual(["open-workspace", "new-session", "allow-once"]);
  seen.length = 0;
  docFire("keydown", { key: "o", target: { tagName: "INPUT" } });
  docFire("keydown", { key: "Enter", target: { tagName: "INPUT" } });
  expect(seen).toEqual([]);
  close();
  // ↵ only answers when there is a pending permission ask
  const seen2 = [];
  const close2 = openAgentDetails(AGENTS["working"], { host, onAction: (a) => seen2.push(a) });
  docFire("keydown", { key: "Enter" });
  expect(seen2).toEqual([]);
  close2();
});

test("opening the workspace from the overlay is the explicit button, never a side effect", () => {
  const host = new FakeElement("div");
  const seen = [];
  const close = openAgentDetails(OVL_AGENT, { host, onAction: (a) => seen.push(a) });
  fire(host.querySelector(".ovl-body"), "click");
  fire(rowByKey(host, "location"), "click");
  expect(seen).toEqual([]);
  fire(host.querySelector(".ovl-ask").querySelector("button.ac-open"), "click");
  expect(seen).toEqual(["open-workspace"]);
  close();
});

// ---- list rows --------------------------------------------------------------

test("quick action maps state → one verb; working and exited rows carry none", () => {
  expect(quickAction("needs-permission")).toEqual({ label: "allow once", action: "allow-once", primary: true });
  expect(quickAction("needs-question")).toEqual({ label: "reply", action: "reply" });
  expect(quickAction("error")).toEqual({ label: "try again", action: "try-again" });
  expect(quickAction("finished")).toEqual({ label: "review diff", action: "review-diff", primary: true });
  expect(quickAction("working")).toBeNull();
  expect(quickAction("exited")).toBeNull();
});

test("row cells sit in the table's order, right cells fixed by class", () => {
  const row = renderAgentListRow(AGENTS["needs-permission"]);
  expect(row.classList.contains("lrow")).toBe(true);
  expect(row.classList.contains("is-needs")).toBe(true);
  expect(row.children.map((c) => c.className.split(" ")[0])).toEqual([
    "abadge", "l-label", "l-place", "l-act", "ac-btn", "l-ctx",
    "l-model", "l-state", "r-time", "ac-new", "ac-open",
  ]);
  // working rows: the same order, minus the quick action
  const plain = renderAgentListRow(AGENTS["working"]);
  expect(plain.children.map((c) => c.className.split(" ")[0])).toEqual([
    "abadge", "l-label", "l-place", "l-act", "l-ctx",
    "l-model", "l-state", "r-time", "ac-new", "ac-open",
  ]);
});

test("row identity: badge, label, place with lrm-guarded dir and branch, diff chip", () => {
  const row = renderAgentListRow(AGENTS["needs-permission"]);
  expect(row.querySelector(".abadge").classList.contains("abadge-needs-input")).toBe(true);
  expect(row.querySelector(".l-label").textContent).toBe("schema migration");
  const place = row.querySelector(".l-place");
  // dir keeps its END via the CSS rtl trick; the lrm guards stop the
  // punctuation from migrating
  expect(dirDisplay("~/code/qflow")).toBe("‎~/code/qflow‎");
  expect(LRM).toBe("‎");
  const dir = place.querySelector(".dir");
  expect(dir.textContent.startsWith(LRM)).toBe(true);
  expect(dir.textContent.endsWith(LRM)).toBe(true);
  expect(dir.textContent.slice(1, -1)).toBe("~/code/term.hut");
  expect(place.querySelector(".branch").textContent).toBe("main");
  expect(place.querySelector(".status-diff").querySelector(".dadd").textContent).toBe("+24");
});

test("remote rows carry the broadcast glyph inside the place cell", () => {
  const row = renderAgentListRow(AGENTS["needs-question"]);
  const rmt = row.querySelector(".l-place").querySelector(".rmt");
  expect(rmt.getAttribute("data-tip")).toBe("remote server deck.local");
  expect(renderAgentListRow(AGENTS["working"]).querySelector(".rmt")).toBeNull();
});

test("the activity cell folds the card's window to its last line, per state", () => {
  const perm = renderAgentListRow(AGENTS["needs-permission"]).querySelector(".l-act");
  expect(perm.querySelector(".txt").textContent).toBe("Bash wants to run cargo sqlx migrate run");
  expect(perm.querySelector(".txt").querySelector(".chip")).not.toBeNull();
  const q = renderAgentListRow(AGENTS["needs-question"]).querySelector(".l-act");
  expect(q.querySelector(".txt").textContent).toBe("Rotate the prod-shaped fixtures too, or staging only?");
  const err = renderAgentListRow(AGENTS["error"]).querySelector(".l-act");
  expect(err.querySelector(".err").textContent)
    .toBe("CUDA error: out of memory (allocating 4.2 GiB on device 0)");
  const work = renderAgentListRow(AGENTS["working"]).querySelector(".l-act");
  expect(work.querySelector(".tdot").classList.contains("run")).toBe(true);
  expect(work.querySelector(".tname").textContent).toBe("Write");
  expect(work.querySelector(".targ").textContent).toBe("docs/release-notes/26.8.37.md");
  const dead = renderAgentListRow(AGENTS["exited"]).querySelector(".l-act");
  expect(dead.querySelector(".txt").textContent)
    .toBe("process gone — transcript kept · last heartbeat Thu 11:42 pm — the host went down");
});

test("quick action buttons: label, primary-ness, and the mapped action", () => {
  const cases = [
    ["needs-permission", "allow once", true, "allow-once"],
    ["needs-question", "reply", false, "reply"],
    ["error", "try again", false, "try-again"],
    ["finished", "review diff", true, "review-diff"],
  ];
  for (const [state, label, primary, action] of cases) {
    const seen = [];
    const row = renderAgentListRow(AGENTS[state], { onAction: (a) => seen.push(a) });
    const btn = row.querySelector("button.l-quick");
    expect(btn.textContent).toBe(label);
    expect(btn.classList.contains("primary")).toBe(primary);
    fire(btn, "click");
    expect(seen).toEqual([action]); // and never a stray details
  }
  expect(renderAgentListRow(AGENTS["working"]).querySelector("button.l-quick")).toBeNull();
  expect(renderAgentListRow(AGENTS["exited"]).querySelector("button.l-quick")).toBeNull();
});

test("context cell: ring + percent on the face, full numbers in the tooltip", () => {
  const row = renderAgentListRow(AGENTS["working"]);
  const ctx = row.querySelector(".l-ctx");
  expect(ctx.getAttribute("data-tip")).toBe("ctx 42% · 84k / 200k · run 12.8k tok");
  expect(ctx.querySelector(".ring").style.getPropertyValue("--p")).toBe("42");
  expect(ctx.textContent).toBe("42%");
  expect(row.querySelector(".l-model").querySelector(".model-chip").textContent).toBe("fable-5");
  const chip = row.querySelector(".l-state").querySelector(".state-chip");
  expect(chip.classList.contains("st-working")).toBe(true);
  expect(chip.textContent).toBe("working");
  expect(row.querySelector(".r-time").textContent).toBe("2m");
});

test("row click opens details; the verbs emit their own actions", () => {
  const seen = [];
  const row = renderAgentListRow(AGENTS["finished"], { onAction: (a) => seen.push(a) });
  fire(row, "click");
  fire(row.querySelector("button.ac-new"), "click");
  fire(row.querySelector("button.ac-open"), "click");
  expect(seen).toEqual(["details", "new-session", "open-workspace"]);
});

test("list-row tooltips open downward, flipping upward on the space-constrained edge", () => {
  expect(CSS).toContain(".lrow .tip::after{bottom:auto;top:calc(100% + 0.4375rem)}");
  expect(CSS).toContain(".lrow:last-child .tip::after{top:auto;bottom:calc(100% + 0.4375rem)}");
});

test("fixed-width right cells so twenty agents scan like a table", () => {
  expect(CSS.match(/\.l-label\{[^}]*\}/s)[0]).toContain("width:8.25rem");
  expect(CSS.match(/\.l-ctx\{[^}]*\}/s)[0]).toContain("width:3.5rem");
  expect(CSS.match(/\.l-model\{[^}]*\}/s)[0]).toContain("width:3.75rem");
  expect(CSS.match(/\.l-state\{[^}]*\}/s)[0]).toContain("width:6.75rem");
  expect(CSS.match(/\.lrow \.r-time\{[^}]*\}/s)[0]).toContain("width:3.25rem");
  // and the row itself never clips — tooltips must sit on top of it
  expect(CSS.match(/\.lrow\{[^}]*\}/s)[0]).not.toContain("overflow");
});

// ---- truncation rules -------------------------------------------------------
// 20.5rem is the minimum card. With the path and branch off the face, the
// label is the only text that can overflow — it keeps its BEGINNING and the
// ellipsis eats the tail, all in CSS: the renderer never clips text itself,
// so the full label stays one click away in the overlay.

test("cards never go below 20.5rem", () => {
  expect(CSS.match(/\.acard\{[^}]*\}/s)[0]).toContain("min-width:20.5rem");
});

test("the label is capped at 38% and end-ellipsized — beginning kept, in CSS only", () => {
  const rule = CSS.match(/\.ac-label\{[^}]*\}/s)[0];
  expect(rule).toContain("max-width:38%");
  expect(rule).toContain("white-space:nowrap");
  expect(rule).toContain("text-overflow:ellipsis");
  expect(rule).not.toContain("direction:rtl"); // ltr ellipsis eats the tail
  // the demo label: the DOM carries the whole string, untouched
  const card = renderAgentCard(base("working", { label: "billing invoice ledger rollup" }));
  expect(card.querySelector(".ac-label").textContent).toBe("billing invoice ledger rollup");
});

test("dir cells keep their end (rtl trick), branch cells keep their start", () => {
  for (const scope of ["ac-path", "l-place"]) {
    const dir = CSS.match(new RegExp(`\\.${scope} \\.dir\\{[^}]*\\}`, "s"))[0];
    expect(dir).toContain("direction:rtl");
    expect(dir).toContain("text-align:left");
    expect(dir).toContain("text-overflow:ellipsis");
    const branch = CSS.match(new RegExp(`\\.${scope} \\.branch\\{[^}]*\\}`, "s"))[0];
    expect(branch).toContain("text-overflow:ellipsis");
    expect(branch).not.toContain("direction:rtl");
    expect(branch).toContain("max-width");
  }
});

test("rtl-truncated dir text always ships its lrm guards", () => {
  const row = renderAgentListRow(base("working", { cwd: "~/deep/nest/repo" }));
  const dir = row.querySelector(".l-place").querySelector(".dir");
  expect(dir.textContent).toBe(`${LRM}~/deep/nest/repo${LRM}`);
  expect(dirDisplay("")).toBe("");
  expect(dirDisplay(null)).toBe("");
});

test("the card face carries no path or branch text — those live in the overlay", () => {
  const agent = base("working", {
    label: "billing invoice ledger rollup",
    host: "deck.local",
    cwd: "~/code/billing",
    branch: "ledger-rollup-and-a-very-long-branch",
  });
  const card = renderAgentCard(agent);
  const path = card.querySelector(".ac-path");
  expect(path.textContent).toBe(""); // icon-only marks
  expect(path.querySelector(".dir")).toBeNull();
  expect(path.querySelector(".branch")).toBeNull();
  // one click away, untruncated
  const ovl = renderAgentDetails(agent);
  expect(ovl.querySelector(".t").textContent).toBe("billing invoice ledger rollup");
  expect(rowByKey(ovl, "location").querySelector(".v").textContent)
    .toBe("remote deck.local · ~/code/billing · ledger-rollup-and-a-very-long-branch+24-6");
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

// ---- capability gating ------------------------------------------------------
// The fleet stamps `capabilities` on every entry (fleet.rs enrich_entry) and
// the card treats each flag as a REMOVAL rule: a runtime that cannot be
// answered renders no answer, rather than a button that would do nothing.
// Records with no capabilities read as capable, because everything written
// before the field existed is Claude Code.

const NO_CAPS = { answerPermission: false, reply: false, usage: false, toolTail: false };

test("caps: every missing flag reads as capable; false flags are honored", () => {
  expect(caps()).toEqual({ answerPermission: true, reply: true, usage: true, toolTail: true });
  expect(caps({})).toEqual({ answerPermission: true, reply: true, usage: true, toolTail: true });
  expect(caps({ capabilities: {} }))
    .toEqual({ answerPermission: true, reply: true, usage: true, toolTail: true });
  expect(caps({ capabilities: NO_CAPS })).toEqual(NO_CAPS);
  expect(caps({ capabilities: { usage: false } }))
    .toEqual({ answerPermission: true, reply: true, usage: false, toolTail: true });
});

test("no answerPermission: the ask still shows, the allow/deny row is absent", () => {
  const agent = { ...AGENTS["needs-permission"], capabilities: NO_CAPS };
  const card = renderAgentCard(agent);
  // The state is still worth saying — what's gone is the claim we can answer.
  expect(card.querySelector(".ac-say").textContent).toContain("wants to run");
  expect(card.querySelector(".abadge").classList.contains("abadge-needs-input")).toBe(true);
  expect(card.querySelector(".ac-actions")).toBeNull();
  expect(btnLabels(card)).toEqual([]);
});

test("no reply capability: the question face carries no reply box", () => {
  const agent = { ...AGENTS["needs-question"], capabilities: NO_CAPS };
  const card = renderAgentCard(agent);
  expect(card.querySelector(".ac-say").textContent)
    .toBe("Rotate the prod-shaped fixtures too, or staging only?");
  expect(card.querySelector(".ac-reply")).toBeNull();
});

test("terminal-state verbs are not capability-gated — they act on the dir, not the runtime", () => {
  for (const [state, labels] of [
    ["finished", ["review diff", "delete"]],
    ["error", ["try again"]],
    ["exited", ["start again", "delete"]],
  ]) {
    const card = renderAgentCard({ ...AGENTS[state], capabilities: NO_CAPS });
    expect(btnLabels(card)).toEqual(labels);
  }
});

test("no usage: the vitals row keeps its shape but grows no rings", () => {
  const card = renderAgentCard(base("working", { capabilities: NO_CAPS }));
  const vitals = card.querySelector(".ac-vitals");
  expect(vitals).not.toBeNull();
  expect(vitals.querySelector(".model-chip").textContent).toBe("fable-5"); // still a choice
  expect(vitals.querySelectorAll(".m").length).toBe(0);
  expect(vitals.querySelectorAll(".ring").length).toBe(0);
  expect(vitals.querySelector(".hint").textContent).toBe("click for details");
});

test("no toolTail: the activity window draws no tool rows", () => {
  const card = renderAgentCard(base("working", { capabilities: NO_CAPS }));
  expect(card.querySelectorAll(".trow").length).toBe(0);
  const row = renderAgentListRow(base("working", { capabilities: NO_CAPS }));
  expect(row.querySelector(".l-act").querySelector(".tname")).toBeNull();
});

test("the runtime rides beside the host mark, on the card and the row", () => {
  const agent = base("working", { runtime: "codex", host: "deck.local" });
  const chip = renderAgentCard(agent).querySelector(".ac-path").querySelector(".rt-chip");
  expect(chip.textContent).toBe("codex");
  expect(chip.attrs["data-tip"]).toBe("runtime · codex");
  expect(renderAgentListRow(agent).querySelector(".l-place").querySelector(".rt-chip").textContent)
    .toBe("codex");
  // A record that predates the field guesses at nothing.
  expect(renderAgentCard(base("working")).querySelector(".rt-chip")).toBeNull();
});

test("list rows: the quick action and the ctx ring follow the capabilities", () => {
  expect(quickAction("needs-permission").action).toBe("allow-once");
  expect(quickAction("needs-permission", caps({ capabilities: NO_CAPS }))).toBeNull();
  expect(quickAction("needs-question", caps({ capabilities: NO_CAPS }))).toBeNull();
  // Not runtime business: these act on the agent dir.
  expect(quickAction("finished", caps({ capabilities: NO_CAPS })).action).toBe("review-diff");

  const row = renderAgentListRow(base("working", { capabilities: NO_CAPS }));
  const ctx = row.querySelector(".l-ctx");
  expect(ctx).not.toBeNull(); // the column stays, so twenty rows still line up
  expect(ctx.textContent).toBe("");
  expect(ctx.querySelector(".ring")).toBeNull();
});

test("overlay: no usage section, and the ask keeps its way out to the workspace", () => {
  const ovl = renderAgentDetails({ ...OVL_AGENT, capabilities: NO_CAPS });
  expect(ovl.querySelectorAll(".ovl-sect").map((n) => n.textContent))
    .toEqual(["run", "recent activity"]);
  expect(rowByKey(ovl, "context")).toBeUndefined();
  expect(rowByKey(ovl, "tokens")).toBeUndefined();
  const ask = ovl.querySelector(".ovl-ask");
  expect(ask.querySelector(".ac-say").textContent).toContain("wants to run");
  expect(btnLabels(ask)).toEqual([]);
  expect(ask.querySelector("button.ac-open")).not.toBeNull(); // label is innerHTML
});

test("overlay footer only promises keys the overlay actually binds", () => {
  const hints = (a) => renderAgentDetails(a).querySelector(".ovl-foot").textContent;
  expect(hints(OVL_AGENT)).toContain("↵ allow once");
  expect(hints({ ...OVL_AGENT, capabilities: NO_CAPS })).not.toContain("allow once");
});

test("↵ answers nothing on a runtime that can't be told", () => {
  const seen = [];
  const close = openAgentDetails({ ...OVL_AGENT, capabilities: NO_CAPS }, {
    host: document.body,
    onAction: (action) => seen.push(action),
  });
  docFire("keydown", { key: "Enter" });
  expect(seen).toEqual([]);
  close();
});

test("the overlay names the runtime, and the cli line is the runtime's own", () => {
  expect(runtimeLabel("claude")).toBe("Claude Code");
  expect(runtimeLabel()).toBe("Claude Code"); // absent means claude, as the fleet says
  expect(runtimeLabel("codex")).toBe("codex");
  const ovl = renderAgentDetails({ ...OVL_AGENT, runtime: "codex", cliVersion: "0.4.1" });
  expect(rowByKey(ovl, "runtime").querySelector(".rt-chip").textContent).toBe("codex");
  expect(rowByKey(ovl, "cli").querySelector(".v").textContent).toBe("codex v0.4.1");
});

// ---- open in terminal -------------------------------------------------------
// The verb whose whole content is a command line the runtime spelled. No
// command on the record — a runtime with no resume, or an agent that hasn't
// reported a session id — means no button anywhere.

const RESUMABLE = { resumeCommand: "claude --resume 5f2c-9a" };

test("open in terminal appears only where the runtime says it can be resumed", () => {
  const card = renderAgentCard(base("working", RESUMABLE));
  const btn = card.querySelector(".ac-term");
  expect(btn).not.toBeNull();
  expect(btn.getAttribute("data-tip")).toBe("open in terminal — claude --resume 5f2c-9a");
  expect(renderAgentListRow(base("working", RESUMABLE)).querySelector(".ac-term")).not.toBeNull();
  // A generic runtime, or one that hasn't reported a session yet.
  expect(renderAgentCard(base("working")).querySelector(".ac-term")).toBeNull();
  expect(renderAgentListRow(base("working")).querySelector(".ac-term")).toBeNull();
});

test("a remote agent's button promises a copy, because that is what it does", () => {
  // The tab would be spawned on this machine and the session is on another —
  // the face must not say "open".
  const agent = base("working", { ...RESUMABLE, host: "deck.local" });
  const tip = renderAgentCard(agent).querySelector(".ac-term").getAttribute("data-tip");
  expect(tip).toBe("copy — claude --resume 5f2c-9a on deck.local");
  expect(resumeTip({ ...RESUMABLE, readOnly: true })).toBeNull();
  expect(resumeTip({})).toBeNull();
});

test("the verb emits open-terminal from the card, the row and the overlay's t", () => {
  const seen = [];
  const opts = { onAction: (action) => seen.push(action) };
  fire(renderAgentCard(base("working", RESUMABLE), opts).querySelector(".ac-term"), "click");
  fire(renderAgentListRow(base("working", RESUMABLE), opts).querySelector(".ac-term"), "click");
  const close = openAgentDetails({ ...OVL_AGENT, ...RESUMABLE }, { host: document.body, ...opts });
  docFire("keydown", { key: "t" });
  close();
  expect(seen).toEqual(["open-terminal", "open-terminal", "open-terminal"]);
  // …and never where there is nothing to resume.
  const seen2 = [];
  const close2 = openAgentDetails(OVL_AGENT, {
    host: document.body,
    onAction: (a) => seen2.push(a),
  });
  docFire("keydown", { key: "t" });
  close2();
  expect(seen2).toEqual([]);
});

test("the overlay spells the command out, with the key hint to match", () => {
  const ovl = renderAgentDetails({ ...OVL_AGENT, ...RESUMABLE });
  expect(rowByKey(ovl, "resume").querySelector(".ovl-cmd").textContent)
    .toBe("claude --resume 5f2c-9a");
  expect(ovl.querySelector(".ovl-foot").textContent).toContain("t in terminal");
  const remote = renderAgentDetails({ ...OVL_AGENT, ...RESUMABLE, host: "deck.local" });
  expect(remote.querySelector(".ovl-foot").textContent).toContain("t copy resume");
  expect(renderAgentDetails(OVL_AGENT).querySelector(".ovl-foot").textContent)
    .not.toContain("in terminal");
});

// ---- read-only rows ---------------------------------------------------------
// A session term.hut only watches (the CLI's own registry) has no agent dir
// behind it, so every verb is absent — including the ones a capable runtime
// would otherwise earn.

test("a read-only row wears the external pill and carries no verbs", () => {
  const agent = base("working", { readOnly: true, external: true, runtime: "claude" });
  const card = renderAgentCard(agent);
  expect(card.querySelector(".ext-pill").textContent).toBe("external");
  expect(card.querySelector(".ac-new")).toBeNull();
  expect(card.querySelector(".ac-open")).toBeNull();
  expect(card.querySelector(".ac-term")).toBeNull();
  const row = renderAgentListRow(agent);
  expect(row.querySelector(".ext-pill").textContent).toBe("external");
  expect(row.querySelector(".ac-new")).toBeNull();
  expect(row.querySelector(".ac-open")).toBeNull();
});

test("read-only outranks the state's own verbs and the overlay's keys", () => {
  const agent = { ...AGENTS["finished"], readOnly: true };
  expect(btnLabels(renderAgentCard(agent))).toEqual([]);
  expect(renderAgentListRow(agent).querySelector(".ac-btn.l-quick")).toBeNull();
  const seen = [];
  const close = openAgentDetails({ ...OVL_AGENT, readOnly: true }, {
    host: document.body,
    onAction: (action) => seen.push(action),
  });
  for (const key of ["o", "n", "Enter"]) docFire("keydown", { key });
  expect(seen).toEqual([]);
  close();
});

test("note is the one line a face with nothing else to show gets", () => {
  // A runtime that names no tool calls — or a session we only watch — would
  // otherwise render an empty activity window.
  const agent = base("working", { capabilities: NO_CAPS, note: "idle · started 2m ago" });
  expect(renderAgentCard(agent).querySelector(".ac-say").textContent)
    .toBe("idle · started 2m ago");
  expect(renderAgentListRow(agent).querySelector(".l-act").textContent)
    .toBe("idle · started 2m ago");
  // Never invented: a record without one still shows nothing.
  expect(renderAgentCard(base("working", { capabilities: NO_CAPS })).querySelector(".ac-say"))
    .toBeNull();
  // The tool tail keeps the row where it has one; the note is the card's.
  expect(renderAgentListRow(base("working", { note: "n" })).querySelector(".l-act").textContent)
    .toContain("Write");
});

test("the external pill names the kind the record gives it", () => {
  const pill = (external) =>
    renderAgentCard(base("working", { readOnly: true, external })).querySelector(".ext-pill");
  expect(pill(true).textContent).toBe("external");
  expect(pill("background").textContent).toBe("background");
  expect(pill(undefined)).toBeNull();
});

test("the runtime chip is a quieter thing than the model chip", () => {
  const block = CSS.match(/\.rt-chip\{[^}]*\}/s)?.[0] ?? "";
  expect(block).toContain("color:var(--subtext)");
  expect(block).toContain("font-family:var(--font-mono)");
});
