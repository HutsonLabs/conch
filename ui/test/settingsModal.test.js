// The settings modal's router (ui/src/settingsModal.js).
//
// What is pinned here is the behavior the rebuild exists for, not the field
// list — the schema is meant to change, the router is not:
//
//   * a pane is built the FIRST time it is shown, so the rows that probe the
//     backend (the th CLI symlink, the version) do not fire a call each
//     at whoever pressed ⌘,;
//   * the search box filters the rail on label *and* hint, because half of
//     what a person searches for is only in the explanation;
//   * a deep link opens a named pane, and a bare open comes back to the pane
//     you left;
//   * search lists matching rows from every pane in one results list, each
//     tagged with the pane it lives in;
//   * the ids of panes folded into others (lsp, cli, remote, updates) still
//     deep-link, to the pane their rows went to;
//   * "Reset <pane>" (in the ⋯ menu) touches that pane's keys and nobody
//     else's, and a changed row carries its own Reset;
//   * ↑/↓ walk the rail, which is what makes the tablist a tablist;
//   * there is no Pairing pane: device pairing was removed (owner decision
//     2026-09-26), even for a user whose stored settings still switch it on;
//   * nor a Housekeeping pane or a Fleet/Notifications switch: those
//     experiments went the same day, and the Experiments pane, empty between
//     trials, has no rail item until something is in it.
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
  prepend(n) {
    n.parentNode = this;
    this.childNodes.unshift(n);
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
const done = () => panel().querySelector(".settings-done");
/// The ⋯ menu's items, opened first.
const menuItem = (re) => {
  panel().querySelector(".settings-more-btn").click();
  return panel().querySelectorAll(".settings-menu-item").find((b) => re.test(b.textContent));
};
const results = () => panel().querySelector(".settings-results");
const resultRows = () => results().querySelectorAll(".settings-row");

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
    tab("general").click();
    const asked = () => invokes.filter((c) => c === "cli_status").length;
    expect(asked()).toBe(1);
    // Away and back: the built pane is cached, so nobody probes twice.
    tab("editor").click();
    tab("general").click();
    expect(asked()).toBe(1);
  });
});

