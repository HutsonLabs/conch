// Pins the start screen's decisions (ui/src/startScreenModel.js): the shell
// counts it reports per project, and what it offers with and without a
// project open.
import { test, expect } from "bun:test";
import { countShells, recentFiles, shellLabel, startModel, welcomeDue, WELCOME_LINES } from "../src/startScreenModel.js";
import { parseWindows } from "../src/shellReconcile.js";

const LS = [
  "@0\thut_sh_abc123\tterm-hut\t0\t/Users/h/term.hut",
  "@1\thut_sh_def456\tterm-hut\t1\t/Users/h", // dead: the hook is collecting it
  "@2\tzsh\tterm-hut\t0\t/Users/h", // the user's own window — not ours
  "@0\thut_sh_abc123\tterm-hut\t0\t/Users/h/term.hut", // grouped-session repeat
  "@3\thut_sh_ghi789\ticeberg\t0\t/Users/h/iceberg",
  "@4\thut_sh_jkl012\ticeberg\t0\t/Users/h/iceberg",
  "@5\thut_sh_mno345\tstray\t0\t/tmp",
].join("\n");

test("countShells counts live windows of ours, once each, per project", () => {
  const counts = countShells(parseWindows(LS));
  expect([...counts]).toEqual([["term-hut", 1], ["iceberg", 2], ["stray", 1]]);
});

test("shellLabel", () => {
  expect(shellLabel(0)).toBe("");
  expect(shellLabel(1)).toBe("1 shell running");
  expect(shellLabel(3)).toBe("3 shells running");
});

test("recentFiles puts the front file first, dedupes, and relativises", () => {
  const ui = {
    editorFiles: { "/r/p": { file: "/r/p/src/a.js" } },
    editorOpen: { "/r/p": ["/r/p/b.md", "/r/p/src/a.js", "/elsewhere/c.txt"] },
  };
  expect(recentFiles(ui, "/r/p")).toEqual([
    { path: "/r/p/src/a.js", label: "src/a.js" },
    { path: "/r/p/b.md", label: "b.md" },
    { path: "/elsewhere/c.txt", label: "/elsewhere/c.txt" },
  ]);
  expect(recentFiles({}, "/r/p")).toEqual([]);
});

const A = { id: "a1", path: "/Users/h/term.hut" };
const B = { id: "a2", path: "/Users/h/iceberg" };
const C = { id: "a3", path: "/srv/api", connection: { host: "box" } };
const projectOf = (a) => a.path.split("/").pop().replace(/\./g, "-");

test("with a project: terminal with its tmux count, file, editor, projects, strays", () => {
  const local = new Map([["term-hut", 2], ["iceberg", 3], ["stray", 1]]);
  const m = startModel({
    anchor: A,
    anchors: [A, C, B],
    shellsOf: (a) => (a.connection ? null : local.get(projectOf(a)) ?? 0),
    localCounts: local,
    projectOf,
    appShells: 5,
    editorHasFile: true,
  });
  expect(m.title).toBe("term.hut");
  expect(m.actions.map((a) => a.id)).toEqual(["terminal", "agent", "quick-open", "editor", "add-project", "sessions"]);
  expect(m.actions[0].meta).toBe("2 shells running");
  // every project's shells, which the Shell sessions panel lists and stops
  expect(m.actions[5].meta).toBe("6 shells running");
  // busy first, then anchor order; the remote one is tagged
  expect(m.projects.map((p) => [p.label, p.meta, p.remote])).toEqual([
    ["iceberg", "3 shells running", false],
    ["api", "", true],
  ]);
  expect(m.strays.map((s) => s.label)).toEqual(["stray"]);
});

test("no Shell sessions row when this workspace's shells are all there are", () => {
  const local = new Map([["term-hut", 2]]);
  const m = startModel({ anchor: A, anchors: [A], shellsOf: () => 2, localCounts: local, projectOf });
  expect(m.actions.map((a) => a.id)).toEqual(["terminal", "agent", "quick-open", "add-project"]);
});

test("without tmux the terminal row falls back to the panel's own shells", () => {
  const m = startModel({ anchor: A, anchors: [A], appShells: 1 });
  expect(m.actions[0].meta).toBe("1 shell running");
  expect(m.actions.map((a) => a.id)).toEqual(["terminal", "agent", "quick-open", "add-project"]);
});

test("no project: no file rows, no recents", () => {
  const m = startModel({ anchor: null, anchors: [A], recent: [{ path: "x", label: "x" }] });
  expect(m.title).toBe("No project open");
  expect(m.actions.map((a) => a.id)).toEqual(["terminal", "agent", "add-project"]);
  expect(m.recent).toEqual([]);
  expect(m.projects.map((p) => p.label)).toEqual(["term.hut"]);
});

// --- The welcome (D4 / #16) ---

test("the agent row is ⌥⌘T's, on every variant", () => {
  for (const m of [startModel({ anchor: A, anchors: [A] }), startModel({ anchor: null, anchors: [A] }), startModel({})]) {
    const agent = m.actions.find((a) => a.id === "agent");
    expect(agent.keys).toBe("⌥⌘T");
    expect(agent.label).toBe("Start an agent");
  }
});

test("no project anywhere: the welcome says what a project is and offers the three ways to one", () => {
  const m = startModel({ anchor: null, anchors: [], appShells: 1, notch: { on: false } });
  expect(m.title).toBe("Welcome to term.hut");
  expect(m.intro).toEqual(WELCOME_LINES);
  expect(m.intro.length).toBeLessThanOrEqual(2);
  expect(m.intro[0]).toMatch(/^A project is a folder/);
  // The ways in first, the plain terminal last.
  expect(m.actions.map((a) => a.id)).toEqual(["add-project", "connect", "agent", "terminal"]);
  expect(m.actions[0].label).toBe("Open a folder as a project…");
  expect(m.actions[1].label).toBe("Connect to a server…");
  expect(m.actions[3].meta).toBe("1 shell running");
  expect(m.notch).toEqual({ on: false });
  expect(m.projects).toEqual([]);
  expect(m.recent).toEqual([]);
});

test("the welcome lists shells already running, and has no notch row where there is no notch", () => {
  const m = startModel({ anchors: [], localCounts: new Map([["old", 2], ["none", 0]]) });
  expect(m.strays.map((s) => [s.label, s.meta])).toEqual([["old", "2 shells running"]]);
  expect(m.notch).toBeNull();
});

test("with a project somewhere the welcome is gone, and so is the notch row", () => {
  const m = startModel({ anchor: null, anchors: [A], notch: { on: false } });
  expect(m.title).toBe("No project open");
  expect(m.intro).toEqual([]);
  expect(m.notch).toBeNull();
  const n = startModel({ anchor: A, anchors: [A], notch: { on: true } });
  expect(n.notch).toBeNull();
});

test("welcomeDue: a new install with no project, until it has one or the key is spent", () => {
  expect(welcomeDue({ welcomeDone: false }, 0)).toBe(true);
  expect(welcomeDue({ welcomeDone: false }, 1)).toBe(false);
  expect(welcomeDue({ welcomeDone: true }, 0)).toBe(false);
  // An install from before the welcome has no key: never shown.
  expect(welcomeDue({}, 0)).toBe(false);
  expect(welcomeDue(null, 0)).toBe(false);
});

test("user-facing words say project, not anchor", () => {
  const all = [startModel({}), startModel({ anchor: A, anchors: [A, B] }), startModel({ anchors: [A] })];
  const text = JSON.stringify(all.map((m) => [m.title, m.intro, m.actions]));
  expect(text).not.toMatch(/anchor/i);
});
