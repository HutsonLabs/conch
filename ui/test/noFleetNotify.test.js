// The Fleet dashboard and Notifications experiments are gone from the app
// (owner request 2026-09-26; Pairing went the same day, see noPeer.test.js).
// The Rust half — announce.rs, the notification plugin, the dock badge — is
// pinned by src-tauri/tests/no_fleet_notify.rs.
//
// What went, and why each piece went with it:
//
//   * the fleet panel (dashboard.js): ⌘3, ⌘⇧D, the titlebar's fleet button,
//     the More… menu's Fleet row, #fleet-pane, the `expFleet` switch;
//   * everything only that panel reached: the agent cards (agentCard.js),
//     the diff inbox (diffInbox.js, diffInboxPanel.js, and editor.js's
//     agentEdited hook it called), the session tree (sessionTree.js), the
//     watched-sessions rows (sessionsList.js) and the housekeeping broom
//     drawer (housekeeping.js) — together with the Housekeeping settings pane
//     and its `hkAutoClean*` keys, which steered only that drawer;
//   * Notifications (notify.js): the titlebar bell and its menu, the OS
//     banners, the unattended agents' announce://event feed (unattended.js),
//     the long-command banner in terminals.js, the missing-font nudge that
//     rang the bell, the dock badge, and the `expNotifications` and
//     `agentNotify` switches.
//
// A titlebar bell came back on 2026-10-29 (owner request), as something
// smaller: notifyUi.js keeps the app's own toasts until they're dismissed —
// no OS banners, no agent feed, no dock badge, all of which stay gone (the
// tests below still pin them). So "bell" and initNotifications are no longer
// removed names, and the page may have a bell again.
//
// The ⌘⇧A fleet palette (fleetPalette.js) followed on 2026-10-10, with
// fleet_list behind it (src-tauri/tests/no_fleet_notify.rs): ⌘⇧Y review
// reads agents_list on the workspace's host, and the new-agent dialog takes
// its hosts and recents from the open workspaces.
//
// What stays: the new-agent dialog, reached from a keymap row now that the
// fleet's button is gone; and the Experiments pane, empty for now
// (settingsModal.test.js).
import { test, expect } from "bun:test";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { SRC, UI, REPO, words, split, modules, module, tokens, imports } from "./support/scan.js";

/// The modules that existed only for the removed surfaces.
const GONE_MODULES = [
  "dashboard.js",
  "notify.js",
  "agentCard.js",
  "diffInbox.js",
  "diffInboxPanel.js",
  "sessionTree.js",
  "sessionsList.js",
  "housekeeping.js",
  "unattended.js",
  "fleetPalette.js",
];

const specifierName = (spec) => spec.split("/").at(-1);

test("the removed modules are gone", () => {
  const left = GONE_MODULES.filter((m) => existsSync(join(SRC, m)));
  expect(left).toEqual([]);
});

test("no module imports a removed module", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const spec of imports(code)) {
      if (GONE_MODULES.includes(specifierName(spec))) found.push(`${file}: ${spec}`);
    }
  }
  expect(found).toEqual([]);
});

/// Identifiers (split into words, then rejoined) that only the removed
/// surfaces had. Matched on the whole word sequence, so `notifyBell` counts
/// and a11y.js's `announce()` or lspAutoInstall.js's `unattended()` do not.
const GONE_NAMES = [
  "dashboard", // dashboard.js and everything named after it (#dashboard-btn, toggleDashboard)
  "exp fleet", "exp notifications", "agent notify", "hk auto clean",
  "send os notification", "os notify",
  "diff inbox", "agent edited", "session tree", "external sessions",
  "fleet notify", "agents blocked", "set dock badge", "notify after ms",
  "focus fleet filter", "fleet pane", "refresh dashboard", // dashboard.js's own exports
  "fleet", // the ⌘⇧A palette and fleet_list: openFleetPalette, fleetTime, .fleet-palette
];

test("the name scan is precise", () => {
  // Guards the scan below: a split that missed these would pass vacuously,
  // and one that flagged the others would fail on code with nothing to do
  // with the removed surfaces.
  for (const flagged of ["expFleet", "agentNotify",
    "hkAutoCleanDays", "sendOsNotification", "mountDiffInbox", "fleet-notify", "set_dock_badge",
    "toggleDashboard", "fleet-pane", "agentEdited", "NOTIFY_AFTER_MS",
    "openFleetPalette", "fleet_list", "fleetTime", "fleet-palette"]) {
    expect([flagged, goneName(flagged)]).toEqual([flagged, true]);
  }
  for (const fine of ["agents_list", "announce", "unattended", "labelled",
    "openNewAgentDialog", "initNewAgent", "notify", "toggleAgentReview", "paintBell", "initNotifications"]) {
    expect([fine, goneName(fine)]).toEqual([fine, null]);
  }
});

