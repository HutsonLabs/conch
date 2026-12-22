// Pins the Shell sessions panel's decisions (ui/src/shellSessions.js): which
// shells count as idle, what "Stop idle" reaches, when a Stop asks first,
// and how the rows group and read.
import { test, expect } from "bun:test";
import {
  autoStopTargets, groupOf, idleFor, idleTargets, isIdle, quietSpan, sessionRows, sessionsSummary, shellName,
  stalePrompt, staleTargets, stopPrompt, tildePath, watchedElsewhere,
  tabClosePrompt, paneBusy, projectRemovePrompt, serverForgetPrompt,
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
  expect(quiet).toEqual({ title: "Stop zeta's shell?", body: "This ends it.", confirmLabel: "Stop" });
});

// --- Stop idle by quiet time, and the background cleanup ---------------------

const NOW = 1_000_000_000_000; // ms
const ago = (mins) => NOW / 1000 - mins * 60; // a tmux activity time

test("a tab here is one of its shell's clients; anything beyond it is someone else", () => {
  expect(watchedElsewhere({ clients: 1, tab: { termId: "t" } })).toBe(false);
  expect(watchedElsewhere({ clients: 2, tab: { termId: "t" } })).toBe(true);
  expect(watchedElsewhere({ clients: 1, tab: null })).toBe(true);
  expect(watchedElsewhere({ clients: null, tab: null })).toBe(false);
});

test("Stop idle: quiet shells in tabs or not, finished agents — never busy, watched or quick ones", () => {
  const open = new Map([
    ["|hut_sh_tab", { termId: "t1", title: "", live: false }],
    ["|hut_sh_agent", { termId: "t2", title: "", live: true }],
  ]);
  const rows = sessionRows([{
    conn: null,
    sessions: [
      s("hut_sh_old", "p", "zsh", { activity: ago(120) }),
      s("hut_sh_new", "p", "zsh", { activity: ago(5) }), // not quiet long enough
      s("hut_sh_tab", "p", "zsh", { activity: ago(90), clients: 1 }), // its tab is the client
      s("hut_sh_seen", "p", "zsh", { activity: ago(90), clients: 1 }), // a tmux attach elsewhere
      s("hut_sh_cargo", "p", "cargo", { activity: ago(300) }), // a program, not an agent
      s("hut_sh_agent", "p", "claude", { activity: ago(90), clients: 1 }),
      s("hut_sh_busy", "p", "claude", { activity: ago(90) }),
      s("hut_sh_nocard", "p", "claude", { activity: ago(90) }),
      s("hut_quick_p", "p", "zsh", { activity: ago(900) }),
      s("hut_sh_dead", "p", "node", { activity: ago(1), dead: true }),
    ],
  }], open, keyOf, labelOf);
  const agents = new Map([["|hut_sh_agent", "done"], ["|hut_sh_busy", "working"]]);
  expect(staleTargets(rows, { nowMs: NOW, minutes: 60, agents }).map((r) => r.session).sort())
    .toEqual(["hut_sh_agent", "hut_sh_dead", "hut_sh_old", "hut_sh_tab"]);
  // A lower bar reaches the fresher shell too.
  expect(staleTargets(rows, { nowMs: NOW, minutes: 5, agents }).map((r) => r.session)).toContain("hut_sh_new");
});

test("Stop idle on an SSH host, which has no activity times, keeps the old rule", () => {
  const box = { host: "box" };
  const remote = (session, command) => s(session, "api", command, { activity: null, clients: null, pid: null });
  const open = new Map([["ssh:box|hut_x_sh_b", { termId: "t1", title: "", live: true }]]);
  const rows = sessionRows([{ conn: box, sessions: [remote("hut_x_sh_a", "zsh"), remote("hut_x_sh_b", "zsh"), remote("hut_x_sh_c", "claude")] }],
    open, keyOf, labelOf);
  const agents = new Map([["ssh:box|hut_x_sh_c", "idle"]]);
  expect(staleTargets(rows, { nowMs: NOW, minutes: 60, agents }).map((r) => r.session)).toEqual(["hut_x_sh_a"]);
});

