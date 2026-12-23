// Pins ui/src/mobileProjectsModel.js: the iPhone's Projects tab as data
// (design/iphone/projects.html A, B, C; design/plans/iphone-redesign.md §3,
// the Projects row). One section per server with its health as shape + word,
// the inline error row for a server that can't be reached — collapsed, with
// no project rows (Q14) — and per project its branch, ahead/behind, how many
// of its agents wait on you or work, and the one sentence VoiceOver reads.
import { test, expect } from "bun:test";
import { projectsModel, serverMenu, aheadText, rowLabel, hintFor, errorRow, healthOf } from "../src/mobileProjectsModel.js";

const STUDIO = { host: "studio", user: "hutson" };
const BOX = { host: "box.tail3c1e.ts.net", user: "dev" };
const PI = { host: "pi.tail3c1e.ts.net", user: "hutson" };
const key = (c) => `${c.user}@${c.host}:0`;
const NAMES = { studio: STUDIO, box: BOX, pi: PI };
const PI_ERR = { stage: "connect", kind: "transient", retryable: true, remedy: "retry", detail: "pi.tail3c1e.ts.net:22 timed out after 10 s" };

const anchor = (id, conn, path) => ({ id, connection: conn, path });
const GROUPS = [
  { key: key(STUDIO), conn: STUDIO, projects: [
    anchor("termhut", STUDIO, "/Users/hutson/code/term.hut"),
    anchor("hutdocs", STUDIO, "/Users/hutson/code/hut-docs"),
    anchor("dotfiles", STUDIO, "/Users/hutson/code/dotfiles"),
  ] },
  { key: key(BOX), conn: BOX, projects: [
    anchor("hutserver", BOX, "/home/dev/code/conch-server"),
    anchor("vtparse", BOX, "/home/dev/code/vtparse"),
  ] },
  { key: key(PI), conn: PI, projects: [
    anchor("homelab", PI, "/home/hutson/homelab"),
    anchor("sensors", PI, "/home/hutson/sensors"),
  ] },
];
const GIT = {
  termhut: { branch: "ios-now", ahead: 2, behind: 0 },
  hutdocs: { branch: "main" },
  dotfiles: { branch: "main" },
  hutserver: { branch: "fix/attach-resize" },
  vtparse: { branch: "perf/table" },
  homelab: { branch: "main" },
  sensors: { branch: "mqtt-retry" },
};
const COUNTS = {
  termhut: { waiting: 1, working: 1 },
  hutserver: { waiting: 1, working: 0 },
  vtparse: { waiting: 0, working: 1 },
  // pi's agents are still counted somewhere; a collapsed server shows none.
  sensors: { waiting: 1, working: 0 },
};
const nameOf = (conn) => Object.keys(NAMES).find((n) => NAMES[n] === conn) ?? conn.host;

function model(states = {}) {
  const entries = {
    studio: { state: "connected" },
    box: { state: "connected" },
    pi: { state: "disconnected", error: PI_ERR },
    ...states,
  };
  return projectsModel({
    groups: GROUPS,
    nameOf,
    entryOf: (conn) => entries[nameOf(conn)] ?? null,
    gitOf: (a) => GIT[a.id] ?? null,
    countsOf: (a) => COUNTS[a.id] ?? { waiting: 0, working: 0 },
  });
}

test("projects A: a section per server, in the servers' order, each head with its health as shape + word", () => {
  const m = model({ pi: { state: "connected" } });
  expect(m.sections.map((s) => s.name)).toEqual(["studio", "box", "pi"]);
  expect(m.sections.map((s) => s.key)).toEqual(GROUPS.map((g) => g.key));
  for (const s of m.sections) {
    expect(s.health).toEqual({ kind: "done", word: "Connected", glyph: "ok", tone: "done", label: "connected to conch-server", live: false });
    expect(s.error).toBeNull();
    expect(s.collapsed).toBe(false);
    expect(s.foot).toBeNull();
  }
  expect(m.sections.map((s) => s.rows.map((r) => r.name))).toEqual([
    ["term.hut", "hut-docs", "dotfiles"], ["conch-server", "vtparse"], ["homelab", "sensors"],
  ]);
  // The ⋯ is named for its server (projects A, note 5).
  expect(m.sections[0].menuLabel).toBe("studio: server actions");
});

