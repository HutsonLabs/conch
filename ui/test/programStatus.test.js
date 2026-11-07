// Program status (OSC 7501, #61) in the notch: the shells' records
// (src/programStatus.js) as cards beside the agents' (src/notchModel.js
// programCards), and the overlay's page (src/notch.js) drawing them.
import { test, expect } from "bun:test";

// programStatus.js says when it changes with a window event.
const heard = [];
globalThis.window ??= globalThis;
globalThis.CustomEvent ??= class CustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init?.detail;
  }
};
const realDispatch = globalThis.window.dispatchEvent;
globalThis.window.dispatchEvent = (e) => {
  heard.push(e.type);
  return true;
};

const { setProgramStatus, dropProgramStatus, seenProgramStatus, programStatuses } = await import("../src/programStatus.js");
const { programCards, cardLine, glyphOf, countOf, shouldShow, rowParts } = await import("../src/notchModel.js");

const where = { name: "deploy", host: "This Mac" };

test("a pane's records are kept whole and replaced whole", () => {
  setProgramStatus("t1", where, [{ state: "working", app: "brew" }]);
  setProgramStatus("t1", where, [{ state: "blocked", kind: "auth", app: "brew", msg: "Password required" }]);
  expect(programStatuses()).toEqual([{ termId: "t1", name: "deploy", host: "This Mac", records: [{ state: "blocked", kind: "auth", app: "brew", msg: "Password required" }] }]);
  expect(heard.filter((h) => h === "program-status").length).toBeGreaterThanOrEqual(2);
  setProgramStatus("t1", where, []);
  expect(programStatuses()).toEqual([]);
});

test("done stays until you type in its pane, and a new report shows again", () => {
  setProgramStatus("t2", where, [{ state: "done", app: "brew", msg: "Upgraded 12 packages" }]);
  expect(programStatuses().map((p) => p.records[0].state)).toEqual(["done"]);
  seenProgramStatus("t2");
  expect(programStatuses()).toEqual([]);
  // The same record again (another window's push, a relaunch) stays away…
  setProgramStatus("t2", where, [{ state: "done", app: "brew", msg: "Upgraded 12 packages" }]);
  expect(programStatuses()).toEqual([]);
  // …a new one is news.
  setProgramStatus("t2", where, [{ state: "error", app: "brew", msg: "Disk full" }]);
  expect(programStatuses().map((p) => p.records[0].state)).toEqual(["error"]);
  // Typing doesn't put away what still needs you.
  setProgramStatus("t2", where, [{ state: "blocked", kind: "question" }]);
  seenProgramStatus("t2");
  expect(programStatuses().map((p) => p.records[0].state)).toEqual(["blocked"]);
  dropProgramStatus("t2");
  expect(programStatuses()).toEqual([]);
});

test("records become cards, blocked counting as waiting, app inherited from above", () => {
  const cards = programCards([
    {
      termId: "t3",
      name: "deploy",
      host: "build-box",
      records: [
        { state: "working", app: "deploy", msg: "Deploying v2.4.1" },
        { id: "eu-west", state: "blocked", kind: "permission", title: "EU West", msg: "Approve deploy to eu-west (production)?" },
        { id: "us-east", state: "working", progress: 40, title: "US East" },
      ],
    },
  ]);
  expect(cards.map((c) => [c.id, c.status, c.app, c.name])).toEqual([
    ["t3|", "working", "deploy", "deploy"],
    ["t3|eu-west", "waiting", "deploy", "EU West"],
    ["t3|us-east", "working", "deploy", "US East"],
  ]);
  expect(cards.every((c) => c.program && c.host === "build-box")).toBe(true);
  expect(cardLine(cards[1])).toBe("Approve deploy to eu-west (production)?");
  expect(cardLine(cards[2])).toBe("Working · 40%");
  expect(cardLine({ program: true, status: "waiting", kind: "auth" })).toBe("Needs a login");
  expect(cardLine({ program: true, status: "done" })).toBe("Finished");
  expect(cardLine({ program: true, status: "error", msg: "rsync failed" })).toBe("rsync failed");
  // The bar treats a blocked program as it does an agent waiting on you.
  expect(glyphOf(cards, [])).toBe("waiting");
  expect(countOf(cards, [])).toBe(3);
  expect(shouldShow(cards, [], false)).toBe(true);
});

