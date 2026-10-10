// The settings modal's router (ui/src/settingsModal.js).
//
// What is pinned here is the behavior the rebuild exists for, not the field
// list — the schema is meant to change, the router is not:
//
//   * a pane is built the FIRST time it is shown, so the rows that probe the
//     backend (the th CLI symlink, tmux, the version) do not fire a call each
//     at whoever pressed ⌘,;
//   * the search box filters the rail on label *and* hint, because half of
//     what a person searches for is only in the explanation;
//   * a deep link opens a named pane, and a bare open comes back to the pane
//     you left;
//   * "Reset this section" touches that section's keys and nobody else's;
//   * ↑/↓ walk the rail, which is what makes the tablist a tablist;
//   * there is no Pairing pane: device pairing was removed (owner decision
//     2026-09-26), even for a user whose stored settings still switch it on;
//   * nor a Housekeeping pane or a Fleet/Notifications switch: those
//     experiments went the same day, and the Experiments pane says it is
//     empty rather than showing nothing.
//
// bun has no DOM and no Tauri: same minimal-stub approach as
// newAgent.test.js — a FakeElement tree plus a window.__TAURI__ shim installed
// before the module graph loads, so every invoke the modal makes is recorded
// rather than sent.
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
    this.checked = false;
    this.hidden = false;
    this.disabled = false;
    this.id = "";
    this.tabIndex = 0;
    this.dataset = {};
    this.selectedIndex = 0;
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
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === doc.body;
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
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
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
  click() {
    fire(this, "click");
  }
  focus() {
    doc.activeElement = this;
  }
  select() {}
  matches(sel) {
    // Tag lists ("input, select") and class chains — all the modal and a11y.js
    // ask of a selector.
    return sel.split(",").some((one) => {
      const m = one.trim().match(/^([a-zA-Z]*)((?:\.[\w-]+)*)$/);
      if (!m) return false;
      if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
      const classes = m[2] ? m[2].slice(1).split(".") : [];
      return classes.every((c) => this._classes.has(c));
    });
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

const fire = (node, type, extra = {}) => {
  for (const fn of [...(node._listeners[type] ?? [])]) {
    fn({ type, target: node, stopPropagation() {}, preventDefault() {}, ...extra });
  }
};

// ---- environment, installed before the module graph loads -------------------

let invokes = []; // command names in call order
let replies = {}; // command name -> (args) => answer, for the tests that need one
let docListeners = {};

const doc = {
  body: new FakeElement("body"),
  head: new FakeElement("head"),
  documentElement: new FakeElement("html"),
  activeElement: null,
  createElement: (t) => {
    const e = new FakeElement(t);
    // theme.js and settings.js measure with a 2d context; neither answer
    // matters here, but both must be askable.
    if (t === "canvas") {
      e.getContext = () => ({
        fillStyle: "#000",
        measureText: () => ({ width: 10 }),
        createLinearGradient: () => "grad",
        fillRect() {},
        getImageData: () => ({ data: [0, 0, 0, 255] }),
      });
    }
    return e;
  },
  createTextNode: (t) => new FakeText(t),
  addEventListener: (t, fn) => (docListeners[t] ??= []).push(fn),
  removeEventListener: (t, fn) => {
    docListeners[t] = (docListeners[t] ?? []).filter((f) => f !== fn);
  },
  querySelector: (sel) => doc.body.querySelector(sel),
  querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
};

let mod;
let settingsMod;
let uistate;

beforeAll(async () => {
  globalThis.window ??= {};
  const w = globalThis.window;
  w.__TAURI__ = {
    core: {
      invoke: (cmd, args) => {
        invokes.push(cmd);
        // A test that needs a command to answer something in particular sets
        // it here; everything else keeps the default shape.
        if (cmd in replies) return Promise.resolve(replies[cmd](args));
        // The one that answers with a list: the font index the modal primes
        // at import.
        return Promise.resolve(cmd === "font_families" ? [] : null);
      },
    },
    event: { listen: () => Promise.resolve(() => {}) },
    app: { getVersion: () => Promise.resolve("26.8.0") },
  };
  // terminals.js destructures its xterm addons off window at import.
  const addon = function () {};
  w.Terminal = addon;
  w.FitAddon = { FitAddon: addon };
  w.WebglAddon = { WebglAddon: addon };
  w.WebLinksAddon = { WebLinksAddon: addon };
  w.SearchAddon = { SearchAddon: addon };
  w.ImageAddon = { ImageAddon: addon };
  w.innerWidth = 1200;
  w.innerHeight = 800;
  w.addEventListener ??= () => {};
  w.removeEventListener ??= () => {};
  w.dispatchEvent ??= () => true;
  w.matchMedia ??= () => ({ matches: true, addEventListener() {} });
  globalThis.document = doc;
  globalThis.requestAnimationFrame ??= (fn) => fn();
  globalThis.getComputedStyle ??= () => ({ getPropertyValue: () => "" });
  globalThis.ResizeObserver ??= class {
    observe() {}
    disconnect() {}
  };
  globalThis.localStorage ??= (() => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  })();
  settingsMod = await import("../src/settings.js");
  uistate = await import("../src/uistate.js");
  mod = await import("../src/settingsModal.js");
});

