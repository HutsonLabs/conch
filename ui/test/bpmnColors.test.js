// The BPMN paint entry (ui/src/bpmnColors.js).
//
// bpmn-js has modeling.setColor but no UI for it, so this module is the UI.
// What's worth pinning here is everything a wrong click would corrupt: which
// elements a color lands on, that the reset entry clears rather than paints,
// and that the entry stays off the elements where coloring is meaningless.
//
// bun has no DOM, and this module touches `document`, `window` and
// `getComputedStyle` at call time. Same discipline as viewActions.test.js: the
// stubs go in around each call and come straight back out, because a global
// `document` that outlives this file makes the CodeMirror bundle throw at
// import in whatever file loads next.
import { test, expect, beforeAll } from "bun:test";

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._classes = new Set();
    this.attrs = {};
    this._listeners = {};
    this._text = "";
    this.style = {};
    this.title = "";
    this.type = "";
  }
  get className() { return [...this._classes].join(" "); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get classList() {
    const cs = this._classes;
    return { add: (...a) => a.forEach((c) => cs.add(c)), remove: (...a) => a.forEach((c) => cs.delete(c)), contains: (c) => cs.has(c) };
  }
  appendChild(n) { n.remove(); n.parentNode = this; this.children.push(n); return n; }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    p.children = p.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get textContent() { return this._text; }
  set textContent(v) { this._text = v == null ? "" : String(v); }
  addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
  click() { (this._listeners.click ?? []).forEach((fn) => fn({})); }
  contains() { return false; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  // bpmnColors.js normalizes every CSS color through a canvas 2d context's
  // fillStyle, because that is the same normalizer bpmn-js uses. The stub
  // below is that behaviour and only that behaviour: a value the browser can
  // parse comes back as `#rrggbb` (or `rgba(…)` when it carries alpha), and
  // one it can't leaves the previous value in place — which is the sentinel
  // trick toHex relies on to tell a genuine black from a rejected string.
  getContext(kind) { return kind === "2d" ? fakeCanvasContext() : null; }
}

const NAMED = {
  black: "#000000", white: "#ffffff", red: "#ff0000", lime: "#00ff00",
  blue: "#0000ff", rebeccapurple: "#663399", transparent: "rgba(0, 0, 0, 0)",
};

const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

/// One CSS color → what a real fillStyle getter would hand back, or null when
/// the browser would reject it.
function normalizeColor(css) {
  const v = String(css).trim().toLowerCase();
  if (NAMED[v]) return NAMED[v];
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return "#" + [...m[1]].map((c) => c + c).join("");
  m = /^#([0-9a-f]{6})$/.exec(v);
  if (m) return "#" + m[1];
  m = /^rgba?\(([^)]+)\)$/.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some(Number.isNaN)) return null;
    const [r, g, b, a = 1] = parts;
    // Alpha survives as rgba(), which is exactly what toHex drops.
    return a < 1 ? `rgba(${r}, ${g}, ${b}, ${a})` : "#" + hex2(r) + hex2(g) + hex2(b);
  }
  m = /^hsla?\(([^)]+)\)$/.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    const h = parseFloat(parts[0]) / 360;
    const sat = parseFloat(parts[1]) / 100;
    const l = parseFloat(parts[2]) / 100;
    const a = parts[3] == null ? 1 : parseFloat(parts[3]);
    if ([h, sat, l, a].some(Number.isNaN)) return null;
    const c = (1 - Math.abs(2 * l - 1)) * sat;
    const x = c * (1 - Math.abs(((h * 6) % 2) - 1));
    const seg = Math.floor(((h % 1) + 1) % 1 * 6);
    const [r1, g1, b1] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][seg];
    const mVal = l - c / 2;
    const rgb = [r1, g1, b1].map((n) => (n + mVal) * 255);
    return a < 1
      ? `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${a})`
      : "#" + rgb.map(hex2).join("");
  }
  return null;
}

function fakeCanvasContext() {
  let fill = "#000000";
  return {
    get fillStyle() { return fill; },
    set fillStyle(v) {
      const out = normalizeColor(v);
      if (out !== null) fill = out; // an unparseable value is ignored, as in a browser
    },
  };
}

// The theme tokens the presets read. Only the ones the module names.
const TOKENS = {
  "--accent": "#cba6f7", "--blue": "#89b4fa", "--teal": "#94e2d5",
  "--green": "#a6e3a1", "--yellow": "#f9e2af", "--ctp-peach": "#fab387",
  "--red": "#f38ba8",
};

let mod;
beforeAll(async () => { mod = await import("../src/bpmnColors.js"); });

/// Run `fn` with a DOM stubbed in, then take it straight back out.
function withDom(fn) {
  const priorDoc = globalThis.document;
  const priorWin = globalThis.window;
  const priorCS = globalThis.getComputedStyle;
  const body = new FakeElement("body");
  globalThis.document = {
    body,
    documentElement: new FakeElement("html"),
    createElement: (tag) => new FakeElement(tag),
  };
  globalThis.window = {
    innerWidth: 1000, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (k) => TOKENS[k] ?? "" });
  try {
    return fn(body);
  } finally {
    if (priorDoc === undefined) delete globalThis.document; else globalThis.document = priorDoc;
    if (priorWin === undefined) delete globalThis.window; else globalThis.window = priorWin;
    if (priorCS === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = priorCS;
  }
}

