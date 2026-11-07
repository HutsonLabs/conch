// Issue #52: shell holders are the only backend for new panes; tmux panes
// already running at the upgrade live on as legacy (ui/src/legacyTmux.js,
// src-tauri/src/legacy_tmux.rs) until they end. The page lists them,
// labelled, and feeds their bytes to xterm as they are; the tmux backend
// setting, its launch offer and its stream layer are gone.
import { test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { DEFAULTS } from "../src/settings.js";
import { fileSettings } from "../src/configFile.js";
import { isHolderWindow, isLegacyWindow, legacyNames, LEGACY_LABEL } from "../src/legacyTmux.js";
import { parseWindows } from "../src/shellReconcile.js";
import { sessionRows } from "../src/shellSessions.js";

// What the backend lists on a machine upgraded with two tmux panes open,
// one of them since re-made in a holder, and one holder (holders.rs
// session_row / list_line: holders first, as `@h<pid>`, then tmux's windows).
const LISTING = [
  "@h10\thut_sh_held\tproj\t0\tzsh\t/w",
  "@h11\thut_sh_both\tproj\t0\tzsh\t/w",
  "@3\thut_sh_old\tproj\t0\tvim\t/w",
  "@4\thut_sh_both\tproj\t0\tzsh\t/w",
].join("\n");

const src = (name) => new URL(`../src/${name}`, import.meta.url);

test("the backend setting is gone; a config.toml that still names it is ignored, not an error", () => {
  expect("terminal.backend" in DEFAULTS).toBe(false);
  expect("tmuxOffer" in DEFAULTS).toBe(false);
  expect("tmuxStatus" in DEFAULTS).toBe(false);
  const report = { exists: true, entries: [{ key: "terminal.backend", value: "tmux", line: 1 }], errors: [] };
  const read = fileSettings(report, DEFAULTS);
  expect(read.values).toEqual({});
});

test("a holder's row is told from a legacy tmux window by its id", () => {
  expect(isHolderWindow("@h10")).toBe(true);
  expect(isHolderWindow("@3")).toBe(false);
  expect(isLegacyWindow("@3")).toBe(true);
  expect(isLegacyWindow("@h10")).toBe(false);
  // A tmux window id is @<n>; nothing else here is either.
  expect(isHolderWindow("@hut_sh_a")).toBe(false);
  expect(isLegacyWindow("@hut_sh_a")).toBe(false);
  expect(isHolderWindow(null)).toBe(false);
  expect(isLegacyWindow(undefined)).toBe(false);
});

test("upgrade: a tmux window with no holder is legacy; a holder wins over a window of its name", () => {
  expect([...legacyNames(parseWindows(LISTING))]).toEqual(["hut_sh_old"]);
  expect([...legacyNames([])]).toEqual([]);
});

test("Shell sessions marks tmux rows legacy, and holder rows not", () => {
  const rows = sessionRows(
    [{ conn: null, sessions: parseWindows(LISTING).map((w) => ({ window: w.id, session: w.name, project: "proj", command: w.command })) }],
    new Map(), () => "", () => "this Mac",
  );
  expect(rows.map((r) => [r.window, r.legacy])).toEqual([
    ["@h11", false], ["@4", true], ["@h10", false], ["@3", true],
  ]);
  expect(LEGACY_LABEL).toBe("legacy (tmux)");
});

test("the tmux stream layer, its offer and the backend setting's sync are gone", () => {
  for (const f of ["tmuxStream.js", "tmuxOffer.js", "tmuxOfferUi.js", "tmuxStyle.js", "terminalBackend.js", "paneRoute.js"]) {
    expect(existsSync(src(f))).toBe(false);
  }
  const main = readFileSync(src("main.js"), "utf8");
  expect(main).not.toMatch(/maybeOfferTmux|syncTerminalBackend/);
});

test("the terminal feeds every pane's bytes straight to xterm", () => {
  const terminals = readFileSync(src("terminals.js"), "utf8");
  expect(terminals).toMatch(/write: \(b\) => pane\.term\.write\(b\),/);
});