beforeEach(() => {
  invokes = [];
  replies = {};
  doc.body.childNodes = [];
  doc.activeElement = null;
  docListeners = {};
  uistate.saveUiState({ settingsPane: undefined });
  settingsMod.resetSettings();
});

// ---- helpers ----------------------------------------------------------------

const panel = () => doc.body.querySelector(".settings-modal");
const tabs = () => panel().querySelectorAll(".settings-tab");
const tab = (id) => tabs().find((t) => t.id === `set-tab-${id}`);
const shownTabs = () => tabs().filter((t) => !t.hidden);
const panes = () => panel().querySelectorAll(".settings-pane");
const openPane = () => panes().find((p) => !p.hidden);
const search = () => panel().querySelector(".settings-search");
const done = () => panel().querySelectorAll(".modal-btn").at(-1);

/// Let the promise chains a pane kicks off at build time settle. The backend
/// probes are promises even when the stub answers instantly, so a pane that
/// paints from one has not painted yet when openSettings returns.
const settle = () => new Promise((r) => setTimeout(r, 0));

/// Open, run the body, close — every test leaves the module's one-modal state
/// clean for the next.
function withModal(pane, fn) {
  mod.openSettings(pane);
  try {
    return fn();
  } finally {
    done().click();
  }
}

/// withModal for a body that awaits. Same contract — the modal is closed once
/// the body settles, not once it returns a promise.
async function withModalAsync(pane, fn) {
  mod.openSettings(pane);
  try {
    return await fn();
  } finally {
    done().click();
  }
}

const type = (text) => {
  search().value = text;
  fire(search(), "input");
};

// ---- lazy panes -------------------------------------------------------------

test("opening the modal probes nothing — the panes that ask the backend are not mounted", () => {
  withModal(undefined, () => {
    expect(invokes).toEqual([]);
    expect(panes().length).toBe(1); // only the pane on screen exists
  });
});

test("a pane's backend probe runs when its pane is first opened, and only once", () => {
  withModal(undefined, () => {
    expect(invokes).not.toContain("cli_status");
    tab("cli").click();
    const asked = () => invokes.filter((c) => c === "cli_status").length;
    expect(asked()).toBe(1);
    // Away and back: the built pane is cached, so nobody probes twice.
    tab("editor").click();
    tab("cli").click();
    expect(asked()).toBe(1);
  });
});

test("each probing pane asks only its own question", () => {
  withModal(undefined, () => {
    tab("cli").click();
    expect(invokes).toEqual(["cli_status"]);
    tab("terminal").click(); // the tmux row lives here
    expect(invokes).toEqual(["cli_status", "tmux_probe"]);
  });
});

// ---- search -----------------------------------------------------------------

test("search filters the rail to the sections that have a matching field", () => {
  withModal(undefined, () => {
    expect(shownTabs().length).toBe(tabs().length);
    type("scrollback");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-terminal"]);
    type("");
    expect(shownTabs().length).toBe(tabs().length);
  });
});

test("search matches a field's hint, not just its label", () => {
  withModal(undefined, () => {
    // "clipboard" appears nowhere in a label — only in copy-on-select's hint.
    type("clipboard");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-terminal"]);
  });
});

test("a search that empties the open pane moves to the first pane that answers", () => {
  withModal("appearance", () => {
    type("scrollback");
    expect(openPane().id).toBe("set-pane-terminal");
  });
});

test("search marks the matching rows in the open pane and clears them again", () => {
  withModal("terminal", () => {
    type("parked");
    const hits = openPane().querySelectorAll(".settings-hit");
    expect(hits.length).toBe(1);
    expect(hits[0].textContent).toContain("Parked projects");
    // A word in three of this pane's hints lights all three rows.
    type("scrollback");
    expect(openPane().querySelectorAll(".settings-hit").length).toBe(3);
    type("");
    expect(openPane().querySelectorAll(".settings-hit").length).toBe(0);
  });
});