test("a project row: its name, branch, ahead/behind, waiting and working counts, and one VoiceOver sentence", () => {
  const [studio, box] = model().sections;
  expect(studio.rows[0]).toEqual({
    id: "termhut", name: "term.hut", branch: "ios-now", ahead: 2, behind: 0, aheadText: "↑2",
    waiting: 1, working: 1,
    label: "term.hut, branch ios-now, 1 waiting on you, 1 working",
    description: "2 ahead of upstream",
  });
  expect(studio.rows[1].label).toBe("hut-docs, branch main, nothing running");
  expect(studio.rows[1].aheadText).toBe("");
  expect(studio.rows[1].description).toBe("");
  expect(box.rows[0].label).toBe("conch-server, branch fix/attach-resize, 1 waiting on you");
  expect(box.rows[1].label).toBe("vtparse, branch perf/table, 1 working");
  expect([box.rows[1].waiting, box.rows[1].working]).toEqual([0, 1]);
});

test("ahead and behind read as arrows, and as words for VoiceOver's more content", () => {
  expect(aheadText(2, 0)).toBe("↑2");
  expect(aheadText(0, 1)).toBe("↓1");
  expect(aheadText(2, 1)).toBe("↑2 ↓1");
  expect(aheadText(0, 0)).toBe("");
  expect(aheadText(undefined, null)).toBe("");
});

test("the VoiceOver sentence: name, branch, waiting, working — 'nothing running' when quiet, 'updating' while its server reconnects", () => {
  expect(rowLabel({ name: "term.hut", branch: "ios-now", waiting: 2, working: 3 })).toBe("term.hut, branch ios-now, 2 waiting on you, 3 working");
  expect(rowLabel({ name: "dotfiles", branch: null, waiting: 0, working: 0 })).toBe("dotfiles, nothing running");
  expect(rowLabel({ name: "conch-server", branch: "fix/attach-resize", waiting: 1, working: 0, updating: true }))
    .toBe("conch-server, branch fix/attach-resize, 1 waiting on you, updating");
});

test("projects B under Q14: pi can't be reached — a triangle and Disconnected, the inline error row, and NO project rows", () => {
  const pi = model().sections[2];
  expect(pi.name).toBe("pi");
  expect(pi.health).toEqual({ kind: "error", word: "Disconnected", glyph: "error", tone: "error", label: "disconnected", live: false });
  expect(pi.collapsed).toBe(true);
  expect(pi.rows).toEqual([]);
  expect(pi.error).toEqual({
    title: "Can't reach pi",
    why: "pi.tail3c1e.ts.net:22 timed out after 10 s",
    hint: "Is Tailscale on?",
    action: "Reconnect",
  });
  // The other servers keep working.
  expect(model().sections[0].rows).toHaveLength(3);
});

test("the error row: the cause in plain words, the host and timeout in the code face, one likely fix", () => {
  expect(errorRow(PI_ERR, { name: "pi", conn: PI })).toEqual({
    title: "Can't reach pi", why: "pi.tail3c1e.ts.net:22 timed out after 10 s", hint: "Is Tailscale on?", action: "Reconnect",
  });
  // No error recorded: still says it can't reach it, and where.
  expect(errorRow(null, { name: "box", conn: { host: "build-box", user: "dev", port: 2222 } })).toEqual({
    title: "Can't reach box", why: "build-box:2222", hint: "Is it on, and on this network?", action: "Reconnect",
  });
  // Another stage: the incident's own headline.
  const auth = errorRow({ stage: "auth", kind: "fixable", detail: "Permission denied (publickey)" }, { name: "studio", conn: STUDIO });
  expect(auth.title).toBe("Couldn't sign in to studio");
  expect(auth.why).toBe("Permission denied (publickey)");
  expect(auth.hint).toBe("Is this iPhone's key installed there?");
});

