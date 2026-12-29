// The new-agent dialog (ui/src/newAgent.js) against the mockup spec
// (docs/mockups/agentic-os/08-new-agent.html) and issues #54/#55.
//
// The load-bearing property pinned here: the printed `runs` line and the
// command the launch button executes both come out of ONE function
// (assembleCommand) — the launch tests read the string out of the painted
// .nag-cmd block and assert that exactly it ran, in a terminal tab (the active
// project's host) or through the backend (any other), so a divergence between
// preview and execution is structurally impossible.
//
// bun has no DOM and no Tauri: a minimal stub (FakeElement + a
// window.__TAURI__ shim installed before the module graph loads), with the
// module's injectable invoke seam.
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
    this.disabled = false;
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
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === doc.body || n === doc.head;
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
  contains(n) {
    if (n === this) return true;
    return this.children.some((c) => c.contains(n));
  }
  closest(sel) {
    let n = this;
    while (n) {
      if (n.matches?.(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "id") this.id = String(v);
    if (k.startsWith("data-")) this.dataset[k.slice(5)] = String(v);
  }
  getAttribute(k) {
    if (k in this.attrs) return this.attrs[k];
    if (k.startsWith("data-")) return this.dataset[k.slice(5)] ?? null;
    return null;
  }
  hasAttribute(k) {
    return k in this.attrs;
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
  focus() {
    doc.activeElement = this;
  }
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

/// Fire a listener-registered event on a node (click, input, mousedown…).
const fire = (node, type, extra = {}) => {
  for (const fn of [...(node._listeners[type] ?? [])]) {
    fn({ type, target: node, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

// ---- environment, installed before the module graph loads -------------------

let invokes = []; // [cmd, args] in call order
let replies = {}; // cmd -> value | (args) => value
let copied = []; // clipboard writes
let typed = []; // lines run in a new terminal tab
let shellsFull = false;
let winListeners = {};
let docListeners = {}; // document-level (the dialog's keydown rides here)

const doc = {
  body: new FakeElement("body"),
  head: new FakeElement("head"),
  activeElement: null,
  createElement: (t) => new FakeElement(t),
  createTextNode: (t) => new FakeText(t),
  getElementById: (id) => {
    const find = (n) => {
      for (const c of n.children) {
        if (c.id === id) return c;
        const hit = find(c);
        if (hit) return hit;
      }
      return null;
    };
    return find(doc.body) ?? find(doc.head);
  },
  addEventListener: (t, fn) => (docListeners[t] ??= []).push(fn),
  removeEventListener: (t, fn) => {
    docListeners[t] = (docListeners[t] ?? []).filter((f) => f !== fn);
  },
  querySelector: (sel) => doc.body.querySelector(sel),
  querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
};

/// Fire a document-level event (the dialog's keydown handler is capture-bound
/// on document, like every modal in the app).
const fireDoc = (type, extra = {}) => {
  for (const fn of [...(docListeners[type] ?? [])]) {
    fn({ type, target: null, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

let mod;
let settingsMod;

beforeAll(async () => {
  globalThis.window ??= {};
  const w = globalThis.window;
  const delegInvoke = (...a) => {
    const cur = globalThis.window?.__TAURI__?.core?.invoke;
    return cur && cur !== delegInvoke ? cur(...a) : Promise.resolve();
  };
  const delegListen = (...a) => {
    const cur = globalThis.window?.__TAURI__?.event?.listen;
    return cur && cur !== delegListen ? cur(...a) : Promise.resolve(() => {});
  };
  w.__TAURI__ ??= { core: { invoke: delegInvoke }, event: { listen: delegListen } };
  w.innerWidth = 1200;
  w.innerHeight = 800;
  w.addEventListener ??= (t, fn) => (winListeners[t] ??= []).push(fn);
  w.removeEventListener ??= (t, fn) => {
    winListeners[t] = (winListeners[t] ?? []).filter((f) => f !== fn);
  };
  w.dispatchEvent ??= (e) => {
    for (const fn of [...(winListeners[e.type] ?? [])]) fn(e);
    return !e.defaultPrevented;
  };
  globalThis.document = doc;
  globalThis.requestAnimationFrame ??= (fn) => fn();
  globalThis.navigator ??= {};
  globalThis.navigator.clipboard = {
    writeText: async (t) => {
      copied.push(t);
    },
  };
  globalThis.localStorage ??= (() => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  })();
  mod = await import("../src/newAgent.js");
  settingsMod = await import("../src/settings.js");
  mod._setInvokeForTest((cmd, args) => {
    invokes.push([cmd, args]);
    const r = replies[cmd];
    if (r === undefined) return Promise.resolve(null);
    return Promise.resolve(typeof r === "function" ? r(args) : r);
  });
  mod._setTerminalForTest({
    full: async () => shellsFull,
    run: async (line) => {
      typed.push(line);
      return true;
    },
  });
  mod.initNewAgent();
});

beforeEach(() => {
  invokes = [];
  replies = {};
  copied = [];
  typed = [];
  shellsFull = false;
  mod._resetForTest();
  doc.body.childNodes = [];
});

// A cancelable CustomEvent stand-in — the `new-agent-open` contract
// initNewAgent claims.
function openEvent(detail = {}) {
  return {
    type: "new-agent-open",
    detail,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function openDialog(detail = {}) {
  const ev = openEvent(detail);
  globalThis.window.dispatchEvent(ev);
  const panel = doc.body.querySelector(".nag");
  return { ev, panel };
}

const cmdText = (panel) => panel.querySelector(".nag-cmd").textContent;
const promptEl = (panel) => panel.querySelector(".nag-prompt");
const labelEl = (panel) => panel.querySelector(".nag-label");
const pathEl = (panel) => panel.querySelector(".wpath");
const launchBtn = (panel) => panel.querySelector(".nag-launch");

// ---- the single source of the command ---------------------------------------

test("the mockup's example fields print the mockup's command, byte for byte", () => {
  const { text, promptPath } = mod.assembleCommand({
    cwd: "~/code/qflow",
    label: "seed audit",
    permissionMode: "acceptEdits",
    model: "fable",
    effort: "high",
  });
  expect(text).toBe(
    'conch agent run --cwd ~/code/qflow --label "seed audit" ' +
      "--permission-mode acceptEdits --model fable --effort high " +
      "--prompt-file ~/.term-hut/prompts/seed-audit.md",
  );
  expect(promptPath).toBe("~/.term-hut/prompts/seed-audit.md");
});

test("printed text and executed argv derive from one token list — never apart", () => {
  const cases = [];
  for (const label of ["", "seed audit", 'evil " $(rm) ` \\ label'])
    for (const model of mod.MODELS)
      for (const effort of mod.EFFORTS)
        for (const [permissionMode] of mod.PERM_MODES)
          cases.push({ cwd: "~/code/x", label, model, effort, permissionMode });
  expect(cases.length).toBe(3 * 7 * 5 * 6);
  for (const f of cases) {
    const { argv, segs, text } = mod.assembleCommand(f);
    // One derivation: text IS the quoted argv, joined. Any second assembly
    // path would have to reproduce this equality to pass.
    expect(text).toBe(argv.map(mod.shq).join(" "));
    expect(text).toBe(segs.map((s) => s.text).join(" "));
    expect(argv.slice(0, 3)).toEqual(["conch", "agent", "run"]);
  }
});

test("field combinations: optional flags appear exactly when their field is set", () => {
  for (const label of ["", "seed audit"])
    for (const model of ["", "opus[1m]"])
      for (const effort of mod.EFFORTS)
        for (const [permissionMode] of mod.PERM_MODES) {
          const { argv, text } = mod.assembleCommand({
            cwd: "~/w", label, model, effort, permissionMode,
          });
          expect(argv.includes("--label")).toBe(!!label);
          expect(argv.includes("--model")).toBe(!!model);
          // Mode and effort always print — the preview never hides a choice.
          expect(argv[argv.indexOf("--permission-mode") + 1]).toBe(permissionMode);
          expect(argv[argv.indexOf("--effort") + 1]).toBe(effort);
          expect(argv[argv.indexOf("--cwd") + 1]).toBe("~/w");
          expect(text.endsWith(`.md`)).toBe(true);
        }
});

test("defaults: empty fields fall back the way the CLI would", () => {
  const { argv } = mod.assembleCommand({});
  expect(argv[argv.indexOf("--cwd") + 1]).toBe("~");
  expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
  expect(argv[argv.indexOf("--effort") + 1]).toBe("medium");
  expect(argv.includes("--label")).toBe(false);
  expect(argv.includes("--model")).toBe(false);
  expect(argv[argv.indexOf("--prompt-file") + 1]).toBe("~/.term-hut/prompts/agent.md");
});

test("shq: bare when safe, pretty double quotes when not, tilde kept expandable", () => {
  expect(mod.shq("~/code/qflow")).toBe("~/code/qflow");
  expect(mod.shq("acceptEdits")).toBe("acceptEdits");
  expect(mod.shq("seed audit")).toBe('"seed audit"');
  expect(mod.shq("~/my dir/x")).toBe('~/"my dir/x"');
  expect(mod.shq("")).toBe('""');
  // The four sh-active characters inside double quotes arrive escaped.
  expect(mod.shq('a"b$c`d\\e')).toBe('"a\\"b\\$c\\`d\\\\e"');
});

test("labelSlug: lowercase [a-z0-9-], with a fallback that always names a file", () => {
  expect(mod.labelSlug("seed audit")).toBe("seed-audit");
  expect(mod.labelSlug("Fix v9 DB!!")).toBe("fix-v9-db");
  expect(mod.labelSlug("  --- ")).toBe("agent");
  expect(mod.labelSlug("")).toBe("agent");
});

test("suggestLabel: two plain words, stopwords dropped, deterministic", () => {
  expect(mod.suggestLabel("audit the v9 seed data — rotate the fixtures")).toBe("audit seed");
  expect(mod.suggestLabel("write release notes for 26.8")).toBe("write release");
  expect(mod.suggestLabel("")).toBe("");
  expect(mod.suggestLabel("the a an")).toBe("");
});

test("cron: five fields validate; the line is schedule + the same command string", () => {
  expect(mod.cronExprOk("0 3 * * *")).toBe(true);
  expect(mod.cronExprOk("*/5 * * * 1-5")).toBe(true);
  expect(mod.cronExprOk("0 3 * *")).toBe(false);
  expect(mod.cronExprOk("")).toBe(false);
  const { text } = mod.assembleCommand({ cwd: "~/w", label: "n", permissionMode: "plan", effort: "low" });
  expect(mod.cronLine("0 3 * * *", text)).toBe(`0 3 * * * ${text}`);
});

// ---- the dialog -------------------------------------------------------------

test("claims new-agent-open (preventDefault) and opens with the mockup's copy", () => {
  const { ev, panel } = openDialog();
  expect(ev.defaultPrevented).toBe(true);
  expect(panel).not.toBeNull();
  const head = panel.querySelector(".nag-head");
  expect(head.querySelector(".t").textContent).toBe("new agent");
  expect(head.querySelector(".x").textContent).toBe("esc ✕");
  const labels = panel.querySelectorAll(".fl").map((n) => n.textContent);
  expect(labels).toEqual(["project", "prompt", "label", "run with", "when"]);
  expect(panel.querySelector(".host-sel").textContent).toBe("this mac");
  expect(panel.querySelector(".nag-inp").querySelector(".dim").textContent).toBe(
    "— suggested from the prompt",
  );
  const notes = panel.querySelectorAll(".optnote").map((n) => n.textContent);
  expect(notes).toContain("acceptEdits, so no permission prompt stalls it while you're away");
  expect(notes).toContain("a schedule is just cron on the host calling the same command");
  const chips = panel.querySelectorAll(".fchip").map((n) => n.textContent);
  expect(chips).toEqual(["now", "on a schedule…"]);
  expect(panel.querySelector(".fchip.active").textContent).toBe("now");
  expect(panel.querySelector(".nag-foot").textContent).toContain(
    "it runs in a new terminal tab, with the Claude side panel beside it",
  );
  expect(panel.querySelector(".nag-cancel").textContent).toBe("cancel");
  expect(launchBtn(panel).textContent).toBe("launch agent ↵");
  // The printed command opens on the defaults, labeled `runs`.
  expect(cmdText(panel).startsWith("runs  cd ~ && claude --permission-mode ")).toBe(true);
});

test("an event carrying an agent's workspace prefills cwd, host and conn", () => {
  const conn = { host: "deck.local", user: "hutson", port: null };
  const { panel } = openDialog({ cwd: "/Users/hutson/work/qflow", host: "remote deck.local", conn });
  expect(pathEl(panel).value).toBe("~/work/qflow");
  expect(panel.querySelector(".host-sel").textContent).toBe("remote deck.local");
  expect(cmdText(panel)).toContain("--cwd ~/work/qflow");
});

test("a conn with no tag of its own is tagged `remote <host>`, not the transport", () => {
  // No `host` in the event: the dialog names the conn itself.
  const conn = { host: "deck.local", user: "hutson", port: null };
  const { panel } = openDialog({ cwd: "/Users/hutson/work/qflow", conn });
  expect(panel.querySelector(".host-sel").textContent).toBe("remote deck.local");
});

test("the label is suggested from the prompt until the user takes the field over", () => {
  const { panel } = openDialog();
  const p = promptEl(panel);
  p.value = "audit the v9 seed data — rotate the fixtures";
  fire(p, "input");
  expect(labelEl(panel).value).toBe("audit seed");
  const dim = panel.querySelector(".nag-inp").querySelector(".dim");
  expect(dim.hidden).toBe(false);
  expect(cmdText(panel)).toContain('"$(cat ~/.term-hut/prompts/audit-seed.md)"');
  // The user edits the label: the hint comes down and suggestion stops.
  labelEl(panel).value = "seed audit";
  fire(labelEl(panel), "input");
  expect(dim.hidden).toBe(true);
  p.value = "something completely different";
  fire(p, "input");
  expect(labelEl(panel).value).toBe("seed audit");
  expect(cmdText(panel)).toContain('"$(cat ~/.term-hut/prompts/seed-audit.md)"');
});

test("the printed command live-updates with every field", () => {
  const { panel } = openDialog();
  pathEl(panel).value = "~/code/term.hut";
  fire(pathEl(panel), "input");
  expect(cmdText(panel)).toContain("cd ~/code/term.hut && ");
  // Pick a model through its chip menu.
  fire(panel.querySelector(".opt-model"), "click");
  const menu = doc.body.querySelector(".tree-menu");
  const fable = menu.querySelectorAll("button").find((b) => b.textContent.includes("fable"));
  fire(fable, "click");
  expect(cmdText(panel)).toContain("--model fable");
});

test("the three chips are remembered: no pane owns them, the last launch does", async () => {
  replies.new_agent_launch = { agentId: "ag_mem", pid: 3, report: [] };
  const { panel } = openDialog({ cwd: "~/w" });
  const p = promptEl(panel);
  p.value = "remember me";
  fire(p, "input");
  fire(panel.querySelector(".opt-model"), "click");
  const menu = doc.body.querySelector(".tree-menu");
  fire(menu.querySelectorAll("button").find((b) => b.textContent.includes("fable")), "click");
  fire(launchBtn(panel), "click");
  await flush();
  expect(settingsMod.getSetting("agentModel")).toBe("fable");
  // And the next dialog opens on it.
  const again = openDialog({ cwd: "~/w" });
  expect(cmdText(again.panel)).toContain("--model fable");
  again.panel.querySelector(".x")?.click?.();
});

test("on another host than the active project's, launch detaches exactly the printed string", async () => {
  replies.new_agent_launch = { agentId: "ag_test1", pid: 7, report: [] };
  const conn = { host: "deck.local", user: null, port: null };
  const { panel } = openDialog({ cwd: "~/w", host: "remote deck.local", conn });
  const p = promptEl(panel);
  p.value = "do the thing";
  fire(p, "input");
  const printed = cmdText(panel).replace(/^runs\s+/, "");
  expect(printed.startsWith("conch agent run ")).toBe(true);
  expect(panel.querySelector(".nag-foot").textContent).toContain("the agent outlives this window");
  fire(launchBtn(panel), "click");
  await flush();
  expect(typed).toEqual([]);
  const launch = invokes.find(([c]) => c === "new_agent_launch");
  expect(launch).toBeTruthy();
  expect(launch[1].command).toBe(printed);
  expect(launch[1].prompt).toBe("do the thing");
  expect(launch[1].promptPath).toBe(launch[1].command.split("--prompt-file ")[1]);
  expect(launch[1].conn).toEqual(conn);
  expect(launch[1].writeOnly).toBe(false);
  // The dialog is gone; the agent is not ours to babysit.
  expect(doc.body.querySelector(".nag")).toBeNull();
});

test("a tab launch writes the prompt file, then types exactly the printed line into a new tab", async () => {
  replies.claude_path = "/Users/me/My Tools/claude";
  const { panel } = openDialog({ cwd: "~/my app" });
  await flush();
  const p = promptEl(panel);
  p.value = "- fix the seeds\n- run the tests";
  fire(p, "input");
  labelEl(panel).value = "seeds";
  fire(labelEl(panel), "input");
  const printed = cmdText(panel).replace(/^runs\s+/, "");
  expect(printed).toContain(`cd ~/"my app" && '/Users/me/My Tools/claude' --permission-mode acceptEdits `);
  expect(printed.endsWith(' -- "$(cat ~/.term-hut/prompts/seeds.md)"')).toBe(true);
  fire(launchBtn(panel), "click");
  await flush();
  await flush();
  // The file only, checked by the backend as the detached command for it.
  const launches = invokes.filter(([c]) => c === "new_agent_launch");
  expect(launches.length).toBe(1);
  expect(launches[0][1]).toMatchObject({ prompt: p.value, promptPath: "~/.term-hut/prompts/seeds.md", writeOnly: true, conn: null });
  expect(launches[0][1].command).toMatch(/^conch agent run --cwd ~\/"my app" --label seeds .*--prompt-file ~\/\.term-hut\/prompts\/seeds\.md$/);
  expect(typed).toEqual([printed]);
  // Claude Code asks about trust in the tab itself.
  expect(invokes.map(([c]) => c)).not.toContain("claude_trust_status");
  expect(doc.body.querySelector(".nag")).toBeNull();
});

test("no free shell, or a prompt that can't be written: nothing runs and the dialog stays", async () => {
  shellsFull = true;
  const { panel } = openDialog({ cwd: "~/w" });
  const p = promptEl(panel);
  p.value = "go";
  fire(p, "input");
  fire(launchBtn(panel), "click");
  await flush();
  expect(invokes.map(([c]) => c)).not.toContain("new_agent_launch");
  expect(launchBtn(panel).disabled).toBe(false);
  shellsFull = false;
  replies.new_agent_launch = () => Promise.reject("disk full");
  fire(launchBtn(panel), "click");
  await flush();
  await flush();
  expect(typed).toEqual([]);
  expect(doc.body.querySelector(".nag")).not.toBeNull();
  expect(launchBtn(panel).disabled).toBe(false);
});

test("an empty prompt refuses to launch — the agent would sit idle forever", async () => {
  const { panel } = openDialog();
  fire(launchBtn(panel), "click");
  await flush();
  expect(invokes.find(([c]) => c === "new_agent_launch")).toBeUndefined();
  expect(doc.body.querySelector(".nag")).not.toBeNull();
});

test("schedule mode: cron line from the same string, prompt staged, crontab left alone", async () => {
  replies.new_agent_launch = { agentId: null, pid: null, report: [] };
  const { panel } = openDialog();
  const p = promptEl(panel);
  p.value = "nightly seed audit";
  fire(p, "input");
  const sched = panel.querySelectorAll(".fchip").find((c) => c.textContent === "on a schedule…");
  fire(sched, "click");
  expect(sched.classList.contains("active")).toBe(true);
  expect(launchBtn(panel).textContent).toBe("copy cron line ↵");
  expect(cmdText(panel).startsWith("cron  0 3 * * * conch agent run ")).toBe(true);
  const printed = cmdText(panel).replace(/^cron\s+0 3 \* \* \* /, "");
  fire(launchBtn(panel), "click");
  await flush();
  const launch = invokes.find(([c]) => c === "new_agent_launch");
  expect(launch[1].writeOnly).toBe(true);
  expect(launch[1].command).toBe(printed);
  expect(copied).toEqual([`0 3 * * * ${printed}`]);
});

test("keyboard: esc closes; ↵ submits from a field; the textarea needs ⌘↵", async () => {
  replies.new_agent_launch = { agentId: "ag_k", pid: 1, report: [] };
  const { panel } = openDialog();
  const p = promptEl(panel);
  p.value = "kbd test";
  fire(p, "input");
  // Plain Enter inside the textarea types a newline — no submit.
  fireDoc("keydown", { key: "Enter", target: p });
  await flush();
  expect(invokes.find(([c]) => c === "new_agent_launch")).toBeUndefined();
  // ⌘Enter from the textarea submits.
  fireDoc("keydown", { key: "Enter", metaKey: true, target: p });
  await flush();
  expect(invokes.filter(([c]) => c === "new_agent_launch").length).toBe(1);
  // Esc closes a fresh dialog.
  const again = openDialog();
  fireDoc("keydown", { key: "Escape", target: null });
  expect(doc.body.querySelector(".nag")).toBeNull();
  // ↵ from the path input submits (not the textarea, not a button).
  replies.new_agent_launch = { agentId: "ag_k2", pid: 2, report: [] };
  const third = openDialog();
  const tp = promptEl(third.panel);
  tp.value = "again";
  fire(tp, "input");
  invokes = [];
  fireDoc("keydown", { key: "Enter", target: pathEl(third.panel) });
  await flush();
  expect(invokes.filter(([c]) => c === "new_agent_launch").length).toBe(1);
});

test("run-with chips wear the composer's exact vocabularies", () => {
  const { panel } = openDialog();
  // Model menu = the CLI's own spellings (newAgent.js MODELS).
  fire(panel.querySelector(".opt-model"), "click");
  let items = doc.body.querySelector(".tree-menu").querySelectorAll("button")
    .map((b) => b.textContent.replace(/^[✓ ]+/, ""));
  expect(items).toEqual([
    "default", "opus", "opus (1M context)", "sonnet", "sonnet (1M context)", "haiku", "fable",
  ]);
  // Effort menu = #effort-pick's options.
  fire(panel.querySelector(".opt-effort"), "click");
  items = doc.body.querySelector(".tree-menu").querySelectorAll("button")
    .map((b) => b.textContent.replace(/^[✓ ]+/, ""));
  expect(items).toEqual(["low", "medium", "high", "xhigh", "max"]);
  // Permission menu = #perm-mode's options; acceptEdits is the dialog default
  // (the mockup's note is the argument).
  fire(panel.querySelector(".opt-perm"), "click");
  items = doc.body.querySelector(".tree-menu").querySelectorAll("button")
    .map((b) => b.textContent.replace(/^[✓ ]+/, ""));
  expect(items).toEqual([
    "ask", "accept edits", "plan", "auto", "don't ask", "bypass permissions",
  ]);
  expect(cmdText(panel)).toContain("--permission-mode acceptEdits");
});

test("opening the dialog asks the backend only where claude is", async () => {
  // Hosts and recents come from the open workspaces, with no listing behind
  // them.
  openDialog();
  await flush();
  expect(invokes.map(([cmd]) => cmd)).toEqual(["claude_path"]);
});

// D10: Claude trust is asked where it is needed — before a background agent
// launches (it runs headless, where an untrusted folder's hooks and settings
// silently don't apply) — and no longer when a project is opened.
test("a scheduled run checks Claude trust for the resolved local folder first", async () => {
  replies.resolve_local_dir = "/Users/h/w";
  replies.claude_trust_status = { trusted: true, exists: true };
  replies.new_agent_launch = { agentId: null, pid: null, report: [] };
  const { panel } = openDialog({ cwd: "~/w" });
  const p = promptEl(panel);
  p.value = "go";
  fire(p, "input");
  fire(panel.querySelectorAll(".fchip")[1], "click");
  fire(launchBtn(panel), "click");
  await flush();
  await flush();
  const order = invokes.map(([c]) => c);
  expect(order.indexOf("resolve_local_dir")).toBeGreaterThanOrEqual(0);
  expect(invokes.find(([c]) => c === "claude_trust_status")[1]).toEqual({ path: "/Users/h/w", conn: null });
  expect(order.indexOf("claude_trust_status")).toBeLessThan(order.indexOf("new_agent_launch"));
  // Trusted already: nothing granted.
  expect(order).not.toContain("claude_trust_grant");
});

test("a server's launch asks no local trust question", async () => {
  replies.new_agent_launch = { agentId: "ag_r", pid: 1, report: [] };
  const conn = { host: "deck.local", user: null, port: null };
  const { panel } = openDialog({ cwd: "~/w", host: "remote deck.local", conn });
  const p = promptEl(panel);
  p.value = "go";
  fire(p, "input");
  fire(launchBtn(panel), "click");
  await flush();
  const order = invokes.map(([c]) => c);
  expect(order).not.toContain("claude_trust_status");
  expect(order).toContain("new_agent_launch");
});

test("opening a project no longer offers Claude trust; the menu row stays", () => {
  const { readFileSync } = require("fs");
  const { join } = require("path");
  const anchors = readFileSync(join(import.meta.dir, "../src/anchors.js"), "utf8");
  expect(anchors).not.toMatch(/offerTrust/);
  expect(anchors).toContain('label: "Trust folder for Claude"');
  const dialog = readFileSync(join(import.meta.dir, "../src/newAgent.js"), "utf8");
  expect(dialog).toMatch(/import \{ offerTrust \} from "\.\/claudeTrust\.js"/);
});