// ---- experiments ------------------------------------------------------------
// The Fleet dashboard and Notifications experiments were removed (owner
// request 2026-09-26), and with them the Housekeeping pane, whose switches
// only ever steered the fleet's broom drawer, and the OS-banner switch nested
// under Notifications. The Experiments pane stays, for the next experiment.

test("the Experiments pane stays last on the rail, with its preamble", () => {
  withModal("experiments", () => {
    expect(openPane().id).toBe("set-pane-experiments");
    // Last, deliberately: nothing in it is load-bearing, so it sits below the
    // panes that change how the app behaves.
    expect(shownTabs().at(-1).id).toBe("set-tab-experiments");
    expect(openPane().querySelector(".settings-pane-blurb")?.textContent)
      .toContain("off by default");
  });
});

test("with nothing in it, the Experiments pane says so and offers no switches", () => {
  withModal("experiments", () => {
    expect(openPane().querySelectorAll(".settings-check").length).toBe(0);
    expect(openPane().querySelectorAll("input").length).toBe(0);
    expect(openPane().textContent).toContain("No experiments right now.");
    // Nothing stored, so nothing to reset (the CLI pane's rule).
    expect(openPane().querySelector(".settings-pane-foot")).toBe(null);
  });
});

test("the defaults carry no key for a removed surface", () => {
  const gone = ["expFleet", "expNotifications", "agentNotify", "hkAutoClean", "hkAutoCleanDays"];
  expect(gone.filter((k) => k in settingsMod.DEFAULTS)).toEqual([]);
  // Every experiment ships off, so with none shipping there is no exp* key.
  expect(Object.keys(settingsMod.DEFAULTS).filter((k) => /^exp[A-Z]/.test(k))).toEqual([]);
});

test("the retired Agents pane is gone from the rail entirely", () => {
  withModal(undefined, () => {
    expect(tab("agents")).toBeUndefined();
  });
});

test("there is no Housekeeping pane, and a deep link to it falls back", () => {
  withModal(undefined, () => {
    expect(tab("housekeeping")).toBeUndefined();
  });
  withModal("housekeeping", () => {
    expect(openPane().id).toBe("set-pane-appearance");
  });
});

test("an install whose stored settings still switch the old experiments on opens cleanly", () => {
  // What an upgraded user's blob holds: both experiments on, the banner
  // switch, and the housekeeping pair. They are ignored, not migrated —
  // nothing reads them, and none of them brings a pane, a row or a switch
  // back.
  const stale = { expFleet: true, expNotifications: true, agentNotify: false, hkAutoClean: true, hkAutoCleanDays: 3 };
  uistate.saveUiState({ settings: { ...(uistate.getUiState().settings || {}), ...stale } });
  settingsMod.setSettings(stale);
  withModal(undefined, () => {
    for (const t of tabs()) t.click(); // every pane builds without throwing
    expect(tab("housekeeping")).toBeUndefined();
    tab("experiments").click();
    expect(openPane().querySelectorAll(".settings-check").length).toBe(0);
    expect(openPane().textContent).toContain("No experiments right now.");
    for (const q of ["fleet", "notification", "auto-clean", "bell"]) {
      type(q);
      expect([q, shownTabs().map((t) => t.id)]).toEqual([q, []]);
    }
  });
  withModal("experiments", () => {
    expect(openPane().id).toBe("set-pane-experiments");
  });
});

// ---- deep links and the remembered pane -------------------------------------

test("openSettings(id) deep-links straight to that pane", () => {
  withModal("lsp", () => {
    expect(openPane().id).toBe("set-pane-lsp");
    expect(tab("lsp").getAttribute("aria-selected")).toBe("true");
  });
});

test("a pane named by nobody falls back to the first section rather than blank", () => {
  withModal("no-such-pane", () => {
    expect(openPane().id).toBe("set-pane-appearance");
  });
});

test("a bare open comes back to the pane the last one was left on", () => {
  withModal(undefined, () => {
    tab("editor").click();
  });
  expect(uistate.getUiState().settingsPane).toBe("editor");
  withModal(undefined, () => {
    expect(openPane().id).toBe("set-pane-editor");
  });
});

