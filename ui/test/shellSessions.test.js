// Pins the Shell sessions panel's decisions (ui/src/shellSessions.js): which
// shells count as idle, what "Stop idle" reaches, when a Stop asks first,
// and how the rows group and read.
import { test, expect } from "bun:test";
import {
  groupOf, idleFor, idleTargets, isIdle, sessionRows, sessionsSummary, shellName, stopPrompt, tildePath,
} from "../src/shellSessions.js";

const s = (session, project, command, extra = {}) => ({
  window: `@${session}`, session, project, dead: false, pid: 1, activity: null, clients: 0, command, cwd: "/p", ...extra,
});

const keyOf = (c) => `ssh:${c.host}`;
const labelOf = (c) => (c ? c.host : "this Mac");

test("a shell at its prompt is idle, whatever spelling tmux uses", () => {
  expect(shellName("-zsh")).toBe("zsh");
  expect(shellName("/bin/bash")).toBe("bash");
  expect(isIdle(s("hut_sh_a", "p", "zsh"))).toBe(true);
  expect(isIdle(s("hut_sh_a", "p", "-fish"))).toBe(true);
  expect(isIdle(s("hut_sh_a", "p", "vim"))).toBe(false);
  // blank (an older tmux): ask rather than assume
  expect(isIdle(s("hut_sh_a", "p", null))).toBe(false);
  expect(isIdle(s("hut_sh_a", "p", "node", { dead: true }))).toBe(true);
});

test("rows: local first, then each host; projects and shells sorted; open tabs attached", () => {
  const box = { host: "box" };
  const open = new Map([["|hut_sh_b", { termId: "t1", title: "build", live: true }]]);
  const rows = sessionRows(
    [
      { conn: null, sessions: [s("hut_sh_c", "zeta", "zsh"), s("hut_sh_b", "alpha", "vim"), s("hut_sh_a", "alpha", "zsh")] },
      { conn: box, sessions: [s("hut_x_sh_d", "api", "zsh")] },
    ],
    open, keyOf, labelOf,
  );
  expect(rows.map((r) => r.session)).toEqual(["hut_sh_a", "hut_sh_b", "hut_sh_c", "hut_x_sh_d"]);
  expect(rows[1].tab).toEqual({ termId: "t1", title: "build", live: true });
  expect(rows[0].tab).toBe(null);
  expect(rows.map(groupOf)).toEqual(["alpha", "alpha", "zeta", "api · box"]);
  expect(rows[3].hostKey).toBe("ssh:box");
});

test("Stop idle leaves busy shells, shells in a tab, and ones another client watches", () => {
  const open = new Map([["|hut_sh_b", { termId: "t1", title: "", live: false }]]);
  const rows = sessionRows([{
    conn: null,
    sessions: [
      s("hut_sh_a", "p", "zsh"),
      s("hut_sh_b", "p", "zsh"), // open in a (parked) tab
      s("hut_sh_c", "p", "zsh", { clients: 1 }), // tmux attach from elsewhere
      s("hut_sh_d", "p", "cargo"),
      s("hut_sh_e", "p", "bash"),
    ],
  }], open, keyOf, labelOf);
  expect(idleTargets(rows).map((r) => r.session)).toEqual(["hut_sh_a", "hut_sh_e"]);
  expect(sessionsSummary(rows)).toBe("5 shells · 2 idle");
  expect(sessionsSummary([])).toBe("");
});

test("only a busy shell makes Stop ask, naming what would end", () => {
  const rows = sessionRows([{ conn: null, sessions: [s("hut_sh_a", "p", "zsh"), s("hut_sh_b", "web", "node"), s("hut_sh_c", "p", "vim")] }],
    new Map(), keyOf, labelOf);
  expect(stopPrompt([rows[0]])).toBe(null);
  const one = stopPrompt([rows[2]]);
  expect(one.title).toBe("Stop this shell?");
  expect(one.body).toContain("“node” is running in web.");
  expect(one.confirmLabel).toBe("Stop");
  const many = stopPrompt(rows);
  expect(many.title).toBe("Stop 3 shells?");
  expect(many.body).toContain("2 shells are running programs (vim, node)");
  expect(many.confirmLabel).toBe("Stop 3");
});

test("idle time and paths read briefly", () => {
  const now = 1_000_000_000;
  const at = (ago) => now / 1000 - ago;
  expect(idleFor(null, now)).toBe("");
  expect(idleFor(at(30), now)).toBe("");
  expect(idleFor(at(300), now)).toBe("idle 5m");
  expect(idleFor(at(7200), now)).toBe("idle 2h");
  expect(idleFor(at(3 * 86400), now)).toBe("idle 3d");
  expect(tildePath("/Users/h/code/x", "/Users/h")).toBe("~/code/x");
  expect(tildePath("/Users/h", "/Users/h/")).toBe("~");
  expect(tildePath("/Users/hx", "/Users/h")).toBe("/Users/hx");
  expect(tildePath("/tmp", null)).toBe("/tmp");
});

test("a project's Stop reaches its shells on its own host only, and always asks", async () => {
  const { projectTargets, projectStopPrompt } = await import("../src/shellSessions.js");
  const box = { host: "box" };
  const open = new Map([["|hut_sh_b", { termId: "t1", title: "build", live: true }]]);
  const rows = sessionRows(
    [
      { conn: null, sessions: [s("hut_sh_a", "alpha", "zsh"), s("hut_sh_b", "alpha", "vim"), s("hut_sh_c", "zeta", "zsh")] },
      { conn: box, sessions: [s("hut_x_sh_d", "alpha", "zsh")] },
    ],
    open, keyOf, labelOf,
  );
  const local = projectTargets(rows, "alpha", "");
  expect(local.map((r) => r.session)).toEqual(["hut_sh_a", "hut_sh_b"]);
  expect(projectTargets(rows, "alpha", "ssh:box").map((r) => r.session)).toEqual(["hut_x_sh_d"]);

  const ask = projectStopPrompt(local, "alpha");
  expect(ask.title).toBe("Stop alpha's 2 shells?");
  expect(ask.body).toContain("“vim” is running");
  expect(ask.body).toContain("A tab showing one says it exited.");
  expect(ask.confirmLabel).toBe("Stop 2");
  // idle and off-screen: still asks
  const quiet = projectStopPrompt(projectTargets(rows, "zeta", ""), "zeta");
  expect(quiet).toEqual({ title: "Stop zeta's shell?", body: "This ends it in tmux.", confirmLabel: "Stop" });
});