test("hints: Tailscale for a tailnet host, else the likeliest fix for the stage", () => {
  expect(hintFor({ stage: "connect" }, PI)).toBe("Is Tailscale on?");
  expect(hintFor({ stage: "connect" }, STUDIO)).toBe("Is it on, and on this network?");
  expect(hintFor({ stage: "auth" }, STUDIO)).toBe("Is this iPhone's key installed there?");
  expect(hintFor({ stage: "host_key" }, STUDIO)).toBe("Its host key changed. Check it in Edit server");
  expect(hintFor({ stage: "spawn" }, STUDIO)).toBeNull();
});

test("projects C: box reconnecting after a wake — a turning ring and Connecting…, its projects stay with their counts, a footnote says why", () => {
  const box = model({ box: { state: "reconnecting" } }).sections[1];
  expect(box.health).toEqual({ kind: "working", word: "Connecting…", glyph: "working", tone: "working", label: "connecting", live: true });
  expect(box.collapsed).toBe(false);
  expect(box.error).toBeNull();
  expect(box.rows.map((r) => r.name)).toEqual(["conch-server", "vtparse"]);
  expect(box.rows[0].label).toBe("conch-server, branch fix/attach-resize, 1 waiting on you, updating");
  expect(box.foot).toBe("Back from the background: box is picking up where it left off.");
  // A first connect: the ring and the word, no footnote.
  const first = model({ box: { state: "connecting" } }).sections[1];
  expect(first.health.word).toBe("Connecting…");
  expect(first.foot).toBeNull();
});

test("health: SSH is never named; unknown is an empty ring with no word", () => {
  expect(healthOf({ state: "connected" }).word).toBe("Connected");
  expect(healthOf(null)).toEqual({ kind: "unknown", word: "", glyph: "pending", tone: "muted", label: "status unknown", live: false });
  for (const s of ["connecting", "reconnecting", "connected", "disconnected"]) expect(healthOf({ state: s }).word).not.toMatch(/ssh/i);
  // Unknown isn't down: its projects stay.
  const m = model({ studio: null });
  expect(m.sections[0].collapsed).toBe(false);
  expect(m.sections[0].rows).toHaveLength(3);
});

test("a project without a branch yet (git still answering) is its name alone", () => {
  const m = projectsModel({
    groups: [GROUPS[0]], nameOf, entryOf: () => ({ state: "connected" }), gitOf: () => null, countsOf: () => null,
  });
  expect(m.sections[0].rows[0]).toMatchObject({ name: "term.hut", branch: null, aheadText: "", waiting: 0, working: 0, label: "term.hut, nothing running" });
});

test("no servers: no sections (the screen shows the way to add one)", () => {
  expect(projectsModel({ groups: [], nameOf, entryOf: () => null, gitOf: () => null, countsOf: () => null })).toEqual({ sections: [], empty: true });
  expect(model().empty).toBe(false);
});

test("the server's ⋯: Add project first (Q15), then Edit server, Install key, and Forget server last, destructive", () => {
  expect(serverMenu({ name: "pi" }).map((e) => (e === "-" ? e : [e.id, e.label, e.role ?? null]))).toEqual([
    ["addProject", "Add project", null],
    ["edit", "Edit server", null],
    ["installKey", "Install key", null],
    "-",
    ["forget", "Forget server", "destructive"],
  ]);
  // Nothing on it answers, stops or removes an agent.
  for (const e of serverMenu({ name: "pi" })) if (e !== "-") expect(e.label).not.toMatch(/approve|stop|kill|agent/i);
});