test("a deep link to an already-open modal moves it to that pane", () => {
  mod.openSettings("terminal");
  mod.openSettings("lsp");
  expect(panel().querySelectorAll(".settings-pane").find((p) => !p.hidden).id)
    .toBe("set-pane-lsp");
  done().click();
});

// ---- reset ------------------------------------------------------------------

test("reset this section restores that section's keys and leaves the others alone", () => {
  settingsMod.setSettings({ termScrollback: 500, editorTabSize: 8 });
  withModal("terminal", () => {
    const reset = openPane().querySelector(".settings-pane-foot").querySelector("button");
    reset.click();
    expect(settingsMod.getSetting("termScrollback")).toBe(settingsMod.DEFAULTS.termScrollback);
    // A neighbouring pane's preference is not this button's business.
    expect(settingsMod.getSetting("editorTabSize")).toBe(8);
  });
});

test("reset this section repaints its own controls from the restored values", () => {
  settingsMod.setSettings({ termScrollback: 500 });
  withModal("terminal", () => {
    const values = () => openPane().querySelectorAll("input").map((i) => String(i.value));
    expect(values()).toContain("500");
    openPane().querySelector(".settings-pane-foot").querySelector("button").click();
    // Every control read its value once, at build time, so the pane has to be
    // rebuilt for a reset to be visible rather than only stored.
    expect(values()).not.toContain("500");
    expect(values()).toContain(String(settingsMod.DEFAULTS.termScrollback));
  });
});

// ---- no pairing -----------------------------------------------------------------
// Device pairing was removed (owner decision 2026-09-26). A user who had the
// experiment on still has `expPairing: true` in their stored settings; it
// must bring nothing back.

test("there is no Pairing pane, even for a user whose stored settings switch it on", () => {
  settingsMod.setSettings({ expPairing: true });
  withModal(undefined, () => {
    expect(tab("peers")).toBeUndefined();
    expect(tabs().map((t) => t.textContent).filter((t) => /pair/i.test(t))).toEqual([]);
    type("pair");
    expect(shownTabs().map((t) => t.id)).toEqual([]);
  });
  withModal("peers", () => {
    expect(openPane().id).toBe("set-pane-appearance"); // a deep link to it falls back
  });
});

test("the Experiments pane has no Pairing switch, and the defaults no pairing key", () => {
  settingsMod.setSettings({ expPairing: true });
  withModal("experiments", () => {
    const labels = [...openPane().querySelectorAll(".settings-check")].map((w) => w.textContent);
    expect(labels.filter((l) => /pair/i.test(l))).toEqual([]);
  });
  expect(Object.keys(settingsMod.DEFAULTS).filter((k) => /pair|peer/i.test(k))).toEqual([]);
});

test("no pane asks the backend anything about pairing", () => {
  settingsMod.setSettings({ expPairing: true, expFleet: true, expNotifications: true });
  withModal(undefined, () => {
    for (const t of tabs()) t.click();
  });
  const pairing = invokes.filter((c) => /(^|_)(peer|peers|pairing|unpair)(_|$)/.test(c));
  expect(pairing).toEqual([]);
});

test("the panes with nothing stored — the CLI link, updates — offer no reset", () => {
  withModal("cli", () => {
    expect(openPane().querySelector(".settings-pane-foot")).toBe(null);
  });
});

test("the footer's global reset restores every pane's keys at once", () => {
  settingsMod.setSettings({ termScrollback: 500, editorTabSize: 8 });
  withModal("terminal", () => {
    panel().querySelectorAll(".modal-btn").find((b) => b.textContent === "Reset all settings").click();
    expect(settingsMod.getSetting("termScrollback")).toBe(settingsMod.DEFAULTS.termScrollback);
    expect(settingsMod.getSetting("editorTabSize")).toBe(settingsMod.DEFAULTS.editorTabSize);
  });
});

// ---- accessibility ----------------------------------------------------------

test("the rail is a tablist whose items point at the panels they open", () => {
  withModal("terminal", () => {
    const rail = panel().querySelector(".settings-rail");
    expect(rail.getAttribute("role")).toBe("tablist");
    expect(rail.getAttribute("aria-orientation")).toBe("vertical");
    expect(tab("terminal").getAttribute("role")).toBe("tab");
    expect(tab("terminal").getAttribute("aria-controls")).toBe("set-pane-terminal");
    expect(openPane().getAttribute("role")).toBe("tabpanel");
    expect(openPane().getAttribute("aria-labelledby")).toBe("set-tab-terminal");
  });
});