test("Stop idle asks when a tab or an agent is in it, and says how quiet", () => {
  const bare = { idle: true, tab: null, command: "zsh" };
  const tabbed = { idle: true, tab: { termId: "t" }, command: "zsh" };
  const agent = { idle: false, tab: null, command: "claude" };
  expect(stalePrompt([bare, bare], 60)).toBe(null);
  const ask = stalePrompt([bare, tabbed, agent], 60);
  expect(ask.title).toBe("Stop 3 idle sessions?");
  expect(ask.body).toBe("2 shells at a prompt and 1 agent with nothing in flight (claude), quiet for over 1 hour. The tab showing one says it exited.");
  expect(ask.confirmLabel).toBe("Stop 3");
  expect(quietSpan(45)).toBe("45 minutes");
  expect(quietSpan(180)).toBe("3 hours");
  expect(quietSpan(90)).toBe("90 minutes");
});

test("the footer counts what Stop idle would reach when told", () => {
  const rows = [s("a", "p", "zsh"), s("b", "p", "zsh")].map((r) => ({ ...r, idle: true, tab: null }));
  expect(sessionsSummary(rows, 1)).toBe("2 shells · 1 idle");
  expect(sessionsSummary(rows, 0)).toBe("2 shells");
});

test("the background cleanup: tab-less shells at a prompt past the hours, nothing else", () => {
  const open = new Map([["|hut_sh_tab", { termId: "t1", title: "", live: false }]]);
  const rows = sessionRows([{
    conn: null,
    sessions: [
      s("hut_sh_old", "p", "zsh", { activity: ago(5 * 60) }),
      s("hut_sh_young", "p", "zsh", { activity: ago(60) }),
      s("hut_sh_tab", "p", "zsh", { activity: ago(5 * 60), clients: 1 }),
      s("hut_sh_agent", "p", "claude", { activity: ago(5 * 60) }),
      s("hut_sh_seen", "p", "zsh", { activity: ago(5 * 60), clients: 1 }),
      s("hut_quick_p", "p", "zsh", { activity: ago(5 * 60) }),
      s("hut_sh_dead", "p", "node", { activity: ago(1), dead: true }),
      s("hut_sh_unknown", "p", "zsh", { activity: null }),
    ],
  }], open, keyOf, labelOf);
  expect(autoStopTargets(rows, NOW, 4).map((r) => r.session).sort()).toEqual(["hut_sh_dead", "hut_sh_old"]);
  expect(autoStopTargets(rows, NOW, 0)).toEqual([]); // off
});

// Shell holders: pane_sessions lists their panes beside any legacy tmux
// ones, as holders.rs session_row makes them — window `@h<pid>`,
// the terminal's foreground program as the command, the last output as the
// activity, attached clients as clients. A host's come through its window
// lines (remote::holders), the command field included. The panel, the
// Sessions view's idle count and the auto-stop read them by the same rules.
test("holder panes sit beside legacy tmux ones and go idle, auto-stop and Stop the same way", async () => {
  const { parseWindows } = await import("../src/shellReconcile.js");
  const held = (session, project, command, extra = {}) =>
    s(session, project, command, { window: `@h${session.length}`, ...extra });
  const box = { host: "box" };
  const id = "abcd1234";
  const hostLines = [
    `@h10\thut_${id}_sh_remote1\tapi\t0\tzsh\t/srv`, // a holder at its prompt
    `@h11\thut_${id}_sh_remote2\tapi\t0\tvim\t/srv`, // a holder running vim
    `@h12\thut_${id}_sh_remote3\tapi\t0\t\t/srv`, // the host couldn't say
    `@3\thut_${id}_sh_remote4\tapi\t0\tzsh\t/srv`, // a tmux window from before
  ].join("\n");
  const remote = parseWindows(hostLines, id).filter((w) => w.paneKey).map((w) => ({
    window: w.id, session: w.name, project: w.project ?? "", dead: w.dead,
    pid: null, activity: null, clients: null, command: w.command, cwd: w.cwd,
  }));
  const rows = sessionRows([
    { conn: null, sessions: [
      s("hut_sh_tmux", "p", "zsh", { activity: ago(120) }),
      held("hut_sh_held", "p", "zsh", { activity: ago(120) }),
      held("hut_sh_vim", "p", "vim", { activity: ago(120) }),
      held("hut_sh_unknown", "p", null, { activity: ago(120) }),
      held("hut_sh_watched", "p", "zsh", { activity: ago(120), clients: 1 }),
      held("hut_sh_fresh", "p", "zsh", { activity: ago(5) }),
    ] },
    { conn: box, sessions: remote },
  ], new Map(), keyOf, labelOf);

  expect(rows.find((r) => r.session === "hut_sh_held").idle).toBe(true);
  expect(rows.find((r) => r.session === `hut_${id}_sh_remote1`).command).toBe("zsh");
  // Stop idle (and the Sessions view's count, which is the same list).
  expect(staleTargets(rows, { nowMs: NOW, minutes: 60 }).map((r) => r.session).sort())
    .toEqual(["hut_sh_held", "hut_sh_tmux", `hut_${id}_sh_remote1`, `hut_${id}_sh_remote4`].sort());
  // The background cleanup: local, quiet, at a prompt, nobody watching.
  expect(autoStopTargets(rows, NOW, 1).map((r) => r.session).sort()).toEqual(["hut_sh_held", "hut_sh_tmux"]);
  expect(sessionsSummary(rows, 4)).toBe("10 shells · 4 idle");
});

