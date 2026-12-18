// Pins the one agent model (ui/src/agentModel.js): detached agents
// (agents_list rows) become the same cards as the agent sessions in
// terminals, so the Sessions view, the phone's pills and "waiting on you"
// (every project), and ⌘⇧Y review all read one list; a session's review
// target is the id local history credits its transcript's edits to; and the
// poll reads a pane's screen again only when it could have changed.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  detachedStatus, detachedCards, anchorOfCard, cardsOfAnchor, projectCounts, reviewTarget, reviewPick, sessionOnly, captureSig,
  agentCommand,
} from "../src/agentModel.js";
import { sessionCards, backgroundCards, orderCards, endable } from "../src/agentSessions.js";

const NOW = 1_800_000_000_000;
const SEC = NOW / 1000;
const keyOf = (c) => `ssh:${c.host}`;
const row = (id, extra = {}) => ({
  id, live: true, pid: 1, bytes: 10, mtime: SEC - 5, turns: 1, midTurn: false,
  meta: { cwd: "/w/app", label: "", runtime: "claude", started_at: SEC - 600 }, ...extra,
});

test("a detached agent's status: mid-turn works, between turns it finished, quiet is idle, long dead is gone", () => {
  expect(detachedStatus(row("a", { midTurn: true }), NOW)).toBe("working");
  expect(detachedStatus(row("a", { turns: 0 }), NOW)).toBe("working"); // spawned, first turn starting
  expect(detachedStatus(row("a"), NOW)).toBe("done");
  expect(detachedStatus(row("a", { mtime: SEC - 3600 }), NOW)).toBe("idle");
  expect(detachedStatus(row("a", { live: false }), NOW)).toBe("done");
  expect(detachedStatus(row("a", { live: false, mtime: SEC - 3600 }), NOW)).toBe(null);
});

test("detached agents are Sessions cards: filed under their project, never endable", () => {
  const places = [{ path: "/w", project: "w" }, { path: "/w/app", project: "app" }];
  const cards = detachedCards(
    [row("ag_1", { midTurn: true, meta: { cwd: "/w/app/sub", label: "fix-tests" } }), row("ag_2", { live: false, mtime: 1 })],
    { conn: { host: "box" }, hostKey: "ssh:box", host: "box", places, nowMs: NOW },
  );
  expect(cards.length).toBe(1);
  const [c] = cards;
  expect(c).toMatchObject({
    id: "agent|ssh:box|ag_1", name: "fix-tests", status: "working", project: "app", host: "box", hostKey: "ssh:box",
    detached: true, background: true, agentId: "ag_1", session: null, doing: "turn 2",
  });
  // No pane: nothing for End to reach, and agent stop/forget stay gone.
  expect(endable(c)).toBe(false);
  // It sorts among the sessions like any card.
  expect(orderCards([{ status: "idle", activity: 9 }, c]).at(0)).toBe(c);
  // An unlabelled agent is named by its directory.
  expect(detachedCards([row("ag_3")], { places: [], nowMs: NOW })[0].name).toBe("app");
});

test("cards count per project on every host — not only the open project", () => {
  const anchors = [
    { id: "A", path: "/w/app", connection: null },
    { id: "B", path: "/srv/api", connection: { host: "box" } },
    { id: "C", path: "/w", connection: null },
  ];
  const cards = [
    { status: "waiting", hostKey: "", agentCwd: "/w/app/src", project: "app" },
    { status: "working", hostKey: "", cwd: "/w/app", project: "app" },
    { status: "working", hostKey: "ssh:box", agentCwd: "/srv/api", project: "api" },
    { status: "waiting", hostKey: "ssh:box", agentCwd: "/srv/api/wt", project: "api" },
    { status: "working", hostKey: "", agentCwd: "/w/other", project: "w" },
    { status: "idle", hostKey: "", agentCwd: "/w/app" },
    // Same path, other host: not B's.
    { status: "waiting", hostKey: "ssh:else", agentCwd: "/srv/api" },
  ];
  const counts = projectCounts(cards, anchors, keyOf);
  expect(counts.get("A")).toEqual({ waiting: 1, working: 1 });
  expect(counts.get("B")).toEqual({ waiting: 1, working: 1 });
  expect(counts.get("C")).toEqual({ waiting: 0, working: 1 }); // deepest anchor wins for /w/app
  expect(anchorOfCard({ hostKey: "", agentCwd: "/nowhere", project: "x" }, [{ id: "X", path: "/p", project: "x", connection: null }], keyOf)?.id)
    .toBe("X");
});