test("only the selected rail item is in the tab order — a roving tabindex", () => {
  withModal("terminal", () => {
    expect(tab("terminal").tabIndex).toBe(0);
    expect(tab("editor").tabIndex).toBe(-1);
    tab("editor").click();
    expect(tab("terminal").tabIndex).toBe(-1);
    expect(tab("editor").tabIndex).toBe(0);
  });
});

test("arrow down and up move to the next and previous section, wrapping", () => {
  withModal("appearance", () => {
    const rail = panel().querySelector(".settings-rail");
    fire(rail, "keydown", { key: "ArrowDown" });
    expect(openPane().id).toBe("set-pane-terminal");
    fire(rail, "keydown", { key: "ArrowUp" });
    expect(openPane().id).toBe("set-pane-appearance");
    // Up from the first item lands on the last one.
    fire(rail, "keydown", { key: "ArrowUp" });
    expect(openPane().id).toBe(tabs().at(-1).id.replace("set-tab-", "set-pane-"));
  });
});

test("the arrows walk only the sections search has left on the rail", () => {
  withModal("appearance", () => {
    type("font"); // appearance's two font fields, and nothing else
    const rail = panel().querySelector(".settings-rail");
    fire(rail, "keydown", { key: "ArrowDown" });
    expect(openPane().id).toBe("set-pane-appearance");
  });
});

test("⌘F puts the caret in the search box, since keys.js stands down for modals", () => {
  withModal("terminal", () => {
    for (const fn of docListeners.keydown ?? []) {
      fn({ key: "f", metaKey: true, preventDefault() {}, stopPropagation() {} });
    }
    expect(doc.activeElement).toBe(search());
  });
});

// ---- Editor keybinding preset -------------------------------------------

test("the keybinding preset ships on default and the editor pane offers vim and emacs", () => {
  expect(settingsMod.DEFAULTS.editorKeymap).toBe("default");
  withModal("editor", () => {
    const sel = openPane().querySelectorAll("select")
      .find((s) => s.querySelectorAll("option").some((o) => o.value === "vim"));
    expect(sel).toBeDefined();
    const values = sel.querySelectorAll("option").map((o) => o.value);
    expect(values).toEqual(["default", "vim", "emacs"]);
    expect(sel.value).toBe("default");
    sel.value = "vim";
    fire(sel, "change");
    expect(settingsMod.getSetting("editorKeymap")).toBe("vim");
  });
});

// ---- Editor hints -------------------------------------------------------

test("contextual hints ship on and the editor pane can switch them off", () => {
  expect(settingsMod.DEFAULTS.editorHints).toBe(true);
  withModal("editor", () => {
    const box = openPane().querySelectorAll("input").find((i) => i.id === "set-editorHints");
    expect(box).toBeDefined();
    expect(box.type).toBe("checkbox");
    expect(box.checked).toBe(true);
    box.checked = false;
    fire(box, "change");
    expect(settingsMod.getSetting("editorHints")).toBe(false);
  });
});

// ---- AI inline completion ---------------------------------------------------

test("the Editor pane offers AI inline completion — off / on request / automatic — on request by default", () => {
  withModal("editor", () => {
    type("inline completion");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-editor"]);
    const hits = openPane().querySelectorAll(".settings-hit");
    expect(hits.length).toBe(1);
    const sel = hits[0].querySelector("select");
    expect(sel.querySelectorAll("option").map((o) => o.value)).toEqual(["off", "manual", "auto"]);
    expect(sel.value).toBe("manual");
    // The hint says whose credentials do the work: the user's own CLI, never
    // an API key of ours (PRODUCT.md: zero Anthropic auth code).
    expect(hits[0].textContent).toMatch(/claude/);
    expect(hits[0].textContent).toContain("⌥\\");
    expect(settingsMod.DEFAULTS.editorGhostText).toBe("manual");
  });
});

// ---- Breadcrumbs ---------------------------------------------------------

test("breadcrumbs ship on, and the editor pane has the toggle", () => {
  expect(settingsMod.DEFAULTS.editorBreadcrumbs).toBe(true);
  withModal("editor", () => {
    const rows = [...openPane().querySelectorAll(".settings-row")];
    const row = rows.find((r) => /breadcrumb/i.test(r.querySelector(".settings-label")?.textContent ?? ""));
    expect(row).toBeDefined();
    const box = row.querySelector("input");
    expect(box.type).toBe("checkbox");
    expect(box.checked).toBe(true);
    box.checked = false;
    fire(box, "change");
    expect(settingsMod.getSetting("editorBreadcrumbs")).toBe(false);
  });
});