/// The GONE_NAMES entry `ident` contains, as a run of whole words, or null.
function goneName(ident) {
  const w = ` ${words(ident).join(" ")} `;
  return GONE_NAMES.some((n) => w.includes(` ${n} `)) || null;
}

test("no module names a removed surface anywhere in its code", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const { line, tok } of tokens(code)) {
      // xterm's own BEL event, which marks a terminal tab (terminals.js) —
      // the terminal's bell, not the removed titlebar one.
      if (tok === "onBell") continue;
      if (goneName(tok)) found.push(`${file}:${line}: ${tok}`);
    }
    // String literals too: ids and event names are dash-separated, which the
    // token pass above splits apart.
    code.split("\n").forEach((text, n) => {
      for (const m of text.matchAll(/["'`]([^"'`\n]*)["'`]/g)) {
        if (goneName(m[1])) found.push(`${file}:${n + 1}: "${m[1]}"`);
      }
    });
  }
  const files = [...new Set(found.map((f) => f.split(":")[0]))];
  expect({ files, found: [...new Set(found)] }).toEqual({ files: [], found: [] });
});

test("nothing listens to the announce feed or asks for OS banners", () => {
  const found = [];
  for (const { file, code } of modules()) {
    code.split("\n").forEach((line, n) => {
      if (/announce:\/\//.test(line) || /__TAURI__\??\.notification/.test(line) || /\bnew\s+Notification\s*\(/.test(line)
        || /\bNotification\s*\.\s*requestPermission/.test(line)) {
        found.push(`${file}:${n + 1}: ${line.trim()}`);
      }
    });
  }
  expect(found).toEqual([]);
});

test("no experiment flag is read for a removed surface", () => {
  const found = [];
  for (const { file, code } of modules()) {
    code.split("\n").forEach((line, n) => {
      if (/expEnabled\(\s*["'`](Fleet|Notifications)["'`]\s*\)/.test(line)) found.push(`${file}:${n + 1}: ${line.trim()}`);
    });
  }
  expect(found).toEqual([]);
});

// ---- the panels ----------------------------------------------------------------

/// The string array a `const PANELS = [...]` declares in `code`, or null.
function panelsOf(code) {
  const m = code.match(/const PANELS\s*=\s*\[([^\]]*)\]/);
  return m ? [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((x) => x[1]) : null;
}

test("the app has two panels: terminal and editor", () => {
  expect(panelsOf(module("main.js").code)).toEqual(["terminal", "editor"]);
  expect(panelsOf(module("layout.js").code)).toEqual(["terminal", "editor"]);
});

test("no module treats the fleet as a panel", () => {
  const found = [];
  for (const { file, code } of modules()) {
    code.split("\n").forEach((line, n) => {
      // The panel's name as a bare string, its body flag, its pane mount, and
      // main.js's gate table for experimental panels.
      if (/["'`]fleet["'`]/.test(line) || /dataset\.fleet\b/.test(line) || /EXPERIMENTAL_PANELS/.test(line)) {
        found.push(`${file}:${n + 1}: ${line.trim()}`);
      }
    });
  }
  expect(found).toEqual([]);
});

test("⌘R's reset has no fleet to refresh", () => {
  const { code } = module("reset.js");
  expect(code).not.toMatch(/\bfleet\s*:/);
});

// ---- the keymap --------------------------------------------------------------------

/// The KEYMAP table's source: from `export const KEYMAP = [` to its closing
/// bracket, found by bracket depth over the comment-free code.
function keymapSource() {
  const { code } = module("keys.js");
  const start = code.indexOf("export const KEYMAP = [");
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = code.indexOf("[", start); i < code.length; i++) {
    if (code[i] === "[") depth++;
    else if (code[i] === "]" && --depth === 0) return code.slice(start, i + 1);
  }
  throw new Error("KEYMAP never closes");
}

test("the cheat sheet and palette have no fleet ⌘3, and ⌘⇧D is the panels' new panel below", () => {
  const km = keymapSource();
  expect(km).not.toContain("⌘3");
  // ⌘⇧D went back to the terminal's side of things: a new panel below, and
  // nothing else.
  expect(km.match(/keys:\s*"⌘⇧D"[^\n]*/g)).toEqual(['keys: "⌘⇧D", label: "New panel below — a new shell in it", on: ["D"],']);
  expect(km).not.toMatch(/fleet panel/i);
  // The digits are the focused panel's tabs, not panels (⌘3 was the fleet's).
  expect(km).toMatch(/keys:\s*"⌘1…9", label: "Jump to the nth tab"/);
});

test("⌘⇧A, the fleet palette, is unbound", () => {
  const km = keymapSource();
  expect(km).toContain("⌘⇧Y"); // the table parsed
  expect(km).not.toContain("⌘⇧A");
  expect(km).not.toMatch(/fleet/i);
});