/// A provider wired to recording stubs, as bpmn-js's injector would build it.
function provider({ selected = [] } = {}) {
  const calls = [];
  let registered = null;
  const contextPad = { registerProvider: (p) => { registered = p; } };
  const modeling = { setColor: (els, colors) => calls.push({ els, colors }) };
  const selection = { get: () => selected };
  // The module exports the DI descriptor: ["type", Ctor].
  const Ctor = mod.bpmnColorModule.bpmnColorContextPad[1];
  const inst = new Ctor(contextPad, modeling, selection);
  return { inst, calls, registered };
}

const shape = (over = {}) => ({ id: "Task_1", parent: { id: "Process_1" }, di: {}, ...over });

// ---- the module ------------------------------------------------------------

test("registers itself as a context pad provider, so the stock pad survives", () => {
  const { inst, registered } = provider();
  expect(registered).toBe(inst);
});

test("the entry is a titled edit-group button", () => {
  const { inst } = provider();
  const entry = inst.getContextPadEntries(shape())["set-color"];
  expect(entry.group).toBe("edit");
  expect(entry.title).toBe("Set color");
  expect(entry.className).toBe("bpmn-color-entry");
  expect(typeof entry.action.click).toBe("function");
});

test("no entry on a label or on the root — neither has a color of its own", () => {
  const { inst } = provider();
  expect(inst.getContextPadEntries({ id: "L", labelTarget: shape() })).toEqual({});
  expect(inst.getContextPadEntries({ id: "Root", parent: null })).toEqual({});
});

// ---- what a click paints ----------------------------------------------------

/// Open the popover for `element` and return the swatch buttons of a row.
function openRow(inst, element, rowIndex, body) {
  const entry = inst.getContextPadEntries(element)["set-color"];
  entry.action.click({ preventDefault() {}, stopPropagation() {} }, element);
  const pop = body.children.at(-1);
  return pop.children[rowIndex].children[1].children; // row → swatches wrap
}

test("a preset paints the resolved theme color, not the token", () => {
  withDom((body) => {
    const { inst, calls } = provider();
    const swatches = openRow(inst, shape(), 0, body);
    swatches[4].click(); // Green
    expect(calls).toEqual([{ els: [expect.objectContaining({ id: "Task_1" })], colors: { fill: "#a6e3a1" } }]);
    mod.closeBpmnColors();
  });
});

test("the second row paints stroke", () => {
  withDom((body) => {
    const { inst, calls } = provider();
    const swatches = openRow(inst, shape(), 1, body);
    swatches[7].click(); // Red
    expect(calls[0].colors).toEqual({ stroke: "#f38ba8" });
    mod.closeBpmnColors();
  });
});

test("the first swatch resets rather than paints", () => {
  withDom((body) => {
    const { inst, calls } = provider();
    const swatches = openRow(inst, shape(), 0, body);
    swatches[0].click(); // Default
    expect(calls[0].colors).toEqual({ fill: null });
    mod.closeBpmnColors();
  });
});

test("a multi-selection containing the clicked shape is painted whole", () => {
  withDom((body) => {
    const a = shape({ id: "A" });
    const b = shape({ id: "B" });
    const { inst, calls } = provider({ selected: [a, b] });
    openRow(inst, a, 0, body)[4].click();
    expect(calls[0].els.map((e) => e.id)).toEqual(["A", "B"]);
    mod.closeBpmnColors();
  });
});

test("a shape outside the selection is painted alone", () => {
  withDom((body) => {
    const a = shape({ id: "A" });
    const other = shape({ id: "Other" });
    const { inst, calls } = provider({ selected: [a, shape({ id: "B" })] });
    openRow(inst, other, 0, body)[4].click();
    expect(calls[0].els.map((e) => e.id)).toEqual(["Other"]);
    mod.closeBpmnColors();
  });
});

test("the popover stays up after a preset, so fill and stroke are one visit", () => {
  withDom((body) => {
    const { inst } = provider();
    const swatches = openRow(inst, shape(), 0, body);
    const open = body.children.length; // the popover is up
    swatches[4].click();
    expect(body.children.length).toBe(open);
    mod.closeBpmnColors();
    expect(body.children.length).toBe(open - 1);
  });
});

test("opening twice leaves one popover behind, not two", () => {
  withDom((body) => {
    const { inst } = provider();
    openRow(inst, shape(), 0, body);
    openRow(inst, shape(), 0, body);
    expect(body.children.filter((c) => c.className.includes("bpmn-colors")).length).toBe(1);
    mod.closeBpmnColors();
  });
});

test("every swatch is named for a screen reader", () => {
  withDom((body) => {
    const { inst } = provider();
    const names = [...openRow(inst, shape(), 0, body)].map((b) => b.getAttribute("aria-label"));
    expect(names[0]).toBe("Fill: Default");
    expect(names.at(-1)).toBe("Fill: custom color");
    expect(names.every(Boolean)).toBe(true);
    mod.closeBpmnColors();
  });
});