test("a project's cards: one that carries its anchorId is placed by it, one without is placed by its directory", () => {
  // The phone's anchors carry no `project`, so a card filed only by its
  // pane's listing would land nowhere; agentStore.js gave it `anchorId`.
  const anchors = [{ id: "A", path: "/w/app", connection: null }, { id: "B", path: "/w/lib", connection: null }];
  const known = { name: "known", hostKey: "", cwd: "/elsewhere", project: "app", anchorId: "A" };
  const byDir = { name: "byDir", hostKey: "", cwd: "/w/app/src" };
  const none = { name: "none", hostKey: "", cwd: "/w/app", anchorId: null }; // agentStore placed it in no project
  const other = { name: "other", hostKey: "", cwd: "/w/app", anchorId: "B" }; // its anchorId wins over its directory
  const cards = [known, byDir, none, other];
  expect(cardsOfAnchor(cards, "A", anchors, keyOf).map((c) => c.name)).toEqual(["known", "byDir"]);
  expect(cardsOfAnchor(cards, "B", anchors, keyOf).map((c) => c.name)).toEqual(["other"]);
  expect(cardsOfAnchor(null, "A", anchors, keyOf)).toEqual([]);
});

test("a Claude session in a terminal is reviewable: history credits it as claude:<sessionId>", () => {
  const hosts = [{ conn: null, sessions: [{ window: "@h1", session: "hut_a", project: "app", pid: 10, activity: SEC - 2, command: "claude", cwd: "/w/app", dead: false }] }];
  const state = {
    sessions: [{ pid: 11, sessionId: "s-1", status: "busy", cwd: "/w/app/wt", repo: "/w/app", worktree: "/w/app/wt", branch: "b", startedAt: NOW - 60_000, workflows: [] }],
    panes: [{ panePid: 10, pid: 11, sessionPid: 11, client: false }],
  };
  const [card] = sessionCards(hosts, new Map(), new Map(), keyOf, () => "This Mac", NOW, state);
  expect(card).toMatchObject({ claudeId: "s-1", repo: "/w/app", startedAt: NOW - 60_000, status: "working" });
  expect(reviewTarget(card)).toEqual({
    id: "claude:s-1", kind: "session", conn: null, live: true, state: "working", mtime: SEC - 2,
    meta: { cwd: "/w/app/wt", label: card.name, started_at: Math.floor((NOW - 60_000) / 1000) },
  });
  // A background job is too.
  const bg = backgroundCards({ sessions: [{ ...state.sessions[0], sessionId: "s-2", worktree: null }] }, new Set(), [{ path: "/w/app", project: "app" }], "This Mac", NOW);
  expect(reviewTarget(bg[0])?.meta.cwd).toBe("/w/app");
  // An agent with no transcript of ours (codex) isn't.
  expect(reviewTarget({ status: "working", claudeId: null, cwd: "/w" })).toBe(null);
  // A detached agent's target is its own row, with its host.
  const d = detachedCards([row("ag_9")], { conn: { host: "box" }, hostKey: "ssh:box", nowMs: NOW })[0];
  expect(reviewTarget(d)).toMatchObject({ id: "ag_9", conn: { host: "box" }, meta: { cwd: "/w/app" } });
});