test("each probing pane asks only its own question", () => {
  withModal(undefined, () => {
    tab("general").click(); // the th link and the version live here
    expect(invokes).toEqual(["cli_status"]);
    tab("terminal").click(); // Claude Code's colors, mapped by the backend for the preview strip
    expect(invokes).toEqual(["cli_status", "claude_skin_preview"]);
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

test("search lists the matching rows from every pane at once, each saying where it lives", () => {
  withModal("terminal", () => {
    type("font size");
    // The open pane steps aside for the results; nothing else is on screen.
    expect(openPane()).toBe(results());
    const keys = resultRows().map((r) => r.dataset.key);
    expect(keys).toEqual(["termFontSize", "editorFontSize"]);
    expect(resultRows()[0].querySelector(".settings-where").textContent).toBe("Appearance");
    // The rail counts the hits per pane.
    expect(tab("appearance").querySelector(".settings-tab-count").textContent).toBe("2");
  });
});

test("a result's controls are live, and clearing the search brings the pane back", () => {
  withModal("terminal", () => {
    type("parked");
    expect(resultRows().length).toBe(1);
    const input = resultRows()[0].querySelector("input");
    input.value = "5";
    fire(input, "change");
    expect(settingsMod.getSetting("termRetainAnchors")).toBe(5);
    type("");
    expect(results()).toBe(null);
    expect(openPane().id).toBe("set-pane-terminal");
  });
});

test("a result's pane link opens that pane on the row", () => {
  withModal("appearance", () => {
    type("signature");
    resultRows()[0].querySelector(".settings-where").click();
    expect(search().value).toBe("");
    expect(openPane().id).toBe("set-pane-editor");
    const lit = openPane().querySelectorAll(".settings-hit");
    expect(lit.map((r) => r.dataset.key)).toEqual(["lspSignatureHelp"]);
  });
});

test("a search with no answer says so", () => {
  withModal(undefined, () => {
    type("zzzz");
    expect(shownTabs()).toEqual([]);
    expect(results().textContent).toContain("No settings match");
  });
});

// ---- experiments ------------------------------------------------------------
// The Fleet dashboard and Notifications experiments were removed (owner
// request 2026-09-26), and with them the Housekeeping pane, whose switches
// only ever steered the fleet's broom drawer, and the OS-banner switch nested
// under Notifications. The Experiments pane stays, for the next experiment.

test("the Experiments pane stays last in the schema, with its preamble", () => {
  // Last, deliberately: nothing in it is load-bearing, so it sits below the
  // panes that change how the app behaves.
  const exp = mod.SECTIONS.at(-1);
  expect(exp.id).toBe("experiments");
  expect(exp.blurb).toContain("off by default");
});

test("with nothing in it, the Experiments pane has no rail item, and a deep link to it falls back", () => {
  expect(mod.SECTIONS.at(-1).fields).toEqual([]);
  withModal("experiments", () => {
    expect(tab("experiments")).toBeUndefined();
    expect(openPane().id).toBe("set-pane-appearance");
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
    expect(tab("experiments")).toBeUndefined();
    for (const q of ["fleet", "auto-clean"]) {
      type(q);
      expect([q, shownTabs().map((t) => t.id)]).toEqual([q, []]);
    }
    // The top bar's own bell switch (Appearance ▸ Layout) is the one match
    // for "bell"; "notification" also finds Settings ▸ Notifications'
    // Minimal notifications switch — the app's own, not the old experiment.
    type("bell");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-appearance"]);
    type("notification");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-appearance", "set-tab-notifications"]);
  });
});

// ---- deep links and the remembered pane -------------------------------------

test("openSettings(id) deep-links straight to that pane", () => {
  withModal("terminal", () => {
    expect(openPane().id).toBe("set-pane-terminal");
    expect(tab("terminal").getAttribute("aria-selected")).toBe("true");
  });
});

test("the ids of folded panes open the pane their rows went to, on the row", () => {
  for (const [id, pane, key] of [
    ["lsp", "editor", "lspEnabled"],
    ["remote", "general", "remoteServerDir"],
    ["cli", "general", "cliLink"],
  ]) {
    withModal(id, () => {
      expect([id, openPane().id]).toEqual([id, `set-pane-${pane}`]);
      expect(tab(pane).getAttribute("aria-selected")).toBe("true");
      expect(openPane().querySelectorAll(".settings-hit").map((r) => r.dataset.key)).toEqual([key]);
    });
  }
  // What remoteIncident's "set server directory" remedy sends.
  expect(uistate.getUiState().settingsPane).toBe("general");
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
    .toBe("set-pane-editor");
  done().click();
});

// ---- reset ------------------------------------------------------------------

test("the ⋯ menu's pane reset restores that pane's keys and leaves the others alone", () => {
  settingsMod.setSettings({ termScrollback: 500, editorTabSize: 8 });
  withModal("terminal", () => {
    const reset = menuItem(/^Reset Terminal to defaults$/);
    expect(reset.hidden).toBe(false);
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
    menuItem(/^Reset Terminal/).click();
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

test("a changed row wears a dot and its own Reset, which puts back that row alone", () => {
  settingsMod.setSettings({ termScrollback: 500, termCursorBlink: false });
  withModal("terminal", () => {
    const row = (k) => openPane().querySelectorAll(".settings-row").find((r) => r.dataset.key === k);
    expect(row("termScrollback").classList.contains("settings-changed")).toBe(true);
    expect(row("termImages").classList.contains("settings-changed")).toBe(false);
    row("termScrollback").querySelector(".settings-row-reset").click();
    expect(settingsMod.getSetting("termScrollback")).toBe(settingsMod.DEFAULTS.termScrollback);
    expect(settingsMod.getSetting("termCursorBlink")).toBe(false);
    // Rebuilt from the restored value, and the dot follows.
    expect(row("termScrollback").querySelector("input").value).toBe(settingsMod.DEFAULTS.termScrollback);
    expect(row("termScrollback").classList.contains("settings-changed")).toBe(false);
    // A change made from the control lights the dot without a rebuild.
    const box = row("termImages").querySelector("input");
    box.checked = !box.checked;
    fire(box, "change");
    expect(row("termImages").classList.contains("settings-changed")).toBe(true);
  });
});

test("the status rows — the CLI link, updates — carry no changed-dot or reset", () => {
  withModal("general", () => {
    for (const k of ["cliLink", "updates"]) {
      const row = openPane().querySelectorAll(".settings-row").find((r) => r.dataset.key === k);
      expect([k, row.querySelector(".settings-row-reset")]).toEqual([k, null]);
    }
  });
});

test("Reset all, in the ⋯ menu, asks first and then restores every pane's keys", async () => {
  settingsMod.setSettings({ termScrollback: 500, editorTabSize: 8 });
  await withModalAsync("terminal", async () => {
    menuItem(/^Reset all/).click();
    await settle();
    const confirm = doc.body.querySelector(".confirm-overlay");
    expect(confirm).not.toBe(null);
    expect(settingsMod.getSetting("termScrollback")).toBe(500); // nothing yet
    confirm.querySelectorAll(".modal-btn").find((b) => b.textContent === "Reset all").click();
    await settle();
    expect(settingsMod.getSetting("termScrollback")).toBe(settingsMod.DEFAULTS.termScrollback);
    expect(settingsMod.getSetting("editorTabSize")).toBe(settingsMod.DEFAULTS.editorTabSize);
  });
});

test("there is no footer: Done sits in the header, and the resets only in the ⋯ menu", () => {
  withModal("terminal", () => {
    expect(panel().querySelector(".modal-actions")).toBe(null);
    expect(panel().querySelector(".settings-head").contains(done())).toBe(true);
    expect(panel().querySelectorAll(".modal-btn").filter((b) => /reset/i.test(b.textContent))).toEqual([]);
  });
});

// ---- controls -----------------------------------------------------------------

test("the theme is a grid of cards — Default, then the Gogh themes — that switch it", async () => {
  const { loadCatalog } = await import("../src/themes.js");
  await withModalAsync("appearance", async () => {
    await loadCatalog();
    await settle();
    const cards = openPane().querySelectorAll(".settings-theme");
    expect(cards.length).toBe(58);
    expect(cards[0].dataset.theme).toBe("default");
    expect(cards[0].title).toBe("Default");
    expect(cards[0].getAttribute("aria-checked")).toBe("true");
    const latte = cards.find((c) => c.dataset.theme === "gogh:catppuccin-latte");
    // The tooltip names the author; the art carries the six ANSI hues.
    expect(latte.title).toBe("Catppuccin Latte — Catppuccin");
    expect(latte.querySelector(".settings-theme-dots").children).toHaveLength(6);
    expect(latte.querySelector(".settings-theme-name").textContent).toBe("Catppuccin Lattelight");
    latte.click();
    expect(settingsMod.getSetting("theme")).toBe("gogh:catppuccin-latte");
    // The colors go with the id, so the next boot paints it catalog unloaded.
    expect(settingsMod.getSetting("themeSource")).toMatchObject({ id: "gogh:catppuccin-latte", variant: "light" });
    expect(latte.getAttribute("aria-checked")).toBe("true");
    expect(cards.filter((c) => c.getAttribute("aria-checked") === "true").length).toBe(1);
    cards[0].click();
    expect(settingsMod.getSetting("theme")).toBe("default");
    expect(settingsMod.getSetting("themeSource")).toBe(null);
    // No terminal/editor sample any more.
    expect(openPane().querySelector(".settings-preview")).toBe(null);
  });
});

test("the theme grid has its own search, light/dark and family chips, a count and an empty state", async () => {
  const { loadCatalog } = await import("../src/themes.js");
  await loadCatalog();
  await withModalAsync("appearance", async () => {
    const wrap = openPane().querySelector(".settings-themes-wrap");
    const box = wrap.querySelector(".settings-theme-search");
    const count = () => wrap.querySelector(".settings-themes-count").textContent;
    const shown = () => wrap.querySelectorAll(".settings-theme").filter((c) => !c.hidden).map((c) => c.dataset.theme);
    const chip = (id) => wrap.querySelectorAll(".settings-themes-chip").find((b) => b.dataset.family === id);
    const variant = (v) => wrap.querySelectorAll(".settings-seg-btn").find((b) => b.dataset.value === v);
    expect(count()).toBe("58 themes");
    // One tab stop for 58 cards: the kept one.
    expect(wrap.querySelectorAll(".settings-theme").filter((c) => c.tabIndex === 0).map((c) => c.dataset.theme)).toEqual(["default"]);

    box.value = "ar";
    fire(box, "input");
    expect(shown()).toEqual([
      "gogh:aizen-dark", "gogh:astrodark", "gogh:atlas-ragnarok", "gogh:clear-dark", "gogh:datum-dark",
      "gogh:default-dark", "gogh:jetbrains-islands-dark", "gogh:monospace-dark", "gogh:ocean-dark",
      "gogh:one-dark", "gogh:solarized-light", "gogh:tokyo-city-terminal-dark", "gogh:tokyo-night-terminal-dark",
      "gogh:ultra-dark", "gogh:zenbones-dark",
    ]);
    expect(count()).toBe("15 of 58 themes");

    variant("light").click();
    expect(variant("light").getAttribute("aria-checked")).toBe("true");
    expect(shown()).toEqual(["gogh:solarized-light"]);

    // Families: plain dots, named for screen readers and the tooltip.
    expect(chip("brown").textContent).toBe("");
    expect(chip("brown").getAttribute("aria-label")).toBe("Brown & beige");
    expect(chip("brown").title).toBe("Brown & beige");
    expect(chip("all").textContent).toBe("");
    expect(chip("all").getAttribute("aria-label")).toBe("All colors");
    // Solarized's beige.
    chip("brown").click();
    expect(chip("brown").getAttribute("aria-pressed")).toBe("true");
    expect(chip("all").getAttribute("aria-pressed")).toBe("false");
    expect(shown()).toContain("gogh:solarized-light");
    const brownOnly = shown().length;
    // Multi-select: blue joins brown (any of them), it doesn't replace it.
    chip("blue").click();
    expect(chip("brown").getAttribute("aria-pressed")).toBe("true");
    expect(chip("blue").getAttribute("aria-pressed")).toBe("true");
    expect(shown()).toContain("gogh:solarized-light");
    expect(shown().length).toBeGreaterThanOrEqual(brownOnly);
    // Brown off leaves blue alone: no Solarized.
    chip("brown").click();
    expect(chip("brown").getAttribute("aria-pressed")).toBe("false");
    expect(shown()).toEqual([]);
    expect(wrap.querySelector(".settings-themes-empty").hidden).toBe(false);
    expect(wrap.querySelector(".settings-themes-empty").textContent).toContain("No themes match “ar”.");
    // The last dot off is all colors again.
    chip("blue").click();
    expect(chip("blue").getAttribute("aria-pressed")).toBe("false");
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    expect(wrap.querySelector(".settings-themes-empty").hidden).toBe(true);
    // All clears a selection of several.
    chip("blue").click();
    chip("red").click();
    chip("all").click();
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    expect(chip("blue").getAttribute("aria-pressed")).toBe("false");
    expect(chip("red").getAttribute("aria-pressed")).toBe("false");

    // Clear filters puts everything back.
    chip("blue").click();
    chip("green").click();
    wrap.querySelector(".settings-themes-clear").click();
    expect(box.value).toBe("");
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    expect(chip("green").getAttribute("aria-pressed")).toBe("false");
    expect(count()).toBe("58 themes");
    expect(variant("all").getAttribute("aria-checked")).toBe("true");
  });
});

test("Esc in the theme search clears it; with nothing in it, Esc closes Settings", async () => {
  mod.openSettings("appearance");
  const box = openPane().querySelector(".settings-theme-search");
  const wrap = openPane().querySelector(".settings-themes-wrap");
  box.value = "nord";
  fire(box, "input");
  expect(wrap.querySelector(".settings-themes-count").textContent).not.toBe("58 themes");
  box.dispatchEvent = (ev) => fire(box, ev.type);
  const esc = () => (docListeners.keydown ?? []).forEach((fn) =>
    fn({ key: "Escape", target: box, stopPropagation() {}, preventDefault() {} }));
  esc();
  expect(box.value).toBe("");
  expect(wrap.querySelector(".settings-themes-count").textContent).toMatch(/^58 themes$/);
  expect(panel()).not.toBe(null);
  esc();
  expect(panel()).toBe(null);
});

test("the settings search matches theme names, and shows just those cards", async () => {
  const { loadCatalog } = await import("../src/themes.js");
  await loadCatalog();
  await withModalAsync("appearance", async () => {
    search().value = "night";
    fire(search(), "input");
    const wrap = results().querySelector(".settings-themes-wrap");
    expect(wrap).not.toBe(null);
    const names = wrap.querySelectorAll(".settings-theme").map((c) => c.dataset.theme);
    expect(names).toEqual([
      "gogh:cherry-midnight", "gogh:grok-night", "gogh:midnight-haze", "gogh:nightfox",
      "gogh:tokyo-night-terminal-dark", "gogh:tomorrow-night",
    ]);
    // A word the row itself answers to keeps the whole grid.
    search().value = "theme";
    fire(search(), "input");
    expect(results().querySelector(".settings-themes-wrap").querySelectorAll(".settings-theme")).toHaveLength(58);
  });
});

test("the cursor shape is a segmented control", () => {
  withModal("terminal", () => {
    const seg = openPane().querySelector(".settings-seg");
    seg.querySelectorAll(".settings-seg-btn").find((b) => b.dataset.value === "bar").click();
    expect(settingsMod.getSetting("termCursorStyle")).toBe("bar");
  });
});

test("Transparency is solid at 0, and the OS's Reduce transparency forces solid", () => {
  const { glassMode, glassMix, systemReduces, DEFAULTS } = settingsMod;
  // No html.vibrant under bun: the off-the-Mac default.
  expect(DEFAULTS.transparency).toBe(0);
  expect(glassMode(0, false)).toBe("solid");
  expect(glassMode(1, false)).toBe("frost");
  expect(glassMode(100, false)).toBe("frost");
  expect(glassMode(100, true)).toBe("solid");
  expect(glassMode(undefined, false)).toBe("solid");
  expect(glassMode("bogus", false)).toBe("solid");
  expect(glassMix(100)).toEqual({ "--glass-mix": "100%", "--panel-mix": "80%", "--panel-mix-light": "84%" });
  expect(glassMix(0)).toEqual({ "--glass-mix": "0%", "--panel-mix": "100%", "--panel-mix-light": "100%" });
  expect(glassMix(50)).toEqual({ "--glass-mix": "50%", "--panel-mix": "90%", "--panel-mix-light": "92%" });
  expect(glassMix(400)["--glass-mix"]).toBe("100%");
  expect(systemReduces({ mediaReduces: false, osReduces: null })).toBe(false);
  expect(systemReduces({ mediaReduces: true, osReduces: null })).toBe(true);
  expect(systemReduces({ mediaReduces: false, osReduces: true })).toBe(true);
  expect(systemReduces({ mediaReduces: false, osReduces: false })).toBe(false);
});

test("Reduce transparency's old values move onto the slider", () => {
  const { adoptTransparency } = settingsMod;
  expect(adoptTransparency({ reduceTransparency: "on", theme: "x" })).toEqual({ transparency: 0, theme: "x" });
  expect(adoptTransparency({ reduceTransparency: "off" })).toEqual({ transparency: 100 });
  expect(adoptTransparency({ reduceTransparency: "system" })).toEqual({}); // the platform's default
  expect(adoptTransparency({ reduceTransparency: "on", transparency: 40 })).toEqual({ transparency: 40 });
  expect(adoptTransparency({ transparency: 40 })).toBe(null);
  expect(adoptTransparency(undefined)).toBe(null);
});

test("a retired theme id moves to Default or to Gogh's port of it", () => {
  const { adoptGoghTheme } = settingsMod;
  expect(adoptGoghTheme({ theme: "neutral-light", uiScale: 110 })).toEqual({ theme: "default", themeSource: null, uiScale: 110 });
  const mocha = adoptGoghTheme({ theme: "catppuccin-mocha" });
  expect(mocha.theme).toBe("gogh:catppuccin-mocha");
  expect(mocha.themeSource).toMatchObject({ name: "Catppuccin Mocha", background: "#1e1e2e" });
  expect(adoptGoghTheme({ theme: "gogh:nord" })).toBe(null);
  expect(adoptGoghTheme({})).toBe(null);
  expect(adoptGoghTheme(undefined)).toBe(null);
});

test("Transparency is a slider first in the Theme card, desktop only", () => {
  withModal("appearance", () => {
    const row = openPane().querySelectorAll(".settings-row").find((r) => r.dataset.key === "transparency");
    expect(row).toBeTruthy();
    const card = row.parentNode;
    expect(card.children[0]).toBe(row);
    expect(card.children[1].dataset.key).toBe("theme");
    const input = row.querySelector("input");
    expect(input.type).toBe("range");
    expect(row.querySelector(".settings-glass-value").textContent).toBe("Solid");
    input.value = "60";
    fire(input, "input");
    expect(row.querySelector(".settings-glass-value").textContent).toBe("60%");
    expect(doc.documentElement.dataset.glass).toBe("frost"); // painted while dragging…
    expect(settingsMod.getSetting("transparency")).toBe(0); // …stored on release
    fire(input, "change");
    expect(settingsMod.getSetting("transparency")).toBe(60);
  });
  const phone = mod.forPhone(mod.SECTIONS).flatMap((s) => s.fields.map((f) => f.key));
  expect(phone).not.toContain("transparency");
  expect(phone).toContain("theme");
  expect(mod.SECTIONS.flatMap((s) => s.fields.map((f) => f.key))).not.toContain("reduceTransparency");
});
test("a number's stepper moves by its step and stops at its bounds", () => {
  settingsMod.setSettings({ editorTabSize: 7 });
  withModal("editor", () => {
    const row = openPane().querySelectorAll(".settings-row").find((r) => r.dataset.key === "editorTabSize");
    const [minus, plus] = row.querySelectorAll(".settings-step");
    plus.click();
    expect(settingsMod.getSetting("editorTabSize")).toBe(8);
    plus.click(); // the max is 8
    expect(settingsMod.getSetting("editorTabSize")).toBe(8);
    minus.click();
    expect(settingsMod.getSetting("editorTabSize")).toBe(7);
  });
});

test("a long hint carries an ⓘ that opens it; a short one doesn't", () => {
  withModal("terminal", () => {
    const row = (k) => openPane().querySelectorAll(".settings-row").find((r) => r.dataset.key === k);
    expect(row("termCopyOnSelect").querySelector(".settings-info")).toBe(null);
    const info = row("termBlocks").querySelector(".settings-info");
    info.click();
    expect(row("termBlocks").classList.contains("open")).toBe(true);
    expect(info.getAttribute("aria-expanded")).toBe("true");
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
    fire(rail, "keydown", { key: "ArrowUp" });
    expect(openPane().id).toBe("set-pane-general");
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
    const hits = resultRows();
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
    expect(labels).toContain("Hide when you click away");
    const rows = [...openPane().querySelectorAll(".settings-row")];
    const row = rows.find((r) => r.dataset.key === "quickHotkey");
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

// ---- Claude mods -----------------------------------------------------------------
// Settings › Claude mods: the backend's state (claude_mods_list), a switch per
// mod that goes through claude_mods_set, and the reload note.

const modsState = (enabled = {}, extra = {}) => ({
  claude: { installed: true, path: "/usr/local/bin/claude", version: "2.1.353" },
  dir: "/Users/u/.conch/claude-mods",
  bundled: true,
  reload: false,
  mods: [
    { name: "conch-status-bridge", title: "Status bridge", description: "drives the tab", defaultEnabled: true,
      enabled: enabled["conch-status-bridge"] ?? true, installed: true },
    { name: "conch-kit-guard", title: "kit-in-a-mod", description: "kit's guard", defaultEnabled: false,
      enabled: enabled["conch-kit-guard"] ?? false, installed: false },
  ],
  error: null,
  ...extra,
});

test("Claude mods lists each mod with its switch, and a switch goes through claude_mods_set", async () => {
  const sets = [];
  replies.claude_mods_list = () => modsState();
  replies.claude_mods_set = (a) => {
    sets.push(a);
    return modsState({ [a.name]: a.enabled }, { reload: true });
  };
  await withModalAsync("claudeMods", async () => {
    expect(invokes).toContain("claude_mods_list");
    await settle();
    const pane = openPane();
    const rows = pane.querySelectorAll(".settings-row").filter((r) => r.dataset.key?.startsWith("claudeMods."));
    expect(rows.map((r) => r.querySelector(".settings-label").textContent)).toEqual(["Status bridge", "kit-in-a-mod"]);
    expect(rows.map((r) => r.querySelector(".settings-hint").textContent)).toEqual(["drives the tab", "kit's guard"]);
    const switches = rows.map((r) => r.querySelector("input"));
    expect(switches.map((s) => s.checked)).toEqual([true, false]);
    expect(pane.textContent).toContain("Claude Code 2.1.353");
    expect(pane.textContent).toContain("Running Claude sessions pick this up after /reload-plugins or a restart.");

    switches[1].checked = true;
    fire(switches[1], "change");
    await settle();
    expect(sets).toEqual([{ name: "conch-kit-guard", enabled: true }]);
    const after = openPane().querySelectorAll("input").filter((i) => i.id === "set-claudeMods-conch-kit-guard");
    expect(after[0].checked).toBe(true);
    expect(openPane().querySelector(".settings-mods-changed")).not.toBe(null);
  });
});

test("Claude mods without kit: one line, a way to set it up, and the pane follows kit", async () => {
  let kit = false;
  replies.claude_mods_list = () => modsState({}, { kit });
  const listen = window.addEventListener;
  const heard = {};
  window.addEventListener = (t, fn) => { heard[t] = fn; };
  await withModalAsync("claudeMods", async () => {
    await settle();
    const pane = openPane();
    const row = pane.querySelector(".settings-mods-kit");
    expect(row.hidden).toBe(false);
    expect(row.textContent).toContain("The mods need kit, which isn't set up on this Mac.");
    const switches = () => openPane().querySelectorAll("input").filter((i) => i.id.startsWith("set-claudeMods-conch"));
    expect(switches().every((s) => s.disabled && !s.checked)).toBe(true);
    // Kit was turned on in its own pane.
    kit = true;
    heard["kit-info"]();
    await settle();
    expect(row.hidden).toBe(true);
    expect(switches().map((s) => [s.disabled, s.checked])).toEqual([[false, true], [false, false]]);
    // The button goes to kit's section.
    fire(row.querySelector("button"), "click");
    await settle();
    expect(openPane().textContent).toContain("Repo standards");
  }).finally(() => { window.addEventListener = listen; });
});

test("kit installed without jj: a button that says why it failed, then goes", async () => {
  const info = (profiles, extra) => ({ path: "/k", version: "1", installed: { profiles, updated: null }, error: null, ...extra });
  replies.kit_info = () => info(["generic"], { jj: false, jj_error: null });
  replies.jj_install = () => { throw "offline"; };
  await withModalAsync("kit", async () => {
    await settle();
    const btn = () => openPane().querySelectorAll("button").find((b) => b.id === "set-kit-jj");
    expect(btn().hidden).toBe(false);
    fire(btn(), "click");
    await settle();
    expect(openPane().textContent).toContain("jj wasn't installed: offline");
    replies.jj_install = () => "0.48.0";
    replies.kit_info = () => info(["generic"], { jj: true });
    fire(btn(), "click");
    await settle();
    expect(btn().parentNode.hidden).toBe(true);
  });
});

test("Claude mods says so, and switches nothing, when Claude Code isn't installed", async () => {
  replies.claude_mods_list = () => modsState({}, { claude: { installed: false, path: null, version: null } });
  await withModalAsync("claudeMods", async () => {
    await settle();
    const pane = openPane();
    expect(pane.textContent).toContain("Claude Code isn't installed");
    const switches = pane.querySelectorAll("input").filter((i) => i.id.startsWith("set-claudeMods-"));
    expect(switches.length).toBe(2);
    expect(switches.every((s) => s.disabled && !s.checked)).toBe(true);
    expect(pane.querySelector(".settings-mods-note").hidden).toBe(true);
  });
});

test("Claude mods manages the active project's server, and the host picker switches to this Mac", async () => {
  const { setModHostSource } = await import("../src/claudeMods.js");
  const devbox = { host: "devbox", user: "me", port: null };
  setModHostSource(() => ({
    anchors: [{ id: "a", connection: null }, { id: "b", connection: devbox }, { id: "c", connection: { host: "down" } }],
    activeConn: devbox,
    connected: (c) => c.host === "devbox",
    label: (c) => `srv ${c.host}`,
    localLabel: "This Mac",
  }));
  const lists = [];
  const sets = [];
  replies.claude_mods_list = (a) => {
    lists.push(a ?? {});
    return a?.conn ? modsState({}, { claude: { installed: false, path: null, version: null } }) : modsState();
  };
  replies.claude_mods_set = (a) => {
    sets.push(a);
    return modsState({ [a.name]: a.enabled });
  };
  try {
    await withModalAsync("claudeMods", async () => {
      await settle();
      const pane = openPane();
      const picker = pane.querySelectorAll("select").find((x) => x.id === "set-claudeMods-host");
      expect(pane.querySelector(".settings-mods-host").hidden).toBe(false);
      expect(picker.querySelectorAll("option").map((o) => [o.value, o.textContent])).toEqual([
        ["local", "This Mac"], ["me@devbox:0", "srv devbox"],
      ]);
      expect(picker.value).toBe("me@devbox:0");
      expect(lists).toEqual([{ conn: devbox }]);
      expect(pane.textContent).toContain("Claude Code isn't installed on srv devbox");

      picker.value = "local";
      fire(picker, "change");
      await settle();
      expect(lists[1]).toEqual({});
      expect(openPane().textContent).toContain("Claude Code 2.1.353");
      const sw = openPane().querySelectorAll("input").find((i) => i.id === "set-claudeMods-conch-kit-guard");
      sw.checked = true;
      fire(sw, "change");
      await settle();
      expect(sets).toEqual([{ name: "conch-kit-guard", enabled: true }]);

      picker.value = "me@devbox:0";
      fire(picker, "change");
      await settle();
      expect(lists[2]).toEqual({ conn: devbox });
    });
  } finally {
    setModHostSource(null);
  }
});

test("Claude mods with no server to ask says to connect to one, asks nothing, and fills in when one connects", async () => {
  const { setModHostSource } = await import("../src/claudeMods.js");
  const box = { host: "box", user: "me", port: null };
  let up = false;
  const heard = new Set();
  setModHostSource(() => ({ anchors: [{ connection: box }], connected: () => up, local: false }), (fn) => (heard.add(fn), () => heard.delete(fn)));
  const lists = [];
  replies.claude_mods_list = (a) => (lists.push(a ?? {}), modsState());
  try {
    await withModalAsync("claudeMods", async () => {
      await settle();
      expect(openPane().textContent).toContain("Connect to a server");
      expect(lists).toEqual([]);
      up = true;
      for (const fn of heard) fn();
      await settle();
      expect(lists).toEqual([{ conn: box }]);
      expect(openPane().textContent).toContain("Status bridge");
      up = false;
      for (const fn of heard) fn();
      await settle();
      expect(openPane().textContent).toContain("Connect to a server");
      expect(openPane().textContent).not.toContain("Status bridge");
      expect(lists.length).toBe(1);
    });
    expect(heard.size).toBe(0);
  } finally {
    setModHostSource(null);
  }
});

test("on a phone Claude mods speaks of the server, not this machine", () => {
  const s = mod.forPhone(mod.SECTIONS).find((x) => x.id === "claudeMods");
  expect(s.blurb).toContain("the server's own");
  expect(s.blurb).not.toContain("this machine");
  expect(mod.SECTIONS.find((x) => x.id === "claudeMods").blurb).toContain("this machine");
});

test("Claude mods shows no host picker with only this machine", async () => {
  replies.claude_mods_list = () => modsState();
  await withModalAsync("claudeMods", async () => {
    await settle();
    expect(openPane().querySelector(".settings-mods-host").hidden).toBe(true);
  });
});

test("search finds Claude mods", () => {
  withModal("appearance", () => {
    type("claude mods");
    expect(shownTabs().map((t) => t.id)).toContain("set-tab-claudeMods");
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
  expect(ids).not.toContain("experiments"); // empty, so not shown
  expect(ids).toEqual(["general", "appearance", "terminal", "editor", "git", "claudeMods", "notifications"]); // General keeps the server directory
  // A group the phone emptied goes with its rows.
  const general = phone.find((s) => s.id === "general");
  expect(general.groups.map((g) => g.title)).toEqual(["Remote"]);
  const keys = phone.flatMap((s) => s.fields.map((f) => f.key));
  for (const k of ["quickTerminal", "quickHotkey", "quickHideOnBlur",
    "editorHints", "editorGhostText", "editorOpenExternal", "cliLink", "updates", "gitAutoFetch", "gitAutoFetchMinutes"]) {
    expect(keys).not.toContain(k);
  }
  for (const k of ["theme", "termFontSize", "termScrollback", "editorWrap", "lspEnabled", "remoteServerDir", "gitPullGuard"]) {
    expect(keys).toContain(k);
  }
  // The desktop's schema is untouched.
  expect(mod.SECTIONS.find((s) => s.id === "terminal").fields.some((f) => f.key === "termRetainAnchors")).toBe(true);
  expect(mod.SECTIONS.find((s) => s.id === "general").groups.length).toBe(3);
});

test("the iPad's schema is the phone's plus Key Bindings, for a hardware keyboard", () => {
  const ids = mod.forPhone(mod.SECTIONS, { ipad: true }).map((s) => s.id);
  expect(ids).toEqual(["general", "appearance", "terminal", "editor", "git", "claudeMods", "notifications", "keys"]);
  const keys = mod.forPhone(mod.SECTIONS, { ipad: true }).flatMap((s) => s.fields.map((f) => f.key));
  expect(keys).not.toContain("quickTerminal");
});

test("UI scale is hidden on the iPhone (Q21: its text follows Dynamic Type); the iPad and the desktop keep it", () => {
  const keysOf = (sections) => sections.flatMap((s) => s.fields.map((f) => f.key));
  const phone = keysOf(mod.forPhone(mod.SECTIONS));
  expect(phone).not.toContain("uiScale");
  // The rest of Size stays: the terminal's and the editor's text.
  expect(phone).toContain("termFontSize");
  expect(phone).toContain("editorFontSize");
  expect(keysOf(mod.forPhone(mod.SECTIONS, { ipad: true }))).toContain("uiScale");
  expect(keysOf(mod.SECTIONS)).toContain("uiScale");
});

test("a new install starts minimal; one that predates the layout keys keeps its chrome", () => {
  const { adoptLayout } = settingsMod;
  const minimal = { topbarPinned: false, sidebarPinned: false, tabsHideSingle: true };
  const kept = { topbarPinned: true, sidebarPinned: true, tabsHideSingle: false };
  expect(adoptLayout({})).toEqual(minimal);
  expect(adoptLayout(undefined)).toEqual(minimal);
  expect(adoptLayout({ settings: { theme: "x" } })).toEqual(kept);
  expect(adoptLayout({ panels: { terminal: true } })).toEqual(kept);
  // Settled already, either way: nothing to write.
  expect(adoptLayout({ settings: { topbarPinned: false } })).toBe(null);
  expect(adoptLayout({ settings: { topbarPinned: true } })).toBe(null);
});

test("the iPad starts with its bars pinned, once, and has the Mac's Layout rows but the ones that would strand it", () => {
  const { ipadLayout } = settingsMod;
  const pinned = { topbarPinned: true, sidebarPinned: true, tabsHideSingle: false, ipadLayout: true };
  expect(ipadLayout(undefined)).toEqual(pinned);
  // The minimal start an earlier build gave it is undone; a later choice stays.
  expect(ipadLayout({ topbarPinned: false, sidebarPinned: false })).toEqual(pinned);
  expect(ipadLayout({ topbarPinned: false, ipadLayout: true })).toBe(null);
  const keys = mod.forPhone(mod.SECTIONS, { ipad: true }).flatMap((s) => s.fields.map((f) => f.key));
  for (const k of ["topbarPinned", "sidebarPinned", "sidebarPeek", "sidebarTabs", "tabsHideSingle", "topbarCrumbs", "topbarBell", "transparency"])
    expect(keys).toContain(k);
  for (const k of ["topbarTools", "windowControlsKeep"]) expect(keys).not.toContain(k);
});

test("the Layout group is not the phone's", () => {
  const keys = mod.forPhone(mod.SECTIONS).flatMap((s) => s.fields.map((f) => f.key));
  for (const k of ["topbarPinned", "sidebarPinned", "sidebarPeek", "tabsHideSingle", "topbarCrumbs", "topbarBell", "topbarTools", "topbarLsp", "windowControlsKeep"])
    expect(keys).not.toContain(k);
});

test("the window's controls stay out with both bars hidden unless switched off (Layout, after the top bar's pin)", () => {
  expect(settingsMod.DEFAULTS.windowControlsKeep).toBe(true);
  const layout = mod.SECTIONS.find((s) => s.id === "appearance").groups.find((g) => g.title === "Layout");
  const keys = layout.fields.map((f) => f.key);
  expect(keys.indexOf("windowControlsKeep")).toBe(keys.indexOf("topbarPinned") + 1);
  const f = layout.fields.find((x) => x.key === "windowControlsKeep");
  expect(f.type).toBe("toggle");
  expect(f.desktop).toBe(true);
  expect(f.label).toBe("Show window controls when top bar and sidebar are hidden");
});

test("the sidebar's tabs are one Sidebar tabs row: a labelled switch per tab, one Reset for both", () => {
  settingsMod.setSettings({ sidebarFiles: true, sidebarGit: true });
  withModal("appearance", () => {
    const rows = () => openPane().querySelectorAll(".settings-row");
    const row = () => rows().find((r) => r.dataset.key === "sidebarTabs");
    expect(rows().filter((r) => /^sidebar(Files|Git)$/.test(r.dataset.key))).toEqual([]);
    expect(row().querySelector(".settings-label").textContent).toBe("Sidebar tabs");
    expect(row().querySelector(".settings-hint").textContent).toMatch(/^Hide the tab you don't use/);
    expect(row().getAttribute("role")).toBe("group");
    const lines = () => row().querySelectorAll(".settings-subtoggle");
    expect(lines().map((l) => l.querySelector("label").textContent)).toEqual(["Repo Files", "Git Management"]);
    // Each switch is named by its own label.
    ["sidebarFiles", "sidebarGit"].forEach((k, i) => {
      const input = lines()[i].querySelector("input");
      expect(input.id).toBe(`set-${k}`);
      expect(lines()[i].querySelector("label").htmlFor).toBe(input.id);
    });
    const box = (i) => lines()[i].querySelector("input");
    // The last one on locks.
    box(0).checked = false;
    fire(box(0), "change");
    expect(settingsMod.getSetting("sidebarFiles")).toBe(false);
    expect(box(1).disabled).toBe(true);
    expect(row().classList.contains("settings-changed")).toBe(true);
    // One Reset puts both back.
    row().querySelector(".settings-row-reset").click();
    for (const k of ["sidebarFiles", "sidebarGit"]) expect(settingsMod.getSetting(k)).toBe(true);
    expect(row().classList.contains("settings-changed")).toBe(false);
    expect(box(1).disabled).toBe(false);
  });
});

test("search finds the Sidebar tabs row by sidebar, files and git", () => {
  withModal("terminal", () => {
    for (const q of ["sidebar tab", "files", "git"]) {
      type(q);
      expect([q, resultRows().some((r) => r.dataset.key === "sidebarTabs")]).toEqual([q, true]);
    }
  });
});

test("the Appearance pane's reset puts the sidebar's tabs back too", () => {
  settingsMod.setSettings({ sidebarGit: false });
  withModal("appearance", () => {
    menuItem(/^Reset Appearance/).click();
    expect(settingsMod.getSetting("sidebarGit")).toBe(true);
  });
});

test("Appearance ends with the theme card: Transparency over the grid, under every other row", () => {
  const appearance = mod.SECTIONS.find((s) => s.id === "appearance");
  const last = appearance.groups[appearance.groups.length - 1];
  expect(last.fields.map((f) => f.key)).toEqual(["transparency", "theme"]);
  expect(appearance.groups.slice(0, -1).flatMap((g) => g.fields).some((f) => f.type === "themes")).toBe(false);
});

test("on kit trace's design site, pins left in Settings belong to its pane and land on the panel", () => {
  const w = globalThis.window;
  // The app: no tracer, nothing set.
  withModal("appearance", () => expect(w.devkitTrace).toBe(undefined));
  w.__devkitTraceLoaded = true;
  try {
    withModal("appearance", () => {
      expect(w.devkitTrace.view()).toBe("settings:appearance");
      expect(w.devkitTrace.root()).toBe(panel());
      tab("general").click();
      expect(w.devkitTrace.view()).toBe("settings:general");
    });
    expect("devkitTrace" in w).toBe(false); // put back as it was
    // A page's own devkitTrace comes back when Settings closes.
    const own = { view: () => "tv" };
    w.devkitTrace = own;
    withModal("appearance", () => expect(w.devkitTrace.view()).toBe("settings:appearance"));
    expect(w.devkitTrace).toBe(own);
    delete w.devkitTrace;
  } finally {
    delete w.__devkitTraceLoaded;
  }
});