test("the new-agent dialog has an entry point: a keymap row the palette can run", () => {
  // The fleet's `new agent` button and its ⌘T were the dialog's only doors.
  // A KEYMAP row with a `run` is both a cheat-sheet line and a ⌘⇧P command
  // (commands.js collectCommands), so the dialog stays one search away.
  const km = keymapSource();
  const rows = km.split(/\n\s*\{\s*keys:/).slice(1);
  const row = rows.find((r) => /label:\s*["'`][^"'`]*new agent/i.test(r));
  expect(row).toBeDefined();
  expect(row).toMatch(/\brun:/);
});

// ---- the page ------------------------------------------------------------------------

const html = () => readFileSync(join(UI, "index.html"), "utf8");

test("the page has no fleet pane or fleet button", () => {
  const page = html();
  for (const id of ["fleet-pane", "dashboard-btn", "bell-btn", "bell-menu"]) {
    expect([id, page.includes(id)]).toEqual([id, false]);
  }
  // The flags main.js used to paint for the two experiments, and the styles
  // keyed on them.
  for (const flag of ["data-exp-fleet", "data-exp-notifications", "data-fleet"]) {
    expect([flag, page.includes(flag)]).toEqual([flag, false]);
  }
});

test("the new-agent dialog's styles stay", () => {
  const page = html();
  expect(page).toContain("agent-cards.css");
});

test("agent-cards.css keeps only what the new-agent dialog wears", () => {
  const css = readFileSync(join(UI, "agent-cards.css"), "utf8");
  // The card, its compact row, the list row and the details overlay went
  // with agentCard.js; no module renders those classes any more.
  const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/\.[a-zA-Z][\w-]*/g) ?? [];
  const dead = [...new Set(selectors)].filter((c) => /^\.(acard|acr|lrow|ovl|ac-|l-)/.test(c));
  expect(dead).toEqual([]);
  // The header no longer names the module or the surface that are gone.
  expect(css).not.toContain("agentCard.js");
  expect(css.toLowerCase()).not.toContain("dashboard");
  // The palette's state chips went with it; the dialog's chips are still worn.
  for (const gone of [".state-chip", ".st-working", ".st-wait", ".st-done", ".st-err", ".st-dead"]) {
    expect([gone, css.includes(gone)]).toEqual([gone, false]);
  }
  expect(css.toLowerCase()).not.toContain("fleet");
  for (const kept of [".model-chip", ".rmt"]) {
    expect([kept, css.includes(kept)]).toEqual([kept, true]);
  }
});

// ---- comments and docs -------------------------------------------------------------

/// Phrases that describe a removed surface as something the app has.
const GONE_PHRASES = [
  "fleet dashboard", "fleet panel", "the fleet's filter", "dashboard", "diff inbox", "broom", "housekeeping drawer", "announce://", "fleet-notify",
  "notify.js", "unattended.js", "agentcard.js", "sessiontree.js", "sessionslist.js",
  "diffinbox", "housekeeping.js", "⌘3",
  "fleet palette", "fleetpalette", "fleet_list", "the fleet", "fleet entry", "⌘⇧a",
];
// Not "⌘⇧D": before the fleet took it, it was the terminal's split-down, and
// it is the panels' "new panel below" now; neither is about the fleet. The
// keymap test above pins the binding itself.

test("no comment describes a removed surface as something the app has", () => {
  const found = [];
  for (const { file, comments } of modules()) {
    comments.split("\n").forEach((line, n) => {
      const lower = line.toLowerCase();
      const hit = GONE_PHRASES.find((p) => lower.includes(p));
      if (hit) found.push(`${file}:${n + 1}: [${hit}] ${line.trim()}`);
    });
  }
  const files = [...new Set(found.map((f) => f.split(":")[0]))];
  expect({ files, found }).toEqual({ files: [], found: [] });
});

test("the README no longer offers the fleet panel", () => {
  const readme = readFileSync(join(REPO, "README.md"), "utf8");
  const found = [];
  readme.split("\n").forEach((line, n) => {
    const hit = ["⌘3", "Terminal / Editor / Fleet", "fleet view", "the fleet panel",
      "⌘⇧A", "fleet"].find((p) => line.includes(p));
    if (hit) found.push(`README.md:${n + 1}: [${hit}] ${line.trim()}`);
  });
  expect(found).toEqual([]);
  // Review is how the work an agent did is reached now, and says so.
  expect(readme).toContain("⌘⇧Y");
});

test("the scan helpers read what they claim to", () => {
  // split() must keep strings as code and comments as comments, or every scan
  // above passes vacuously.
  const { code, comments } = split('const a = "bell-btn"; // the bell\n/* dashboard */ x();');
  expect(code).toContain('"bell-btn"');
  expect(code).not.toContain("the bell");
  expect(comments).toContain("the bell");
  expect(comments).toContain("dashboard");
  expect(imports('import { a } from "./dashboard.js"; import("./notify.js");'))
    .toEqual(["./dashboard.js", "./notify.js"]);
});