// --- Closing a tab, removing a project -----------------------------------------

test("closing a tab whose shell is at its prompt doesn't ask", () => {
  expect(tabClosePrompt([{ watch: false, running: false, command: null, agent: null }], "“zsh”")).toBeNull();
  expect(tabClosePrompt([], "“zsh”")).toBeNull();
});

test("with termConfirmClose off, no tab asks, busy or not", () => {
  const busy = [{ running: true, command: "make" }, { agent: "claude" }];
  expect(tabClosePrompt(busy, "“x”", { confirm: false })).toBeNull();
  expect(tabClosePrompt(busy, "“x”", { confirm: true })).not.toBeNull();
  expect(tabClosePrompt(busy, "“x”")).not.toBeNull(); // on unless told otherwise
});

test("closing a tab running an agent or a command asks, naming it", () => {
  const ask = tabClosePrompt([{ running: false, agent: "claude" }], "“api”");
  expect(ask.title).toBe("Close “api”?");
  expect(ask.body).toContain("“claude” is still running");
  expect(ask.body).toContain("ends its shell");
  expect(ask).toMatchObject({ confirmLabel: "Close tab", danger: true });
  const cmd = tabClosePrompt([{ running: true, command: null }], "“build”");
  expect(cmd.body).toStartWith("A command is still running");
  const two = tabClosePrompt([{ running: true, command: "make" }, { agent: "claude" }], "“x”");
  expect(two.body).toContain("“make”, “claude” are still running");
  expect(two.body).toContain("ends its shells");
});

test("a watched shell only detaches, so closing it never asks", () => {
  expect(tabClosePrompt([{ watch: true, agent: "claude" }], "“theirs”")).toBeNull();
});

test("busy is the last tab's test too: a running command or an agent", () => {
  expect(paneBusy({ running: true })).toBe(true);
  expect(paneBusy({ agent: "vim" })).toBe(true);
  expect(paneBusy({ running: false, agent: null })).toBe(false);
});

test("removing a project or forgetting a server says the shells stop, not that nothing is deleted", () => {
  const rm = projectRemovePrompt("api");
  expect(rm.title).toBe("Remove api?");
  expect(rm.body).toContain("shells are stopped");
  expect(rm.body).not.toContain("Nothing on the server is deleted");
  expect(rm).toMatchObject({ confirmLabel: "Remove", danger: true });
  const fg = serverForgetPrompt("build-box", 2);
  expect(fg.body).toContain("Its 2 projects leave the list too, and their shells are stopped");
  expect(fg.body).not.toContain("Nothing on the server is deleted");
  expect(serverForgetPrompt("box", 1).body).toStartWith("Its 1 project leaves the list too, and its shells are stopped");
  expect(serverForgetPrompt("box", 0).body).toBe("No files on the server are touched; connect to it again any time.");
});
