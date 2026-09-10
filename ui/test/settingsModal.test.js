// The settings modal's router (ui/src/settingsModal.js).
//
// What is pinned here is the behavior the rebuild exists for, not the field
// list — the schema is meant to change, the router is not:
//
//   * a pane is built the FIRST time it is shown, so the four rows that probe
//     the backend (peers, the th CLI symlink, tmux, the version) do not fire
//     four calls at whoever pressed ⌘,;
//   * the search box filters the rail on label *and* hint, because half of
//     what a person searches for is only in the explanation;
//   * a deep link opens a named pane, and a bare open comes back to the pane
//     you left;
//   * "Reset this section" touches that section's keys and nobody else's;
//   * ↑/↓ walk the rail, which is what makes the tablist a tablist.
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
        // The two that answer with a list: the pairing store, and the font
        // index the modal primes at import.
        return Promise.resolve(["peer_list", "font_families"].includes(cmd) ? [] : null);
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
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  withModal(undefined, () => {
    expect(invokes).not.toContain("peer_list");
    tab("peers").click();
    const asked = () => invokes.filter((c) => c === "peer_list").length;
    expect(asked()).toBe(1);
    // Away and back: the built pane is cached, so nobody probes twice.
    tab("terminal").click();
    tab("peers").click();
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

test("the Experiments pane is last on the rail and ships both switches off", () => {
  withModal("experiments", () => {
    expect(openPane().id).toBe("set-pane-experiments");
    // Last, deliberately: nothing in it is load-bearing, so it sits below the
    // panes that change how the app behaves.
    expect(shownTabs().at(-1).id).toBe("set-tab-experiments");
    const boxes = [...openPane().querySelectorAll(".settings-check")].map((w) => w.querySelector("input"));
    expect(boxes.length).toBe(3);
    // Off by default is the whole point of the pane — an experiment that
    // shipped on would just be a feature with a disclaimer. Pairing is the
    // newest of the three and the one with teeth: switched off, the daemon
    // advertises nothing and binds no peer port.
    expect(boxes.map((b) => b.checked)).toEqual([false, false, false]);
    expect(settingsMod.DEFAULTS.expFleet).toBe(false);
    expect(settingsMod.DEFAULTS.expNotifications).toBe(false);
    expect(settingsMod.DEFAULTS.expPairing).toBe(false);
  });
});

test("the pane carries a preamble, and a flag flip is readable through expEnabled", () => {
  withModal("experiments", () => {
    expect(openPane().querySelector(".settings-pane-blurb")?.textContent)
      .toContain("off by default");
  });
  expect(settingsMod.expEnabled("Fleet")).toBe(false);
  settingsMod.setSettings({ expFleet: true });
  expect(settingsMod.expEnabled("Fleet")).toBe(true);
  settingsMod.setSettings({ expFleet: false });
  expect(settingsMod.expEnabled("Fleet")).toBe(false);
});

// ---- panes that come and go -------------------------------------------------
// A `when` predicate ties a pane (or a row) to a flag that can move under it.
// Two live cases: Housekeeping follows the fleet, because every housekeeping
// surface it steers lives inside that panel; the OS-banner switch follows
// Notifications, because it is the finer half of it.

test("the retired Agents pane is gone from the rail entirely", () => {
  withModal(undefined, () => {
    expect(tab("agents")).toBeUndefined();
  });
});

test("Housekeeping is on the rail only while the fleet experiment is on", () => {
  withModal(undefined, () => {
    expect(tab("housekeeping")).toBeUndefined();
  });
  // Pairing on too: Housekeeping's place in the order is defined relative to
  // the Pairing tab, which is itself experiment-gated now.
  settingsMod.setSettings({ expFleet: true, expPairing: true });
  withModal(undefined, () => {
    expect(tab("housekeeping")).toBeDefined();
    // Back in its own place in the order, not appended at the end.
    const ids = tabs().map((t) => t.id);
    expect(ids.indexOf("set-tab-housekeeping")).toBe(ids.indexOf("set-tab-peers") - 1);
  });
});

test("turning the fleet on and off moves Housekeeping under an open modal", () => {
  withModal("experiments", () => {
    expect(tab("housekeeping")).toBeUndefined();
    settingsMod.setSettings({ expFleet: true });
    expect(tab("housekeeping")).toBeDefined();
    // The pane you were on survives the rebuild.
    expect(openPane().id).toBe("set-pane-experiments");
    settingsMod.setSettings({ expFleet: false });
    expect(tab("housekeeping")).toBeUndefined();
  });
});

test("switching the fleet off while standing in Housekeeping moves you out", () => {
  settingsMod.setSettings({ expFleet: true });
  withModal("housekeeping", () => {
    expect(openPane().id).toBe("set-pane-housekeeping");
    settingsMod.setSettings({ expFleet: false });
    // Not blank, and not a pane that no longer exists.
    expect(openPane().id).toBe("set-pane-appearance");
  });
});

test("a deep link to a gated-off pane falls back rather than opening nothing", () => {
  withModal("housekeeping", () => {
    expect(openPane().id).toBe("set-pane-appearance");
  });
});

test("search can't find a pane, or a row, the flags have taken away", () => {
  withModal(undefined, () => {
    type("auto-clean");
    expect(shownTabs().length).toBe(0);
  });
  settingsMod.setSettings({ expFleet: true });
  withModal(undefined, () => {
    type("auto-clean");
    expect(shownTabs().map((t) => t.id)).toEqual(["set-tab-housekeeping"]);
  });
});

test("the OS-banner switch appears under Notifications, and only with it", () => {
  const checks = () => [...openPane().querySelectorAll(".settings-check")];
  withModal("experiments", () => {
    expect(checks().length).toBe(3); // Fleet, Notifications, Pairing
    settingsMod.setSettings({ expNotifications: true });
    // The master switch, then the banner half nested beneath it.
    expect(checks().length).toBe(4);
    settingsMod.setSettings({ expNotifications: false });
    expect(checks().length).toBe(3);
  });
});

test("Reset this section restores a key whose row is hidden right now", () => {
  settingsMod.setSettings({ expFleet: true, hkAutoCleanDays: 42 });
  withModal("housekeeping", () => {
    panel().querySelectorAll(".modal-btn").find((b) => b.textContent === "Reset this section").click();
  });
  expect(settingsMod.getSetting("hkAutoCleanDays"))
    .toBe(settingsMod.DEFAULTS.hkAutoCleanDays);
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

test("the pairing pane offers a way into pairing, not just a list of what is paired", () => {
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  // The regression this pins: pairing used to be reachable only from a
  // workspace's SSH dialog, so a user who did not want an SSH connection had
  // no way to pair at all.
  withModal("peers", () => {
    // The discovery heading carries its Refresh button, so read the heading's
    // own label rather than the block's concatenated text.
    const heads = openPane()
      .querySelectorAll(".settings-section")
      .map((n) => n.querySelector("span")?.textContent ?? n.textContent);
    expect(heads).toContain("Devices on this network");
    expect(heads).toContain("Or pair by address");
    // Both halves of pairing are here: letting this Mac be paired with, and
    // pairing with something else. One without the other is unusable, since
    // pairing needs a window open on both machines.
    const labels = openPane().querySelectorAll("button").map((b) => b.textContent);
    expect(labels).toContain("Allow pairing");
  });
});

test("the pane is called Pairing — it is the verb, not an inventory of hardware", () => {
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  withModal("peers", () => {
    expect(tab("peers").textContent).toContain("Pairing");
  });
});

test("a discovered device can be refreshed away and dismissed", async () => {
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  // Both halves of "this list is wrong": re-ask the network, or tell it to
  // stop offering this one. Without either, a stale or unwanted row was
  // permanent for as long as mDNS kept re-announcing it.
  const found = [{ name: "studio", host: "192.168.1.31", fingerprint: "AA:BB" }];
  replies.peer_discovered = () => found;
  let dismissed = null;
  replies.peer_dismiss = (args) => {
    dismissed = args.fingerprint;
    return null;
  };
  replies.peer_rescan = () => [];
  await withModalAsync("peers", async () => {
    await settle();
    const row = openPane().querySelectorAll(".peer-row").find((r) =>
      r.textContent.includes("studio"),
    );
    expect(row).toBeTruthy();
    // The row shows the device's *own* address, not another device's: the
    // name and the host come from the one record.
    expect(row.querySelector(".peer-name").textContent).toBe("studio");
    expect(row.querySelector(".peer-when").textContent).toBe("192.168.1.31");

    row.querySelectorAll("button").find((b) => b.textContent === "Dismiss").click();
    await settle();
    expect(dismissed).toBe("AA:BB");

    const refresh = openPane()
      .querySelectorAll("button")
      .find((b) => b.textContent === "Refresh");
    expect(refresh).toBeTruthy();
    refresh.click();
    await settle();
    expect(invokes).toContain("peer_rescan");
  });
});

test("the undo for a dismissal appears only when something is dismissed", async () => {
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  replies.peer_dismissed_count = () => 0;
  await withModalAsync("peers", async () => {
    await settle();
    expect(openPane().querySelector(".peer-hidden").textContent).toBe("");
  });
  replies.peer_dismissed_count = () => 2;
  await withModalAsync("peers", async () => {
    await settle();
    const undo = openPane().querySelector(".peer-hidden");
    expect(undo.textContent).toContain("2 devices dismissed.");
    expect(undo.querySelector("button").textContent).toBe("Show them");
  });
});

test("the panes with nothing stored — peers, the CLI link, updates — offer no reset", () => {
  settingsMod.setSettings({ expPairing: true }); // the pane is experiment-gated now
  withModal("peers", () => {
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