test("⌘⇧Y picks the project's bound agent, else the one that most needs you", () => {
  const anchor = { id: "A", path: "/w/app", connection: null };
  const s = (id, status, activity, extra = {}) => ({ id, status, activity, hostKey: "", agentCwd: "/w/app", claudeId: id, ...extra });
  const cards = [
    s("old", "idle", 100),
    s("busy", "working", 50),
    s("other", "waiting", 10, { agentCwd: "/elsewhere" }),
    s("codex", "waiting", 10, { claudeId: null }),
  ];
  expect(reviewPick(cards, anchor, keyOf)?.id).toBe("busy");
  const bound = { ...row("ag_b"), meta: { cwd: "/w/app" } };
  const d = detachedCards([bound], { nowMs: NOW })[0];
  expect(reviewPick([...cards, d], { ...anchor, agentId: "ag_b" }, keyOf)).toBe(d);
  expect(reviewPick([], anchor, keyOf)).toBe(null);
});

test("the notch and auto-land get the sessions; the detached agents are auto-land's own poll", () => {
  expect(sessionOnly([{ id: 1 }, { id: 2, detached: true }])).toEqual([{ id: 1 }]);
});

test("a pane's screen is read again only when something could have changed it", () => {
  // Its tab in front: output painted since the last read.
  expect(captureSig({ activity: 1 }, { live: true, outSeq: 7 }, 100)).toBe("o7");
  // No tab, or a parked one: the listing's last output, once it's a second
  // the last read saw whole.
  expect(captureSig({ activity: 99 }, { live: false, outSeq: 7 }, 100)).toBe("a99");
  expect(captureSig({ activity: 100 }, null, 100)).toBe(null);
  // An SSH host's listing has no activity: always read.
  expect(captureSig({ activity: null }, null, 100)).toBe(null);
});

test("⌥⌘T's agent tab runs the resolved claude, quoted for the shell", () => {
  expect(agentCommand(null)).toBe("claude");
  expect(agentCommand("/opt/homebrew/bin/claude")).toBe("/opt/homebrew/bin/claude");
  expect(agentCommand("/Users/me/My Tools/claude")).toBe("'/Users/me/My Tools/claude'");
  expect(agentCommand("/a/it's/claude")).toBe("'/a/it'\\''s/claude'");
});

const src = (f) => readFileSync(join(import.meta.dir, "../src", f), "utf8");

test("every agent surface reads the one model", () => {
  // The Sessions view, the phone, and review read agentStore's cards.
  expect(src("agentSessionsUi.js")).toMatch(/from "\.\/agentStore\.js"/);
  expect(src("mobileUi.js")).toMatch(/onAgentCards\(/);
  expect(src("mobileUi.js")).not.toMatch(/"agents_list"/);
  expect(src("agentReviewUi.js")).toMatch(/reviewPick\(/);
  // The store reads both kinds.
  const store = src("agentStore.js");
  for (const cmd of ["pane_capture", "claude_state", "agents_list"]) expect(store).toContain(`"${cmd}"`);
  // ⌘T's label promises an agent; ⌥⌘T delivers it.
  const keys = src("keys.js");
  expect(keys).toMatch(/keys: "⌘T", label: "New shell \/ file \/ agent"/);
  expect(keys).toMatch(/keys: "⌥⌘T", label: "New agent[^"]*", run: \(\) => api\.newAgentTab\(\)/);
  expect(src("main.js")).toMatch(/newAgentTab: /);
  expect(src("agentTab.js")).toContain('"claude_path"');
});

test("the agent poll parks while hidden, unless the notch shows the cards", async () => {
  const { passWanted } = await import("../src/agentModel.js");
  expect(passWanted({ hidden: false, notch: false })).toBe(true);
  expect(passWanted({ hidden: false, notch: true })).toBe(true);
  expect(passWanted({ hidden: true, notch: true })).toBe(true);
  expect(passWanted({ hidden: true, notch: false })).toBe(false);
  // The store gates its scheduled passes on it and wakes on visibility.
  const store = src("agentStore.js");
  expect(store).toMatch(/if \(wanted\(\)\) load\(\);\s*else parked = true;/);
  expect(store).toMatch(/addEventListener\("visibilitychange"/);
  expect(store).toMatch(/notch: notchOn\(\)/);
});