test("text from a program can't turn itself around outside the terminal", () => {
  const [c] = programCards([{ termId: "t4", name: "x", host: "", records: [{ state: "done", msg: "ok‮gnp.exe", app: "a" }] }]);
  expect(c.msg).toBe("okgnp.exe");
});

test("a program's row is told apart from an agent's", () => {
  const [prog] = programCards([{ termId: "t5", name: "shell", host: "This Mac", records: [{ state: "blocked", app: "terraform" }] }]);
  expect(rowParts(prog)).toEqual({ cls: "row program waiting", glyph: "glyph waiting", name: "shell", host: "This Mac", tag: "terraform", what: "Waiting on you" });
  const agent = { id: "a", name: "Fix login", status: "working", host: "This Mac", doing: "editing" };
  expect(rowParts(agent)).toEqual({ cls: "row working", glyph: "glyph working", name: "Fix login", host: "This Mac", tag: null, what: "editing" });
});

// --- The overlay's page, on a stub DOM ------------------------------------

function node(tag) {
  const n = {
    tag,
    className: "",
    children: [],
    listeners: {},
    style: { setProperty() {} },
    classList: { toggle() {} },
    set textContent(v) {
      this.children = [];
      this._text = v;
    },
    get textContent() {
      return this._text ?? this.children.map((c) => c.textContent).join("");
    },
    append(...kids) {
      this.children.push(...kids);
    },
    addEventListener(name, f) {
      this.listeners[name] = f;
    },
    getBoundingClientRect: () => ({ height: 40 }),
  };
  return n;
}

test("the notch draws a shell's blocked program beside the agents", async () => {
  const ids = { notch: node("div"), body: node("div"), glyph: node("span"), count: node("span"), bar: node("div") };
  const handlers = {};
  const emitted = [];
  const saved = { document: globalThis.document, setInterval: globalThis.setInterval, tauri: globalThis.window.__TAURI__ };
  globalThis.document = {
    getElementById: (id) => ids[id],
    createElement: node,
    documentElement: node("html"),
  };
  globalThis.setInterval = () => 0;
  globalThis.window.__TAURI__ = {
    core: { invoke: async () => ({ hasNotch: false, notchWidth: 0, notchHeight: 24 }) },
    event: {
      listen: (name, f) => (handlers[name] = f),
      emitTo: (to, name, payload) => emitted.push([to, name, payload]),
    },
  };
  try {
    await import("../src/notch.js");
    handlers["notch://state"]({
      payload: {
        cards: [{ id: "c1", name: "Fix login", status: "working", host: "This Mac", doing: "editing" }],
        asks: [],
        programs: [{ termId: "t9", name: "infra", host: "This Mac", records: [{ state: "blocked", kind: "permission", app: "terraform", msg: "Apply 3 to add?" }] }],
      },
    });
    // The bar: something needs you.
    expect(ids.glyph.className).toBe("glyph waiting");
    expect(ids.count.textContent).toBe("2");
    // Opened, the rows: the agent, then the program, tagged with its name.
    ids.notch.listeners.mouseenter();
    const rows = ids.body.children.filter((c) => c.className.startsWith("row"));
    expect(rows.map((r) => r.className)).toEqual(["row working", "row program waiting"]);
    const prog = rows[1];
    expect(prog.children.map((c) => [c.className, c.textContent])).toEqual([
      ["glyph waiting", ""],
      ["name", "infra"],
      ["tag", "terraform"],
      ["host", "This Mac"],
      ["what", "Apply 3 to add?"],
    ]);
    // Clicking it brings its shell forward; nothing answers the program.
    prog.listeners.click({ stopPropagation() {} });
    expect(emitted.at(-1)).toEqual(["main", "notch://open", { term: "t9" }]);
  } finally {
    globalThis.document = saved.document;
    globalThis.setInterval = saved.setInterval;
    globalThis.window.__TAURI__ = saved.tauri;
    globalThis.window.dispatchEvent = realDispatch;
  }
});
