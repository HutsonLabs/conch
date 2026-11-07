// Issue #50: shell holders are the default; tmux panes already running live
// on as legacy. The upgrade: a profile with open tmux panes keeps them (each
// still a tmux client, its bytes through tmuxStream.js), new panes are
// holders (their bytes straight into xterm, as a plain PTY's), and nothing
// asks to install tmux.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

import { DEFAULTS } from "../src/settings.js";
import { fileSettings } from "../src/configFile.js";
import { shouldOfferTmux } from "../src/tmuxOffer.js";
import { isHolderWindow, legacyTmuxNames, paneBackend, viaTmux } from "../src/paneRoute.js";
import { parseWindows } from "../src/shellReconcile.js";
import { sessionRows } from "../src/shellSessions.js";

// What the holders' backend lists on a machine upgraded with two tmux panes
// open, one of them since re-made in a holder, and one holder (holders.rs
// session_row / list_line: holders first, as `@h<pid>`, then tmux's windows).
const LISTING = [
  "@h10\thut_sh_held\tproj\t0\tzsh\t/w",
  "@h11\thut_sh_both\tproj\t0\tzsh\t/w",
  "@3\thut_sh_old\tproj\t0\tvim\t/w",
  "@4\thut_sh_both\tproj\t0\tzsh\t/w",
].join("\n");

test("holders are the default; an explicit tmux in config.toml is still honored", () => {
  expect(DEFAULTS["terminal.backend"]).toBe("holder");
  const report = { exists: true, entries: [{ key: "terminal.backend", value: "tmux", line: 1 }], errors: [] };
  expect(fileSettings(report, DEFAULTS).values).toEqual({ "terminal.backend": "tmux" });
});

test("a holder's row is told from a tmux window by its id", () => {
  expect(isHolderWindow("@h10")).toBe(true);
  expect(isHolderWindow("@3")).toBe(false);
  // A tmux window id is @<n>; nothing else here is a holder's.
  expect(isHolderWindow("@hut_sh_a")).toBe(false);
  expect(isHolderWindow(null)).toBe(false);
});

test("upgrade: open tmux panes keep tmux, new and held panes are holders", () => {
  const legacy = legacyTmuxNames(parseWindows(LISTING));
  // A tmux window with no holder: made before the default changed.
  expect([...legacy]).toEqual(["hut_sh_old"]);
  const route = (session) => paneBackend({ session, holders: true, legacy: legacy.has(session) });
  expect(route("hut_sh_old")).toBe("tmux");
  // A holder wins over a tmux window of the same name (holders.rs
  // local_attach looks the holder up first).
  expect(route("hut_sh_both")).toBe("holder");
  expect(route("hut_sh_held")).toBe("holder");
  expect(route("hut_sh_new")).toBe("holder");
});

test("the routing: tmux whole under an explicit tmux, a watch or a phone; nothing without a session", () => {
  expect(paneBackend({ session: null, holders: true, legacy: false })).toBe(null);
  expect(paneBackend({ session: "hut_sh_a", holders: false, legacy: false })).toBe("tmux");
  // Watching another device's shell is a tmux client (shells.rs remote_watch_cmd).
  expect(paneBackend({ session: "hut_x_sh_a", watch: true, holders: true, legacy: false })).toBe("tmux");
});

test("only a tmux client's bytes go through tmuxStream.js", () => {
  expect(viaTmux({ tmux: null })).toBe(false);
  expect(viaTmux({ tmux: { session: "hut_sh_a", conn: null, backend: "holder" } })).toBe(false);
  expect(viaTmux({ tmux: { session: "hut_sh_a", conn: null, backend: "tmux" } })).toBe(true);
});

test("Shell sessions marks tmux rows legacy under holders, and holder rows not", () => {
  const rows = sessionRows(
    [{ conn: null, sessions: parseWindows(LISTING).map((w) => ({ window: w.id, session: w.name, project: "proj", command: w.command })) }],
    new Map(), () => "", () => "this Mac", { holders: true },
  );
  expect(rows.map((r) => [r.window, r.legacy])).toEqual([
    ["@h11", false], ["@4", true], ["@h10", false], ["@3", true],
  ]);
  // Under an explicit tmux (or on a phone) every new pane is tmux too:
  // nothing is legacy there.
  const tmuxRows = sessionRows([{ conn: null, sessions: [{ window: "@3", session: "hut_sh_old", project: "p" }] }],
    new Map(), () => "", () => "this Mac", { holders: false });
  expect(tmuxRows[0].legacy).toBe(false);
});

test("nothing asks to install tmux at launch", () => {
  const absent = { available: false, install_hint: "brew install tmux" };
  expect(shouldOfferTmux({ info: absent, offer: true, browser: false })).toBe(false);
  expect(shouldOfferTmux({ info: absent, offer: undefined, browser: false })).toBe(false);
  // And boot no longer asks it.
  const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  expect(main).not.toMatch(/maybeOfferTmux/);
});

test("the terminal feeds a holder pane's bytes straight to xterm", () => {
  // terminals.js's write path, resize and refresh key ask viaTmux, not
  // pane.tmux (which every persistent pane has, for its identity).
  const src = readFileSync(new URL("../src/terminals.js", import.meta.url), "utf8");
  expect(src).toMatch(/if \(!viaTmux\(pane\)\) return pane\.term\.write\(b\);/);
  expect(src).not.toMatch(/if \(!pane\.tmux\) return pane\.term\.write\(b\);/);
});