// ---- no read-only drawings ---------------------------------------------------
// The read-only drawing view was removed (owner decision 2026-09-30): the
// drawing editor is the only drawing view. A user who had switched it on still
// has `excalidrawReadOnly: true` in their stored settings; like the retired
// experiments it is ignored, not migrated, and must bring nothing back.

test("there is no read-only drawings switch, even for a user whose stored settings switch it on", () => {
  expect(Object.keys(settingsMod.DEFAULTS).filter((k) => /excalidraw|drawing/i.test(k))).toEqual([]);
  settingsMod.setSettings({ excalidrawReadOnly: true });
  withModal("editor", () => {
    const labels = [...openPane().querySelectorAll(".settings-label")].map((l) => l.textContent);
    expect(labels.filter((l) => /drawing|read-only/i.test(l))).toEqual([]);
  });
  withModal(undefined, () => {
    type("read-only drawings");
    expect(shownTabs().map((t) => t.id)).toEqual([]);
  });
});

// ---- Automatic language-server installs --------------------------------------

test("automatic server installs ship on, and the LSP pane can switch them off", () => {
  expect(settingsMod.DEFAULTS.lspAutoInstall).toBe(true);
  withModal("lsp", () => {
    const rows = [...openPane().querySelectorAll(".settings-row")];
    const row = rows.find((r) => /automatically/i.test(r.querySelector(".settings-label")?.textContent ?? ""));
    expect(row).toBeDefined();
    const box = row.querySelector("input");
    expect(box.type).toBe("checkbox");
    expect(box.checked).toBe(true);
    box.checked = false;
    fire(box, "change");
    expect(settingsMod.getSetting("lspAutoInstall")).toBe(false);
  });
});

// ---- Quick terminal ------------------------------------------------------------
// A global hotkey takes its keys from every app on the Mac, so it ships off;
// the Terminal pane switches it on and records the hotkey by pressing it.

test("the quick terminal ships off, and the Terminal pane records its hotkey", () => {
  expect(settingsMod.DEFAULTS.quickTerminal).toBe(false);
  withModal("terminal", () => {
    const labels = [...openPane().querySelectorAll(".settings-label")].map((l) => l.textContent);
    expect(labels).toContain("Quick terminal");
    expect(labels).toContain("Hide quick terminal on focus loss");
    const rows = [...openPane().querySelectorAll(".settings-row")];
    const row = rows.find((r) => r.querySelector(".settings-label")?.textContent === "Quick terminal hotkey");
    const input = row.querySelector("input");
    expect(input.value).toBe("⌃`");
    const press = (code, mods = {}) =>
      fire(input, "keydown", { key: code, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });
    fire(input, "focus");
    press("KeyA"); // a bare letter is refused, and the recorder keeps waiting
    expect(settingsMod.getSetting("quickHotkey")).toBe("Control+Backquote");
    press("KeyK", { altKey: true, metaKey: true });
    expect(settingsMod.getSetting("quickHotkey")).toBe("Option+Command+KeyK");
    expect(input.value).toBe("⌥⌘K");
  });
});

// ---- The phone's settings ----------------------------------------------------------
// The iPhone app shows only what works there: no rows about this machine, no
// global hotkey, nothing that runs a local CLI.

test("the phone's schema drops the desktop-only rows and the panes they emptied", () => {
  const phone = mod.forPhone(mod.SECTIONS);
  const ids = phone.map((s) => s.id);
  expect(ids).not.toContain("cli");
  expect(ids).not.toContain("updates");
  expect(ids).toContain("experiments"); // empty, and says so
  const keys = phone.flatMap((s) => s.fields.map((f) => f.key));
  for (const k of ["tmux", "tmuxOffer", "quickTerminal", "quickHotkey", "quickHideOnBlur",
    "editorHints", "editorGhostText", "editorOpenExternal", "cliLink", "updates"]) {
    expect(keys).not.toContain(k);
  }
  for (const k of ["theme", "termFontSize", "termScrollback", "tmuxStatus", "editorWrap", "lspEnabled", "remoteServerDir"]) {
    expect(keys).toContain(k);
  }
  // The desktop's schema is untouched.
  expect(mod.SECTIONS.find((s) => s.id === "terminal").fields.some((f) => f.key === "tmux")).toBe(true);
});
